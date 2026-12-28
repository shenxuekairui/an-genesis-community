import { expect, test, vi } from 'vitest'
import { catalogWrites } from './catalog-requests.ts'

type Send = Parameters<typeof catalogWrites>[0]
const allow = () => {}
const recordId = crypto.randomUUID()
const next = crypto.randomUUID()
const revisionId = crypto.randomUUID()
const create = { kind: 'note', body: '合成记录' } as const
const patch = { baseVersion: 2, changes: { body: '补记' } }
const receipt = (id: string, version: number) => ({ recordId: id, version, revisionId: crypto.randomUUID() })

test('uncertain creates replay by exact payload and route until a validated receipt', async () => {
  const send = vi.fn<Send>()
  const writes = catalogWrites(send, allow)
  const ok = receipt(recordId, 1)
  send.mockRejectedValueOnce(new Error('NETWORK_INTERRUPTED'))
    .mockResolvedValueOnce(receipt(next, 1))
    .mockResolvedValueOnce(receipt(recordId, 2))
    .mockResolvedValueOnce(ok)
    .mockResolvedValueOnce(receipt(next, 1))
  await expect(writes.createRecord!(create)).rejects.toThrow('NETWORK_INTERRUPTED')
  await writes.createRecord!({ ...create, body: '不同记录' })
  await expect(writes.createRecord!(create)).rejects.toThrow('INVALID_RESPONSE')
  expect(await writes.createRecord!({ body: create.body, kind: 'note' })).toEqual(ok)
  expect(await writes.createRecord!(create)).toMatchObject({ recordId: next })
  expect(send).toHaveBeenCalledWith('/records', expect.objectContaining({ method: 'POST', body: create }), 201)
  const keys = send.mock.calls.map(([, options]) => options.operationId)
  expect(keys[0]).toBe(keys[2])
  expect(keys[0]).toBe(keys[3])
  expect(new Set(keys).size).toBe(3)
})

test('identical concurrent writes cannot start twice and mutation does not change the captured body', async () => {
  const send = vi.fn<Send>().mockResolvedValue(receipt(recordId, 3))
  const writes = catalogWrites(send, allow)
  const source = structuredClone(patch)
  const first = writes.patchRecord!(recordId, source)
  source.changes.body = '其他内容'
  await expect(writes.patchRecord!(recordId, patch)).rejects.toThrow('TEMPORARY_FAILURE')
  await first
  expect(send).toHaveBeenCalledExactlyOnceWith('/records/' + recordId,
    expect.objectContaining({ method: 'PATCH', body: patch }), 200)
})

