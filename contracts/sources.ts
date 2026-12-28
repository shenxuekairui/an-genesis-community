import { Type as T, type Static } from '@sinclair/typebox'
import { createSource, sourceReceipt, externalDetails } from './core.ts'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
const version = T.Integer({ minimum: 1, maximum: 2147483647 })
const note = T.String({ maxLength: 4096 })
export const sourceVersion = T.Object({
  baseVersion: version,
  change: T.Union([
    T.Object({ kind: T.Literal('note'), note }, closed),
    T.Object({ kind: T.Literal('reorder'), fileIds: T.Array(id, { minItems: 1, uniqueItems: true }) }, closed),
    T.Object({ kind: T.Literal('missing') }, closed),
    T.Object({ kind: T.Literal('location'), locator: createSource.anyOf[2].properties.locator,
      details: T.Optional(externalDetails) }, closed),
    T.Object({ kind: T.Literal('derive'), source: createSource, note: T.Optional(note) }, closed),
  ]),
}, closed)
export const sourceDetail = T.Object({
  ...sourceReceipt.properties, source: createSource, parentVersion: T.Union([version, T.Null()]),
  duplicates: T.Optional(T.Array(T.Object({ fileId: id, matches: T.Array(id) }, closed))),
  note: T.Union([note, T.Null()]), createdAt: T.String(),
}, closed)
export const slot = T.Object({ id, fileId: id }, closed)
export const versionQuery = T.Object({
  version: T.Optional(T.String({ pattern: '^[1-9][0-9]{0,8}$' })),
}, closed)
export type SourceVersion = Static<typeof sourceVersion>
export type SourceDetail = Static<typeof sourceDetail>
