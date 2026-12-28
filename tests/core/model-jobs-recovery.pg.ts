import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Actor = Fixture['alpha']
const modelId = 'synthetic-private-model'
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const validate = '/restores/validate'

function transport(f: Fixture, app = f.app) {
  return async (path: string, status: number, payload?: object, actor = f.alpha, key = randomUUID()) => {
    const method = !payload ? 'GET' : path === '/preferences' ? 'PATCH' : 'POST'
    const reply = await app.inject({
      method, url: '/api/v1' + path,
      headers: {
        origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(payload && path !== '/ai/previews' && { 'idempotency-key': key }),
        ...(Buffer.isBuffer(payload) && {
          'content-type': 'application/octet-stream', 'content-length': String(payload.length),
          'x-backup-sha256': sha(payload),
        }),
      }, ...(payload && { payload }),
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    return reply
  }
}

// Synthetic interruption between the job reservation and its operation receipt.
// Use the real session and restricted role, including for the cross-space negative control.
async function interrupted(f: Fixture, actor: Actor, space = actor.spaceId) {
  return authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async (db, user) => {
    await enterBusiness(db)
    const id = randomUUID()
    await db.query(`INSERT INTO model_jobs
      (space_id,id,session_id,model_id,scope_hash,source_refs,target_versions,deadline,status)
      VALUES ($1,$2,$3,$4,repeat('a',64),'[]','[]',clock_timestamp()+interval '1 minute','running')`,
    [space, id, user.sessionId, modelId])
    return id
  })
}

async function clearJobs({ owner, alpha, beta }: Fixture) {
  // Only the two spaces allocated exclusively by this sourceFixture.
  await owner.query('DELETE FROM model_jobs WHERE space_id IN ($1,$2)', [alpha.spaceId, beta.spaceId])
}

test('023 upgrades existing 022 preferences, isolates job rows and refuses lossy rollback', async () => {
  const local = cluster('test')
  const f = await sourceFixture()
  const { owner, alpha, beta } = f
  const send = transport(f)
  const pref = async () => (await send('/preferences', 200)).json<Preferences>()
  const empty = async () => expect((await owner.query('SELECT id FROM model_jobs')).rows).toEqual([])
  try {
    await empty()
    await migrate(local, 22)
    expect((await owner.query("SELECT to_regclass('model_jobs') AS name")).rows).toEqual([{ name: null }])
    const saved = (await send('/preferences', 200, {
      baseVersion: (await pref()).version, home: 'library', pins: ['synthetic-before-upgrade'],
    })).json<Preferences>()
    expect(saved).toMatchObject({ home: 'library', pins: ['synthetic-before-upgrade'] })
    await migrate(local, 23)
    await empty()
    expect(await pref()).toEqual(saved)

    const id = await interrupted(f, alpha)
    await expect(interrupted(f, beta, alpha.spaceId)).rejects.toMatchObject({ code: '42501' })
    await send('/jobs/' + id, 404, undefined, beta)
    await expect(migrate(local, 22)).rejects.toThrow('Cannot roll back nonempty model jobs')
    expect((await send('/jobs/' + id, 200)).json()).toMatchObject({ jobId: id, status: 'running' })
    expect(await pref()).toEqual(saved)
    // The new host has no controller for this interrupted job. Revocation
    // still needs to commit atomically with the account preference update.
    const key = randomUUID()
    const off = { baseVersion: saved.version, aiEnabled: false }
    const disabled = (await send('/preferences', 200, off, alpha, key)).json<Preferences>()
    expect(disabled).toStrictEqual({ ...saved, version: saved.version + 1, aiEnabled: false })
    expect((await send('/jobs/' + id, 200)).json()).toMatchObject({ status: 'failed', failure: 'scope_changed' })
    const later = await interrupted(f, alpha)
    expect((await send('/preferences', 200, off, alpha, key)).json()).toEqual(disabled)
    expect((await send('/jobs/' + later, 200)).json()).toMatchObject({ status: 'running' })
    await clearJobs(f)
    await migrate(local, 22)
    expect(await pref()).toEqual(disabled)
    await migrate(local)
    await empty()
    expect(await pref()).toEqual(disabled)
  } finally {
    try { await migrate(local); await clearJobs(f) } finally { await f.close() }
  }
})

// Move only the synthetic job clocks. The first read can occur long after
// the host was stopped, and must not add that downtime to the model's budget.
async function overdue(f: Fixture, id: string) {
  const result = await f.owner.query(`UPDATE model_jobs
    SET started_at=statement_timestamp()-interval '1 hour',
        deadline=statement_timestamp()-interval '1 hour'+interval '1234 milliseconds'
    WHERE space_id=$1 AND id=$2`, [f.alpha.spaceId, id])
  expect(result.rowCount).toBe(1)
}

test('K6 a running receipt shows elapsed time without settling or touching its stored duration', async () => {
  const f = await sourceFixture()
  const send = transport(f)
  try {
    const id = await interrupted(f, f.alpha)
    const params = [f.alpha.spaceId, id]
    await f.owner.query("UPDATE model_jobs SET started_at=statement_timestamp()-interval '8 seconds' WHERE space_id=$1 AND id=$2", params)
    const receipt = (await send('/jobs/' + id, 200)).json<ModelJob>()
    expect(receipt.status).toBe('running')
    expect(receipt.elapsedMs).toBeGreaterThanOrEqual(8000)
    const stored = await f.owner.query('SELECT status,elapsed_ms::int FROM model_jobs WHERE space_id=$1 AND id=$2', params)
    expect(stored.rows).toEqual([{ status: 'running', elapsed_ms: 0 }])
  } finally {
    try { await clearJobs(f) } finally { await f.close() }
  }
})

test('a preference change cannot recategorize timeouts that were never polled', async () => {
  const f = await sourceFixture()
  const { alpha } = f
  const send = transport(f)
  try {
    const id = await interrupted(f, alpha)
    const { version } = (await send('/preferences', 200)).json<Preferences>()
    await overdue(f, id)
    await send('/jobs/' + id, 404, undefined, f.beta)
    await send('/preferences', 200, { baseVersion: version, aiEnabled: false })
    expect((await send('/jobs/' + id, 200)).json()).toMatchObject({ status: 'failed', failure: 'timeout', elapsedMs: 1234 })
  } finally {
    try { await clearJobs(f) } finally { await f.close() }
  }
})

test('K6 suggestions as the first query after restart settles an overdue receipt', async () => {
  const f = await sourceFixture()
  const { alpha, owner } = f
  const send = transport(f)
  try {
    const id = await interrupted(f, alpha)
    const live = await interrupted(f, alpha)
    const params = [alpha.spaceId, id]
    await overdue(f, id)
    await send('/ai/jobs/' + id + '/suggestions', 409)
    const read = () => owner.query('SELECT status,failure,suggestions FROM model_jobs WHERE space_id=$1 AND id=$2', params)
    expect((await read()).rows).toEqual([{ status: 'failed', failure: 'timeout', suggestions: null }])
    expect((await send('/jobs/' + id, 200)).json()).toMatchObject({ status: 'failed', failure: 'timeout', elapsedMs: 1234 })
    expect((await send('/jobs/' + live, 200)).json()).toMatchObject({ status: 'running' })
    const { version } = (await send('/preferences', 200)).json<Preferences>()
    await send('/preferences', 200, { baseVersion: version, aiEnabled: false })
    expect((await read()).rows).toEqual([{ status: 'failed', failure: 'timeout', suggestions: null }])
    expect((await send('/jobs/' + live, 200)).json()).toMatchObject({ status: 'failed', failure: 'scope_changed' })
  } finally {
    try { await clearJobs(f) } finally { await f.close() }
  }
})

test('K7 transfers source material but no K6 jobs, receipts, prompts, suggestions or account settings', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'model-recovery-')))
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  const app = createServer()
  const context = 'SYNTHETIC-CONTEXT-ONLY'
  const transcript = 'SYNTHETIC-PRIVATE-TRANSCRIPT'
  const reason = 'SYNTHETIC-SUGGESTION-REASON'
  const pin = 'SYNTHETIC-SOURCE-PREFERENCE'
  const text = 'SYNTHETIC-SOURCE-TEXT'
  const seen: unknown[] = []
  const deployments = createDeployments([{
    model: { modelId, name: '合成替身', service: '仅本机', text: true, vision: false },
    revision: 'local-v1',
    adapter: async input => {
      seen.push(input)
      return JSON.stringify({ transcript, suggestions: [{ inputIndices: [0], role: 'result', reason, uncertain: true }] })
    },
  }])
  let f: Fixture | undefined
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    f = await sourceFixture()
    const { pool, origin, storage, alpha, beta, owner } = f
    await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, storage, limits: f.limits,
      deployments, backup: { backupRoot, limits, quotaBytes, restore } })
    await app.ready()
    const send = transport(f, app)
    const pref = async () => (await send('/preferences', 200)).json<Preferences>()
    const createKey = randomUUID(), prefKey = randomUUID(), jobKey = randomUUID()
    const originalPref = (await send('/preferences', 200, {
      baseVersion: (await pref()).version, aiEnabled: true, textModelId: modelId, pins: [pin],
    }, alpha, prefKey)).json<Preferences>()
    const { sourceId, version } = (await send('/sources', 201, { kind: 'text', text }, alpha, createKey))
      .json<SourceReceipt>()
    const sourceRefs = [{ sourceId, version, locator: { kind: 'text', start: 0, end: text.length } }]
    const { previewId, scopeDigest } = (await send('/ai/previews', 200, {
      modelId, sourceRefs, context, targetVersions: [],
    })).json<ModelPreview>()
    const { jobId } = (await send('/ai/jobs', 202, { previewId, scopeDigest }, alpha, jobKey)).json<ModelJob>()
    const status = '/jobs/' + jobId
    const review = '/ai/jobs/' + jobId + '/suggestions'
    await expect.poll(async () => (await send(status, 200)).json<ModelJob>().status).toBe('succeeded')
    const result = (await send(review, 200)).json<ModelSuggestions>()
    expect(result).toMatchObject({ transcript, suggestions: [{ sourceRefs, reason }] })
    expect(seen).toEqual([{ context, items: [{ kind: 'text', text }] }])
    const stored = (await owner.query(`SELECT session_id,scope_hash,to_jsonb(j)::text AS row FROM model_jobs j
      WHERE space_id=$1 AND id=$2`, [alpha.spaceId, jobId])).rows[0]!
    const op = (await owner.query('SELECT payload,result FROM operations WHERE space_id=$1 AND operation_id=$2',
      [alpha.spaceId, jobKey])).rows
    expect(op).toEqual([{ payload: { previewId, scopeDigest }, result: { jobId } }])
    expect(stored.row).toContain(transcript)
    expect(stored.row).not.toContain(context)

    const backup = (await send('/backups', 201, {})).json<BackupReady>()
    const bytes = (await send('/backups/' + backup.jobId + '/download', 200)).rawPayload
    expect(sha(bytes)).toBe(backup.sha256)
    // A text-only package consists of a manifest and its footer. Check both the
    // decoded object and the full wire bytes so an out-of-envelope tail cannot hide data.
    const magic = Buffer.from('eln-backup/1\n')
    expect(bytes.subarray(0, magic.length)).toEqual(magic)
    const start = magic.length + 4, end = start + bytes.readUInt32BE(magic.length)
    expect(bytes.length).toBe(end + 32)
    const manifest = JSON.parse(bytes.toString('utf8', start, end))
    expect(Object.keys(manifest).sort()).toEqual(['folders', 'records', 'sources', 'workflows'])
    expect(manifest.sources.versions).toMatchObject([{ detail: { source: { kind: 'text', text } } }])
    for (const marker of [modelId, context, transcript, reason, pin, result.suggestions[0]!.id,
      jobId, jobKey, previewId, scopeDigest, stored.scope_hash, stored.session_id, prefKey, createKey,
      'model_jobs', 'aiEnabled', 'textModelId', 'suggestions', 'operations', 'preferences']) {
      expect(bytes.includes(marker)).toBe(false)
      expect(JSON.stringify(manifest)).not.toContain(marker)
    }
    await send(validate, 404, bytes, beta)
    await send(status, 404, undefined, beta)
    expect((await send(review, 200)).json()).toEqual(result)
    expect(await pref()).toEqual(originalPref)

    // Restore into an empty target under the same identity. Neither the old
    // operation receipt alone nor a runtime row alone qualifies as empty.
    await clearSynthetic(f, [createKey])
    await clearJobs(f)
    expect((await send(validate, 409, bytes)).json().error.code).toBe('TARGET_NOT_EMPTY')
    await clearSynthetic(f, [jobKey])
    const pending = await interrupted(f, alpha)
    expect((await send(validate, 409, bytes)).json().error.code).toBe('TARGET_NOT_EMPTY')
    await owner.query('DELETE FROM model_jobs WHERE space_id=$1 AND id=$2', [alpha.spaceId, pending])
    const foreign = await interrupted(f, beta)
    const targetPref = (await send('/preferences', 200, {
      baseVersion: originalPref.version, pins: ['synthetic-target'], aiEnabled: false, textModelId: null,
    })).json<Preferences>()
    expect(targetPref).toMatchObject({ pins: ['synthetic-target'], aiEnabled: false, textModelId: null })
    const ticket = (await send(validate, 201, bytes)).json<RestoreValidated>()
    const command = { validationId: ticket.validationId, confirmEmpty: true }
    // Simulate receipt-only remnants appearing between preflight and commit.
    for (const action of ['retry', 'cancel']) {
      const orphan = randomUUID(), commitKey = randomUUID()
      const route = 'POST /jobs/' + jobId + '/' + action
      const payload = action === 'retry' ? { previewId, scopeDigest } : {}
      const result = { jobId: action === 'retry' ? randomUUID() : jobId }
      await owner.query('INSERT INTO operations VALUES($1,$2,$3,$4,$5)', [alpha.spaceId, orphan, route, payload, result])
      try {
        expect((await send('/restores', 409, command, alpha, commitKey)).json().error.code).toBe('TARGET_NOT_EMPTY')
        expect((await send(validate, 409, bytes)).json().error.code).toBe('TARGET_NOT_EMPTY')
        const ticketState = await owner.query(
          'SELECT consumed_at FROM restore_validations WHERE space_id=$1 AND validation_id=$2',
          [alpha.spaceId, ticket.validationId])
        expect(ticketState.rows).toEqual([{ consumed_at: null }])
        expect((await owner.query('SELECT 1 FROM operations WHERE space_id=$1 AND operation_id=$2',
          [alpha.spaceId, commitKey])).rows).toEqual([])
        expect((await owner.query('SELECT 1 FROM sources WHERE space_id=$1', [alpha.spaceId])).rows).toEqual([])
      } finally {
        await owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=$2', [alpha.spaceId, orphan])
      }
    }
    const late = await interrupted(f, alpha)
    expect((await send('/restores', 409, command)).json().error.code).toBe('TARGET_NOT_EMPTY')
    await owner.query('DELETE FROM model_jobs WHERE space_id=$1 AND id=$2', [alpha.spaceId, late])
    const next = (await send(validate, 201, bytes)).json<RestoreValidated>()
    const receipt = (await send('/restores', 201, { ...command, validationId: next.validationId })).json<RestoreCompleted>()
    expect(receipt).toMatchObject({ stage: 'verified', counts: ticket.counts })
    expect(await pref()).toEqual(targetPref)
    expect((await owner.query('SELECT space_id,id FROM model_jobs WHERE space_id IN ($1,$2)',
      [alpha.spaceId, beta.spaceId])).rows).toEqual([{ space_id: beta.spaceId, id: foreign }])
    expect((await owner.query("SELECT 1 FROM operations WHERE space_id=$1 AND route='POST /ai/jobs'",
      [alpha.spaceId])).rows).toEqual([])
    await send(status, 404)
    await send(review, 404)
    const restored = (await owner.query('SELECT id FROM sources WHERE space_id=$1', [alpha.spaceId])).rows
    expect(restored).toHaveLength(1)
    expect(restored[0]!.id).not.toBe(sourceId)
    expect((await send('/sources/' + restored[0]!.id, 200)).json()).toMatchObject({ source: { kind: 'text', text } })
    expect(seen).toHaveLength(1)
  } finally {
    try { await app.close() } finally {
      try {
        if (f) { await clearJobs(f); await clearSynthetic(f, []) }
      } finally {
        try { await f?.close() } finally { await rm(root, { recursive: true, force: true }) }
      }
    }
  }
})
