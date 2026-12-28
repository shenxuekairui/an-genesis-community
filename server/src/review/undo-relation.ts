import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { relationAdoption, relationshipEdit } from '../../../contracts/review-relation.ts'
import { workflowReceipt, type EditWorkflow, type WorkflowReceipt } from '../../../contracts/workflows.ts'
import { command, invalid, read, stale, type Context } from '../records/store.ts'
import { patch, read as workflow } from '../workflows/store.ts'

const closed = { additionalProperties: false }
const input = T.Object({ saved: workflowReceipt, suggestionId: id }, closed)
const result = T.Object({ saved: workflowReceipt, childOperationId: id }, closed)
const proof = T.Object({
  scopeHash: T.String({ pattern: '^[0-9a-f]{64}$' }), decision: relationAdoption.properties.decision,
}, closed)
type Undo = Static<typeof input>

// A matching edge or even an identical manual PATCH is not proof of adoption.
// Follow the immutable K5 operation back to this specific human confirmation.
// Model availability, retry state and today's suggestion list are irrelevant.
async function inverse(ctx: Context, route: string, body: Undo) {
  const { saved: { workflowId, version }, suggestionId } = body
  const adopted = await workflow(ctx.db, workflowId, version)
  if (version < 2) throw stale()
  const { rows } = await ctx.db.query<{ confirmation: unknown, edit: unknown }>(`
    SELECT a.payload AS confirmation,c.payload AS edit FROM workflow_versions v
    JOIN operations c USING(space_id,operation_id)
    JOIN operations a ON a.space_id=v.space_id AND a.route=$4
      AND a.result=jsonb_build_object('saved',$5::jsonb,'childOperationId',v.operation_id)
    WHERE v.space_id=current_space() AND v.workflow_id=$1 AND v.version=$2 AND v.author_id=$3
      AND c.route=$6 AND c.result=$5::jsonb`,
  [workflowId, version, ctx.actor.id, route, body.saved, 'PATCH /workflows/' + workflowId])
  const row = rows[0]
  if (!row || rows.length !== 1 || !Check(proof, row.confirmation)) throw stale()
  const { decision } = row.confirmation
  if (decision.suggestionId !== suggestionId) throw stale()
  const before = await workflow(ctx.db, workflowId, version - 1)
  const change = relationshipEdit(before, decision)
  if (!change || !same(change, row.edit) || !same(adopted, { ...before, ...change.changes, version })) throw stale()
  await read(ctx.db, decision.target.recordId, decision.target.version)
  const { question, title, steps, gaps, todos } = before
  // Once introduced, the versioned graph cannot be dropped. A legacy workflow
  // with no graph had no edges or roles, so retain one empty row per step.
  const graph = before.graph ?? steps.map(() => ({ dependsOn: [] }))
  return { baseVersion: version, changes: { question, title, steps, gaps, todos, graph } }
}

// Called under the same account lock, RLS and transaction as relation adoption.
export async function undoRelation(ctx: Context, jobId: string, body: Undo,
  sessionDeadline: number): Promise<WorkflowReceipt> {
  if (!Check(id, ctx.operation) || !Check(id, jobId) || !Check(input, body)) throw invalid()
  const { workflowId, version } = body.saved
  const route = 'POST /api/v1/ai/jobs/' + jobId + '/relation'
  const patchRoute = 'PATCH /workflows/' + workflowId
  let edit: EditWorkflow | undefined
  const receipt = await command(ctx, route + '/undo', body, async () => {
    const head = await workflow(ctx.db, workflowId)
    if (head.version !== version || version >= 2147483647) throw stale()
    const change = await inverse(ctx, route, body)
    edit = change
    const child = { ...ctx, operation: randomUUID() }
    const saved = await command(child, patchRoute, change, () => patch(child, workflowId, change))
    return { saved, childOperationId: child.operation }
  })
  if (!Check(result, receipt) || receipt.saved.workflowId !== workflowId || receipt.saved.version !== version + 1) {
    throw stale()
  }
  // A replay can follow later edits. Check this exact compensation, never
  // apply the inverse again and never report the newer head as our receipt.
  edit ??= await inverse(ctx, route, body)
  const { rowCount } = await ctx.db.query(`SELECT 1 FROM workflow_versions v
    JOIN operations c USING(space_id,operation_id)
    WHERE v.space_id=current_space() AND v.workflow_id=$1 AND v.version=$2 AND v.operation_id=$3
      AND v.author_id=$4 AND c.route=$5 AND c.payload=$6::jsonb AND c.result=$7::jsonb`,
  [workflowId, receipt.saved.version, receipt.childOperationId, ctx.actor.id, patchRoute, edit, receipt.saved])
  if (rowCount !== 1 || performance.now() >= sessionDeadline) throw stale()
  return receipt.saved
}
