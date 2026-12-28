import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import { describeSelection, type ReportSourceKind } from '../../../contracts/report.ts'
import type { ReportBaseline } from './history.ts'
import { reportPreviews } from './previews.ts'

function example() {
  const record = { recordId: randomUUID(), version: 1, revisionId: randomUUID() }
  const actor = { id: randomUUID(), spaceId: randomUUID(), sessionId: randomUUID() }
  const selection = { recordIds: [record.recordId] }
  const baseline: ReportBaseline = {
    snapshot: {
      title: '实验简报', version: 1, asOf: '2026-12-28T00:00:00.000Z', selection: '手选',
      citations: [{ code: 'R-1', label: '记录', version: 1 }], comparisons: [],
      statements: [{ kind: 'executed', refs: ['R-1'], text: '一条合成记录' }],
    },
    targets: [{ code: 'R-1', kind: 'record', record }],
  }
  return { actor, selection, baseline }
}

test('a preview is an immutable pair scoped to one login, account, space and exact selection', () => {
  const { actor, selection, baseline } = example()
  const previews = reportPreviews()
  const expected = structuredClone(baseline)
  const key = previews.issue(actor, selection, baseline)
  baseline.targets.length = 0
  for (const field of ['sessionId', 'id', 'spaceId']) {
    expect(() => previews.recall({ ...actor, [field]: randomUUID() }, key, selection)).toThrow('STALE_PREVIEW')
  }
  expect(() => previews.recall(actor, key, { recordIds: [...selection.recordIds, randomUUID()] })).toThrow('STALE_PREVIEW')
  const first = previews.recall(actor, key, selection)
  expect(first).toStrictEqual(expected)
  first.targets.length = 0
  expect(previews.recall(actor, key, selection)).toStrictEqual(expected)
  previews.release(key)
  expect(() => previews.recall(actor, key, selection)).toThrow('STALE_PREVIEW')
})

const sources: ReportSourceKind[] = ['date', 'project', 'date-project', 'view']
test.each(sources)('bind %s to the original IDs and keep manual previews distinct', sourceKind => {
  const { actor, selection, baseline } = example()
  const previews = reportPreviews()
  const scoped = { ...structuredClone(selection), sourceKind }
  const frozen = { ...baseline, snapshot: { ...baseline.snapshot, sourceKind, selection: describeSelection(1, sourceKind) } }
  expect(() => previews.issue(actor, scoped, baseline)).toThrow('INVALID_REPORT_PREVIEW')
  expect(() => previews.issue(actor, selection, frozen)).toThrow('INVALID_REPORT_PREVIEW')
  const manual = previews.issue(actor, selection, baseline)
  const key = previews.issue(actor, scoped, frozen)
  try {
    scoped.recordIds[0] = randomUUID()
    scoped.sourceKind = sourceKind === 'view' ? 'date' : 'view'
    expect(() => previews.recall(actor, key, selection)).toThrow('STALE_PREVIEW')
    for (const other of sources) {
      if (other === sourceKind) continue
      expect(() => previews.recall(actor, key, { ...selection, sourceKind: other })).toThrow('STALE_PREVIEW')
    }
    const original = { sourceKind, ...selection }
    expect(() => previews.recall(actor, manual, original)).toThrow('STALE_PREVIEW')
    expect(previews.recall(actor, manual, selection)).toStrictEqual(baseline)
    expect(previews.recall(actor, key, original)).toStrictEqual(frozen)
  } finally {
    previews.release(key)
    previews.release(manual)
  }
})

