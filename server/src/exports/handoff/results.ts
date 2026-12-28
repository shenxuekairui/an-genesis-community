import { createHash } from 'node:crypto'
import { Check, Equal } from '@sinclair/typebox/value'
import {
  handoffResult, handoffSelection, type HandoffBuildRequest, type HandoffResult,
} from '../../../../contracts/handoff-export.ts'
import type { WorkflowReceipt } from '../../../../contracts/workflows.ts'
import { Failure } from '../../identity/service.ts'
import { command, missing, stale, type Access, type Context } from '../../records/store.ts'
import { readHandoffInput } from './lineage.ts'
import type { handoffPreviews } from './previews.ts'
import { buildSelectedHandoff, readHandoffChoices } from './selection.ts'

type Cache = ReturnType<typeof handoffPreviews>
type Row = Omit<HandoffResult, 'generatedAt'> & { generatedAt: Date }
const columns = 'snapshot_id AS "snapshotId", generated_at AS "generatedAt", bytes, sha256, missing'
const visible = 'space_id=current_space() AND actor_id=$1 AND expires_at>statement_timestamp()'

function publicResult(row: Row): HandoffResult {
  const { snapshotId, generatedAt, bytes, sha256, missing: count } = row
  const result = { snapshotId, generatedAt: generatedAt.toISOString(), bytes, sha256, missing: count }
  if (!Check(handoffResult, result)) throw missing()
  return result
}

export async function history(ctx: Access, target: WorkflowReceipt, signal: AbortSignal) {
  // Even a list of sizes is private. Never reveal an inaccessible revision.
  await readHandoffChoices(ctx, target, signal)
  const { rows } = await ctx.db.query<Row>(`SELECT ${columns} FROM handoff_exports
    WHERE ${visible} AND workflow_id=$2 AND version=$3 ORDER BY created_at DESC,snapshot_id DESC`,
  [ctx.actor.id, target.workflowId, target.version])
  return { items: rows.map(publicResult) }
}

async function authorize(ctx: Access, snapshotId: string, signal: AbortSignal) {
  const { rows: [row] } = await ctx.db.query<Row & { selection: unknown, lineage: string, operation: string }>(
    `SELECT ${columns},selection,lineage,operation_id AS operation FROM handoff_exports
    WHERE ${visible} AND snapshot_id=$2`, [ctx.actor.id, snapshotId])
  if (!row || !Check(handoffSelection, row.selection)) throw missing()
  signal.throwIfAborted()
  // Re-resolve all authorized version pins, including measurements and
  // analyses. No grant is reused and the stored ZIP is never rebuilt.
  const { input, bindings } = await readHandoffInput(ctx, row.selection)
  const digest = createHash('sha256').update(JSON.stringify([bindings(), input])).digest('hex')
  if (digest !== row.lineage) throw missing()
  return { result: publicResult(row), operation: row.operation }
}

export async function confirm(ctx: Context, body: HandoffBuildRequest, cache: Cache, signal: AbortSignal) {
  const { db, actor, operation } = ctx
  // The receipt retains no file content, display names, or copy of the selection.
  // Store the canonical request digest so reordering JSON keys remains harmless.
  const { rows: [fingerprint] } = await db.query<{ digest: string }>(
    "SELECT encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex') AS digest", [body])
  if (!fingerprint) throw stale()
  let created = false
  const saved = await command(ctx, 'POST /api/v1/handoffs', fingerprint, async () => {
    const seal = cache.recall(actor, operation, body)
    await db.query('DELETE FROM handoff_exports WHERE space_id=current_space() AND expires_at<=statement_timestamp()')
    const { rows: [usage] } = await db.query(`SELECT count(*) AS total,coalesce(sum(bytes),0) AS used
      FROM handoff_exports WHERE space_id=current_space()`)
    if (Number(usage.total) >= 32) throw new Failure(507, 'QUOTA_EXCEEDED')
    const archive = await buildSelectedHandoff(ctx, body, seal, signal).catch(error => {
      // The original key and exact choices have been authenticated. Give
      // the same actionable error for loss before and during the file read.
      if (error instanceof Failure && error.message === 'STALE_PREVIEW' && error.details &&
          'missing' in error.details && Array.isArray(error.details.missing)) {
        throw new Failure(409, 'ATTACHMENT_MISSING', { missing: error.details.missing })
      }
      throw error
    })
    const { snapshotId, generatedAt, bytes, sha256, missing: count, lineage, zip } = archive
    if (Number(usage.used) + bytes > 256 * 1024 * 1024) throw new Failure(507, 'QUOTA_EXCEEDED')
    const { workflowId, version } = body.selection
    await db.query(`INSERT INTO handoff_exports
      (space_id,actor_id,snapshot_id,operation_id,workflow_id,version,selection,lineage,generated_at,missing,content,sha256)
      VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [actor.id, snapshotId, operation, workflowId, version, body.selection, lineage, generatedAt, count, zip, sha256])
    created = true
    return { snapshotId, generatedAt, bytes, sha256, missing: count }
  })
  if (!Check(handoffResult, saved)) throw stale()
  if (!created) {
    const row = await authorize(ctx, saved.snapshotId, signal)
    if (operation !== row.operation || !Equal(row.result, saved)) throw stale()
  }
  return saved
}

export async function download(ctx: Access, snapshotId: string, signal: AbortSignal) {
  const { result } = await authorize(ctx, snapshotId, signal)
  signal.throwIfAborted()
  const { rows: [row] } = await ctx.db.query<{ content: Buffer }>(
    `SELECT content FROM handoff_exports WHERE ${visible} AND snapshot_id=$2`, [ctx.actor.id, snapshotId])
  if (!row || row.content.length !== result.bytes ||
      createHash('sha256').update(row.content).digest('hex') !== result.sha256) throw missing()
  return row.content
}
