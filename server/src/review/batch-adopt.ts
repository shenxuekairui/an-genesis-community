import { createHash, randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { recordReceipt, type RecordReceipt } from '../../../contracts/records.ts'
import { isBatchAdoption, type BatchAdoption } from '../../../contracts/review-adoption.ts'
import { Failure } from '../identity/service.ts'
import { scopeHash } from '../jobs/model-store.ts'
import { command, invalid, missing, patch, read, stale, type Context } from '../records/store.ts'
import { ReviewError } from './adjudication.ts'
import type { adoptField } from './adopt.ts'
import { loadReviewBatch } from './field-options.ts'
import { FieldPatchError, prepareFieldPatch } from './field-patch.ts'

// As with adoptField, the caller holds the account lock and transaction.
// Only the server's fresh projection can supply values or source pins.
export async function adoptBatch(ctx: Context, jobId: string, body: BatchAdoption,
  recheck: Parameters<typeof adoptField>[3], sessionDeadline: number): Promise<RecordReceipt> {
  if (!Check(id, jobId) || !Check(id, ctx.operation) || !isBatchAdoption(body)) throw invalid()
  const { scope, decision: { choices, reason, confirmed } } = structuredClone(body)
  const pin = scope.targetVersions[0]!
  const proof = { scopeHash: scopeHash(scope), choices,
    reasonHash: createHash('sha256').update(reason).digest('hex'), confirmed }
  const route = 'POST /api/v1/ai/jobs/' + jobId + '/adopt-batch'
  const childRoute = 'PATCH /api/v1/records/' + pin.recordId
  let deadline: AbortSignal | undefined
  const result = await command(ctx, route, proof, async () => {
    // Exact retries must not re-evaluate the now superseded target version.
    const { receipt, suggestions, signal } = await recheck()
    deadline = signal
    if (receipt.jobId !== jobId || signal.aborted) throw stale()
    const { input, target } = await loadReviewBatch(ctx, receipt, scope, suggestions, choices)
    try {
      const { patch: edit, review } = prepareFieldPatch(input, {
        jobId, action: 'accept', reason, choices: choices.map(choice => ({ ...choice, target })),
      })
      if (!edit || review.changes.length !== choices.length || review.changes.some(c => c.before !== null)) throw stale()
      // One ordinary bindings patch preserves K3 undo and K7 revision checks.
      const child = { ...ctx, operation: randomUUID() }
      const record = await command(child, childRoute, edit, () => patch(child, target.recordId, edit))
      return { record, childOperationId: child.operation }
    } catch (error) {
      if (error instanceof FieldPatchError && error.reason === 'LINK_EVIDENCE_FIRST') {
        throw new Failure(409, 'REVIEW_LINK_REQUIRED')
      }
      if (!(error instanceof ReviewError)) throw error
      if (error.code === 'INVALID_INPUT') throw invalid()
      if (error.code === 'NOT_FOUND') throw missing()
      throw stale()
    }
  })
  if (!('record' in result) || !Check(recordReceipt, result.record) ||
      !('childOperationId' in result) || !Check(id, result.childOperationId)) throw stale()
  const { record, childOperationId } = result
  if (record.recordId !== pin.recordId || record.version !== pin.version + 1) throw stale()
  const saved = await read(ctx.db, record.recordId, record.version)
  if (saved.recordId !== record.recordId || saved.version !== record.version ||
      saved.revisionId !== record.revisionId || saved.runId !== record.runId) throw stale()
  const child = await ctx.db.query(`SELECT 1 FROM revisions r JOIN operations o USING(space_id,operation_id)
    WHERE r.space_id=current_space() AND r.id=$1 AND r.operation_id=$2 AND r.action='edit'
      AND o.route=$3 AND o.result=$4::jsonb AND o.payload->'bindings'=r.field_bindings
      AND o.payload->>'reason'=r.reason AND r.reason=$5`, [record.revisionId, childOperationId, childRoute, record, reason])
  // A late expiry must roll back both operations inside this transaction.
  if (!child.rowCount || deadline?.aborted || performance.now() >= sessionDeadline) throw stale()
  return record
}
