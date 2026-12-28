import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import type { CreateSource, Session, SourceReceipt } from '../../contracts/core.ts'
import { exampleSession as alice, partialReceipt } from '../../contracts/examples.ts'
import { createSessionClient } from '../../web/src/platform/session-client.ts'

const bob: Session = { ...alice, userId: crypto.randomUUID(), spaceId: crypto.randomUUID() }
const { sourceId } = partialReceipt
const slot = partialReceipt.files[0]!
const { fileId, localFileId } = slot
const verified: SourceReceipt = { ...partialReceipt, files: [{ ...slot, state: 'verified' }] }
const raw = Uint8Array.of(0, 255, 128, 13, 10, 0, 65)
const bytes = new Blob([raw], { type: 'image/jpeg' })
const source: CreateSource = {
  kind: 'managed', files: [{
    localFileId, name: '合成🧪.jpg', mediaType: bytes.type, bytes: bytes.size,
    sha256: createHash('sha256').update(raw).digest('hex'),
  }],
}
const createKey = crypto.randomUUID()
const uploadKey = crypto.randomUUID()

function session(account = alice, token = 'csrf-first') {
  return Response.json(account, { headers: { 'X-CSRF-Token': token } })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

function harness(...replies: (Response | Promise<Response>)[]) {
  const sent: { path: string, init: RequestInit, headers: Headers }[] = []
  const client = createSessionClient(async (url, init = {}) => {
    sent.push({ path: String(url), init, headers: new Headers(init.headers) })
    const reply = replies.shift()
    if (!reply) throw new Error('Unexpected request')
    return reply
  })
  return { client, sent }
}

test('retries preserve independent keys, CSRF and exact file bytes while the receipt is pinned to its version', async () => {
  const { client, sent } = harness(
    session(), Response.json(partialReceipt, { status: 201 }), Response.json(partialReceipt),
    Response.json(verified), Response.json(verified), Response.json(verified, { status: 201 }),
  )
  const port = client.bindSources(await client.current())
  expect(await port.create(source, createKey)).toEqual(partialReceipt)
  expect(await port.check(sourceId, 1)).toEqual(partialReceipt)
  expect(await port.upload(sourceId, fileId, bytes, uploadKey)).toEqual(verified)
  expect(await port.upload(sourceId, fileId, bytes, uploadKey)).toEqual(verified)
  expect(await port.create(source, createKey)).toEqual(verified)

  const root = '/api/v1/sources'
  const upload = root + '/' + sourceId + '/files/' + fileId
  const calls = sent.slice(1)
  expect(calls.map(({ path, init, headers }) => [init.method, path, headers.get('Idempotency-Key')])).toEqual([
    ['POST', root, createKey], ['GET', root + '/' + sourceId + '/receipt?version=1', null],
    ['PUT', upload, uploadKey], ['PUT', upload, uploadKey], ['POST', root, createKey],
  ])
  for (const { init, headers } of calls) {
    expect(init).toMatchObject({ credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store' })
    expect(headers.get('X-CSRF-Token')).toBe('csrf-first')
    expect(headers.has('Authorization')).toBe(false)
    if (init.method === 'PUT') {
      expect(headers.get('Content-Type')).toBe('application/octet-stream')
      expect(new Uint8Array(await new Response(init.body).arrayBuffer())).toEqual(raw)
    } else if (init.method === 'POST') {
      expect(headers.get('Content-Type')).toBe('application/json')
      expect(init.body).toBe(JSON.stringify(source))
    } else {
      expect(init.body).toBeUndefined()
    }
  }
})

test('a 2xx response alone cannot confirm creation, receipt lookup or upload', async () => {
  const { client, sent } = harness(
    session(), Response.json(partialReceipt, { status: 202 }), new Response(null, { status: 204 }),
    Response.json({ ...verified, files: [{ ...slot, state: 'unknown' }] }),
    Response.json(verified, { status: 202 }),
  )
  const port = client.bindSources(await client.current())
  await expect(port.create(source, createKey)).rejects.toThrow()
  await expect(port.check(sourceId, 1)).rejects.toThrow()
  await expect(port.check(sourceId, 1)).rejects.toThrow()
  await expect(port.upload(sourceId, fileId, bytes, uploadKey)).rejects.toThrow()
  expect(sent).toHaveLength(5)
})

test('rejects mismatched source, version, and PUT receipts that do not uniquely confirm the target', async () => {
  const different = { ...verified, sourceId: crypto.randomUUID() }
  const otherFile = { localFileId: crypto.randomUUID(), fileId: crypto.randomUUID(), state: 'verified' }
  const { client, sent } = harness(
    session(), Response.json(different), Response.json({ ...verified, version: 2 }),
    Response.json(different), Response.json({ ...verified, files: [otherFile] }),
    Response.json({ ...verified, files: [slot, otherFile] }),
    Response.json({ ...verified, files: [...verified.files, { ...otherFile, fileId }] }),
  )
  const port = client.bindSources(await client.current())
  await expect(port.check(sourceId, 1)).rejects.toThrow()
  await expect(port.check(sourceId, 1)).rejects.toThrow()
  for (let i = 0; i < 4; i++) {
    await expect(port.upload(sourceId, fileId, bytes, uploadKey)).rejects.toThrow()
  }
  expect(sent).toHaveLength(7)
})

test('local source checks reject stale generations during and after same-account login without fetching', async () => {
  const next = deferred<Response>()
  const { client, sent } = harness(session(), next.promise)
  const old = client.bindSources(await client.current())
  expect(old.assertActive()).toBeUndefined()
  const login = client.login('synthetic', 'example')
  expect(() => old.assertActive()).toThrow('STALE_SESSION')
  next.resolve(session(alice, 'csrf-next'))
  const current = client.bindSources(await login)
  expect(() => old.assertActive()).toThrow('STALE_SESSION')
  expect(current.assertActive()).toBeUndefined()
  client.lock()
  expect(() => current.assertActive()).toThrow('STALE_SESSION')
  expect(sent.map(call => call.path)).toEqual(['/api/v1/session', '/api/v1/sessions'])
})

test('pre-aborted source requests never reach fetch', async () => {
  const { client, sent } = harness(session())
  const port = client.bindSources(await client.current())
  const aborted = AbortSignal.abort()
  await expect(port.create(source, createKey, aborted)).rejects.toThrow()
  await expect(port.check(sourceId, 1, aborted)).rejects.toThrow()
  await expect(port.upload(sourceId, fileId, bytes, uploadKey, aborted)).rejects.toThrow()
  expect(sent).toHaveLength(1)
})

test('aborting a PUT propagates to fetch and a late success cannot confirm the write', async () => {
  const late = deferred<Response>()
  const { client, sent } = harness(session(), late.promise)
  const port = client.bindSources(await client.current())
  const controller = new AbortController()
  const pending = port.upload(sourceId, fileId, bytes, uploadKey, controller.signal)
  expect(sent).toHaveLength(2)
  controller.abort()
  expect(sent[1]!.init.signal?.aborted).toBe(true)
  late.resolve(Response.json(verified))
  await expect(pending).rejects.toThrow()
})

test.each([{ label: 'another account', account: bob }, { label: 'the same account', account: alice }])(
  'login to $label invalidates the old source port and every pending response',
  async ({ account }) => {
    const create = deferred<Response>()
    const check = deferred<Response>()
    const upload = deferred<Response>()
    const freshReceipt: SourceReceipt = { sourceId: crypto.randomUUID(), version: 1, files: [] }
    const { client, sent } = harness(
      session(), create.promise, check.promise, upload.promise, session(account, 'csrf-next'), Response.json(freshReceipt),
    )
    const old = client.bindSources(await client.current())
    const pending = [
      old.create(source, createKey), old.check(sourceId, 1), old.upload(sourceId, fileId, bytes, uploadKey),
    ]
    expect(sent).toHaveLength(4)
    const current = client.bindSources(await client.login('synthetic', 'example'))
    create.resolve(Response.json(partialReceipt, { status: 201 }))
    check.resolve(Response.json(verified))
    upload.resolve(Response.json(verified))
    await Promise.all(pending.map(reply => expect(reply).rejects.toThrow()))
    await expect(old.create(source, createKey)).rejects.toThrow()
    await expect(old.check(sourceId, 1)).rejects.toThrow()
    await expect(old.upload(sourceId, fileId, bytes, uploadKey)).rejects.toThrow()
    expect(sent).toHaveLength(5)
    expect(await current.check(freshReceipt.sourceId, 1)).toEqual(freshReceipt)
    expect(sent.at(-1)!.headers.get('X-CSRF-Token')).toBe('csrf-next')
  },
)

test('changing accounts while a successful receipt body is being read also discards the result', async () => {
  const started = deferred<void>()
  const body = deferred<SourceReceipt>()
  const response = Response.json(verified)
  response.json = () => {
    started.resolve()
    return body.promise
  }
  const { client } = harness(session(), response, session(bob, 'csrf-next'))
  const old = client.bindSources(await client.current())
  const pending = old.check(sourceId, 1)
  await started.promise
  await client.login('synthetic', 'example')
  body.resolve(verified)
  await expect(pending).rejects.toThrow()
})
