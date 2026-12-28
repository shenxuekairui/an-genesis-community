import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordDetail } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

test('restore retains each fid path and byte stream, order history and all three external reference states', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'directory-restore-')))
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  const keys: string[] = []
  let fixture: Fixture | undefined
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const { app, origin, alpha, beta, owner } = fixture
    async function send(path: string, status: number, payload?: object, actor = alpha, key = randomUUID()) {
      const validate = path === '/restores/validate'
      const method = !payload ? 'GET' : Buffer.isBuffer(payload) && !validate ? 'PUT' : 'POST'
      if (payload && !validate && path !== '/backups' && path !== '/restores') keys.push(key)
      const reply = await app.inject({
        method, url: '/api/v1' + path,
        headers: {
          origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }),
          ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
            'content-length': String(payload.length), ...(validate && { 'x-backup-sha256': digest(payload) }) }),
        }, ...(payload && { payload }),
      })
      expect(reply.statusCode, method + ' ' + path).toBe(status)
      expect(reply.headers['cache-control']).toBe('no-store')
      return reply
    }

    const data = [Buffer.from([0, 255, 1, 2]), Buffer.from([0, 255, 2, 1])]
    const files = data.map((bytes, i) => ({
      localFileId: randomUUID(), name: 'fid', relativePath: i === 0 ? '甲/fid' : '乙/fid',
      bytes: bytes.length, sha256: digest(bytes), mediaType: 'application/octet-stream',
    }))
    const managed = (await send('/sources', 201, { kind: 'managed', files })).json<SourceReceipt>()
    const path = '/sources/' + managed.sourceId
    const ids = managed.files.map(slot => slot.fileId)
    for (const i of [1, 0]) await send(path + '/files/' + ids[i], 200, data[i]!)
    await send(path + '/versions', 201, { baseVersion: 1, change: { kind: 'reorder', fileIds: [...ids].reverse() } })
    const original = { kind: 'external', locator: '合成位置甲/fid',
      details: { filename: 'fid', checkedAt: '2026-06-01T12:00:00Z' } }
    const external = (await send('/sources', 201, original)).json<SourceReceipt>()
    const revisions = '/sources/' + external.sourceId + '/versions'
    await send(revisions, 201, { baseVersion: 1, change: { kind: 'missing' } })
    const locator = '合成位置乙/fid'
    await send(revisions, 201, { baseVersion: 2, change: { kind: 'location', locator } })
    await send('/records', 201, { kind: 'observation', body: '合成目录', sourceRefs: [
      { sourceId: managed.sourceId, version: 2 }, { sourceId: external.sourceId, version: 3 },
    ] })

    // Damage only the synthetic relational index. A valid but unrelated
    // directory must fail correspondence even when the bytes still match.
    const attempt = randomUUID()
    const replace = (from: string, to: string) => owner.query(
      'UPDATE files SET relative_path=$4 WHERE space_id=$1 AND id=$2 AND relative_path=$3',
      [alpha.spaceId, ids[0], from, to])
    expect((await replace('甲/fid', '丙/fid')).rowCount).toBe(1)
    try {
      const refused = await send('/backups', 503, {}, alpha, attempt)
      expect(refused.json().error.code).toBe('TEMPORARY_FAILURE')
      expect(refused.body).not.toContain('丙/fid')
    } finally { expect((await replace('丙/fid', '甲/fid')).rowCount).toBe(1) }
    const job = (await send('/backups', 201, {}, alpha, attempt)).json<BackupReady>()
    const archive = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(archive)).toBe(job.sha256)
    await send('/restores/validate', 404, archive, beta)
    await clearSynthetic(fixture, keys)
    const probe = (await send('/restores/validate', 201, archive)).json<RestoreValidated>()
    expect(probe).toMatchObject({ targetSpaceEmpty: true, counts: { files: 2, external: 3 },
      externalCount: 3, warnings: ['EXTERNAL_FILES_NEED_REVIEW'] })
    const done = (await send('/restores', 201, { validationId: probe.validationId, confirmEmpty: true }))
      .json<RestoreCompleted>()
    expect(done).toMatchObject({ stage: 'verified', counts: probe.counts, verifiedFiles: 2, externalToCheck: 3 })

    const { items } = (await send('/records', 200)).json<{ items: RecordDetail[] }>()
    expect(items).toHaveLength(1)
    const refs = items[0]!.sourceRefs
    expect(refs.map(r => r.version)).toEqual([2, 3])
    for (const ref of refs) {
      expect([managed.sourceId, external.sourceId]).not.toContain(ref.sourceId)
      await send('/sources/' + ref.sourceId, 404, undefined, beta)
    }
    const restored = '/sources/' + refs[0]!.sourceId
    const first = (await send(restored + '?version=1', 200)).json<SourceDetail>()
    const second = (await send(restored + '?version=2', 200)).json<SourceDetail>()
    expect(first.files).toHaveLength(2)
    expect(new Set(first.files.map(slot => slot.fileId)).size).toBe(2)
    expect(second.files).toEqual([...first.files].reverse())
    const manifest = files.map((meta, i) => ({ ...meta, localFileId: first.files[i]!.localFileId }))
    expect(first.source).toEqual({ kind: 'managed', files: manifest })
    expect(second.source).toEqual({ kind: 'managed', files: [...manifest].reverse() })
    for (const [i, slot] of first.files.entries()) {
      expect(slot.state).toBe('verified')
      expect(ids).not.toContain(slot.fileId)
      expect(files.map(f => f.localFileId)).not.toContain(slot.localFileId)
      const content = '/files/' + slot.fileId + '/content'
      await send(content, 404, undefined, beta)
      expect((await send(content, 200)).rawPayload).toEqual(data[i])
    }
    const history = '/sources/' + refs[1]!.sourceId + '?version='
    expect((await send(history + 1, 200)).json().source).toEqual(original)
    expect((await send(history + 2, 200)).json().source).toEqual({
      ...original, details: { ...original.details, missing: true },
    })
    expect((await send(history + 3, 200)).json().source).toEqual({
      kind: 'external', locator, details: { filename: 'fid' },
    })
  } finally {
    try { if (fixture) await clearSynthetic(fixture, keys) } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true }) }
    }
  }
})
