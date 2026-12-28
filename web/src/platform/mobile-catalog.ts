import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { catalogReads } from './catalog-reads.ts'
import { searchCatalog } from './manual-delivery.ts'

// Keep pagination proofs local to one open notebook. The native transport
// owns the session, route and page size and never receives a browser URL.
export function createMobileSearch(generation: string, life: AbortSignal) {
  const guard = () => {
    if (life.aborted || !Check(id, generation)) throw new Error('STALE_SESSION')
  }
  const reads = catalogReads(async (path, options) => {
    if (path !== '/search' || options.method !== 'POST') throw new Error('INVALID_INPUT')
    const { query, mode, cursor } = options.body as { query: string, mode: 'literal' | 'smart', cursor?: string }
    try {
      return await searchCatalog({ generation, query, mode, ...(cursor ? { cursor } : {}) })
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      throw new Error(code === 'SESSION_EXPIRED' || code === 'STALE_SESSION' ? code : 'SEARCH_UNAVAILABLE')
    }
  }, guard)
  return async (query: string, mode: 'literal' | 'smart', cursor: string | null, signal: AbortSignal) => {
    guard()
    signal.throwIfAborted()
    if (typeof query !== 'string' || !query.trim() || query.trim().length > 1024 ||
        [...query.trim()].length > 512 || /[\0\uD800-\uDFFF]/u.test(query) ||
        (mode !== 'literal' && mode !== 'smart') || (cursor !== null && !cursor)) throw new Error('INVALID_INPUT')
    return reads.search({ query, mode, filters: {}, limit: 15, cursor }, signal)
  }
}
