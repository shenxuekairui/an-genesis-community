import { createHash, randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import type { ModelJob } from '../../../contracts/model-job.ts'
import { selectionKey, type PreviewRequest } from '../../../contracts/model-preview.ts'
import { modelSuggestions, type ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import {
  isReportProsePlan, isReportProseRequest, type ReportProsePlan, type ReportProseRequest,
} from '../../../contracts/report-prose.ts'
import type { Attempt } from '../ai/attempt.ts'
import type { ProseAttempt } from '../ai/prose-attempt.ts'
import { Failure } from '../identity/service.ts'
import { modelElapsedMsSql } from './model-time.ts'

type Stored<Suggestions = ModelSuggestions | null> = {
  receipt: ModelJob, scopeHash: string, sourceRefs: PreviewRequest['sourceRefs'],
  targetVersions: PreviewRequest['targetVersions'], suggestions: Suggestions,
}
type StoredProse = { purpose: 'prose', parts: ReportProsePlan['parts'] }
export const invalid = () => new Failure(400, 'INVALID_INPUT')
export const conflict = () => new Failure(409, 'VERSION_CONFLICT')

// The context is not part of the persistent job record. A retry must supply
// the very same selections, targets, model and context in a fresh preview.
export function scopeHash(scope: PreviewRequest) {
  return createHash('sha256').update(JSON.stringify([scope.modelId, scope.context,
    scope.sourceRefs.map(selectionKey), scope.targetVersions.map(t => [t.recordId, t.version])])).digest('hex')
}

// A separate domain keeps the existing material hashes stable. Only the
// digest binds the saved edition and ordered offsets, never the passage.
export function proseScopeHash({ modelId, selection }: ReportProseRequest) {
  const { reportId, version, ranges } = selection
  return createHash('sha256').update('report-prose:v1\0').update(JSON.stringify([
    modelId, reportId, version, ranges.map(({ start, end }) => [start, end]),
  ])).digest('hex')
}

export async function expire(db: PoolClient) {
  // A restart must never automatically re-dispatch a possibly delivered job.
  await db.query(`UPDATE model_jobs SET status='failed',failure='timeout',elapsed_ms=${modelElapsedMsSql}
    WHERE status='running' AND deadline<=statement_timestamp()`)
}

async function readJob(db: PoolClient, id: string) {
  const { rows: [row] } = await db.query<Stored<unknown>>(`SELECT
    jsonb_build_object('jobId',id,'modelId',model_id,'status',status,'failure',failure,'elapsedMs',
      CASE WHEN status='running' THEN ${modelElapsedMsSql} ELSE elapsed_ms END)
    || CASE WHEN retry_of IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('retryOf',retry_of) END AS receipt,
    scope_hash AS "scopeHash",source_refs AS "sourceRefs",target_versions AS "targetVersions",suggestions
    FROM model_jobs WHERE id=$1`, [id])
  return row
}

export async function load(db: PoolClient, id: string): Promise<Stored> {
  const row = await readJob(db, id)
  if (!row) throw new Failure(404, 'NOT_FOUND')
  // Receipt polling, cancellation and replay work for both purposes. Only
  // ordinary jobs with selected materials can expose ordinary suggestions.
  const suggestions = row.sourceRefs.length > 0 && Check(modelSuggestions, row.suggestions) ? row.suggestions : null
  return { ...row, suggestions }
}

export async function loadProsePlan(db: PoolClient, id: string, scope: ReportProseRequest): Promise<ReportProsePlan> {
  if (!isReportProseRequest(scope)) throw conflict()
  const digest = proseScopeHash(scope)
  const modelId = scope.modelId
  const count = scope.selection.ranges.length
  const row = await readJob(db, id)
  if (!row || row.receipt.jobId !== id || row.receipt.status !== 'succeeded' || row.receipt.failure !== null ||
      row.receipt.modelId !== modelId || row.receipt.retryOf !== undefined || row.scopeHash !== digest ||
      !Array.isArray(row.sourceRefs) || row.sourceRefs.length ||
      !Array.isArray(row.targetVersions) || row.targetVersions.length) throw conflict()
  const value = row.suggestions
  if (!value || typeof value !== 'object' || !('purpose' in value)) throw conflict()
  const { purpose, ...plan } = value
  if (purpose !== 'prose' || !isReportProsePlan(plan, count)) throw conflict()
  return plan
}

export async function replay(db: PoolClient, key: string, route: string, payload: object) {
  const { rows: [prior] } = await db.query(`SELECT route=$2 AND payload=$3::jsonb AS same,
    result->>'jobId' AS id FROM operations WHERE operation_id=$1`, [key, route, payload])
  if (!prior) return null
  if (!prior.same) throw new Failure(409, 'OPERATION_REUSED')
  return (await load(db, prior.id)).receipt
}

export async function remember(db: PoolClient, key: string, route: string, payload: object, jobId: string) {
  await db.query('INSERT INTO operations VALUES(current_space(),$1,$2,$3,$4)', [key, route, payload, { jobId }])
}

export async function reserve(db: PoolClient, sessionId: string, scope: PreviewRequest,
  retryOf: string | undefined, timeoutMs: number, limit: number) {
  // A materials ticket must contain at least one selected source. Keep the
  // empty pair of arrays exclusive to prose even before a job has a result.
  if (!scope.sourceRefs.length) throw invalid()
  const digest = scopeHash(scope)
  if (retryOf) {
    const parent = await load(db, retryOf)
    if (!parent.sourceRefs.length || parent.scopeHash !== digest) throw invalid()
    if (!['failed', 'cancelled'].includes(parent.receipt.status) ||
        (await db.query('SELECT 1 FROM model_jobs WHERE retry_of=$1', [retryOf])).rowCount) throw conflict()
  }
  return insertJob(db, sessionId, scope, digest, retryOf, timeoutMs, limit)
}

export async function reserveProse(db: PoolClient, sessionId: string, scope: ReportProseRequest,
  timeoutMs: number, limit: number) {
  if (!isReportProseRequest(scope)) throw invalid()
  return insertJob(db, sessionId, { modelId: scope.modelId, sourceRefs: [], targetVersions: [] },
    proseScopeHash(scope), undefined, timeoutMs, limit)
}

async function insertJob(db: PoolClient, sessionId: string, scope: Omit<PreviewRequest, 'context'>,
  digest: string, retryOf: string | undefined, timeoutMs: number, limit: number) {
  // Called under the account lock. Count actual reservations, not status polls,
  // duplicate HTTP deliveries, or denied requests.
  const { rows: [usage] } = await db.query(`SELECT count(*)::int AS used FROM model_jobs
    WHERE started_at>clock_timestamp()-interval '1 minute'`)
  if (usage.used >= limit) throw new Failure(429, 'RATE_LIMITED')
  const id = randomUUID()
  await db.query(`INSERT INTO model_jobs(space_id,id,session_id,model_id,retry_of,scope_hash,
    source_refs,target_versions,started_at,deadline,status)
    VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7,statement_timestamp(),statement_timestamp()+$8::int*interval '1 millisecond','running')`,
  [id, sessionId, scope.modelId, retryOf ?? null, digest, JSON.stringify(scope.sourceRefs),
    JSON.stringify(scope.targetVersions), timeoutMs])
  return id
}

export async function finish(db: PoolClient, id: string, result: Attempt) {
  await settle(db, id, result, 'materials')
}

export async function finishProse(db: PoolClient, id: string, result: ProseAttempt) {
  if (result.status !== 'succeeded') return settle(db, id, result, 'prose')
  // A local review can also hold original and proposed text. Project just
  // the validated layout instructions into fresh objects before binding SQL.
  const parts = result.result?.parts
  if (!Array.isArray(parts) || !isReportProsePlan({ parts }, parts.length)) {
    return settle(db, id, { status: 'failed', failure: 'invalid_response' }, 'prose')
  }
  const layout: StoredProse = { purpose: 'prose', parts: parts.map(({ index, before }) => ({ index, before })) }
  await settle(db, id, { status: 'succeeded', result: layout }, 'prose')
}

async function settle(db: PoolClient, id: string, result: Attempt<ModelSuggestions | StoredProse>,
  purpose: 'materials' | 'prose') {
  // Terminal status and suggestions become observable together. A late adapter
  // can neither undo a committed cancellation nor win against the deadline.
  // Generic cancellation must also work on a running prose reservation.
  const guard = purpose === 'prose' ? " AND source_refs='[]'::jsonb AND target_versions='[]'::jsonb AND retry_of IS NULL" :
    result.status === 'succeeded' ? " AND source_refs<>'[]'::jsonb" : ''
  await db.query(`UPDATE model_jobs SET
    status=CASE WHEN deadline<=statement_timestamp() THEN 'failed' ELSE $2 END,
    elapsed_ms=${modelElapsedMsSql},
    failure=CASE WHEN deadline<=statement_timestamp() THEN 'timeout' ELSE $3 END,
    suggestions=CASE WHEN deadline<=statement_timestamp() THEN NULL ELSE $4::jsonb END
    WHERE id=$1 AND status='running'${guard}`, [id, result.status, result.status === 'failed' ? result.failure : null,
    result.status === 'succeeded' ? result.result : null])
}
