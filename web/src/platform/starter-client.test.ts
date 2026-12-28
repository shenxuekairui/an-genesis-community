import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { isTemplateVersion, type TemplateVersion } from '../../../contracts/template-version.ts'
import { createGeneralExperimentStarterTemplate } from '../../../modules/templates/index.ts'
import { createSessionClient } from './session-client.ts'

const route = '/api/v1/record-templates'
const uuid = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const templateId = uuid(100)
const operation = uuid(101)
const retirement = uuid(102)
const key = 'general_experiment_run'
const invalid = { code: 'INVALID_INPUT' }
const mismatch = { code: 'INVALID_RESPONSE' }
const stale = { code: 'STALE_SESSION' }
const cancelled = { name: 'AbortError' }

function snapshot(): TemplateVersion {
  const content = createGeneralExperimentStarterTemplate()
  const pins = content.modules.flatMap(section => section.fields).map((field, index) => ({
    key: field.key, version: 1, fieldId: uuid(200 + index), fieldVersionId: uuid(300 + index),
  }))
  const first = { templateId, content, pins, version: 1, removed: false }
  if (!isTemplateVersion(first)) throw new Error('Invalid synthetic template')
  return first
}

const current = snapshot()
const removed = { ...current, version: 2, removed: true }
const summary = { templateId, version: 1, title: current.content.title, removed: false }
const firstPage = { items: [summary], next: templateId }
const created = (data: unknown) => Response.json(data, { status: 201 })

async function bind(...answers: (Response | Promise<Response>)[]) {
  const calls: { url: string, init: RequestInit }[] = []
  const lifetime = new AbortController()
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') {
      return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'alpha' } })
    }
    if (url === '/api/v1/sessions') {
      return Response.json({ ...exampleSession, userId: uuid(8), spaceId: uuid(9) },
        { headers: { 'X-CSRF-Token': 'beta' } })
    }
    calls.push({ url: String(url), init: init! })
    const reply = answers.shift()
    if (!reply) throw new Error('Unexpected template request')
    return reply
  })
  const account = await client.current()
  return { client, account, calls, lifetime, port: client.bindTemplates(account, lifetime.signal) }
}

function deferred() {
  let resolve!: (reply: Response) => void
  const answer = new Promise<Response>(done => { resolve = done })
  return { answer, resolve }
}

