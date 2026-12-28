import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashPreviewRequest } from '../../contracts/trash-preview.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { planRetiredOperations, retiredOperation } from '../../server/src/recovery/trash-operations.ts'
import { sourceFixture } from './source-fixture.ts'

let f: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => {
  if (!f) return
  try {
    await f.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [f.alpha.spaceId])
  } finally { await f.close() }
})

async function post(path: string, payload: object, key: string, status = 201, actor = f.alpha) {
  const result = await f.app.inject({
    method: 'POST', url: '/api/v1' + path, payload,
    headers: { origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': key },
  })
  expect(result.statusCode, path).toBe(status)
  if (status === 409) expect(result.json().error.code).toBe('OPERATION_REUSED')
  return result
}

async function move(target: TrashPreviewRequest, key: string) {
  const preview = (await post('/trash/preview', target, randomUUID(), 200)).json()
  return (await post('/trash', { preview, confirm: true }, key)).json<TrashEntry>()
}

function business<T>(work: (db: PoolClient) => Promise<T>, actor = f.alpha) {
  return authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    return work(db)
  })
}

// Model only the receipt state in this disposable synthetic database. The
// product role remains unable to retire a key or remove any record or file.
async function simulate(keys: string[]) {
  const { route, payload, result } = retiredOperation
  const resultSet = await f.owner.query(`UPDATE operations SET route=$1,payload=$2,result=$3
    WHERE space_id=$4 AND operation_id=ANY($5::uuid[]) RETURNING route,payload,result`,
  [route, payload, result, f.alpha.spaceId, keys])
  expect(resultSet.rows).toStrictEqual(keys.map(() => retiredOperation))
}

test('source keys stay occupied after retirement, across recycle generations, routes and account switches', async () => {
  const create = randomUUID(), version = randomUUID(), old = randomUUID(), restore = randomUUID(), current = randomUUID()
  const input = { kind: 'text', text: '合成原始文字' }
  const { sourceId: id } = (await post('/sources', input, create)).json<SourceReceipt>()
  const beta = (await post('/sources', input, create, 201, f.beta)).json<SourceReceipt>()
  const changes = { baseVersion: 1, change: { kind: 'note', note: '合成修订' } }
  await post('/sources/' + id + '/versions', changes, version)
  const target = { kind: 'source' as const, id, version: 2 }
  const previous = await move(target, old)
  await post('/trash/' + previous.trashId + '/restore', { confirm: true }, restore, 200)
  const { trashId } = await move(target, current)
  await expect(business(db => planRetiredOperations(db, previous.trashId))).rejects.toThrow('TARGET_MISSING')
  await expect(business(db => planRetiredOperations(db, trashId), f.beta)).rejects.toThrow('TARGET_MISSING')
  await expect(business(db => db.query("UPDATE operations SET payload='{}' WHERE operation_id=$1", [create])))
    .rejects.toMatchObject({ code: '42501' })
  const keys = await business(db => planRetiredOperations(db, trashId))
  expect(keys).toEqual([create, version, old, restore, current].sort())
  await simulate(keys)
  await post('/sources', input, create, 409)
  await post('/sources', { ...input, text: '变更' }, create, 409)
  await post('/sources/' + id + '/versions', changes, version, 409)
  await post('/records', { kind: 'note', body: '跨路由' }, create, 409)
  expect((await post('/sources', input, create, 201, f.beta)).json()).toEqual(beta)
  expect((await business(db => db.query('SELECT id FROM sources'))).rows).toEqual([{ id }])
})

test('record receipts include one-item commands, never a similarly named object or a shared group', async () => {
  const create = randomUUID(), archive = randomUUID(), moved = randomUUID(), other = randomUUID()
  const input = { kind: 'note', body: '同名合成手记' }
  const note = (await post('/records', input, create)).json<RecordReceipt>()
  const second = (await post('/records', input, other)).json<RecordReceipt>()
  const third = (await post('/records', input, randomUUID())).json<RecordReceipt>()
  const command = (refs: RecordReceipt[]) => ({
    action: 'archive', targets: refs.map(r => ({ id: r.recordId, baseVersion: 1 })),
  })
  await post('/record-commands', command([note]), archive, 200)
  await post('/record-commands', command([second, third]), randomUUID(), 200)
  const target = { kind: 'record' as const, id: note.recordId, version: 2 }
  const first = await move(target, moved)
  const group = await move({ ...target, id: second.recordId }, randomUUID())
  await expect(business(db => planRetiredOperations(db, group.trashId))).rejects.toThrow('TRASH_PROTECTED')
  const keys = await business(db => planRetiredOperations(db, first.trashId))
  expect(keys).toEqual([create, archive, moved].sort())
  await simulate(keys)
  await post('/records', input, create, 409)
  await post('/record-commands', command([note]), archive, 409)
  expect((await post('/records', input, other)).json()).toEqual(second)
  expect((await business(db => db.query('SELECT id FROM records'))).rows).toHaveLength(3)
})

test('the exact upload is included and an unrelated operation cannot pose as that source', async () => {
  const bytes = Buffer.from([32, 1, 5])
  const create = randomUUID(), upload = randomUUID(), moved = randomUUID()
  const source = (await post('/sources', { kind: 'managed', files: [{
    localFileId: randomUUID(), name: '同名合成.bin', mediaType: 'application/octet-stream',
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  }] }, create)).json<SourceReceipt>()
  const id = source.sourceId
  const response = await f.app.inject({
    method: 'PUT', url: '/api/v1/sources/' + id + '/files/' + source.files[0]!.fileId, payload: bytes,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf,
      'idempotency-key': upload, 'content-type': 'application/octet-stream' },
  })
  expect(response.statusCode).toBe(200)
  const { trashId } = await move({ kind: 'source', id, version: 1 }, moved)
  const expected = [create, upload, moved].sort()
  expect(await business(db => planRetiredOperations(db, trashId))).toEqual(expected)
  await expect(business(async db => {
    await db.query("INSERT INTO operations VALUES(current_space(),$1,'POST /backups','{}',$2)",
      [randomUUID(), { sourceId: id, version: 1 }])
    return planRetiredOperations(db, trashId)
  })).rejects.toThrow('INVALID_TRASH_OPERATIONS')
  expect(await business(db => planRetiredOperations(db, trashId))).toEqual(expected)
})
