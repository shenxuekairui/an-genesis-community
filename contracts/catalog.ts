import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'
import type { RecordView } from './records.ts'

const closed = { additionalProperties: false }
const kind = T.Union([T.Literal('folder'), T.Literal('project'), T.Literal('tag'), T.Literal('series')])
const label = T.String({ minLength: 1, maxLength: 255 })
const recordIds = T.Array(id, { uniqueItems: true })
const version = T.Integer({ minimum: 1 })
export const folder = T.Object({ id, kind, label, version, recordIds, removed: T.Boolean() }, closed)
export const folderCommand = T.Union([
  T.Object({ action: T.Literal('create'), kind, label }, closed),
  T.Object({
    action: T.Union([T.Literal('link'), T.Literal('unlink'), T.Literal('remove')]),
    id, baseVersion: version, recordIds,
  }, closed),
])
export type Folder = Static<typeof folder>
export type FolderCommand = Static<typeof folderCommand>
export interface CatalogPort {
  list(query: { after?: string, limit?: number, folderId?: string }): Promise<{
    items: RecordView[], nextCursor: string | null,
    /** Only archived children whose initial split was reversed, within this page. */
    undoneSplitIds?: string[],
  }>
  folders(): Promise<Folder[]>
  mutate(input: FolderCommand): Promise<Folder>
}
