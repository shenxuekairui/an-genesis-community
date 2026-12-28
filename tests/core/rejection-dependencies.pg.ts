import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { BatchReceipt, NewBatchWrite } from '../../contracts/batches.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { isRejectionBasis, type RejectionBasis } from '../../contracts/review-rejections.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashHolds } from '../../contracts/trash-holds.ts'
import type { TrashPreview, TrashPreviewRequest } from '../../contracts/trash-preview.ts'
import { undoDependencies } from '../../server/src/batches/undo-dependencies.ts'
import { batch, business, clearLedger, type Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

let f: Fixture
const author = randomUUID()
const keys: string[] = []
beforeAll(async () => {
  f = await sourceFixture()
  await f.owner.query('INSERT INTO space_authors(space_id,id) VALUES ($1,$2)', [f.alpha.spaceId, author])
})
afterAll(async () => {
  if (!f) return
  try {
    for (const table of ['review_rejection_undos', 'review_rejections', 'trash_entries']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
    }
    await clearLedger(f)
    for (const table of ['events', 'runs']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
    }
    await clearSynthetic(f, keys)
  } finally { await f.close() }
})

async function request<T>(path: string, status: number, payload?: object, actor = f.alpha, key = randomUUID()) {
  if (payload) keys.push(key)
  const reply = await f.app.inject({
    method: !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST',
    url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && { 'idempotency-key': key }) },
  })
  expect(reply.statusCode, path).toBe(status)
  if (status === 409) expect(reply.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
  expect(reply.body).not.toMatch(/合成拒绝理由|合成撤销理由/)
  return reply.json<T>()
}

async function source() {
  const { sourceId, version } = await request<SourceReceipt>('/sources', 201, { kind: 'text', text: '依据甲与依据乙' })
  return { sourceId, version }
}
const note = () => request<RecordReceipt>('/records', 201, { kind: 'note', body: '合成初稿' })
const preview = (target: TrashPreviewRequest) => request<TrashPreview>('/trash/preview', 200, target)
const move = async (preview: TrashPreview) => '/trash/' +
  (await request<TrashEntry>('/trash', 201, { preview, confirm: true })).trashId
type Impact = { preview: string, compensationRequired: boolean, blocked: string | null }
const impact = (row: RecordReceipt) => request<Impact>('/revisions/' + row.revisionId + '/impact', 200)

// Seed only the two de-identified history rows that survive restoration.
// No live model job, original operation or extra record revision is present.
async function reject(ref: Awaited<ReturnType<typeof source>>, target?: RecordReceipt) {
  const basis: RejectionBasis = {
    sourceRefs: [0, 4].map(start => ({ ...ref, locator: { kind: 'text' as const, start, end: start + 3 } })),
    targetRef: target ? { recordId: target.recordId, version: target.version } : null,
  }
  expect(isRejectionBasis(basis)).toBe(true)
  const id = randomUUID()
  await business(f, f.alpha, ({ db, operation }) => db.query(`
    INSERT INTO review_rejections(space_id,id,basis,reason,author_id,operation_id)
    VALUES (current_space(),$1,$2,'合成拒绝理由',$3,$4)`, [id, basis, author, operation]))
  return async () => {
    await business(f, f.alpha, ({ db, operation }) => db.query(`
      INSERT INTO review_rejection_undos(space_id,rejection_id,reason,author_id,operation_id)
      VALUES (current_space(),$1,'合成撤销理由',$2,$3)`, [id, author, operation]))
  }
}

test('hidden and reversed decisions keep source and creation holds, including a source-only basis', async () => {
  const ref = await source(), row = await note()
  const record = { kind: 'record', id: row.recordId, version: 1 } as const
  const before = await preview(record)
  const reverse = await reject(ref, row)
  expect((await impact(row)).blocked).toBe('DEPENDENT_CREATION')
  await request('/trash/preview', 404, record, f.beta)
  await request('/trash', 409, { preview: before, confirm: true })
  await reverse()
  expect((await impact(row)).blocked).toBe('DEPENDENT_CREATION')
  const current = await preview(record)
  expect(current.counts).toMatchObject({ historicalRecords: 1, activeRecords: 0, snapshots: 0 })
  const path = await move(current)
  await request('/sources/' + ref.sourceId + '/versions', 201, {
    baseVersion: 1, change: { kind: 'derive', source: { kind: 'text', text: '后来改写' } },
  })
  const original = { kind: 'source', id: ref.sourceId, version: 2 } as const
  expect((await preview(original)).counts.historicalRecords).toBe(1)
  const reverseOnly = await reject(ref)
  await reverseOnly()
  const both = await preview(original)
  expect(both.counts).toMatchObject({ historicalRecords: 2, activeRecords: 0, snapshots: 0 })
  const hidden = await move(both)
  expect((await request<TrashHolds>(hidden + '/holds', 200)).holds).toEqual(['HISTORY'])
  const holds = await request<TrashHolds>(path + '/holds', 200)
  expect(holds.holds).toEqual(['HISTORY'])
  await request(path + '/purge', 409, { preview: holds, confirmPermanent: true, acknowledgeCopies: true })
  await request(path + '/restore', 200, { confirm: true })
  expect((await impact(row)).blocked).toBe('DEPENDENT_CREATION')
  await request(hidden + '/restore', 200, { confirm: true })
  expect((await preview(original)).counts).toEqual(both.counts)
})

