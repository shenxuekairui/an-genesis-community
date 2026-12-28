import { createHash, randomUUID } from 'node:crypto'
import { readdir, rename } from 'node:fs/promises'
import { request } from 'node:https'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import { projectProcess } from '../../server/src/exports/process-projection.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { localTls } from '../../infra/local/tls.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { planRestoreIds } from '../../server/src/recovery/restore-ids.ts'
import { remapSources } from '../../server/src/recovery/restore-sources.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })
const bytes = Buffer.from('合成原件 🧪')
const manifest = () => ({
  kind: 'managed', files: [{
    localFileId: randomUUID(), name: 'test.bin', mediaType: 'application/octet-stream',
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  }],
})
function call(path: string, payload?: object, operation = randomUUID()) {
  const { app, origin, alpha } = fixture
  const binary = Buffer.isBuffer(payload)
  return app.inject({
    method: binary ? 'PUT' : payload ? 'POST' : 'GET', url: '/api/v1' + path,
    headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': operation,
      ...(binary ? { 'content-type': 'application/octet-stream' } : {}) },
    ...(payload ? { payload } : {}),
  })
}

test('external check time preserves the supplied offset and rejects a date that rolls into another month', async () => {
  const input = (checkedAt: string) => ({ kind: 'external', locator: '合成位置', details: { checkedAt } })
  const valid = input('2024-02-29T23:58:01.25-05:00')
  const id = (await call('/sources', valid)).json<SourceReceipt>().sourceId
  const path = '/sources/' + id
  expect((await call(path)).json<SourceDetail>().source).toEqual(valid)
  for (const checkedAt of ['2025-02-29T00:00:00Z', '2026-04-31T22:10:02+08:00', '2026-01-01T24:00:00Z']) {
    expect((await call('/sources', input(checkedAt))).statusCode).toBe(400)
    const change = { kind: 'location', locator: '另一位置', details: { checkedAt } }
    expect((await call(path + '/versions', { baseVersion: 1, change })).statusCode).toBe(400)
  }
  expect((await call(path)).json<SourceDetail>().source).toEqual(valid)
})

test('location changes retain old references and clear their verification date', async () => {
  const source = { kind: 'external', locator: 'old/光谱', device: 'A', details: { checkedAt: '2025-01-01T10:10:10Z' } }
  expect((await call('/sources', { ...source, details: { device: 'B' } })).statusCode).toBe(400)
  const { sourceId } = (await call('/sources', source)).json<SourceReceipt>()
  const path = '/sources/' + sourceId
  const edit = { baseVersion: 1, change: { kind: 'location', locator: 'new/光谱', details: { device: 'B' } } }
  const key = randomUUID()
  expect((await call(path + '/versions', edit, key)).statusCode).toBe(201)
  expect((await call(path + '/versions', edit, key)).json<SourceReceipt>().version).toBe(2)
  const conflict = await call(path + '/versions', edit)
  expect(conflict.statusCode).toBe(409)
  expect(conflict.json()).toMatchObject({ error: { code: 'VERSION_CONFLICT', details: { base: { source } } } })
  expect((await call(path + '?version=1')).json<SourceDetail>().source).toEqual(source)
  expect((await call(path)).json<SourceDetail>().source).toEqual({
    kind: 'external', locator: 'new/光谱', device: 'B', details: { device: 'B' },
  })
})

