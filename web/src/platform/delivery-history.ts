import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { openDeviceDrafts } from './device-drafts.ts'
import { getHistoryPage } from './manual-delivery.ts'

const closed = { additionalProperties: false }
export const status = T.Object({
  draftId: id, operationId: id, version: T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  state: T.Union([T.Literal('confirmed'), T.Literal('sending'), T.Literal('waiting'), T.Literal('paused'),
    T.Literal('damaged')]),
  recordId: T.Union([id, T.Null()]),
  notBefore: T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
}, closed)
const page = T.Object({ items: T.Array(status, { maxItems: 10 }), next: T.Union([id, T.Null()]) }, closed)
export type DeliveryStatus = Static<typeof status>
export type DeliveryFilter = 'all' | 'pending' | 'confirmed'

export async function readDeliveryHistory(store: Awaited<ReturnType<typeof openDeviceDrafts>>,
  before: string | null, signal: AbortSignal) {
  signal.throwIfAborted()
  const generation = store.generation
  if (before !== null && !Check(id, before)) throw new Error('INVALID_INPUT')
  const result = await getHistoryPage(generation, before)
  signal.throwIfAborted()
  if (generation !== store.generation) throw new Error('STALE_SESSION')
  if (!Check(page, result)) throw new Error('INVALID_RESPONSE')
  const { items, next } = result
  if (next !== null && (items.length !== 10 || next !== items.at(-1)?.operationId)) throw new Error('INVALID_RESPONSE')
  const keys = new Set<string>()
  const versions = new Set<string>()
  for (const item of items) {
    const version = item.draftId + '/' + item.version
    if ((item.state === 'confirmed') !== (item.recordId !== null) || before === item.operationId ||
        keys.has(item.operationId) || versions.has(version)) throw new Error('INVALID_RESPONSE')
    keys.add(item.operationId)
    versions.add(version)
  }
  return result
}

// A native page is authenticated and checked in full before filtering.
// Keep the unfiltered cursor. Bound each request even across long runs of
// confirmed entries. An empty window is not an empty account.
export async function readDeliveryWindow(store: Awaited<ReturnType<typeof openDeviceDrafts>>,
  before: string | null, signal: AbortSignal, filter: DeliveryFilter | { recordId: string }, visited: ReadonlySet<string>) {
  const generation = store.generation
  const seen = new Set(visited)
  let scanned = 0
  let cursor = before
  for (;;) {
    const page = await readDeliveryHistory(store, cursor, signal)
    signal.throwIfAborted()
    if (store.generation !== generation) throw new Error('STALE_SESSION')
    for (const item of page.items) {
      const version = item.draftId + '/' + item.version
      if (seen.has(item.operationId) || seen.has(version)) throw new Error('INVALID_RESPONSE')
      seen.add(item.operationId)
      seen.add(version)
    }
    scanned += page.items.length
    const items = page.items.filter(row => {
      if (typeof filter === 'object') return row.state === 'confirmed' && row.recordId === filter.recordId
      return filter === 'all' || (filter === 'confirmed' ? row.state === 'confirmed' : row.state !== 'confirmed')
    })
    if (items.length || !page.next || scanned >= 50) return { items, next: page.next, scanned, seen }
    cursor = page.next
  }
}
