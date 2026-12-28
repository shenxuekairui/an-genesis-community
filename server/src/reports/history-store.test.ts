import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import { buildReportFacts } from './facts.ts'
import { createReportHistory } from './history.ts'
import { pgReportHistoryStore as store } from './history-store.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const actor = { spaceId: uuid(1), id: uuid(2) }
const reportId = uuid(3)
const operation = uuid(4)
const run = { recordId: uuid(5), revisionId: uuid(6), version: 3, runId: uuid(7) }
const earlier = { ...run, revisionId: uuid(8), version: 2 }
const measurementId = uuid(9)
const analysisId = uuid(10)
const note = { recordId: uuid(11), revisionId: uuid(12), version: 1 }
const { snapshot, targets } = buildReportFacts({
  title: '合成简报', version: 1, selection: '含旧版测量', asOf: '2026-12-23T06:12:01.123Z',
  records: [
    { ...run, label: '实验', kind: 'experiment', execution: 'ended', returns: [], fields: [] },
    { ...note, label: '讨论', kind: 'discussion', execution: 'draft', returns: [], fields: [] },
  ],
  measurements: [{ measurementId, record: earlier, label: '次日回传', assets: [],
    readings: [{ label: '浓度', status: 'quantified', raw: '0.100', unit: 'M' }] }],
  analyses: [
    { analysisId, sequence: 3, latestVersion: 2, selectedVersion: 1, recordIds: [run.recordId],
      selected: { action: 'revise', analysisId, version: 1, sequence: 1, baseSequence: 0,
        label: '早期版', body: '不应带出', inputs: { runs: [earlier], measurementIds: [measurementId] }, readings: [] } },
    { analysisId: uuid(13), sequence: 1, latestVersion: 1, selectedVersion: null,
      selected: null, recordIds: [run.recordId] },
  ],
})
const baseline = { snapshot, targets }
const first = { version: 1, body: '', restores: null }
const second = { version: 2, body: '核对 M-1 与 A-1。', restores: null }
const head = { version: 3, body: '请复查。', restores: null }
const row = { spaceId: actor.spaceId, reportId, ...baseline, ...head }
const empty = {
  record_id: null, revision_id: null, measurement_id: null, analysis_id: null, sequence: null, selected_version: null,
  record_version: null, run_id: null, measured: null, visible_sequence: null, choice: null,
}
const pins = [
  { ...empty, position: 1, code: 'R-1', record_id: run.recordId, revision_id: run.revisionId,
    record_version: 3, run_id: run.runId },
  { ...empty, position: 2, code: 'R-2', record_id: note.recordId, revision_id: note.revisionId, record_version: 1 },
  { ...empty, position: 3, code: 'M-1', record_id: earlier.recordId, revision_id: earlier.revisionId,
    record_version: 2, run_id: earlier.runId, measurement_id: measurementId, measured: earlier },
  { ...empty, position: 4, code: 'A-1', analysis_id: analysisId, sequence: 3, selected_version: 1,
    visible_sequence: 3, choice: 1 },
  { ...empty, position: 5, code: 'A-2', analysis_id: uuid(13), sequence: 1, visible_sequence: 1 },
]

// Read-only scripted results at the pg boundary. No SQL interpreter, mutable
// substitute database or live connection. RLS, locking and rollback need PG.
function fixture(...responses: (readonly unknown[] | number | Error)[]) {
  const query = vi.fn(async (sql: string, _args: unknown[]) => {
    expect(sql).toContain('current_space()')
    expect(sql).not.toMatch(/\b(?:UPDATE|DELETE|BEGIN|END|COMMIT|ROLLBACK|SET)\b/i)
    const response = responses.shift()
    if (response === undefined) throw new Error('UNEXPECTED_QUERY')
    if (response instanceof Error) throw response
    return typeof response === 'number' ? { rows: [], rowCount: response } :
      { rows: structuredClone(response), rowCount: response.length }
  })
  const ctx = { db: { query } as unknown as PoolClient, actor, operation }
  return { ctx, query, calls: query.mock.calls }
}

