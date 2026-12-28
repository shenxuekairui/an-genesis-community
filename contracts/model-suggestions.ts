import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { isPreviewRequest, modelTarget, selectedSource, selectionKey, type PreviewRequest } from './model-preview.ts'

const closed = { additionalProperties: false }
const role = T.Union([
  T.Literal('operation'), T.Literal('observation'), T.Literal('result'), T.Literal('interpretation'),
  T.Literal('hypothesis'), T.Literal('plan'), T.Literal('timepoint'), T.Literal('duration'),
  T.Literal('relationship'), T.Literal('unknown'),
])
const suggestion = T.Object({
  id, targetRef: T.Optional(modelTarget),
  sourceRefs: T.Array(selectedSource, { minItems: 1, maxItems: 16 }),
  value: T.Optional(T.String({ minLength: 1, maxLength: 4096, pattern: '\\S' })),
  role, reason: T.String({ minLength: 1, maxLength: 1024, pattern: '\\S' }), uncertain: T.Boolean(),
}, closed)
export const modelSuggestions = T.Object({
  transcript: T.String({ maxLength: 131072 }), suggestions: T.Array(suggestion, { maxItems: 256 }),
}, closed)
export type ModelSuggestions = Static<typeof modelSuggestions>
export type ModelSuggestion = Static<typeof suggestion>

// A matching reference permits review only. No operation, destination, write
// or replacement of a confirmed value is represented in this schema.
export function isModelSuggestions(value: unknown, scope: PreviewRequest): value is ModelSuggestions {
  if (!isPreviewRequest(scope) || !Check(modelSuggestions, value) ||
      /[\u0000\p{Cs}]/u.test(value.transcript)) return false
  const selected = new Set(scope.sourceRefs.map(selectionKey))
  const targets = new Map(scope.targetVersions.map(t => [t.recordId, t.version]))
  const ids = new Set<string>()
  for (const item of value.suggestions) {
    // PostgreSQL stores each JSON string separately. Joining fields can
    // accidentally pair two isolated surrogates across a field boundary.
    if (!item || ids.has(item.id) || /[\u0000\p{Cs}]/u.test(item.reason) ||
        (item.value !== undefined && /[\u0000\p{Cs}]/u.test(item.value)) ||
        ((!item.value || item.role === 'unknown') && !item.uncertain)) return false
    ids.add(item.id)
    if (item.targetRef && targets.get(item.targetRef.recordId) !== item.targetRef.version) return false
    const seen = new Set<string>()
    for (const source of item.sourceRefs) {
      if (!source) return false
      const key = selectionKey(source)
      if (!selected.has(key) || seen.has(key)) return false
      seen.add(key)
    }
  }
  return true
}
