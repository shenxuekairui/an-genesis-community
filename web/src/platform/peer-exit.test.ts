// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { guardPeerExit } from './peer-exit.ts'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

function setup() {
  vi.useFakeTimers()
  const generation = crypto.randomUUID()
  const peer = 'an-genesis:editor:' + generation + ':other'
  const released = vi.fn()
  const request = vi.fn((_id: string, hold: () => Promise<void>) => hold().then(released))
  const query = vi.fn(async () => ({ held: [{ name: peer }] }))
  vi.stubGlobal('navigator', { locks: { request, query } })
  const channel = Object.assign(new EventTarget(), { postMessage: vi.fn(), close: vi.fn() })
  const open = vi.fn(function () { return channel })
  vi.stubGlobal('BroadcastChannel', open)
  const owner = new AbortController()
  const start = () => guardPeerExit(generation, () => true, owner.signal)
  return { owner, start, peer, open, channel, request, query, released }
}

test('an already revoked editor cannot register or query peers', async () => {
  const { owner, start, request, query, open } = setup()
  owner.abort()
  await expect(start()()).resolves.toBe(false)
  expect(request).not.toHaveBeenCalled()
  expect(query).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

test.each(['query', 'answer'])('abort during peer %s releases the lock and cancels the probe immediately', async phase => {
  const { owner, start, channel, query, released } = setup()
  if (phase === 'query') query.mockImplementationOnce(() => new Promise(() => {}))
  const check = start()
  const settled = vi.fn()
  void check().then(settled)
  await vi.advanceTimersByTimeAsync(0)
  expect(channel.postMessage).toHaveBeenCalledTimes(phase === 'query' ? 0 : 1)
  expect(settled).not.toHaveBeenCalled()
  owner.abort()
  await vi.advanceTimersByTimeAsync(0)
  expect(settled).toHaveBeenCalledExactlyOnceWith(false)
  expect(released).toHaveBeenCalledOnce()
  expect(channel.close).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
  await expect(check()).resolves.toBe(false)
  expect(query).toHaveBeenCalledOnce()
})

test('only a matching ready answer allows exit, and a silent peer still times out', async () => {
  const { owner, start, channel, peer } = setup()
  const check = start()
  const first = check()
  await vi.advanceTimersByTimeAsync(0)
  const { check: answer } = channel.postMessage.mock.calls[0]![0]
  channel.dispatchEvent(new MessageEvent('message', { data: { answer, id: peer, ready: true } }))
  await expect(first).resolves.toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  const next = check()
  await vi.advanceTimersByTimeAsync(0)
  channel.dispatchEvent(new MessageEvent('message', { data: { answer, id: peer, ready: true } }))
  await vi.advanceTimersByTimeAsync(2000)
  await expect(next).resolves.toBe(false)
  owner.abort()
})

test('a second editor prevents an exclusive change even if it could currently leave', async () => {
  const { owner, start, channel } = setup()
  await expect(start()(true)).resolves.toBe(false)
  expect(channel.postMessage).not.toHaveBeenCalled()
  owner.abort()
})
