import { isAbsolute, relative, sep } from 'node:path'
import type { Readable } from 'node:stream'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { restoreCompleted, restoreStartRequest, restoreValidated } from '../../../contracts/recovery.ts'
import { isRestoreUpload, type RestoreUpload } from '../../../contracts/restore-upload.ts'
import { enterBusiness, Failure } from '../identity/service.ts'
import { invalid, missing } from '../records/store.ts'
import type { Storage } from '../sources/service.ts'
import { originals } from '../storage/originals.ts'
import type { BackupOptions } from './backup-routes.ts'
import { commitRestore } from './restore-commit.ts'
import { settleFiles, settlePending } from './restore-journal.ts'
import { probeRestore } from './restore-probe.ts'
import { requireEmptyTarget } from './restore-validation.ts'
import { reservePackage } from './package-budget.ts'

type Actor = { id: string, spaceId: string, sessionId: string }
type Authorize = <T>(req: FastifyRequest, work: (db: PoolClient, actor: Actor) => Promise<T>) => Promise<T>
export type RestoreOptions = {
  uploadRoot: string, stagingRoot: string, journalRoot: string, quotaBytes: number,
}
const route = 'POST /restores/validate'
const querystring = T.Object({}, { additionalProperties: false })

function failure(e: unknown): never {
  if (!(e instanceof Error) || e instanceof Failure) throw e
  if (['ENOSPC', 'EDQUOT'].includes((e as NodeJS.ErrnoException).code ?? '')) {
    throw new Failure(507, 'QUOTA_EXCEEDED')
  }
  switch (e.message) {
    case 'INVALID_RESTORE_REQUEST': throw invalid()
    case 'RESTORE_VALIDATION_MISSING': throw missing()
    case 'OPERATION_REUSED': throw new Failure(409, 'OPERATION_REUSED')
    case 'RESTORE_TARGET_NOT_EMPTY': throw new Failure(409, 'TARGET_NOT_EMPTY')
    case 'FILE_TOO_LARGE': throw new Failure(413, 'FILE_TOO_LARGE')
    case 'QUOTA_EXCEEDED': throw new Failure(507, 'QUOTA_EXCEEDED')
    case 'FILE_MISMATCH':
    case 'INVALID_PRIVATE_COPY':
    case 'ATTACHMENT_MISSING': throw new Failure(409, 'BACKUP_INVALID')
    default: throw e
  }
}

async function validate(db: PoolClient, actor: Actor, headers: RestoreUpload, body: Readable,
  options: BackupOptions, cfg: RestoreOptions, storage: Storage, signal: AbortSignal) {
  const operation = headers['idempotency-key']
  const bytes = Number(headers['content-length'])
  const sha256 = headers['x-backup-sha256']
  if (bytes > options.limits.maxPackedBytes) throw new Failure(413, 'FILE_TOO_LARGE')
  const payload = { bytes, sha256, actorId: actor.id, sessionId: actor.sessionId }
  await enterBusiness(db)
  const { rows: [prior] } = await db.query(`SELECT route=$2 AND payload=$3::jsonb AS same, result
    FROM operations WHERE operation_id=$1`, [operation, route, payload])
  if (prior && (!prior.same || !Check(restoreValidated, prior.result))) throw new Failure(409, 'OPERATION_REUSED')
  // A download may expire. Its ownership record must still be present.
  // The caller's hash by itself grants no capability and supplies no file path.
  const { rows: [owner] } = await db.query<{ key: string }>(`SELECT package_id AS key FROM private_backups
    WHERE space_id=$1 AND actor_id=$2 AND bytes=$3 AND sha256=$4
    ORDER BY created_at,package_id LIMIT 1`, [actor.spaceId, actor.id, bytes, sha256])
  if (!owner) throw missing()
  await settlePending(db, { storage: storage.root, journal: cfg.journalRoot, spaceId: actor.spaceId }, signal)
  await requireEmptyTarget(db)
  const pin = { id: owner.key, bytes, sha256 }
  const uploaded = originals(cfg.uploadRoot)
  // Reserve at most one cache slot per issued package. Take the same
  // capacity lock as extraction and original uploads before writing.
  if (!await uploaded.present(actor.spaceId, pin.id, pin)) {
    await reservePackage(db, cfg.uploadRoot, actor.spaceId, bytes, cfg.quotaBytes, storage.freeReserveBytes, signal)
  }
  signal.throwIfAborted()
  await uploaded.put(actor.spaceId, pin.id, body.iterator({ destroyOnReturn: false }), pin)
  signal.throwIfAborted()
  if (prior) {
    const valid = await db.query(`SELECT 1 FROM restore_validations WHERE validation_id=$1 AND actor_id=$2
      AND session_id=$3 AND package_id=$4 AND consumed_at IS NULL AND expires_at>statement_timestamp()`,
    [prior.result.validationId, actor.id, actor.sessionId, pin.id])
    if (!valid.rowCount) throw missing()
    return prior.result
  }
  await db.query('SET LOCAL ROLE NONE')
  const { validation } = await probeRestore(db, actor, cfg.uploadRoot, cfg.stagingRoot, pin,
    options.limits, signal, storage.freeReserveBytes)
  await db.query('INSERT INTO operations VALUES(current_space(),$1,$2,$3,$4)', [operation, route, payload, validation])
  signal.throwIfAborted()
  return validation
}

