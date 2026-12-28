import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { isPreviewRequest, previewRequest } from './model-preview.ts'

const closed = { additionalProperties: false }
// Values and evidence are never supplied by the person selecting a suggestion.
export const fieldDecision = T.Object({
  suggestionId: id, fieldVersionId: id, action: T.Union([T.Literal('accept'), T.Literal('flag')]),
  reason: T.String({ minLength: 1, maxLength: 4096 }),
}, closed)
export type FieldDecision = Static<typeof fieldDecision>
export const fieldAdoption = T.Object({ scope: previewRequest, decision: fieldDecision }, closed)
export type FieldAdoption = Static<typeof fieldAdoption>

// Only the human's replacement and rationale are editable. Role, units
// and evidence are resolved again against the pinned target on the server.
export const fieldCorrection = T.Object({
  scope: previewRequest,
  decision: T.Object({
    action: T.Literal('correct'), suggestionId: id, fieldVersionId: id,
    raw: T.String({ minLength: 1, maxLength: 4096 }), reason: T.String({ minLength: 1, maxLength: 4000 }),
    confirmed: T.Literal(true),
  }, closed),
}, closed)
export type FieldCorrection = Static<typeof fieldCorrection>

export function isFieldCorrection(value: unknown): value is FieldCorrection {
  if (!Check(fieldCorrection, value) || !isPreviewRequest(value.scope) || value.scope.targetVersions.length !== 1) return false
  const { raw, reason } = value.decision
  return raw.length <= 4096 && reason.length <= 4000 &&
    [raw, reason].every(text => !!text.trim() && !/[\u0000\p{Cs}]/u.test(text))
}

export const batchAdoption = T.Object({
  scope: previewRequest,
  decision: T.Object({
    choices: T.Array(T.Pick(fieldDecision, ['suggestionId', 'fieldVersionId'], closed),
      { minItems: 2, maxItems: 16 }),
    reason: fieldDecision.properties.reason, confirmed: T.Literal(true),
  }, closed),
}, closed)
export type BatchAdoption = Static<typeof batchAdoption>

export function isBatchAdoption(value: unknown): value is BatchAdoption {
  if (!Check(batchAdoption, value) || !isPreviewRequest(value.scope) || value.scope.targetVersions.length !== 1) return false
  const { reason, choices } = value.decision
  return !!reason.trim() && reason.length <= 4096 && !/[\u0000\p{Cs}]/u.test(reason) &&
    new Set(choices.map(c => c.suggestionId)).size === choices.length &&
    new Set(choices.map(c => c.fieldVersionId)).size === choices.length
}

export function isFieldAdoption(value: unknown): value is FieldAdoption {
  if (!Check(fieldAdoption, value) || !isPreviewRequest(value.scope) || value.scope.targetVersions.length !== 1) return false
  const { reason } = value.decision
  return !!reason.trim() && reason.length <= 4096 && !/[\u0000\p{Cs}]/u.test(reason)
}
