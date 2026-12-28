import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { sourceRef } from './records.ts'
import {
  contentKey, fieldLabel, fieldRole, isFieldVersion, type FieldInput, type FieldVersion,
} from './field-definition.ts'

const closed = { additionalProperties: false }
const subject = T.Object({
  kind: T.Union([T.Literal('record'), T.Literal('source'), T.Literal('sample'), T.Literal('measurement')]),
  id, version: T.Integer({ minimum: 1, maximum: 2147483647 }),
}, closed)
const decimal = T.String({ maxLength: 256, pattern: '^[+−-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?$' })
const scalar = T.Union([
  T.Object({ kind: T.Literal('text'), raw: T.String({ minLength: 1, maxLength: 65536 }) }, closed),
  T.Object({ kind: T.Literal('quantity'), raw: decimal, unit: fieldLabel }, closed),
  T.Object({ kind: T.Literal('datetime'), raw: T.String({ minLength: 5, maxLength: 48 }) }, closed),
  T.Object({ kind: T.Literal('single'), raw: fieldLabel }, closed),
  T.Object({ kind: T.Literal('multiple'), raw: T.Array(fieldLabel, { minItems: 1, maxItems: 256, uniqueItems: true }) }, closed),
  T.Object({ kind: T.Literal('reference'), raw: subject }, closed),
])
const cell = T.Object({ key: contentKey, value: scalar }, closed)
const row = T.Array(cell, { minItems: 1, maxItems: 64 })
const input = T.Union([scalar, T.Object({
  kind: T.Literal('table'), rows: T.Array(row, { minItems: 1, maxItems: 1000 }),
}, closed)])
export const detection = T.Union([
  T.Literal('unrecorded'), T.Literal('pending'), T.Literal('received'), T.Literal('failed'),
  T.Literal('not_detected'), T.Literal('below_loq'), T.Literal('quantified'),
])
export const fieldValue = T.Object({
  fieldVersionId: id, role: fieldRole, status: T.Union([
    T.Literal('pending'), T.Literal('confirmed'), T.Literal('disputed'), T.Literal('rejected'), T.Literal('superseded'),
  ]), disputed: T.Boolean(), detection: T.Optional(detection), value: T.Union([input, T.Null()]),
  subjectRef: T.Optional(subject), runId: T.Optional(id), measurementId: T.Optional(id),
  timepoint: T.Optional(fieldLabel), reference: T.Optional(fieldLabel),
  evidence: T.Array(sourceRef, { maxItems: 256, uniqueItems: true }),
}, closed)
export type FieldValue = Static<typeof fieldValue>

function validTemporal(raw: string) {
  const date = /^\d{4}-\d\d-\d\d$/
  const time = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?$/
  if (time.test(raw)) return true
  const day = raw.slice(0, 10)
  if (!date.test(day) || day.startsWith('0000-')) return false
  const ms = Date.parse(day + 'T00:00:00Z')
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day) return false
  if (raw === day) return true
  return /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(raw.slice(10))
}

function matchesScalar(input: FieldInput, value: Static<typeof scalar>) {
  switch (value.kind) {
    case 'quantity': return input.kind === value.kind && input.unit === value.unit
    case 'datetime': return input.kind === value.kind && validTemporal(value.raw)
    case 'single': return input.kind === value.kind && input.options.includes(value.raw)
    case 'multiple': return input.kind === value.kind && value.raw.every(option => input.options.includes(option))
    case 'text': return input.kind === value.kind && !!value.raw.trim() && !/[\u0000\ud800-\udfff]/u.test(value.raw)
    case 'reference': return input.kind === value.kind
  }
}

// Shape and semantic matching only. The caller must resolve all referenced
// subjects and evidence under the authorized space and pinned versions.
export function matchesFieldValue(version: FieldVersion, candidate: unknown): candidate is FieldValue {
  if (!isFieldVersion(version) || !Check(fieldValue, candidate)) return false
  const { definition, fieldVersionId } = version
  const { role, status, disputed, detection, value } = candidate
  if (fieldVersionId !== candidate.fieldVersionId || definition.role !== role ||
    (status === 'disputed' && !disputed) ||
    (definition.reference !== undefined && candidate.reference !== definition.reference) ||
    (definition.timepoint !== undefined && candidate.timepoint !== definition.timepoint)) return false
  const { input } = definition
  if (detection !== undefined) {
    if (input.kind !== 'quantity' || (role !== 'result' && role !== 'actual')) return false
    if (detection !== 'quantified') return value === null
  }
  if (value === null) return detection === undefined && status === 'pending'
  if (value.kind !== 'table') return matchesScalar(input, value)
  if (input.kind !== 'table') return false
  const columns = new Map(input.columns.map(c => [c.key, c.input]))
  return value.rows.every(row => {
    const seen = new Set<string>()
    return row.every(cell => {
      const column = columns.get(cell.key)
      if (!column || seen.has(cell.key)) return false
      seen.add(cell.key)
      return matchesScalar(column, cell.value)
    })
  })
}

export function confirmedQuantity(version: FieldVersion, entry: unknown) {
  if (!matchesFieldValue(version, entry) || entry.status !== 'confirmed' || entry.disputed ||
    (entry.role !== 'actual' && entry.role !== 'result') || entry.value?.kind !== 'quantity') return null
  return { raw: entry.value.raw, unit: entry.value.unit }
}
