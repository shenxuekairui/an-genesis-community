import { randomUUID } from 'node:crypto'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { restoreStartRequest } from '../../../contracts/recovery.ts'
import { hasReportHistory } from '../records/report-dependencies.ts'
import { hasRejections } from '../records/rejection-dependencies.ts'

type Actor = { id: string, spaceId: string, sessionId: string }
const closed = { additionalProperties: false }
const receipt = T.Object({
  id, bytes: T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  sha256: T.String({ pattern: '^[a-f0-9]{64}$' }),
}, closed)
type Receipt = Static<typeof receipt>

function missing(): never { throw new Error('RESTORE_VALIDATION_MISSING') }

export async function requireEmptyTarget(db: PoolClient, except: readonly string[] = []) {
  const reports = await hasReportHistory(db) ? 'OR EXISTS(SELECT FROM report_baselines)' : ''
  const rejections = await hasRejections(db) ? 'OR EXISTS(SELECT FROM review_rejections)' : ''
  const { rows: [target] } = await db.query<{ id: string, busy: boolean }>(`SELECT current_space() AS id,
    EXISTS(SELECT FROM sources) OR EXISTS(SELECT FROM records) OR EXISTS(SELECT FROM folders)
    OR EXISTS(SELECT FROM trash_entries) OR EXISTS(SELECT FROM workflow_versions)
    OR EXISTS(SELECT FROM field_versions) OR EXISTS(SELECT FROM template_versions)
    OR EXISTS(SELECT FROM batch_groups) OR EXISTS(SELECT FROM batch_rows)
    ${reports}
    ${rejections}
    OR EXISTS(SELECT FROM sample_events) OR EXISTS(SELECT FROM model_jobs) OR EXISTS(
      SELECT FROM operations o WHERE route NOT IN ('PATCH /preferences', 'POST /restores/validate')
        AND NOT (route='POST /backups' AND EXISTS(
          SELECT FROM private_backups b WHERE b.space_id=o.space_id AND b.operation_id=o.operation_id)))
    OR EXISTS(SELECT FROM space_authors WHERE account_id IS NULL AND id<>ALL($1::uuid[])) AS busy`, [except])
  if (!target?.id || target.busy) throw new Error('RESTORE_TARGET_NOT_EMPTY')
  return target.id
}

// Only the server supplies the measured receipt. Both calls run in the
// authenticated account lock with business RLS; neither commits on its own.
export async function issueValidation(db: PoolClient, actor: Actor, measured: Receipt) {
  if (!Check(receipt, measured)) throw new Error('INVALID_PRIVATE_COPY')
  const { id, bytes, sha256 } = measured
  await requireEmptyTarget(db)
  await db.query('DELETE FROM restore_validations WHERE space_id=current_space() AND expires_at<=statement_timestamp()')
  const validationId = randomUUID()
  const { rows: [row] } = await db.query<{ expires_at: Date }>(`INSERT INTO restore_validations
    (space_id,actor_id,session_id,validation_id,package_id,bytes,sha256)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING expires_at`,
  [actor.spaceId, actor.id, actor.sessionId, validationId, id, bytes, sha256])
  return { validationId, expiresAt: row!.expires_at.toISOString() }
}

export async function claimValidation(db: PoolClient, actor: Actor, input: unknown): Promise<Receipt> {
  if (!Check(restoreStartRequest, input)) throw new Error('INVALID_RESTORE_REQUEST')
  const { rows: [row] } = await db.query<Receipt>(`UPDATE restore_validations SET consumed_at=statement_timestamp()
    WHERE space_id=$1 AND actor_id=$2 AND session_id=$3 AND validation_id=$4
      AND consumed_at IS NULL AND expires_at>statement_timestamp()
    RETURNING package_id AS id, bytes::float8 AS bytes, sha256`,
  [actor.spaceId, actor.id, actor.sessionId, input.validationId])
  if (!row) missing()
  await requireEmptyTarget(db)
  return row
}
