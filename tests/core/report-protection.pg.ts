import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { NewBatchWrite } from '../../contracts/batches.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashHolds } from '../../contracts/trash-holds.ts'
import type { TrashPreview, TrashPreviewRequest } from '../../contracts/trash-preview.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { readBackupBatches } from '../../server/src/batches/audit.ts'
import { undoDependencies } from '../../server/src/batches/undo-dependencies.ts'
import { enterBusiness } from '../../server/src/identity/service.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { impact as revisionImpact } from '../../server/src/records/commands.ts'
import { command } from '../../server/src/records/store.ts'
import { readBackupReports } from '../../server/src/recovery/restore-reports.ts'
import { inspectImpact } from '../../server/src/recovery/trash-impact.ts'
import { createReportHistory, type ReportReceipt } from '../../server/src/reports/history.ts'
import { pgReportHistoryStore } from '../../server/src/reports/history-store.ts'
import { batch, business, clearLedger, write, type Fixture } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const history = createReportHistory(pgReportHistoryStore)
let f: Fixture
beforeAll(async () => { f = await sourceFixture() })

// The synthetic spaces are private to this fixture. Leave 027 empty between
// examples, including when the downgrade example runs out of declaration order.
afterEach(async () => {
  if (!f) return
  await transaction(f.owner, async db => {
    for (const table of ['report_pins', 'report_revisions', 'report_baselines']) {
      await db.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
    }
    await db.query("DELETE FROM operations WHERE space_id=$1 AND route LIKE 'POST /api/v1/reports%'", [f.alpha.spaceId])
  })
})

afterAll(async () => {
  if (!f) return
  try {
    await f.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [f.alpha.spaceId])
    await f.owner.query('DELETE FROM analysis_events WHERE space_id=$1', [f.alpha.spaceId])
    await clearLedger(f)
  } finally { await f.close() }
})

async function request<T>(path: string, status: number, payload?: object, actor = f.alpha) {
  const reply = await f.app.inject({
    method: !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST',
    url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && { 'idempotency-key': randomUUID() }) },
  })
  expect(reply.statusCode, path).toBe(status)
  if (status === 409) expect(reply.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
  return reply.json<T>()
}

// Use the report service with the same account lock, RLS and command receipt
// as report-history.pg.ts. The affected actions run through the HTTP routes.
async function freeze(recordId: string) {
  const selection = { recordIds: [recordId] }
  const receipt = await business(f, f.alpha, ctx => command(ctx, 'POST /api/v1/reports', selection,
    () => history.create(ctx, selection))) as ReportReceipt
  return receipt.reportId
}

function edit(reportId: string) {
  const change = { baseVersion: 1, body: '见 R-1，请核对。' }
  return business(f, f.alpha, ctx => command(ctx, 'POST /api/v1/reports/' + reportId + '/edit', change,
    () => history.edit(ctx, reportId, change)))
}

const read = (id: string) => business(f, f.alpha, ctx => history.read(ctx, id))
const preview = (target: TrashPreviewRequest) => request<TrashPreview>('/trash/preview', 200, target)
const note = () => request<RecordReceipt>('/records', 201, { kind: 'note', body: '合成初稿' })
type Impact = { preview: string, compensationRequired: boolean, blocked: string | null }
const impact = (record: RecordReceipt) => request<Impact>('/revisions/' + record.revisionId + '/impact', 200)

async function submit(input: NewBatchWrite, actor = f.alpha, operationId = randomUUID()) {
  const receipt = await write(f, actor, input, operationId)
  return { ref: { batchId: receipt.batchId, operationId }, first: receipt.rows[0]!.targetId }
}
type Group = Awaited<ReturnType<typeof submit>>
const undoPreview = ({ ref }: Group, actor = f.alpha) =>
  request<{ blockers: string[] }>('/batches/undo-preview', 200, ref, actor)
const undo = ({ ref }: Group, status: number) => request('/batches/undo', status, { ...ref, confirmed: true })

test('026 retains the original batch, undo and impact paths without parsing a 027 table', async () => {
  const local = cluster('test')
  try {
    await migrate(local, 26)
    const row = await note()
    expect((await impact(row)).blocked).toBeNull()
    expect((await preview({ kind: 'record', id: row.recordId, version: 1 })).counts.snapshots).toBe(0)
    expect((await undoPreview(await submit(batch('run')))).blockers).toEqual([])
  } finally { await migrate(local) }
})

test('a frozen run blocks its batch only in its own space, even during historical validation', async () => {
  const input = batch('run')
  const group = await submit(input)
  const other = await submit(input, f.beta, group.ref.operationId)
  const record = await business(f, f.alpha, async ({ db }) => (await db.query<{ id: string }>(
    'SELECT record_id AS id FROM runs WHERE space_id=current_space() AND id=$1', [group.first])).rows[0]!)
  expect((await undoPreview(group)).blockers).toEqual([])
  const report = await freeze(record.id)
  await undo(group, 409)
  expect((await undoPreview(group)).blockers).toEqual(['referenced'])
  expect((await undoPreview(other, f.beta)).blockers).toEqual([])
  expect(await business(f, f.alpha, ({ db }) => undoDependencies(db, group.ref.batchId, 1, true))).toEqual(['referenced'])
  expect((await read(report)).snapshot.citations).toMatchObject([{ code: 'R-1', version: 1 }])
})