const write = (head: number, written = true, restored = true) => [{ head, written, restored }]

// jsonb preserves array order but not the order of keys in a record receipt.
function parameters([space, report, json, ...rest]: unknown[]) {
  if (typeof json !== 'string') throw new Error('EXPECTED_JSON_PARAMETER')
  return [space, report, JSON.parse(json), ...rest]
}

test('one baseline, ordinality-based retention index and first edition in the caller transaction', async () => {
  const { ctx, calls } = fixture(1, pins.length, pins, write(0))
  await store.create(ctx, reportId, baseline, first)
  expect(calls).toHaveLength(4)
  const [base, values] = calls[0]!
  const [index, key] = calls[1]!
  const [resolve, scope] = calls[2]!
  const [insert, args] = calls[3]!
  expect(base).toContain('INSERT INTO report_baselines')
  expect(values).toEqual([actor.spaceId, actor.id, reportId, JSON.stringify(snapshot), JSON.stringify(targets)])
  expect(index).toContain('INSERT INTO report_pins')
  expect(index).toContain('jsonb_array_elements(b.targets) WITH ORDINALITY')
  expect(index).toContain('record_id,revision_id,measurement_id,analysis_id,sequence,selected_version')
  expect(key).toEqual([reportId])
  expect(scope).toEqual([actor.spaceId, actor.id, reportId])
  expect(resolve).toContain('current_user=\'eln_app\'')
  expect(resolve).toContain('account_id=$2')
  expect(insert).toContain('INSERT INTO report_revisions(space_id,report_id,version,body,restores,author_id,operation_id)')
  expect(insert).toContain('b.targets=$3::jsonb')
  expect(parameters(args)).toEqual([actor.spaceId, reportId, targets, 0, '', null, actor.id, operation])
})

test('create rejects an invalid first revision, an incomplete index or an inaccessible baseline', async () => {
  const { ctx, query } = fixture()
  await expect(store.create(ctx, reportId, baseline, second)).rejects.toThrow('INVALID_INPUT')
  expect(query).not.toHaveBeenCalled()
  for (const results of [[0], [1, 4], [1, 5, []], [1, 5, pins, []]]) {
    const f = fixture(...results)
    await expect(store.create(f.ctx, reportId, baseline, first)).rejects.toThrow('NOT_FOUND')
    expect(f.calls).toHaveLength(results.length)
  }
})

test('reads the requested edition or latest with live dependencies and the frozen selection prefix', async () => {
  const { ctx, calls } = fixture(pins, [{ ...row, ...first }], pins, [row])
  const service = createReportHistory(store)
  expect(await service.read(ctx, reportId, 1)).toEqual({ reportId, ...first, snapshot })
  expect(await service.read(ctx, reportId)).toEqual({ reportId, ...head, snapshot: { ...snapshot, version: 3 } })
  const sql = calls[0]![0]
  for (const clause of ['analysis_inputs', 'visible_analyses', 's.seq<=p.sequence', "s.snapshot->>'action'='select'",
    'ORDER BY s.seq DESC LIMIT 1', 'head.version>=v.version', 'owner.measurement_id=i.input_id',
    "is_trashed('record'", "is_trashed('measurement'", "is_trashed('source'", "e->'sourceRefs'"]) {
    expect(sql).toContain(clause)
  }
  expect(calls[1]![0]).toContain('b.targets=$3::jsonb')
  expect(calls[1]![0]).toContain('ORDER BY v.version DESC LIMIT 1')
  expect(calls[1]![0]).not.toContain('author_id')
  expect(parameters(calls[1]![1])).toEqual([actor.spaceId, reportId, targets, 1])
  expect(parameters(calls[3]![1])).toEqual([actor.spaceId, reportId, targets, null])
})

