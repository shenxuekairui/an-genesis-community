import { expect, test } from 'vitest'
import type { RecordDetail, SourceRef } from '../../../contracts/records.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { planRestoreIds } from './restore-ids.ts'
import { remapRecords, type BackupRevision } from './restore-records.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const time = (n: number) => '2026-12-23T00:00:0' + n + '.000Z'
const literal = '原文 ' + id(1) + ' / ' + id(3)
const range = (end: number): SourceRef => ({
  sourceId: id(3), version: 1, locator: { kind: 'text', start: 1, end },
})

function fixture() {
  const sources: SourceDetail[] = [1, 2].map(version => ({
    sourceId: id(3), version, parentVersion: version === 1 ? null : 1, createdAt: time(0),
    source: { kind: 'text', text: version === 1 ? '甲🧪乙' : '派生' }, files: [], note: null,
  }))
  const other: RecordDetail = {
    recordId: id(2), revisionId: id(10), version: 1, kind: 'note', execution: 'draft', filing: 'unfiled',
    body: '参照', sections: {}, occurred: { precision: 'unknown', localDate: null },
    events: [], relatedIds: [], mergedIds: [], mergedInto: null, sourceRefs: [], createdAt: time(0), modifiedAt: time(0),
  }
  const first: RecordDetail = {
    ...other, kind: 'experiment', execution: 'running', runId: id(4), body: literal,
    recordId: id(1), revisionId: id(11), createdAt: time(1), modifiedAt: time(1),
    relatedIds: [id(2)], sourceRefs: [range(3)],
  }
  const event: RecordDetail['events'][number] = {
    id: id(5), recordedAt: time(2), kind: 'return', body: literal,
    occurred: { precision: 'day', localDate: '2026-12-23' }, sourceRefs: [range(2)],
  }
  const second = { ...first, revisionId: id(12), version: 2, modifiedAt: time(2), events: [event] }
  const third = { ...second, revisionId: id(13), version: 3, modifiedAt: time(3), body: '订正',
    sourceRefs: [{ sourceId: id(3), version: 2 }] }
  const fourth = { ...second, revisionId: id(14), version: 4, modifiedAt: time(4) }
  const fifth = { ...third, revisionId: id(15), version: 5, modifiedAt: time(5) }
  const revisions = [other, first, second, third, fourth, fifth].map<BackupRevision>((snapshot, i) => ({
    snapshot: structuredClone(snapshot), authorId: id(6), createdAt: snapshot.modifiedAt, operationId: id(20 + i),
    action: ['create', 'create', 'event', 'edit', 'undo', 'restore'][i]!,
    reason: i >= 3 ? literal : null, evidence: i === 3 ? [range(3)] : [],
    undoes: i === 4 ? id(13) : null, restores: i === 5 ? id(13) : null,
  }))
  const heads = [structuredClone(fifth), structuredClone(other)]
  function restore() {
    const plan = planRestoreIds([
      { kind: 'record', id: id(1) }, { kind: 'record', id: id(2) }, { kind: 'source', id: id(3) },
      { kind: 'run', id: id(4) }, { kind: 'actor', id: id(6) },
      ...revisions.map(row => ({ kind: 'revision' as const, id: row.snapshot.revisionId })),
    ], undefined, { operationIds: revisions.map(row => row.operationId), eventIds: [id(5)] })
    return { plan, ...remapRecords(plan, heads, revisions.toReversed(), sources) }
  }
  return { heads, revisions, sources, restore }
}

test('rekeys historical references, events and reversal targets while leaving literal IDs intact', () => {
  const input = fixture()
  const before = structuredClone(input.revisions)
  const { plan, heads, revisions } = input.restore()
  const recordId = plan.remap('record', id(1))
  const sourceId = plan.remap('source', id(3))
  const chain = revisions.filter(row => row.snapshot.recordId === recordId)
  expect(revisions).toHaveLength(6)
  expect(chain.map(row => row.snapshot.version)).toEqual([1, 2, 3, 4, 5])
  for (const [i, row] of chain.entries()) {
    const original = before[i + 1]!
    expect(row).toEqual({
      ...original, operationId: plan.privateId('operation', original.operationId), authorId: plan.remap('actor', id(6)),
      undoes: i === 3 ? plan.remap('revision', id(13)) : null,
      restores: i === 4 ? plan.remap('revision', id(13)) : null,
      evidence: original.evidence.map(ref => ({ ...ref, sourceId })),
      snapshot: {
        ...original.snapshot, recordId, runId: plan.remap('run', id(4)),
        revisionId: plan.remap('revision', original.snapshot.revisionId), relatedIds: [plan.remap('record', id(2))],
        sourceRefs: original.snapshot.sourceRefs.map(ref => ({ ...ref, sourceId })),
        events: original.snapshot.events.map(event => ({
          ...event, id: plan.privateId('event', id(5)), sourceRefs: [{ ...range(2), sourceId }],
        })),
      },
    })
  }
  expect(heads).toHaveLength(2)
  expect(heads.find(row => row.recordId === recordId)).toEqual(chain[4]!.snapshot)
  expect(input.revisions).toEqual(before)
})

const faults: [string, (input: ReturnType<typeof fixture>) => void][] = [
  ['invented undo body', ({ revisions }) => { revisions[4]!.snapshot.body = '未发生' }],
  ['invented restore body even when head agrees', ({ revisions, heads }) => {
    heads[0]!.body = revisions[5]!.snapshot.body = '未发生'
  }],
  ['undo appended event', ({ revisions }) => { revisions[4]!.undoes = id(12) }],
  ['losing run identity', ({ revisions }) => { delete revisions[2]!.snapshot.runId }],
  ['mislabelled history with altered content', ({ revisions }) => {
    revisions[3]!.action = 'archive'
    revisions[3]!.evidence = []
  }],
  ['missing intermediate version', ({ revisions }) => revisions.splice(4, 1)],
  ['undo from another record', ({ revisions }) => { revisions[4]!.undoes = id(10) }],
  ['restore from another record', ({ revisions }) => { revisions[5]!.restores = id(10) }],
  ['self restore target', ({ revisions }) => { revisions[5]!.restores = id(15) }],
  ['dangling record link', ({ revisions }) => { revisions[1]!.snapshot.relatedIds = [id(99)] }],
  ['missing source version', ({ revisions }) => { revisions[1]!.snapshot.sourceRefs[0]!.version = 3 }],
  ['evidence beyond Unicode length', ({ revisions }) => { revisions[3]!.evidence = [range(4)] }],
  ['rewritten event', ({ revisions }) => { revisions[3]!.snapshot.events[0]!.body = '篡改' }],
  ['lost event', ({ revisions }) => { revisions[4]!.snapshot.events = [] }],
  ['head disagrees with latest revision', ({ heads }) => { heads[0]!.body = '错位' }],
]
test.each(faults)('refuses %s', (_, corrupt) => {
  const input = fixture()
  corrupt(input)
  expect(input.restore).toThrow(/^INVALID_RESTORE_RECORDS$/)
})
