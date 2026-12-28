import { expect, test } from 'vitest'
import { exampleSession as alice } from '../../../contracts/examples.ts'
import type { EditPreferences, Preferences } from '../../../contracts/identity.ts'
import { createSessionClient } from './session-client.ts'

const bob = { ...alice, userId: crypto.randomUUID(), spaceId: crypto.randomUUID() }
const initial: Preferences = {
  version: 1, home: 'workbench', pins: [], aiEnabled: false, textModelId: null, visionModelId: null,
}
const changes = {
  home: 'library', pins: ['样品甲', '样品乙'], aiEnabled: false, textModelId: null, visionModelId: null,
} satisfies Omit<Preferences, 'version'>
const patch: EditPreferences = { baseVersion: 1, ...changes }
const saved: Preferences = { version: 2, ...changes }
const latest: Preferences = { ...saved, version: 3, home: 'find' }

function session(account = alice, token = 'first') {
  return Response.json(account, { headers: { 'X-CSRF-Token': token } })
}

function conflict(overrides: Record<string, unknown> = {}) {
  const details = {
    targetId: alice.spaceId, baseVersion: 1, currentVersion: 3, current: latest,
    base: initial, actions: ['reload'], ...overrides,
  }
  return Response.json({ error: { code: 'VERSION_CONFLICT', retryable: false, details } }, { status: 409 })
}

function delayed() {
  let resolve!: (reply: Response) => void
  const promise = new Promise<Response>(accept => { resolve = accept })
  return { promise, resolve }
}

async function harness(...replies: (Response | Promise<Response>)[]) {
  const sent: { path: string, init: RequestInit, headers: Headers }[] = []
  replies.unshift(session())
  const client = createSessionClient(async (path, init = {}) => {
    sent.push({ path: String(path), init, headers: new Headers(init.headers) })
    const reply = replies.shift()
    if (!reply) throw new Error('Unexpected request')
    return reply
  })
  const port = client.bindPreferences(await client.current())
  return { client, port, sent }
}