test('a hidden dependency, incomplete scope or mismatched retention row blocks the whole read and append', async () => {
  const change = (i: number, patch: object) => pins.map((pin, n) => n === i ? { ...pin, ...patch } : pin)
  for (const broken of [[], change(0, { record_version: null }), change(1, { position: 3 }),
    change(2, { measured: null }), change(2, { measured: run }), change(2, { run_id: uuid(40) }),
    change(3, { visible_sequence: null }), change(3, { choice: 2 }), change(3, { record_id: run.recordId }),
    change(4, { choice: 1 }), change(4, { visible_sequence: 2 }), change(0, { selected_version: 1 })]) {
    const { ctx, calls } = fixture(broken, broken)
    expect(await store.read(ctx, reportId)).toBeNull()
    await expect(store.append(ctx, reportId, 1, second)).rejects.toThrow('NOT_FOUND')
    expect(calls).toHaveLength(2)
    expect(calls.every(([sql]) => !sql.includes('report_revisions'))).toBe(true)
  }
})

test('no fallback to a different report, edition, account or target array', async () => {
  for (const wrong of [{ spaceId: uuid(41) }, { reportId: uuid(42) }, { version: 2 },
    { targets: targets.slice(0, -1) }, { snapshot: { ...snapshot, version: 3 } }]) {
    const { ctx } = fixture(pins, [{ ...row, ...wrong }])
    expect(await store.read(ctx, reportId, 3)).toBeNull()
  }
  const incomplete = pins.slice(0, -1)
  const { ctx, calls } = fixture(incomplete, [], incomplete, [])
  expect(await store.read(ctx, reportId, 3)).toBeNull()
  await expect(store.append(ctx, reportId, 1, second)).rejects.toThrow('NOT_FOUND')
  for (const i of [1, 3]) {
    expect(calls[i]![0]).toContain('b.targets=$3::jsonb')
    expect(parameters(calls[i]![1])[2]).toEqual(targets.slice(0, -1))
  }
})

test('restore rechecks retention after both reads and compares the copied body in the append statement', async () => {
  const { ctx, calls } = fixture(pins, [row], pins, [{ ...row, ...second }], pins, write(3))
  const restore = { baseVersion: 3, fromVersion: 2 }
  expect(await createReportHistory(store).restore(ctx, reportId, restore)).toEqual({ reportId, version: 4 })
  expect(calls[4]).toEqual(calls[0])
  const [sql, args] = calls[5]!
  expect(sql).toContain('r.body=$5::text')
  expect(sql).toContain('max(v.version)')
  expect(sql).toContain('WHERE head=$4 AND restored')
  expect(sql).toContain('ON CONFLICT (space_id,report_id,version) DO NOTHING')
  expect(sql).not.toContain(second.body)
  expect(parameters(args)).toEqual([actor.spaceId, reportId, targets, 3, second.body, 2, actor.id, operation])
  const hidden = fixture(pins, [row], pins, [{ ...row, ...second }], [])
  await expect(createReportHistory(store).restore(hidden.ctx, reportId, restore)).rejects.toThrow('NOT_FOUND')
  const failed = fixture(pins, write(3, false, false))
  await expect(store.append(failed.ctx, reportId, 3, { ...second, version: 4, restores: 2 })).rejects.toThrow('NOT_FOUND')
})

test('only a stale head or a competing version insert returns false, other faults propagate', async () => {
  const fault = Object.assign(new Error('unique operation'), { code: '23505' })
  const { ctx, calls } = fixture(pins, write(2, false), pins, write(1, false), pins, fault)
  await expect(store.append(ctx, reportId, 2, second)).rejects.toThrow('INVALID_INPUT')
  expect(calls).toHaveLength(0)
  expect(await store.append(ctx, reportId, 1, second)).toBe(false)
  expect(await store.append(ctx, reportId, 1, second)).toBe(false)
  await expect(store.append(ctx, reportId, 1, second)).rejects.toBe(fault)
})
