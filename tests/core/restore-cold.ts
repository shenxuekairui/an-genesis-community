// node tests/core/restore-cold.ts. Synthetic only. Run serially with other PG tests.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import pg from 'pg'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { BackupReady, RestoreValidated, RestoreCompleted } from '../../contracts/recovery.ts'
import { cluster, withRecoveryCluster } from '../../infra/local/cluster.ts'
import { createPrivateDirectory } from '../../infra/local/private-directory.ts'
import { bootstrap, identityPool, migrate } from '../../infra/local/database.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { initialize } from '../../server/src/identity/admin.ts'
import { resetTest } from '../../infra/local/reset.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { hashPassword } from '../../server/src/identity/secrets.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { readPendingExternal } from '../../server/src/recovery/restore-evidence.ts'
import { sourceFixture } from './source-fixture.ts'

type Database = ReturnType<typeof cluster>
type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Pick<Fixture['alpha'], 'cookie' | 'csrf'>
const origin = 'https://localhost:8443'
const quotaBytes = 4194304
const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const bytes = [Buffer.from([0, 12, 255, 45, 0]), Buffer.from([0, 12, 254, 45, 0])]
const first = '独立副本 · 第一版'
const second = '独立副本 · 复测更正 🧪'
const locator = 'synthetic/待核验.csv'
const validate = '/restores/validate'

function transport(app: Fixture['app'], user: Browser) {
  return async (path: string, status: number, payload?: object, key = randomUUID()) => {
    const binary = Buffer.isBuffer(payload)
    const method = !payload ? 'GET' : path.startsWith('/sources/') ? 'PUT' : path.startsWith('/records/') ? 'PATCH' : 'POST'
    const result = await app.inject({
      method, url: '/api/v1' + path,
      headers: {
        origin, cookie: user.cookie, 'x-csrf-token': user.csrf,
        ...(payload ? { 'idempotency-key': key } : {}),
        ...(binary ? { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) } : {}),
        ...(binary && path === validate ? { 'x-backup-sha256': sha(payload) } : {}),
      },
      ...(payload ? { payload } : {}),
    })
    assert.equal(result.statusCode, status, method + ' ' + path.split('/')[1] + ' expected ' + status + ', got ' + result.statusCode)
    assert.equal(result.headers['cache-control'], 'no-store')
    return result
  }
}

async function issue(source: Database, download: string, authority: string) {
  if (!source.control('start')) throw new Error('Test cluster already in use')
  try {
    await bootstrap(source)
    const issuer = join(dirname(source.blobs), 'cold-issuer-' + randomUUID())
    await mkdir(issuer)
    try {
      const f = await sourceFixture({ backupRoot: issuer, limits, quotaBytes })
      try {
        const send = transport(f.app, f.alpha)
        const files = bytes.map(data => ({ localFileId: randomUUID(), name: '同名合成原件.bin',
          sha256: sha(data), bytes: data.length, mediaType: 'application/octet-stream' }))
        const managed = (await send('/sources', 201, { kind: 'managed', files })).json<SourceReceipt>()
        for (const [i, file] of managed.files.entries()) {
          await send('/sources/' + managed.sourceId + '/files/' + file.fileId, 200, bytes[i]!)
        }
        const external = (await send('/sources', 201, { kind: 'external', locator })).json<SourceReceipt>()
        const sourceRefs = [managed, external].map(({ sourceId, version }) => ({ sourceId, version }))
        const note = (await send('/records', 201, { kind: 'note', body: first, sourceRefs })).json<RecordReceipt>()
        await send('/records/' + note.recordId, 200, { baseVersion: 1, changes: { body: second }, reason: '校对' })
        const job = (await send('/backups', 201, {})).json<BackupReady>()
        const body = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
        assert.equal(sha(body), job.sha256)
        await writeFile(download, body, { flag: 'wx' })
        // Only the test operator can take this snapshot. Never use the file
        // supplied by the client as an authorization or identity source.
        const { rows } = await f.owner.query<{ snapshot: string }>(`SELECT json_build_object(
            'grant',row_to_json(b),'operation',row_to_json(o))::text AS snapshot
          FROM private_backups b JOIN operations o USING(space_id,operation_id)
          WHERE b.space_id=$1 AND b.job_id=$2 AND o.route='POST /backups'`, [f.alpha.spaceId, job.jobId])
        assert.equal(rows.length, 1)
        const snapshot = rows[0]!.snapshot
        for (const value of [first, second, locator, f.alpha.cookie.split('=')[1]!, f.alpha.csrf, 'password_hash']) {
          assert(!snapshot.includes(value))
        }
        await writeFile(authority, snapshot, { flag: 'wx' })
        return { expired: f.alpha, previous: note.recordId, hash: job.sha256, oldFiles: managed.files.map(x => x.fileId) }
      } finally { await f.close() }
    } finally {
      assert.equal(await realpath(issuer), issuer)
      await rm(issuer, { recursive: true })
      await resetTest()
    }
  } finally { source.control('stop') }
}

