import {
  isPinnedSource, isSourcePage, sourceKey, sourceListQuery, type SourceCatalogPort,
} from '../../../contracts/source-catalog.ts'
import { matches } from './draft-validation.ts'

type Transport = (path: string, options: { signal?: AbortSignal }) => Promise<unknown>

// Create once per bound session. Cursors only select a page within that
// binding. Authorization and cursor scope are still checked on the server.
export function sourceBrowser(
  transport: Transport, guard: () => void, error: (code: string) => Error,
): SourceCatalogPort {
  const issued = new Set<string>()

  function active(signal?: AbortSignal) {
    guard()
    signal?.throwIfAborted()
  }

  // Reject getters without invoking them, then validate the actual values
  // used in the URL. A proxy may report different descriptors and reads.
  function snapshot<T extends object>(input: T, schema: typeof sourceKey | typeof sourceListQuery) {
    if (!matches(schema, input)) throw error('INVALID_INPUT')
    const copy = { ...input }
    if (!matches(schema, copy)) throw error('INVALID_INPUT')
    return copy
  }

  return {
    async list(input, signal) {
      active(signal)
      const query = snapshot(input, sourceListQuery)
      const params = new URLSearchParams()
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      if (query.after !== undefined) {
        if (!issued.has(query.after)) throw error('INVALID_INPUT')
        params.set('after', query.after)
      }
      const path = params.size ? '/sources?' + params : '/sources'
      let result: unknown
      try {
        result = await transport(path, signal ? { signal } : {})
      } finally {
        active(signal)
      }
      if (!isSourcePage(result, query)) throw error('INVALID_RESPONSE')
      if (result.nextCursor !== null) issued.add(result.nextCursor)
      return result
    },
    async read(input, signal) {
      active(signal)
      const key = snapshot(input, sourceKey)
      if (key.version > 999999999) throw error('INVALID_INPUT')
      let result: unknown
      try {
        result = await transport('/sources/' + key.sourceId + '?version=' + key.version, signal ? { signal } : {})
      } catch (cause) {
        if (cause && typeof cause === 'object' && 'status' in cause && cause.status === 404 &&
            'code' in cause && cause.code === 'NOT_FOUND') return null
        throw cause
      } finally {
        active(signal)
      }
      if (!isPinnedSource(result, key)) throw error('INVALID_RESPONSE')
      return result
    },
  }
}
