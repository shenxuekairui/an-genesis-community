import { expect, test } from 'vitest'
import { exampleSession as alice } from '../../contracts/examples.ts'
import { createSessionClient } from '../../web/src/platform/session-client.ts'

const bob = { ...alice, spaceId: crypto.randomUUID(), userId: crypto.randomUUID() }
const session = (account = alice, token = 'csrf-a') =>
  Response.json(account, { headers: { 'X-CSRF-Token': token } })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

function harness(...replies: Array<Response | Promise<Response>>) {
  const sent: { path: string, init: RequestInit, headers: Headers }[] = []
  const client = createSessionClient(async (url, init = {}) => {
    sent.push({ path: String(url), init, headers: new Headers(init.headers) })
    const reply = replies.shift()
    if (!reply) throw new Error('Unexpected request')
    return reply
  })
  return { client, sent }
}

test('a synchronous replacement login owns neither the old 401 nor its details', async () => {
  const body = deferred<unknown>()
  const denied = new Response(null, { status: 401 })
  let reads = 0
  denied.json = () => { reads++; return body.promise }
  const { client } = harness(session(), denied, session(bob, 'csrf-b'))
  const first = await client.login('a', 'example')
  const ready = deferred<void>()
  client.expirySignal(first).addEventListener('abort', () => {
    void client.login('b', 'example').then(() => ready.resolve(), ready.reject)
  })
  const result = expect(client.request('/preferences')).rejects.toMatchObject({ code: 'STALE_SESSION', details: undefined })
  await ready.promise
  body.resolve({ error: { code: 'PRIVATE_FAILURE', details: { owner: 'a' } } })
  await result
  expect(reads).toBe(0)
})