async function login(app: Fixture['app'], payload: object): Promise<Browser> {
  const response = await app.inject({ method: 'POST', url: '/api/v1/sessions', headers: { origin }, payload })
  assert.equal(response.statusCode, 200)
  const cookie = response.cookies[0]!
  return { cookie: cookie.name + '=' + cookie.value, csrf: String(response.headers['x-csrf-token']) }
}

async function service(target: Database, run: (app: Fixture['app'], pool: pg.Pool) => Promise<void>,
  expectedLoss?: 'active' | 'idle') {
  const losses: string[] = []
  const pool = identityPool(target, phase => losses.push(phase))
  const app = createServer()
  try {
    const root = dirname(target.blobs)
    await app.register(identityRoutes, {
      prefix: '/api/v1', origin, pool,
      limits: { promptBytes: 25 * 1048576, maxFileBytes: 100 * 1048576, inviteDays: 7 },
      storage: { root: target.blobs, quotaBytes, freeReserveBytes: 0, maxFileBytes: 8192 },
      backup: { backupRoot: join(root, 'backup'), limits, quotaBytes,
        restore: { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
          journalRoot: join(root, 'journal'), quotaBytes } },
    })
    await app.ready()
    await run(app, pool)
    assert.deepEqual(losses, expectedLoss ? [expectedLoss] : [])
  } finally {
    try { await app.close() } finally { await pool.end() }
  }
}

