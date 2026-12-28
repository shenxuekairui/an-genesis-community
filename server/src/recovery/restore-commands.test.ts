import { expect, test } from 'vitest'
import type { RecordDetail, SourceRef } from '../../../contracts/records.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { planRestoreIds } from './restore-ids.ts'
import { remapRecords, type BackupRevision } from './restore-records.ts'

const invalid = /^INVALID_RESTORE_RECORDS$/
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const time = (n: number) => '2026-12-23T00:00:0' + n + '.000Z'
const sources: SourceDetail[] = [1, 2].map(version => ({
  sourceId: id(7), version, parentVersion: version === 1 ? null : 1, createdAt: time(version),
  note: version === 1 ? null : '批注', files: [], source: { kind: 'text', text: '甲🧪乙' },
}))
const pin = (start: number, end: number, version = 1): SourceRef => ({
  sourceId: id(7), version, locator: { kind: 'text', start, end },
})
const a = pin(0, 1), b = pin(1, 2), c = pin(2, 3)

function record(n: number, refs: SourceRef[], createdAt = time(3)): RecordDetail {
  return {
    recordId: id(n), version: 1, revisionId: id(10 + n), createdAt, modifiedAt: createdAt,
    kind: 'note', execution: 'draft', filing: 'unfiled', body: '合成', sections: { purpose: '观察' },
    occurred: { precision: 'unknown', localDate: null }, events: [], relatedIds: [],
    mergedIds: [], mergedInto: null, sourceRefs: refs,
  }
}
function changed(row: RecordDetail, n: number): RecordDetail {
  return { ...row, version: 2, revisionId: id(20 + n), modifiedAt: time(4) }
}

// Every create is independent. All later rows, including newly split records,
// belong to the same operation. Derive matching heads even in negative cases.
function restore(action: string, initial: RecordDetail[], heads: RecordDetail[]) {
  const revisions: BackupRevision[] = [...initial, ...heads].map((snapshot, index) => ({
    operationId: index < initial.length ? id(30 + index) : id(40),
    action: index < initial.length ? 'create' : action, authorId: id(8), snapshot,
    createdAt: snapshot.modifiedAt, evidence: [], reason: null, restores: null, undoes: null,
  }))
  const plan = planRestoreIds([
    { kind: 'actor', id: id(8) }, { kind: 'source', id: id(7) },
    ...heads.map(row => ({ kind: 'record' as const, id: row.recordId })),
    ...revisions.map(row => ({ kind: 'revision' as const, id: row.snapshot.revisionId })),
  ], undefined, {
    operationIds: [...new Set(revisions.map(row => row.operationId))],
    eventIds: heads.flatMap(row => row.events.map(event => event.id)),
  })
  return remapRecords(plan, heads, revisions, sources)
}

function split(childRef: SourceRef) {
  const parent = record(1, [pin(0, 2)])
  const child = record(2, [childRef], time(4))
  child.relatedIds = [parent.recordId]
  return restore('split', [parent], [{ ...changed(parent, 1), filing: 'partial' }, child])
}

test('split retains the child range inside the exact parent pin', () => {
  const [parent, child] = split(b).heads
  expect(child!.sourceRefs).toEqual([{ ...b, sourceId: parent!.sourceRefs[0]!.sourceId }])
  expect(child!.relatedIds).toEqual([parent!.recordId])
})

test('split rejects a range inside the source but outside the parent', () => {
  expect(() => split(c)).toThrow(invalid)
})

test('split rejects another real source version with the same text', () => {
  expect(() => split(pin(1, 2, 2))).toThrow(invalid)
})

function reference(...rows: [before: SourceRef[], added: SourceRef[]][]) {
  const initial = rows.map(([before], i) => record(i + 1, before))
  return restore('reference', initial, initial.map((row, i) => ({
    ...changed(row, i + 1), sourceRefs: [...row.sourceRefs, ...rows[i]![1]],
  })))
}

test('a shared reference command deduplicates each prefix without reordering it', () => {
  // Input [b, a, c]. No target actually appends the complete input.
  const result = reference([[a], [b, c]], [[b], [a, c]], [[b, c, a], []])
  expect(result.heads.map(row => row.sourceRefs.map(ref => ref.locator))).toEqual(
    [[a, b, c], [b, a, c], [b, c, a]].map(row => row.map(ref => ref.locator)))
  // Input [b] can leave every record unchanged.
  expect(reference([[a, b], []], [[b, c], []]).revisions).toHaveLength(4)
})

test('reference rejects opposite append orders', () => {
  expect(() => reference([[a], [b, c]], [[a], [c, b]])).toThrow(invalid)
})

test('reference rejects a cycle across three partially overlapping targets', () => {
  expect(() => reference([[c], [a, b]], [[a], [b, c]], [[b], [c, a]])).toThrow(invalid)
})

test('reference rejects a new ref absent from another target', () => {
  expect(() => reference([[a], [b, c]], [[a], [b]])).toThrow(invalid)
})

test('unchanged reference targets must share at least one input', () => {
  expect(() => reference([[a], []], [[b], []])).toThrow(invalid)
})

test('reference cannot be explained by an empty input alone', () => {
  expect(() => reference([[], []])).toThrow(invalid)
})

test.each(['edit', 'event'])('%s can empty a section but cannot remove its key', action => {
  const old = record(1, [])
  const next = changed(old, 1)
  if (action === 'event') next.events = [{
    id: id(50), kind: 'note', body: '补记', occurred: old.occurred, recordedAt: next.modifiedAt,
  }]
  next.sections = { purpose: '', result: '完成' }
  expect(restore(action, [old], [next]).heads[0]!.sections).toEqual(next.sections)
  delete next.sections.purpose
  expect(() => restore(action, [old], [next])).toThrow(invalid)
})