test('install and remove use only the key and issued version, and preserve historical reads', async () => {
  const { port, calls } = await bind(created(current), created(removed), Response.json(removed), Response.json(current))
  const installed = await port.install(key, operation)
  expect(installed).toStrictEqual(current)
  const retired = await port.remove(installed, retirement)
  expect(retired).toStrictEqual(removed)
  expect(await port.read(templateId)).toStrictEqual(removed)
  expect(await port.read(templateId, 1)).toStrictEqual(current)
  await expect(port.remove(retired, uuid(103))).rejects.toMatchObject(invalid)
  expect(calls.map(call => call.url)).toEqual([
    route + '/starters', route, route + '/' + templateId, route + '/' + templateId + '?version=1',
  ])
  expect(calls.map(({ init }) => init.body && JSON.parse(String(init.body)))).toEqual([
    { key }, { action: 'remove', templateId, baseVersion: 1 }, undefined, undefined,
  ])
  for (const [i, { init }] of calls.entries()) {
    expect(init).toMatchObject({
      method: i < 2 ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin',
      mode: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('alpha')
    expect(headers.get('Idempotency-Key')).toBe([operation, retirement, null, null][i])
  }
})

test('retrying an interrupted installation reuses the operation and the exact payload', async () => {
  const failure = Response.json({ error: { code: 'TEMPORARY_FAILURE', retryable: true } }, { status: 503 })
  const { port, calls } = await bind(failure, created(current))
  await expect(port.install(key, operation)).rejects.toMatchObject({ code: 'TEMPORARY_FAILURE', retryable: true })
  expect(calls).toHaveLength(1)
  expect(await port.install(key, operation)).toEqual(current)
  expect(calls.map(({ init }) => [new Headers(init.headers).get('Idempotency-Key'), JSON.parse(String(init.body))]))
    .toEqual([[operation, { key }], [operation, { key }]])
})

test('invalid keys, identifiers, versions, guessed cursors and bindings never reach the network', async () => {
  const { account, client, port, calls, lifetime } = await bind()
  expect(() => client.bindTemplates({ ...account, spaceId: uuid(99) }, lifetime.signal)).toThrow('STALE_SESSION')
  for (const bad of ['__proto__', 'not_in_catalog', '../record-templates', key + '\u0000', key + '?space=beta']) {
    await expect(port.install(bad, operation)).rejects.toMatchObject(invalid)
  }
  await expect(port.install(key, 'bad-key')).rejects.toMatchObject(invalid)
  await expect(port.read(templateId + '?version=2')).rejects.toMatchObject(invalid)
  for (const version of [0, -1, 1.5, NaN, 2147483648]) {
    await expect(port.read(templateId, version)).rejects.toMatchObject(invalid)
  }
  await expect(port.list(templateId)).rejects.toMatchObject(invalid)
  expect(calls).toHaveLength(0)
})

test('install validates the exact built-in content, first version and ordered pins before issuing a handle', async () => {
  const changed = snapshot()
  changed.content.modules[0]!.fields[0]!.definition.label = '合成替换字段'
  const repinned = snapshot()
  repinned.pins[0]!.version = 2
  const invalidReplies = [
    created(changed), created(repinned), created({ ...current, version: 2 }), created(removed),
    created({ ...current, pins: current.pins.toReversed() }), Response.json(current),
  ]
  const { calls, port } = await bind(...invalidReplies)
  for (const i of invalidReplies.keys()) await expect(port.install(key, uuid(400 + i))).rejects.toMatchObject(mismatch)
  expect(calls).toHaveLength(invalidReplies.length)
})

test('reads reject a wrong template, wrong requested revision and unrelated extra properties', async () => {
  const { port } = await bind(Response.json({ ...current, templateId: uuid(42) }), Response.json(removed),
    Response.json({ ...current, spaceId: exampleSession.spaceId }))
  await expect(port.read(templateId)).rejects.toMatchObject(mismatch)
  await expect(port.read(templateId, 1)).rejects.toMatchObject(mismatch)
  await expect(port.read(templateId)).rejects.toMatchObject(mismatch)
})

test('only an unchanged object issued by this binding can request removal', async () => {
  const { client, account, lifetime, calls, port } = await bind(Response.json(current), Response.json(current), created(removed))
  const other = client.bindTemplates(account, lifetime.signal)
  const issued = await port.read(templateId)
  await expect(other.remove(issued, retirement)).rejects.toMatchObject(invalid)
  await expect(port.remove(structuredClone(issued), retirement)).rejects.toMatchObject(invalid)
  await expect(port.remove(issued, '../bad')).rejects.toMatchObject(invalid)
  issued.pins[0]!.fieldVersionId = uuid(810)
  await expect(port.remove(issued, retirement)).rejects.toMatchObject(invalid)
  expect(calls).toHaveLength(1)
  const fresh = await port.read(templateId)
  expect(await port.remove(fresh, retirement)).toEqual(removed)
  expect(calls).toHaveLength(3)
})

test('a missing slot or accessor cannot impersonate the unchanged pin layout', async () => {
  const { port, calls } = await bind(Response.json(current), Response.json(current))
  const sparse = await port.read(templateId)
  expect(Reflect.deleteProperty(sparse.pins, '0')).toBe(true)
  expect(sparse.pins).toHaveLength(current.pins.length)
  await expect(port.remove(sparse, retirement)).rejects.toMatchObject(invalid)

  const changed = await port.read(templateId)
  const getter = vi.fn(() => current.pins[0])
  Object.defineProperty(changed.pins, '0', { enumerable: true, get: getter })
  await expect(port.remove(changed, retirement)).rejects.toMatchObject(invalid)
  expect(getter).not.toHaveBeenCalled()
  expect(calls).toHaveLength(2)
})

test('a removal receipt must advance exactly one revision and keep all original content and pins', async () => {
  const repinned = snapshot()
  repinned.pins.at(-1)!.fieldId = uuid(840)
  const bad = [
    { ...removed, removed: false }, { ...removed, version: 3 }, { ...removed, templateId: uuid(14) },
    { ...removed, content: { ...current.content, title: '换名' } }, { ...removed, pins: repinned.pins },
  ]
  for (const receipt of bad) {
    expect(isTemplateVersion(receipt)).toBe(true)
    const { port } = await bind(Response.json(current), created(receipt))
    const initial = await port.read(templateId)
    await expect(port.remove(initial, retirement)).rejects.toMatchObject(mismatch)
  }
})

test('paging allows only issued cursors, ordered live heads and responses advancing beyond the cursor', async () => {
  const next = { ...summary, templateId: uuid(110) }
  const last = { items: [next], next: null }
  const { client, account, lifetime, port, calls } = await bind(Response.json(firstPage), Response.json(last),
    Response.json(firstPage), Response.json({ items: [{ ...next, removed: true, version: 2 }], next: next.templateId }),
    Response.json({ items: [next, summary], next: templateId }))
  expect(await port.list()).toEqual(firstPage)
  const other = client.bindTemplates(account, lifetime.signal)
  await expect(other.list(templateId)).rejects.toMatchObject(invalid)
  expect(calls).toHaveLength(1)
  expect(await port.list(templateId)).toEqual(last)
  expect(calls.map(call => call.url)).toEqual([route, route + '?after=' + templateId])
  await expect(port.list(templateId)).rejects.toMatchObject(mismatch)
  await expect(port.list()).rejects.toMatchObject(mismatch)
  await expect(port.list(next.templateId)).rejects.toMatchObject(invalid)
  await expect(port.list()).rejects.toMatchObject(mismatch)
  expect(calls).toHaveLength(5)
})

test('pre-cancellation avoids dispatch and lifetime cancellation discards a buffered install reply', async () => {
  const pending = deferred()
  const { calls, lifetime, port } = await bind(pending.answer)
  const stop = new AbortController()
  stop.abort()
  await expect(port.install(key, operation, stop.signal)).rejects.toMatchObject(cancelled)
  await expect(port.read(templateId, 1, stop.signal)).rejects.toMatchObject(cancelled)
  await expect(port.list(undefined, stop.signal)).rejects.toMatchObject(cancelled)
  expect(calls).toHaveLength(0)
  const write = port.install(key, operation, new AbortController().signal)
  await vi.waitFor(() => expect(calls).toHaveLength(1))
  const result = expect(write).rejects.toMatchObject(cancelled)
  lifetime.abort()
  expect(calls[0]!.init.signal?.aborted).toBe(true)
  pending.resolve(created(current))
  await result
  await expect(port.read(templateId)).rejects.toMatchObject(cancelled)
  expect(calls).toHaveLength(1)
})

test.each(['refresh', 'login'])('a late success cannot revive an old binding after %s', async change => {
  const pending = deferred()
  const nextHead = change === 'refresh' ? current : { ...current, templateId: uuid(123) }
  const { account, client, calls, lifetime, port } = await bind(
    Response.json(current), pending.answer, Response.json(nextHead),
  )
  const first = await port.read(templateId)
  const write = port.remove(first, retirement)
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  const rejected = expect(write).rejects.toMatchObject(stale)
  const next = change === 'refresh' ? await client.current() : await client.login('beta', 'synthetic')
  expect(next.spaceId === account.spaceId).toBe(change === 'refresh')
  pending.resolve(created(removed))
  await rejected
  await expect(port.install(key, operation)).rejects.toMatchObject(stale)
  const fresh = client.bindTemplates(next, lifetime.signal)
  await expect(fresh.remove(first, retirement)).rejects.toMatchObject(invalid)
  expect(calls).toHaveLength(2)
  expect(await fresh.read(nextHead.templateId)).toEqual(nextHead)
  expect(new Headers(calls[2]!.init.headers).get('X-CSRF-Token')).toBe(change === 'refresh' ? 'alpha' : 'beta')
})

test('a 401 expires the session even when a template read has already been cancelled', async () => {
  const pending = deferred()
  const { account, client, port, calls } = await bind(pending.answer)
  const expiry = client.expirySignal(account)
  const request = new AbortController()
  const read = port.read(templateId, undefined, request.signal)
  await vi.waitFor(() => expect(calls).toHaveLength(1))
  const rejected = expect(read).rejects.toThrow()
  request.abort()
  expect(calls[0]!.init.signal?.aborted).toBe(true)
  pending.resolve(new Response(null, { status: 401 }))
  await rejected
  expect(expiry.aborted).toBe(true)
  await expect(port.list()).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
  expect(calls).toHaveLength(1)
})
