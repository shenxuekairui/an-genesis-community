import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Folder } from '../../contracts/catalog.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { matchesTrashPreview, type TrashPreview, type TrashPreviewRequest } from '../../contracts/trash-preview.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { inspectImpact, inspectTrashHolds } from '../../server/src/recovery/trash-impact.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Options = { actor?: Fixture['alpha'], key?: string, omitCsrf?: boolean, patch?: boolean }
type Entry = { trashId: string, target: TrashPreviewRequest, deletedAt: string }
let fixture: Fixture
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => {
  if (!fixture) return
  try {
    await fixture.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [fixture.alpha.spaceId])
  } finally { await fixture.close() }
})

async function request(path: string, status = 200, payload?: object, options: Options = {}) {
  const { actor = fixture.alpha, key = randomUUID() } = options
  const method = options.patch ? 'PATCH' : !payload ? 'GET' : Buffer.isBuffer(payload) ? 'PUT' : 'POST'
  const reply = await fixture.app.inject({
    method, url: '/api/v1' + path,
    headers: {
      origin: fixture.origin, cookie: actor.cookie,
      ...(!options.omitCsrf ? { 'x-csrf-token': actor.csrf } : {}),
      ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {}),
      ...(payload && key ? { 'idempotency-key': key } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) {
    expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
  }
  return reply
}

async function preview(target: TrashPreviewRequest) {
  const value = (await request('/trash/preview', 200, target, { key: '' })).json<TrashPreview>()
  expect(matchesTrashPreview(target, value)).toBe(true)
  return value
}

function inspect(entry: Entry, actor = fixture.alpha) {
  return authorized(fixture.pool, actor.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    return inspectTrashHolds(db, entry.trashId)
  })
}

async function checkBin(items: Entry[], actor = fixture.alpha) {
  expect((await request('/trash', 200, undefined, { actor })).json()).toEqual({ items, nextCursor: null })
}

async function move(impact: TrashPreview, key: string) {
  const reply = await request('/trash', 201, { preview: impact, confirm: true }, { key })
  const entry = reply.json<Entry>()
  expect(entry).toEqual({ trashId: expect.any(String), target: impact.target, deletedAt: expect.any(String) })
  expect(Number.isFinite(Date.parse(entry.deletedAt))).toBe(true)
  return entry
}

async function restore({ trashId, target }: Entry, key: string) {
  const reply = await request('/trash/' + trashId + '/restore', 200, { confirm: true }, { key })
  expect(reply.json()).toEqual({ trashId, target, restored: true })
}

test('record removal and restore retain the folder and revision history, with account-bound receipts', async () => {
  const { recordId: id, version } = (await request('/records', 201, {
    kind: 'note', body: '合成目录记录',
  })).json<RecordReceipt>()
  const folder = (await request('/folders', 200, {
    action: 'create', kind: 'project', label: '合成回收项目',
  })).json<Folder>()
  await request('/folders', 200, { action: 'link', id: folder.id, baseVersion: 1, recordIds: [id] })
  const path = '/records/' + id
  const members = '/records?folderId=' + folder.id
  const detail = (await request(path)).json()
  const history = (await request(path + '/revisions')).json()
  const impact = await preview({ kind: 'record', id, version })
  expect(impact.counts.folders).toBe(1)
  const body = { preview: impact, confirm: true }
  const actor = fixture.beta
  const key = randomUUID()
  await request('/trash', 400, body, { key: '' })
  await request('/trash', 403, body, { omitCsrf: true })
  await request('/trash', 400, { ...body, confirm: false })
  await checkBin([])
  const [first, retry] = await Promise.all([move(impact, key), move(impact, key)])
  expect(retry).toEqual(first)
  await checkBin([first])
  await expect(inspect(first)).resolves.toEqual({
    trashId: first.trashId, target: first.target, counts: impact.counts, holds: ['FOLDER'],
  })
  await expect(inspect(first, actor)).rejects.toThrow('TARGET_MISSING')
  expect((await request('/trash?summary=true')).json()).toEqual({
    items: [{ ...first, summary: '合成目录记录' }], nextCursor: null,
  })
  expect((await request('/trash?summary=true', 200, undefined, { actor })).json()).toEqual({
    items: [], nextCursor: null,
  })
  await request(path, 404)
  await request(path + '/revisions', 404)
  await request('/trash/preview', 404, impact.target)
  expect((await request(members)).json()).toMatchObject({ items: [] })
  expect((await request('/records')).body).not.toContain(id)
  expect((await request('/folders')).body).not.toContain(id)
  await request('/folders', 409, { action: 'remove', id: folder.id, baseVersion: 2, recordIds: [] })
  await request('/workflows', 404, {
    question: '回收记录不能引用', steps: [{
      id: randomUUID(), order: 1, action: '检查', state: 'done', recordRefs: [{ recordId: id, version }],
    }],
  })
  await request('/exports/preview', 404, {
    kind: 'record', targets: [id], versions: [version], formats: ['markdown'],
    includeFileIds: [], excludeRefs: [], redactions: [],
  })
  await checkBin([], actor)
  expect((await request('/trash', 404, body, { actor, key })).body).not.toContain(id)
  const undo = '/trash/' + first.trashId + '/restore'
  await request(undo, 400, { confirm: true }, { key: '' })
  await request(undo, 403, { confirm: true }, { omitCsrf: true })
  expect((await request(undo, 404, { confirm: true }, { actor })).body).not.toContain(id)
  await checkBin([first])
  const restoreKey = randomUUID()
  await restore(first, restoreKey)
  expect(await move(impact, key)).toEqual(first)
  await checkBin([])
  expect((await request(path)).json()).toEqual(detail)
  expect((await request(path + '/revisions')).json()).toEqual(history)
  expect((await request(members)).json()).toMatchObject({ items: [{ recordId: id }] })

  // A delayed retry of the first restore must never consume a newer handle.
  const second = await move(await preview(impact.target), randomUUID())
  expect(second.trashId).not.toBe(first.trashId)
  await expect(inspect(first)).rejects.toThrow('TARGET_MISSING')
  await restore(first, restoreKey)
  await request('/trash/' + second.trashId + '/restore', 409, { confirm: true }, { key: restoreKey })
  await checkBin([second])
  await restore(second, randomUUID())
  await checkBin([])
})

test('a new inbound link invalidates a preview without changing the source version', async () => {
  const { sourceId, version } = (await request('/sources', 201, {
    kind: 'text', text: '合成来源',
  })).json<SourceReceipt>()
  const old = await preview({ kind: 'source', id: sourceId, version })
  expect(old.counts.activeRecords).toBe(0)
  const { recordId } = (await request('/records', 201, {
    kind: 'note', body: '新增引用', sourceRefs: [{ sourceId, version }],
  })).json<RecordReceipt>()
  await request('/trash', 409, { preview: old, confirm: true })
  await checkBin([])
  const current = await preview(old.target)
  expect(current.counts.activeRecords).toBe(1)
  const other = await preview({ kind: 'record', id: recordId, version: 1 })
  const key = randomUUID()
  await request('/trash', 409, { preview: current, confirm: true }, { key })
  const entry = await move(other, key)
  await request('/trash', 409, { preview: current, confirm: true }, { key })
  await checkBin([entry])
  await restore(entry, randomUUID())
  expect((await request('/records/' + recordId)).json()).toMatchObject({ sourceRefs: [{ sourceId, version }] })
  await checkBin([])
})

test('managed source restore preserves original bytes and both versions without exposing them to another account', async () => {
  const bytes = Buffer.from([0, 255, 19, 0, 128, 42])
  const file = {
    localFileId: randomUUID(), name: 'synthetic.bin', bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), mediaType: 'application/octet-stream',
  }
  const source = (await request('/sources', 201, { kind: 'managed', files: [file] })).json<SourceReceipt>()
  const path = '/sources/' + source.sourceId
  const fileId = source.files[0]!.fileId
  const pending = await preview({ kind: 'source', id: source.sourceId, version: 1 })
  expect(pending.counts.pendingFiles).toBe(1)
  await request('/trash', 409, { preview: pending, confirm: true })
  await request(path + '/files/' + fileId, 200, bytes)
  await request(path + '/versions', 201, { baseVersion: 1, change: { kind: 'note', note: '合成补注' } })
  const initial = (await request(path + '?version=1')).json()
  const head = (await request(path)).json()
  const impact = await preview({ kind: 'source', id: source.sourceId, version: 2 })
  expect(impact.counts).toMatchObject({ versions: 2, files: 1, pendingFiles: 0 })
  const entry = await move(impact, randomUUID())
  await checkBin([entry])
  expect((await request('/trash?summary=true')).json()).toEqual({
    items: [{ ...entry, summary: file.name }], nextCursor: null,
  })
  for (const url of [path, path + '?version=1', path + '/receipt', '/files/' + fileId + '/content',
    '/files/' + fileId + '/thumbnail']) await request(url, 404)
  expect((await request('/sources')).body).not.toContain(source.sourceId)
  await request(path + '/files/' + fileId, 404, bytes)
  await request(path + '/versions', 404, { baseVersion: 2, change: { kind: 'note', note: '拦截' } })
  await request('/records', 404, { kind: 'note', body: '拦截', sourceRefs: [{ sourceId: source.sourceId, version: 1 }] })
  await checkBin([], fixture.beta)
  await request('/trash/' + entry.trashId + '/restore', 404, { confirm: true }, { actor: fixture.beta })
  await restore(entry, randomUUID())
  await checkBin([])
  expect((await request(path + '?version=1')).json()).toEqual(initial)
  expect((await request(path)).json()).toEqual(head)
  const content = '/files/' + fileId + '/content'
  await request(content, 404, undefined, { actor: fixture.beta })
  expect((await request(content)).rawPayload).toEqual(bytes)
})

