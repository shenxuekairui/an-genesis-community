import { randomUUID } from 'node:crypto'
import { expect, test, vi, afterEach } from 'vitest'
import { currentBodyEdit, sendBodyEdit } from './body-edits.ts'
import type { DeliveryStatus } from './delivery-history.ts'

const bridge = vi.hoisted(() => ({ currentBodyEdit: vi.fn(), sendBodyEdit: vi.fn() }))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridge, Capacitor: {} }))
afterEach(() => vi.resetAllMocks())

function setup() {
  const pair = { operationId: randomUUID(), recordId: randomUUID() }
  const row: DeliveryStatus = { ...pair, state: 'confirmed', draftId: randomUUID(), version: 6, notBefore: 0 }
  const session = { generation: randomUUID() }
  const store = session as Parameters<typeof currentBodyEdit>[0]
  const controller = new AbortController()
  const base = { baseVersion: 3, baseRevisionId: randomUUID(), body: '原文🧪　 ' }
  const ack = { ...pair, version: 4, revisionId: randomUUID() }
  const call = (body = base.body) => sendBodyEdit(store, row, base.baseVersion, base.baseRevisionId, body, controller.signal)
  const read = () => currentBodyEdit(store, row, controller.signal)
  return { pair, row, session, controller, base, ack, call, read }
}

test('body edits select a confirmed delivery but cannot set the target or replay key', async () => {
  const { call, read, ack, pair, base, session } = setup()
  const change = { ...base, state: 'pending' }
  bridge.currentBodyEdit.mockResolvedValue({ ...pair, change })
  bridge.sendBodyEdit.mockResolvedValue(ack)
  expect(await read()).toEqual(change)
  await call()
  const target = { ...session, operationId: pair.operationId }
  expect(bridge.currentBodyEdit.mock.calls).toEqual([[target]])
  expect(bridge.sendBodyEdit.mock.calls).toEqual([[{ ...target, ...base }]])
})

test('stale or unconfirmed receipts and unsupported text cannot trigger a write', async () => {
  const { call, row, controller } = setup()
  for (const invalid of ['\ud800', '\0', 'A'.repeat(65537)]) await expect(call(invalid)).rejects.toThrow('INVALID_INPUT')
  row.state = 'paused'
  await expect(call()).rejects.toThrow('INVALID_INPUT')
  controller.abort()
  await expect(call()).rejects.toMatchObject({ name: 'AbortError' })
  expect(bridge.sendBodyEdit).not.toHaveBeenCalled()
})

test('wrong receipts, leaked native details, cancelled and stale responses cannot confirm', async () => {
  const { call, read, ack, base, session, controller } = setup()
  for (const update of [{ version: 3 }, { operationId: randomUUID() }, { recordId: randomUUID() },
    { revisionId: base.baseRevisionId }, { token: 'invalid' }]) {
    bridge.sendBodyEdit.mockResolvedValueOnce({ ...ack, ...update })
    await expect(call()).rejects.toThrow('INVALID_RESPONSE')
  }
  bridge.currentBodyEdit.mockResolvedValue({ operationId: ack.operationId, recordId: randomUUID(), change: null })
  await expect(read()).rejects.toThrow('INVALID_RESPONSE')
  bridge.sendBodyEdit.mockRejectedValue(new Error('opaque native failure'))
  await expect(call()).rejects.toThrow('EDIT_UNAVAILABLE')
  const old = call()
  session.generation = randomUUID()
  await expect(old).rejects.toThrow('STALE_SESSION')
  const cancelled = read()
  controller.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
})
