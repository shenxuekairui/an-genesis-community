// node tests/core/restore-cold-pair.ts — exclusive, synthetic only.
// Add --cancel-only to stop at a second, unconfirmed Windows preflight.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Check } from '@sinclair/typebox/value'
import pg from 'pg'
import { claim } from '../../contracts/identity.ts'
import type { RestoreCompleted } from '../../contracts/recovery.ts'
import { cluster, withRecoveryCluster } from '../../infra/local/cluster.ts'
import { bootstrap, identityPool, migrate } from '../../infra/local/database.ts'
import { createPrivateDirectory } from '../../infra/local/private-directory.ts'
import { createServer } from '../../server/src/app.ts'
import { initialize } from '../../server/src/identity/admin.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { hashPassword } from '../../server/src/identity/secrets.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { readBackupSources } from '../../server/src/recovery/backup-sources.ts'
import { readPendingExternal } from '../../server/src/recovery/restore-evidence.ts'
import { requireEmptyTarget } from '../../server/src/recovery/restore-validation.ts'
import { check as checkCopy } from '../portability/check.ts'
import { checkIssuedCopy } from './backup-portability.ts'
import { verifyAnalysis } from './cold-pair-analysis.ts'
import { withColdWeb } from './cold-pair-host.ts'
import { issuePair, limits, quotaBytes, type Database, type Issued } from './cold-pair-issuer.ts'
import { verifyMaterial } from './cold-pair-material.ts'
import { digest, origin, signIn, transport, type App } from './cold-pair-port.ts'
import { restoreInWeb } from './cold-pair-web.ts'

type Pair = Awaited<ReturnType<typeof issuePair>>
const stores = ['backup', 'upload', 'stage', 'journal']

// Only the synthetic operator can provision the disaster recovery target.
// The normal user's validation and confirmation must go through the Web UI.
async function provision(target: Database, pair: Pair) {
  await bootstrap(target)
  await migrate(target)
  for (const name of stores) await mkdir(join(dirname(target.blobs), name))
  const owner = new pg.Pool(target.owner)
  try {
    await initialize(owner, 'synthetic-operator', randomUUID())
    for (const { grant, prior, user } of [pair.a, pair.b]) {
      const hash = await hashPassword(user.password)
      await transaction(owner, async db => {
        const space = await db.query(`INSERT INTO spaces(space_id) SELECT space_id
          FROM json_populate_record(NULL::private_backups, $1::json->'grant') RETURNING space_id`, [grant])
        assert(space.rowCount === 1 && space.rows[0].space_id === prior.spaceId)
        await db.query('INSERT INTO preferences(space_id) VALUES ($1)', [prior.spaceId])
        await db.query(`INSERT INTO users(id,space_id,login,password_hash)
          SELECT actor_id,space_id,$2,$3 FROM json_populate_record(NULL::private_backups,$1::json->'grant')`,
        [grant, user.login, hash])
      })
    }
    await throughApi(target, async app => {
      // Fresh accounts alone cannot import either archive, even their own.
      for (const item of [pair.a, pair.b]) {
        const send = transport(app, await signIn(app, item.user, item.prior.spaceId))
        await send('POST', '/restores/validate', 404, await checkedCopy(item))
      }
    })
    await transaction(owner, async db => {
      for (const { grant, prior, job } of [pair.a, pair.b]) {
        await db.query("INSERT INTO operations SELECT * FROM json_populate_record(NULL::operations,$1::json->'operation')", [grant])
        await db.query("INSERT INTO private_backups SELECT * FROM json_populate_record(NULL::private_backups,$1::json->'grant')", [grant])
        // Retain the issuance record but explicitly retire the old download
        // at cutover. Never transfer the issuer's download cache.
        const retired = await db.query(`UPDATE private_backups SET expires_at=LEAST(expires_at,clock_timestamp())
          WHERE space_id=$1 AND job_id=$2 AND bytes=$3 AND sha256=$4`,
        [prior.spaceId, job.jobId, job.bytes, job.sha256])
        assert.equal(retired.rowCount, 1)
      }
    })
  } finally { await owner.end() }
}

