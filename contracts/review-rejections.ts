import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { isPreviewRequest, modelTarget, previewRequest, selectedSource } from './model-preview.ts'

const closed = { additionalProperties: false }
const reason = T.String({ minLength: 1, maxLength: 2000 })
const recordedAt = T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' })
const decision = T.Object({ suggestionId: id, reason, confirmed: T.Literal(true) }, closed)
export const rejectSuggestion = T.Object({ scope: previewRequest, decision }, closed)
export const undoRejection = T.Object({ reason, confirmed: T.Literal(true) }, closed)
export const rejectionBasis = T.Object({
  sourceRefs: T.Array(selectedSource, { minItems: 1, maxItems: 16 }),
  targetRef: T.Union([modelTarget, T.Null()]),
}, closed)
// Only the original host has a mapping to a model task. This is never
// an invitation to load a task or to send material again.
export const rejectionReceipt = T.Object({
  rejectionId: id, reason, recordedAt, basis: rejectionBasis,
  origin: T.Union([T.Object({ jobId: id, suggestionId: id }, closed), T.Null()]),
  reversal: T.Union([T.Object({ reason, recordedAt }, closed), T.Null()]),
}, closed)
export const rejectionQuery = T.Object({ before: T.Optional(id) }, closed)
export const rejectionHistory = T.Object({
  items: T.Array(rejectionReceipt, { maxItems: 20 }), next: T.Union([id, T.Null()]),
}, closed)
export type RejectSuggestion = Static<typeof rejectSuggestion>
export type UndoRejection = Static<typeof undoRejection>
export type RejectionBasis = Static<typeof rejectionBasis>
export type RejectionReceipt = Static<typeof rejectionReceipt>
export type RejectionHistory = Static<typeof rejectionHistory>
export type RejectionQuery = Static<typeof rejectionQuery>

export function validRejectionReason(value: string) {
  return !!value.trim() && value.length <= 2000 && !/[\u0000\p{Cs}]/u.test(value)
}
export function isRejectSuggestion(value: unknown): value is RejectSuggestion {
  return Check(rejectSuggestion, value) && isPreviewRequest(value.scope) && validRejectionReason(value.decision.reason)
}
export function isUndoRejection(value: unknown): value is UndoRejection {
  return Check(undoRejection, value) && validRejectionReason(value.reason)
}
export function isRejectionBasis(value: unknown): value is RejectionBasis {
  return Check(rejectionBasis, value) &&
    isPreviewRequest({ sourceRefs: value.sourceRefs, targetVersions: value.targetRef ? [value.targetRef] : [],
      context: '', modelId: 'history' })
}
function stamp(time: string) {
  return !time.startsWith('0000-') && Number.isFinite(Date.parse(time)) && new Date(time).toISOString() === time
}
export function isRejectionReceipt(value: unknown): value is RejectionReceipt {
  return Check(rejectionReceipt, value) && isRejectionBasis(value.basis) && validRejectionReason(value.reason) &&
    stamp(value.recordedAt) && (value.reversal === null || (stamp(value.reversal.recordedAt) &&
      value.reversal.recordedAt >= value.recordedAt && validRejectionReason(value.reversal.reason)))
}