test.each([false, true])('shared run protects the continuation only when its measurement was frozen (%s)', async pinTail => {
  const source = batch('reading')
  const sourceRowIds = source.request.rows.map(row => row.rowId)
  function input(i: number, afterOperationId?: string): NewBatchWrite {
    const row = source.request.rows[i]!
    const selectedRowIds = [row.rowId]
    return { request: { ...source.request, rows: [row], selectedRowIds,
      ...(afterOperationId ? { afterOperationId } : { sourceRowIds }) },
    execution: { ...source.execution!, confirmedRowIds: selectedRowIds } }
  }
  const first = await submit(input(0))
  const { record } = await request<Measurement>('/measurements/' + first.first, 200)
  const original = await freeze(record.recordId)
  const tail = await submit(input(1, first.ref.operationId))
  expect((await undoPreview(tail)).blockers).toEqual([])
  if (pinTail) {
    const report = await freeze(record.recordId)
    await withDamagedIndex(async db => {
      // Both measurements share one run. Remove exactly the continuation's
      // pin, leaving the R pin and the earlier measurement untouched.
      const result = await db.query(`DELETE FROM report_pins
        WHERE space_id=current_space() AND report_id=$1 AND measurement_id=$2`, [report, tail.first])
      expect(result.rowCount).toBe(1)
      await enterBusiness(db)
      for (const historical of [false, true]) {
        await expect(undoDependencies(db, tail.ref.batchId, 2, historical)).rejects.toThrow('INVALID_RESTORE_INDEXES')
      }
    })
  }
  await undo(tail, pinTail ? 409 : 201)
  if (pinTail) {
    expect((await undoPreview(tail)).blockers).toEqual(['referenced'])
    await request('/measurements/' + tail.first, 200)
  } else {
    expect((await undoPreview(first)).blockers).toEqual(['referenced'])
    await request('/measurements/' + tail.first, 404)
    await business(f, f.alpha, ({ db }) => readBackupBatches(db, new AbortController().signal))
  }
  const historical = await business(f, f.alpha, ({ db }) => undoDependencies(db, tail.ref.batchId, 2, true))
  expect(historical).toEqual(pinTail ? ['referenced'] : [])
  expect((await read(original)).snapshot.citations.map(c => c.code)).toEqual(['R-1', 'M-1'])
  const counts = (await preview({ kind: 'record', id: record.recordId, version: 1 })).counts
  expect(counts.snapshots).toBe(pinTail ? 2 : 1)
})

test('undo of the exact pinned edit requires refreshed consent, preserving frozen prose and later unpinned edits', async () => {
  const original = await note()
  const path = '/records/' + original.recordId
  const changed = await request<RecordReceipt>(path, 200, { baseVersion: 1, changes: { body: '简报引用的正文' } })
  const before = await impact(changed)
  expect(before.compensationRequired).toBe(false)
  const id = await freeze(original.recordId)
  const pinned = await impact(changed)
  expect(pinned).toMatchObject({ blocked: null, compensationRequired: true, references: [] })
  expect(pinned.preview).not.toBe(before.preview)
  expect(JSON.stringify(pinned)).not.toContain(id)
  const reverse = (preview: string, status: number, confirmCompensation = true) =>
    request('/revisions/' + changed.revisionId + '/undo', status,
      { preview, baseVersion: 2, reason: '合成复核', confirmCompensation })
  await reverse(before.preview, 409)
  await reverse(pinned.preview, 409, false)
  await edit(id)
  await reverse(pinned.preview, 409)
  await reverse((await impact(changed)).preview, 200)
  expect(await request(path, 200)).toMatchObject({ version: 3, body: '合成初稿' })
  const next = await request<RecordReceipt>(path, 200, { baseVersion: 3, changes: { body: '另一版' } })
  expect((await impact(next)).compensationRequired).toBe(false)
  expect(await business(f, f.alpha, ctx => history.citation(ctx, id, 2, 'R-1')))
    .toMatchObject({ version: 2, body: '简报引用的正文' })
})

