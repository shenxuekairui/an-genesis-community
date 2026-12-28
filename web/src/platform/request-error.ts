import { retryAfterMs } from './source-retry.ts'

export type RequestErrorKind = 'validation' | 'session' | 'permission' | 'conflict' | 'network' |
  'timeout' | 'cancelled' | 'protocol' | 'unavailable' | 'unknown'
export type WriteOutcome = boolean | 'unknown'

// Only an authoritative K1 rejection can release an operation key after dispatch.
// 408, 429, 5xx, malformed receipts and stale client generations prove no such thing.
const rejected: Readonly<Record<string, readonly number[]>> = {
  INVALID_INPUT: [400, 422], ROW_INVALID: [400, 422], EXECUTION_CONFIRM_REQUIRED: [400, 422],
  SESSION_EXPIRED: [401], FORBIDDEN: [403], READ_ONLY: [403], NOT_FOUND: [404], VERSION_CONFLICT: [409],
}
function category(code: string, status: number): RequestErrorKind {
  if (code === 'CANCELLED') return 'cancelled'
  if (code === 'TIMEOUT' || status === 408 || status === 504) return 'timeout'
  if (code === 'NETWORK_INTERRUPTED' || code === 'OFFLINE') return 'network'
  if (code.startsWith('SESSION_') || code === 'STALE_SESSION' || status === 401) return 'session'
  if (status === 403 || code === 'FORBIDDEN' || code === 'READ_ONLY') return 'permission'
  if (status === 409 || code === 'VERSION_CONFLICT') return 'conflict'
  if (status >= 500 || status === 429) return 'unavailable'
  if (code === 'INVALID_RESPONSE' || code === 'RECEIPT_PARSE_ERROR') return 'protocol'
  if (Object.hasOwn(rejected, code) || status === 400 || status === 422) return 'validation'
  return 'unknown'
}

export class SessionRequestError extends Error {
  readonly kind: RequestErrorKind
  readonly code: string
  readonly status: number
  readonly retryable: boolean
  readonly written: WriteOutcome
  readonly details: unknown
  readonly retryAfterMs: number

  constructor(code: string, status = 0, retryable = false, details?: unknown, minimumDelay = 0,
    written: WriteOutcome = 'unknown') {
    super(code)
    this.code = code
    this.kind = category(code, status)
    this.status = status
    this.retryable = retryable
    this.written = written
    this.details = details
    this.retryAfterMs = minimumDelay
    if (this.kind === 'cancelled') this.name = 'AbortError'
    if (this.kind === 'timeout') this.name = 'TimeoutError'
  }
}

export function responseError(response: Response, data: unknown, route?: string) {
  const { status } = response
  const error = (data as { error?: Record<string, unknown> } | null)?.error
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
    ? error.code : status === 401 ? 'SESSION_EXPIRED' : 'INVALID_RESPONSE'
  // Batch selection and revision undo both check the preview before committing.
  const previewWrite = ['/reports', '/handoffs', '/batches', '/batches/execute-plans', '/batches/undo'].includes(route ?? '') ||
    /^\/revisions\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/undo$/.test(route ?? '')
  // A new attributed source validates the selected parent version before inserting.
  const stalePreview = (previewWrite || route === '/sources') && status === 409 && code === 'STALE_PREVIEW'
  const refusedHandoff = route === '/handoffs' && ((status === 409 && code === 'ATTACHMENT_MISSING') ||
    (status === 413 && code === 'FILE_TOO_LARGE') || (status === 507 && code === 'QUOTA_EXCEEDED'))
  const noWrite = error?.retryable === false && (stalePreview || refusedHandoff ||
    (Object.hasOwn(rejected, code) && rejected[code]!.includes(status)))
  return new SessionRequestError(code, status, error?.retryable === true, error?.details,
    status === 429 || status === 503 ? retryAfterMs(response.headers.get('Retry-After'), Date.now()) : 0,
    noWrite ? false : 'unknown')
}

export function transportError(error: unknown, dispatched: boolean, signal?: AbortSignal) {
  const outcome = dispatched ? 'unknown' : false
  if (error instanceof SessionRequestError) {
    if (dispatched || error.written !== 'unknown') return error
    return new SessionRequestError(error.code, error.status, error.retryable, error.details, error.retryAfterMs, false)
  }
  const cause = signal?.aborted ? signal.reason : error
  if (cause instanceof Error && cause.name === 'TimeoutError') {
    return new SessionRequestError('TIMEOUT', 0, true, undefined, 0, outcome)
  }
  if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
    return new SessionRequestError('CANCELLED', 0, false, undefined, 0, outcome)
  }
  return new SessionRequestError(dispatched ? 'NETWORK_INTERRUPTED' : 'INVALID_INPUT', 0, dispatched, undefined, 0, outcome)
}