async function checkedCopy(item: Issued) {
  const data = await readFile(item.copy)
  assert(data.length === item.job.bytes && digest(data) === item.job.sha256)
  return data
}

async function throughApi(target: Database, check: (app: App, pool: pg.Pool) => Promise<void>) {
  const losses: string[] = []
  const pool = identityPool(target, phase => losses.push(phase))
  const root = dirname(target.blobs)
  const app = createServer()
  try {
    await app.register(identityRoutes, {
      prefix: '/api/v1', origin, pool,
      limits: { promptBytes: 25 * 1048576, maxFileBytes: 100 * 1048576, inviteDays: 7 },
      storage: { root: target.blobs, quotaBytes, freeReserveBytes: 0, maxFileBytes: 8192 },
      backup: { backupRoot: join(root, 'backup'), limits, quotaBytes, restore: {
        uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'), journalRoot: join(root, 'journal'), quotaBytes,
      } },
    })
    await app.ready()
    await check(app, pool)
    assert.deepEqual(losses, [])
  } finally {
    try { await app.close() } finally { await pool.end() }
  }
}

async function afterRestart(target: Database, { a, b, invite }: Pair, receipts: ReadonlyMap<Issued, RestoreCompleted>) {
  await throughApi(target, async (app, pool) => {
    const payload = { login: 'unused-invite', password: randomUUID(), token: invite }
    assert(Check(claim, payload))
    const retired = await app.inject({ method: 'POST', url: '/api/v1/invitations/claim', headers: { origin }, payload })
    assert.equal(retired.statusCode, 400)
    assert.equal(retired.json().error.code, 'INVALID_INPUT')
    assert.equal(retired.cookies.length, 0)
    const actors = new Map<Issued, Awaited<ReturnType<typeof signIn>>>()
    for (const item of [a, b]) {
      await transport(app, item.prior)('GET', '/session', 401)
      actors.set(item, await signIn(app, item.user, item.prior.spaceId))
    }
    async function inspect(item: Issued, peer: Issued) {
      const who = actors.get(item)!
      const send = transport(app, who), other = transport(app, actors.get(peer)!)
      await send('GET', item.path, 404)
      await other('GET', item.path, 404)
      const done = receipts.get(item)
      assert(done)
      const copy = await checkIssuedCopy(item.copy, item.job)
      // Keep the issuer's byte count so a size difference cannot mask a wrong digest.
      const crossed = checkCopy([item.copy, String(item.job.bytes), peer.job.sha256])
      assert(crossed.status === 'failed' && crossed.code === 'RECEIPT_DIGEST')
      assert.equal(copy.verifiedFiles, done.verifiedFiles)
      assert.equal(copy.externalToCheck, done.externalToCheck)
      const saved = await verifyMaterial(send, other, item.material)
      const analysisId = await verifyAnalysis(send, other, item.analysis, saved.measurementId)
      const { sources, pending } = await authorized(pool, who.cookie.split('=')[1]!, 'web', async db => {
        await enterBusiness(db)
        const sources = await readBackupSources(db, target.blobs, new AbortController().signal)
        return { sources, pending: await readPendingExternal(db) }
      })
      assert.equal(copy.sources, sources.heads.length)
      assert.equal(copy.sourceVersions, sources.versions.length)
      assert.equal(copy.verifiedFiles, sources.files.length)
      assert.equal(copy.externalToCheck, pending.length)
      assert.deepEqual(copy.warnings, pending.length ? ['EXTERNAL_FILES_NEED_REVIEW'] : [])
      assert.deepEqual(pending, [saved.external])
      return [...saved.ids, analysisId]
    }
    const keys = [...await inspect(a, b), ...await inspect(b, a)]
    assert.equal(new Set(keys).size, keys.length)
    const old = new Set([...a.material.ids, ...b.material.ids, a.analysis.analysisId, b.analysis.analysisId])
    assert(keys.every(key => !old.has(key)))
    console.log('PASS both D07 files match issuance, Web recovery and restarted storage, both peer digests rejected')
    console.log('PASS fresh logins, separate revisions, workflow, templates, files, external review, measurement and analysis v1 of v2')
    console.log('PASS source sessions and invitation invalid, retired download links unavailable, distinct mapped IDs', keys.length)
  })
}

