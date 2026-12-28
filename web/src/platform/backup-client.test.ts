import { createHash, randomUUID } from 'node:crypto'
import { afterEach, expect, expectTypeOf, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { BackupReady } from '../../../contracts/recovery.ts'
import { createSessionClient } from './session-client.ts'

const signal = new AbortController().signal
const maximum = 512 * 1048576
const data = Uint8Array.of(0, 255, 7, 32, 10)
const job: BackupReady = {
  jobId: randomUUID(), kind: 'backup', state: 'succeeded', stage: 'ready', downloadReady: true,
  bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  expiresAt: new Date(Date.now() + 86400000).toISOString(),
}
const headers = {
  'Content-Type': 'application/octet-stream',
  'Content-Disposition': 'attachment; filename="../untrusted.html"',
}
const ready = () => Response.json(job, { status: 201 })
const binary = () => new Response(data, { headers })
const route = '/api/v1/backups'
const path = route + '/' + job.jobId + '/download'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function bind(...responses: (Response | Promise<Response>)[]) {
  const calls: { url: string, init: RequestInit }[] = []
  const blobs: Blob[] = []
  const anchor = { href: '', download: '', click: vi.fn(), remove: vi.fn() }
  vi.stubGlobal('document', { createElement: () => anchor, body: { appendChild: vi.fn() } })
  vi.spyOn(URL, 'createObjectURL').mockImplementation(value => {
    blobs.push(value as Blob)
    return 'blob:synthetic-backup'
  })
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'alpha' } })
    if (url === '/api/v1/sessions') {
      return Response.json({ ...exampleSession, userId: randomUUID(), spaceId: randomUUID() },
        { headers: { 'X-CSRF-Token': 'beta' } })
    }
    calls.push({ url: String(url), init: init! })
    return responses.shift()!
  })
  const account = await client.current()
  const port = client.bindBackup(account)
  function noDownload() {
    expect(blobs).toHaveLength(0)
    expect(anchor.click).not.toHaveBeenCalled()
  }
  return { client, account, port, calls, anchor, blobs, revoke, noDownload }
}

test('the account port posts an empty request, pins the job and downloads only its verified bytes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const { port, calls, anchor, blobs, revoke } = await bind(ready(), binary())
  expectTypeOf(port.create).toEqualTypeOf<(key: string, signal: AbortSignal) => Promise<BackupReady>>()
  expectTypeOf(port.download).toEqualTypeOf<(job: BackupReady, signal: AbortSignal) => Promise<void>>()
  const key = randomUUID()
  const issued = await port.create(key, signal)
  expect(issued).toStrictEqual(job)
  expect(Object.isFrozen(issued)).toBe(true)
  await port.download(issued, signal)
  expect(calls.map(row => row.url)).toEqual([route, path])
  for (const [i, { init }] of calls.entries()) {
    const h = new Headers(init.headers)
    expect(h.get('X-CSRF-Token')).toBe('alpha')
    expect(h.get('Idempotency-Key')).toBe(i ? null : key)
    expect(h.get('Accept')).toBe(i ? 'application/octet-stream' : 'application/json')
    expect(init).toMatchObject({ method: i ? 'GET' : 'POST', credentials: 'same-origin', mode: 'same-origin',
      cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })
  }
  expect(calls[0]!.init.body).toBe('{}')
  expect(calls[1]!.init.body).toBeUndefined()
  expect(blobs).toHaveLength(1)
  expect(new Uint8Array(await blobs[0]!.arrayBuffer())).toEqual(data)
  expect(anchor.href).toBe('blob:synthetic-backup')
  expect(anchor.download).toBe('an-genesis-' + issued.jobId + '.elnbackup')
  expect(anchor.click).toHaveBeenCalledTimes(1)
  await vi.runAllTimersAsync()
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:synthetic-backup')
})