test('preferences use authenticated GET and JSON PATCH, replaying the supplied operation key', async () => {
  const { port, sent } = await harness(Response.json(initial), Response.json(saved), Response.json(saved))
  const key = crypto.randomUUID()
  expect(await port.read()).toEqual(initial)
  expect(await port.save(patch, key)).toEqual(saved)
  expect(await port.save(patch, key)).toEqual(saved)

  const calls = sent.slice(1)
  expect(calls.map(({ init }) => init.method)).toEqual(['GET', 'PATCH', 'PATCH'])
  for (const { path, init, headers } of calls) {
    expect(path).toBe('/api/v1/preferences')
    expect(init).toMatchObject({ credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store' })
    expect(headers.get('X-CSRF-Token')).toBe('first')
    expect(headers.has('Authorization')).toBe(false)
    if (init.method === 'PATCH') {
      expect(headers.get('Idempotency-Key')).toBe(key)
      expect(headers.get('Content-Type')).toBe('application/json')
      expect(JSON.parse(String(init.body))).toEqual(patch)
    } else {
      expect(headers.has('Idempotency-Key')).toBe(false)
      expect(init.body).toBeUndefined()
    }
  }
})

test('pre-aborted reads and edits never reach fetch', async () => {
  const { port, sent } = await harness()
  const signal = AbortSignal.abort()
  await expect(port.read(signal)).rejects.toThrow()
  await expect(port.save(patch, crypto.randomUUID(), signal)).rejects.toThrow()
  expect(sent).toHaveLength(1)
})

test('invalid GET data cannot advance the accepted version', async () => {
  const { port } = await harness(Response.json({ ...latest, home: 'unknown' }), Response.json(saved))
  await expect(port.read()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', details: undefined })
  expect(await port.read()).toEqual(saved)
})

test.each([alice, bob])('login as $userId invalidates pending responses and both old methods', async next => {
  const read = delayed()
  const write = delayed()
  const { client, port, sent } = await harness(
    read.promise, write.promise, session(next, 'second'), Response.json(initial),
  )
  const pendingRead = port.read()
  const pendingWrite = port.save(patch, crypto.randomUUID())
  expect(sent).toHaveLength(3)
  const fresh = client.bindPreferences(await client.login('synthetic', 'example'))
  read.resolve(Response.json(latest))
  write.resolve(conflict())
  const stale = { code: 'STALE_SESSION', details: undefined }
  await Promise.all([pendingRead, pendingWrite].map(request => expect(request).rejects.toMatchObject(stale)))
  await expect(port.read()).rejects.toMatchObject(stale)
  await expect(port.save(patch, crypto.randomUUID())).rejects.toMatchObject(stale)
  expect(sent).toHaveLength(4)
  expect(await fresh.read()).toEqual(initial)
  expect(sent.at(-1)!.headers.get('X-CSRF-Token')).toBe('second')
})

test('late GET and matching PATCH v2 cannot replace a v3 snapshot', async () => {
  const read = delayed()
  const write = delayed()
  const { port } = await harness(read.promise, write.promise, Response.json(latest))
  const pendingRead = port.read()
  const pendingWrite = port.save(patch, crypto.randomUUID())
  expect(await port.read()).toEqual(latest)
  read.resolve(Response.json(saved))
  write.resolve(Response.json(saved))
  await Promise.all([pendingRead, pendingWrite].map(request =>
    expect(request).rejects.toMatchObject({ code: 'STALE_RESPONSE', details: undefined })))
})

test('PATCH must confirm baseVersion + 1 and all submitted fields, including false, null and pin order', async () => {
  for (const difference of [
    { version: 1 }, { version: 3 }, { home: 'find' }, { pins: [...saved.pins].reverse() },
    { aiEnabled: true }, { textModelId: 'other' }, { visionModelId: 'other' },
  ]) {
    const { port } = await harness(Response.json({ ...saved, ...difference }))
    await expect(port.save(patch, crypto.randomUUID())).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  }
  const { port } = await harness(Response.json(saved))
  expect(await port.save({ baseVersion: 1, home: 'library' }, crypto.randomUUID())).toEqual(saved)
})

test('a valid conflict exposes only the base version and verified current snapshot', async () => {
  const { port } = await harness(conflict())
  const result = port.save(patch, crypto.randomUUID())
  await expect(result).rejects.toMatchObject({ status: 409, code: 'VERSION_CONFLICT' })
  await expect(result).rejects.toHaveProperty('details', { baseVersion: 1, currentVersion: 3, current: latest })
})

test('a conflict with the wrong space, base, current version or K1 schema never exposes details', async () => {
  for (const mismatch of [
    { targetId: bob.spaceId }, { targetId: undefined }, { baseVersion: 2 },
    { currentVersion: 2 }, { current: saved }, { current: null },
    { current: { ...latest, pins: ['重复', '重复'] } }, { current: { ...latest, extra: 'unexpected' } },
  ]) {
    const { port } = await harness(conflict(mismatch))
    await expect(port.save(patch, crypto.randomUUID())).rejects.toMatchObject({
      code: 'INVALID_RESPONSE', details: undefined,
    })
  }
})

test('a partial change cannot silently switch on AI or mutate pins and rebinding cannot undo newer evidence', async () => {
  const next = { ...initial, version: 2, home: 'library' }
  const { client, port, sent } = await harness(Response.json(initial),
    Response.json({ ...next, aiEnabled: true }), Response.json({ ...next, pins: ['foreign'] }),
    Response.json(next), Response.json(initial), Response.json({ ...next, home: 'find' }))
  const read = await port.read()
  read.aiEnabled = true
  const edit = { baseVersion: 1, home: 'library' } as const
  for (let i = 0; i < 2; i++) {
    await expect(port.save(edit, crypto.randomUUID())).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  }
  expect(await port.save(edit, crypto.randomUUID())).toEqual(next)
  const other = client.bindPreferences(alice)
  await expect(other.read()).rejects.toMatchObject({ code: 'STALE_RESPONSE' })
  await expect(other.read()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  await expect(other.save(edit, 'not-an-operation-id')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(other.save({ baseVersion: 2 }, crypto.randomUUID())).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(sent).toHaveLength(7)
})
