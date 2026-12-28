import { createHash, randomUUID } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { readBackupSources } from '../../server/src/recovery/backup-sources.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

async function request(path: string, payload?: object) {
  const { origin, app, alpha } = fixture
  const upload = Buffer.isBuffer(payload)
  const reply = await app.inject({
    method: upload ? 'PUT' : payload ? 'POST' : 'GET', url: '/api/v1' + path,
    headers: {
      origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf,
      ...(payload ? { 'idempotency-key': randomUUID() } : {}),
      ...(upload ? { 'content-type': 'application/octet-stream' } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, path).toBe(payload && !upload ? 201 : 200)
  return reply
}

function backup(who = fixture.alpha, signal = new AbortController().signal) {
  return authorized(fixture.pool, who.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    return readBackupSources(db, fixture.root, signal)
  })
}

test('backup verifies both same-name originals even after a reorder and a text-only derivative', async () => {
  const bytes = [Buffer.from([0, 255, 1, 2]), Buffer.from([0, 255, 2, 1])]
  const manifest = bytes.map(data => ({
    localFileId: randomUUID(), name: '同名原件.bin', mediaType: 'application/octet-stream',
    bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  }))
  const receipt = (await request('/sources', { kind: 'managed', files: manifest })).json<SourceReceipt>()
  const { sourceId } = receipt
  const path = '/sources/' + sourceId
  const fileIds = receipt.files.map(row => row.fileId)
  expect(new Set(fileIds).size).toBe(2)
  await request(path + '/files/' + fileIds[1], bytes[1]!)
  await expect(backup()).rejects.toThrow(/^ATTACHMENT_MISSING$/)
  await request(path + '/files/' + fileIds[0], bytes[0]!)
  await request(path + '/versions', { baseVersion: 1, change: { kind: 'reorder', fileIds: [...fileIds].reverse() } })
  await request(path + '/versions', {
    baseVersion: 2, change: { kind: 'derive', source: { kind: 'text', text: '合成转写 🧪' } },
  })
  const history: SourceDetail[] = []
  for (const v of [1, 2, 3]) history.push((await request(path + '?version=' + v)).json<SourceDetail>())
  expect(history.map(detail => detail.files.map(slot => slot.fileId))).toEqual([fileIds, [...fileIds].reverse(), []])

  const { actorId, createdAt, versions, verified } = await authorized(fixture.pool,
    fixture.alpha.cookie.split('=')[1]!, 'web', async (db, actor) => {
      await enterBusiness(db)
      const clock = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      const head = await db.query<{ time: string }>(
        "SELECT to_char(created_at AT TIME ZONE 'UTC',$2) AS time FROM sources WHERE id=$1", [sourceId, clock])
      const versions = await db.query<{ time: string }>(
        "SELECT to_char(created_at AT TIME ZONE 'UTC',$2) AS time FROM source_versions WHERE source_id=$1 ORDER BY version",
        [sourceId, clock])
      const files = await db.query<{ id: string, time: string }>(
        "SELECT id,to_char(verified_at AT TIME ZONE 'UTC',$2) AS time FROM files WHERE source_id=$1", [sourceId, clock])
      return { actorId: actor.id, createdAt: head.rows[0]!.time, versions: versions.rows,
        verified: new Map(files.rows.map(row => [row.id, row.time])) }
    })
  for (const time of [createdAt, ...versions.map(row => row.time), ...verified.values()]) {
    expect(time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/)
  }
  const snapshot = await backup()
  expect(snapshot.heads).toEqual([{ sourceId, version: 3, createdAt }])
  expect(snapshot.versions).toHaveLength(3)
  for (const detail of history) {
    expect(snapshot.versions).toContainEqual({
      authorId: actorId, detail: { ...detail, createdAt: versions[detail.version - 1]!.time },
    })
  }
  expect(snapshot.files).toHaveLength(2)
  for (const [index, fileId] of fileIds.entries()) {
    const { bytes, sha256 } = manifest[index]!
    expect(snapshot.files).toContainEqual({ fileId, bytes, sha256, verifiedAt: verified.get(fileId) })
  }
  await expect(backup(fixture.beta)).resolves.toEqual({ heads: [], versions: [], files: [] })
  await expect(backup(fixture.alpha, AbortSignal.abort())).rejects.toThrow()

  // Overwrite only our own synthetic file through the same open descriptor.
  // The head has no attachments so trusting only the latest version would miss this fault.
  const original = join(await realpath(fixture.root), fixture.alpha.spaceId, fileIds[0]!)
  expect(await realpath(original)).toBe(original)
  const file = await open(original, 'r+')
  try {
    expect((await file.stat()).nlink).toBe(1)
    expect(await file.readFile()).toEqual(bytes[0])
    try {
      expect((await file.write(bytes[1]!, 0, bytes[1]!.length, 0)).bytesWritten).toBe(bytes[0]!.length)
      await file.sync()
      await expect(backup()).rejects.toThrow(/^ATTACHMENT_MISSING$/)
      await expect(backup(fixture.beta)).resolves.toEqual({ heads: [], versions: [], files: [] })
    } finally {
      await file.write(bytes[0]!, 0, bytes[0]!.length, 0)
      await file.sync()
    }
  } finally {
    await file.close()
  }
  expect((await request('/files/' + fileIds[0] + '/content')).rawPayload).toEqual(bytes[0])
  expect(await backup()).toEqual(snapshot)
})

test.each([
  { kind: 'text' }, { kind: 'text', text: '  ' },
  { kind: 'managed', files: [] }, { kind: 'external', locator: '  ' },
])('rejects invalid JSONB from the otherwise legal $kind discriminator', async source => {
  const inject = () => authorized(fixture.pool, fixture.beta.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    const sourceId = randomUUID()
    await db.query('INSERT INTO sources(space_id,id,version) VALUES(current_space(),$1,1)', [sourceId])
    await db.query('INSERT INTO source_versions(space_id,source_id,version,author_id,source) VALUES(current_space(),$1,1,$2,$3)',
      [sourceId, actor.id, source])
    await readBackupSources(db, fixture.root, new AbortController().signal)
    throw new Error('CORRUPT_INPUT_ACCEPTED')
  })
  await expect(inject()).rejects.toThrow(/^INVALID_BACKUP_SOURCES$/)
  await expect(backup(fixture.beta)).resolves.toEqual({ heads: [], versions: [], files: [] })
})
