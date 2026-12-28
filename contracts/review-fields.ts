import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { fieldLabel, fieldRole } from './field-definition.ts'
import { recordReceipt } from './records.ts'
import type { PreviewRequest } from './model-preview.ts'
import type { ModelSuggestions } from './model-suggestions.ts'

const closed = { additionalProperties: false }
const optionalText = T.Union([T.String({ minLength: 1, maxLength: 65536 }), T.Null()])
const field = T.Object({
  fieldVersionId: id, label: fieldLabel, meaning: fieldLabel, subject: fieldLabel, method: fieldLabel,
  role: fieldRole, unit: optionalText, reference: optionalText, timepoint: optionalText, current: optionalText,
}, closed)
const pair = T.Object({
  suggestionId: id, fieldVersionId: id,
  state: T.Union([T.Literal('new'), T.Literal('same'), T.Literal('conflict'), T.Literal('disputed'), T.Literal('manual')]),
}, closed)
export const reviewFields = T.Object({
  jobId: id, target: recordReceipt, fields: T.Array(field, { maxItems: 256 }), pairs: T.Array(pair, { maxItems: 512 }),
}, closed)
export type ReviewFields = Static<typeof reviewFields>

// Every combination must be represented exactly once. A partial response
// cannot be interpreted as absence of conflict or a usable destination.
export function matchesReviewFields(value: unknown, jobId: string, scope: PreviewRequest,
  result: ModelSuggestions): value is ReviewFields {
  const [target] = scope.targetVersions
  if (!target || scope.targetVersions.length !== 1 || !Check(reviewFields, value) || jobId !== value.jobId ||
      target.recordId !== value.target.recordId || target.version !== value.target.version ||
      value.pairs.length !== value.fields.length * result.suggestions.length) return false
  const fields = new Set(value.fields.map(f => f.fieldVersionId))
  const candidates = new Set(result.suggestions.map(s => s.id))
  const seen = new Set<string>()
  if (fields.size !== value.fields.length || candidates.size !== result.suggestions.length) return false
  for (const row of value.pairs) {
    const key = row.suggestionId + '/' + row.fieldVersionId
    if (!fields.has(row.fieldVersionId) || !candidates.has(row.suggestionId) || seen.has(key)) return false
    seen.add(key)
  }
  return true
}
