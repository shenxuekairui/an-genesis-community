import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import pg from 'pg'
import type { Session } from '../../contracts/core.ts'
import type { BackupReady } from '../../contracts/recovery.ts'
import { withRecoveryCluster } from '../../infra/local/cluster.ts'
import { bootstrap, identityPool, migrate } from '../../infra/local/database.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { issuerSchema, type loadIssuer } from './legacy-upgrade-history.ts'

export type Issuer = Awaited<ReturnType<typeof loadIssuer>>
export type Host = { app: ReturnType<typeof createServer>, owner: pg.Pool, pool: pg.Pool }
const origin = 'https://localhost:8443'
const quotaBytes = 4194304
const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export const validate = '/restores/validate'

// Each call owns a different disposable recovery cluster. There is no test
// schema reset or rollback. Inject requests without listening on an HTTP port.
export async function withHost<T>(work: (host: Host) => Promise<T>, issuer?: Issuer) {
  const run: { result?: { data: string, value: T } } = {}
  await withRecoveryCluster(async local => {
    await bootstrap(local)
    const owner = new pg.Pool(local.owner)
    try {
      const version = async () => (await owner.query<{ n: number }>('SELECT count(*)::int AS n FROM migrations')).rows[0]!.n
      assert.equal(await version(), 0)
      await migrate(local, issuer ? issuerSchema : undefined)
      const applied = await version()
      if (issuer) assert.equal(applied, issuerSchema)
      else assert(applied >= 26)
      console.log('Fresh', issuer ? 'issuer' : 'target', 'schema', applied)

      const root = dirname(local.blobs)
      const backupRoot = join(root, 'backup')
      const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
        journalRoot: join(root, 'journal'), quotaBytes }
      await mkdir(backupRoot)
      if (!issuer) {
        for (const dir of [restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
      }
      const api = issuer ?? { createServer, identityRoutes }
      const app = api.createServer()
      const losses: string[] = []
      const pool = identityPool(local, phase => losses.push(phase))
      try {
        await app.register(api.identityRoutes, {
          prefix: '/api/v1', origin, pool,
          limits: { promptBytes: 25 * 1048576, maxFileBytes: 100 * 1048576, inviteDays: 7 },
          storage: { root: local.blobs, quotaBytes, freeReserveBytes: 0, maxFileBytes: 8192 },
          backup: { backupRoot, limits, quotaBytes, ...(issuer ? {} : { restore }) },
        })
        await app.ready()
        run.result = { data: local.data, value: await work({ app, owner, pool }) }
        assert.deepEqual(losses, [])
      } finally {
        try { await app.close() } finally { await pool.end() }
      }
    } finally { await owner.end() }
  })
  assert(run.result)
  return run.result
}

export async function login(app: Host['app'], payload: { login: string, password: string }) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/sessions', headers: { origin }, payload })
  assert.equal(response.statusCode, 200)
  const session = response.json<Session>()
  assert.equal(session.aiEnabled, false)
  const cookie = response.cookies[0]!
  const csrf = response.headers['x-csrf-token']
  assert(typeof csrf === 'string' && csrf.length > 0)
  const send = async (path: string, status: number, body?: object, key = randomUUID(), digest?: string) => {
    const binary = Buffer.isBuffer(body)
    const method = !body ? 'GET' : path.startsWith('/sources/') ? 'PUT' : path.startsWith('/records/') ? 'PATCH' : 'POST'
    const reply = await app.inject({
      method, url: '/api/v1' + path,
      headers: {
        origin, cookie: cookie.name + '=' + cookie.value, 'x-csrf-token': csrf,
        ...(body ? { 'idempotency-key': key } : {}),
        ...(binary ? { 'content-type': 'application/octet-stream', 'content-length': String(body.length) } : {}),
        ...(binary && path === validate ? { 'x-backup-sha256': digest ?? sha(body) } : {}),
      },
      ...(body ? { payload: body } : {}),
    })
    assert.equal(reply.statusCode, status, method + ' ' + path.split('/')[1] + ' expected ' + status + ', got ' + reply.statusCode)
    assert.equal(reply.headers['cache-control'], 'no-store')
    return reply
  }
  return { send, session, token: cookie.value, csrf }
}

export type Send = Awaited<ReturnType<typeof login>>['send']

export async function backup(send: Send, decode: Issuer['decodePackage']) {
  const job = (await send('/backups', 201, {})).json<BackupReady>()
  const payload = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
  assert.equal(payload.length, job.bytes)
  assert.equal(sha(payload), job.sha256)
  const magic = Buffer.from('eln-backup/1\n', 'ascii')
  assert(payload.subarray(0, magic.length).equals(magic))
  const decoded = await decode((async function* () { yield payload })(), limits, new AbortController().signal)
  assert.equal(decoded.bytes, job.bytes)
  assert.equal(decoded.sha256, job.sha256)
  return { payload, job, inventory: decoded.inventory }
}
