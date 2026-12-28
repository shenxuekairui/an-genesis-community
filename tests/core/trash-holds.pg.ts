import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashPreview, TrashPreviewRequest } from '../../contracts/trash-preview.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => {
  if (!fixture) return
  try {
    await fixture.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [fixture.alpha.spaceId])
  } finally { await fixture.close() }
})

async function request(path: string, status = 200, payload?: object, cookie = fixture.alpha.cookie) {
  const reply = await fixture.app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1' + path,
    headers: {
      origin: fixture.origin, ...(cookie ? { cookie } : {}),
      ...(payload ? { 'x-csrf-token': fixture.alpha.csrf, 'idempotency-key': randomUUID() } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status === 404) expect(reply.json()).toEqual({ error: {
    code: 'NOT_FOUND', requestId: expect.any(String), retryable: false, message: expect.any(String),
  } })
  return reply
}

async function move(target: TrashPreviewRequest) {
  const preview = (await request('/trash/preview', 200, target)).json<TrashPreview>()
  const entry = (await request('/trash', 201, { preview, confirm: true })).json<TrashEntry>()
  expect(entry.target).toEqual(target)
  return { entry, counts: preview.counts, path: '/trash/' + entry.trashId }
}

async function state() {
  const receipts = await fixture.owner.query(
    'SELECT space_id,operation_id,xmin::text FROM operations WHERE space_id IN ($1,$2) ORDER BY space_id,operation_id',
    [fixture.alpha.spaceId, fixture.beta.spaceId],
  )
  return { receipts: receipts.rows, trash: (await request('/trash')).json() }
}

test('holds require the current account and generation, even after recycling the same source again', async () => {
  const { sourceId: id, version } = (await request('/sources', 201, {
    kind: 'text', text: '合成回收保护',
  })).json<SourceReceipt>()
  const first = await move({ kind: 'source', id, version })
  const { trashId, target } = first.entry
  const path = first.path + '/holds'
  const before = await state()
  expect((await request(path)).json()).toEqual({ trashId, target, counts: first.counts, holds: [] })
  await request(path, 401, undefined, '')
  const foreign = await request(path, 404, undefined, fixture.beta.cookie)
  expect(foreign.body).not.toContain(id)
  expect(foreign.body).not.toContain(trashId)
  await request('/trash/' + randomUUID() + '/holds', 404)
  await request('/trash/' + id + '/holds', 404)
  await request('/trash/bad/holds', 400)
  await request(path + '?confirm=true', 400)
  expect(await state()).toEqual(before)

  await request(first.path + '/restore', 200, { confirm: true })
  await request(path, 404)
  const next = await move(target)
  expect(next.entry.trashId).not.toBe(trashId)
  await request(path, 404)
  expect((await request(next.path + '/holds')).json()).toEqual({
    trashId: next.entry.trashId, target, counts: next.counts, holds: [],
  })
  await request(next.path + '/restore', 200, { confirm: true })
})

test('holds expose a shared operation even when the preview has no incoming references', async () => {
  const records = await Promise.all(['合成记录甲', '合成记录乙'].map(async body =>
    (await request('/records', 201, { kind: 'note', body })).json<RecordReceipt>()))
  const targets = records.map(r => ({ id: r.recordId, baseVersion: r.version }))
  await request('/record-commands', 200, { action: 'archive', targets })
  const id = targets[0]!.id
  const history = '/records/' + id + '/revisions'
  const revisions = (await request(history)).json()
  const { entry, path, counts } = await move({ kind: 'record', id, version: 2 })
  expect(counts).toMatchObject({ versions: 2, activeRecords: 0, historicalRecords: 0 })
  const before = await state()
  expect((await request(path + '/holds')).json()).toEqual({
    trashId: entry.trashId, target: entry.target, counts, holds: ['SHARED_REVISION_GROUP'],
  })
  expect(await state()).toEqual(before)
  await request(history, 404)
  await request(path + '/restore', 200, { confirm: true })
  expect((await request(history)).json()).toEqual(revisions)
})
