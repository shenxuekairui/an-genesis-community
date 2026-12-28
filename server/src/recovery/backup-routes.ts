import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import {
  backupDownloadParams, backupReady, backupStartRequest, type BackupReady,
} from '../../../contracts/recovery.ts'
import { Failure } from '../identity/service.ts'
import { privateFiles } from '../platform/private-files.ts'
import { invalid, missing, type Access } from '../records/store.ts'
import { makePrivateCopy } from './private-copy.ts'
import type { RestoreOptions } from './restore-routes.ts'
import type { PackageLimits } from './private-package.ts'
import { reservePackage } from './package-budget.ts'

export type BackupOptions = { backupRoot: string, limits: PackageLimits, quotaBytes: number, restore?: RestoreOptions }
type Pin = { space: string, key: string, bytes: number, sha256: string }
const route = 'POST /backups'
const broken = () => new Failure(409, 'BACKUP_INVALID')
const querystring = T.Object({}, { additionalProperties: false })

async function resolveJob({ db, actor }: Access, jobId: string): Promise<Pin> {
  const { rows: [row] } = await db.query<Pin>(`SELECT space_id AS space, package_id AS key, bytes::float8 AS bytes, sha256
    FROM private_backups WHERE space_id=$1 AND actor_id=$2 AND job_id=$3
    AND expires_at > statement_timestamp()`, [actor.spaceId, actor.id, jobId])
  if (!row) throw missing()
  return row
}

// Hash before sending any bytes. Use the very same descriptor at offset 0
// to avoid reopening a substituted file after verification.
async function verifiedStream(root: string, pin: Pin, signal: AbortSignal) {
  try {
    privateFiles(root)
    if (!Check(id, pin.space) || !Check(id, pin.key)) throw broken()
    const dir = join(root, pin.space)
    for (const path of [root, dir]) {
      if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw broken()
    }
    const path = join(dir, pin.key)
    const before = await lstat(path, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(pin.bytes)) throw broken()
    const handle = await open(path, 'r')
    try {
      const file = await handle.stat({ bigint: true })
      if (file.dev !== before.dev || file.ino !== before.ino || file.nlink !== 1n ||
          !file.isFile() || file.size !== before.size) throw broken()
      const hash = createHash('sha256')
      const block = Buffer.alloc(128 * 1024)
      for (let position = 0; position < pin.bytes;) {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(block, 0, Math.min(block.length, pin.bytes - position), position)
        if (!bytesRead) throw broken()
        position += bytesRead
        hash.update(block.subarray(0, bytesRead))
      }
      if (hash.digest('hex') !== pin.sha256) throw broken()
      signal.throwIfAborted()
      return handle.createReadStream({ start: 0, end: pin.bytes - 1, signal })
    } catch (e) {
      await handle.close()
      throw e
    }
  } catch { throw broken() }
}

async function create(access: Access, operation: string, options: BackupOptions, signal: AbortSignal): Promise<BackupReady> {
  const { db, actor, storage } = access
  const { backupRoot, limits, quotaBytes } = options
  const { rows: [previous] } = await db.query('SELECT route,result FROM operations WHERE operation_id=$1', [operation])
  if (previous) {
    if (previous.route !== route || !Check(backupReady, previous.result)) throw new Failure(409, 'OPERATION_REUSED')
    const pin = await resolveJob(access, previous.result.jobId)
    const stream = await verifiedStream(backupRoot, pin, signal)
    stream.destroy()
    return previous.result
  }
  const { rows: [data] } = await db.query(`SELECT EXISTS(SELECT FROM sources) OR EXISTS(SELECT FROM records)
    OR EXISTS(SELECT FROM workflow_versions) OR EXISTS(SELECT FROM folders)
    OR EXISTS(SELECT FROM field_versions) OR EXISTS(SELECT FROM template_versions)
    OR EXISTS(SELECT FROM sample_events) AS populated`)
  if (!data?.populated) throw new Failure(409, 'BACKUP_EMPTY')
  const pin = await makePrivateCopy(db, storage.root, backupRoot, limits, signal, async bytes => {
    await reservePackage(db, backupRoot, actor.spaceId, bytes, quotaBytes, storage.freeReserveBytes, signal)
  }).catch(e => {
    if (e instanceof Failure) throw e
    if (['ENOSPC', 'EDQUOT'].includes(e.code) || e.message === 'QUOTA_EXCEEDED') throw new Failure(507, 'QUOTA_EXCEEDED')
    if (['INVALID_PRIVATE_PACKAGE', 'ATTACHMENT_MISSING', 'INVALID_RECOVERY_INVENTORY'].includes(e.message)) throw broken()
    throw e
  })
  signal.throwIfAborted()
  const jobId = randomUUID()
  const { rows: [row] } = await db.query<{ expires_at: Date }>(`INSERT INTO private_backups
    (space_id,actor_id,job_id,package_id,operation_id,bytes,sha256)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING expires_at`,
  [actor.spaceId, actor.id, jobId, pin.id, operation, pin.bytes, pin.sha256])
  const result: BackupReady = {
    jobId, state: 'succeeded', stage: 'ready', kind: 'backup', bytes: pin.bytes, sha256: pin.sha256,
    expiresAt: row!.expires_at.toISOString(), downloadReady: true,
  }
  await db.query("INSERT INTO operations VALUES(current_space(),$1,$2,'{}',$3)", [operation, route, result])
  signal.throwIfAborted()
  return result
}

export function backupRoutes(app: FastifyInstance, options: BackupOptions,
  scoped: <T>(req: FastifyRequest, work: (access: Access) => Promise<T>) => Promise<T>) {
  app.post('/backups', {
    schema: { querystring, body: backupStartRequest, response: { 201: backupReady } },
  }, async (req, reply) => {
    const operation = req.headers['idempotency-key']
    if (!Check(id, operation) || !Check(backupStartRequest, req.body)) throw invalid()
    const cancel = new AbortController()
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) cancel.abort() })
    const result = await scoped(req, access => create(access, operation, options, cancel.signal))
    return reply.code(201).send(result)
  })
  app.get<{ Params: { id: string } }>('/backups/:id/download', {
    schema: { params: backupDownloadParams, querystring }, exposeHeadRoute: false,
  }, async (req, reply) => {
    const cancel = new AbortController()
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) cancel.abort() })
    const pin = await scoped(req, access => resolveJob(access, req.params.id))
    const stream = await verifiedStream(options.backupRoot, pin, cancel.signal)
    reply.header('Content-Disposition', 'attachment; filename="an-genesis-' + req.params.id + '.elnbackup"')
    reply.header('Content-Length', pin.bytes)
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
    return reply.type('application/octet-stream').send(stream)
  })
}