test('cursor stays exclusive after restore, downgrade and head changes cannot orphan any item', async () => {
  const entries: Entry[] = []
  for (const label of ['甲', '乙', '丙']) {
    const { sourceId: id, version } = (await request('/sources', 201, {
      kind: 'text', text: '合成分页' + label,
    })).json<SourceReceipt>()
    entries.push(await move(await preview({ kind: 'source', id, version }), randomUUID()))
  }
  entries.sort((a, b) => a.trashId.localeCompare(b.trashId))
  const first = entries[0]!
  await request('/trash?limit=0', 400)
  await request('/trash?after=bad', 400)
  expect((await request('/trash?limit=1')).json()).toEqual({ items: [first], nextCursor: first.trashId })
  await expect(migrate(cluster('test'), 11)).rejects.toThrow('Restore all trash entries')
  await expect(fixture.owner.query('UPDATE sources SET version=version+1 WHERE space_id=$1 AND id=$2',
    [fixture.alpha.spaceId, first.target.id])).rejects.toMatchObject({ code: '23503' })
  await checkBin(entries)
  await restore(first, randomUUID())
  const tail = '/trash?limit=2&after=' + first.trashId
  expect((await request(tail)).json()).toEqual({ items: entries.slice(1), nextCursor: null })
  expect((await request(tail, 200, undefined, { actor: fixture.beta })).json()).toEqual({ items: [], nextCursor: null })
  for (const entry of entries.slice(1)) await restore(entry, randomUUID())
  await checkBin([])
})

