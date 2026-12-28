import { expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from './session-client.ts'

function session(token: string) {
  return Response.json(exampleSession, { headers: { 'X-CSRF-Token': token } })
}

test('a cancelled response still revokes the active generation on 401', async () => {
  const abort = new AbortController()
  let sent = 0
  const client = createSessionClient(async () => {
    if (++sent === 1) return session('first')
    abort.abort()
    return Response.json({ error: { code: 'SESSION_EXPIRED' } }, { status: 401 })
  })
  const port = client.bindSources(await client.current())
  await expect(client.request('/preferences', { signal: abort.signal })).rejects.toThrow()
  await expect(client.request('/preferences')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  await expect(port.check(crypto.randomUUID(), 1)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(sent).toBe(2)
})

test('401 locks before reading a slow body and its late error cannot revoke the new session', async () => {
  let begin!: () => void
  let fail!: (error: Error) => void
  const started = new Promise<void>(resolve => { begin = resolve })
  const data = new Promise<unknown>((_, reject) => { fail = reject })
  const slow = new Response(null, { status: 401 })
  slow.json = () => {
    begin()
    return data
  }
  const replies = [session('first'), slow, session('next'), Response.json({ version: 1 })]
  const client = createSessionClient(async () => replies.shift()!)
  await client.current()
  const pending = client.request('/preferences')
  await started
  await expect(client.request('/sessions')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  await client.login('example', 'example')
  fail(new Error('interrupted'))
  await expect(pending).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(await client.request('/preferences')).toEqual({ version: 1 })
  expect(replies).toHaveLength(0)
})

test.each(['retry', 'logout'])('interrupted refresh permits %s but freezes ordinary reads and writes', async action => {
  const sent: (string | null)[] = []
  const client = createSessionClient(async (_, init) => {
    sent.push(new Headers(init?.headers).get('X-CSRF-Token'))
    if (sent.length === 1) return session('first')
    if (sent.length === 2) throw new Error('offline')
    if (action === 'logout') return new Response(null, { status: 204 })
    if (sent.length === 3) return session('renewed')
    return Response.json({ version: 2 })
  })
  const port = client.bindSources(await client.current())
  await expect(client.current()).rejects.toMatchObject({ code: 'NETWORK_INTERRUPTED' })
  await expect(client.request('/preferences')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  await expect(client.request('/preferences', { method: 'PATCH', body: {} }))
    .rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  if (action === 'retry') {
    await client.current()
    expect(await client.request('/preferences')).toEqual({ version: 2 })
    expect(sent).toEqual([null, 'first', 'first', 'renewed'])
  } else {
    await client.logout()
    await expect(client.current()).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
    expect(sent).toEqual([null, 'first', 'first'])
  }
  await expect(port.check(crypto.randomUUID(), 1)).rejects.toMatchObject({ code: 'STALE_SESSION' })
})

for (const path of ['/password/change', '/password/reset']) {
  test.each(['cancelled', 'offline', 'malformed'])('%s after dispatch locks the current generation for ' + path, async mode => {
    const abort = new AbortController()
    let sent = 0
    const client = createSessionClient(async () => {
      if (++sent === 1) return session('first')
      if (mode === 'offline') throw new Error('interrupted')
      if (mode === 'malformed') return new Response('broken', { status: 200 })
      abort.abort()
      return new Response(null, { status: 204 })
    })
    const sources = client.bindSources(await client.current())
    const pending = client.request(path, { method: 'POST', signal: abort.signal })
    if (mode === 'cancelled') await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    else await expect(pending).rejects.toMatchObject({
      code: mode === 'offline' ? 'NETWORK_INTERRUPTED' : 'INVALID_RESPONSE',
    })
    await expect(client.request('/preferences')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
    await expect(sources.check(crypto.randomUUID(), 1)).rejects.toMatchObject({ code: 'STALE_SESSION' })
    expect(sent).toBe(2)
  })

  test('a cancellation before dispatch and a definitive rejection keep the generation for ' + path, async () => {
    const replies = [session('initial'), Response.json({ error: { code: 'INVALID_INPUT' } }, { status: 400 }),
      Response.json({ version: 1 })]
    const client = createSessionClient(async () => replies.shift()!)
    await client.current()
    await expect(client.request(path, { method: 'POST', signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ name: 'AbortError' })
    await expect(client.request(path, { method: 'POST' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(await client.request('/preferences')).toEqual({ version: 1 })
    expect(replies).toHaveLength(0)
  })

  test.each(['success', 'lost'])('late %s cannot invalidate a subsequent login for ' + path, async mode => {
    let resolve!: (response: Response) => void
    let reject!: (error: Error) => void
    const pending = new Promise<Response>((yes, no) => { resolve = yes; reject = no })
    const replies = [session('first'), pending, session('second'), Response.json({ version: 2 })]
    const client = createSessionClient(async () => replies.shift()!)
    await client.current()
    const old = client.request(path, { method: 'POST' })
    await client.login('example', 'example')
    if (mode === 'success') resolve(new Response(null, { status: 204 }))
    else reject(new Error('interrupted'))
    await expect(old).rejects.toMatchObject({ code: 'STALE_SESSION' })
    expect(await client.request('/preferences')).toEqual({ version: 2 })
  })
}
