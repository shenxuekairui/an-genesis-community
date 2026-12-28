import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { fieldLabel, fieldRole, fieldVersion } from './field-definition.ts'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
export const fieldQuery = T.Object({
  after: T.Optional(id),
  limit: T.Optional(T.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })),
}, closed)
export const fieldSummary = T.Object({
  fieldId: id, fieldVersionId: id, version: fieldVersion.properties.version,
  label: fieldLabel, meaning: fieldLabel, subject: fieldLabel, method: fieldLabel, role: fieldRole,
}, closed)
export const fieldPage = T.Object({
  items: T.Array(fieldSummary, { maxItems: 100 }), next: T.Union([id, T.Null()]),
}, closed)
export type FieldQuery = Static<typeof fieldQuery>
export type FieldPage = Static<typeof fieldPage>

export function isFieldPage(value: unknown): value is FieldPage {
  if (!Check(fieldPage, value)) return false
  const seen = new Set<string>()
  let last = ''
  for (const { fieldId, fieldVersionId } of value.items) {
    if (last >= fieldId || seen.has(fieldId) || fieldVersionId === fieldId || seen.has(fieldVersionId)) return false
    seen.add(fieldId)
    seen.add(fieldVersionId)
    last = fieldId
  }
  return value.next === null || value.next === last
}
