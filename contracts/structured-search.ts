import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { fieldLabel } from './field-definition.ts'
import { detection } from './field-value.ts'
import { id } from './identity.ts'
import { recordDetail } from './records.ts'

const closed = { additionalProperties: false }
const { execution, kind, occurred, filing, version } = recordDetail.properties
const decimal = T.String({ maxLength: 256, pattern: '^[+−-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?$' })
const cursor = T.String({ maxLength: 1024, pattern: '^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]{43}$' })
const count = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const range = T.Object({
  label: fieldLabel, unit: T.Optional(fieldLabel), min: T.Optional(decimal), max: T.Optional(decimal),
  minExclusive: T.Optional(T.Boolean()), maxExclusive: T.Optional(T.Boolean()),
  detection: T.Optional(detection),
}, closed)

export const structuredCriteria = T.Object({
  keyword: T.Optional(fieldLabel), field: T.Optional(range), execution: T.Optional(execution),
  folderId: T.Optional(id), sample: T.Optional(fieldLabel),
}, closed)
export const structuredRequest = T.Object({
  criteria: structuredCriteria, mode: T.Union([T.Literal('confirmed'), T.Literal('original')]),
  cursor: T.Optional(cursor), limit: T.Optional(T.Integer({ minimum: 1, maximum: 50 })),
  checkRecordId: T.Optional(id),
}, closed)
const matchedValue = T.Object({
  label: fieldLabel, unit: T.Optional(fieldLabel), raw: T.Optional(decimal), detection,
  status: T.Union([T.Literal('confirmed'), T.Literal('planned'), T.Literal('disputed'),
    T.Literal('pending'), T.Literal('rejected'), T.Literal('superseded'), T.Literal('other')]),
  fieldVersionId: T.Optional(id), measurementId: T.Optional(id), timepoint: T.Optional(fieldLabel),
  reference: T.Optional(fieldLabel),
}, closed)
const linkedSource = T.Object({
  sourceId: id, version, label: T.String({ maxLength: 512 }),
  kind: T.Union([T.Literal('text'), T.Literal('managed'), T.Literal('external')]),
}, closed)
export const structuredHit = T.Object({
  recordId: id, version, kind, occurred, execution, filing, runId: T.Optional(id),
  title: T.String(), modifiedAt: T.String(), keywordReason: T.Optional(T.String()),
  value: T.Optional(matchedValue), sources: T.Array(linkedSource, { maxItems: 12 }),
  sourceCount: count,
}, closed)
export const structuredPage = T.Object({
  criteria: structuredCriteria, mode: structuredRequest.properties.mode,
  items: T.Array(structuredHit, { maxItems: 50 }), totalMatched: count, distinctRunCount: count,
  nextCursor: T.Union([T.Null(), cursor]), asOf: T.String(), includesChecked: T.Optional(T.Boolean()),
}, closed)
export type StructuredCriteria = Static<typeof structuredCriteria>
export type StructuredRequest = Static<typeof structuredRequest>
export type StructuredHit = Static<typeof structuredHit>
export type StructuredPage = Static<typeof structuredPage>
export type MatchedValue = Static<typeof matchedValue>

// Compare sign, order of magnitude and significant digits. Even an exponent
// with 250 digits never allocates a power of ten or rounds through Number.
function parts(raw: string) {
  const [mantissa, exponent = '0'] = raw.replace(/^[+−-]/, '').split(/[eE]/)
  const [whole, fraction = ''] = mantissa!.split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  return {
    sign: !digits ? 0 : /^[-−]/.test(raw) ? -1 : 1,
    order: BigInt(exponent) + BigInt(digits.length - fraction.length),
    digits: digits.replace(/0+$/, ''),
  }
}

export function compareDecimal(left: string, right: string) {
  const a = parts(left)
  const b = parts(right)
  if (a.sign !== b.sign) return a.sign - b.sign
  if (!a.sign) return 0
  if (a.order !== b.order) return a.order > b.order ? a.sign : -a.sign
  return a.digits === b.digits ? 0 : a.digits > b.digits ? a.sign : -a.sign
}

export function validCriteria(input: unknown): input is StructuredCriteria {
  if (!Check(structuredCriteria, input)) return false
  const f = input.field
  if (!f) return true
  if ((f.minExclusive && !f.min) || (f.maxExclusive && !f.max)) return false
  if (f.min || f.max) {
    if (!f.unit || (f.detection && f.detection !== 'quantified')) return false
    if (f.min && f.max) {
      const order = compareDecimal(f.min, f.max)
      if (order > 0 || (order === 0 && (f.minExclusive || f.maxExclusive))) return false
    }
  }
  return true
}

export function matchesQuantity(f: NonNullable<StructuredCriteria['field']>, value: MatchedValue) {
  if (value.label !== f.label || (f.unit && value.unit !== f.unit) ||
      value.detection !== (f.detection ?? 'quantified')) return false
  if (value.detection !== 'quantified') return !value.raw && !f.min && !f.max
  if (!value.raw || !value.unit) return false
  return (!f.min || compareDecimal(value.raw, f.min) >= (f.minExclusive ? 1 : 0)) &&
    (!f.max || compareDecimal(value.raw, f.max) <= (f.maxExclusive ? -1 : 0))
}
