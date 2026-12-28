import { Type as T } from '@sinclair/typebox'
import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { isBatchAdoption, isFieldAdoption, isFieldCorrection } from '../../../contracts/review-adoption.ts'
import { recordReceipt, undo, type RecordReceipt, type Undo } from '../../../contracts/records.ts'
import { SessionRequestError } from './request-error.ts'

type Send = (path: string, options: {
  method?: 'POST', signal: AbortSignal, operationId?: string, body?: unknown
}, status: 200) => Promise<unknown>
type Issued = { saved: RecordReceipt, reason: string, pending?: { operationId: string, body: Undo } }
const closed = { additionalProperties: false }
const summary = T.Object({
  targets: T.Array(T.Object({ id, baseVersion: undo.properties.baseVersion }, closed)),
  preview: undo.properties.preview, references: T.Array(id), later: T.Array(id),
  blocked: T.Union([T.String(), T.Null()]), compensationRequired: T.Boolean(),
}, closed)
const receipt = T.Object({ ...summary.properties, items: T.Array(recordReceipt) }, closed)
function invalid(code = 'INVALID_RESPONSE'): never { throw new SessionRequestError(code) }

// Issue undo only for an actual edit made in this session. A retry after
// a lost response must reuse the original preview even if the head moved.
export function adoptionRequests(send: Send) {
  const issued = new WeakMap<RecordReceipt, Issued>()
  function writer<Input extends { scope: PreviewRequest, decision: unknown }>(
    action: 'adopt' | 'adopt-batch' | 'correct', accepts: (body: unknown) => body is Input, reason: string,
  ) {
    return async (job: ModelJob, request: PreviewRequest, decision: Input['decision'],
      operationId: string, signal: AbortSignal): Promise<RecordReceipt> => {
      const body = { scope: request, decision }
      if (!Check(id, operationId) || !Check(modelJob, job) || job.status !== 'succeeded' ||
          !accepts(body) || job.modelId !== request.modelId) invalid('INVALID_INPUT')
      signal.throwIfAborted()
      const { recordId, version } = request.targetVersions[0]!
      const result = await send('/ai/jobs/' + job.jobId + '/' + action,
        { method: 'POST', operationId, body: structuredClone(body), signal }, 200)
      signal.throwIfAborted()
      if (!Check(recordReceipt, result) || result.recordId !== recordId) invalid()
      if (action === 'adopt' && result.version === version) return result
      if (result.version !== version + 1) invalid()
      issued.set(result, { saved: { ...result }, reason })
      return result
    }
  }
  return {
    adopt: writer('adopt', isFieldAdoption, '撤销逐项复核写入'),
    adoptBatch: writer('adopt-batch', isBatchAdoption, '撤销本次批量采纳'),
    correct: writer('correct', isFieldCorrection, '撤销本次人工更正'),
    async undoAdoption(record: RecordReceipt, operationId: string, signal: AbortSignal) {
      const ticket = issued.get(record)
      if (!ticket || !Equal(ticket.saved, record) || !Check(id, operationId)) invalid('INVALID_INPUT')
      const { recordId, revisionId, version, runId } = ticket.saved
      const path = '/revisions/' + revisionId
      const targets = [{ id: recordId, baseVersion: version }]
      signal.throwIfAborted()
      if (!ticket.pending) {
        const impact = await send(path + '/impact', { signal }, 200)
        signal.throwIfAborted()
        if (!Check(summary, impact)) invalid()
        if (impact.blocked !== null || impact.compensationRequired || impact.later.length || impact.references.length ||
            !Equal(impact.targets, targets)) throw new SessionRequestError('STALE_PREVIEW', 409)
        ticket.pending ??= { operationId, body: { baseVersion: version, preview: impact.preview, reason: ticket.reason } }
      }
      if (ticket.pending.operationId !== operationId) invalid('INVALID_INPUT')
      const { body } = ticket.pending
      const result = await send(path + '/undo', { signal, operationId, method: 'POST', body: { ...body } }, 200)
      signal.throwIfAborted()
      if (!Check(receipt, result) || result.blocked !== null || result.compensationRequired || result.later.length ||
          result.references.length || result.preview !== body.preview || !Equal(result.targets, targets) ||
          result.items.length !== 1) invalid()
      const next = result.items[0]!
      if (next.recordId !== recordId || next.version !== version + 1 || next.revisionId === revisionId ||
          next.runId !== runId) invalid()
      issued.delete(record)
      return next
    },
  }
}
