import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { matchesTrashHolds, type TrashHolds } from '../../../contracts/trash-holds.ts'
import { trashPurgeRequest, trashPurged, type TrashPurgeRequest } from '../../../contracts/trash-purge.ts'
import type { SourceCatalogPort } from '../../../contracts/source-catalog.ts'
import {
  matchesTrashPreview, trashPreviewRequest, type TrashPreview, type TrashPreviewRequest,
} from '../../../contracts/trash-preview.ts'
import { trashEntry, trashSummaryPage, trashRestored, type TrashEntry } from '../../../contracts/trash.ts'
import type { RecordPickerPort } from './record-picker-port.ts'

type Row = { target: TrashPreviewRequest, label: string, entry?: TrashEntry }
type Transport = (path: string, options: {
  method?: 'POST', operationId?: string, body?: unknown, signal: AbortSignal,
}, status: 200 | 201) => Promise<unknown>
export type TrashPort = {
  list(kind: 'record' | 'source' | 'trash', after: string | null, signal: AbortSignal):
    Promise<{ items: Row[], nextCursor: string | null }>
  preview(target: TrashPreviewRequest, signal: AbortSignal): Promise<TrashPreview>
  holds(entry: TrashEntry, signal: AbortSignal): Promise<TrashHolds>
  previewPurge?(entry: TrashEntry, signal: AbortSignal): Promise<TrashHolds>
  purgeRecord?(entry: TrashEntry, body: TrashPurgeRequest, operationId: string, signal: AbortSignal): Promise<void>
  move(preview: TrashPreview, operationId: string, signal: AbortSignal): Promise<TrashEntry>
  restore(entry: TrashEntry, operationId: string, signal: AbortSignal): Promise<void>
}

function validTime(value: string) {
  const ms = value.slice(0, 23) + 'Z'
  return !ms.startsWith('0000-') && Number.isFinite(Date.parse(ms)) && new Date(ms).toISOString() === ms
}

