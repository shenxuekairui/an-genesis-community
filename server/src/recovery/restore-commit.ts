import { randomUUID } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { restoreCompleted, restoreStartRequest, type RestoreCompleted } from '../../../contracts/recovery.ts'
import { enterBusiness } from '../identity/service.ts'
import { publishFiles, settleFiles } from './restore-journal.ts'
import type { Storage } from '../sources/service.ts'
import { publishAndReadBack } from './restore-probe.ts'
import { claimValidation } from './restore-validation.ts'
import { withStagedCopy } from './stage-copy.ts'

type Actor = Parameters<typeof claimValidation>[1]
type Limits = Parameters<typeof withStagedCopy>[4]
type Roots = { backup: string, staging: string, journal: string, storage: Storage }
const route = 'POST /restores'

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

async function reserve(db: PoolClient, storage: Storage, files: readonly { bytes: number }[]) {
  let total = 0
  for (const file of files) {
    if (file.bytes > storage.maxFileBytes) throw new Error('FILE_TOO_LARGE')
    total += file.bytes
    if (!Number.isSafeInteger(total) || total > storage.quotaBytes) throw new Error('QUOTA_EXCEEDED')
  }
  // Recheck under the upload lock. Keep room for an independent copy
  // during publication even when a same-volume hard link suffices.
  await db.query('SELECT pg_advisory_xact_lock(134717, 1)')
  const disk = await statfs(storage.root, { bigint: true })
  const free = disk.bavail * disk.bsize - BigInt(storage.freeReserveBytes)
  const { rows: [result] } = await db.query('SELECT can_reserve($1,$2) AS fits', [total, free.toString()])
  if (!result?.fits) throw new Error('QUOTA_EXCEEDED')
}

// Internal transaction step only. authorized() holds the account lock. A
// failed COMMIT acknowledgement MUST NOT trigger removal of permanent files.
// Retry with the same operation before checking target emptiness or staging.
export async function commitRestore(db: PoolClient, actor: Actor, operation: string, input: unknown,
  roots: Roots, limits: Limits, signal: AbortSignal): Promise<RestoreCompleted> {
  if (!Check(id, operation) || !Check(restoreStartRequest, input)) throw new Error('INVALID_RESTORE_REQUEST')
  const command = { validationId: input.validationId, confirmEmpty: input.confirmEmpty }
  const payload = { ...command, actorId: actor.id, sessionId: actor.sessionId }
  signal.throwIfAborted()
  await enterBusiness(db)
  const { rows: [prior] } = await db.query(`SELECT route=$2 AND payload=$3::jsonb AS same, result
    FROM operations WHERE operation_id=$1`, [operation, route, payload])
  if (prior) {
    if (!prior.same || !Check(restoreCompleted, prior.result)) throw new Error('OPERATION_REUSED')
    await settleFiles(db, { journal: roots.journal, storage: roots.storage.root, operation, spaceId: actor.spaceId })
    return prior.result
  }
  const pin = await claimValidation(db, actor, command)
  const { backup, staging, journal, storage } = roots
  const dirs = [backup, staging, journal, storage.root]
  if (dirs.some((a, i) => dirs.some((b, j) => i !== j && contains(a, b)))) throw new Error('UNSAFE_FILE_PATH')
  const ctx = { journal, storage: storage.root, operation, spaceId: actor.spaceId }
  await settleFiles(db, ctx)
  const result = await withStagedCopy(db, backup, staging, pin, limits, signal, async stage => {
    const files = stage.prepared.mapped.sources.files
    await reserve(db, storage, files)
    await publishFiles({ ...ctx, staged: stage.directory }, files, signal)
    // Return to the login role solely for space-local historical authors.
    // publishInventory switches back to the business role before writing data.
    await db.query('SET LOCAL ROLE NONE')
    const { after, mapping } = await publishAndReadBack(db, storage.root, stage, signal)
    const receipt: RestoreCompleted = {
      jobId: randomUUID(), kind: 'restore', state: 'succeeded', stage: 'verified',
      counts: after.counts, remapped: mapping.length, verifiedFiles: after.files.length,
      externalToCheck: after.external.length,
    }
    return receipt
  }, storage.freeReserveBytes)
  signal.throwIfAborted()
  await db.query('INSERT INTO operations VALUES (current_space(),$1,$2,$3,$4)', [operation, route, payload, result])
  signal.throwIfAborted()
  return result
}