test('cancellation after dispatch preserves the key and prevents delivery to a closed view', async () => {
  const abort = new AbortController()
  const send = vi.fn<Send>().mockImplementationOnce(async () => {
    abort.abort()
    return receipt(recordId, 3)
  }).mockResolvedValueOnce(receipt(next, 3)).mockResolvedValueOnce(receipt(recordId, 3))
  const writes = catalogWrites(send, allow)
  await expect(writes.patchRecord!(recordId, patch, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(writes.patchRecord!(recordId, patch, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await writes.patchRecord!(next, patch)
  await writes.patchRecord!(recordId, patch)
  const keys = send.mock.calls.map(([, options]) => options.operationId)
  expect(keys).toHaveLength(3)
  expect(keys[0]).not.toBe(keys[1])
  expect(keys[0]).toBe(keys[2])
})

test('replaced grant rejects late success and conflict and cannot lend a pending key to a new grant', async () => {
  for (const lateError of [true, false]) {
    let active = true
    const send = vi.fn<Send>().mockImplementationOnce(async () => {
      active = false
      if (lateError) throw Object.assign(new Error('VERSION_CONFLICT'), { details: { body: '甲' } })
      return receipt(recordId, 3)
    }).mockResolvedValueOnce(receipt(recordId, 3))
    const old = catalogWrites(send, () => { if (!active) throw new Error('STALE_SESSION') })
    await expect(old.patchRecord!(recordId, patch)).rejects.toThrow('STALE_SESSION')
    await expect(old.patchRecord!(recordId, patch)).rejects.toThrow('STALE_SESSION')
    await catalogWrites(send, allow).patchRecord!(recordId, patch)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0]![1].operationId).not.toBe(send.mock.calls[1]![1].operationId)
  }
})

test('current version conflict retains details for comparison, malformed receipts do not advance the version', async () => {
  const conflict = { code: 'VERSION_CONFLICT', status: 409, details: { targetId: recordId, baseVersion: 2 } }
  const send = vi.fn<Send>().mockRejectedValueOnce(conflict)
    .mockResolvedValueOnce(receipt(next, 3)).mockResolvedValueOnce(receipt(recordId, 2))
  const writes = catalogWrites(send, allow)
  await expect(writes.patchRecord!(recordId, patch)).rejects.toBe(conflict)
  await expect(writes.patchRecord!(recordId, patch)).rejects.toThrow('INVALID_RESPONSE')
  await expect(writes.patchRecord!(recordId, patch)).rejects.toThrow('INVALID_RESPONSE')
})

test('folder command observes both version and membership, move uses one atomic endpoint', async () => {
  const fromFolderId = crypto.randomUUID()
  const toFolderId = crypto.randomUUID()
  const move = { recordId, fromFolderId, toFolderId, fromBaseVersion: 5, toBaseVersion: 8 }
  const fromFolder = { id: fromFolderId, version: 6, label: '🧪'.repeat(255), kind: 'folder', recordIds: [], removed: false }
  const toFolder = { ...fromFolder, id: toFolderId, version: 9, recordIds: [recordId] }
  const result = { recordId, moved: true, fromFolder, toFolder }
  const send = vi.fn<Send>().mockResolvedValueOnce({ ...fromFolder, version: 1 })
    .mockResolvedValueOnce(fromFolder)
    .mockResolvedValueOnce({ ...result, fromFolder: { ...fromFolder, recordIds: [recordId] } })
    .mockResolvedValueOnce({ ...result, toFolder: { ...toFolder, version: 8 } })
    .mockResolvedValueOnce(result)
  const writes = catalogWrites(send, allow)
  await writes.mutateFolder({ action: 'create', kind: 'folder', label: fromFolder.label })
  await expect(writes.mutateFolder({ action: 'link', baseVersion: 5, id: fromFolderId, recordIds: [recordId] }))
    .rejects.toThrow('INVALID_RESPONSE')
  await expect(writes.moveRecordBetweenFolders!(move)).rejects.toThrow('INVALID_RESPONSE')
  await expect(writes.moveRecordBetweenFolders!(move)).rejects.toThrow('INVALID_RESPONSE')
  expect(await writes.moveRecordBetweenFolders!(move)).toEqual({ fromFolder, toFolder })
  expect(send.mock.calls.map(([path]) => path)).toEqual([
    '/folders', '/folders', '/folders/move', '/folders/move', '/folders/move',
  ])
})

test('split verifies all targets and new children, with ordered fractional region coordinates', async () => {
  const ref = { sourceId: crypto.randomUUID(), version: 2,
    locator: { kind: 'region', page: 1, x: 0.2, y: 0.4, w: 0.6, h: 0.5 } } as const
  const split = { action: 'split' as const, targets: [{ id: recordId, baseVersion: 2 }],
    parts: [{ ...create, sourceRefs: [ref] }] }
  const items = [receipt(recordId, 3), receipt(next, 1)]
  const send = vi.fn<Send>().mockResolvedValueOnce({ items: items.slice(1) })
    .mockResolvedValueOnce({ items: [items[0], items[0]] })
    .mockResolvedValueOnce({ items: [...items, receipt(crypto.randomUUID(), 1)] })
    .mockResolvedValueOnce({ items })
  const writes = catalogWrites(send, allow)
  for (let i = 0; i < 3; i++) await expect(writes.executeRecordCommand!(split)).rejects.toThrow('INVALID_RESPONSE')
  expect(await writes.executeRecordCommand!(split)).toEqual({ items })
  expect(send).toHaveBeenCalledWith('/record-commands', expect.objectContaining({ method: 'POST', body: split }), 200)
})

test('undo requires matching non-blocked preview, exact target receipts and compensation consent', async () => {
  const payload = { baseVersion: 2, reason: '撤销', preview: 'b'.repeat(64) }
  const summary = { targets: [{ id: recordId, baseVersion: 2 }], references: [], later: [],
    preview: payload.preview, blocked: null, compensationRequired: false, items: [receipt(recordId, 3)] }
  const send = vi.fn<Send>().mockResolvedValueOnce({ ...summary, compensationRequired: true })
    .mockResolvedValueOnce({ ...summary, preview: 'c'.repeat(64) })
    .mockResolvedValueOnce({ ...summary, items: [receipt(next, 3)] })
    .mockResolvedValueOnce(summary)
    .mockResolvedValueOnce({ ...receipt(recordId, 3), revisionId })
    .mockResolvedValueOnce(receipt(recordId, 3))
  const writes = catalogWrites(send, allow)
  for (let i = 0; i < 3; i++) await expect(writes.undoRevision!(revisionId, payload)).rejects.toThrow('INVALID_RESPONSE')
  expect(await writes.undoRevision!(revisionId, payload)).toEqual({ items: summary.items })
  const restore = { baseVersion: 2, reason: '还原' }
  await expect(writes.restoreRevision!(revisionId, restore)).rejects.toThrow('INVALID_RESPONSE')
  expect(await writes.restoreRevision!(revisionId, restore)).toMatchObject({ version: 3 })
  expect(send.mock.calls[3]![0]).toBe('/revisions/' + revisionId + '/undo')
  expect(send.mock.calls[5]![0]).toBe('/revisions/' + revisionId + '/restore')
})

test('unsafe inputs, accessors and cross-route IDs never reach the transport', async () => {
  const send = vi.fn<Send>()
  const writes = catalogWrites(send, allow)
  const read = vi.fn(() => '不应读取')
  const unsafe = Object.defineProperty({ ...create }, 'body', { get: read })
  await expect(writes.createRecord!(unsafe)).rejects.toThrow('INVALID_INPUT')
  await expect(writes.patchRecord!('../sessions', patch)).rejects.toThrow('INVALID_INPUT')
  await expect(writes.restoreRevision!(revisionId, { baseVersion: 2, reason: '\0' })).rejects.toThrow('INVALID_INPUT')
  await expect(writes.executeRecordCommand!({ action: 'split', targets: [] })).rejects.toThrow('INVALID_INPUT')
  expect(read).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})