async function checkEmpty(target: Database, item: Issued, expected: 0 | 2) {
  await throughApi(target, async (app, pool) => {
    const who = await signIn(app, item.user, item.prior.spaceId)
    await authorized(pool, who.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      assert(await requireEmptyTarget(db) === item.prior.spaceId)
      const tickets = await db.query<{ unused: boolean }>(`SELECT consumed_at IS NULL
        AND sha256=$1 AND bytes=$2 AS unused FROM restore_validations WHERE space_id=current_space()`,
      [item.job.sha256, item.job.bytes])
      assert.equal(tickets.rowCount, expected)
      assert(tickets.rows.every(row => row.unused))
    })
  })
}

async function restore(target: Database, pair: Pair, cancelOnly: boolean) {
  const { a, b } = pair
  await provision(target, pair)
  await throughApi(target, async app => {
    for (const [owner, peer] of [[a, b], [b, a]] as const) {
      const send = transport(app, await signIn(app, owner.user, owner.prior.spaceId))
      await send('GET', owner.path, 404)
      await send('POST', '/restores/validate', 404, await checkedCopy(peer))
      assert.deepEqual((await send('GET', '/records', 200)).json<{ items: unknown[] }>().items, [])
    }
  })
  if (cancelOnly) {
    const { cancelInWeb } = await import('./cold-pair-cancel.ts')
    await checkEmpty(target, a, 0)
    assert((await lstat(a.copy)).isFile())
    const buffer = await checkedCopy(a)
    await withColdWeb(target, async (open, address) => {
      await cancelInWeb(await open(), address, a.user, buffer, a.job, a.prior.spaceId)
    })
    await checkEmpty(target, a, 2)
    console.log('PASS Edge preflight cancelled, late result ignored, fresh consent required, no restore, target empty')
    return
  }
  const receipts = new Map<Issued, RestoreCompleted>()
  await withColdWeb(target, async (open, address) => {
    const jobs = new Set<string>()
    for (const item of [a, b]) {
      const done = await restoreInWeb(await open(), address, item.user, item.copy, item.job, item.prior.spaceId)
      // The material fixture contributes 11 objects, 13 versions and 25
      // links. Two analysis versions add two measurements and three authors.
      assert.deepEqual(done.counts, { objects: 12, versions: 15, links: 30, files: 1, external: 1 })
      assert.equal(done.verifiedFiles, 1)
      assert.equal(done.externalToCheck, 1)
      assert.equal(done.remapped, done.counts.objects + 1)
      jobs.add(done.jobId)
      receipts.set(item, done)
      console.log('PASS signed-in Web cold recovery', item.tag)
    }
    assert.equal(jobs.size, 2)
  })
  assert(target.control('stop'))
  assert(target.control('start'))
  await afterRestart(target, pair, receipts)
}

const args = process.argv.slice(2)
const cancelOnly = args.length === 1 && args[0] === '--cancel-only'
assert(!args.length || cancelOnly, 'Usage: node tests/core/restore-cold-pair.ts [--cancel-only]')
const source = cluster('test', true)
const temporary = await realpath(tmpdir())
const directory = join(temporary, 'eln-pair-' + randomUUID())
createPrivateDirectory(directory)
try {
  const pair = await issuePair(source, directory)
  console.log('PASS both signed backups, private copies, old server stopped, different filesystem:',
    (await lstat(directory)).dev !== (await lstat(source.data)).dev)
  await withRecoveryCluster(async target => {
    assert(target.id !== source.id && target.data !== source.data && target.owner.port !== source.owner.port)
    await restore(target, pair, cancelOnly)
  })
} finally {
  assert.equal(dirname(directory), temporary)
  assert.equal(await realpath(directory), directory)
  assert((await lstat(directory)).isDirectory())
  await rm(directory, { recursive: true })
}
