import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { fieldLabel } from './field-definition.ts'
import { templateVersion } from './template-version.ts'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
export const templateQuery = T.Object({
  after: T.Optional(id),
  limit: T.Optional(T.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })),
  includeRemoved: T.Optional(T.Union([T.Literal('true'), T.Literal('false')])),
}, closed)
export const templateSummary = T.Object({
  templateId: id, version: templateVersion.properties.version, title: fieldLabel, removed: T.Boolean(),
}, closed)
export const templatePage = T.Object({
  items: T.Array(templateSummary, { maxItems: 100 }), next: T.Union([id, T.Null()]),
}, closed)
export type TemplateQuery = Static<typeof templateQuery>
export type TemplatePage = Static<typeof templatePage>

export function isTemplatePage(value: unknown): value is TemplatePage {
  if (!Check(templatePage, value)) return false
  let last = ''
  for (const row of value.items) {
    if (last >= row.templateId || (row.removed && row.version === 1)) return false
    last = row.templateId
  }
  return value.next === null || value.next === last
}