test('one baseline counts once across edits, survives soft deletion and prevents a permanent purge', async () => {
  const row = await note()
  const target = { kind: 'record', id: row.recordId, version: 1 } as const
  const before = await preview(target)
  const id = await freeze(row.recordId)
  await edit(id)
  expect((await impact(row)).blocked).toBe('DEPENDENT_CREATION')
  expect((await preview(target)).counts).toMatchObject({ snapshots: 1, activeRecords: 0, historicalRecords: 0 })
  await request('/trash/preview', 404, target, f.beta)
  await request('/trash', 409, { preview: before, confirm: true })
  const moved = await request<TrashEntry>('/trash', 201, { preview: await preview(target), confirm: true })
  const path = '/trash/' + moved.trashId
  await expect(read(id)).rejects.toThrow('NOT_FOUND')
  const holds = await request<TrashHolds>(path + '/holds', 200)
  expect(holds.holds).toEqual(['EXPORT_SNAPSHOT'])
  expect(holds.counts.snapshots).toBe(1)
  await request(path + '/purge', 409, { preview: holds, confirmPermanent: true, acknowledgeCopies: true })
  await request(path + '/restore', 200, { confirm: true })
  expect(await read(id)).toMatchObject({ version: 2 })
  await request('/exports/preview', 201, { kind: 'record', targets: [row.recordId], versions: [1],
    formats: ['markdown'], includeFileIds: [], excludeRefs: [], redactions: [] })
  expect((await preview(target)).counts.snapshots).toBe(2)
})

test('an older input is retained through an analysis event even when the R pin has removed the source', async () => {
  const { sourceId } = await request<{ sourceId: string }>('/sources', 201, { kind: 'text', text: '旧依据' })
  const target = { kind: 'source', id: sourceId, version: 1 } as const
  const run = await request<RecordReceipt>('/records', 201, { kind: 'experiment', body: '原运行',
    execution: 'ended', confirmExecution: true, sourceRefs: [{ sourceId, version: 1 }] })
  await request('/records/' + run.recordId, 200, { baseVersion: 1, changes: { sourceRefs: [] } })
  const unrelated = await freeze(run.recordId)
  const revise = { action: 'revise', inputs: { runs: [run], measurementIds: [] },
    label: '合成分析', body: '结果甲', readings: [] }
  const { analysisId } = await request<AnalysisEvent>('/analysis-events', 201, { ...revise, baseSequence: 0 })
  expect((await preview(target)).counts.snapshots).toBe(0)
  const undecided = await freeze(run.recordId)
  const select = { action: 'select', analysisId, version: 1, reason: '冻结前选择' }
  await request('/analysis-events', 201, { ...select, baseSequence: 1 })
  await request('/analysis-events', 201, { ...revise, baseSequence: 2, analysisId, body: '结果乙' })
  const chosen = await freeze(run.recordId)
  await request('/analysis-events', 201, { ...select, baseSequence: 3, version: 2, reason: '后来选择' })
  const current = await preview(target)
  expect(current.counts).toMatchObject({ activeRecords: 0, historicalRecords: 1, snapshots: 2 })
  const moved = await request<TrashEntry>('/trash', 201, { preview: current, confirm: true })
  expect((await read(unrelated)).snapshot.citations).toHaveLength(1)
  await expect(read(undecided)).rejects.toThrow('NOT_FOUND')
  await expect(read(chosen)).rejects.toThrow('NOT_FOUND')
  const backup = await business(f, f.alpha, ({ db }) => readBackupReports(db))
  expect(backup.map(report => report.reportId).sort()).toEqual([unrelated, undecided, chosen].sort())
  await request('/trash/' + moved.trashId + '/restore', 200, { confirm: true })
  expect(await business(f, f.alpha, ctx => history.citation(ctx, chosen, 1, 'A-1')))
    .toMatchObject({ version: 3, selectedVersion: 1, body: '结果甲' })
})

async function withDamagedIndex(work: (db: PoolClient) => Promise<void>) {
  const db = await f.owner.connect()
  try {
    await db.query('BEGIN')
    await db.query("SELECT set_config('eln.space_id',$1,true)", [f.alpha.spaceId])
    await work(db)
  } finally {
    try { await db.query('ROLLBACK') } finally { db.release() }
  }
}

test.each(['missing', 'extra'])('a %s physical pin cannot silently change a report hold', async problem => {
  const row = await note()
  const id = await freeze(row.recordId)
  const target = { kind: 'record', id: row.recordId, version: 1 } as const
  const actor = await business(f, f.alpha, async ({ actor: { id, spaceId } }) => ({ id, spaceId }))
  await withDamagedIndex(async db => {
    const result = problem === 'missing'
      ? await db.query('DELETE FROM report_pins WHERE space_id=current_space() AND report_id=$1', [id])
      : await db.query(`INSERT INTO report_pins(space_id,report_id,position,code,record_id,revision_id)
          SELECT space_id,report_id,2,'R-2',record_id,revision_id FROM report_pins
          WHERE space_id=current_space() AND report_id=$1 AND code='R-1'`, [id])
    expect(result.rowCount).toBe(1)
    await enterBusiness(db)
    await expect(inspectImpact(db, target)).rejects.toThrow('INVALID_RESTORE_INDEXES')
    await expect(revisionImpact({ db, actor, storage: f.storage }, row.revisionId))
      .rejects.toThrow('INVALID_RESTORE_INDEXES')
  })
  expect((await preview(target)).counts.snapshots).toBe(1)
  expect((await impact(row)).blocked).toBe('DEPENDENT_CREATION')
})
