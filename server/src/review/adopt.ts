import { createHash, randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { recordReceipt } from '../../../contracts/records.ts'
import type { FieldAdoption } from '../../../contracts/review-adoption.ts'
import type { ModelJob } from '../../../contracts/model-job.ts'
import type { ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { Failure } from '../identity/service.ts'
import { scopeHash } from '../jobs/model-store.ts'
import { command, invalid, missing, patch, read, stale, type Context } from '../records/store.ts'
import { ReviewError } from './adjudication.ts'
import { loadReviewColumn } from './field-options.ts'
import { FieldPatchError, prepareFieldPatch } from './field-patch.ts'

type Recheck = () => Promise<{ receipt: ModelJob, suggestions: ModelSuggestions, signal: AbortSignal }>

// Called under the account lock. The parent is only a decision receipt. Its
// child is the ordinary K3 edit, including the exact bindings used by K7.
export async function adoptField(ctx: Context, jobId: string, body: FieldAdoption,
  recheck: Recheck, sessionDeadline: number) {
  const { decision, scope } = body
  const { suggestionId, fieldVersionId, action, reason } = decision
  const pin = scope.targetVersions[0]!
  const proof = { scopeHash: scopeHash(scope), suggestionId, fieldVersionId, action,
    reasonHash: createHash('sha256').update(reason).digest('hex') }
  const route = 'POST /api/v1/ai/jobs/' + jobId + '/adopt'
  let deadline: AbortSignal | undefined
  const result = await command(ctx, route, proof, async () => {
    // Check for an exact replay before evaluating the (now superseded) head.
    const { receipt, suggestions, signal } = await recheck()
    deadline = signal
    const { input, target } = await loadReviewColumn(ctx, receipt, scope, suggestions, fieldVersionId)
    try {
      const { patch: edit } = prepareFieldPatch(input,
        { jobId, action, reason, choices: [{ suggestionId, fieldVersionId, target }] })
      if (!edit) return { record: target, childOperationId: null }
      const child = { ...ctx, operation: randomUUID() }
      const record = await command(child, 'PATCH /api/v1/records/' + target.recordId, edit,
        () => patch(child, target.recordId, edit))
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
  if (!('record' in result) || !Check(recordReceipt, result.record) || !('childOperationId' in result)) throw stale()
  const { record, childOperationId } = result
  if (record.recordId !== pin.recordId || record.version !== pin.version + (childOperationId === null ? 0 : 1)) throw stale()
  // Do not rely on an operation receipt for a hidden or purged revision.
  const saved = await read(ctx.db, record.recordId, record.version)
  if (saved.revisionId !== record.revisionId || saved.runId !== record.runId) throw stale()
  if (childOperationId !== null) {
    const { rowCount } = await ctx.db.query('SELECT 1 FROM revisions WHERE id=$1 AND operation_id=$2',
      [record.revisionId, childOperationId])
    if (!rowCount) throw stale()
  }
  // Throw *inside* the transaction even when the child already finished.
  if (deadline?.aborted || performance.now() >= sessionDeadline) throw stale()
  return record
}
