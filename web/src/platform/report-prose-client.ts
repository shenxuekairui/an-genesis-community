import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import { isModelList, modelPreview, type ModelList, type ModelPreview } from '../../../contracts/model-preview.ts'
import {
  isReportProsePlan, isReportProseRequest, type ReportProsePlan, type ReportProseRequest,
} from '../../../contracts/report-prose.ts'
import { SessionRequestError } from './request-error.ts'

export type ReportProseClient = {
  models(signal: AbortSignal): Promise<ModelList>
  preview(scope: ReportProseRequest, signal: AbortSignal): Promise<ModelPreview>
  confirm(preview: ModelPreview, signal: AbortSignal): Promise<ModelJob>
  status(jobId: string, signal: AbortSignal): Promise<ModelJob>
  cancel(jobId: string, signal: AbortSignal): Promise<ModelJob>
  review(jobId: string, scope: ReportProseRequest, signal: AbortSignal): Promise<ReportProsePlan>
}

type Send = (path: string, options: {
  method: 'GET' | 'POST', signal: AbortSignal, operationId?: string, body?: object,
}, transfer: { status: 200 | 202 }) => Promise<unknown>
type Attempt = { key?: string, sending?: AbortSignal }
type Ticket = Attempt & { generation: number, scope: ReportProseRequest }
type Tracked = { scope: ReportProseRequest, receipt: ModelJob, cancel: Attempt }
const base = '/reports/prose'

function invalid(): never { throw new SessionRequestError('INVALID_INPUT', 0, false, undefined, 0, false) }
function unexpected(): never { throw new SessionRequestError('INVALID_RESPONSE') }
function stale(): never { throw new SessionRequestError('STALE_RESPONSE') }

function selection(input: ReportProseRequest) {
  const scope = structuredClone(input)
  if (!isReportProseRequest(scope)) invalid()
  return scope
}

function previewOf(value: unknown, scope: ReportProseRequest): ModelPreview {
  if (!Check(modelPreview, value) || value.modelId !== scope.modelId) unexpected()
  const expiry = new Date(value.expiresAt)
  const { context, items } = value.renderedInputs
  const { ranges } = scope.selection
  if (!(expiry.getTime() > Date.now()) || expiry.toISOString() !== value.expiresAt ||
      context !== '' || items.length !== ranges.length || items.some((item, index) => {
        const { start, end } = ranges[index]!
        return item.kind !== 'text' || /[\u0000\p{Cs}\p{Bidi_Control}]/u.test(item.text) ||
          Array.from(item.text).length !== end - start
      })) unexpected()
  // The immutable display object is the only local handle for this proof.
  for (const item of items) Object.freeze(item)
  Object.freeze(items)
  Object.freeze(value.renderedInputs)
  return Object.freeze(value)
}

function receipt(value: unknown, scope: ReportProseRequest, jobId?: string): ModelJob {
  if (!Check(modelJob, value) || value.modelId !== scope.modelId || value.retryOf !== undefined ||
      (jobId !== undefined && value.jobId !== jobId)) unexpected()
  return Object.freeze(value)
}

function pending(job: ModelJob) {
  return job.status === 'queued' || job.status === 'running'
}

// Nothing schedules a retry. An explicit retry of an uncertain POST (including
// one interrupted locally) always uses its first key and identical body.
function start(attempt: Attempt, signal: AbortSignal) {
  if (attempt.sending && !attempt.sending.aborted) throw new SessionRequestError('BUSY')
  attempt.sending = signal
  return attempt.key ??= crypto.randomUUID()
}

export function reportProseClient(send: Send, guard: () => void): ReportProseClient {
  let generation = 0
  const tickets = new WeakMap<ModelPreview, Ticket>()
  const jobs = new Map<string, Tracked>()
  function active(signal: AbortSignal) {
    guard()
    signal.throwIfAborted()
  }
  function known(jobId: string) {
    const tracked = jobs.get(jobId)
    if (!Check(id, jobId) || !tracked) invalid()
    return tracked
  }

  async function update(jobId: string, signal: AbortSignal, cancel: boolean) {
    active(signal)
    const tracked = known(jobId)
    if (cancel && !pending(tracked.receipt)) invalid()
    const path = '/jobs/' + jobId
    const attempt = tracked.cancel
    const request = cancel ? { method: 'POST' as const, signal, operationId: start(attempt, signal) }
      : { method: 'GET' as const, signal }
    try {
      const data = await send(cancel ? path + '/cancel' : path, request, { status: 200 })
      active(signal)
      const next = receipt(data, tracked.scope, jobId)
      if (cancel && pending(next)) unexpected()
      // Cancellation can race a successful finish or an older running poll.
      const latest = tracked.receipt
      if ((!pending(latest) && !Equal(latest, next)) ||
          (latest.status === 'running' && next.status === 'queued')) stale()
      tracked.receipt = next
      return next
    } finally {
      if (cancel && attempt.sending === signal) delete attempt.sending
    }
  }

  return {
    async models(signal) {
      active(signal)
      const list = await send(base + '/models', { method: 'GET', signal }, { status: 200 })
      active(signal)
      if (!isModelList(list) || list.items.some(item => !item.text || item.vision)) unexpected()
      return list
    },
    async preview(input, signal) {
      active(signal)
      const current = ++generation
      const scope = selection(input)
      const data = await send(base + '/previews', { method: 'POST', signal, body: structuredClone(scope) }, { status: 200 })
      active(signal)
      if (current !== generation) stale()
      const shown = previewOf(structuredClone(data), scope)
      tickets.set(shown, { generation: current, scope })
      return shown
    },
    async confirm(preview, signal) {
      active(signal)
      const ticket = tickets.get(preview)
      if (!ticket || ticket.generation !== generation || (!ticket.key && Date.parse(preview.expiresAt) <= Date.now())) invalid()
      const operationId = start(ticket, signal)
      try {
        const body = { previewId: preview.previewId, scopeDigest: preview.scopeDigest }
        const data = await send(base + '/jobs', { method: 'POST', signal, body, operationId }, { status: 202 })
        active(signal)
        if (ticket.generation !== generation) stale()
        const job = receipt(data, ticket.scope)
        if (jobs.has(job.jobId)) unexpected()
        tickets.delete(preview)
        jobs.set(job.jobId, { scope: ticket.scope, receipt: job, cancel: {} })
        return job
      } catch (error) {
        // Authoritative rejection retires this proof. Interrupted transport or
        // an unverified receipt still requires reconciliation with the same key.
        if (ticket.sending === signal && !signal.aborted && error instanceof SessionRequestError &&
            (error.written === false || error.kind === 'session' || error.status === 403 ||
              (error.status === 409 && ['STALE_PREVIEW', 'OPERATION_REUSED'].includes(error.code)))) {
          tickets.delete(preview)
        }
        throw error
      } finally {
        if (ticket.sending === signal) delete ticket.sending
      }
    },
    status: (jobId, signal) => update(jobId, signal, false),
    cancel: (jobId, signal) => update(jobId, signal, true),
    async review(jobId, input, signal) {
      active(signal)
      const tracked = known(jobId)
      const scope = selection(input)
      if (tracked.receipt.status !== 'succeeded' || !Equal(scope, tracked.scope)) invalid()
      const plan = await send(base + '/jobs/' + jobId + '/review', { method: 'POST', signal, body: scope }, { status: 200 })
      active(signal)
      if (!isReportProsePlan(plan, tracked.scope.selection.ranges.length)) unexpected()
      return plan
    },
  }
}
