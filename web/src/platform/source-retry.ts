// Interpret the server's minimum delay separately from the client's retry
// budget. A very long delay never becomes an immediate retry via timer overflow.
const maxTimer = 2147483647

export function retryAfterMs(header: string | null, now: number) {
  if (!header) return 0
  const value = header.trim()
  if (/^[0-9]+$/.test(value)) return Number(value) * 1000
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) return 0
  return Math.max(0, date.getTime() - now)
}

type Failure = { status: number, code: string, retryable: boolean, retryAfterMs: number }

// Oversized hints stop automatic retry. Do not turn them into a timer that
// fires immediately, a permanent lock, or a fabricated shorter server limit.
function minimumDelay(failure: Failure) {
  if (failure.status !== 429 && failure.status !== 503) return 0
  const value = failure.retryAfterMs
  return Number.isSafeInteger(value) && value >= 0 && value <= maxTimer ? value : null
}

// Keep valid server limits even after the last automatic attempt. Manual
// retries must respect the same minimum, under the operation's existing key.
export function queueRetryDelay(failure: Failure, failures: number) {
  return sourceRetryDelay(failure, failures) ?? minimumDelay(failure) ?? 0
}

// Older queues could persist a far-future deadline from a malformed hint.
// Only recover representable timestamps. Invalid types still fail validation.
export function recoverRetryDeadline(notBefore: number, now: number) {
  return Number.isSafeInteger(notBefore) && notBefore - now > maxTimer ? 0 : notBefore
}

// K2 and pinned K3. Recheck known IDs and reuse the original operation on restart.
// null means stop automatic attempts and leave the journal for manual recovery.
export function sourceRetryDelay(failure: Failure, retries: number): number | null {
  const { status, code, retryable } = failure
  const minimum = minimumDelay(failure)
  if (!Number.isInteger(retries) || retries < 0 || retries >= 3 || minimum === null) return null
  const replayable = (status === 0 && code === 'NETWORK_INTERRUPTED') ||
    (status === 429 && code === 'RATE_LIMITED') || (status === 503 && code === 'TEMPORARY_FAILURE')
  return retryable && replayable ? Math.max(minimum, 1000 * 2 ** retries) : null
}