export function restoreRoutes(app: FastifyInstance, options: BackupOptions, cfg: RestoreOptions,
  storage: Storage, authorize: Authorize) {
  const paths = [storage.root, options.backupRoot, cfg.uploadRoot, cfg.stagingRoot, cfg.journalRoot]
  for (const [i, parent] of paths.entries()) {
    for (const [j, child] of paths.entries()) {
      const part = relative(parent, child)
      if (i !== j && !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)) {
        throw new Error('UNSAFE_FILE_PATH')
      }
    }
  }
  // Override only the child plugin's parser. Source PUT and other POST
  // routes retain their original request-body policies.
  app.register(async scope => {
    scope.removeContentTypeParser('application/octet-stream')
    scope.addContentTypeParser('application/octet-stream', (req, stream, done) => {
      if (req.routeOptions.url !== '/api/v1/restores/validate') return done(invalid())
      done(null, stream)
    })
    scope.post<{ Body: Readable }>('/restores/validate', {
      schema: { querystring, body: T.Unknown(), response: { 201: restoreValidated } },
    }, async (req, reply) => {
      const h = req.headers
      const headers = { 'content-type': h['content-type'], 'content-length': h['content-length'],
        'x-backup-sha256': h['x-backup-sha256'], 'idempotency-key': h['idempotency-key'] }
      if (typeof req.body?.iterator !== 'function') throw invalid()
      const cancel = new AbortController()
      reply.raw.once('close', () => { if (!reply.raw.writableFinished) cancel.abort() })
      const timer = setTimeout(() => {
        cancel.abort()
        req.body.destroy()
      }, 60000)
      const received = () => clearTimeout(timer)
      req.body.once('end', received)
      try {
        if (!isRestoreUpload(headers) || h['content-encoding'] || h['transfer-encoding']) throw invalid()
        const result = await authorize(req, (db, actor) =>
          validate(db, actor, headers, req.body, options, cfg, storage, cancel.signal))
        return reply.code(201).send(result)
      } catch (e) { failure(e) } finally {
        clearTimeout(timer)
        req.body.off('end', received)
        req.body.resume()
      }
    })
  })
  app.post('/restores', {
    schema: { querystring, body: restoreStartRequest, response: { 201: restoreCompleted } },
  }, async (req, reply) => {
    const operation = req.headers['idempotency-key']
    if (!Check(id, operation)) throw invalid()
    const cancel = new AbortController()
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) cancel.abort() })
    const roots = { backup: cfg.uploadRoot, staging: cfg.stagingRoot, journal: cfg.journalRoot, storage }
    try {
      const result = await authorize(req, (db, actor) =>
        commitRestore(db, actor, operation, req.body, roots, options.limits, cancel.signal))
      await authorize(req, async (db, actor) => {
        await enterBusiness(db)
        await settleFiles(db, { spaceId: actor.spaceId, operation, storage: storage.root, journal: cfg.journalRoot })
      })
      return reply.code(201).send(result)
    } catch (e) { failure(e) }
  })
}
