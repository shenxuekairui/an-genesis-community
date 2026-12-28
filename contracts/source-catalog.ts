import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { validDirectory } from './directory.ts'
import { sourceRef } from './records.ts'
import { sourceDetail, type SourceDetail } from './sources.ts'

const closed = { additionalProperties: false }
const cursor = T.String({ minLength: 1, maxLength: 1024, pattern: '^[A-Za-z0-9._-]+$' })
export const sourceListQuery = T.Object({
  after: T.Optional(cursor), limit: T.Optional(T.Integer({ minimum: 1, maximum: 100 })),
}, closed)
export const sourceKey = T.Pick(sourceRef, ['sourceId', 'version'], closed)
const item = T.Omit(sourceDetail, ['parentVersion', 'duplicates'], closed)
export const sourcePage = T.Object({
  items: T.Array(item, { maxItems: 100 }), nextCursor: T.Union([cursor, T.Null()]),
}, closed)

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T
export type SourceListQuery = Immutable<Static<typeof sourceListQuery>>
export type SourceKey = Immutable<Static<typeof sourceKey>>
export type SourcePage = Immutable<Static<typeof sourcePage>>

// Server-side A06 input bound to one authorized account and read snapshot.
// Source text is for local search, never a permission to send it to a model.
export interface SourceCatalogPort {
  list(query: SourceListQuery, signal?: AbortSignal): Promise<SourcePage>
  read(key: SourceKey, signal?: AbortSignal): Promise<Immutable<SourceDetail> | null>
}

function aligned(row: Static<typeof item>) {
  if (!Check(sourceKey, { sourceId: row.sourceId, version: row.version })) return false
  const timestamp = Date.parse(row.createdAt)
  const parent = row.source.kind === 'text' && row.source.derivedFrom
  if (parent && (parent.sourceId === row.sourceId || parent.locator.start >= parent.locator.end)) return false
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== row.createdAt) return false
  const manifest = row.source.kind === 'managed' ? row.source.files : []
  if (manifest.length !== row.files.length || !validDirectory(manifest)) return false
  const local = new Set<string>()
  const remote = new Set<string>()
  for (const [i, slot] of row.files.entries()) {
    const file = manifest[i]
    if (!slot || !file || slot.localFileId !== file.localFileId || !Number.isSafeInteger(file.bytes) ||
        local.has(slot.localFileId) || remote.has(slot.fileId)) return false
    local.add(slot.localFileId)
    remote.add(slot.fileId)
  }
  return true
}

// Structural checks cannot prove authorization or the presence of original bytes.
export function isSourcePage(value: unknown, query: SourceListQuery): value is SourcePage {
  if (!Check(sourceListQuery, query) || !Check(sourcePage, value)) return false
  const { items, nextCursor } = value
  if (items.length > (query.limit ?? 30) || (nextCursor !== null &&
      (!items.length || nextCursor === query.after))) return false
  const ids = new Set<string>()
  for (const row of items) {
    if (!row || ids.has(row.sourceId) || !aligned(row)) return false
    ids.add(row.sourceId)
  }
  return true
}

export function isPinnedSource(value: unknown, key: SourceKey): value is Immutable<SourceDetail> {
  return Check(sourceKey, key) && Check(sourceDetail, value) &&
    value.sourceId === key.sourceId && value.version === key.version &&
    value.parentVersion === (key.version === 1 ? null : key.version - 1) && aligned(value)
}
