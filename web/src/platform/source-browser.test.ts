import { expect, test, vi } from 'vitest'
import { exampleSources, partialReceipt } from '../../../contracts/examples.ts'
import { sourceBrowser } from './source-browser.ts'

const key = { sourceId: partialReceipt.sourceId, version: 1 }
const row = {
  ...partialReceipt, source: exampleSources.find(s => s.kind === 'managed')!,
  createdAt: '2026-12-24T06:00:00.000Z', note: null,
}
const detail = { ...row, parentVersion: null }
const path = '/sources/' + key.sourceId + '?version=1'
const first = { items: [row], nextCursor: 'synthetic.test_a-1' }
const last = { items: [], nextCursor: null }
const missing = { status: 404, code: 'NOT_FOUND' }

function bind(transport: Parameters<typeof sourceBrowser>[0], guard = () => {}) {
  return sourceBrowser(transport, guard, code => new Error(code))
}

test('a validated page grants its cursor only to this binding, including after re-login', async () => {
  const send = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(last).mockResolvedValueOnce(detail)
  const port = bind(send)
  const signal = new AbortController().signal
  const page = await port.list({})
  expect(page).toEqual(first)
  const query = { limit: 7, after: page.nextCursor! }
  await expect(bind(send).list(query)).rejects.toThrow('INVALID_INPUT')
  expect(await port.list(query, signal)).toEqual(last)
  expect(await port.read(key, signal)).toEqual(detail)
  expect(send.mock.calls).toEqual([
    ['/sources', {}], ['/sources?limit=7&after=synthetic.test_a-1', { signal }], [path, { signal }],
  ])
})

test('invalid caller data and pre-cancelled reads never reach transport', async () => {
  const send = vi.fn()
  const port = bind(send)
  for (const query of [{ limit: 0 }, { limit: 101 }, { limit: 2.1 }, { after: 'not-issued' },
    { limit: 1, spaceId: key.sourceId }, { get limit(): number { throw new Error('unexpected getter') } }]) {
    await expect(port.list(query)).rejects.toThrow('INVALID_INPUT')
  }
  for (const input of [{ ...key, version: 0 }, { ...key, version: 1000000000 }, { ...key, sourceId: '../sources' },
    { ...key, userId: key.sourceId }, new Proxy(key, {
      get: (target, prop) => prop === 'sourceId' ? '../records' : Reflect.get(target, prop),
    })]) {
    await expect(port.read(input)).rejects.toThrow('INVALID_INPUT')
  }
  const signal = AbortSignal.abort(new Error('cancelled'))
  await expect(port.read(key, signal)).rejects.toThrow('cancelled')
  await expect(port.list({}, signal)).rejects.toThrow('cancelled')
  expect(send).not.toHaveBeenCalled()
})

test('the original limit and requested revision govern validation after caller mutation', async () => {
  const next = { ...row, sourceId: '00000000-0000-4000-b000-000000000009' }
  const send = vi.fn().mockResolvedValueOnce({ ...first, items: [row, next] })
    .mockResolvedValueOnce({ ...detail, version: 2, parentVersion: 1 })
  const port = bind(send)
  const query = { limit: 1 }
  const pin = { ...key }
  const page = port.list(query)
  query.limit = 2
  await expect(page).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.list({ after: first.nextCursor })).rejects.toThrow('INVALID_INPUT')
  const item = port.read(pin)
  pin.version = 2
  await expect(item).rejects.toThrow('INVALID_RESPONSE')
  expect(send.mock.calls).toEqual([['/sources?limit=1', {}], [path, {}]])
})

test('invalid slot maps, repeated cursors and latest-version fallback fail closed', async () => {
  const send = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...first, items: [{ ...row, files: [] }] })
    .mockResolvedValueOnce({ ...detail, files: [] }).mockResolvedValueOnce(detail)
  const port = bind(send)
  await port.list({})
  await expect(port.list({ after: first.nextCursor })).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.list({})).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.read(key)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.read({ ...key, version: 2 })).rejects.toThrow('INVALID_RESPONSE')
})

test('only an explicit NOT_FOUND 404 on detail is an absent source', async () => {
  const port = bind(async () => { throw missing })
  await expect(port.read(key)).resolves.toBeNull()
  await expect(port.list({})).rejects.toBe(missing)
  for (const problem of [{ ...missing, code: 'INVALID_RESPONSE' }, { ...missing, status: 403 },
    { status: 409, code: 'ATTACHMENT_MISSING' }, new Error('network')]) {
    await expect(bind(async () => { throw problem }).read(key)).rejects.toBe(problem)
  }
  await expect(bind(async () => null).read(key)).rejects.toThrow('INVALID_RESPONSE')
})

test('a stale generation suppresses late pages, details and 404 responses', async () => {
  let active = true
  const send = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(detail).mockRejectedValueOnce(missing)
  const port = bind(send, () => { if (!active) throw new Error('STALE_SESSION') })
  const pending = [port.list({}), port.read(key), port.read(key)]
  active = false
  await Promise.all(pending.map(result => expect(result).rejects.toThrow('STALE_SESSION')))
  await expect(port.list({})).rejects.toThrow('STALE_SESSION')
  expect(send).toHaveBeenCalledTimes(3)
})

test('cancelled transport cannot grant cursors or hide cancellation as a missing detail', async () => {
  const send = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(missing)
  const port = bind(send)
  const controller = new AbortController()
  const page = port.list({}, controller.signal)
  const item = port.read(key, controller.signal)
  controller.abort(new Error('cancelled'))
  await expect(page).rejects.toThrow('cancelled')
  await expect(item).rejects.toThrow('cancelled')
  await expect(port.list({ after: first.nextCursor })).rejects.toThrow('INVALID_INPUT')
  expect(send).toHaveBeenCalledTimes(2)
})
