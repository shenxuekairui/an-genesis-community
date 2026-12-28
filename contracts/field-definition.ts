import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
// Content keys are scoped to one starter or table, never database identifiers.
export const contentKey = T.String({ pattern: '^[a-z][a-z0-9_-]{0,63}$' })
export const fieldLabel = T.String({
  minLength: 1, maxLength: 256,
  pattern: '^(?=.*\\S)(?:[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[^\\u0000-\\u001F\\u007F-\\u009F\\u2028-\\u202E\\u2066-\\u2069\\uD800-\\uDFFF])+$',
})
export const fieldRole = T.Union([
  T.Literal('planned'), T.Literal('actual'), T.Literal('observation'),
  T.Literal('result'), T.Literal('interpretation'), T.Literal('hypothesis'),
])
const options = T.Array(fieldLabel, { minItems: 1, maxItems: 256, uniqueItems: true })
export const scalarInput = T.Union([
  T.Object({ kind: T.Literal('text') }, closed),
  T.Object({ kind: T.Literal('quantity'), unit: fieldLabel }, closed),
  T.Object({ kind: T.Literal('datetime') }, closed),
  T.Object({ kind: T.Literal('single'), options }, closed),
  T.Object({ kind: T.Literal('multiple'), options }, closed),
  T.Object({ kind: T.Literal('reference') }, closed),
])
const column = T.Object({ key: contentKey, label: fieldLabel, input: scalarInput }, closed)
export const fieldInput = T.Union([scalarInput, T.Object({
  kind: T.Literal('table'), columns: T.Array(column, { minItems: 1, maxItems: 64 }),
}, closed)])
export const fieldDefinition = T.Object({
  label: fieldLabel, meaning: fieldLabel, subject: fieldLabel, method: fieldLabel, role: fieldRole,
  timepoint: T.Optional(fieldLabel), reference: T.Optional(fieldLabel), input: fieldInput,
}, closed)
export const fieldVersion = T.Object({
  fieldId: id, fieldVersionId: id, version: T.Integer({ minimum: 1, maximum: 2147483647 }),
  definition: fieldDefinition,
}, closed)
export type FieldDefinition = Static<typeof fieldDefinition>
export type FieldInput = Static<typeof fieldInput>
export type FieldVersion = Static<typeof fieldVersion>

export const writeField = T.Union([
  T.Object({ definition: fieldDefinition }, closed),
  T.Object({ fieldId: id, baseVersion: fieldVersion.properties.version, definition: fieldDefinition }, closed),
])
export type WriteField = Static<typeof writeField>

function validScalar(input: Static<typeof scalarInput>) {
  if (!('options' in input)) return true
  return new Set(input.options.map(option => option.trim().normalize('NFC'))).size === input.options.length
}

export function isFieldDefinition(value: unknown): value is FieldDefinition {
  if (!Check(fieldDefinition, value)) return false
  const { input } = value
  if (input.kind !== 'table') return validScalar(input)
  return new Set(input.columns.map(c => c.key)).size === input.columns.length &&
    input.columns.every(c => validScalar(c.input))
}

export function isFieldVersion(value: unknown): value is FieldVersion {
  return Check(fieldVersion, value) && value.fieldId !== value.fieldVersionId && isFieldDefinition(value.definition)
}
