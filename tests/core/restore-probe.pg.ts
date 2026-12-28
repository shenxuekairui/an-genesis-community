import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, realpath, readdir, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Check } from '@sinclair/typebox/value'
import { restoreCompleted, restoreValidated } from '../../contracts/recovery.ts'
import { evaluateRestorePreflight, evaluateRestorePackageMatch } from '../../web/src/views/recovery/recovery-state.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { create as note } from '../../server/src/records/store.ts'
import { commitRestore } from '../../server/src/recovery/restore-commit.ts'
import { create, download, upload } from '../../server/src/sources/service.ts'
import { makePrivateCopy } from '../../server/src/recovery/private-copy.ts'
import { probeRestore } from '../../server/src/recovery/restore-probe.ts'
import { claimValidation } from '../../server/src/recovery/restore-validation.ts'
import { reconcileRestoreEvidence } from '../inspect/restore/index.ts'
import { sourceFixture } from './source-fixture.ts'

test('a measured copy rehearses in a new transaction without access to the old storage', async () => {
  const fixture = await sourceFixture()
  const { alpha, beta, pool } = fixture
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eln-synthetic-rehearsal-')))
  const original = join(root, 'originals')
  const backup = join(root, 'copies')
  const staging = join(root, 'staging')
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const signal = new AbortController().signal
  const token = (who: typeof alpha) => who.cookie.split('=')[1]!
  try {
    for (const folder of [original, backup, staging]) await mkdir(folder)
    const synthetic = new Error('discard synthetic seed')
    let copy: Awaited<ReturnType<typeof makePrivateCopy>> | undefined
    await expect(authorized(pool, token(alpha), 'web', async (db, actor) => {
      await enterBusiness(db)
      const storage = { ...fixture.storage, root: original }
      const data = Buffer.from([9, 0, 5, 251])
      const managed = await create(db, actor, randomUUID(), {
        kind: 'managed', files: [{ localFileId: randomUUID(), name: 'PRIVATE_SCAN', mediaType: 'application/octet-stream',
          bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }],
      }, storage)
      async function* stream() { yield data }
      await upload(db, actor, randomUUID(), managed.sourceId, managed.files[0]!.fileId, stream(), storage)
      const link = await create(db, actor, randomUUID(), { kind: 'external', locator: 'PRIVATE_EXTERNAL' }, storage)
      await note({ db, actor, storage, operation: randomUUID() }, {
        kind: 'note', body: 'PRIVATE_BODY', sourceRefs: [managed, link].map(s => ({ sourceId: s.sourceId, version: 1 })),
      })
      await db.query('SET CONSTRAINTS ALL IMMEDIATE')
      copy = await makePrivateCopy(db, original, backup, limits, signal)
      throw synthetic
    })).rejects.toBe(synthetic)
    // Only the synthetic, newly created directory is removed. The backup
    // is now the sole copy and the very same account has an empty database.
    await rm(original, { recursive: true })
    const pin = copy!
    const rehearse = (who: typeof alpha, receipt = pin) =>
      authorized(pool, token(who), 'web', (db, actor) => probeRestore(db, actor, backup, staging, receipt, limits, signal))
    await expect(rehearse(beta)).rejects.toThrow('INVALID_PRIVATE_COPY')
    await expect(rehearse(alpha, { ...pin, sha256: '0'.repeat(64) })).rejects.toThrow('INVALID_PRIVATE_COPY')
    const { evidence, validation } = await rehearse(alpha)
    expect(Check(restoreValidated, validation)).toBe(true)
    expect(validation.counts).toEqual(evidence.after.counts)
    expect(validation.externalCount).toBe(1)
    expect(validation.warnings).toEqual(['EXTERNAL_FILES_NEED_REVIEW'])
    expect(evaluateRestorePreflight(validation).canRestore).toBe(true)
    expect(evaluateRestorePackageMatch(validation, { name: 'local', size: pin.bytes }).matches).toBe(true)
    expect(evaluateRestorePackageMatch(validation, { name: 'local', size: pin.bytes + 1 }).matches).toBe(false)
    for (const secret of [pin.id, pin.sha256, 'PRIVATE_', 'mapping', 'alias', root]) {
      expect(JSON.stringify(validation)).not.toContain(secret)
    }
    expect(reconcileRestoreEvidence(evidence).ok).toBe(true)
    expect(evidence.after.counts).toMatchObject({ files: 1, external: 1 })
    expect(evidence.after.external[0]!.needsReview).toBe(true)
    expect(JSON.stringify(evidence)).not.toContain('PRIVATE_')
    expect(await readdir(staging)).toEqual([])
    await authorized(pool, token(alpha), 'web', async (db, actor) => {
      await enterBusiness(db)
      for (const table of ['sources', 'files', 'records', 'revisions', 'operations', 'record_sources']) {
        expect((await db.query('SELECT 1 FROM ' + table)).rowCount).toBe(0)
      }
      expect((await db.query('SELECT 1 FROM space_authors')).rowCount).toBe(1)
      expect((await db.query('SELECT validation_id FROM restore_validations')).rows)
        .toEqual([{ validation_id: validation.validationId }])
      expect(await claimValidation(db, actor, { validationId: validation.validationId, confirmEmpty: true })).toEqual(pin)
    })
    const storage = { ...fixture.storage, root: join(root, 'permanent') }
    const journal = join(root, 'journal')
    await mkdir(journal)
    await mkdir(storage.root)
    // A user can change the home page before restoring a fresh space.
    // Keep both the settings and their idempotency key throughout restore.
    const prefKey = randomUUID()
    const edit = () => fixture.app.inject({
      method: 'PATCH', url: '/api/v1/preferences', payload: { baseVersion: 1, home: 'library' },
      headers: { origin: fixture.origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': prefKey },
    })
    const preference = await edit()
    expect(preference.statusCode).toBe(200)
    expect(preference.json()).toMatchObject({ home: 'library', version: 2 })
    const next = await rehearse(alpha)
    const command = { validationId: next.validation.validationId, confirmEmpty: true }
    const key = randomUUID()
    const commit = (who = alpha, target = storage, operation = key, body = command) =>
      authorized(pool, token(who), 'web', (db, actor) => commitRestore(db, actor, operation, body,
        { backup, staging, journal, storage: target }, limits, signal))
    await expect(commit(beta)).rejects.toThrow('RESTORE_VALIDATION_MISSING')
    await expect(commit(alpha, storage, prefKey)).rejects.toThrow('OPERATION_REUSED')
    await expect(commit(alpha, { ...storage, quotaBytes: 3 })).rejects.toThrow('QUOTA_EXCEEDED')
    await expect(commit(alpha, { ...storage, maxFileBytes: 3 })).rejects.toThrow('FILE_TOO_LARGE')
    await expect(commit(alpha, { ...storage, freeReserveBytes: Number.MAX_SAFE_INTEGER })).rejects.toThrow('QUOTA_EXCEEDED')
    expect(await readdir(storage.root)).toEqual([])
    expect(await readdir(staging)).toEqual([])

    // Lose the response after the real COMMIT. Only the operation key
    // survives at the client. Re-open the transaction and read the receipt.
    await expect(commit().then(() => { throw new Error('RESPONSE_LOST') })).rejects.toThrow('RESPONSE_LOST')
    expect(await readdir(join(journal, alpha.spaceId))).toEqual([key])
    const replay = await commit()
    expect(await readdir(join(journal, alpha.spaceId))).toEqual([])
    expect(Check(restoreCompleted, replay)).toBe(true)
    expect(replay).toMatchObject({ counts: validation.counts, verifiedFiles: 1, externalToCheck: 1,
      remapped: next.evidence.mapping.length })
    expect(await commit()).toEqual(replay)
    await expect(commit(alpha, storage, key, { ...command, validationId: randomUUID() })).rejects.toThrow('OPERATION_REUSED')
    await expect(commit(alpha, storage, randomUUID())).rejects.toThrow('RESTORE_VALIDATION_MISSING')
    await expect(commit(beta)).rejects.toThrow('RESTORE_VALIDATION_MISSING')
    expect(await readdir(staging)).toEqual([])
    await authorized(pool, token(alpha), 'web', async (db, actor) => {
      await enterBusiness(db)
      const rows = (await db.query('SELECT id FROM files')).rows
      expect(rows).toHaveLength(1)
      expect(await readdir(join(storage.root, actor.spaceId))).toEqual([rows[0].id])
      expect(await download(db, actor, rows[0].id, false, storage)).toEqual(Buffer.from([9, 0, 5, 251]))
      expect((await db.query('SELECT route FROM operations ORDER BY route')).rows)
        .toEqual([{ route: 'PATCH /preferences' }, { route: 'POST /restores' }])
      expect((await db.query('SELECT home,version FROM preferences')).rows).toEqual([{ home: 'library', version: 2 }])
      for (const table of ['records', 'revisions']) {
        expect((await db.query('SELECT 1 FROM ' + table)).rowCount).toBe(1)
      }
    })
    expect((await edit()).json()).toEqual(preference.json())
  } finally {
    try {
      // Remove only the synthetic fixture we committed. Migration 009 must
      // still reject any downgrade with a real historical author.
      await transaction(fixture.owner, async db => {
        for (const table of ['record_sources', 'revisions', 'records', 'source_files', 'files', 'source_versions', 'sources']) {
          await db.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
        }
        await db.query('DELETE FROM space_authors WHERE space_id=$1 AND account_id IS NULL', [alpha.spaceId])
      })
    } finally {
      await fixture.close()
      await rm(root, { recursive: true, force: true })
    }
  }
})
