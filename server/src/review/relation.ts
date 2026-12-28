import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { ModelJob } from '../../../contracts/model-job.ts'
import type { ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { relationshipEdit, type RelationAdoption } from '../../../contracts/review-relation.ts'
import { workflowReceipt } from '../../../contracts/workflows.ts'
import { Failure } from '../identity/service.ts'
import { scopeHash } from '../jobs/model-store.ts'
import { command, invalid, read, stale, type Context } from '../records/store.ts'
import { patch, read as workflow } from '../workflows/store.ts'

type Recheck = () => Promise<{ receipt: ModelJob, suggestions: ModelSuggestions, signal: AbortSignal }>

// The receipt carries no model transcript or context. The ordinary K5 child
// carries the human reason, original record pin and approved dependency.
export async function adoptRelation(ctx: Context, jobId: string, body: RelationAdoption,
  recheck: Recheck, sessionDeadline: number) {
  const { scope, decision } = body
  const { workflow: { workflowId, version }, target, suggestionId } = decision
  const proof = { scopeHash: scopeHash(scope), decision }
  let deadline: AbortSignal | undefined
  const route = 'POST /api/v1/ai/jobs/' + jobId + '/relation'
  const result = await command(ctx, route, proof, async () => {
    const { receipt, suggestions, signal } = await recheck()
    deadline = signal
    if (receipt.jobId !== jobId || receipt.status !== 'succeeded' || receipt.modelId !== scope.modelId) throw stale()
    const item = suggestions.suggestions.find(row => row.id === suggestionId)
    if (!item || item.uncertain || !item.value?.trim() || item.role !== 'relationship' ||
        (item.targetRef && !isDeepStrictEqual(item.targetRef, target))) throw invalid()
    const record = await read(ctx.db, target.recordId)
    if (record.version !== target.version || record.mergedInto !== null) throw stale()
    if (!item.sourceRefs.length || !item.sourceRefs.every(ref => record.sourceRefs.some(link => isDeepStrictEqual(ref, link)))) {
      throw new Failure(409, 'REVIEW_LINK_REQUIRED')
    }
    const current = await workflow(ctx.db, workflowId)
    if (current.version !== version) throw stale()
    const change = relationshipEdit(current, decision)
    if (!change) throw invalid()
    const child = { ...ctx, operation: randomUUID() }
    const saved = await command(child, 'PATCH /workflows/' + workflowId, change,
      () => patch(child, workflowId, change))
    return { saved, childOperationId: child.operation }
  })
  if (!('saved' in result) || !Check(workflowReceipt, result.saved) || result.saved.workflowId !== workflowId ||
      result.saved.version !== version + 1 || !('childOperationId' in result) || !Check(id, result.childOperationId)) throw stale()
  const visible = await read(ctx.db, target.recordId, target.version)
  const { rowCount } = await ctx.db.query(`SELECT 1 FROM workflow_versions
    WHERE space_id=current_space() AND workflow_id=$1 AND version=$2 AND operation_id=$3`,
  [workflowId, result.saved.version, result.childOperationId])
  if (visible.version !== target.version || rowCount !== 1 || deadline?.aborted ||
      performance.now() >= sessionDeadline) throw stale()
  return result.saved
}
