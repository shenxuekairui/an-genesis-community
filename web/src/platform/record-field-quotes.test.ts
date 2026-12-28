import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { RecordDetail, SourceRef } from '../../../contracts/records.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { createSessionClient } from './session-client.ts'

const stamp = '2026-12-28T00:00:00.000Z'
const key = { sourceId: crypto.randomUUID(), version: 2 }
const path = '/api/v1/sources/' + key.sourceId + '?version=2'
const range = (start: number, end: number) => ({ ...key, locator: { kind: 'text' as const, start, end } })
const quote = ' −1.40 V\r\n🧪e\u0301 '
const pin = range(2, 2 + Array.from(quote).length)
const detail: SourceDetail = {
  ...key, parentVersion: 1, createdAt: stamp, files: [], note: '合成备注',
  source: { kind: 'text', text: '前📓' + quote + '未选', derivedFrom: {
    sourceId: crypto.randomUUID(), version: 1, locator: { kind: 'text', start: 0, end: 2 },
  } },
}
const signal = new AbortController().signal
const invalid = { code: 'INVALID_INPUT' }

async function setup(sourceRefs: SourceRef[] = [pin]) {
  const pointer = { recordId: crypto.randomUUID(), revisionId: crypto.randomUUID(), version: 3 }
  const record: RecordDetail = {
    ...pointer, kind: 'experiment', execution: 'ended', runId: crypto.randomUUID(), body: '合成试验',
    createdAt: stamp, modifiedAt: stamp, filing: 'unfiled', relatedIds: [], mergedIds: [], mergedInto: null,
    sections: {}, events: [], occurred: { precision: 'unknown', localDate: null }, sourceRefs,
  }
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } }))
    .mockResolvedValueOnce(Response.json({
      items: [{ record, title: '', summary: '', folderIds: [], folderLabels: [],
        countsAsRun: true, hasUntranscribedImage: false, hasExternalOnly: false }],
      asOf: stamp, totalMatched: 1, nextCursor: null, distinctRunCount: 1,
      scope: { folderId: null, sort: 'occurred_desc', kind: null, execution: null, filing: null },
    }))
    .mockResolvedValueOnce(Response.json({ ...pointer, bindings: null, definitions: [] }))
  const host = createSessionClient(send)
  const plans = host.bindPlans(await host.current(), signal)
  const view = await plans.view((await plans.list()).items[0]!)
  send.mockClear()
  return { host, view, send, read: plans.fields.readQuote }
}

test('AC23 只读已关联的固定版原句，保留码点、空白和换行，不沿整理自读取父件', async () => {
  const { read, view, send } = await setup()
  send.mockResolvedValueOnce(Response.json(detail))
  const selection = structuredClone(pin)
  const pending = read(view, selection, signal)
  selection.version++
  selection.locator.start = 0
  await expect(pending).resolves.toBe(quote)
  expect(send).toHaveBeenCalledTimes(1)
  const [url, init] = send.mock.calls[0]!
  expect(url).toBe(path)
  expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store' })
  expect(init?.body).toBeUndefined()
  expect(new Headers(init?.headers).has('Idempotency-Key')).toBe(false)
})

test('复制或其他会话的视图、整件、其他定位、未关联或不可查询的版次不会触发请求', async () => {
  const other = { sourceId: crypto.randomUUID(), version: 1 }
  const unsupported: SourceRef[] = [key, { ...other, locator: { kind: 'page', page: 1 } },
    range(2, 2), range(3, 2), { ...pin, version: 1000000000 }]
  const { read, view, send } = await setup([pin, other, ...unsupported])
  await expect(read(structuredClone(view), pin, signal)).rejects.toMatchObject(invalid)
  await expect(read((await setup()).view, pin, signal)).rejects.toMatchObject(invalid)
  for (const ref of [...unsupported, { ...pin, ...other }, { ...pin, version: 1 },
    range(2, pin.locator.end + 1), range(3, pin.locator.end)]) {
    await expect(read(view, ref, signal)).rejects.toMatchObject(invalid)
  }
  expect(send).not.toHaveBeenCalled()
})

test('错件、错版、非文字、空白、损坏码点或超界时不展示也不回退到头版或全文', async () => {
  const selected = range(1, 3)
  const { read, view, send } = await setup([selected, range(0, 3)])
  const text = (text: string) => ({ ...detail, source: { kind: 'text', text } })
  const replies = [
    { ...detail, sourceId: crypto.randomUUID() }, { ...detail, version: 3, parentVersion: 2 },
    { ...detail, parentVersion: null }, { ...detail, source: { kind: 'external', locator: '合成位置' } },
    text('始 \t终'), text('始\ud800字终'), text('始📓'),
  ]
  for (const row of replies) {
    send.mockResolvedValueOnce(Response.json(row))
    await expect(read(view, selected, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  }
  send.mockResolvedValueOnce(Response.json(text('始🧪终')))
  // A single-line note selected via 多项引用 can be an exact full-length pin.
  // A bare source link is still not eligible for display.
  await expect(read(view, range(0, 3), signal)).resolves.toBe('始🧪终')
  send.mockResolvedValueOnce(Response.json(text('始🧪终')))
  await expect(read(view, selected, signal)).resolves.toBe('🧪终')
  expect(send.mock.calls.map(([url]) => url)).toEqual(Array(replies.length + 2).fill(path))
})

test('保留正式拒绝原因，取消和会话失效时不交付迟到原文', async () => {
  const { read, view, send } = await setup()
  const task = new AbortController()
  send.mockResolvedValueOnce(Response.json(detail))
  const pending = read(view, pin, task.signal)
  task.abort(new Error('已收起'))
  await expect(pending).rejects.toThrow('已收起')
  await expect(read(view, pin, task.signal)).rejects.toThrow('已收起')
  for (const [status, code] of [[404, 'NOT_FOUND'], [401, 'SESSION_EXPIRED']] as const) {
    send.mockResolvedValueOnce(Response.json({ error: { code } }, { status }))
    await expect(read(view, pin, signal)).rejects.toMatchObject({ code, status })
  }
  await expect(read(view, pin, signal)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
  expect(send).toHaveBeenCalledTimes(3)
})

test('换号后丢弃上一会话的在途原句，旧视图不能再次发起读取', async () => {
  const { read, host, view, send } = await setup()
  let release!: (response: Response) => void
  send.mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve }))
  const pending = read(view, pin, signal)
  const next = { ...exampleSession, userId: crypto.randomUUID(), spaceId: crypto.randomUUID() }
  send.mockResolvedValueOnce(Response.json(next, { headers: { 'X-CSRF-Token': 'next' } }))
  await host.current()
  expect(send.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  release(Response.json(detail))
  await expect(pending).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(read(view, pin, signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(send.mock.calls.map(([url]) => url)).toEqual([path, '/api/v1/session'])
})
