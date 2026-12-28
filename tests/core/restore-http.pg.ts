import { spawnSync } from 'node:child_process'
import * as probe from '../../server/src/recovery/restore-probe.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Check } from '@sinclair/typebox/value'
import { expect, test, vi } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import {
  backupReady, restoreCompleted, restoreValidated, type BackupReady, type RestoreCompleted, type RestoreValidated,
} from '../../contracts/recovery.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { authorized } from '../../server/src/identity/service.ts'
import { commitRestore } from '../../server/src/recovery/restore-commit.ts'
import { publishFiles } from '../../server/src/recovery/restore-journal.ts'
import { privateFiles } from '../../server/src/platform/private-files.ts'
import { hashPassword } from '../../server/src/identity/secrets.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Options = { actor?: Fixture['alpha'], key?: string, payload?: object, digest?: string, omitCsrf?: boolean }
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
const quotaBytes = 4_194_304
const note = '仅上传包中保留的合成记录 🧪'
const validate = '/restores/validate'

function transport({ app, origin, alpha }: Fixture) {
  return async (path: string, status: number, options: Options = {}) => {
    const { actor = alpha, key = randomUUID(), payload, digest, omitCsrf } = options
    const method = !payload ? 'GET' : path.startsWith('/sources/') ? 'PUT' : path.startsWith('/records/') ? 'PATCH' : 'POST'
    const reply = await app.inject({
      method, url: '/api/v1' + path,
      headers: {
        origin, cookie: actor.cookie, ...(!omitCsrf ? { 'x-csrf-token': actor.csrf } : {}),
        ...(payload ? { 'idempotency-key': key } : {}),
        ...(Buffer.isBuffer(payload) ? {
          'content-type': 'application/octet-stream', 'content-length': String(payload.length),
        } : {}),
        ...(digest ? { 'x-backup-sha256': digest } : {}),
      },
      ...(payload ? { payload } : {}),
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    if (status >= 400) {
      expect(reply.json()).toMatchObject({ error: { requestId: expect.any(String), code: expect.any(String) } })
      expect(reply.body).not.toContain(note)
    }
    return reply
  }
}

async function clearWithTrash(fixture: Fixture, keys: string[]) {
  await fixture.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [fixture.alpha.spaceId])
  await clearSynthetic(fixture, keys)
}

test('logout between restore commit and settlement preserves the original until a fresh owner preflight', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'restore-session-')))
  const backupRoot = join(root, 'backup')
  const uploadRoot = join(root, 'upload')
  const stagingRoot = join(root, 'staging')
  const journalRoot = join(root, 'journal')
  let fixture: Fixture | undefined
  try {
    for (const dir of [backupRoot, uploadRoot, stagingRoot, journalRoot]) await mkdir(dir)
    fixture = await sourceFixture({ backupRoot, limits, quotaBytes,
      restore: { uploadRoot, stagingRoot, journalRoot, quotaBytes } })
    const { alpha, beta, app, admin, pool, owner, storage, origin } = fixture
    const send = transport(fixture)
    const bytes = Buffer.from([0, 255, 1, 8, 42, 128, 0])
    const file = { localFileId: randomUUID(), bytes: bytes.length, sha256: sha(bytes),
      name: 'session.bin', mediaType: 'application/octet-stream' }
    const create = randomUUID(), put = randomUUID()
    const source = (await send('/sources', 201, {
      key: create, payload: { kind: 'managed', files: [file] },
    })).json<SourceReceipt>()
    await send('/sources/' + source.sourceId + '/files/' + source.files[0]!.fileId, 200, { key: put, payload: bytes })
    const job = (await send('/backups', 201, { payload: {} })).json<BackupReady>()
    const payload = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    await clearSynthetic(fixture, [create, put])
    const upload = { payload, digest: job.sha256 }
    const ticket = (await send(validate, 201, upload)).json<RestoreValidated>()
    const key = randomUUID()
    const command = { validationId: ticket.validationId, confirmEmpty: true }
    // Stop exactly between the two authorized transactions in POST /restores.
    const done = await authorized(pool, alpha.cookie.split('=')[1]!, 'web', (db, actor) =>
      commitRestore(db, actor, key, command, { backup: uploadRoot, staging: stagingRoot,
        journal: journalRoot, storage }, limits, new AbortController().signal))
    expect(done.verifiedFiles).toBe(1)
    const journal = join(journalRoot, alpha.spaceId)
    expect(await readdir(journal)).toEqual([key])
    const logout = await app.inject({ method: 'POST', url: '/api/v1/sessions/logout',
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf } })
    expect(logout.statusCode).toBe(204)
    await send('/restores', 401, { key, payload: command })
    await send(validate, 404, { ...upload, actor: beta })
    const login = await app.inject({ method: 'POST', url: '/api/v1/sessions', headers: { origin }, payload: admin })
    expect(login.statusCode).toBe(200)
    const cookie = login.cookies[0]!
    const actor = { ...alpha, cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']) }
    expect((await send('/restores', 409, { actor, key, payload: command })).json().error.code).toBe('OPERATION_REUSED')
    expect(await readdir(journal)).toEqual([key])
    expect((await send(validate, 409, { ...upload, actor })).json().error.code).toBe('TARGET_NOT_EMPTY')
    expect(await readdir(journal)).toEqual([])
    const files = await owner.query('SELECT id FROM files WHERE space_id=$1', [alpha.spaceId])
    expect(files.rowCount).toBe(1)
    const path = '/files/' + files.rows[0].id + '/content'
    expect((await send(path, 200, { actor })).rawPayload).toEqual(bytes)
    await send(path, 404, { actor: beta })
  } finally {
    try { if (fixture) await clearSynthetic(fixture, []) } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true, force: true }) }
    }
  }
})