test('expiry, replacement and restart require a new confirmation without disturbing a second account', () => {
  const { actor, selection, baseline } = example()
  const other = example()
  let time = 1
  const previews = reportPreviews(() => time)
  const foreign = previews.issue(other.actor, other.selection, other.baseline)
  const keys = Array.from({ length: 5 }, () => previews.issue(actor, selection, baseline))
  expect(() => previews.recall(actor, keys[0]!, selection)).toThrow('STALE_PREVIEW')
  expect(previews.recall(other.actor, foreign, other.selection)).toEqual(other.baseline)
  expect(previews.recall(actor, keys[1]!, selection)).toEqual(baseline)
  expect(() => reportPreviews().recall(actor, keys[1]!, selection)).toThrow('STALE_PREVIEW')
  time += 15 * 60 * 1000
  expect(() => previews.recall(actor, keys[4]!, selection)).toThrow('STALE_PREVIEW')
  for (const key of [...keys, foreign]) previews.release(key)
})

// Script only the database boundary. Exercise the production cache, complete
// pin comparison and record projector with a deterministic monotonic clock.
function citationExample() {
  const { actor, selection, baseline } = example()
  const owner = { ...actor, sessionDeadline: 20 * 60 * 1000 }
  const pin = baseline.targets[0]!
  if (pin.kind !== 'record') throw new Error('Expected record pin')
  const { record } = pin
  const visible = {
    position: 1, code: pin.code, record_id: record.recordId, revision_id: record.revisionId,
    record_version: record.version, run_id: null, measurement_id: null, analysis_id: null,
    sequence: null, selected_version: null, visible_sequence: null, choice: null, measured: null,
  }
  const state = { now: 0, pins: [visible], onRead: () => {} }
  const previews = reportPreviews(() => state.now)
  const key = previews.issue(owner, selection, baseline)
  const query = vi.fn(async (sql: string, args: unknown[]) => {
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|report_pins|report_baselines|operations)\b/i)
    if (sql.includes('WITH pins AS')) {
      expect(sql).toContain('jsonb_array_elements($3::jsonb) WITH ORDINALITY')
      expect(args).toEqual([actor.spaceId, actor.id, JSON.stringify(baseline.targets)])
      return { rows: state.pins }
    }
    if (sql.includes('to_regclass')) return { rows: [{ legacy: false }] }
    if (sql.includes('SELECT snapshot FROM revisions')) {
      expect(args).toEqual([record.recordId, record.version])
      return { rows: [{ snapshot: { ...record, kind: 'note', execution: 'draft', body: '原版',
        occurred: { precision: 'unknown', localDate: null }, sections: {}, events: [] } }] }
    }
    if (sql.includes('field_bindings AS data')) {
      state.onRead()
      return { rows: [{ data: null }] }
    }
    throw new Error('Unexpected query')
  })
  const read = () => previews.citation({ actor: owner, db: { query } as unknown as PoolClient }, key, selection, 'R-1')
  return { query, state, owner, read, release: () => previews.release(key) }
}

test('a failed visibility check cannot read even a single record or invalidate a later retry', async () => {
  const { state, query, read, release } = citationExample()
  try {
    const pins = state.pins
    for (const rows of [[], [{ ...pins[0]!, revision_id: randomUUID() }]]) {
      state.pins = rows
      await expect(read()).rejects.toThrow('NOT_FOUND')
    }
    expect(query).toHaveBeenCalledTimes(2)
    state.pins = pins
    const record = { kind: 'record', code: 'R-1', version: 1, body: '原版', sections: {}, fields: [] }
    await expect(read()).resolves.toStrictEqual(record)
    state.now = 15 * 60 * 1000 - 1
    await expect(read()).resolves.toStrictEqual(record)
    state.now++
    await expect(read()).rejects.toThrow('STALE_PREVIEW')
  } finally { release() }
})

test.each(['expiry', 'eviction', 'session'])('withhold a finished read on mid-read %s', async reason => {
  const { state, owner, read, release } = citationExample()
  try {
    if (reason === 'session') owner.sessionDeadline = 1000
    state.onRead = () => {
      if (reason === 'eviction') release()
      else state.now = reason === 'expiry' ? 15 * 60 * 1000 : owner.sessionDeadline
    }
    await expect(read()).rejects.toThrow('STALE_PREVIEW')
  } finally { release() }
})
