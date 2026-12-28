import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from './session-client.ts'

const file = crypto.randomUUID()
const digest = createHash('sha256').update('abc').digest('hex')
function response(body: string, overrides = {}) {
  return new Response(body, { headers: {
    'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment', ...overrides,
  } })
}
function login() {
  return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
}

test('an original is available only after transfer authorization, exact byte count and digest', async () => {
  const queue = [
    response('abd'), response('abcd'), response('ab'), response('abc', { 'Content-Type': 'text/html' }),
    response('abc', { 'Content-Length': '2' }), response('abc', { 'Content-Disposition': 'inline' }),
    response('abc', { 'Content-Range': 'bytes 0-2/3' }), response('abc'),
  ]
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return login()
    expect(url).toBe('/api/v1/files/' + file + '/content')
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('synthetic')
    expect(init?.cache).toBe('no-store')
    return queue.shift()!
  })
  const read = client.bindOriginal(await client.current())
  const signal = new AbortController().signal
  await expect(read('../x', 3, digest, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(read(file, exampleSession.maxFileBytes + 1, digest, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  for (let i = 0; i < 7; i++) {
    await expect(read(file, 3, digest, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  }
  expect(await (await read(file, 3, digest, signal)).text()).toEqual('abc')
  expect(queue).toHaveLength(0)
})

test('login changes during streaming revoke the prior read even for a matching file', async () => {
  let release!: (value: Response) => void
  const client = createSessionClient(async url => url === '/api/v1/session' ? login() :
    await new Promise<Response>(resolve => { release = resolve }))
  const read = client.bindOriginal(await client.current())
  const attempt = read(file, 3, digest, new AbortController().signal)
  await client.current()
  release(response('abc'))
  await expect(attempt).rejects.toMatchObject({ code: 'STALE_SESSION' })
})

// Zero high-water mark makes every pull an explicit read by the client.
// An unexpected read ends immediately, including on the old JSON error path.
function tracked(status: number, body: string) {
  const calls = { pulls: 0, cancellations: 0 }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      calls.pulls++
      controller.enqueue(new TextEncoder().encode(body))
      controller.close()
    },
    cancel() { calls.cancellations++ },
  }, { highWaterMark: 0 })
  const headers = status === 200 ? response('').headers : new Headers({ 'Content-Type': 'application/json' })
  return { calls, reply: new Response(stream, { status, headers }) }
}

test('a successful response arriving after relogin is discarded without opening its stream', async () => {
  const { calls, reply } = tracked(200, 'abc')
  let release!: (value: Response) => void
  const waiting = new Promise<Response>(resolve => { release = resolve })
  const client = createSessionClient(async url => url === '/api/v1/session' ? login() : waiting)
  const read = client.bindOriginal(await client.current())
  const result = read(file, 3, digest, new AbortController().signal).catch(error => error)
  try {
    await client.current()
    release(reply)
    expect(await result).toMatchObject({ code: 'STALE_SESSION' })
    expect(calls).toEqual({ pulls: 0, cancellations: 1 })
  } finally {
    release(reply)
    await reply.body?.cancel().catch(() => {})
  }
})

test.each(['lock', 'refresh'])('%s cancels a stalled original before any more bytes arrive', async change => {
  let pulls = 0
  let cancellations = 0
  let stream!: ReadableStreamDefaultController<Uint8Array>
  let stalled!: () => void
  const waiting = new Promise<void>(resolve => { stalled = resolve })
  const reply = new Response(new ReadableStream<Uint8Array>({
    start(controller) { stream = controller },
    pull(controller) {
      if (++pulls === 1) controller.enqueue(new TextEncoder().encode('a'))
      else stalled()
    },
    cancel() { cancellations++ },
  }, { highWaterMark: 0 }), { headers: response('').headers })
  const client = createSessionClient(async url => url === '/api/v1/session' ? login() : reply)
  const read = client.bindOriginal(await client.current())
  const result = read(file, 3, digest, new AbortController().signal).catch(error => error)
  try {
    await Promise.race([waiting, result])
    expect(pulls).toBe(2)
    if (change === 'lock') client.lock()
    else await client.current()
    // Drain the current turn without a wall-clock threshold or releasing the stalled read.
    await setImmediate()
    expect(cancellations).toBe(1)
    expect(reply.body?.locked).toBe(false)
    expect(await result).toMatchObject({ code: 'STALE_SESSION' })
  } finally {
    if (!cancellations) stream.close()
    await result
  }
})

test.each([401, 404, 500])('HTTP %i cancels the error body without unbounded reads or private details', async status => {
  const { calls, reply } = tracked(status, JSON.stringify({
    error: { code: 'FORBIDDEN', details: { private: 'untrusted response' } },
  }))
  const client = createSessionClient(async url => url === '/api/v1/session' ? login() : reply)
  const read = client.bindOriginal(await client.current())
  const signal = new AbortController().signal
  try {
    const error = await read(file, 3, digest, signal).catch(reason => reason)
    expect(error).toMatchObject({ status })
    expect(error.details).toBeUndefined()
    expect(calls).toEqual({ pulls: 0, cancellations: 1 })
    if (status === 401) {
      expect(error.code).toBe('SESSION_EXPIRED')
      await expect(read(file, 3, digest, signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
    }
  } finally {
    await reply.body?.cancel().catch(() => {})
  }
})

test('a lengthless 200 response is cancelled on the first byte beyond the manifest', async () => {
  let pulls = 0
  let cancellations = 0
  const reply = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++pulls === 1) controller.enqueue(new TextEncoder().encode('abcd'))
      else controller.error(new Error('Unexpected read past manifest'))
    },
    cancel() { cancellations++ },
  }, { highWaterMark: 0 }), { headers: response('').headers })
  const client = createSessionClient(async url => url === '/api/v1/session' ? login() : reply)
  const read = client.bindOriginal(await client.current())
  try {
    await expect(read(file, 3, digest, new AbortController().signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect({ pulls, cancellations }).toEqual({ pulls: 1, cancellations: 1 })
    expect(reply.body?.locked).toBe(false)
  } finally {
    await reply.body?.cancel().catch(() => {})
  }
})

test('zero byte originals require a matching receipt and an empty transfer', async () => {
  const empty = createHash('sha256').update('').digest('hex')
  const queue = [response('a'), response(''), response('')]
  const client = createSessionClient(async url => url === '/api/v1/session' ? login() : queue.shift()!)
  const read = client.bindOriginal(await client.current())
  const signal = new AbortController().signal
  await expect(read(file, -1, empty, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(read(file, 0, empty, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  await expect(read(file, 0, digest, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  expect((await read(file, 0, empty, signal)).size).toBe(0)
  expect(queue).toHaveLength(0)
})
