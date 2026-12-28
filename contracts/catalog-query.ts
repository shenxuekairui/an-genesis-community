import { Type as T } from '@sinclair/typebox'
import { id } from './identity.ts'
import { folder } from './catalog.ts'
import { recordDetail } from './records.ts'

const closed = { additionalProperties: false }
const version = T.Integer({ minimum: 1, maximum: 2147483647 })
const date = T.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' })
const cursor = T.Optional(T.String({ minLength: 1, maxLength: 1024 }))
const label = T.String({ minLength: 1, maxLength: 255 })
const list = { uniqueItems: true }
const { kind, execution, filing } = recordDetail.properties

export const moveFolderRecord = T.Object({
  recordId: id, fromFolderId: id, fromBaseVersion: version, toFolderId: id, toBaseVersion: version,
}, closed)

export const catalogRecords = T.Object({
  folderId: T.Optional(id), cursor, limit: T.Optional(T.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })),
  kind: T.Optional(kind), execution: T.Optional(execution), filing: T.Optional(filing),
  sort: T.Optional(T.Union([T.Literal('occurred_desc'), T.Literal('occurred_asc'),
    T.Literal('modified_desc'), T.Literal('id_asc')])),
}, closed)

export const calendarQuery = T.Object({
  from: date, to: date, topicFolderId: T.Optional(id), topicLabel: T.Optional(label),
  includeUndated: T.Optional(T.Union([T.Literal('true'), T.Literal('false')])),
}, closed)

export const searchQuery = T.Object({
  query: T.String({ maxLength: 512 }), mode: T.Optional(T.Union([T.Literal('smart'), T.Literal('literal')])),
  cursor, limit: T.Optional(T.Integer({ minimum: 1, maximum: 100 })),
  filters: T.Optional(T.Object({
    folderId: T.Optional(id), folderKinds: T.Optional(T.Array(folder.properties.kind, list)),
    kinds: T.Optional(T.Array(T.Union([kind, T.Literal('source'), T.Literal('file'), T.Literal('unfiled_source')]), list)),
    execution: T.Optional(T.Array(execution, list)), filing: T.Optional(T.Array(filing, list)),
    availability: T.Optional(T.Array(T.Union([T.Literal('managed'), T.Literal('external'),
      T.Literal('missing'), T.Literal('untranscribed_image')]), list)),
    dateFrom: T.Optional(date), dateTo: T.Optional(date), tag: T.Optional(label),
    unfiledOnly: T.Optional(T.Boolean()), untranscribedImagesOnly: T.Optional(T.Boolean()),
  }, closed)),
}, closed)
