import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashHolds } from '../../contracts/trash-holds.ts'
import type { TrashPreview } from '../../contracts/trash-preview.ts'
import { sourceFixture } from './source-fixture.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Options = { key?: string, actor?: Fixture['alpha'], patch?: boolean }
let f: Fixture

beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => {
  if (!f) return
  try {
    await f.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [f.alpha.spaceId])
  } finally { await f.close() }
})

async function request(path: string, status: number, payload?: object, options: Options = {}) {
  const { actor = f.alpha, key = randomUUID() } = options
  const method = options.patch ? 'PATCH' : !payload ? 'GET' : Buffer.isBuffer(payload) ? 'PUT' : 'POST'
  const reply = await f.app.inject({
    method, url: '/api/v1' + path,
    headers: {
      origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload ? { 'idempotency-key': key } : {}),
      ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
  return reply
}

async function recycle({ recordId: id, version }: RecordReceipt) {
  const target = { kind: 'record', id, version }
  const impact = (await request('/trash/preview', 200, target)).json<TrashPreview>()
  const key = randomUUID()
  const move = { preview: impact, confirm: true }
  const { trashId } = (await request('/trash', 201, move, { key })).json<TrashEntry>()
  const path = '/trash/' + trashId
  const preview = (await request(path + '/holds', 200)).json<TrashHolds>()
  expect(preview).toMatchObject({ trashId, target, counts: impact.counts })
  return { key, path, move, preview, purge: { preview, confirmPermanent: true, acknowledgeCopies: true } }
}

async function receipts(keys: string[], actor = f.alpha) {
  return (await f.owner.query(`SELECT operation_id AS key, route, payload, result FROM operations
    WHERE space_id=$1 AND operation_id=ANY($2::uuid[]) ORDER BY operation_id`, [actor.spaceId, keys])).rows
}

test('moving between folders and then unlinking does not make a record impossible to purge', async () => {
  const create = randomUUID(), move = randomUUID(), key = randomUUID()
  const input = { kind: 'note', body: '仅测试目录移动后的清除' }
  const item = (await request('/records', 201, input, { key: create })).json<RecordReceipt>()
  const { recordId } = item
  const folder = async (label: string) =>
    (await request('/folders', 200, { action: 'create', kind: 'folder', label })).json<{ id: string }>().id
  const fromFolderId = await folder('合成目录甲'), toFolderId = await folder('合成目录乙')
  await request('/folders', 200, { action: 'link', id: fromFolderId, baseVersion: 1, recordIds: [recordId] })
  const command = { recordId, fromFolderId, fromBaseVersion: 2, toFolderId, toBaseVersion: 1 }
  const moved = (await request('/folders/move', 200, command, { key: move })).json()
  expect(moved).toMatchObject({ moved: true, recordId, toFolder: { recordIds: [recordId] } })
  await request('/folders', 200, { action: 'unlink', id: toFolderId, baseVersion: 2, recordIds: [recordId] })
  const folders = (await request('/folders', 200)).json()
  const before = await receipts([move])
  const { path, purge, preview } = await recycle(item)
  expect(preview.holds).toEqual([])
  // A move-shaped but inconsistent receipt must still stop the transaction.
  const replace = (value: object) => f.owner.query(
    'UPDATE operations SET result=$3 WHERE space_id=$1 AND operation_id=$2', [f.alpha.spaceId, move, value])
  for (const damaged of [{ ...moved, toFolder: moved.fromFolder }, { ...moved, revisionId: item.revisionId }]) {
    await replace(damaged)
    try {
      await request(path + '/purge', 503, purge, { key })
      expect((await request(path + '/holds', 200)).json()).toEqual(preview)
      expect(await receipts([key])).toEqual([])
    } finally { await replace(moved) }
  }
  const result = (await request(path + '/purge', 200, purge, { key })).json()
  expect(result.purged).toBe(true)
  expect((await request(path + '/purge', 200, purge, { key })).json()).toEqual(result)
  expect(await receipts([move])).toEqual(before)
  expect((await request('/folders/move', 200, command, { key: move })).json()).toEqual(moved)
  await request('/records', 409, input, { key: create })
  await request('/records/' + recordId, 404)
  expect((await request('/folders', 200)).json()).toEqual(folders)
})

test('purge removes only the selected record and retires its writes across both recycle generations', async () => {
  const bytes = Buffer.from([0, 128, 2, 255, 17])
  const file = { localFileId: randomUUID(), name: '保留的合成原件.bin', mediaType: 'application/octet-stream',
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  const sourceKey = randomUUID(), uploadKey = randomUUID()
  const source = (await request('/sources', 201, { kind: 'managed', files: [file] }, { key: sourceKey })).json<SourceReceipt>()
  const sourcePath = '/sources/' + source.sourceId
  const fileId = source.files[0]!.fileId
  await request(sourcePath + '/files/' + fileId, 200, bytes, { key: uploadKey })
  const detail = (await request(sourcePath, 200)).json()
  const sourceReceipts = await receipts([sourceKey, uploadKey])
  expect(sourceReceipts).toHaveLength(2)

  const create = randomUUID(), edit = randomUUID(), undo = randomUUID()
  const foreign = { actor: f.beta, key: create }
  const other = { kind: 'note', body: '合成乙 · 同键' }
  const beta = (await request('/records', 201, other, foreign)).json<RecordReceipt>()
  const input = { kind: 'note', body: '合成甲 · 初版', sourceRefs: [{ sourceId: source.sourceId, version: 1 }] }
  const first = (await request('/records', 201, input, { key: create })).json<RecordReceipt>()
  const path = '/records/' + first.recordId
  const patch = { baseVersion: 1, changes: { body: '合成甲 · 第二版' }, reason: '更正合成读数' }
  const edited = (await request(path, 200, patch, { key: edit, patch: true })).json<RecordReceipt>()
  expect(edited).toMatchObject({ recordId: first.recordId, version: 2 })
  const old = await recycle(edited)
  await request(old.path + '/restore', 200, { confirm: true }, { key: undo })
  const current = await recycle(edited)
  const { trashId, target, holds } = current.preview
  expect(holds).toEqual([])
  expect(trashId).not.toBe(old.preview.trashId)
  const keys = [create, edit, old.key, undo, current.key].sort()
  const before = await receipts(keys)
  expect(before).toHaveLength(keys.length)
  const counts = async () => (await f.owner.query(`SELECT
    (SELECT count(*)::int FROM records WHERE space_id=$1 AND id=$2) AS heads,
    (SELECT count(*)::int FROM revisions WHERE space_id=$1 AND record_id=$2) AS versions,
    (SELECT count(*)::int FROM record_sources WHERE space_id=$1 AND revision_id=ANY($3::uuid[])) AS refs,
    (SELECT count(*)::int FROM trash_entries WHERE space_id=$1 AND record_id=$2) AS entries`,
  [f.alpha.spaceId, first.recordId, [first.revisionId, edited.revisionId]])).rows[0]
  const hidden = { heads: 1, versions: 2, refs: 2, entries: 1 }
  expect(await counts()).toEqual(hidden)
  const purge = current.path + '/purge'
  const key = randomUUID()
  await request(old.path + '/purge', 404, old.purge, { key })
  await request(purge, 404, current.purge, { key, actor: f.beta })
  await request(purge, 400, { preview: current.preview, confirmPermanent: true }, { key })
  await request(purge, 400, { preview: current.preview, acknowledgeCopies: true }, { key })
  await request(purge, 400, { ...current.purge, confirmPermanent: false }, { key })
  await request(purge, 400, { ...current.purge, acknowledgeCopies: false }, { key })
  const stale = { ...current.preview, target: { ...target, version: 1 }, counts: { ...current.preview.counts, versions: 1 } }
  await request(purge, 409, { ...current.purge, preview: stale }, { key })
  expect(await counts()).toEqual(hidden)
  expect(await receipts([...keys, key])).toEqual(before)

  const expected = { trashId, target, purged: true }
  expect((await request(purge, 200, current.purge, { key })).json()).toStrictEqual(expected)
  expect(await counts()).toEqual({ heads: 0, versions: 0, refs: 0, entries: 0 })
  expect((await request(purge, 200, current.purge, { key })).json()).toStrictEqual(expected)
  await request(purge, 404, current.purge, { key, actor: f.beta })
  await request(purge, 409, { ...current.purge, preview: stale }, { key })
  await request(purge, 404, current.purge)
  await request(current.path + '/holds', 404)
  await request(current.path + '/restore', 404, { confirm: true })
  await request(path, 404)
  await request(path + '/revisions', 404)

  expect(await receipts(keys)).toStrictEqual(keys.map(key => ({ key, route: 'RETIRED', payload: {}, result: {} })))
  const blocked = await request('/records', 409, input, { key: create })
  expect(blocked.json().error.code).toBe('OPERATION_REUSED')
  await request(path, 409, patch, { key: edit, patch: true })
  await request('/trash', 409, old.move, { key: old.key })
  await request(old.path + '/restore', 409, { confirm: true }, { key: undo })
  await request('/trash', 409, current.move, { key: current.key })
  expect((await request('/records', 201, other, foreign)).json()).toStrictEqual(beta)
  expect((await request('/records/' + beta.recordId, 200, undefined, foreign)).json()).toMatchObject(other)
  expect(await receipts([sourceKey, uploadKey])).toStrictEqual(sourceReceipts)
  expect((await request(sourcePath, 200)).json()).toStrictEqual(detail)
  expect((await request('/files/' + fileId + '/content', 200)).rawPayload).toEqual(bytes)
  await request('/files/' + fileId + '/content', 404, undefined, foreign)
})

test('a historical reference protects the record even if a client suppresses its hold and count', async () => {
  const note = (await request('/records', 201, { kind: 'note', body: '保留的合成记录' })).json<RecordReceipt>()
  const ref = (await request('/records', 201, {
    kind: 'note', body: '曾经引用', relatedIds: [note.recordId],
  })).json<RecordReceipt>()
  await request('/records/' + ref.recordId, 200, { baseVersion: 1, changes: { relatedIds: [] } }, { patch: true })
  const history = '/records/' + note.recordId + '/revisions'
  const before = (await request(history, 200)).json()
  const { path, purge, preview } = await recycle(note)
  expect(preview.holds).toEqual(['HISTORY'])
  expect(preview.counts.historicalRecords).toBe(1)
  const key = randomUUID()
  await request(path + '/purge', 409, purge, { key })
  const forged = { ...preview, holds: [], counts: { ...preview.counts, historicalRecords: 0 } }
  await request(path + '/purge', 409, { ...purge, preview: forged }, { key })
  expect(await receipts([key])).toEqual([])
  expect((await request(path + '/holds', 200)).json()).toEqual(preview)
  await request(path + '/restore', 200, { confirm: true })
  expect((await request(history, 200)).json()).toEqual(before)
})

test('role boundaries, mismatched receipts and failure of the final insert keep the full transaction intact', async () => {
  const create = randomUUID(), key = randomUUID()
  const input = { kind: 'note', body: '合成事务回滚' }
  const item = (await request('/records', 201, input, { key: create })).json<RecordReceipt>()
  const { path, preview, purge, key: moved } = await recycle(item)
  const url = path + '/purge'
  const keys = [create, moved, key]
  const before = await receipts(keys)
  const invoke = (role: 'app' | 'identity', session: boolean, plan: string[]) =>
    authorized(f.pool, f.alpha.cookie.split('=')[1]!, 'web', async (db, actor) => {
      if (role === 'app') await enterBusiness(db)
      await db.query('SELECT public.purge_trash_record($1,$2,$3,$4,$5,$6)',
        [actor.id, session ? actor.sessionId : randomUUID(), preview.trashId, item.recordId, 1, plan])
    })
  const normal = [create, moved].sort()
  await expect(invoke('app', true, normal)).rejects.toMatchObject({ code: '42501' })
  await expect(invoke('identity', false, normal)).rejects.toMatchObject({ code: '42501' })
  await expect(invoke('identity', true, [moved])).rejects.toThrow('receipt mismatch')
  await expect(invoke('identity', true, [...normal, randomUUID()].sort())).rejects.toThrow('receipt mismatch')
  await request(url, 400, { ...purge, preview: { ...preview, trashId: randomUUID() } }, { key })
  await request(url, 400, { ...purge, preview: { ...preview, target: { ...preview.target, kind: 'source' } } }, { key })
  expect(await receipts(keys)).toEqual(before)

  const replace = (operation: string, result: object) => f.owner.query(
    'UPDATE operations SET result=$3 WHERE space_id=$1 AND operation_id=$2', [f.alpha.spaceId, operation, result])
  for (const operation of normal) {
    const original = before.find(row => row.key === operation)!.result
    await replace(operation, operation === create ? {} : { ...original, target: { ...preview.target, id: randomUUID() } })
    try {
      await request(url, 503, purge, { key })
      await expect(invoke('identity', true, normal.filter(k => k !== operation))).rejects.toThrow('receipt mismatch')
    } finally { await replace(operation, original) }
  }
  await f.owner.query(`CREATE FUNCTION reject_purge() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.route LIKE 'POST /trash/%/purge' THEN RAISE EXCEPTION 'synthetic insert failure'; END IF;
    RETURN NEW; END $$;
    CREATE TRIGGER reject_purge BEFORE INSERT ON operations FOR EACH ROW EXECUTE FUNCTION reject_purge()`)
  try { await request(url, 503, purge, { key }) } finally {
    await f.owner.query('DROP TRIGGER reject_purge ON operations; DROP FUNCTION reject_purge()')
  }
  expect(await receipts(keys)).toStrictEqual(before)
  expect((await request(path + '/holds', 200)).json()).toStrictEqual(preview)
  const concurrent = await Promise.all([request(url, 200, purge, { key }), request(url, 200, purge, { key })])
  for (const result of concurrent) expect(result.json()).toEqual({
    target: preview.target, trashId: preview.trashId, purged: true,
  })
  expect(await receipts([key])).toHaveLength(1)
})

test('a single-record command and subsequent revision restore retire together', async () => {
  const first = (await request('/records', 201, { kind: 'note', body: '单项归档' })).json<RecordReceipt>()
  const archive = randomUUID(), restore = randomUUID()
  await request('/record-commands', 200, {
    action: 'archive', targets: [{ id: first.recordId, baseVersion: 1 }],
  }, { key: archive })
  const next = (await request('/revisions/' + first.revisionId + '/restore', 200,
    { baseVersion: 2, reason: '合成还原' }, { key: restore })).json<RecordReceipt>()
  const { path, purge } = await recycle(next)
  await request(path + '/purge', 200, purge)
  expect((await receipts([archive, restore])).map(r => r.route)).toEqual(['RETIRED', 'RETIRED'])
})
