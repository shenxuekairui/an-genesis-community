import { expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient, SessionRequestError } from './session-client.ts'
import { queueRetryDelay, recoverRetryDeadline, retryAfterMs, sourceRetryDelay } from './source-retry.ts'

test('keep server minimum delay on a rate-limited K2 attempt without automatic resubmission', async () => {
  let count = 0
  const client = createSessionClient(async () => ++count === 1
    ? Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'example' } })
    : Response.json({ error: { code: 'RATE_LIMITED', retryable: true } },
        { status: 429, headers: { 'Retry-After': '12' } }))
  const bound = client.bindSources(await client.current())
  const result = await bound.create({ kind: 'text', text: '有界重试' }, crypto.randomUUID()).catch(e => e)
  expect(result).toBeInstanceOf(SessionRequestError)
  expect(sourceRetryDelay(result, 0)).toBe(12000)
  expect(sourceRetryDelay(result, 2)).toBe(12000)
  expect(sourceRetryDelay(result, 3)).toBeNull()
  expect(count).toBe(2)
})

test('support elapsed seconds and HTTP dates without overflow or negative waits', () => {
  const now = Date.UTC(2026, 1, 28)
  expect(retryAfterMs(new Date(now + 30000).toUTCString(), now)).toBe(30000)
  for (const header of [null, '-1', '0.1', 'NaN', '12s', new Date(now - 1).toUTCString()]) {
    expect(retryAfterMs(header, now)).toBe(0)
  }
  const huge = retryAfterMs('9'.repeat(350), now)
  expect(sourceRetryDelay(new SessionRequestError('TEMPORARY_FAILURE', 503, true, undefined, huge), 0)).toBeNull()
})

test('only bounded unknown or transient source outcomes can request a retry', () => {
  for (const failure of [
    new SessionRequestError('NETWORK_INTERRUPTED', 0, true),
    new SessionRequestError('TEMPORARY_FAILURE', 503, true),
  ]) {
    expect([0, 1, 2, 3, -1, 1.5].map(n => sourceRetryDelay(failure, n))).toEqual([1000, 2000, 4000, null, null, null])
  }
  for (const failure of [
    new SessionRequestError('RATE_LIMITED', 429, false),
    new SessionRequestError('SESSION_EXPIRED', 401, true),
    new SessionRequestError('VERSION_CONFLICT', 409, true),
    new SessionRequestError('QUOTA_EXCEEDED', 507, true),
    new SessionRequestError('MODEL_UNAVAILABLE', 503, true),
  ]) expect(sourceRetryDelay(failure, 0)).toBeNull()
})

test('respect a valid server minimum independently of the automatic retry budget', () => {
  const max = 2147483647
  const now = Date.UTC(2026, 11, 24)
  for (const hint of [30000, max]) {
    const error = new SessionRequestError('RATE_LIMITED', 429, true, undefined, hint)
    expect(sourceRetryDelay(error, 3)).toBeNull()
    expect(queueRetryDelay(error, 3)).toBe(hint)
    expect(recoverRetryDeadline(now + hint, now)).toBe(now + hint)
  }
  for (const hint of [Infinity, NaN, max + 1, -1, 1.1]) {
    const error = new SessionRequestError('TEMPORARY_FAILURE', 503, true, undefined, hint)
    expect(sourceRetryDelay(error, 0)).toBeNull()
    expect(queueRetryDelay(error, 0)).toBe(0)
  }
  expect(recoverRetryDeadline(now + max + 1, now)).toBe(0)
  expect(queueRetryDelay(new SessionRequestError('QUOTA_EXCEEDED', 507, true, undefined, 12000), 2)).toBe(0)
  expect(queueRetryDelay(new SessionRequestError('NETWORK_INTERRUPTED', 0, true, undefined, 12000), 2)).toBe(4000)
})

test('do not let a caller raise the authenticated upload limit or bind a different partition', async () => {
  let count = 0
  const client = createSessionClient(async () => {
    count++
    return Response.json({ ...exampleSession, maxFileBytes: 3 }, { headers: { 'X-CSRF-Token': 'example' } })
  })
  const user = await client.current()
  expect(() => client.bindSources({ ...user, spaceId: crypto.randomUUID() })).toThrow('STALE_SESSION')
  user.maxFileBytes = 100
  const port = client.bindSources(user)
  const file = new Blob(['1234'])
  await expect(port.upload(crypto.randomUUID(), crypto.randomUUID(), file, crypto.randomUUID()))
    .rejects.toThrow('FILE_TOO_LARGE')
  await expect(port.upload('../x', crypto.randomUUID(), new Blob(), crypto.randomUUID())).rejects.toThrow('INVALID_INPUT')
  expect(count).toBe(1)
})