export function trashClient(
  records: RecordPickerPort, sources: SourceCatalogPort, send: Transport,
  guard: () => void, error: (code: string) => Error,
): TrashPort {
  const limit = 30
  const cursors = new Set<string>()
  const issued = new WeakMap<TrashPreview | TrashEntry, { order: number, copy: object }>()
  const latest = new Map<string, number>()
  const reviews = new WeakMap<TrashEntry, {
    preview?: TrashHolds, copy?: TrashHolds, operation?: string,
  }>()
  let serial = 0
  function stamp(value: TrashEntry | TrashPreview) {
    return ('trashId' in value ? 'restore' : 'move') + '/' + value.target.kind + '/' + value.target.id
  }
  function remember(value: TrashEntry | TrashPreview, order: number) {
    const key = stamp(value)
    if ((latest.get(key) ?? 0) > order) throw error('INVALID_RESPONSE')
    latest.set(key, order)
    issued.set(value, { order, copy: structuredClone(value) })
  }
  const invalid = () => error('INVALID_INPUT')
  const corrupt = () => error('INVALID_RESPONSE')
  function active(signal: AbortSignal) {
    guard()
    signal.throwIfAborted()
  }
  function checkIssued(value: TrashEntry | TrashPreview) {
    const original = issued.get(value)
    if (!original || !Equal(original.copy, value) || latest.get(stamp(value)) !== original.order) throw invalid()
  }
  function check(value: TrashEntry | TrashPreview, operation: string) {
    checkIssued(value)
    if (!Check(id, operation)) throw invalid()
  }
  async function request(...args: Parameters<Transport>) {
    const { signal } = args[1]
    active(signal)
    try { return await send(...args) } finally { active(signal) }
  }
  async function holds(entry: TrashEntry, signal: AbortSignal) {
    active(signal)
    if (!Check(trashEntry, entry)) throw invalid()
    checkIssued(entry)
    const data = await request('/trash/' + entry.trashId + '/holds', { signal }, 200)
    checkIssued(entry)
    if (!matchesTrashHolds(entry, data)) throw corrupt()
    return data
  }
  const brief = (value: string) => Array.from(value.slice(0, 300).trim()).slice(0, 100).join('')
  return {
    async list(kind, after, signal) {
      active(signal)
      if (kind === 'record') {
        const page = await records.list(after, signal)
        active(signal)
        const items = page.items.map(({ id, version, body, kind: type }) => ({
          target: { kind, id, version }, label: brief(body) || (type === 'experiment' ? '实验记录' : '手记'),
        }))
        return { items, nextCursor: page.nextCursor }
      }
      if (kind === 'source') {
        const page = await sources.list({ limit, ...(after !== null ? { after } : {}) }, signal)
        active(signal)
        const items = page.items.map(({ sourceId: id, version, source }) => ({
          target: { kind, id, version },
          label: brief(source.title || (source.kind === 'text' ? source.text : source.kind === 'external'
            ? '外部来源' : source.files[0]?.name ?? '托管原件')),
        }))
        return { items, nextCursor: page.nextCursor }
      }
      if (kind !== 'trash' || (after !== null && !cursors.has(after))) throw invalid()
      const order = ++serial
      const seen = new Set<string>()
      const path = '/trash?summary=true&limit=' + limit + (after ? '&after=' + after : '')
      const data = await request(path, { signal }, 200)
      if (!Check(trashSummaryPage, data) || data.items.length > limit) throw corrupt()
      let last = after ?? ''
      const items = data.items.map(({ summary, ...entry }) => {
        if (entry.trashId <= last || !validTime(entry.deletedAt)) throw corrupt()
        last = entry.trashId
        if (seen.has(stamp(entry))) throw corrupt()
        seen.add(stamp(entry))
        return { entry, target: entry.target, label: summary + ' · ' + entry.target.id.slice(0, 8) }
      })
      if (data.nextCursor !== null) {
        if (data.nextCursor !== last || items.length !== limit) throw corrupt()
        cursors.add(last)
      }
      for (const item of items) remember(item.entry, order)
      return { items, nextCursor: data.nextCursor }
    },
    async preview(input, signal) {
      active(signal)
      const target = { ...input }
      if (!Check(trashPreviewRequest, target)) throw invalid()
      const order = ++serial
      const data = await request('/trash/preview', { method: 'POST', signal, body: target }, 200)
      if (!matchesTrashPreview(target, data)) throw corrupt()
      remember(data, order)
      return data
    },
    async move(preview, operationId, signal) {
      active(signal)
      if (!preview || !issued.has(preview) || !('counts' in preview)) throw invalid()
      check(preview, operationId)
      const body = { preview: structuredClone(preview), confirm: true }
      const order = ++serial
      const data = await request('/trash', { method: 'POST', signal, operationId, body }, 201)
      if (!Check(trashEntry, data) || !validTime(data.deletedAt) || !Equal(data.target, body.preview.target)) throw corrupt()
      remember(data, order)
      return data
    },
    holds,
    async previewPurge(entry, signal) {
      active(signal)
      if (!Check(trashEntry, entry) || entry.target.kind !== 'record') throw invalid()
      checkIssued(entry)
      const review = {}
      reviews.set(entry, review)
      const preview = await holds(entry, signal)
      active(signal)
      checkIssued(entry)
      if (reviews.get(entry) !== review) throw corrupt()
      reviews.set(entry, { preview, copy: structuredClone(preview) })
      return preview
    },
    async purgeRecord(entry, body, operationId, signal) {
      active(signal)
      if (!Check(trashEntry, entry) || entry.target.kind !== 'record' || !Check(trashPurgeRequest, body)) throw invalid()
      check(entry, operationId)
      const review = reviews.get(entry)
      if (!review?.copy || review.preview !== body.preview || !Equal(review.copy, body.preview) ||
          review.copy.holds.length || (review.operation && operationId !== review.operation)) throw invalid()
      review.operation = operationId
      const { trashId, target } = review.copy
      const data = await request('/trash/' + trashId + '/purge',
        { method: 'POST', signal, operationId, body: structuredClone(body) }, 200)
      if (!Check(trashPurged, data) || data.trashId !== trashId || !Equal(data.target, target)) throw corrupt()
      reviews.delete(entry)
      issued.delete(entry)
    },
    async restore(entry, operationId, signal) {
      active(signal)
      if (!Check(trashEntry, entry)) throw invalid()
      check(entry, operationId)
      const { trashId, target } = structuredClone(entry)
      const data = await request('/trash/' + trashId + '/restore',
        { method: 'POST', signal, operationId, body: { confirm: true } }, 200)
      if (!Check(trashRestored, data) || data.trashId !== trashId || !Equal(data.target, target)) throw corrupt()
      reviews.delete(entry)
    },
  }
}
