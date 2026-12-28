import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  isWorkflowDetail, type CreateWorkflow, type EditWorkflow, type WorkflowDetail, type WorkflowReceipt,
} from '../../../contracts/workflows.ts'
import { Failure } from '../identity/service.ts'
import { invalid, missing, type Context } from '../records/store.ts'
import { preservesAttempts, processStepFields } from '../../../contracts/workflow-graph.ts'
import type { MethodBinding } from '../../../contracts/workflow-method.ts'

async function stored(db: PoolClient, id: string, version?: number) {
  const { rows: [row] } = await db.query<{ snapshot: unknown, version: number, committedAt: string }>(
    `SELECT snapshot, version, to_char(committed_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt"
    FROM workflow_versions WHERE space_id=current_space() AND workflow_id=$1
      AND ($2::integer IS NULL OR version=$2) ORDER BY version DESC LIMIT 1`, [id, version ?? null])
  if (!row) throw missing()
  if (!isWorkflowDetail(row.snapshot) || row.snapshot.workflowId !== id || row.snapshot.version !== row.version) {
    throw new Error('INVALID_WORKFLOW_SNAPSHOT')
  }
  return { detail: row.snapshot, committedAt: row.committedAt }
}

export async function read(db: PoolClient, id: string, version?: number) {
  return (await stored(db, id, version)).detail
}

// The process projection is shared by the on-screen timeline and pinned Markdown.
// Keep the authored action unchanged in /workflows/:id and every stored revision.
export async function revision(db: PoolClient, id: string, version?: number) {
  const row = await stored(db, id, version)
  const flow = row.detail
  if (flow.graph && flow.method?.kind !== 'template') {
    // Only the display text crosses into the process renderer. Its decorated
    // steps must never be mistaken for the exact blank method snapshot.
    const { method: _, ...display } = flow
    const steps = flow.steps.map((step, i) => ({ ...step, ...processStepFields(flow, i) }))
    return { detail: { ...display, steps }, committedAt: row.committedAt }
  }
  return row
}

async function append(ctx: Context, receipt: WorkflowReceipt, code: string, input: CreateWorkflow, method?: MethodBinding) {
  const snapshot: WorkflowDetail = {
    ...receipt, ...input, code, title: input.title ?? input.question,
    gaps: input.gaps ?? [], todos: input.todos ?? [], ...(method ? { method } : {}),
  }
  if (!isWorkflowDetail(snapshot)) throw invalid()
  // One set lookup under RLS, even if multiple steps cite the same revision.
  // Missing versions and another account's versions have the same response.
  const pins = snapshot.steps.flatMap(step => step.recordRefs)
  if (pins.length) {
    const { rowCount } = await ctx.db.query(`SELECT 1
      FROM jsonb_to_recordset($1::jsonb) AS p("recordId" uuid, version integer)
      WHERE NOT EXISTS (SELECT 1 FROM revisions r WHERE r.space_id=current_space()
        AND r.record_id=p."recordId" AND r.version=p.version AND NOT is_trashed('record',r.record_id)
        AND NOT EXISTS (SELECT FROM record_sources s WHERE s.space_id=r.space_id
          AND s.revision_id=r.id AND is_trashed('source',s.source_id))
        AND NOT EXISTS (SELECT FROM jsonb_array_elements(r.snapshot->'events') e,
          LATERAL jsonb_array_elements(e->'sourceRefs') pin
          WHERE is_trashed('source',(pin->>'sourceId')::uuid))) LIMIT 1`, [JSON.stringify(pins)])
    if (rowCount) throw missing()
  }
  await ctx.db.query(`INSERT INTO workflow_versions
    (space_id,workflow_id,version,code,author_id,operation_id,snapshot)
    VALUES (current_space(),$1,$2,$3,$4,$5,$6)`,
  [receipt.workflowId, receipt.version, code, ctx.actor.id, ctx.operation, snapshot])
  return receipt
}

// As for K3, authorized() holds the user row for this space for the full
// transaction, including the operation receipt. Numbers are private to it.
export async function create(ctx: Context, input: CreateWorkflow, method?: MethodBinding) {
  const { rows: [row] } = await ctx.db.query(`SELECT coalesce(max(substr(code,4)::bigint),0)+1 AS next
    FROM workflow_versions WHERE space_id=current_space() AND version=1`)
  // Imported codes may already include the highest 12-digit number.
  let next = row.next as string
  if (next.length > 12) {
    const { rows: [gap] } = await ctx.db.query(`WITH used AS (
        SELECT code FROM workflow_versions WHERE space_id=current_space() AND version=1
      ), candidates AS (SELECT generate_series(1,(SELECT count(*)+1 FROM used)) AS n)
      SELECT n FROM candidates WHERE NOT EXISTS (SELECT 1 FROM used WHERE code='WF-' || n)
      ORDER BY n LIMIT 1`)
    next = gap.n
  }
  return append(ctx, { workflowId: randomUUID(), version: 1 }, 'WF-' + next, input, method)
}

export async function patch(ctx: Context, id: string, input: EditWorkflow, revision?: MethodBinding) {
  const current = await read(ctx.db, id)
  if (current.version !== input.baseVersion) {
    throw new Failure(409, 'VERSION_CONFLICT', {
      targetId: id, baseVersion: input.baseVersion, currentVersion: current.version, current,
      base: input.baseVersion < current.version ? await read(ctx.db, id, input.baseVersion) : null,
      actions: ['compare', 'merge', 'save-as'],
    })
  }
  if ((current.method?.kind === 'template') !== (revision?.kind === 'template') ||
      !preservesAttempts(current, input.changes)) throw invalid()
  return append(ctx, { workflowId: id, version: current.version + 1 }, current.code, input.changes,
    revision ?? current.method)
}
