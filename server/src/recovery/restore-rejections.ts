import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import {
  isRejectionBasis, rejectionBasis, rejectionReceipt, validRejectionReason,
} from '../../../contracts/review-rejections.ts'
import { validateLocator } from '../records/validation.ts'
import type { Inventory } from './recovery-inventory.ts'
import type { planRestoreIds } from './restore-ids.ts'

type Plan = Pick<ReturnType<typeof planRestoreIds>, 'remap' | 'privateId'>
type Input = Pick<Inventory, 'sources' | 'records'>
const closed = { additionalProperties: false }
const timestamp = T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' })
const decision = T.Object({
  authorId: id, operationId: id, reason: rejectionReceipt.properties.reason, committedAt: timestamp,
}, closed)
export const backupRejection = T.Object({
  rejectionId: id, basis: rejectionBasis, ...decision.properties, reversal: T.Union([decision, T.Null()]),
}, closed)
export type BackupRejection = Static<typeof backupRejection>

function invalid(): never { throw new Error('INVALID_REJECTION_HISTORY') }

function checkTime(time: string) {
  if (!Check(timestamp, time) || time.startsWith('0000-')) invalid()
  const ms = time.slice(0, 23) + 'Z'
  if (!Number.isFinite(Date.parse(ms)) || new Date(ms).toISOString() !== ms) invalid()
}

function checkHistory(rows: readonly BackupRejection[]) {
  const ids = new Set<string>(), operations = new Set<string>()
  function checkDecision(item: Static<typeof decision>) {
    checkTime(item.committedAt)
    if (operations.has(item.operationId) || !validRejectionReason(item.reason)) invalid()
    operations.add(item.operationId)
  }
  for (const row of rows) {
    if (!Check(backupRejection, row) || !isRejectionBasis(row.basis) || ids.has(row.rejectionId)) invalid()
    ids.add(row.rejectionId)
    checkDecision(row)
    if (row.reversal) {
      checkDecision(row.reversal)
      // Compare the full canonical strings. Date loses the last three digits.
      if (row.reversal.committedAt < row.committedAt) invalid()
    }
  }
}

// Under the caller's space lock, include decisions hidden by trash. Project
// only the human history, without consulting a job, source body or request.
export async function readBackupRejections(db: PoolClient): Promise<BackupRejection[]> {
  const { rows } = await db.query<BackupRejection>(`SELECT r.id AS "rejectionId", r.basis,
    r.author_id AS "authorId", r.operation_id AS "operationId", r.reason,
    to_char(r.committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt",
    CASE WHEN u.rejection_id IS NOT NULL THEN jsonb_build_object(
      'authorId',u.author_id,'operationId',u.operation_id,'reason',u.reason,
      'committedAt',to_char(u.committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
    END AS reversal
    FROM review_rejections r LEFT JOIN review_rejection_undos u
      ON (u.space_id,u.rejection_id)=(r.space_id,r.id)
    WHERE r.space_id=current_space() ORDER BY r.id`)
  checkHistory(rows)
  return rows
}

// The K2/K3 inventory validators own the complete version chains and files.
// A rejection can cite an earlier version and need not have edited the target.
export function remapRejections(plan: Plan, rows: readonly BackupRejection[], input: Input): BackupRejection[] {
  if (!rows.length) return []
  checkHistory(rows)
  const sources = new Map(input.sources.versions.map(({ detail }) =>
    [detail.sourceId + '/' + detail.version, detail]))
  const records = new Map(input.records.revisions.map(({ snapshot, createdAt }) =>
    [snapshot.recordId + '/' + snapshot.version, createdAt]))
  if (sources.size !== input.sources.versions.length || records.size !== input.records.revisions.length) invalid()

  function remapDecision(item: Static<typeof decision>) {
    item.authorId = plan.remap('actor', item.authorId)
    item.operationId = plan.privateId('operation', item.operationId)
  }
  const mapped = rows.map(row => {
    const next = structuredClone(row)
    next.rejectionId = plan.privateId('event', row.rejectionId)
    remapDecision(next)
    if (next.reversal) remapDecision(next.reversal)
    const { targetRef, sourceRefs } = next.basis
    if (targetRef) {
      const at = records.get(targetRef.recordId + '/' + targetRef.version) ?? invalid()
      checkTime(at)
      if (at > row.committedAt) invalid()
      targetRef.recordId = plan.remap('record', targetRef.recordId)
    }
    for (const pin of sourceRefs) {
      const detail = sources.get(pin.sourceId + '/' + pin.version) ?? invalid()
      checkTime(detail.createdAt)
      if (detail.createdAt > row.committedAt) invalid()
      try { validateLocator(detail.source, pin.locator) } catch { invalid() }
      pin.sourceId = plan.remap('source', pin.sourceId)
    }
    return next
  })
  checkHistory(mapped)
  return mapped
}

// The caller publishes the remapped authors and evidence in the same restore
// transaction. No live operation receipts or model associations are recreated.
export async function publishRejections(db: PoolClient, rows: readonly BackupRejection[], signal: AbortSignal) {
  signal.throwIfAborted()
  checkHistory(rows)
  for (const row of rows) {
    await db.query(`INSERT INTO review_rejections
      (space_id,id,job_id,suggestion_id,basis,author_id,operation_id,reason,committed_at)
      VALUES(current_space(),$1,NULL,NULL,$2,$3,$4,$5,$6)`,
    [row.rejectionId, row.basis, row.authorId, row.operationId, row.reason, row.committedAt])
    signal.throwIfAborted()
    const undo = row.reversal
    if (undo) {
      await db.query(`INSERT INTO review_rejection_undos
        (space_id,rejection_id,author_id,operation_id,reason,committed_at)
        VALUES(current_space(),$1,$2,$3,$4,$5)`,
      [row.rejectionId, undo.authorId, undo.operationId, undo.reason, undo.committedAt])
      signal.throwIfAborted()
    }
  }
}