test('a running experiment cannot disappear from the active run list', async () => {
  const { recordId: id, version } = (await request('/records', 201, {
    kind: 'experiment', body: '合成实验运行中', execution: 'running', confirmExecution: true,
  })).json<RecordReceipt>()
  const impact = await preview({ kind: 'record', id, version })
  await request('/trash', 409, { preview: impact, confirm: true })
  await expect(fixture.owner.query("UPDATE runs SET execution='ended' WHERE space_id=$1 AND record_id=$2",
    [fixture.alpha.spaceId, id])).rejects.toThrow('Record history mismatch')
  // Also reject an inconsistent index before the deferred constraint fires.
  await expect(authorized(fixture.pool, fixture.alpha.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    await db.query("UPDATE runs SET execution='ended' WHERE record_id=$1", [id])
    await inspectImpact(db, impact.target)
    throw new Error('INCONSISTENT_RUN_ACCEPTED')
  })).rejects.toThrow('INVALID_RESTORE_INDEXES')
  expect((await request('/records/' + id)).json()).toMatchObject({ execution: 'running' })
  await checkBin([])
})

test('a historical reference remains in history but cannot bypass the gate via a new workflow', async () => {
  const { sourceId, version } = (await request('/sources', 201, {
    kind: 'text', text: '历史资料',
  })).json<SourceReceipt>()
  const sourceRefs = [{ sourceId, version }]
  const { recordId } = (await request('/records', 201, {
    kind: 'note', body: '历史引用', sourceRefs,
  })).json<RecordReceipt>()
  const url = '/records/' + recordId
  await request(url, 200, { baseVersion: 1, changes: { sourceRefs: [] } }, { patch: true })
  const history = (await request(url + '/revisions')).json()
  const snapshot = await preview({ kind: 'source', id: sourceId, version })
  expect(snapshot.counts).toMatchObject({ historicalRecords: 1, activeRecords: 0 })
  const entry = await move(snapshot, randomUUID())
  await expect(inspect(entry)).resolves.toEqual({
    trashId: entry.trashId, target: entry.target, counts: snapshot.counts, holds: ['HISTORY'],
  })
  const flow = { question: '历史核对', steps: [{
    id: randomUUID(), order: 1, action: '查证', state: 'done', recordRefs: [{ recordId, version: 1 }],
  }] }
  await request('/workflows', 404, flow)
  expect((await request(url + '/revisions')).json()).toEqual(history)
  await restore(entry, randomUUID())
  await request('/workflows', 201, flow)
  const current = await preview(snapshot.target)
  expect(current.counts.activeWorkflows).toBe(1)
  await request('/trash', 409, { preview: current, confirm: true })
  await checkBin([])
})

