import { isPinnedSource, type SourceCatalogPort } from '../../../contracts/source-catalog.ts'
import { Check } from '@sinclair/typebox/value'
import { sourceDetail, type SourceDetail } from '../../../contracts/sources.ts'
import type { CatalogWorkspacePort } from '../features/catalog/index.ts'
import { catalogPreviews } from './catalog-previews.ts'

type Load = (fileId: string, bytes: number, digest: string, signal: AbortSignal) => Promise<Blob>

export function catalogSources(sources: SourceCatalogPort, load: Load, lifetime: AbortSignal,
  guard: () => void): Pick<CatalogWorkspacePort, 'listSources' | 'readSourceVersion' | 'getPagePreviewAssets' | 'prepareOrganizePreview'> {
  const { prepare, organize, getPagePreviewAssets } = catalogPreviews(load, lifetime)
  function current(signal?: AbortSignal) {
    guard()
    lifetime.throwIfAborted()
    signal?.throwIfAborted()
    return signal ? AbortSignal.any([signal, lifetime]) : lifetime
  }
  async function pinned(sourceId: string, version: number, active: AbortSignal) {
    const key = { sourceId, version }
    const value: unknown = await sources.read(key, active)
    current(active)
    if (value === null) return null
    if (!Check(sourceDetail, value) || !isPinnedSource(value, key)) throw new Error('INVALID_RESPONSE')
    return structuredClone(value)
  }
  return {
    async listSources(signal) {
      const active = current(signal)
      const all: SourceDetail[] = []
      let after: string | null = null
      let last = ''
      const cursors = new Set<string>()
      do {
        const page = await sources.list({ limit: 100, ...(after ? { after } : {}) }, active)
        current(active)
        for (const row of page.items) {
          // K2 enforces an unbroken parent chain (db/003). Listing never
          // downloads originals. Only an explicitly opened version may do so.
          const source: unknown = structuredClone({ ...row, parentVersion: row.version === 1 ? null : row.version - 1 })
          if (row.sourceId <= last || !Check(sourceDetail, source) ||
              !isPinnedSource(source, { sourceId: row.sourceId, version: row.version })) throw new Error('INVALID_RESPONSE')
          all.push(source)
          last = row.sourceId
        }
        after = page.nextCursor
        if (after && (!page.items.length || cursors.has(after))) throw new Error('INVALID_RESPONSE')
        if (after) cursors.add(after)
      } while (after)
      return all
    },
    async readSourceVersion(sourceId, version, signal, purpose) {
      const active = current(signal)
      const value = await pinned(sourceId, version, active)
      // Organize resolves historical metadata before the user selects a page.
      // Only the detail evidence panel needs the full set of preview assets.
      if (!value || purpose === 'metadata') return value
      await prepare(value, active)
      current(active)
      return value
    },
    async prepareOrganizePreview(sourceId, version, page, signal) {
      const active = current(signal)
      if (!Number.isSafeInteger(page) || page < 1) throw new Error('INVALID_INPUT')
      const source = await pinned(sourceId, version, active)
      if (!source || source.source.kind !== 'managed' || page > source.files.length) return null
      const preview = await organize(source, page, active)
      current(active)
      return preview
    },
    getPagePreviewAssets(sourceId, version) {
      current()
      return getPagePreviewAssets(sourceId, version)
    },
  }
}
