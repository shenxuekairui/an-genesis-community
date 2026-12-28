import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { createSessionClient } from './session-client.ts'
import { sourceBrowser } from './source-browser.ts'
import { sourceLocations, type LocationChange } from './source-location-client.ts'

const sourceId = crypto.randomUUID()
const key = { sourceId, version: 1 }
const old: SourceDetail = {
  ...key, files: [], parentVersion: null, note: '合成版本备注', createdAt: '2026-12-25T00:00:00.000Z',
  source: { kind: 'external', locator: '合成目录/1/fid', device: '甲', title: '原始位置',
    details: { filename: 'fid', checkedAt: '2026-12-24T08:38:41+08:00', note: '合成说明' } },
}
const receipt = { sourceId, version: 2, files: [] }
const moved: SourceDetail = {
  ...old, ...receipt, parentVersion: 1,
  source: { kind: 'external', locator: '合成目录/2/fid', device: '乙', title: '原始位置',
    details: { filename: 'fid', device: '乙', note: '合成说明' } },
}
const relocation = { kind: 'location' as const, locator: '合成目录/2/fid', details: { device: '乙' } }

function bind() {
  const transport = vi.fn().mockResolvedValueOnce(structuredClone(old))
  const write = vi.fn()
  const guard = vi.fn()
  const port = sourceLocations(sourceBrowser(transport, guard, code => new Error(code)), write, guard)
  return { port, write, transport, guard }
}

