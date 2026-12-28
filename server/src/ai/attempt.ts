import { randomUUID } from 'node:crypto'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { ModelFailure } from '../../../contracts/model-job.ts'
import { isPreviewRequest, renderedInputs, type PreviewRequest, type RenderedInputs } from '../../../contracts/model-preview.ts'
import { modelSuggestions, isModelSuggestions, type ModelSuggestions } from '../../../contracts/model-suggestions.ts'

const suggestion = modelSuggestions.properties.suggestions.items.properties
const closed = { additionalProperties: false }
const response = T.Object({
  transcript: modelSuggestions.properties.transcript,
  suggestions: T.Array(T.Object({
    inputIndices: T.Array(T.Integer({ minimum: 0, maximum: 15 }), { minItems: 1, maxItems: 16, uniqueItems: true }),
    role: suggestion.role, value: suggestion.value, reason: suggestion.reason, uncertain: suggestion.uncertain,
  }, closed), { maxItems: 256 }),
}, closed)

// No session, locator, target, configuration or raw attachment crosses this boundary.
// A deployment adapter is selected by the host. No transport is installed by default.
export const modelQuota = new Error('MODEL_QUOTA')
export type ModelAdapter = (input: RenderedInputs, signal: AbortSignal) => Promise<string>
export type Attempt<Result = ModelSuggestions> =
  | { status: 'succeeded', result: Result }
  | { status: 'failed', failure: ModelFailure }
  | { status: 'cancelled' }
type Approved = { request: PreviewRequest, renderedInputs: RenderedInputs }
const failure = (reason: ModelFailure) => ({ status: 'failed' as const, failure: reason })

function decode(text: string, scope: PreviewRequest): ModelSuggestions | null {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 1024 * 1024) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Check(response, parsed)) return null
    const result = { transcript: parsed.transcript, suggestions: parsed.suggestions.map(({ inputIndices, ...cell }) => ({
      ...cell, id: randomUUID(), sourceRefs: inputIndices.map(i => scope.sourceRefs[i]),
    })) }
    return isModelSuggestions(result, scope) ? result : null
  } catch { return null }
}

// Internal, after consuming a preview and reserving a job. The caller rechecks
// ownership under lock again at publication. Failure carries no exception text.
export async function attemptModel(approved: Approved, adapter: ModelAdapter, signal: AbortSignal,
  timeoutMs: number, current: () => Promise<boolean>, notAfter = Infinity): Promise<Attempt> {
  return guardedAttempt<ModelSuggestions>(() => {
    const { request, renderedInputs: payload } = structuredClone(approved)
    if (!isPreviewRequest(request) || !Check(renderedInputs, payload) || request.context !== payload.context ||
        request.sourceRefs.length !== payload.items.length ||
        request.sourceRefs.some((ref, i) => (ref.locator.kind === 'text' ? 'text' : 'image') !== payload.items[i]?.kind)) {
      return null
    }
    return { payload, inspect(raw) {
      const result = decode(raw, request)
      return result ? { status: 'succeeded', result } : failure('invalid_response')
    } }
  }, adapter, signal, timeoutMs, current, notAfter)
}

// Internal adapters share a single deadline and cancellation path. Each
// purpose pins its own payload and keeps its decoder entirely on the host.
type Invocation<Result> = { payload: RenderedInputs, inspect: (raw: string) => Attempt<Result> }
export async function guardedAttempt<Result>(prepare: () => Invocation<Result> | null,
  adapter: ModelAdapter, signal: AbortSignal, timeoutMs: number, current: () => Promise<boolean>,
  notAfter: number): Promise<Attempt<Result>> {
  if (signal.aborted) return { status: 'cancelled' }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) return failure('unavailable')
  const deadline = Math.min(performance.now() + timeoutMs, notAfter)
  if (!Number.isFinite(deadline) || performance.now() >= deadline) return failure('timeout')
  const job = prepare()
  if (!job) return failure('scope_changed')
  const { payload, inspect } = job
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped: Attempt<Result> | undefined
  let settle!: (outcome: Attempt<Result>) => void
  const cancelled = new Promise<Attempt<Result>>(resolve => { settle = resolve })
  function stop(outcome: Attempt<Result>) {
    if (stopped) return
    stopped = outcome
    settle(outcome)
    controller.abort()
  }
  const cancel = () => stop({ status: 'cancelled' })
  // A busy event loop may resume a promise before an overdue timer.
  function expired() {
    if (performance.now() >= deadline) stop(failure('timeout'))
    return stopped
  }
  async function execute(): Promise<Attempt<Result>> {
    const allowed = await current()
    const before = expired()
    if (before) return before
    if (allowed !== true) return failure('scope_changed')
    const raw = await adapter(payload, controller.signal)
    const after = expired()
    if (after) return after
    const outcome = inspect(raw)
    const reviewed = expired()
    if (reviewed) return reviewed
    if (outcome.status !== 'succeeded') return outcome
    const same = await current()
    const final = expired()
    if (final) return final
    if (same !== true) return failure('scope_changed')
    return outcome
  }
  try {
    signal.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => stop(failure('timeout')), Math.ceil(deadline - performance.now()))
    return await Promise.race([cancelled, execute()])
  } catch (error) {
    return expired() ?? failure(error === modelQuota ? 'quota' : 'unavailable')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}