test('a downloaded private backup restores once through HTTP with a remapped trash entry and no original bytes', async () => {
  // Publication uses a hard link. Keep all four disposable roots on the test volume.
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'restore-http-')))
  const backupRoot = join(root, 'backup')
  const uploadRoot = join(root, 'upload')
  const stagingRoot = join(root, 'staging')
  const journalRoot = join(root, 'journal')
  const keys = [randomUUID(), randomUUID(), randomUUID()]
  let fixture: Fixture | undefined
  try {
    for (const dir of [backupRoot, uploadRoot, stagingRoot, journalRoot]) await mkdir(dir)
    const restore = { uploadRoot, stagingRoot, journalRoot, quotaBytes }
    fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const { alpha, beta } = fixture
    const send = transport(fixture)
    const bytes = Buffer.from([0, 255, 1, 8, 42, 128, 0])
    const file = { localFileId: randomUUID(), bytes: bytes.length, sha256: sha(bytes),
      name: 'PRIVATE_SYNTHETIC_SCAN.bin', mediaType: 'application/octet-stream' }
    const source = (await send('/sources', 201, {
      key: keys[0]!, payload: { kind: 'managed', files: [file] },
    })).json<SourceReceipt>()
    const oldFile = source.files[0]!.fileId
    await send('/sources/' + source.sourceId + '/files/' + oldFile, 200, { key: keys[1]!, payload: bytes })
    const old = (await send('/records', 201, {
      key: keys[2]!, payload: { kind: 'note', body: note, sourceRefs: [{ sourceId: source.sourceId, version: 1 }] },
    })).json<RecordReceipt>()
    // Seed a real membership with known sub-millisecond precision. Its handle
    // belongs to this instance only, even when the same account recovers.
    const oldTrash = randomUUID()
    const deletedAt = '2026-12-24T18:47:14.123456Z'
    await fixture.owner.query(`INSERT INTO trash_entries(space_id,trash_id,kind,object_id,version,deleted_at)
      VALUES($1,$2,'record',$3,$4,$5)`, [alpha.spaceId, oldTrash, old.recordId, old.version, deletedAt])
    const job = (await send('/backups', 201, { payload: {} })).json<BackupReady>()
    expect(Check(backupReady, job)).toBe(true)
    const payload = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(payload.includes(oldTrash)).toBe(false)
    expect(payload.includes(deletedAt)).toBe(true)
    expect(payload.length).toBe(job.bytes)
    expect(sha(payload)).toBe(job.sha256)
    const upload = { payload, digest: job.sha256 }
    await send(validate, 400, { payload: { sha256: job.sha256 } })
    await send(validate, 400, { payload })
    await send(validate, 400, { ...upload, digest: 'invalid' })
    await send(validate, 403, { ...upload, omitCsrf: true })
    await send(validate, 409, upload)
    await send(validate, 404, { ...upload, actor: beta })
    expect((await send('/files/' + oldFile + '/content', 200)).rawPayload).toEqual(bytes)

    // A second package can leave the host. Its ownership record alone
    // does not consume any space in the restore upload directory.
    const extra = (await send('/backups', 201, { payload: {} })).json<BackupReady>()
    const space = join(backupRoot, alpha.spaceId)
    const lookup = await fixture.owner.query('SELECT package_id FROM private_backups WHERE space_id=$1 AND job_id=$2',
      [alpha.spaceId, extra.jobId])
    const offsite = join(space, lookup.rows[0].package_id)
    expect(await realpath(offsite)).toBe(offsite)
    expect(sha(await readFile(offsite))).toBe(extra.sha256)
    await unlink(offsite)
    restore.quotaBytes = job.bytes
    await clearWithTrash(fixture, keys)
    const copies = await readdir(space)
    expect(copies).toHaveLength(1)
    const copy = join(space, copies[0]!)
    expect(await realpath(copy)).toBe(copy)
    expect(await readFile(copy)).toEqual(payload)
    await unlink(copy)
    expect(await readdir(space)).toEqual([])
    expect(await readdir(join(fixture.root, alpha.spaceId))).toEqual([])
    expect((await send('/records', 200)).json()).toMatchObject({ items: [] })
    expect(await readdir(uploadRoot)).toEqual([])
    // A previous browser may never return to replay its operation key.
    // Do not act on this abandoned publication for an unknown package.
    const orphan = { fileId: randomUUID(), bytes: bytes.length, sha256: sha(bytes) }
    const staged = join(root, 'abandoned')
    await mkdir(staged)
    async function* stream() { yield bytes }
    await privateFiles(staged).put(alpha.spaceId, orphan.fileId, stream(), orphan)
    const operation = randomUUID()
    await publishFiles({ spaceId: alpha.spaceId, operation, storage: fixture.root, journal: journalRoot, staged },
      [orphan], new AbortController().signal)
    await send(validate, 404, { ...upload, digest: '0'.repeat(64) })
    expect(await readdir(join(journalRoot, alpha.spaceId))).toEqual([operation])
    expect(await readFile(join(fixture.root, alpha.spaceId, orphan.fileId))).toEqual(bytes)
    const key = randomUUID()
    const cache = join(uploadRoot, alpha.spaceId)
    await mkdir(cache)
    const unrelated = join(uploadRoot, beta.spaceId)
    await mkdir(unrelated)
    const foreign = join(unrelated, randomUUID())
    const otherBytes = Buffer.alloc(job.bytes, 123)
    await writeFile(foreign, otherBytes, { flag: 'wx' })
    const unknown = join(cache, 'unrecognized.tmp')
    await writeFile(unknown, Buffer.alloc(0), { flag: 'wx' })
    await send(validate, 507, { ...upload, key })
    expect(await readdir(cache)).toEqual(['unrecognized.tmp'])
    await unlink(unknown)
    const residue = join(cache, randomUUID() + '.part')
    await writeFile(residue, Buffer.of(1), { flag: 'wx' })
    await send(validate, 507, { ...upload, key })
    expect(await readdir(cache)).toHaveLength(1)
    expect(await readFile(residue)).toEqual(Buffer.of(1))
    await unlink(residue)
    const ticket = (await send(validate, 201, { ...upload, key })).json<RestoreValidated>()
    expect(await readFile(foreign)).toEqual(otherBytes)
    expect(await readdir(join(journalRoot, alpha.spaceId))).toEqual([])
    expect(await readdir(join(fixture.root, alpha.spaceId))).toEqual([])
    expect(Check(restoreValidated, ticket)).toBe(true)
    expect((await send('/trash', 200)).json()).toMatchObject({ items: [] })
    expect(ticket.packageBytes).toBe(payload.length)
    expect(ticket.counts).toEqual({ objects: 4, versions: 4, files: 1, links: 5, external: 0 })
    expect((await send(validate, 201, { ...upload, key })).json()).toEqual(ticket)
    const damaged = Buffer.from(payload)
    const offset = damaged.length - 32 - bytes.length
    expect(damaged.subarray(offset, -32)).toEqual(bytes)
    damaged[offset] = 1
    await send(validate, 409, { ...upload, payload: damaged, key: randomUUID() })
    expect((await send('/records', 200)).json()).toMatchObject({ items: [] })
    expect(await readdir(stagingRoot)).toEqual([])

    await send(validate, 409, { ...upload, payload: damaged, key })
    const command = { validationId: ticket.validationId, confirmEmpty: true }
    await send('/restores', 400, { payload: { validationId: ticket.validationId } })
    await send('/restores', 400, { payload: { ...command, path: '../synthetic' } })
    await send('/restores', 403, { payload: command, omitCsrf: true })
    await send('/restores', 404, { payload: command, actor: beta })
    const confirm = { key: randomUUID(), payload: command }
    // Observe the real host-only readback during the commit, after preflight.
    // Keep the public response unchanged. Only the evidence pair goes to A13.
    const observed = vi.spyOn(probe, 'publishAndReadBack')
    let result: RestoreCompleted
    try {
      result = (await send('/restores', 201, confirm)).json<RestoreCompleted>()
      expect(observed.mock.results.length).toBe(1)
      const evidence = await observed.mock.results[0]!.value
      const report = spawnSync(process.execPath, ['tests/inspect/restore/cli.ts', '--json', '--stdin'], {
        input: JSON.stringify(evidence), encoding: 'utf8', windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot }, timeout: 3000,
      })
      expect(report.status).toBe(0)
      expect(JSON.parse(report.stdout)).toMatchObject({
        status: 'reconciled', ok: true, exitCode: 0, discrepancies: [],
        summary: { beforeCounts: ticket.counts, afterCounts: result.counts,
          mappedRefs: result.remapped, discrepancyCount: 0 },
      })
    } finally { observed.mockRestore() }
    expect(Check(restoreCompleted, result)).toBe(true)
    expect(result).toMatchObject({ counts: ticket.counts, verifiedFiles: 1, remapped: 5, externalToCheck: 0 })
    expect((await send('/restores', 201, confirm)).json()).toEqual(result)
    expect(await readdir(stagingRoot)).toEqual([])
    const receipt = JSON.stringify([ticket, result])
    for (const secret of [old.recordId, oldTrash, oldFile, source.sourceId, file.name, job.sha256, note, 'restore-http-']) {
      expect(receipt.includes(secret)).toBe(false)
    }

    const { rows: bin } = await fixture.owner.query<{ handle: string, id: string, version: number, time: string }>(
      `SELECT trash_id AS handle, object_id AS id, version,
        to_char(deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS time
        FROM trash_entries WHERE space_id=$1 AND kind='record'`, [alpha.spaceId])
    expect(bin).toHaveLength(1)
    const entry = bin[0]!
    expect(entry).toMatchObject({ version: old.version, time: deletedAt })
    expect(entry.id).not.toBe(old.recordId)
    expect(entry.handle).not.toBe(oldTrash)
    expect((await send('/trash', 200, { actor: beta })).json()).toMatchObject({ items: [] })
    await send('/trash/' + oldTrash + '/restore', 404, { payload: { confirm: true } })
    const restoreKey = randomUUID()
    keys.push(restoreKey)
    await send('/trash/' + entry.handle + '/restore', 200, { key: restoreKey, payload: { confirm: true } })
    expect((await send('/trash', 200)).json()).toMatchObject({ items: [] })
    const { items } = (await send('/records', 200)).json<{ items: RecordDetail[] }>()
    expect(items).toHaveLength(1)
    const restored = items[0]!
    expect(restored).toMatchObject({ version: 1, kind: 'note', body: note })
    expect(restored.recordId).toBe(entry.id)
    expect(restored.recordId).not.toBe(old.recordId)
    expect(restored.revisionId).not.toBe(old.revisionId)
    expect(restored.sourceRefs).toHaveLength(1)
    const ref = restored.sourceRefs[0]!
    expect(ref.version).toBe(1)
    expect(ref.sourceId).not.toBe(source.sourceId)
    const detail = (await send('/sources/' + ref.sourceId, 200)).json<SourceDetail>()
    const slot = detail.files[0]!
    expect(slot.fileId).not.toBe(oldFile)
    expect(slot.localFileId).not.toBe(file.localFileId)
    expect(detail).toMatchObject({
      source: { kind: 'managed', files: [{ ...file, localFileId: slot.localFileId }] },
      files: [{ state: 'verified' }],
    })
    const content = '/files/' + slot.fileId + '/content'
    expect((await send(content, 200)).rawPayload).toEqual(bytes)
    await send('/records/' + old.recordId, 404)
    await send('/files/' + oldFile + '/content', 404)
    for (const path of ['/records/' + restored.recordId, '/sources/' + ref.sourceId, content]) {
      await send(path, 404, { actor: beta })
    }
  } finally {
    try {
      if (fixture) await clearWithTrash(fixture, keys)
    } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true, force: true }) }
    }
  }
})

