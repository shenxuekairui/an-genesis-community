import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import { checkUndos } from '../batches/compensations.ts'
import type { BatchHistory } from '../batches/history.ts'
import { undoDependencies } from '../batches/undo-dependencies.ts'
import { inspectImpact } from '../recovery/trash-impact.ts'
import { impact } from './commands.ts'
import { hasReportHistory } from './report-dependencies.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const target = { kind: 'record', id: uuid(1), version: 2 }
const change = { recordId: target.id, revisionId: uuid(2), version: 2, body: '复核', events: [] }
const group = { id: change.revisionId, action: 'edit', snapshot: change, current: change,
  before: { ...change, revisionId: uuid(3), version: 1, body: '最初' },
  beforeFields: null, currentFields: null, originalFields: null, undone: false, trashed: false }

// Script query results to exercise the application decisions. The live SQL,
// including the 026 migration boundary, is covered by report-protection.pg.ts.
function context(present: number, reports: string[] = [], indexValid = true) {
  const query = vi.fn(async (sql: string, _args: unknown[]) => {
    if (sql.includes("to_regclass('review_rejections')")) return { rows: [{ present: 0 }] }
    if (sql.includes('to_regclass')) return { rows: [{ present }] }
    if (sql.includes('WITH selected AS')) return { rows: [{ referenced: reports.length > 0 }] }
    if (sql.includes('SELECT r.id,r.action')) return { rows: [group] }
    if (sql.includes('SELECT DISTINCT r.id,r.version')) return { rows: [] }
    if (sql.includes('SELECT event_id FROM run_samples')) return { rows: reports.map(event_id => ({ event_id })) }
    if (sql.includes('SELECT version FROM (')) return { rows: [{ version: 2 }] }
    if (sql.includes('WITH history AS')) return { rows: [{ valid: true }] }
    if (sql.includes('WITH expected AS')) return { rows: [{ valid: indexValid }] }
    if (sql.includes('WITH dependencies AS')) return { rows: [{ versions: 2, snapshots: 0 }] }
    throw new Error('UNEXPECTED_QUERY')
  })
  const db = { query } as unknown as PoolClient
  return { db, calls: query.mock.calls, ctx: { db, actor: { id: uuid(4), spaceId: uuid(5) },
    storage: { root: '', quotaBytes: 0, freeReserveBytes: 0, maxFileBytes: 0 } } }
}

test('026 omits report table references from all three statements before PostgreSQL parses them', async () => {
  const { db, calls, ctx } = context(0)
  expect(await undoDependencies(db, uuid(6), 1)).toEqual([])
  expect((await impact(ctx, change.revisionId)).summary.compensationRequired).toBe(false)
  expect(await inspectImpact(db, target)).toMatchObject({ snapshots: 0 })
  for (const [sql] of calls) {
    if (!sql.includes('to_regclass')) expect(sql).not.toMatch(/report_(baselines|pins|revisions)/)
  }
})

test('incomplete migrations and a missing report index row do not silently remove holds', async () => {
  for (const n of [1, 2]) await expect(hasReportHistory(context(n).db)).rejects.toThrow('INVALID_RESTORE_INDEXES')
  const { db, calls, ctx } = context(3, [], false)
  await expect(inspectImpact(db, target)).rejects.toThrow('INVALID_RESTORE_INDEXES')
  await expect(impact(ctx, change.revisionId)).rejects.toThrow('INVALID_RESTORE_INDEXES')
  await expect(undoDependencies(db, uuid(6), 1)).rejects.toThrow('INVALID_RESTORE_INDEXES')
  expect(calls.some(([sql]) => /WITH dependencies AS|SELECT event_id FROM run_samples|WITH selected AS/.test(sql))).toBe(false)
})

test('a historical pass checks the full index once and carries no state to the next pass', async () => {
  const batches: BatchHistory[] = [{ batchId: uuid(8), rowKind: 'run', groups: [10, 20].map(n => ({
    operationId: uuid(n), undoOperationId: uuid(n + 1), rowCount: 1,
    rows: [{ rowId: uuid(n + 2), targetId: uuid(n + 3), childOperationId: uuid(n + 4) }],
  })) }]
  const { db, calls } = context(3)
  const { signal } = new AbortController()
  await checkUndos(db, [], signal)
  expect(calls).toHaveLength(0)
  for (const iteration of [1, 2]) {
    await checkUndos(db, batches, signal)
    expect(calls.filter(([sql]) => sql.includes('WITH expected AS'))).toHaveLength(iteration)
    const groups = calls.filter(([sql]) => sql.includes('WITH selected AS'))
    expect(groups).toHaveLength(2 * iteration)
    expect(groups.slice(-2).map(([, args]) => args)).toEqual([[uuid(8), 1, true], [uuid(8), 2, true]])
  }
  const broken = context(3, [], false)
  await expect(checkUndos(broken.db, batches, signal)).rejects.toThrow('INVALID_RESTORE_INDEXES')
  expect(broken.calls.some(([sql]) => sql.includes('WITH selected AS'))).toBe(false)
})

test('historical compensation uses the same ownership boundary as a live continuation', async () => {
  const { db, calls } = context(3, [uuid(7)])
  for (const historical of [false, true]) {
    expect(await undoDependencies(db, uuid(6), 2, historical)).toEqual(['referenced'])
    const [sql, args] = calls.at(-1)!
    expect(args).toEqual([uuid(6), 2, historical])
    expect(sql).toContain('owned JOIN report_pins USING(space_id,record_id)')
    expect(sql).toContain('members JOIN report_pins USING(space_id,measurement_id)')
    expect(sql).not.toContain('anchors JOIN report_pins')
  }
})

test('edition changes alter the private preview token while leaving public references unchanged', async () => {
  const read = async (operations: string[]) => {
    const { ctx, calls } = context(3, operations)
    const { summary } = await impact(ctx, change.revisionId)
    const [sql, args] = calls.at(-1)!
    expect(args).toEqual([[change.revisionId]])
    expect(sql).toContain('p.revision_id=ANY($1::uuid[])')
    expect(sql).toContain('(e.space_id,e.analysis_id,e.seq)=(p.space_id,p.analysis_id,p.sequence)')
    expect(sql).not.toContain('visible_analyses')
    for (const op of operations) expect(JSON.stringify(summary)).not.toContain(op)
    return summary
  }
  const original = await read([])
  const saved = await read([uuid(8)])
  const edited = await read([uuid(8), uuid(9)])
  expect(original.compensationRequired).toBe(false)
  expect(saved).toMatchObject({ compensationRequired: true, blocked: null, references: [] })
  expect(edited).toEqual({ ...saved, preview: expect.any(String) })
  expect(new Set([original.preview, saved.preview, edited.preview]).size).toBe(3)
})
