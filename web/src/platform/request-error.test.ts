import { expect, test } from 'vitest'
import { createSessionClient, SessionRequestError } from './session-client.ts'
import { responseError, transportError } from './request-error.ts'

const refusal = (code: string, status: number, retryable = false) => Response.json({
  error: { code, message: '合成拒绝', retryable, requestId: 'synthetic' },
}, { status })
const claim = (fetcher: typeof fetch) => createSessionClient(fetcher)
  .request('/invitations/claim', { method: 'POST', body: {} })

test('K1 classifies only a matching, non-retryable rejection as unwritten', async () => {
  await expect(claim(async () => refusal('INVALID_INPUT', 400))).rejects.toMatchObject({
    kind: 'validation', status: 400, retryable: false, written: false,
  })
  await expect(claim(async () => refusal('INVALID_INPUT', 504))).rejects.toMatchObject({
    kind: 'timeout', status: 504, written: 'unknown',
  })
  await expect(claim(async () => refusal('ROW_INVALID', 422, true))).rejects.toMatchObject({
    retryable: true, written: 'unknown',
  })
})

test('only an authoritative stale source parent rejection releases the first submission', async () => {
  const reply = refusal('STALE_PREVIEW', 409)
  const payload = await reply.json()
  expect(responseError(reply, payload, '/sources').written).toBe(false)
  expect(responseError(reply, payload, '/records').written).toBe('unknown')
  const busy = refusal('STALE_PREVIEW', 409, true)
  expect(responseError(busy, await busy.json(), '/sources').written).toBe('unknown')
})

test('lost or malformed receipts cannot release a dispatched operation', async () => {
  await expect(claim(async () => { throw new TypeError('private') })).rejects.toMatchObject({
    kind: 'network', code: 'NETWORK_INTERRUPTED', retryable: true, written: 'unknown',
  })
  await expect(claim(async () => new Response('{'))).rejects.toMatchObject({
    kind: 'protocol', code: 'INVALID_RESPONSE', written: 'unknown',
  })
  const aborted = new DOMException('cancelled', 'AbortError')
  expect(transportError(aborted, false)).toMatchObject({ kind: 'cancelled', written: false })
  expect(transportError(aborted, true)).toMatchObject({ kind: 'cancelled', written: 'unknown' })
  expect(transportError(aborted, true)).toBeInstanceOf(SessionRequestError)
})
