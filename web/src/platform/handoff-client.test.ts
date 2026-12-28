import { createHash, randomUUID } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { HandoffResult } from '../../../contracts/handoff-export.ts'
import { createSessionClient } from './session-client.ts'

const signal = new AbortController().signal
const target = { workflowId: randomUUID(), version: 3 }
const limit = 64 * 1024 * 1024
// Empty ZIP with a two-byte comment. A changed comment preserves both
// framing and size, so only verification against the receipt can catch it.
const zip = Uint8Array.of(0x50, 0x4b, 5, 6, ...Array<number>(16).fill(0), 2, 0, 0, 255)
const receipt: HandoffResult = {
  snapshotId: randomUUID(), generatedAt: '2026-12-28T00:00:00.123Z', missing: 1,
  bytes: zip.length, sha256: createHash('sha256').update(zip).digest('hex'),
}
const filename = 'an-genesis-' + receipt.snapshotId + '.zip'
const root = '/api/v1/handoffs'
const historyPath = root + '/history'
const downloadPath = root + '/' + receipt.snapshotId + '/download'
const history = () => Response.json({ items: [receipt] })
function binary(extra: Record<string, string> = {}, body: BodyInit | null = zip, status = 200) {
  return new Response(body, { status, headers: {
    'Content-Type': 'application/zip', 'Content-Length': String(zip.length),
    'Content-Disposition': 'attachment; filename="' + filename + '"', ...extra,
  } })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function bind(...responses: (Response | Promise<Response>)[]) {
  const calls: { url: string, init: RequestInit }[] = []
  const link = { href: '', download: '', click: vi.fn() }
  vi.stubGlobal('document', { createElement: () => link })
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:synthetic-handoff')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const host = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'alpha' } })
    if (url === '/api/v1/sessions') {
      return Response.json({ ...exampleSession, userId: randomUUID(), spaceId: randomUUID() },
        { headers: { 'X-CSRF-Token': 'beta' } })
    }
    calls.push({ url: String(url), init: init! })
    const next = responses.shift()
    if (!next) throw new Error('Unexpected request')
    return next
  })
  const account = await host.current()
  const port = host.bindHandoffs(account)
  function noDownload() {
    expect(create).not.toHaveBeenCalled()
    expect(link.click).not.toHaveBeenCalled()
    expect(revoke).not.toHaveBeenCalled()
  }
  return { host, account, port, calls, create, revoke, link, noDownload }
}