test('an exact rejected edit requires new compensation consent after either decision', async () => {
  const ref = await source(), indirect = await source(), row = await note()
  const path = '/records/' + row.recordId
  const edit = await request<RecordReceipt>(path, 200, {
    baseVersion: 1, changes: { body: '核对后修改', sourceRefs: [ref, indirect] },
  })
  const before = await impact(edit)
  expect(before.compensationRequired).toBe(false)
  const reverse = await reject(ref, edit)
  const pinned = await impact(edit)
  expect(pinned).toMatchObject({ compensationRequired: true, blocked: null, references: [] })
  expect(pinned.preview).not.toBe(before.preview)
  const undo = (token: string, status: number, confirmCompensation = true) =>
    request('/revisions/' + edit.revisionId + '/undo', status,
      { preview: token, baseVersion: 2, reason: '合成补偿', confirmCompensation })
  await undo(before.preview, 409)
  await undo(pinned.preview, 409, false)
  await reverse()
  const retained = await impact(edit)
  expect(retained.compensationRequired).toBe(true)
  expect(retained.preview).not.toBe(pinned.preview)
  await undo(pinned.preview, 409)
  await undo(retained.preview, 200)
  expect(await request(path, 200)).toMatchObject({ version: 3, body: '合成初稿', sourceRefs: [] })
  // One historical record and one decision, not two ranges plus a reversal
  // and another hold for the same decision's target.
  for (const { sourceId } of [ref, indirect]) {
    expect((await preview({ kind: 'source', id: sourceId, version: 1 })).counts.historicalRecords).toBe(2)
  }
  const later = await source()
  const next = await request<RecordReceipt>(path, 200, {
    baseVersion: 3, changes: { body: '无关编辑', sourceRefs: [later] },
  })
  expect((await impact(next)).compensationRequired).toBe(false)
  expect((await preview({ kind: 'source', id: later.sourceId, version: 1 })).counts)
    .toMatchObject({ activeRecords: 1, historicalRecords: 0 })
})

test('a restored rejection pins the batch owning the run, never a continuation sharing it', async () => {
  const input = batch('reading')
  async function submit(index: number, afterOperationId?: string) {
    const row = input.request.rows[index]!, selectedRowIds = [row.rowId]
    const body: NewBatchWrite = {
      request: { ...input.request, rows: [row], selectedRowIds,
        ...(afterOperationId ? { afterOperationId } : { sourceRowIds: input.request.rows.map(r => r.rowId) }) },
      execution: { ...input.execution!, confirmedRowIds: selectedRowIds },
    }
    const operationId = randomUUID()
    const result = await request<BatchReceipt>('/batches', 201, body, f.alpha, operationId)
    const ref = { batchId: result.batchId, operationId }
    return {
      ref, id: result.rows[0]!.targetId,
      check: () => request<{ blockers: string[] }>('/batches/undo-preview', 200, ref),
      undo: (status: number) => request('/batches/undo', status, { ...ref, confirmed: true }),
    }
  }
  const first = await submit(0)
  expect((await first.check()).blockers).toEqual([])
  const { record } = await request<Measurement>('/measurements/' + first.id, 200)
  const reverse = await reject(await source(), record)
  expect((await first.check()).blockers).toEqual(['referenced'])
  await reverse()
  const tail = await submit(1, first.ref.operationId)
  expect((await tail.check()).blockers).toEqual([])
  await tail.undo(201)
  expect((await first.check()).blockers).toEqual(['referenced'])
  await first.undo(409)
  await request('/measurements/' + first.id, 200)
  await request('/measurements/' + tail.id, 404)
  for (const ordinal of [1, 2]) {
    const reasons = await business(f, f.alpha, ({ db }) => undoDependencies(db, first.ref.batchId, ordinal, true))
    expect(reasons).toEqual(ordinal === 1 ? ['referenced'] : [])
  }
})
