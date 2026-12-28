import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { fieldVersion } from './field-definition.ts'
import { fieldValue } from './field-value.ts'
import { createRecord, patchRecord, recordReceipt } from './records.ts'

const closed = { additionalProperties: false }
const version = recordReceipt.properties.version
const templatePin = T.Object({ templateId: id, version }, closed)
const slot = T.Object({ fieldVersionId: id, entry: T.Optional(fieldValue) }, closed)
export const recordBindings = T.Object({
  template: T.Optional(templatePin), fields: T.Array(slot, { maxItems: 256 }),
}, closed)
const pointer = { recordId: id, revisionId: id, version }
export const planSelection = T.Object({
  ...pointer,
  fields: T.Array(T.Object({ fieldVersionId: id, includeProposed: T.Boolean() }, closed), { maxItems: 256 }),
}, closed)
export const createWithBindings = T.Union([
  createRecord,
  T.Object({ record: createRecord, bindings: recordBindings }, closed),
  T.Object({ copyPlan: planSelection }, closed),
])
const optionalBindings = T.Union([recordBindings, T.Null()])
export const patchWithBindings = T.Union([
  patchRecord,
  T.Object({
    baseVersion: version, reason: T.String({ minLength: 1, maxLength: 4096 }), bindings: optionalBindings,
  }, closed),
])
export const bindingDetail = T.Object({
  ...pointer, bindings: optionalBindings, definitions: T.Array(fieldVersion, { maxItems: 256 }),
}, closed)
export type RecordBindings = Static<typeof recordBindings>
export type PlanSelection = Static<typeof planSelection>
export type CreateWithBindings = Static<typeof createWithBindings>
export type PatchWithBindings = Static<typeof patchWithBindings>
export type BindingDetail = Static<typeof bindingDetail>

export function isRecordBindings(value: unknown): value is RecordBindings {
  if (!Check(recordBindings, value) || (!value.template && !value.fields.length)) return false
  const slots = new Set<string>()
  for (const { fieldVersionId, entry } of value.fields) {
    if (slots.has(fieldVersionId) || (entry && entry.fieldVersionId !== fieldVersionId)) return false
    slots.add(fieldVersionId)
  }
  return true
}