test('读取指定工作流版本的历史，按所选旧快照的摘要下载并释放 ZIP', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const newer = { ...receipt, snapshotId: randomUUID(), generatedAt: '2026-12-28T01:00:00.000Z',
    sha256: createHash('sha256').update('another synthetic package').digest('hex'), missing: 0 }
  const { port, calls, create, revoke, link } = await bind(Response.json({ items: [newer, receipt] }), binary())
  const { items } = await port.history(target, signal)
  expect(items).toStrictEqual([newer, receipt])
  expect(items.every(Object.isFrozen)).toBe(true)
  await port.download(items[1]!, signal)
  expect(calls.map(call => call.url)).toEqual([historyPath, downloadPath])
  expect(JSON.parse(String(calls[0]!.init.body))).toStrictEqual(target)
  expect(calls[1]!.init.body).toBeUndefined()
  for (const [i, { init }] of calls.entries()) {
    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('alpha')
    expect(headers.has('Idempotency-Key')).toBe(false)
    expect(headers.get('Accept')).toBe(i ? 'application/zip' : 'application/json')
    expect(init).toMatchObject({ method: i ? 'GET' : 'POST', credentials: 'same-origin', mode: 'same-origin',
      redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
  }
  expect(create).toHaveBeenCalledOnce()
  const blob = create.mock.calls[0]![0] as Blob
  expect(blob.type).toBe('application/zip')
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(zip)
  expect(link).toMatchObject({ href: 'blob:synthetic-handoff', download: filename })
  expect(link.click).toHaveBeenCalledOnce()
  expect(revoke).not.toHaveBeenCalled()
  await vi.runAllTimersAsync()
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:synthetic-handoff')
})

test('拒绝多余字段、重复或超限历史和无效回执，本地无效输入不发送', async () => {
  const invalid = [
    Response.json({ items: [] }, { status: 201 }), Response.json({ items: [], path: 'private' }),
    Response.json({ items: [receipt, { ...receipt, missing: 0 }] }),
    Response.json({ items: Array.from({ length: 33 }, () => ({ ...receipt, snapshotId: randomUUID() })) }),
    ...[{ bytes: 0 }, { bytes: limit + 1 }, { generatedAt: '2026-13-01T00:00:00Z' }, { sha256: 'bad' },
      { generatedAt: '2027-02-29T00:00:00.000Z' }, { snapshotId: '../other' }, { missing: -1 }, { url: '/other' }].map(fields =>
      Response.json({ items: [{ ...receipt, ...fields }] })),
  ]
  const boundary = { ...receipt, bytes: limit }
  const { host, account, port, calls, noDownload } = await bind(...invalid, Response.json({ items: [boundary] }))
  for (const field of ['userId', 'spaceId']) {
    expect(() => host.bindHandoffs({ ...account, [field]: randomUUID() })).toThrow('STALE_SESSION')
  }
  await expect(port.history({ ...target, version: 0 }, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(port.history(target, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  await expect(port.download(receipt, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  for (const fields of [{ snapshotId: '../other' }, { bytes: limit + 1 }, { sha256: 'bad' },
    { generatedAt: '2027-02-29T00:00:00.000Z' }]) {
    await expect(port.download({ ...receipt, ...fields }, signal)).rejects.toThrow('INVALID_INPUT')
  }
  expect(calls).toHaveLength(0)
  for (const _ of invalid) await expect(port.history(target, signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.history(target, signal)).resolves.toEqual({ items: [boundary] })
  noDownload()
})

test('错快照名、错误长度、部分响应及同长错摘要均不得生成下载地址', async () => {
  const changed = zip.slice()
  changed[changed.length - 1] = 254
  const missingLength = binary()
  missingLength.headers.delete('Content-Length')
  const invalid = [
    binary({}, changed), binary({}, zip.subarray(1)), binary({}, Uint8Array.of(...zip, 0)), binary({}, null),
    binary({ 'Content-Disposition': 'attachment; filename="an-genesis-' + randomUUID() + '.zip"' }),
    binary({ 'Content-Disposition': 'attachment; filename="../' + filename + '"' }),
    binary({ 'Content-Disposition': 'inline' }), binary({ 'Content-Type': 'application/octet-stream' }),
    binary({ 'Content-Length': String(zip.length + 1) }), missingLength,
    binary({ 'Content-Range': 'bytes 0-23/24' }), binary({}, zip, 206), binary({}, zip, 201),
  ]
  const { port, calls, noDownload } = await bind(history(), ...invalid, new Response('private', { status: 404 }))
  const row = (await port.history(target, signal)).items[0]!
  for (const _ of invalid) await expect(port.download(row, signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.download(row, signal)).rejects.toMatchObject({ status: 404, details: undefined })
  expect(calls.filter(call => call.url === downloadPath)).toHaveLength(invalid.length + 1)
  noDownload()
})

function gate<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

test('换号后拒绝迟到的历史和有效 ZIP，旧绑定不能再发请求', async () => {
  const list = gate<Response>(), file = gate<Response>()
  const { host, port, calls, noDownload } = await bind(history(), list.promise, file.promise)
  const row = (await port.history(target, signal)).items[0]!
  const pending = Promise.allSettled([port.history(target, signal), port.download(row, signal)])
  const next = await host.login('synthetic', 'synthetic')
  list.resolve(history())
  file.resolve(binary())
  for (const item of await pending) expect(item).toMatchObject({ status: 'rejected', reason: { code: 'STALE_SESSION' } })
  await expect(port.history(target, signal)).rejects.toThrow('STALE_SESSION')
  await expect(port.download(row, signal)).rejects.toThrow('STALE_SESSION')
  expect(() => host.bindHandoffs(next)).not.toThrow()
  expect(calls.map(call => call.url)).toEqual([historyPath, historyPath, downloadPath])
  noDownload()
})

test.each(['switch', 'abort'])('下载已读完而指纹未完成时仍可安全阻断 %s', async action => {
  const { host, port, noDownload } = await bind(history(), binary())
  const row = (await port.history(target, signal)).items[0]!
  const entered = gate<void>(), release = gate<void>()
  const read = Blob.prototype.arrayBuffer
  vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementationOnce(async function (this: Blob) {
    entered.resolve()
    await release.promise
    return read.call(this)
  })
  const controller = new AbortController()
  const pending = port.download(row, controller.signal)
  await Promise.race([entered.promise, pending.then(() => { throw new Error('Skipped ZIP digest') })])
  try {
    if (action === 'switch') await host.login('synthetic', 'synthetic')
    else controller.abort()
  } finally { release.resolve() }
  if (action === 'switch') await expect(pending).rejects.toThrow('STALE_SESSION')
  else await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  noDownload()
})

test('下载 401 立即撤销当前会话且不向浏览器交付文件', async () => {
  const { host, account, port, calls, noDownload } = await bind(history(), new Response(null, { status: 401 }))
  const expiry = host.expirySignal(account)
  const row = (await port.history(target, signal)).items[0]!
  await expect(port.download(row, signal)).rejects.toMatchObject({ code: 'SESSION_EXPIRED', status: 401 })
  expect(expiry.aborted).toBe(true)
  await expect(host.request('/preferences')).rejects.toThrow('SESSION_LOCKED')
  expect(calls).toHaveLength(2)
  noDownload()
})
