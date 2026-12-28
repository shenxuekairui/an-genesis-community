import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { fieldLabel } from './field-definition.ts'
import { id } from './identity.ts'
import { structuredCriteria, structuredRequest, validCriteria } from './structured-search.ts'

const closed = { additionalProperties: false }
const version = T.Integer({ minimum: 1, maximum: 2147483647 })
const cursor = T.String({ maxLength: 1024, pattern: '^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]{43}$' })
export const viewSettings = T.Object({
  label: fieldLabel, criteria: structuredCriteria, mode: structuredRequest.properties.mode,
  pinned: T.Boolean(), presentation: T.Union([T.Literal('cards'), T.Literal('table')]),
  columns: T.Union([T.Null(), T.Array(fieldLabel, { maxItems: 32, uniqueItems: true })]),
  showCommon: T.Boolean(),
}, closed)
export const storedView = T.Object({ id, version, settings: viewSettings, removed: T.Boolean() }, closed)
export const viewCommand = T.Union([
  T.Object({ action: T.Literal('create'), settings: viewSettings }, closed),
  T.Object({ action: T.Literal('update'), id, baseVersion: version, settings: viewSettings }, closed),
  T.Object({ action: T.Literal('remove'), id, baseVersion: version }, closed),
])
export const viewQuery = T.Object({ cursor: T.Optional(cursor), pinnedOnly: T.Optional(T.Boolean()) }, closed)
export const viewPage = T.Object({
  items: T.Array(storedView, { maxItems: 30 }), nextCursor: T.Union([T.Null(), cursor]),
}, closed)
export type ViewSettings = Static<typeof viewSettings>
export type StoredView = Static<typeof storedView>
export type ViewCommand = Static<typeof viewCommand>
export type ViewQuery = Static<typeof viewQuery>
export type ViewPage = Static<typeof viewPage>

export function validViewCommand(value: unknown): value is ViewCommand {
  return Check(viewCommand, value) && (value.action === 'remove' || validCriteria(value.settings.criteria))
}