test('real TLS disconnect after staging leaves no confirmation and the same key can retry', async () => {
  const { pool, alpha, origin, limits, storage, root } = fixture
  const tls = localTls('test')
  const api = secureApi({ pool, origin, limits, storage }, tls)
  const port = cluster('test').defaultPort === 55431 ? 18441 : 18442
  const receipt = (await call('/sources', manifest())).json<SourceReceipt>()
  const path = '/sources/' + receipt.sourceId
  const slot = path + '/files/' + receipt.files[0]!.fileId
  const operation = randomUUID()
  const dir = join(root, alpha.spaceId)
  const parts = async () => (await readdir(dir)).filter(name => name.endsWith('.part'))
  try {
    await api.listen({ host: '127.0.0.1', port })
    const req = request('https://localhost:' + port + '/api/v1' + slot, {
      family: 4, agent: false, ca: tls.cert, method: 'PUT',
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': operation,
        'content-type': 'application/octet-stream', 'content-length': bytes.length },
    })
    req.on('error', () => { /* intentionally aborted */ })
    try {
      req.write(bytes.subarray(0, 3))
      await vi.waitFor(async () => expect(await parts()).toHaveLength(1))
    } finally { req.destroy() }
    await vi.waitFor(async () => expect(await parts()).toHaveLength(0))
    expect((await call(path + '/receipt')).json()).toEqual(receipt)
    const result = await call(slot, bytes, operation)
    expect(result.statusCode).toBe(200)
    expect(result.json<SourceReceipt>().files[0]!.state).toBe('verified')
  } finally { await api.close() }
})

test('publication before a failed commit recovers, missing bytes and lost slot mappings never replay success', async () => {
  const { owner, alpha, root } = fixture
  const create = randomUUID()
  const input = manifest()
  const first = (await call('/sources', input, create)).json<SourceReceipt>()
  const id = first.sourceId
  const file = first.files[0]!.fileId
  const path = '/sources/' + id
  const slot = path + '/files/' + file
  const uploadKey = randomUUID()
  await owner.query(`CREATE FUNCTION synthetic_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic interruption'; END $$;
    CREATE TRIGGER synthetic_failure BEFORE UPDATE ON files FOR EACH ROW EXECUTE FUNCTION synthetic_failure()`)
  try {
    expect((await call(slot, bytes, uploadKey)).statusCode).toBe(503)
    expect((await call('/files/' + file + '/content')).statusCode).toBe(409)
  } finally {
    await owner.query('DROP TRIGGER synthetic_failure ON files; DROP FUNCTION synthetic_failure()')
  }
  const recovered = await call(path + '/receipt')
  expect(recovered.json<SourceReceipt>().files[0]!.state).toBe('verified')
  expect((await call(slot, bytes, uploadKey)).statusCode).toBe(200)
  const original = join(root, alpha.spaceId, file)
  const isolated = join(root, alpha.spaceId, randomUUID())
  await rename(original, isolated)
  const derive = { baseVersion: 1, change: { kind: 'derive', source: { kind: 'text', text: '派生' } } }
  try {
    expect((await call('/sources', input, create)).statusCode).toBe(409)
    expect((await call(path + '/versions', derive)).statusCode).toBe(409)
    expect((await call(path + '/receipt')).statusCode).toBe(409)
  } finally { await rename(isolated, original) }
  expect((await call(path + '/versions', derive)).statusCode).toBe(201)
  expect((await call(slot, bytes, uploadKey)).json()).toEqual(recovered.json())
  expect((await call(path)).json()).toMatchObject({ version: 2, parentVersion: 1, files: [] })
  expect((await call('/files/' + file + '/content')).rawPayload).toEqual(bytes)
  await owner.query('DELETE FROM source_files WHERE space_id=$1 AND source_id=$2', [alpha.spaceId, id])
  expect((await call(path + '/receipt?version=1')).statusCode).toBe(409)
})

