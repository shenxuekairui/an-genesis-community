import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldPage } from '../../contracts/field-catalog.ts'
import type { BackupReady, RestoreValidated } from '../../contracts/recovery.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { sourceFixture } from './source-fixture.ts'

const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
const quotaBytes = 4194304
const path = '/field-definitions'
const validate = '/restores/validate'

test('a space containing only field history survives private download, empty-space preflight and retry', async () => {
  const local = cluster('test')
  const root = await realpath(await mkdtemp(join(dirname(local.blobs), 'field-restore-')))
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Awaited<ReturnType<typeof sourceFixture>> | undefined
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const { alpha, beta, app, origin, owner } = fixture
    async function send(url: string, status: number, payload?: object, key = randomUUID(), actor = alpha) {
      const reply = await app.inject({
        method: payload ? 'POST' : 'GET', url: '/api/v1' + url,
        headers: {
          origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }),
          ...(Buffer.isBuffer(payload) && {
            'content-type': 'application/octet-stream', 'content-length': String(payload.length),
            'x-backup-sha256': createHash('sha256').update(payload).digest('hex'),
          }),
        }, ...(payload && { payload }),
      })
      expect(reply.statusCode, url).toBe(status)
      expect(reply.headers['cache-control']).toBe('no-store')
      return reply
    }
    const definition = { label: '温度', meaning: '温度', subject: '合成对象', method: '探头',
      role: 'planned', timepoint: '开始前', input: { kind: 'quantity', unit: '°C' } }
    const keys = [randomUUID(), randomUUID()] as const
    const v1 = (await send(path, 201, { definition }, keys[0])).json<FieldVersion>()
    const v2 = (await send(path, 201, { fieldId: v1.fieldId, baseVersion: 1,
      definition: { ...definition, label: '目标温度', input: { kind: 'quantity', unit: 'K' } } }, keys[1])).json<FieldVersion>()
    const history = async () => (await owner.query(`SELECT field_id,field_version_id,author_id,operation_id,
      committed_at::text AS stamp, account_id IS NULL AS historical FROM field_versions v
      JOIN space_authors a ON (v.space_id,v.author_id)=(a.space_id,a.id) WHERE v.space_id=$1 ORDER BY version`,
    [alpha.spaceId])).rows
    const old = await history()
    expect(old).toHaveLength(2)
    await expect(migrate(local, 13)).rejects.toThrow('Cannot roll back nonempty field definitions')
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const bytes = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(job.sha256)
    await send(validate, 404, bytes, randomUUID(), beta)
    await owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', [alpha.spaceId, keys])
    await send(validate, 409, bytes)
    await owner.query('DELETE FROM field_versions WHERE space_id=$1', [alpha.spaceId])
    const probe = (await send(validate, 201, bytes)).json<RestoreValidated>()
    expect(probe.counts).toEqual({ objects: 2, versions: 3, links: 2, files: 0, external: 0 })
    expect(await history()).toEqual([])
    const command = { validationId: probe.validationId, confirmEmpty: true }
    const key = randomUUID()
    const receipt = (await send('/restores', 201, command, key)).json()
    expect((await send('/restores', 201, command, key)).json()).toEqual(receipt)
    await send(path + '/' + v1.fieldId, 404)
    // Obtain the new key through the same authenticated API a client sees.
    const page = (await send(path, 200)).json<FieldPage>()
    expect(page.next).toBeNull()
    expect(page.items).toHaveLength(1)
    const { fieldId, fieldVersionId } = page.items[0]!
    expect(page.items[0]).toMatchObject({ version: 2, label: '目标温度' })
    expect((await send(path, 200, undefined, randomUUID(), beta)).json()).toEqual({ items: [], next: null })
    const restored = await history()
    expect(restored).toHaveLength(2)
    expect(fieldVersionId).toBe(restored[1].field_version_id)
    expect(fieldId).not.toBe(v1.fieldId)
    expect(restored[0].author_id).toBe(restored[1].author_id)
    await send(path + '/' + fieldId, 404, undefined, randomUUID(), beta)
    for (const [i, version] of [v1, v2].entries()) {
      const row = restored[i]
      expect(row).toMatchObject({ field_id: fieldId, stamp: old[i].stamp, historical: true })
      expect(row.author_id).not.toBe(old[i].author_id)
      expect(keys).not.toContain(row.operation_id)
      expect([v1.fieldVersionId, v2.fieldVersionId]).not.toContain(row.field_version_id)
      const actual = await send(path + '/' + fieldId + '?version=' + version.version, 200)
      expect(actual.json()).toEqual({ ...version, fieldId, fieldVersionId: row.field_version_id })
    }
    const updated = (await send(path, 201, { fieldId, baseVersion: 2,
      definition: { ...v2.definition, label: '恢复后修订' } })).json<FieldVersion>()
    expect(updated).toMatchObject({ fieldId, version: 3, definition: { label: '恢复后修订' } })
    expect((await send(path, 200)).json()).toEqual({ items: [
      expect.objectContaining({ fieldId, fieldVersionId: updated.fieldVersionId, version: 3, label: '恢复后修订' }),
    ], next: null })
    expect((await send(path + '/' + fieldId + '?version=1', 200)).json().definition).toEqual(v1.definition)
    const extended = await history()
    expect(extended.slice(0, 2)).toEqual(restored)
    expect(extended[2].historical).toBe(false)
    expect(extended[2].author_id).not.toBe(restored[1].author_id)
  } finally {
    if (fixture) {
      const { alpha, owner } = fixture
      try {
        await owner.query('DELETE FROM field_versions WHERE space_id=$1', [alpha.spaceId])
        await owner.query('DELETE FROM space_authors WHERE space_id=$1 AND account_id IS NULL', [alpha.spaceId])
      } finally { await fixture.close() }
    }
    await rm(root, { recursive: true })
  }
})
