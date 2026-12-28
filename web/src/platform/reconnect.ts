import { SessionRequestError } from './session-client.ts'
import { sourceRetryDelay } from './source-retry.ts'

function waitForConnection(signal: AbortSignal, deadline: number) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    let timer: number | undefined
    function stop() {
      window.clearTimeout(timer)
      window.removeEventListener('online', check)
      signal.removeEventListener('abort', cancel)
    }
    function cancel() {
      stop()
      reject(signal.reason)
    }
    function check() {
      window.clearTimeout(timer)
      const remaining = deadline - Date.now()
      if (remaining > 0) {
        timer = window.setTimeout(check, Math.min(remaining, 2147483647))
      } else if (navigator.onLine) {
        stop()
        resolve()
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    window.addEventListener('online', check)
    check()
  })
}

// One foreground operation. Never replace the caller's version or credentials.
// The outbox releases its lease before waiting and acquires a fresh one on retry.
export async function reconnect<T>(attempt: () => Promise<T>, signal: AbortSignal,
  notBefore: () => Promise<number>) {
  for (let retries = 0; ; retries++) {
    signal.throwIfAborted()
    try { return await attempt() } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof SessionRequestError)) throw error
      const delay = sourceRetryDelay(error, retries)
      if (delay === null) throw error
      const earliest = await notBefore()
      const deadline = Math.max(earliest, Date.now() + delay)
      if (!Number.isSafeInteger(deadline) || deadline > Date.now() + 2147483647) throw error
      await waitForConnection(signal, deadline)
    }
  }
}
