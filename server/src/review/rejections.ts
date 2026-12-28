import { createHash } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import {
  isRejectionReceipt, type RejectSuggestion, type RejectionHistory, type RejectionQuery,
  type RejectionReceipt, type UndoRejection,
} from '../../../contracts/review-rejections.ts'
import { scopeHash } from '../jobs/model-store.ts'
import { Failure } from '../identity/service.ts'
import { hasRejections } from '../records/rejection-dependencies.ts'
import { command, invalid, missing, stale, type Context } from '../records/store.ts'
import type { adoptField } from './adopt.ts'

function hash(reason: string) {
  return createHash('sha256').update(reason).digest('hex')
}

// Writers hold the account lock. Apply this to the selected ids only, after
// checking the operation key. Removing candidates from C04 would also change
// competition and could make other suggestions look safer than they are.
export async function requireAvailable(db: PoolClient, job: string, candidates: string[]) {
  // 029 only rolls back with no decisions. Existing adoption paths then
  // retain the same behavior as before this table existed.
  if (!await hasRejections(db)) return
  const active = await db.query(`SELECT 1 FROM review_rejections r
    WHERE r.space_id=current_space() AND job_id=$1 AND suggestion_id=ANY($2::uuid[])
      AND NOT EXISTS (SELECT FROM review_rejection_undos u
        WHERE (u.space_id,u.rejection_id)=(r.space_id,r.id)) LIMIT 1`, [job, candidates])
  if (active.rowCount) throw stale()
}

// Even a no-op field acceptance is a decision. A relationship adoption
// changes the workflow, not the record targeted by the preview.
async function requireUndecided(db: PoolClient, base: string, candidate: string) {
  const prior = await db.query(`SELECT 1 FROM operations a
    WHERE a.space_id=current_space() AND (
      (a.route IN ($1 || '/adopt',$1 || '/correct') AND a.payload->>'suggestionId'=$2)
      OR (a.route=$1 || '/adopt-batch' AND a.payload->'choices' @>
        jsonb_build_array(jsonb_build_object('suggestionId',$2::text)))
      OR (a.route=$1 || '/relation' AND a.payload#>>'{decision,suggestionId}'=$2
        AND NOT EXISTS (SELECT FROM operations u
          WHERE u.space_id=a.space_id AND u.route=$1 || '/relation/undo'
            AND u.payload->>'suggestionId'=$2 AND u.payload->'saved'=a.result->'saved'))
    ) LIMIT 1`, [base, candidate])
  if (prior.rowCount) throw stale()
}

// The predicate runs before pagination and covers historical revision pins.
// A hidden source or target must not leak through a reason or a cursor.
const visible = `FROM review_rejections r
  LEFT JOIN review_rejection_undos u ON (u.space_id,u.rejection_id)=(r.space_id,r.id)
  WHERE r.space_id=current_space() AND NOT EXISTS (
    SELECT FROM jsonb_array_elements(r.basis->'sourceRefs') s
    WHERE NOT EXISTS (SELECT FROM source_versions v WHERE v.space_id=r.space_id
      AND v.source_id=(s->>'sourceId')::uuid AND v.version=(s->>'version')::int
      AND NOT is_trashed('source',v.source_id))
  ) AND (r.basis->'targetRef'='null'::jsonb OR EXISTS (
    SELECT FROM revisions v WHERE v.space_id=r.space_id
      AND v.record_id=(r.basis#>>'{targetRef,recordId}')::uuid AND v.version=(r.basis#>>'{targetRef,version}')::int
      AND NOT is_trashed('record',v.record_id)
  ))`
const select = `SELECT r.id AS "rejectionId", r.basis, r.reason, r.committed_at AS stamp,
    r.job_id AS job, r.suggestion_id AS suggestion, u.reason AS undo, u.committed_at AS reversed
  ${visible}`
type Row = Omit<RejectionReceipt, 'recordedAt' | 'origin' | 'reversal'> & {
  job: string | null, suggestion: string | null, stamp: Date, undo: string | null, reversed: Date | null,
}
function project({ rejectionId, basis, reason, job, suggestion, stamp, undo, reversed }: Row): RejectionReceipt {
  const receipt = {
    rejectionId, basis, reason, recordedAt: stamp.toISOString(),
    origin: job === null ? null : { jobId: job, suggestionId: suggestion },
    reversal: reversed === null ? null : { reason: undo, recordedAt: reversed.toISOString() },
  }
  if (!isRejectionReceipt(receipt)) throw stale()
  return receipt
}

async function lookup(db: PoolClient, key: string) {
  const { rows: [row] } = await db.query<Row>(select + ' AND r.id=$1', [key])
  if (!row) throw missing()
  return project(row)
}

