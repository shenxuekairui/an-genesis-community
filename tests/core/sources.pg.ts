import { createHash, randomUUID } from 'node:crypto'
import { readdir, statfs } from 'node:fs/promises'
import { Ajv } from 'ajv'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { sourceReceipt, type CreateSource, type SourceReceipt } from '../../contracts/core.ts'
import { sourceDetail, type SourceDetail } from '../../contracts/sources.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Account = Fixture['alpha']
type Slot = Extract<CreateSource, { kind: 'managed' }>['files'][number]
const ajv = new Ajv()
const validReceipt = ajv.compile<SourceReceipt>(sourceReceipt)
const validDetail = ajv.compile<SourceDetail>(sourceDetail)
let fixture: Fixture
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

function slot(bytes: Buffer, name = '原始数据.bin', mediaType = 'application/octet-stream'): Slot {
  return {
    localFileId: randomUUID(), name, mediaType, bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

async function request(method: 'GET' | 'POST' | 'PUT', path: string, options: {
  actor?: Account | null, key?: string, payload?: object, origin?: string,
} = {}) {
  const { actor = fixture.alpha, key = randomUUID(), payload, origin = fixture.origin } = options
  const reply = await fixture.app.inject({
    method, url: '/api/v1' + path,
    headers: {
      origin,
      ...(actor ? { cookie: actor.cookie, 'x-csrf-token': actor.csrf } : {}),
      ...(method !== 'GET' && key ? { 'idempotency-key': key } : {}),
      ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  const context = method + ' ' + path + ' (' + reply.statusCode + ')'
  expect(reply.headers['cache-control'], context).toBe('no-store')
  if (reply.statusCode >= 400) {
    const error = reply.json<{ error: { code: string, requestId: string, retryable: boolean } }>().error
    expect(typeof error?.code, context).toBe('string')
    expect(typeof error?.requestId, context).toBe('string')
    expect(typeof error?.retryable, context).toBe('boolean')
  }
  return reply
}

type Reply = Awaited<ReturnType<typeof request>>
function receipt(reply: Reply, status = 200) {
  expect(reply.statusCode).toBe(status)
  const result = reply.json<SourceReceipt>()
  expect(validReceipt(result)).toBe(true)
  return result
}

function failure(reply: Reply, status: number, code: string) {
  expect(reply.statusCode).toBe(status)
  expect(reply.json<{ error: { code: string } }>().error.code).toBe(code)
}

async function initialDetail(sourceId: string) {
  const reply = await request('GET', '/sources/' + sourceId)
  expect(reply.statusCode).toBe(200)
  const data = reply.json<SourceDetail>()
  expect(validDetail(data)).toBe(true)
  const { parentVersion, note, createdAt, ...detail } = data
  expect(parentVersion).toBeNull()
  expect(note).toBeNull()
  expect(Number.isFinite(Date.parse(createdAt))).toBe(true)
  return detail
}

async function reserve(...files: Slot[]) {
  const reply = await request('POST', '/sources', { payload: { kind: 'managed', files } })
  const created = receipt(reply, 201)
  expect(created.version).toBe(1)
  expect(created.files.map(f => f.localFileId)).toEqual(files.map(f => f.localFileId))
  expect(created.files.every(f => f.state === 'pending')).toBe(true)
  expect(new Set(created.files.map(f => f.fileId)).size).toBe(files.length)
  return created
}

async function counts({ spaceId } = fixture.alpha) {
  const { rows } = await fixture.owner.query<{ sources: number, files: number }>(`
    SELECT (SELECT count(*) FROM sources WHERE space_id = $1)::int AS sources,
           (SELECT count(*) FROM files WHERE space_id = $1)::int AS files`, [spaceId])
  return rows[0]!
}

async function inventory() {
  return (await readdir(fixture.root, { recursive: true })).sort()
}

test('creation rejects missing authorization, injected ownership, duplicate slots and oversized manifests', async () => {
  const before = await counts()
  const payload = { kind: 'text', text: '合成原话' }
  const path = '/sources'
  expect((await request('POST', path, { payload, actor: null })).statusCode).toBe(401)
  expect((await request('POST', path, { payload, origin: 'https://foreign.invalid' })).statusCode).toBe(403)
  const mixed = { ...fixture.alpha, csrf: fixture.beta.csrf }
  expect((await request('POST', path, { payload, actor: mixed })).statusCode).toBe(403)
  expect((await request('POST', path, { payload, key: '' })).statusCode).toBe(400)
  const file = slot(Buffer.from('abc'))
  for (const invalid of [
    { ...payload, spaceId: fixture.beta.spaceId },
    { kind: 'managed', files: [file, { ...file, name: 'other' }] },
    { kind: 'managed', files: [{ ...file, state: 'verified' }] },
    { kind: 'external', locator: 'x'.repeat(4097) },
  ]) {
    expect((await request('POST', path, { payload: invalid })).statusCode).toBe(400)
  }
  const huge = { kind: 'managed', files: [{ ...file, bytes: 8193 }] }
  failure(await request('POST', path, { payload: huge }), 413, 'FILE_TOO_LARGE')
  expect(await counts()).toEqual(before)
})

test('three concurrent submissions share one source, reordered keys replay and changed text is refused', async () => {
  const before = await counts()
  const key = randomUUID()
  const payload = { kind: 'text', text: '   甲🧪\r\n−1.40 V\n', title: '合成测试' }
  const replies = await Promise.all(Array.from({ length: 3 }, () => request('POST', '/sources', { key, payload })))
  const created = receipt(replies[0]!, 201)
  expect(created.files).toEqual([])
  for (const reply of replies) expect(receipt(reply, 201)).toEqual(created)
  const reordered = { title: payload.title, text: payload.text, kind: payload.kind }
  expect(receipt(await request('POST', '/sources', { key, payload: reordered }), 201)).toEqual(created)
  failure(await request('POST', '/sources', { key, payload: { ...payload, text: '替换' } }), 409, 'OPERATION_REUSED')
  expect(await initialDetail(created.sourceId)).toEqual({ ...created, source: payload })
  expect(await counts()).toEqual({ ...before, sources: before.sources + 1 })
})

test('external locations round trip without reserving or writing managed files', async () => {
  const before = await inventory()
  const original = await counts()
  const payload = { kind: 'external', locator: 'NMR/模拟 1/1/fid', device: '合成设备' }
  const created = receipt(await request('POST', '/sources', { payload }), 201)
  expect(created.files).toEqual([])
  expect(await initialDetail(created.sourceId)).toEqual({ ...created, source: payload })
  expect((await counts()).files).toBe(original.files)
  expect(await inventory()).toEqual(before)
})

test('same-name slots uploaded out of order remain distinct through concurrent retries', async () => {
  const before = await counts()
  const first = Buffer.from([0, 255, 0, 1])
  const second = Buffer.from([0, 255, 0, 2])
  const files = [slot(first), slot(second)]
  const created = await reserve(...files)
  const path = '/sources/' + created.sourceId
  const one = created.files[0]!.fileId
  const two = created.files[1]!.fileId
  const content = '/files/' + one + '/content'
  expect((await request('GET', content)).statusCode).toBe(409)
  const key = randomUUID()
  const upload = path + '/files/' + two
  const replies = await Promise.all(Array.from({ length: 3 }, () => request('PUT', upload, { payload: second, key })))
  const partial = { ...created, files: [created.files[0], { ...created.files[1], state: 'verified' }] }
  for (const reply of replies) expect(receipt(reply)).toEqual(partial)
  expect(receipt(await request('GET', path + '/receipt'))).toEqual(partial)
  expect(await initialDetail(created.sourceId)).toEqual({ ...partial, source: { kind: 'managed', files } })
  expect((await request('GET', content)).statusCode).toBe(409)
  failure(await request('PUT', upload, { payload: first, key }), 409, 'OPERATION_REUSED')
  failure(await request('PUT', path + '/files/' + one, { payload: first, key }), 409, 'OPERATION_REUSED')
  const done = { ...created, files: created.files.map(f => ({ ...f, state: 'verified' })) }
  expect(receipt(await request('PUT', path + '/files/' + one, { payload: first }))).toEqual(done)
  expect(receipt(await request('PUT', upload, { payload: second, key }))).toEqual(done)
  expect(receipt(await request('GET', path + '/receipt'))).toEqual(done)
  expect((await request('GET', content)).rawPayload).toEqual(first)
  expect((await request('GET', '/files/' + two + '/content')).rawPayload).toEqual(second)
  expect((await request('GET', '/files/' + one + '/thumbnail')).statusCode).toBe(422)
  expect(await counts()).toEqual({ sources: before.sources + 1, files: before.files + 2 })
})

test('wrong length or digest stays pending and does not consume the original operation key', async () => {
  const payload = Buffer.from('abc')
  const created = await reserve(slot(payload))
  const path = '/sources/' + created.sourceId
  const id = created.files[0]!.fileId
  const upload = path + '/files/' + id
  const key = randomUUID()
  for (const bytes of ['ab', 'abcd', 'abd']) {
    expect((await request('PUT', upload, { key, payload: Buffer.from(bytes) })).statusCode).toBe(400)
    expect(receipt(await request('GET', path + '/receipt'))).toEqual(created)
    expect((await request('GET', '/files/' + id + '/content')).statusCode).toBe(409)
  }
  expect(receipt(await request('PUT', upload, { key, payload })).files[0]!.state).toBe('verified')
  expect((await request('GET', '/files/' + id + '/content')).rawPayload).toEqual(payload)
})

test('an empty original still needs an explicit upload and a verified receipt', async () => {
  const payload = Buffer.alloc(0)
  const created = await reserve(slot(payload))
  const file = '/files/' + created.files[0]!.fileId
  failure(await request('GET', file + '/content'), 409, 'ATTACHMENT_MISSING')
  const path = '/sources/' + created.sourceId + file
  expect(receipt(await request('PUT', path, { payload })).files[0]!.state).toBe('verified')
  const reply = await request('GET', file + '/content')
  expect(reply.statusCode).toBe(200)
  expect(reply.rawPayload).toEqual(payload)
})

test('neither the wrong source nor a different space can claim a known slot or read its derivatives', async () => {
  const payload = await sharp({ create: { width: 9, height: 7, channels: 3, background: '#f80a02' } }).png().toBuffer()
  const file = slot(payload, '合成原图.png', 'image/png')
  const original = await reserve(file)
  const other = await reserve(file)
  expect(other.sourceId).not.toBe(original.sourceId)
  const id = original.files[0]!.fileId
  const path = '/sources/' + original.sourceId
  const upload = path + '/files/' + id
  const key = randomUUID()
  const actor = fixture.beta
  failure(await request('PUT', '/sources/' + other.sourceId + '/files/' + id, { payload }), 404, 'NOT_FOUND')
  failure(await request('PUT', upload, { actor, payload, key }), 404, 'NOT_FOUND')
  expect((await request('PUT', upload, { payload, key, actor: null })).statusCode).toBe(401)
  expect(receipt(await request('GET', path + '/receipt'))).toEqual(original)
  expect(receipt(await request('PUT', upload, { payload, key })).files[0]!.state).toBe('verified')
  failure(await request('PUT', upload, { actor, payload, key }), 404, 'NOT_FOUND')
  for (const route of [path, path + '/receipt', '/files/' + id + '/content', '/files/' + id + '/thumbnail']) {
    const denied = await request('GET', route, { actor })
    failure(denied, 404, 'NOT_FOUND')
    for (const value of [file.name, file.sha256, original.sourceId, fixture.root]) {
      expect(denied.body.includes(value)).toBe(false)
    }
    expect((await request('GET', route, { actor: null })).statusCode).toBe(401)
  }
  failure(await request('GET', '/files/' + randomUUID() + '/content'), 404, 'NOT_FOUND')
  expect(receipt(await request('GET', '/sources/' + other.sourceId + '/receipt'))).toEqual(other)
})

test.each(['png', 'jpeg', 'webp'] as const)('%s preview decodes as JPEG and preserves original bytes', async format => {
  const payload = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#ed1208' } })
    .toFormat(format).toBuffer()
  expect(payload.length).toBeLessThan(1024)
  const created = await reserve(slot(payload, '原件.' + format, 'image/' + format))
  const id = created.files[0]!.fileId
  const file = '/files/' + id
  expect((await request('GET', file + '/thumbnail')).statusCode).toBe(409)
  expect(receipt(await request('PUT', '/sources/' + created.sourceId + file, { payload })).files[0]!.state).toBe('verified')
  const preview = await request('GET', file + '/thumbnail')
  expect(preview.statusCode).toBe(200)
  expect(preview.headers['content-type']).toMatch(/^image\/jpeg\b/)
  const decoded = sharp(preview.rawPayload)
  expect((await decoded.metadata()).format).toBe('jpeg')
  const pixel = await decoded.resize(1, 1).raw().toBuffer()
  expect(pixel[0]).toBeGreaterThan(200)
  expect(pixel[1]).toBeLessThan(50)
  expect(pixel[2]).toBeLessThan(50)
  const content = await request('GET', file + '/content')
  expect(content.statusCode).toBe(200)
  expect(content.rawPayload).toEqual(payload)
})

test('a PNG label cannot turn invalid bytes into a preview or damage the original', async () => {
  const payload = Buffer.from('not an image')
  const created = await reserve(slot(payload, '合成.png', 'image/png'))
  const file = '/files/' + created.files[0]!.fileId
  expect(receipt(await request('PUT', '/sources/' + created.sourceId + file, { payload })).files[0]!.state).toBe('verified')
  expect((await request('GET', file + '/thumbnail')).statusCode).toBe(422)
  expect((await request('GET', file + '/content')).rawPayload).toEqual(payload)
})

test('AC04 disk reserve alone rejects an original without consuming its key, then one retry delivers the exact bytes', async () => {
  const { storage, owner, alpha } = fixture
  const bytes = Buffer.from('合成原件 · AC04\r\n0.00 mg\n')
  const file = slot(bytes)
  const key = randomUUID()
  const create = () => request('POST', '/sources', { key, payload: { kind: 'managed', files: [file] } })
  const before = await counts()
  const originals = await inventory()
  const { rows: [space] } = await owner.query<{ used: number }>(
    'SELECT coalesce(sum(bytes),0)::int AS used FROM files WHERE space_id=$1', [alpha.spaceId])
  expect(space!.used + bytes.length).toBeLessThan(storage.quotaBytes)
  expect(bytes.length).toBeLessThan(storage.maxFileBytes)

  // Exercise the real volume check on the isolated fixture, without filling the disk.
  const volume = await statfs(fixture.root, { bigint: true })
  expect(volume.bavail * volume.bsize).toBeLessThan(BigInt(Number.MAX_SAFE_INTEGER))
  const previous = storage.freeReserveBytes
  try {
    storage.freeReserveBytes = Number.MAX_SAFE_INTEGER
    const rejected = await create()
    failure(rejected, 507, 'QUOTA_EXCEEDED')
    expect(validReceipt(rejected.json())).toBe(false)
    expect(await counts()).toEqual(before)
    expect(await inventory()).toEqual(originals)
    expect((await owner.query('SELECT 1 FROM operations WHERE space_id=$1 AND operation_id=$2',
      [alpha.spaceId, key])).rowCount).toBe(0)
  } finally { storage.freeReserveBytes = previous }

  const pending = receipt(await create(), 201)
  expect(pending.version).toBe(1)
  expect(pending.files).toEqual([{ localFileId: file.localFileId, fileId: expect.any(String), state: 'pending' }])
  const path = '/files/' + pending.files[0]!.fileId
  failure(await request('GET', path + '/content'), 409, 'ATTACHMENT_MISSING')
  const uploadKey = randomUUID()
  const upload = () => request('PUT', '/sources/' + pending.sourceId + path, { key: uploadKey, payload: bytes })
  const verified = { ...pending, files: [{ ...pending.files[0]!, state: 'verified' }] }
  expect(receipt(await upload())).toEqual(verified)
  expect(receipt(await create(), 201)).toEqual(verified)
  expect(receipt(await upload())).toEqual(verified)
  expect(await initialDetail(pending.sourceId)).toEqual({ ...verified, source: { kind: 'managed', files: [file] } })
  const content = await request('GET', path + '/content')
  expect(content.statusCode).toBe(200)
  expect(content.rawPayload).toEqual(bytes)
  expect(await counts()).toEqual({ sources: before.sources + 1, files: before.files + 1 })
})

test('concurrent reservations cannot overspend the last bytes, external registration still works', async () => {
  const actor = fixture.beta
  const before = await counts(actor)
  const allocate = (size: number, count = 1) => request('POST', '/sources', {
    actor, payload: { kind: 'managed', files: Array.from({ length: count }, () => slot(Buffer.alloc(size))) },
  })
  // 16 × 960 B leaves 1024 B. Either contender fits separately but not both.
  for (let i = 0; i < 2; i++) expect(receipt(await allocate(960, 8), 201).files.length).toBe(8)
  const replies = await Promise.all([allocate(900), allocate(900)])
  expect(replies.map(r => r.statusCode).sort()).toEqual([201, 507])
  failure(replies.find(r => r.statusCode === 507)!, 507, 'QUOTA_EXCEEDED')
  expect(receipt(await allocate(124), 201).files.length).toBe(1)
  failure(await allocate(1), 507, 'QUOTA_EXCEEDED')
  expect(await counts(actor)).toEqual({ sources: before.sources + 4, files: before.files + 18 })
  const payload = { kind: 'external', locator: '模拟设备/数据文件' }
  expect(receipt(await request('POST', '/sources', { actor, payload }), 201).files).toEqual([])
})
