import { randomUUID } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { readConfirmedHistory } from './confirmed-history.ts'
import type { DeliveryStatus } from './delivery-history.ts'

const bridge = vi.hoisted(() => ({ confirmedHistory: vi.fn() }))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridge, Capacitor: {} }))
afterEach(() => vi.resetAllMocks())

function setup() {
  const row: DeliveryStatus = { state: 'confirmed', notBefore: 0, draftId: randomUUID(),
    version: 4, operationId: randomUUID(), recordId: randomUUID() }
  const session = { generation: randomUUID() }
  const controller = new AbortController()
  const read = () => readConfirmedHistory(session as Parameters<typeof readConfirmedHistory>[0], row, controller.signal)
  const createdAt = '2026-12-24T13:30:00.000Z'
  const revisionId = randomUUID()
  const snapshot = { version: 1, revisionId, recordId: row.recordId, createdAt, modifiedAt: createdAt, kind: 'note',
    execution: 'draft', filing: 'unfiled', mergedInto: null, mergedIds: [], relatedIds: [], sections: {}, events: [],
    occurred: { precision: 'unknown', localDate: null }, body: '合成初稿', sourceRefs: [{ sourceId: randomUUID(), version: 1 }] }
  const entry = { version: 1, revisionId, snapshot, action: 'create', authorId: randomUUID(), createdAt,
    reason: null, evidence: [], restores: null, undoes: null }
  const reply = { operationId: row.operationId, draftId: row.draftId, version: 4, recordId: row.recordId,
    revisionId, history: { items: [entry] } }
  return { row, session, read, controller, reply, snapshot }
}

test('the bridge receives only the generation and operation and returns confirmed snapshots', async () => {
  const { row, read, reply, session, snapshot } = setup()
  bridge.confirmedHistory.mockResolvedValue(reply)
  expect(await read()).toEqual([snapshot])
  expect(bridge.confirmedHistory.mock.calls).toEqual([[{ ...session, operationId: row.operationId }]])
  for (const key of ['recordId', 'operationId', 'draftId', 'revisionId', 'unknown']) {
    bridge.confirmedHistory.mockResolvedValueOnce({ ...reply, [key]: randomUUID() })
    await expect(read()).rejects.toThrow('INVALID_RESPONSE')
  }
})

test('pending, unbound, malformed or pre-cancelled requests never cross the bridge', async () => {
  for (const bad of [{ state: 'waiting' }, { recordId: null }, { version: 1.5 }, { url: 'ignored' }]) {
    const { row, read } = setup()
    Object.assign(row, bad)
    await expect(read()).rejects.toThrow('INVALID_INPUT')
  }
  const { controller, read } = setup()
  controller.abort()
  await expect(read()).rejects.toMatchObject({ name: 'AbortError' })
  expect(bridge.confirmedHistory).not.toHaveBeenCalled()
})

test('discard late successes and failures even if the row or store was mutated in place', async () => {
  for (const fail of [false, true]) {
    const { read, session, reply, row, controller } = setup()
    if (fail) bridge.confirmedHistory.mockRejectedValue(new Error('SESSION_EXPIRED'))
    else bridge.confirmedHistory.mockResolvedValue(reply)
    const changed = read()
    session.generation = randomUUID()
    await expect(changed).rejects.toThrow('STALE_SESSION')
    const replaced = read()
    row.operationId = randomUUID()
    await expect(replaced).rejects.toThrow('INVALID_RESPONSE')
    const closed = read()
    controller.abort()
    await expect(closed).rejects.toMatchObject({ name: 'AbortError' })
  }
})

test('only bounded native codes propagate to the reader', async () => {
  const { read } = setup()
  bridge.confirmedHistory.mockRejectedValueOnce({ code: 'SESSION_EXPIRED' })
    .mockRejectedValueOnce(Object.assign(new Error('RECORD_UNAVAILABLE'), { code: undefined }))
    .mockRejectedValueOnce(new Error('sensitive diagnostic'))
  await expect(read()).rejects.toThrow('SESSION_EXPIRED')
  await expect(read()).rejects.toThrow('RECORD_UNAVAILABLE')
  await expect(read()).rejects.toThrow('HISTORY_UNAVAILABLE')
})
