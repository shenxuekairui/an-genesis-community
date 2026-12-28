import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'
import { trashPreview, trashPreviewRequest } from './trash-preview.ts'

const closed = { additionalProperties: false }
export const moveToTrash = T.Object({ preview: trashPreview, confirm: T.Literal(true) }, closed)
export const restoreTrash = T.Object({ confirm: T.Literal(true) }, closed)
export const trashEntry = T.Object({
  trashId: id, target: trashPreviewRequest,
  deletedAt: T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' }),
}, closed)
export const trashQuery = T.Object({
  summary: T.Optional(T.Literal('true')),
  after: T.Optional(id), limit: T.Optional(T.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })),
}, closed)
export const trashPage = T.Object({
  items: T.Array(trashEntry, { maxItems: 100 }), nextCursor: T.Union([id, T.Null()]),
}, closed)
// The opt-in list adds a bounded display hint. Keep the original list
// and write receipts closed so a label is never accepted as authority.
const brief = T.String({
  minLength: 1, maxLength: 160,
  pattern: '^(?:[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[^\\u0000-\\u001F\\u007F-\\u009F\\u2028-\\u202E\\u2066-\\u2069\\uD800-\\uDFFF]){1,80}$',
})
export const trashSummaryPage = T.Object({
  items: T.Array(T.Object({ ...trashEntry.properties, summary: brief }, closed), { maxItems: 100 }),
  nextCursor: trashPage.properties.nextCursor,
}, closed)
export const trashRestored = T.Object({
  trashId: id, target: trashPreviewRequest, restored: T.Literal(true),
}, closed)

export type TrashEntry = Static<typeof trashEntry>
export type MoveToTrash = Static<typeof moveToTrash>
export type TrashQuery = Static<typeof trashQuery>