export async function history(db: PoolClient, { before }: RejectionQuery): Promise<RejectionHistory> {
  if (!await hasRejections(db)) throw new Failure(503, 'TEMPORARY_FAILURE')
  // Compare the original microseconds in SQL. API stamps are milliseconds.
  if (before) await lookup(db, before)
  const { rows } = await db.query<Row>(select + `
    AND ($1::uuid IS NULL OR (r.committed_at,r.id)<(
      SELECT a.committed_at,a.id FROM review_rejections a WHERE a.space_id=r.space_id AND a.id=$1))
    ORDER BY r.committed_at DESC,r.id DESC LIMIT 21`, [before ?? null])
  const items = rows.slice(0, 20).map(project)
  return { items, next: rows.length > 20 ? items[19]!.rejectionId : null }
}

export async function reject(ctx: Context, job: string, { scope, decision }: RejectSuggestion,
  recheck: Parameters<typeof adoptField>[3], sessionDeadline: number) {
  const { db, actor, operation } = ctx
  const { suggestionId, reason } = decision
  if (!await hasRejections(db)) throw new Failure(503, 'TEMPORARY_FAILURE')
  const base = 'POST /api/v1/ai/jobs/' + job
  const proof = { scopeHash: scopeHash(scope), suggestionId, reasonHash: hash(reason) }
  let deadline: AbortSignal | undefined
  const result = await command(ctx, base + '/reject', proof, async () => {
    const { suggestions, signal } = await recheck()
    deadline = signal
    const item = suggestions.suggestions.find(row => row.id === suggestionId)
    if (!item) throw invalid()
    await requireUndecided(db, base, suggestionId)
    const basis = { sourceRefs: item.sourceRefs, targetRef: item.targetRef ?? null }
    // A restore from a faster clock can leave future pins. Use the same
    // microsecond precision as K7, without inventing a later decision time.
    const { rows: [row] } = await db.query<{ id: string }>(`INSERT INTO review_rejections
      (space_id,job_id,suggestion_id,basis,reason,author_id,operation_id)
      SELECT current_space(),$1,$2,$3::jsonb,$4,$5,$6
      WHERE NOT EXISTS (
        SELECT FROM jsonb_array_elements($3::jsonb->'sourceRefs') s
        WHERE NOT EXISTS (SELECT FROM source_versions v WHERE v.space_id=current_space()
          AND v.source_id=(s->>'sourceId')::uuid AND v.version=(s->>'version')::int
          AND v.created_at<=statement_timestamp())
      ) AND ($3::jsonb->'targetRef'='null'::jsonb OR EXISTS (
        SELECT FROM revisions v WHERE v.space_id=current_space()
          AND v.record_id=($3::jsonb#>>'{targetRef,recordId}')::uuid
          AND v.version=($3::jsonb#>>'{targetRef,version}')::int AND v.created_at<=statement_timestamp()
      )) RETURNING id`,
    [job, suggestionId, basis, reason, actor.id, operation])
    if (!row) throw stale()
    return { rejectionId: row.id }
  })
  if (!('rejectionId' in result) || !Check(id, result.rejectionId)) throw stale()
  const receipt = await lookup(db, result.rejectionId)
  if (receipt.origin?.jobId !== job || receipt.origin.suggestionId !== suggestionId || receipt.reason !== reason ||
      receipt.reversal || deadline?.aborted || performance.now() >= sessionDeadline) throw stale()
  return receipt
}

export async function reverse(ctx: Context, key: string, { reason }: UndoRejection, sessionDeadline: number) {
  const { db, actor, operation } = ctx
  if (!await hasRejections(db)) throw new Failure(503, 'TEMPORARY_FAILURE')
  const route = 'POST /api/v1/review/rejections/' + key + '/undo'
  const result = await command(ctx, route, { reasonHash: hash(reason) }, async () => {
    if ((await lookup(db, key)).reversal) throw stale()
    const undo = await db.query(`INSERT INTO review_rejection_undos
      (space_id,rejection_id,reason,author_id,operation_id)
      SELECT space_id,id,$2,$3,$4 FROM review_rejections
      WHERE space_id=current_space() AND id=$1 AND committed_at<=statement_timestamp()`,
    [key, reason, actor.id, operation])
    if (undo.rowCount !== 1) throw stale()
    return { rejectionId: key }
  })
  if (!('rejectionId' in result) || result.rejectionId !== key) throw stale()
  const receipt = await lookup(db, key)
  if (receipt.reversal?.reason !== reason || performance.now() >= sessionDeadline) throw stale()
  return receipt
}