// A host recovery drill, never an application route. The trusted authority
// snapshot is kept separately from the untrusted user download. Rebuild the
// schema via sourceFixture() and rotate the test password. No session, hash,
// invitation, credential, or business row is copied to the fresh instance.
test('a fresh schema needs separate host authorization and restores both revisions and ordered originals', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'restore-rebuild-')))
  const operator = join(root, 'operator')
  const independent = join(root, 'download')
  const issuer = join(root, 'issuer')
  const backupRoot = join(root, 'target')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'staging'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Fixture | undefined
  let recovered: Fixture['alpha'] | undefined
  try {
    for (const dir of [operator, independent, issuer, backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) {
      await mkdir(dir)
    }
    fixture = await sourceFixture({ backupRoot: issuer, limits, quotaBytes })
    const original = fixture.alpha
    const send = transport(fixture)
    const data = [Buffer.from([0, 1, 128, 13, 0]), Buffer.from([0, 1, 129, 13, 0])]
    const files = data.map(b => ({ localFileId: randomUUID(), bytes: b.length, sha256: sha(b),
      name: '同名原件.bin', mediaType: 'application/octet-stream' }))
    const source = (await send('/sources', 201, { payload: { kind: 'managed', files } })).json<SourceReceipt>()
    for (const [i, slot] of source.files.entries()) {
      await send('/sources/' + source.sourceId + '/files/' + slot.fileId, 200, { payload: data[i]! })
    }
    const old = (await send('/records', 201, { payload: { kind: 'note', body: note,
      sourceRefs: [{ sourceId: source.sourceId, version: 1 }] } })).json<RecordReceipt>()
    const second = '第二版 · 合成更正 🧪'
    await send('/records/' + old.recordId, 200, { payload: { baseVersion: 1, changes: { body: second }, reason: '合成校对' } })
    const job = (await send('/backups', 201, { payload: {} })).json<BackupReady>()
    const download = join(independent, 'sample.elnbackup')
    const authority = join(operator, 'issuer.json')
    await writeFile(download, (await send('/backups/' + job.jobId + '/download', 200)).rawPayload, { flag: 'wx' })
    // Preserve the exact original timestamps (including microseconds) and
    // single host grant, never accept authority fields from the downloaded file.
    const { rows } = await fixture.owner.query<{ copy: string }>(`SELECT json_build_object(
        'grant',row_to_json(b),'operation',row_to_json(o))::text AS copy
      FROM private_backups b JOIN operations o USING(space_id,operation_id)
      WHERE b.space_id=$1 AND b.job_id=$2 AND o.route='POST /backups'`, [original.spaceId, job.jobId])
    expect(rows).toHaveLength(1)
    await writeFile(authority, rows[0]!.copy, { flag: 'wx' })
    const oldRoot = join(fixture.root, original.spaceId)
    expect(await readdir(oldRoot)).toHaveLength(2)
    await fixture.close()
    fixture = undefined
    const issued = join(issuer, original.spaceId)
    const copies = await readdir(issued)
    expect(copies).toHaveLength(1)
    const path = join(issued, copies[0]!)
    expect(await realpath(path)).toBe(path)
    expect(sha(await readFile(path))).toBe(job.sha256)
    await unlink(path)

    fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    await expect(readdir(oldRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(issued)).toEqual([])
    const fresh = transport(fixture)
    await fresh('/records', 401, { actor: original })
    expect(fixture.alpha.spaceId).not.toBe(original.spaceId)
    const payload = await readFile(download)
    const upload = { payload, digest: sha(payload) }
    await fresh(validate, 404, upload)
    const snapshot = await readFile(authority, 'utf8')
    for (const marker of [note, second, original.cookie.split('=')[1]!, original.csrf, 'password_hash']) {
      expect(snapshot.includes(marker)).toBe(false)
    }
    const login = { login: 'cold-' + randomUUID(), password: randomUUID() }
    const hash = await hashPassword(login.password)
    // Only the test operator rebuilds the original identity. No previous
    // password or browser session is restored, even for the same space.
    await transaction(fixture.owner, async db => {
      const result = await db.query(`INSERT INTO spaces(space_id) SELECT space_id
        FROM json_populate_record(NULL::private_backups, $1::json->'grant') WHERE space_id=$2`,
      [snapshot, original.spaceId])
      expect(result.rowCount).toBe(1)
      await db.query('INSERT INTO preferences(space_id) VALUES($1)', [original.spaceId])
      await db.query(`INSERT INTO users(id,space_id,login,password_hash)
        SELECT actor_id,space_id,$2,$3 FROM json_populate_record(NULL::private_backups, $1::json->'grant')`,
      [snapshot, login.login, hash])
    })
    const account = await fixture.app.inject({ method: 'POST', url: '/api/v1/sessions',
      headers: { origin: fixture.origin }, payload: login })
    expect(account.statusCode).toBe(200)
    const session = account.cookies[0]!
    recovered = { cookie: session.name + '=' + session.value, csrf: String(account.headers['x-csrf-token']),
      spaceId: original.spaceId }
    await fresh(validate, 404, { ...upload, actor: recovered })
    await transaction(fixture.owner, async db => {
      for (const [table, key] of [['operations', 'operation'], ['private_backups', 'grant']] as const) {
        const result = await db.query(`INSERT INTO ${table} SELECT * FROM json_populate_record(NULL::${table}, $1::json->$2::text)
          WHERE space_id=$3`, [snapshot, key, original.spaceId])
        expect(result.rowCount).toBe(1)
      }
    })
    await fresh(validate, 404, upload)
    await fresh(validate, 401, { ...upload, actor: original })
    const use = transport({ ...fixture, alpha: recovered })
    const ticket = (await use(validate, 201, upload)).json<RestoreValidated>()
    const result = (await use('/restores', 201, { payload: {
      validationId: ticket.validationId, confirmEmpty: true,
    } })).json<RestoreCompleted>()
    expect(result.verifiedFiles).toBe(2)
    expect(result.counts).toEqual(ticket.counts)
    const { items } = (await use('/records', 200)).json<{ items: RecordDetail[] }>()
    expect(items).toHaveLength(1)
    const restored = items[0]!
    expect(restored.recordId).not.toBe(old.recordId)
    expect(restored.body).toBe(second)
    const history = (await use('/records/' + restored.recordId + '/revisions', 200)).json<{
      items: { version: number, snapshot: RecordDetail }[],
    }>().items
    expect(history.map(r => [r.version, r.snapshot.body, r.snapshot.sourceRefs])).toEqual([
      [1, note, restored.sourceRefs], [2, second, restored.sourceRefs],
    ])
    const detail = (await use('/sources/' + restored.sourceRefs[0]!.sourceId, 200)).json<SourceDetail>()
    expect(detail.files).toHaveLength(2)
    for (const [i, slot] of detail.files.entries()) {
      const url = '/files/' + slot.fileId + '/content'
      await fresh(url, 404)
      expect((await use(url, 200)).rawPayload).toEqual(data[i])
    }
  } finally {
    try {
      if (fixture && recovered) await clearSynthetic({ ...fixture, alpha: recovered }, [])
    } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true, force: true }) }
    }
  }
})