test('host lock on expiry preserves the cause for both picker and sources', async () => {
  const { client } = harness(session(), new Response(null, { status: 401 }))
  const account = await client.login('a', 'example')
  const sources = client.bindSources(account)
  let notices = 0
  const picker = client.bindRecordPicker(account, () => { notices++ })
  client.expirySignal(account).addEventListener('abort', () => client.lock())
  await expect(picker.port.list(null, new AbortController().signal)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
  expect(notices).toBe(1)
  expect(() => sources.assertActive()).toThrow('SESSION_EXPIRED')
})

test('only same-origin JSON requests, memory CSRF and caller-selected operation IDs leave the client', async () => {
  const { client, sent } = harness(session(), Response.json({ version: 2 }), new Response(null, { status: 204 }))
  expect(await client.login('synthetic', 'example')).toEqual(alice)
  const operationId = crypto.randomUUID()
  const options = {
    method: 'PATCH' as const, body: { baseVersion: 1 }, operationId,
    headers: { Authorization: 'forbidden' }, redirect: 'follow', credentials: 'include', cache: 'force-cache',
  }
  expect(await client.request('/preferences', options)).toEqual({ version: 2 })
  await client.logout()
  expect(sent.map(call => call.path)).toEqual(['/api/v1/sessions', '/api/v1/preferences', '/api/v1/sessions/logout'])
  for (const { init, headers } of sent) {
    expect(init).toMatchObject({ credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store' })
    expect(headers.has('Authorization')).toBe(false)
  }
  expect(sent.map(call => call.headers.get('X-CSRF-Token'))).toEqual([null, 'csrf-a', 'csrf-a'])
  expect(sent[1]!.headers.get('Idempotency-Key')).toBe(operationId)
  expect(sent[1]!.init.body).toBe('{"baseVersion":1}')
  await expect(client.request('/preferences')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
})

test('unsafe paths and attempts to bypass a serialized identity change never reach fetch', async () => {
  const { client, sent } = harness(session())
  await client.current()
  for (const path of ['https://elsewhere.invalid', '//host', '/..', '/a/../sessions', '/%2e%2e', '/a\\b',
    '/sessions?other=true', '/sessions/logout', '/session', '/device-sessions', '/preferences#no']) {
    await expect(client.request(path, { method: 'POST' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  expect(sent).toHaveLength(1)
})

test('invalid session or missing token never enables authenticated requests', async () => {
  for (const reply of [Response.json(alice), session({ ...alice, userId: 'bad' }), session(alice, '')]) {
    const { client, sent } = harness(reply)
    await expect(client.current()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    await expect(client.request('/preferences')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
    expect(sent).toHaveLength(1)
  }
})

test('local lock is synchronous even on offline logout and an unrevoked cookie cannot reopen it', async () => {
  const offline = deferred<Response>()
  const { client, sent } = harness(session(), offline.promise, session(bob, 'csrf-b'))
  await client.current()
  const logout = client.logout()
  await expect(client.request('/sessions')).rejects.toMatchObject({ code: 'SESSION_BUSY' })
  await expect(client.login('B', 'example')).rejects.toMatchObject({ code: 'SESSION_BUSY' })
  offline.reject(new Error('offline'))
  await expect(logout).rejects.toMatchObject({ code: 'NETWORK_INTERRUPTED', retryable: true })
  await expect(client.current()).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  expect(await client.login('B', 'example')).toEqual(bob)
  expect(sent).toHaveLength(3)
})

test('locking during login keeps the cookie writer exclusive and discards the late session', async () => {
  const slow = deferred<Response>()
  const { client, sent } = harness(slow.promise, session(bob, 'csrf-b'))
  const login = client.login('A', 'example')
  client.lock()
  await expect(client.login('B', 'example')).rejects.toMatchObject({ code: 'SESSION_BUSY' })
  await expect(client.request('/invitations/claim', { method: 'POST' })).rejects.toMatchObject({ code: 'SESSION_BUSY' })
  slow.resolve(session())
  await expect(login).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(client.current()).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  expect(await client.request('/invitations/claim', { method: 'POST' })).toEqual(bob)
  expect(sent).toHaveLength(2)
})

test('late success, 401 and network failure from A cannot leak data or lock B', async () => {
  const old = Array.from({ length: 3 }, () => deferred<Response>())
  const { client, sent } = harness(session(), ...old.map(item => item.promise),
    session(bob, 'csrf-b'), Response.json({ version: 1 }))
  await client.current()
  const pending = old.map(() => client.request('/preferences'))
  await client.login('B', 'example')
  old[0]!.resolve(Response.json({ private: 'A' }))
  old[1]!.resolve(new Response(null, { status: 401 }))
  old[2]!.reject(new Error('offline'))
  await Promise.all(pending.map(result => expect(result).rejects.toMatchObject({ code: 'STALE_SESSION' })))
  expect(await client.request('/preferences')).toEqual({ version: 1 })
  expect(sent.at(-1)!.headers.get('X-CSRF-Token')).toBe('csrf-b')
})

test('generation is checked again after reading the response body', async () => {
  const body = deferred<unknown>()
  const reading = deferred<void>()
  const response = new Response()
  response.json = () => {
    reading.resolve()
    return body.promise
  }
  const { client } = harness(session(), response, session(bob, 'csrf-b'))
  await client.current()
  const pending = client.request('/preferences')
  await reading.promise
  await client.login('B', 'example')
  body.resolve({ private: 'A' })
  await expect(pending).rejects.toMatchObject({ code: 'STALE_SESSION' })
})

test('active 401 closes the session even on empty responses, while conflicts retain details', async () => {
  const conflict = { code: 'VERSION_CONFLICT', retryable: false, details: { currentVersion: 2 } }
  const { client } = harness(session(), Response.json({ error: conflict }, { status: 409 }), new Response(null, { status: 401 }))
  await client.current()
  await expect(client.request('/preferences')).rejects.toMatchObject({ ...conflict, status: 409 })
  await expect(client.request('/sessions')).rejects.toMatchObject({ status: 401, code: 'SESSION_EXPIRED' })
  await expect(client.request('/sessions')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
})

test('successful password changes and resets lock the local session', async () => {
  for (const path of ['/password/change', '/password/reset']) {
    const { client } = harness(session(), new Response(null, { status: 204 }))
    await client.current()
    await client.request(path, { method: 'POST' })
    await expect(client.request('/preferences')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  }
})