test('only a closed 201 backup receipt within the size limit can be issued', async () => {
  const oversized = { ...job, bytes: maximum + 1 }
  const invalid = [
    Response.json(job), Response.json(job, { status: 202 }), new Response(null, { status: 204 }),
    ...[oversized, { ...job, bytes: 0 }, { ...job, jobId: '../other' }, { ...job, sha256: 'invalid' },
      { ...job, expiresAt: '2027-02-29T00:00:00.000Z' }, { ...job, downloadReady: false },
      { ...job, path: 'private' }].map(value => Response.json(value, { status: 201 })),
  ]
  const boundary = { ...job, bytes: maximum }
  const { port, calls, noDownload } = await bind(...invalid, Response.json(boundary, { status: 201 }))
  for (const _ of invalid) await expect(port.create(randomUUID(), signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.create(randomUUID(), signal)).resolves.toEqual(boundary)
  expect(calls).toHaveLength(invalid.length + 1)
  noDownload()
})

test('forgeries, copied receipts, other bindings and already cancelled calls never reach the network', async () => {
  const { client, account, port, calls, noDownload } = await bind(ready())
  const issued = await port.create(randomUUID(), signal)
  await expect(port.create('../operation', signal)).rejects.toThrow('INVALID_INPUT')
  await expect(port.create(randomUUID(), AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  await expect(port.download(issued, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  for (const fake of [job, { ...issued }, { ...issued, jobId: randomUUID() }, { ...issued, bytes: maximum + 1 }]) {
    await expect(port.download(fake, signal)).rejects.toThrow('INVALID_INPUT')
  }
  await expect(client.bindBackup(account).download(issued, signal)).rejects.toThrow('INVALID_INPUT')
  expect(calls).toHaveLength(1)
  noDownload()
})

test('wrong digest, short or oversized streams, partial responses and unsafe headers never create a URL', async () => {
  const changed = (extra: Record<string, string>) => new Response(data, { headers: { ...headers, ...extra } })
  const invalid = [
    new Response(Uint8Array.of(0, 255, 7, 32, 11), { headers }),
    new Response(data.subarray(1), { headers }), new Response(Uint8Array.of(...data, 0), { headers }),
    new Response(data, { status: 206, headers }), new Response(data, { status: 201, headers }),
    changed({ 'Content-Length': '6' }), changed({ 'Content-Type': 'text/html' }),
    changed({ 'Content-Disposition': 'inline' }), changed({ 'Content-Range': 'bytes 0-4/5' }),
  ]
  const { port, calls, noDownload } = await bind(...invalid.flatMap(reply => [ready(), reply]))
  for (const _ of invalid) {
    const issued = await port.create(randomUUID(), signal)
    await expect(port.download(issued, signal)).rejects.toThrow('INVALID_RESPONSE')
  }
  expect(calls.filter(call => call.url === path)).toHaveLength(invalid.length)
  noDownload()
})

test.each(['abort', 'switch'])('discard a late, valid download after %s', async action => {
  let release!: (reply: Response) => void
  const waiting = new Promise<Response>(resolve => { release = resolve })
  const { client, port, calls, noDownload } = await bind(ready(), waiting)
  const issued = await port.create(randomUUID(), signal)
  const controller = new AbortController()
  const pending = port.download(issued, controller.signal).catch(error => error)
  if (action === 'abort') controller.abort()
  else await client.login('synthetic', 'synthetic')
  release(binary())
  if (action === 'abort') expect(await pending).toMatchObject({ name: 'AbortError' })
  else {
    expect(await pending).toMatchObject({ code: 'STALE_SESSION' })
    await expect(port.create(randomUUID(), signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
    await expect(port.download(issued, signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  }
  expect(calls.map(row => row.url)).toEqual([route, path])
  noDownload()
})

test('a download 401 revokes the active generation before any browser handoff', async () => {
  const { client, account, port, calls, noDownload } = await bind(ready(), new Response(null, { status: 401 }))
  const expiry = client.expirySignal(account)
  const issued = await port.create(randomUUID(), signal)
  await expect(port.download(issued, signal)).rejects.toMatchObject({ code: 'SESSION_EXPIRED', status: 401 })
  expect(expiry.aborted).toBe(true)
  await expect(client.request('/preferences')).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  expect(calls).toHaveLength(2)
  noDownload()
})

test('expired and damaged downloads surface safe status codes without treating a body as a package', async () => {
  const { port, noDownload } = await bind(ready(), new Response('private', { status: 404 }),
    new Response('private', { status: 409 }))
  const issued = await port.create(randomUUID(), signal)
  await expect(port.download(issued, signal)).rejects.toThrow('NOT_FOUND')
  await expect(port.download(issued, signal)).rejects.toThrow('BACKUP_INVALID')
  noDownload()
})
