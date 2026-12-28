import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import { selectionKey, type PreviewRequest } from '../../../contracts/model-preview.ts'
import {
  isRejectSuggestion, isRejectionReceipt, isUndoRejection, rejectionHistory as history, rejectionQuery,
  type RejectSuggestion, type RejectionHistory, type RejectionQuery, type RejectionReceipt, type UndoRejection,
} from '../../../contracts/review-rejections.ts'
import { SessionRequestError } from './request-error.ts'

type Send = (path: string, options: {
  method?: 'POST', signal: AbortSignal, operationId?: string, body?: unknown
}, status: 200) => Promise<unknown>

export type RejectionPort = ReturnType<typeof rejectionRequests>

function invalid(): never { throw new SessionRequestError('INVALID_INPUT', 0, false, undefined, 0, false) }
function unexpected(): never { throw new SessionRequestError('INVALID_RESPONSE') }

export function rejectionRequests(send: Send) {
  // Check immutable receipt fields against recent reads in this session. A
  // restored rejection can be undone by ID without loading the original job.
  const recent = new Map<string, RejectionReceipt>()
  const capacity = 2 * history.properties.items.maxItems!
  let continuation: { next: string, ids: Set<string> } | undefined
  function remember(row: RejectionReceipt) {
    recent.delete(row.rejectionId)
    recent.set(row.rejectionId, structuredClone(row))
    if (recent.size > capacity) recent.delete(recent.keys().next().value!)
  }
  function receipt(data: unknown): RejectionReceipt {
    if (!isRejectionReceipt(data)) unexpected()
    const prior = recent.get(data.rejectionId)
    if (prior && !Equal({ ...prior, reversal: prior.reversal ?? data.reversal }, data)) unexpected()
    return data
  }

  function post(path: string, body: object, signal: AbortSignal, operationId?: string) {
    signal.throwIfAborted()
    return send(path, { method: 'POST', signal, body: structuredClone(body),
      ...(operationId !== undefined && { operationId }) }, 200)
  }

  return {
    async rejectSuggestion(job: ModelJob, scope: PreviewRequest, decision: RejectSuggestion['decision'],
      operationId: string, signal: AbortSignal): Promise<RejectionReceipt> {
      const body = { scope, decision }
      if (!Check(id, operationId) || !Check(modelJob, job) || job.status !== 'succeeded' ||
          !isRejectSuggestion(body) || scope.modelId !== job.modelId) invalid()
      const { jobId } = job
      const { suggestionId, reason } = decision
      const selected = new Set(scope.sourceRefs.map(selectionKey))
      const targets = new Map(scope.targetVersions.map(row => [row.recordId, row.version]))
      const data = await post('/ai/jobs/' + jobId + '/reject', body, signal, operationId)
      signal.throwIfAborted()
      const row = receipt(data)
      const { sourceRefs, targetRef } = row.basis
      if (row.origin?.jobId !== jobId || row.origin.suggestionId !== suggestionId ||
          row.reason !== reason || row.reversal !== null ||
          sourceRefs.some(ref => !selected.has(selectionKey(ref))) ||
          (targetRef && targets.get(targetRef.recordId) !== targetRef.version)) unexpected()
      remember(row)
      return row
    },

    async undoRejection(rejectionId: string, decision: UndoRejection,
      operationId: string, signal: AbortSignal): Promise<RejectionReceipt> {
      if (!Check(id, rejectionId) || !Check(id, operationId) || !isUndoRejection(decision)) invalid()
      const { reason } = decision
      const data = await post('/review/rejections/' + rejectionId + '/undo', decision, signal, operationId)
      signal.throwIfAborted()
      const row = receipt(data)
      if (row.rejectionId !== rejectionId || row.reversal?.reason !== reason) unexpected()
      remember(row)
      return row
    },

    async rejectionHistory(query: RejectionQuery, signal: AbortSignal): Promise<RejectionHistory> {
      if (!Check(rejectionQuery, query)) invalid()
      const { before } = query
      // Several receipts may have the same millisecond stamp. Check the
      // preceding page by identity as well as chronological order.
      const previous = continuation && before === continuation.next ? continuation.ids : undefined
      let time = before && recent.get(before)?.recordedAt
      const page = await post('/review/rejections/history', query, signal)
      signal.throwIfAborted()
      if (!Check(history, page)) unexpected()
      const seen = new Set<string>()
      for (const item of page.items) {
        const row = receipt(item)
        if (row.rejectionId === before || previous?.has(row.rejectionId) || seen.has(row.rejectionId) ||
            (time && row.recordedAt > time)) unexpected()
        time = row.recordedAt
        seen.add(row.rejectionId)
      }
      if (page.next !== null && page.next !== page.items.at(-1)?.rejectionId) unexpected()
      for (const item of page.items) remember(item)
      continuation = page.next === null ? undefined : { next: page.next, ids: seen }
      return page
    },
  }
}
