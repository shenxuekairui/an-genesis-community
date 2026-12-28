import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from './session-client.ts'

test('cold authorization discards stalled or misleading unauthorized responses', async () => {
  const cancel = vi.fn()
  const stream = new ReadableStream({ cancel })
  for (const body of [stream, JSON.stringify({ error: { code: 'NETWORK_INTERRUPTED' } })]) {
    const client = createSessionClient(async () => new Response(body, { status: 401 }))
    await expect(client.current()).rejects.toMatchObject({ status: 401, code: 'SESSION_EXPIRED' })
  }
  expect(cancel).toHaveBeenCalledOnce()
})

test.each(['catalog', 'original', 'send', 'picker'])('the host receives cancellation-independent expiry for %s', async kind => {
  let finish!: (reply: Response) => void
  const client = createSessionClient(async path => String(path).endsWith('/session')
    ? Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'test' } })
    : new Promise<Response>(resolve => { finish = resolve }))
  const account = await client.current()
  const lock = vi.fn()
  const expiry = client.expirySignal(account)
  expiry.addEventListener('abort', lock)
  const controller = new AbortController()
  const { signal } = controller
  const id = crypto.randomUUID()
  const request = kind === 'catalog' ? client.bindSourceBrowser(account).list({}, signal)
    : kind === 'original' ? client.bindOriginal(account)(id, 1, '0'.repeat(64), signal)
      : kind === 'picker' ? client.bindRecordPicker(account).port.list(null, signal)
        : client.bindSources(account).check(id, 1, signal)
  const rejected = expect(request).rejects.toThrow()
  controller.abort()
  let close!: () => void
  const reply = new Response(new ReadableStream({ start(ctrl) { close = () => ctrl.close() } }), { status: 401 })
  finish(reply)
  await vi.waitFor(() => expect(expiry.aborted).toBe(true))
  if (kind !== 'original') close()
  await rejected
  expect(lock).toHaveBeenCalledOnce()
  expect(() => client.expirySignal(account)).toThrow('STALE_SESSION')
})

test('a late unauthorized reply cannot revoke a fresh login to the same account', async () => {
  let finish!: (reply: Response) => void
  const client = createSessionClient(async path => String(path).endsWith('/session')
    ? Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'test' } })
    : new Promise<Response>(resolve => { finish = resolve }))
  const first = await client.current()
  const previous = client.expirySignal(first)
  const request = client.bindSourceBrowser(first).list({})
  const next = await client.current()
  const current = client.expirySignal(next)
  finish(new Response(null, { status: 401 }))
  await expect(request).rejects.toThrow('STALE_SESSION')
  expect(previous.aborted).toBe(false)
  expect(current.aborted).toBe(false)
  expect(client.expirySignal(next)).toBe(current)
})