test('opt-in hints preserve Unicode boundaries, omit external paths and remain outside receipts', async () => {
  const marker = 'PRIVATE_LOCATION_' + randomUUID()
  const cases = [
    { source: { kind: 'external', locator: marker }, expected: '外部来源' },
    { source: { kind: 'external', locator: marker, title: '已登记文件' }, expected: '已登记文件' },
    { source: { kind: 'text', text: '甲\n\t乙\u202e丙' }, expected: '甲 乙 丙' },
    { source: { kind: 'text', text: '🧪'.repeat(81) }, expected: '🧪'.repeat(80) },
  ]
  for (const { source, expected } of cases) {
    const { sourceId: id, version } = (await request('/sources', 201, source)).json<SourceReceipt>()
    const entry = await move(await preview({ kind: 'source', id, version }), randomUUID())
    const list = await request('/trash?summary=true&limit=1')
    expect(list.body).not.toContain(marker)
    expect(list.json()).toEqual({ items: [{ ...entry, summary: expected }], nextCursor: null })
    await checkBin([entry])
    await restore(entry, randomUUID())
  }
})

test('multi-record changes and frozen Markdown still hold a hidden record with no incoming links', async () => {
  const records = await Promise.all(['第一份', '第二份'].map(async body =>
    (await request('/records', 201, { kind: 'note', body })).json<RecordReceipt>()))
  const id = records[0]!.recordId
  await request('/exports/preview', 201, {
    kind: 'record', targets: [id], versions: [1], formats: ['markdown'],
    includeFileIds: [], excludeRefs: [], redactions: [],
  })
  const targets = records.map(r => ({ id: r.recordId, baseVersion: r.version }))
  await request('/record-commands', 200, { action: 'archive', targets })
  const snapshot = await preview({ kind: 'record', id, version: 2 })
  expect(snapshot.counts).toMatchObject({ snapshots: 1, historicalRecords: 0, activeRecords: 0 })
  const entry = await move(snapshot, randomUUID())
  const before = await fixture.owner.query('SELECT count(*) AS n FROM operations WHERE space_id=$1', [fixture.alpha.spaceId])
  await expect(inspect(entry)).resolves.toEqual({
    trashId: entry.trashId, target: entry.target,
    counts: snapshot.counts, holds: ['EXPORT_SNAPSHOT', 'SHARED_REVISION_GROUP'],
  })
  const after = await fixture.owner.query('SELECT count(*) AS n FROM operations WHERE space_id=$1', [fixture.alpha.spaceId])
  expect(after.rows).toEqual(before.rows)
  await restore(entry, randomUUID())
  for (const r of records) {
    expect((await request('/records/' + r.recordId)).json()).toMatchObject({ version: 2, filing: 'archived' })
  }
})