test('a retelling is tied to one visible text selection, one operation and its exact returned version', async () => {
  const parent = { ...old, note: null, source: { kind: 'text', text: '🧪 甲乙' } }
  const { port, transport, write } = bind()
  transport.mockReset().mockResolvedValueOnce(structuredClone(parent))
  const raw = (await port.read(key))!
  const text = '合成整理'
  for (const [start, end] of [[1, 2], [0, 5], [2, 2], [-1, 2], [1.25, 3]] as const) {
    expect(() => port.prepareRetelling(raw, text, start, end)).toThrow('INVALID_INPUT')
  }
  expect(() => port.prepareRetelling(structuredClone(raw), text, 2, 4)).toThrow('INVALID_INPUT')
  expect(() => port.prepareRetelling(raw, '  ', 2, 4)).toThrow('INVALID_INPUT')
  const command = port.prepareRetelling(raw, text, 2, 4)
  const source = { kind: 'text', text, derivedFrom: { ...key, locator: { kind: 'text', start: 2, end: 4 } } }
  const child = { sourceId: crypto.randomUUID(), version: 1, files: [] }
  const result = { ...parent, ...child, source }
  const signal = new AbortController().signal
  write.mockRejectedValueOnce(new Error('TIMEOUT')).mockResolvedValueOnce(child)
  transport.mockResolvedValueOnce({ ...result, source: { kind: 'text', text } }).mockResolvedValueOnce(result)
  await expect(command.save(signal)).rejects.toThrow('TIMEOUT')
  await expect(command.save(signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(command.save(signal)).resolves.toEqual(result)
  expect(write).toHaveBeenCalledTimes(2)
  expect(write.mock.calls[1]).toEqual(write.mock.calls[0])
  expect(write).toHaveBeenCalledWith('/sources', { method: 'POST', operationId: expect.any(String), body: source, signal })
  expect(transport).toHaveBeenCalledTimes(3)
})

test('only the issued unchanged external revision permits the two location actions', async () => {
  const { port, write } = bind()
  const detail = (await port.read(key))!
  for (const action of [
    { kind: 'derive', source: old.source }, { kind: 'note', note: '任意备注' },
    { ...relocation, details: { missing: true } }, { ...relocation, details: { note: '替换说明' } },
    { ...relocation, details: { checkedAt: '2026-12-24T08:38:41+08:00' } },
    { ...relocation, details: { device: ' ' } }, { ...relocation, details: { filename: 'a/b' } },
    { ...relocation, locator: '../fid' }, { ...relocation, locator: 'C:\\fakepath\\fid' },
    { kind: 'location', locator: '合成目录/1/fid' },
  ]) expect(() => port.prepareLocation(detail, action as LocationChange)).toThrow('INVALID_INPUT')
  expect(() => bind().port.prepareLocation(detail, relocation)).toThrow('INVALID_INPUT')
  expect(() => port.prepareLocation(structuredClone(detail), relocation)).toThrow('INVALID_INPUT')
  Object.assign(detail, { version: 2 })
  expect(() => port.prepareLocation(detail, relocation)).toThrow('INVALID_INPUT')
  expect(write).not.toHaveBeenCalled()
})

test('an invalid receipt cannot grant success, and after a receipt only the exact version is read again', async () => {
  const { port, transport, write } = bind()
  const changes = structuredClone(relocation)
  const attempt = port.prepareLocation((await port.read(key))!, changes)
  changes.locator = '不应上传'
  changes.details.device = '丙'
  const signal = new AbortController().signal
  for (const fake of [{ ...receipt, sourceId: crypto.randomUUID() }, { ...receipt, version: 3 },
    { ...receipt, files: [{ localFileId: crypto.randomUUID(), fileId: crypto.randomUUID(), state: 'verified' }] }]) {
    write.mockResolvedValueOnce(fake)
    await expect(attempt.save(signal)).rejects.toThrow('INVALID_RESPONSE')
    expect(attempt.received).toBe(false)
  }
  expect(transport).toHaveBeenCalledOnce()
  write.mockResolvedValueOnce(receipt)
  if (moved.source.kind !== 'external') throw new Error('fixture')
  for (const fake of [{ ...moved, source: old.source }, { ...moved, note: null },
    ...[{ missing: true }, { checkedAt: '2026-12-24T08:38:41+08:00' }, { device: '甲' }].map(fields => ({
      ...moved, source: { ...moved.source, details: { ...relocation.details, filename: 'fid', note: '合成说明', ...fields } },
    }))]) {
    transport.mockResolvedValueOnce(fake)
    await expect(attempt.save(signal)).rejects.toThrow('INVALID_RESPONSE')
    expect(attempt.received).toBe(true)
  }
  transport.mockResolvedValueOnce(moved)
  expect(await attempt.save(signal)).toEqual(moved)
  expect(transport.mock.calls.slice(1).every(([path]) => path === '/sources/' + sourceId + '?version=2')).toBe(true)
  expect(write).toHaveBeenCalledTimes(4)
  for (const call of write.mock.calls) expect(call).toEqual(['/sources/' + sourceId + '/versions', {
    method: 'POST', body: { baseVersion: 1, change: relocation }, signal,
    operationId: write.mock.calls[0]![1].operationId,
  }])
})

test('the bound session replays one exact POST after a lost result and rejects a new login during a write', async () => {
  let finish!: (r: Response) => void
  const writes: RequestInit[] = []
  const client = createSessionClient(async (path, options) => {
    if (path === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'test' } })
    if (path === '/api/v1/sources/' + sourceId + '?version=1') return Response.json(old)
    if (path === '/api/v1/sources/' + sourceId + '?version=2') return Response.json(moved)
    if (path !== '/api/v1/sources/' + sourceId + '/versions') throw new Error('unexpected request')
    writes.push(options!)
    if (writes.length === 1) throw new Error('offline')
    if (writes.length === 2) return Response.json(receipt, { status: 201 })
    return new Promise(resolve => { finish = resolve })
  })
  const port = client.bindSourceBrowser(await client.current())
  const signal = new AbortController().signal
  const attempt = port.prepareLocation((await port.read(key))!, relocation)
  await expect(attempt.save(signal)).rejects.toThrow('NETWORK_INTERRUPTED')
  const saved = await attempt.save(signal)
  expect(saved).toEqual(moved)
  expect(writes).toHaveLength(2)
  const ids = writes.map(opts => new Headers(opts.headers).get('Idempotency-Key'))
  expect(ids[0]).toHaveLength(36)
  expect(ids[1]).toBe(ids[0])
  expect(writes[0]!.method).toBe('POST')
  expect(writes[0]!.body).toBe(writes[1]!.body)
  expect(JSON.parse(String(writes[1]!.body))).toEqual({ baseVersion: 1, change: relocation })
  const missing = port.prepareLocation(saved, { kind: 'missing' })
  const late = missing.save(signal)
  await expect(missing.save(signal)).rejects.toThrow('BUSY')
  await client.current()
  finish(Response.json({ ...receipt, version: 3 }, { status: 201 }))
  await expect(late).rejects.toThrow('STALE_SESSION')
  await expect(missing.save(signal)).rejects.toThrow('STALE_SESSION')
  expect(writes).toHaveLength(3)
  expect(new Headers(writes[2]!.headers).get('Idempotency-Key')).not.toBe(ids[0])
})
