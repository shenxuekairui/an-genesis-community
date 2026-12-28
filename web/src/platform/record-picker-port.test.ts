import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from './session-client.ts'
import { recordPicker } from './record-picker-port.ts'

const date = '2026-12-24T09:01:00.000Z'
const rows = Array.from({ length: 21 }, (_, index) => ({
  recordId: '00000000-0000-4000-a000-' + String(index + 1).padStart(12, '0'),
  revisionId: crypto.randomUUID(), version: 1, body: '合成 ' + index, kind: 'note',
  createdAt: date, modifiedAt: date, sourceRefs: [], occurred: { localDate: null, precision: 'unknown' },
  execution: 'draft', sections: {}, relatedIds: [], filing: 'unfiled', events: [], mergedInto: null, mergedIds: [],
}))
const cursor = rows[19]!.recordId + '.' + 'X'.repeat(43)
const first = { items: rows.slice(0, 20), nextCursor: cursor, scope: { folderId: null }, asOf: date, distinctRunCount: 0 }
const last = { ...first, items: rows.slice(20), nextCursor: null }
const signal = new AbortController().signal
const bind = (read: Parameters<typeof recordPicker>[0]) => recordPicker(read, () => {}, code => new Error(code))

test('an issued cursor and explicit cross-page selection pin immutable versions', async () => {
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(last)
    .mockResolvedValueOnce(rows[20]).mockResolvedValueOnce(rows[0])
  const picker = bind(read)
  const a = (await picker.port.list(null, signal)).items[0]!
  expect(Object.isFrozen(a)).toBe(true)
  await expect(bind(read).port.list(cursor, signal)).rejects.toThrow('INVALID_INPUT')
  const b = (await picker.port.list(cursor, signal)).items[0]!
  const selection = [b, a]
  const verified = picker.verify(selection, signal)
  selection.pop()
  expect(await verified).toEqual([{ id: b.id, baseVersion: 1 }, { id: a.id, baseVersion: 1 }])
  expect(read.mock.calls.map(call => call[0])).toEqual(['/records?limit=20', '/records?limit=20&after=' + cursor,
    '/records/' + b.id, '/records/' + a.id])
})

test('unissued, merged, duplicate, empty and oversized selections do not request any record', async () => {
  const read = vi.fn().mockResolvedValueOnce({ ...first, items: [
    { ...rows[0], mergedInto: rows[2]!.recordId }, ...first.items.slice(1),
  ] })
  const picker = bind(read)
  const { items } = await picker.port.list(null, signal)
  const current = items[1]!
  for (const group of [[], [items[0]!], [current, current], [{ ...current }], items.slice(1, 12)]) {
    await expect(picker.verify(group, signal)).rejects.toThrow('INVALID_INPUT')
  }
  await expect(bind(read).verify([current], signal)).rejects.toThrow('INVALID_INPUT')
  expect(read).toHaveBeenCalledOnce()
})

test('wrong scope, invalid records and non-advancing pages fail closed', async () => {
  for (const bad of [{ scope: { folderId: crypto.randomUUID() } }, { items: [...rows] },
    { items: [rows[1], rows[1]], nextCursor: null }, { items: [rows[1], rows[0]], nextCursor: null },
    { items: [{ ...rows[0], modifiedAt: 'bad' }], nextCursor: null },
    { nextCursor: rows[0]!.recordId + cursor.slice(36) }, { nextCursor: cursor.slice(0, -1) + '/' }]) {
    await expect(bind(async () => ({ ...first, ...bad })).port.list(null, signal)).rejects.toThrow('INVALID_RESPONSE')
  }
  const read = vi.fn().mockResolvedValue(first)
  const picker = bind(read)
  await picker.port.list(null, signal)
  await expect(picker.port.list(cursor, signal)).rejects.toThrow('INVALID_RESPONSE')
})

test('an edit, changed identity, merge or a malformed detail cannot authorize a target', async () => {
  for (const patch of [{ version: 2 }, { revisionId: crypto.randomUUID() }, { mergedInto: rows[3]!.recordId },
    { body: '改写' }, { recordId: rows[2]!.recordId }, { version: -1 }]) {
    const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce({ ...rows[0], ...patch })
    const picker = bind(read)
    const { items } = await picker.port.list(null, signal)
    await expect(picker.verify([items[0]!], signal)).rejects.toThrow(/VERSION_CONFLICT|INVALID_RESPONSE/)
  }
})

test('a late page from an earlier login is never disclosed, even for the same account', async () => {
  let finish!: (response: Response) => void
  const client = createSessionClient(async path => String(path).endsWith('/session')
    ? Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'test' } })
    : new Promise<Response>(resolve => { finish = resolve }))
  const picker = client.bindRecordPicker(await client.current())
  const pending = picker.port.list(null, signal)
  await client.current()
  finish(Response.json(first))
  await expect(pending).rejects.toThrow('STALE_SESSION')
  await expect(picker.port.list(null, signal)).rejects.toThrow('STALE_SESSION')
})

test('aborting a detail check suppresses even a transport that ignores cancellation', async () => {
  const cancel = new AbortController()
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(rows[0])
  const picker = bind(read)
  const { items } = await picker.port.list(null, signal)
  const pending = picker.verify(items.slice(0, 2), cancel.signal)
  cancel.abort(new Error('closed'))
  await expect(pending).rejects.toThrow('closed')
  expect(read).toHaveBeenCalledTimes(2)
})

test('dialog cancellation cannot swallow a 401, and a late 401 cannot revoke a replacement login', async () => {
  for (const replace of [false, true]) {
    let answer!: (value: Response) => void
    const client = createSessionClient(async path => String(path).endsWith('/session')
      ? Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'test' } })
      : new Promise<Response>(resolve => { answer = resolve }))
    const expired = vi.fn()
    const controller = new AbortController()
    const picker = client.bindRecordPicker(await client.current(), expired)
    const pending = picker.port.list(null, controller.signal)
    controller.abort()
    if (replace) await client.current()
    answer(Response.json({ error: { code: 'SESSION_EXPIRED' } }, { status: 401 }))
    await expect(pending).rejects.toThrow(replace ? 'STALE_SESSION' : 'SESSION_EXPIRED')
    expect(expired).toHaveBeenCalledTimes(replace ? 0 : 1)
    if (replace) expect(() => client.bindRecordPicker(exampleSession)).not.toThrow()
  }
})
