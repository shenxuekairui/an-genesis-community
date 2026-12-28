// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { SessionRequestError } from './session-client.ts'
import { reconnect } from './reconnect.ts'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
const interrupted = new SessionRequestError('NETWORK_INTERRUPTED', 0, true)

test('an online event cannot shorten the persisted deadline or restart after cancellation', async () => {
  vi.useFakeTimers()
  const abort = new AbortController()
  const attempt = vi.fn().mockRejectedValue(interrupted)
  const done = reconnect(attempt, abort.signal, async () => Date.now() + 5000)
  const check = expect(done).rejects.toThrow('cancel')
  await vi.advanceTimersByTimeAsync(2000)
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(2999)
  expect(attempt).toHaveBeenCalledTimes(1)
  abort.abort(new Error('cancel'))
  await check
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(5000)
  expect(attempt).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

test('non-retryable failures never trigger a second request or read queue state', async () => {
  const deadline = vi.fn()
  for (const failure of [new SessionRequestError('SESSION_EXPIRED', 401, true),
    new Error('STALE_LEASE'), new SessionRequestError('INVALID_RESPONSE')]) {
    const attempt = vi.fn().mockRejectedValue(failure)
    await expect(reconnect(attempt, new AbortController().signal, deadline)).rejects.toBe(failure)
    expect(attempt).toHaveBeenCalledTimes(1)
  }
  expect(deadline).not.toHaveBeenCalled()
})