// Block the last INSERT, after the physical files were promoted but before
// the restore can commit. Only the new disposable target can be interrupted.
async function interruptRestore(target: Database, submit: () => Promise<unknown>, space: string, operation: string) {
  const blocker = new pg.Client(target.owner)
  let interrupting = false
  blocker.on('error', error => { if (!interrupting) throw error })
  await blocker.connect()
  try {
    await blocker.query('BEGIN')
    await blocker.query('LOCK TABLE operations IN SHARE MODE')
    const response = submit().then(() => ({ ok: true }), error => ({ ok: false, error }))
    const deadline = Date.now() + 10000
    for (;;) {
      const waiting = await blocker.query(`SELECT FROM pg_locks WHERE relation='operations'::regclass
        AND mode='RowExclusiveLock' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)
      if (waiting.rowCount) break
      assert(Date.now() < deadline, 'Restore never reached its receipt write')
      await delay(25)
    }
    const slots = await readdir(join(target.blobs, space))
    assert.equal(slots.length, 2)
    assert.deepEqual(await readdir(join(dirname(target.blobs), 'journal', space)), [operation])
    assert.equal((await blocker.query('SELECT FROM records')).rowCount, 0)
    interrupting = true
    assert(target.control('interrupt'))
    const result = await response
    if ('error' in result) throw result.error
    return slots
  } finally { await blocker.end() }
}

// The original instance is stopped for the whole recovery. Old identity
// values are test oracles only. Authorize from the separate operator copy.
async function recover(target: Database, download: string, authority: string, old: Awaited<ReturnType<typeof issue>>) {
  await bootstrap(target)
  await migrate(target)
  for (const name of ['backup', 'upload', 'stage', 'journal']) await mkdir(join(dirname(target.blobs), name))
  const owner = new pg.Pool(target.owner)
  const other = { login: 'synthetic-other', password: randomUUID() }
  const recovered = { login: 'synthetic-rebuilt', password: randomUUID() }
  const payload = await readFile(download)
  assert.equal(sha(payload), old.hash)
  const operation = randomUUID()
  let submitting: Browser | undefined
  let validationId = ''
  let expected: RestoreValidated | undefined
  let receipt: RestoreCompleted | undefined
  try {
    await initialize(owner, other.login, other.password)
    await service(target, async app => {
      await transport(app, old.expired)('/records', 401)
      const foreign = transport(app, await login(app, other))
      await foreign(validate, 404, payload)
      const snapshot = await readFile(authority, 'utf8')
      const hash = await hashPassword(recovered.password)
      await transaction(owner, async db => {
        await db.query(`INSERT INTO spaces(space_id) SELECT space_id
          FROM json_populate_record(NULL::private_backups, $1::json->'grant')`, [snapshot])
        await db.query(`INSERT INTO preferences(space_id) SELECT space_id
          FROM json_populate_record(NULL::private_backups, $1::json->'grant')`, [snapshot])
        await db.query(`INSERT INTO users(id,space_id,login,password_hash)
          SELECT actor_id,space_id,$2,$3 FROM json_populate_record(NULL::private_backups, $1::json->'grant')`,
        [snapshot, recovered.login, hash])
      })
      submitting = await login(app, recovered)
      const send = transport(app, submitting)
      await send(validate, 404, payload)
      await transaction(owner, async db => {
        await db.query("INSERT INTO operations SELECT * FROM json_populate_record(NULL::operations,$1::json->'operation')", [snapshot])
        await db.query("INSERT INTO private_backups SELECT * FROM json_populate_record(NULL::private_backups,$1::json->'grant')", [snapshot])
      })
      await foreign(validate, 404, payload)
      await transport(app, old.expired)('/records', 401)
      const ticket = (await send(validate, 201, payload)).json<RestoreValidated>()
      assert.equal(ticket.externalCount, 1)
      validationId = ticket.validationId
      expected = ticket
    })
  } finally { await owner.end() }
  const command = { validationId, confirmEmpty: true }
  const directory = join(target.blobs, old.expired.spaceId)
  const journals = join(dirname(target.blobs), 'journal', old.expired.spaceId)
  let abandoned: string[] = []
  await service(target, async app => {
    assert(submitting)
    const send = transport(app, submitting)
    abandoned = await interruptRestore(target, () => send('/restores', 503, command, operation), old.expired.spaceId, operation)
  }, 'active')
  assert(target.control('start'))
  await service(target, async (app, pool) => {
    assert(submitting && expected)
    const send = transport(app, submitting)
    assert.deepEqual((await send('/records', 200)).json().items, [])
    assert.deepEqual(await readdir(journals), [operation])
    assert.deepEqual((await readdir(directory)).sort(), abandoned.sort())
    for (const file of abandoned) await send('/files/' + file + '/content', 404)
    receipt = (await send('/restores', 201, command, operation)).json<RestoreCompleted>()
    assert.equal(receipt.verifiedFiles, 2)
    assert.equal(receipt.externalToCheck, 1)
    assert.deepEqual(receipt.counts, expected.counts)
    const slots = await readdir(directory)
    assert.equal(slots.length, 2)
    assert(!slots.some(id => abandoned.includes(id)))
    assert.deepEqual(await readdir(journals), [])
    console.log('PASS interrupted before receipt; database rolled back, orphan files inaccessible and reconciled on retry')
    assert(target.control('stop'))
    const deadline = Date.now() + 5000
    while (pool.totalCount && Date.now() < deadline) await delay(25)
    assert.equal(pool.totalCount, 0)
    assert(target.control('start'))
    await send('/records', 200)
  }, 'idle')
  await service(target, async (app, pool) => {
    const browser = await login(app, recovered)
    const send = transport(app, browser)
    const foreign = transport(app, await login(app, other))
    assert(submitting)
    const conflict = await send('/restores', 409, command, operation)
    assert.equal(conflict.json().error.code, 'OPERATION_REUSED')
    const replay = await transport(app, submitting)('/restores', 201, command, operation)
    assert.deepEqual(replay.json(), receipt)
    const records = (await send('/records', 200)).json<{ items: RecordDetail[] }>().items
    assert.equal(records.length, 1)
    const record = records[0]!
    assert.notEqual(record.recordId, old.previous)
    assert.equal(record.body, second)
    assert.equal(record.version, 2)
    assert.equal(record.sourceRefs.length, 2)
    const path = '/records/' + record.recordId
    await foreign(path, 404)
    const history = (await send(path + '/revisions', 200)).json<{ items: { version: number, snapshot: RecordDetail }[] }>()
    assert.deepEqual(history.items.map(row => [row.version, row.snapshot.body, row.snapshot.sourceRefs]),
      [[1, first, record.sourceRefs], [2, second, record.sourceRefs]])
    const query = { query: '复测更正', mode: 'smart', filters: {}, limit: 10 }
    assert.deepEqual((await send('/search', 200, query)).json<{ items: { id: string }[] }>().items.map(r => r.id), [record.recordId])
    assert.deepEqual((await foreign('/search', 200, query)).json().items, [])
    const binary = (await send('/sources/' + record.sourceRefs[0]!.sourceId, 200)).json<SourceDetail>()
    assert.equal(binary.files.length, 2)
    for (const [i, item] of binary.files.entries()) {
      assert(!old.oldFiles.includes(item.fileId))
      const url = '/files/' + item.fileId + '/content'
      await foreign(url, 404)
      assert.deepEqual((await send(url, 200)).rawPayload, bytes[i])
    }
    const external = record.sourceRefs[1]!
    assert.equal((await send('/sources/' + external.sourceId, 200)).json().source.locator, locator)
    const pending = await authorized(pool, browser.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return readPendingExternal(db)
    })
    assert.deepEqual(pending, [{ sourceId: external.sourceId, version: external.version }])
  })
}

const source = cluster('test', true)
const temporary = await realpath(tmpdir())
const downloadRoot = join(temporary, 'eln-download-' + randomUUID())
const operatorRoot = join(temporary, 'eln-operator-' + randomUUID())
async function clean(root: string) {
  assert.equal(dirname(root), temporary)
  assert.equal(await realpath(root), root)
  assert((await lstat(root)).isDirectory())
  await rm(root, { recursive: true })
}
createPrivateDirectory(downloadRoot)
try {
  createPrivateDirectory(operatorRoot)
  try {
    const download = join(downloadRoot, 'sample.elnbackup')
    const authority = join(operatorRoot, 'issuer.json')
    const old = await issue(source, download, authority)
    const separate = (await lstat(download)).dev !== (await lstat(source.data)).dev
    console.log('PASS issuer stopped; separate private directories; different filesystem:', separate)
    await withRecoveryCluster(async target => {
      assert(target.id !== source.id && target.owner.port !== source.owner.port && target.data !== source.data)
      await recover(target, download, authority, old)
    })
  } finally { await clean(operatorRoot) }
} finally { await clean(downloadRoot) }
console.log('PASS fresh PostgreSQL, isolated authorization, restart, replay, search, 2 revisions, 2 originals and 1 external pending')
