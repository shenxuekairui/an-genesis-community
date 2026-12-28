import { createHash, randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { matchesFieldValue, type FieldValue } from '../../../contracts/field-value.ts'
import { id } from '../../../contracts/identity.ts'
import { isRecordBindings, patchWithBindings } from '../../../contracts/record-bindings.ts'
import { recordReceipt, type RecordReceipt } from '../../../contracts/records.ts'
import { isFieldCorrection, type FieldCorrection } from '../../../contracts/review-adoption.ts'
import { Failure } from '../identity/service.ts'
import { scopeHash } from '../jobs/model-store.ts'
import { command, invalid, missing, patch, read, stale, type Context } from '../records/store.ts'
import { ReviewError } from './adjudication.ts'
import type { adoptField } from './adopt.ts'
import { equivalent } from './alignment.ts'
import { loadReviewColumn } from './field-options.ts'
import { FieldPatchError, prepareFieldPatch } from './field-patch.ts'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function correctedEdit({ input, target }: Awaited<ReturnType<typeof loadReviewColumn>>,
  jobId: string, decision: FieldCorrection['decision'], reason: string) {
  const { suggestionId, fieldVersionId, raw } = decision
  const link = input.alignments.find(row => row.suggestionId === suggestionId)
  if (!link || link.field.fieldVersionId !== fieldVersionId) throw stale()
  // Evaluate the unmodified suggestion against *all* competitors. The human
  // correction is not model output and must never be presented as a quote.
  const { patch: edit, review } = prepareFieldPatch(input, {
    jobId, action: 'accept', reason, choices: [{ suggestionId, fieldVersionId, target }],
  })
  if (!edit || review.decisions[0]?.state !== 'new' || review.changes[0]?.before !== null) throw stale()
  const slot = edit.bindings.fields.find(field => field.fieldVersionId === fieldVersionId)
  const proposed = slot?.entry
  const value = proposed?.value
  if (!slot || !proposed || !proposed.evidence.length || (value?.kind !== 'quantity' && value?.kind !== 'text')) {
    throw stale()
  }
  // Keep the pinned unit, role, run and exact source ranges. Never pass a
  // number through Number or persist the intermediary model-derived edit.
  const corrected: FieldValue = { ...proposed, value: { ...value, raw } }
  if (!matchesFieldValue(link.field, corrected) || equivalent(proposed, corrected) ||
      (value.kind === 'text' && value.raw.trim() === raw.trim())) throw invalid()
  slot.entry = corrected
  if (!isRecordBindings(edit.bindings) || !Check(patchWithBindings, edit)) throw invalid()
  return edit
}

// The caller holds the authenticated account lock and transaction. Exact
// retries read the saved revision even after the head advances or is undone.
export async function correctField(ctx: Context, jobId: string, body: FieldCorrection,
  recheck: Parameters<typeof adoptField>[3], sessionDeadline: number): Promise<RecordReceipt> {
  if (!Check(id, jobId) || !Check(id, ctx.operation) || !isFieldCorrection(body)) throw invalid()
  const { scope, decision } = structuredClone(body)
  const { suggestionId, fieldVersionId, action, confirmed, raw } = decision
  const pin = scope.targetVersions[0]!
  const reason = '人工更正：' + decision.reason
  const proof = { scopeHash: scopeHash(scope), suggestionId, fieldVersionId, action, confirmed,
    rawHash: hash(raw), reasonHash: hash(decision.reason) }
  const route = 'POST /api/v1/ai/jobs/' + jobId + '/correct'
  const childRoute = 'PATCH /api/v1/records/' + pin.recordId
  let deadline: AbortSignal | undefined
  const result = await command(ctx, route, proof, async () => {
    const { receipt, suggestions, signal } = await recheck()
    deadline = signal
    if (receipt.jobId !== jobId || signal.aborted) throw stale()
    const column = await loadReviewColumn(ctx, receipt, scope, suggestions, fieldVersionId)
    try {
      const edit = correctedEdit(column, jobId, decision, reason)
      const child = { ...ctx, operation: randomUUID() }
      const record = await command(child, childRoute, edit, () => patch(child, pin.recordId, edit))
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
      AND o.payload->>'reason'=r.reason AND r.reason=$5
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.field_bindings->'fields') AS f
        WHERE f->>'fieldVersionId'=$6 AND f#>>'{entry,value,raw}'=$7)`,
  [record.revisionId, childOperationId, childRoute, record, reason, fieldVersionId, raw])
  if (!child.rowCount || deadline?.aborted || performance.now() >= sessionDeadline) throw stale()
  return record
}
