import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../../contracts/identity.ts'
import {
  matchesQuantity, structuredPage, structuredRequest, validCriteria, type StructuredRequest, type StructuredPage,
} from '../../../../contracts/structured-search.ts'
import {
  storedView, validViewCommand, viewPage, viewQuery, type StoredView, type ViewCommand, type ViewPage, type ViewQuery,
} from '../../../../contracts/structured-views.ts'
import type { CatalogWorkspacePort } from '../catalog/index.ts'

export type Send = (path: string, options: {
  method: 'POST', body: unknown, signal: AbortSignal, operationId?: string,
}, status: number) => Promise<unknown>

export type StructuredPort = {
  query(input: StructuredRequest, signal: AbortSignal): Promise<StructuredPage>
  list(input: ViewQuery, signal: AbortSignal): Promise<ViewPage>
  save(input: ViewCommand, operation: string, signal: AbortSignal): Promise<StoredView>
}

export function searchPort(port?: CatalogWorkspacePort | null) {
  return (port as (CatalogWorkspacePort & { structured?: StructuredPort }) | null | undefined)?.structured
}

function requireResponse(valid: boolean): asserts valid {
  if (!valid) throw new Error('INVALID_RESPONSE')
}

export function createStructuredPort(send: Send, guard: () => void): StructuredPort {
  const cursors = new Map<string, { scope: object, last: string, offset: number }>()
  async function post(path: string, body: object, signal: AbortSignal, operationId?: string) {
    guard()
    signal.throwIfAborted()
    try {
      return await send('/search/' + path, { method: 'POST', body, signal, ...(operationId && { operationId }) },
        operationId ? 201 : 200)
    } finally {
      guard()
      signal.throwIfAborted()
    }
  }

  function page(scope: object, token?: string) {
    const prior = token ? cursors.get(token) : undefined
    if (token && (!prior || !Equal(prior.scope, scope))) throw new Error('INVALID_INPUT')
    return (ids: string[], next: string | null, limit: number, total?: number) => {
      const count = (prior?.offset ?? 0) + ids.length
      requireResponse(ids.length <= limit && ids.every((id, i) => id > (ids[i - 1] ?? prior?.last ?? '')) &&
        (next === null || (next !== token && ids.length === limit)) &&
        (total === undefined || (next === null ? total === count : total > count)))
      if (next) {
        const known = cursors.get(next)
        requireResponse(!known || (Equal(known.scope, scope) && known.last === ids.at(-1) && known.offset === count))
        cursors.set(next, { scope: structuredClone(scope), last: ids.at(-1)!, offset: count })
      }
    }
  }

  return {
    async query(input, signal) {
      if (!Check(structuredRequest, input) || !validCriteria(input.criteria)) throw new Error('INVALID_INPUT')
      const { mode, criteria } = input
      const validate = page({ mode, criteria }, input.cursor)
      const data = await post('structured', input, signal)
      requireResponse(Check(structuredPage, data) && data.mode === mode && Equal(data.criteria, criteria) &&
        data.distinctRunCount <= data.totalMatched && (data.includesChecked !== undefined) === !!input.checkRecordId &&
        data.items.every(item => item.sources.length <= item.sourceCount &&
          (!criteria.execution || item.execution === criteria.execution) &&
          (!criteria.field || (item.value && matchesQuantity(criteria.field, item.value) &&
            (mode === 'original' || item.value.status === 'confirmed')))))
      validate(data.items.map(hit => hit.recordId), data.nextCursor, input.limit ?? 30, data.totalMatched)
      return data
    },
    async list(input, signal) {
      if (!Check(viewQuery, input)) throw new Error('INVALID_INPUT')
      const validate = page({ pinnedOnly: !!input.pinnedOnly }, input.cursor)
      const data = await post('views/list', input, signal)
      requireResponse(Check(viewPage, data) && data.items.every(view => !view.removed &&
        (!input.pinnedOnly || view.settings.pinned) && validCriteria(view.settings.criteria)))
      validate(data.items.map(view => view.id), data.nextCursor, 30)
      return data
    },
    async save(input, operation, signal) {
      if (!validViewCommand(input) || !Check(id, operation)) throw new Error('INVALID_INPUT')
      const data = await post('views', input, signal, operation)
      requireResponse(Check(storedView, data) && data.removed === (input.action === 'remove') &&
        (input.action === 'create' ? data.version === 1 : data.id === input.id && data.version === input.baseVersion + 1) &&
        (input.action === 'remove' || Equal(input.settings, data.settings)))
      return data
    },
  }
}
