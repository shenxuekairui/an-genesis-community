import { Type as T, type Static } from '@sinclair/typebox'
import { detection } from './field-value.ts'
import type { ProcessRecord } from './process.ts'

const closed = { additionalProperties: false }
const positive = T.Integer({ minimum: 1, maximum: 2147483647 })
const citation = T.Object({
  code: T.String({ pattern: '^S-[0-9]{2,12}$' }), version: positive, position: positive,
}, closed)

// Names, labels, units and references may contain private text at rest.
// The portable format has no free-text slot for field names or reasons.
export const fieldUnits = ['V', 'mV', 'A', 'mA', 'µA', 'μA', 'M', 'mM', 'mol/L', 'g', 'mg', 'kg', 'L',
  'mL', 'µL', 'μL', 's', 'min', 'h', 'K', '°C', '%', '分钟', '小时'] as const
export const fieldReferences = ['Ag/AgCl', 'SHE', 'RHE', 'SCE'] as const
const base = {
  record: T.String({ pattern: '^R-[0-9]{2,12}$' }), version: positive,
  role: T.Union([T.Literal('actual'), T.Literal('result')]),
  status: T.Union([T.Literal('confirmed'), T.Literal('disputed')]),
  detection: T.Optional(detection),
  unit: T.Optional(T.Union(fieldUnits.map(value => T.Literal(value as string)))),
  sources: T.Array(citation, { maxItems: 256, uniqueItems: true }),
  judgment: T.Optional(T.Union([
    T.Literal('dispute'), T.Literal('uphold'), T.Literal('undo-dispute'), T.Literal('undo-uphold'),
  ])),
}
const quantity = T.Object({
  raw: T.String({ maxLength: 256, pattern: '^[+−-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?$' }),
  reference: T.Optional(T.Union(fieldReferences.map(value => T.Literal(value as string)))),
}, closed)
export const handoffField = T.Object({ ...base, quantity: T.Optional(quantity) }, closed)
export const handoffFields = T.Array(handoffField, { minItems: 1 })
export type HandoffField = Static<typeof handoffField>
export const handoffFieldChoice = T.Object({ ...base, slot: positive, canShareQuantity: T.Boolean() }, closed)
export type HandoffFieldChoice = Static<typeof handoffFieldChoice>
export const fieldGrant = T.Object({
  record: base.record, version: positive, slot: positive, quantity: T.Boolean(),
}, closed)
export type FieldGrant = Static<typeof fieldGrant>

export function validHandoffFields(fields: HandoffField[], records: ProcessRecord[]) {
  const rows = new Map(records.map(row => [row.code, row]))
  for (const field of fields) {
    const { quantity, unit, judgment, status } = field
    const row = rows.get(field.record)
    if (!row || row.kind === 'discussion' || row.version !== field.version) return false
    if (judgment && (judgment === 'uphold' || judgment === 'undo-dispute') !== (status === 'confirmed')) return false
    if (quantity && (judgment !== 'uphold' || !unit || (field.detection && field.detection !== 'quantified'))) return false
    const positions = new Set<number>(), codes = new Set<string>()
    for (const { code, version, position } of field.sources) {
      const item = row.evidence[position - 1]
      if (!item || item.code !== code || item.version !== version || positions.has(position)) return false
      positions.add(position)
      codes.add(code)
      if (!judgment) continue
      if (item.status === 'text') {
        if (!item.excerpt?.trim() || item.excerpt === '（路径或标识已隐藏）' || !item.location?.startsWith('码点 [')) return false
      } else if (item.status !== 'unselected' || !/^第 [1-9][0-9]* 页(?:，归一化区域 \(.+\))?$/.test(item.location ?? '')) return false
    }
    if ((judgment === 'uphold' || judgment === 'dispute') && codes.size < 2) return false
  }
  return true
}
