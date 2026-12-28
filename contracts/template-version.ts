import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { contentKey, fieldVersion } from './field-definition.ts'
import { id } from './identity.ts'
import { isStarterTemplate, starterTemplate } from './record-template.ts'

const closed = { additionalProperties: false }
const version = fieldVersion.properties.version
const pin = T.Object({ key: contentKey, fieldId: id, fieldVersionId: id, version }, closed)
const layout = { content: starterTemplate, pins: T.Array(pin, { maxItems: 256 }) }
const update = { templateId: id, baseVersion: version }
export const writeTemplate = T.Union([
  T.Object({ action: T.Literal('create'), ...layout }, closed),
  T.Object({ action: T.Literal('revise'), ...update, ...layout }, closed),
  T.Object({ action: T.Literal('remove'), ...update }, closed),
])
export const templateVersion = T.Object({
  templateId: id, version, removed: T.Boolean(), ...layout,
}, closed)

export type TemplateVersion = Static<typeof templateVersion>
export type WriteTemplate = Static<typeof writeTemplate>
export type TemplatePin = Static<typeof pin>

// Pins follow global visual order, including hidden fields. A client must
// submit an explicit field revision for every slot, never a label lookup.
function validLayout({ content, pins }: Pick<TemplateVersion, 'content' | 'pins'>) {
  if (!isStarterTemplate(content)) return false
  const keys = content.modules.flatMap(section => section.fields.map(field => field.key))
  if (keys.length !== pins.length) return false
  const ids = new Set<string>()
  for (const [i, row] of pins.entries()) {
    if (keys[i] !== row.key || row.fieldId === row.fieldVersionId || ids.has(row.fieldId) || ids.has(row.fieldVersionId)) {
      return false
    }
    ids.add(row.fieldId)
    ids.add(row.fieldVersionId)
  }
  return true
}

export function isWriteTemplate(value: unknown): value is WriteTemplate {
  return Check(writeTemplate, value) && (value.action === 'remove' || validLayout(value))
}

export function isTemplateVersion(value: unknown): value is TemplateVersion {
  return Check(templateVersion, value) && !(value.removed && value.version === 1) && validLayout(value)
}
