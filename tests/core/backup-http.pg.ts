import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Check } from '@sinclair/typebox/value'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { backupReady, type BackupReady } from '../../contracts/recovery.ts'
import { decodePackage } from '../../server/src/recovery/private-package.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { sourceFixture } from './source-fixture.ts'

const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
const options = { backupRoot: '', limits, quotaBytes: 4_194_304 }
let backupRoot: string
let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => {
  backupRoot = await realpath(await mkdtemp(join(tmpdir(), 'eln-backup-http-')))
  options.backupRoot = backupRoot
  fixture = await sourceFixture(options)
})
afterAll(async () => {
  try { await fixture?.close() } finally {
    if (backupRoot) await rm(backupRoot, { recursive: true, force: true })
  }
})

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const download = (jobId: string) => '/backups/' + jobId + '/download'
const name = 'PRIVATE_SYNTHETIC_SCAN.bin'
const body = '合成备份正文 🧪'
const forged = '../PRIVATE_FORGED_PATH'
type Options = { actor?: typeof fixture.alpha | null, key?: string, payload?: object, omitCsrf?: boolean }

async function send(method: 'GET' | 'POST' | 'PUT', path: string, status: number, options: Options = {}) {
  const { actor = fixture.alpha, key = randomUUID(), payload, omitCsrf } = options
  const reply = await fixture.app.inject({
    method, url: '/api/v1' + path,
    headers: {
      origin: fixture.origin, ...(actor ? { cookie: actor.cookie } : {}),
      ...(actor && !omitCsrf ? { 'x-csrf-token': actor.csrf } : {}),
      ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {}),
      ...(method !== 'GET' && key ? { 'idempotency-key': key } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) {
    expect(reply.headers['content-disposition']).toBeUndefined()
    expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
    for (const marker of [name, body, forged, backupRoot, fixture.root, 'eln-backup/1']) {
      expect(reply.body.includes(marker)).toBe(false)
    }
  }
  return reply
}

async function start(key: string) {
  const job = (await send('POST', '/backups', 201, { key, payload: {} })).json<BackupReady>()
  expect(Check(backupReady, job)).toBe(true)
  expect(Date.parse(job.expiresAt)).toBeGreaterThan(Date.now())
  return job
}

async function read(job: BackupReady) {
  const reply = await send('GET', download(job.jobId), 200)
  expect(reply.headers['content-type']).toMatch(/^application\/octet-stream(?:;|$)/i)
  expect(reply.headers['content-disposition']).toMatch(/^attachment(?:;|$)/i)
  expect(Number(reply.headers['content-length'])).toBe(job.bytes)
  expect(reply.headers['x-content-type-options']).toBe('nosniff')
  const bytes = reply.rawPayload
  expect(bytes.length).toBe(job.bytes)
  expect(digest(bytes)).toBe(job.sha256)
  async function* chunks() {
    for (let p = 0; p < bytes.length; p += 31) yield bytes.subarray(p, p + 31)
  }
  const unpacked = await decodePackage(chunks(), limits, new AbortController().signal)
  expect(unpacked.bytes).toBe(job.bytes)
  expect(unpacked.sha256).toBe(job.sha256)
  return { bytes, inventory: unpacked.inventory, headers: reply.headers }
}

test('HTTP backups pin verified originals and history, reauthorize downloads and reject altered copies', async () => {
  const { alpha, beta, owner, admin } = fixture
  const data = Buffer.from([0, 255, 128, 65, 10, 0, 13, 7])
  const file = { name, localFileId: randomUUID(), bytes: data.length, mediaType: 'application/octet-stream',
    sha256: digest(data) }
  const sourceKey = randomUUID()
  const source = (await send('POST', '/sources', 201, {
    key: sourceKey, payload: { kind: 'managed', files: [file] },
  })).json<SourceReceipt>()
  const fileId = source.files[0]!.fileId
  const pending = await send('POST', '/backups', 409, { payload: {} })
  expect(pending.json()).toMatchObject({ error: { code: 'BACKUP_INVALID' } })
  await send('PUT', '/sources/' + source.sourceId + '/files/' + fileId, 200, { payload: data })
  const sourceRefs = [{ sourceId: source.sourceId, version: source.version }]
  const note = (await send('POST', '/records', 201, { payload: { kind: 'note', body, sourceRefs } })).json<RecordReceipt>()
  await send('POST', '/backups', 403, { payload: {}, omitCsrf: true })
  await send('POST', '/backups', 400, { payload: { path: forged } })
  await send('POST', '/backups', 400, { payload: {}, key: '' })
  await send('POST', '/backups', 409, { payload: {}, key: sourceKey })
  const key = randomUUID()
  const [job, replay] = await Promise.all([start(key), start(key)])
  expect(replay).toEqual(job)
  const space = join(backupRoot, alpha.spaceId)
  const files = await readdir(space)
  expect(files).toHaveLength(1)
  const privateKey = files[0]!
  expect(privateKey).not.toBe(job.jobId)
  const path = download(job.jobId)
  await send('GET', path, 401, { actor: null })
  await send('GET', path, 404, { actor: beta })
  await send('GET', path + '?path=' + encodeURIComponent(forged), 400)
  const empty = await send('POST', '/backups', 409, { key, actor: beta, payload: {} })
  expect(empty.json()).toMatchObject({ error: { code: 'BACKUP_EMPTY' } })
  await send('GET', download(privateKey), 404)
  await send('GET', download('not-a-job'), 400)
  const first = await read(job)
  expect(first.inventory.records.heads).toEqual([expect.objectContaining({ ...note, body, sourceRefs })])
  expect(first.inventory.sources.files).toMatchObject([{ fileId, bytes: data.length, sha256: file.sha256 }])
  expect(first.inventory.sources.versions).toMatchObject([{ detail: { source: { kind: 'managed', files: [file] } } }])
  // Independently recover the only original from the binary frame, without trusting the decoder's hash.
  const startOfData = first.bytes.length - 32 - data.length
  expect(first.bytes.subarray(startOfData, -32)).toEqual(data)
  const metadata = JSON.stringify([job, first.headers])
  for (const marker of [name, body, fileId, source.sourceId, note.recordId]) expect(metadata.includes(marker)).toBe(false)
  for (const secret of [privateKey, backupRoot, fixture.root, admin.login, admin.password, key, sourceKey,
    alpha.spaceId, beta.spaceId, alpha.csrf, alpha.cookie.split('=')[1]!, 'eln-backup-http-']) {
    expect(metadata.includes(secret) || first.bytes.includes(secret)).toBe(false)
  }

  await send('POST', '/records', 409, { key, payload: { kind: 'note', body: '禁止复用备份操作键' } })
  const later = (await send('POST', '/records', 201, { payload: { kind: 'note', body: '备份后的合成记录' } }))
    .json<RecordReceipt>()
  expect(await start(key)).toEqual(job)
  expect(await readdir(space)).toEqual(files)
  expect((await read(job)).bytes).toEqual(first.bytes)
  const nextKey = randomUUID()
  const budget = options.quotaBytes
  try {
    options.quotaBytes = job.bytes
    const full = await send('POST', '/backups', 507, { key: nextKey, payload: {} })
    expect(full.json()).toMatchObject({ error: { code: 'QUOTA_EXCEEDED' } })
    expect(await readdir(space)).toEqual(files)
  } finally { options.quotaBytes = budget }
  const next = await start(nextKey)
  expect(next.jobId).not.toBe(job.jobId)
  const fresh = await read(next)
  expect(fresh.inventory.records.heads).toHaveLength(2)
  expect(fresh.inventory.records.heads).toContainEqual(expect.objectContaining(later))

  // Fault injection is confined to this test's first package, never the original.
  const object = join(space, privateKey)
  expect(await realpath(object)).toBe(object)
  const handle = await open(object, 'r+')
  try {
    expect((await handle.stat()).nlink).toBe(1)
    expect(await handle.readFile()).toEqual(first.bytes)
    expect((await handle.write(Buffer.from([1]), 0, 1, startOfData)).bytesWritten).toBe(1)
  } finally { await handle.close() }
  await send('GET', path, 404, { actor: beta })
  const corrupt = await send('GET', path, 409)
  expect(corrupt.json()).toMatchObject({ error: { code: 'BACKUP_INVALID' } })
  await send('POST', '/backups', 409, { key, payload: {} })
  expect((await read(next)).bytes).toEqual(fresh.bytes)
  const expired = await owner.query(`UPDATE private_backups
    SET created_at=created_at-interval '48 hours', expires_at=expires_at-interval '48 hours'
    WHERE space_id=$1 AND job_id=$2 RETURNING expires_at<clock_timestamp() AS expired`,
  [alpha.spaceId, next.jobId])
  expect(expired.rows).toEqual([{ expired: true }])
  await send('GET', download(next.jobId), 404)
  await send('POST', '/backups', 404, { key: nextKey, payload: {} })
  // A rolled-back catalog must never reauthorize stale handles or
  // consume the same operation key to package changed data again.
  const local = cluster('test')
  const before = (await readdir(space)).sort()
  try {
    await migrate(local, 10)
    expect((await owner.query("SELECT to_regclass('public.private_backups') AS t")).rows).toEqual([{ t: null }])
  } finally { await migrate(local) }
  await send('GET', path, 404)
  await send('POST', '/backups', 404, { key, payload: {} })
  expect((await readdir(space)).sort()).toEqual(before)
  // The 011 rollback removed grants. The files are still real usage.
  const retry = randomUUID()
  try {
    options.quotaBytes = next.bytes
    await send('POST', '/backups', 507, { key: retry, payload: {} })
    expect((await readdir(space)).sort()).toEqual(before)
  } finally { options.quotaBytes = budget }
  const reopened = await read(await start(retry))
  expect(reopened.inventory.records).toEqual(fresh.inventory.records)
  expect(reopened.inventory.sources).toEqual(fresh.inventory.sources)
})