test('reordering retains immutable original slots and only suggests exact matches in this space', async () => {
  const payload = manifest()
  payload.files.push({ ...payload.files[0]!, localFileId: randomUUID() })
  const receipt = (await call('/sources', payload)).json<SourceReceipt>()
  const path = '/sources/' + receipt.sourceId
  const ids = receipt.files.map(f => f.fileId)
  const reorder = (fileIds: string[]) => call(path + '/versions', {
    baseVersion: 1, change: { kind: 'reorder', fileIds },
  })
  expect((await reorder(ids)).statusCode).toBe(409)
  for (const id of ids) expect((await call(path + '/files/' + id, bytes)).statusCode).toBe(200)
  expect((await reorder([ids[0]!, randomUUID()])).statusCode).toBe(400)
  const reversed = [...ids].reverse()
  expect((await reorder(reversed)).json<SourceReceipt>().files.map(f => f.fileId)).toEqual(reversed)
  const original = (await call(path + '?version=1')).json<SourceDetail>()
  expect(original.source).toEqual(payload)
  const latest = (await call(path)).json<SourceDetail>()
  expect(latest.source).toEqual({ ...payload, files: [...payload.files].reverse() })
  expect(latest.duplicates?.find(item => item.fileId === ids[0])?.matches).toContain(ids[1])

  // Two different originals have identical bytes. After reordering, the
  // same object is referenced by page two in v1 and page one in v2.
  const saved = await call('/records', {
    kind: 'note', body: '合成重排记录', sourceRefs: [
      { sourceId: receipt.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
      { sourceId: receipt.sourceId, version: 2, locator: { kind: 'page', page: 1 } },
    ],
  })
  expect(saved.statusCode).toBe(201)
  const record = (await call('/records/' + saved.json<RecordReceipt>().recordId)).json<RecordDetail>()
  const selection = { scope: 'record', title: '合成重排', asOf: record.modifiedAt } as const
  const rows = new Map([['R-01', record]])
  const result = projectProcess(selection, rows, [latest, original])
  expect(result).toMatchObject({ scope: 'record', record: { evidence: [
    { code: 'S-01', version: 1, location: '第 2 页', status: 'unselected' },
    { code: 'S-01', version: 2, location: '第 1 页', status: 'unselected' },
  ] } })
  const swapped = structuredClone(latest)
  swapped.files.forEach((file, index) => { file.fileId = ids[index]! })
  expect(() => projectProcess(selection, rows, [original, swapped])).toThrow('INVALID_PROCESS_INPUT')

  const plan = planRestoreIds([
    { kind: 'source', id: receipt.sourceId }, ...ids.map(id => ({ kind: 'file' as const, id })),
  ])
  const measured = new Map<string, { bytes: number, sha256: string }>()
  for (const id of ids) {
    const reply = await call('/files/' + id + '/content')
    expect(reply.statusCode).toBe(200)
    expect(reply.rawPayload).toEqual(bytes)
    measured.set(id, { bytes: reply.rawPayload.length, sha256: createHash('sha256').update(reply.rawPayload).digest('hex') })
  }
  const heads = new Map([[receipt.sourceId, 2]])
  const restored = remapSources(plan, heads, [latest, original], measured)
  expect(restored.sources.map(row => row.files.map(slot => slot.fileId)))
    .toEqual([ids, reversed].map(order => order.map(id => plan.remap('file', id))))
  for (const row of restored.sources) {
    expect(row.sourceId).toBe(plan.remap('source', receipt.sourceId))
    expect(row).not.toHaveProperty('duplicates')
    if (row.source.kind !== 'managed') throw new Error('expected managed source')
    expect(row.source.files.map(slot => slot.localFileId)).toEqual(row.files.map(slot => slot.localFileId))
  }
  expect(() => remapSources(plan, heads, [original, swapped], measured)).toThrow('INVALID_RESTORE_SOURCES')

  expect((await call('/sources', { kind: 'text', text: 'a\u0000b' })).statusCode).toBe(400)
  expect((await call('/sources', { kind: 'text', text: 'a\ud800b' })).statusCode).toBe(400)
})

test('pending reservations stay counted until the shared volume lock is released', async () => {
  const { owner } = fixture
  const initial = (await call('/sources', manifest())).json<SourceReceipt>()
  const db = await owner.connect()
  await db.query('BEGIN')
  await db.query('SELECT pg_advisory_xact_lock(134717,1)')
  const put = call('/sources/' + initial.sourceId + '/files/' + initial.files[0]!.fileId, bytes).then(r => r.statusCode)
  try {
    await vi.waitFor(async () => {
      const { rows } = await db.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND classid=134717")
      expect(rows.length).toBeGreaterThan(0)
    })
  } finally {
    await db.query('ROLLBACK')
    db.release()
  }
  expect(await put).toBe(200)
})
