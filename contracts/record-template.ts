import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { contentKey, fieldDefinition, fieldLabel, isFieldDefinition } from './field-definition.ts'
import { rowKind } from './table.ts'

const closed = { additionalProperties: false }
const field = T.Object({
  key: contentKey, definition: fieldDefinition, hint: T.Optional(fieldLabel),
  hidden: T.Boolean(), compare: T.Boolean(), archivePrompt: T.Boolean(),
}, closed)
const section = T.Object({
  key: contentKey, label: fieldLabel, hidden: T.Boolean(), fields: T.Array(field, { maxItems: 128 }),
}, closed)

// B08 ships removable content, never accounts, database IDs, historical
// defaults or object links. Ordering is explicit in the arrays.
export const starterTemplate = T.Object({
  key: contentKey, title: fieldLabel, rowKind: T.Optional(rowKind),
  modules: T.Array(section, { maxItems: 32 }),
}, closed)
type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T
export type StarterTemplate = Immutable<Static<typeof starterTemplate>>

export function isStarterTemplate(value: unknown): value is StarterTemplate {
  if (!Check(starterTemplate, value)) return false
  const modules = new Set<string>()
  const fields = new Set<string>()
  for (const section of value.modules) {
    if (modules.has(section.key)) return false
    modules.add(section.key)
    for (const field of section.fields) {
      if (fields.has(field.key) || !isFieldDefinition(field.definition)) return false
      fields.add(field.key)
      if (fields.size > 256) return false
    }
  }
  return true
}
