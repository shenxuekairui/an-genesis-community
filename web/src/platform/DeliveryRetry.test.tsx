// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { DeviceNotebook } from './DeviceNotebook.tsx'
import type { DeliveryStatus } from './delivery-history.ts'

const drafts = vi.hoisted(() => ({ bind: vi.fn(), ids: vi.fn(), history: vi.fn(), pending: vi.fn() }))
const delivery = vi.hoisted(() => ({ history: vi.fn(), outstanding: vi.fn(), deliver: vi.fn(), enqueue: vi.fn() }))
vi.mock('@capacitor/core', () => ({
  registerPlugin: (name: string) => name === 'DeviceDrafts' ? drafts : delivery,
  Capacitor: { isPluginAvailable: (name: string) => name === 'DeviceDelivery' },
}))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const uuid = () => crypto.randomUUID()
const draftId = uuid(), generation = uuid(), operationId = uuid(), newer = uuid()
const selected = { draftId, operationId, version: 1 }
const waiting: DeliveryStatus = { ...selected, state: 'waiting', recordId: null, notBefore: 0 }
const retry = () => screen.getByText('核对并重试')
const click = async (node: HTMLElement) => act(async () => { fireEvent.click(node) })

async function open(items: DeliveryStatus[], offline = false, large = false) {
  const file = { localFileId: uuid(), name: '原件.png', mediaType: 'image/png',
    bytes: exampleSession.promptBytes + 1, sha256: 'a'.repeat(64) }
  drafts.bind.mockResolvedValue({ generation })
  drafts.ids.mockResolvedValue({ ids: [draftId] })
  drafts.pending.mockResolvedValue({ revisions: [] })
  drafts.history.mockResolvedValue({ revisions: [operationId, newer].map((key, i) => ({
    operationId: key, version: i + 1, missing: [],
    input: { draftId, expectedVersion: i, text: i ? '后续修改' : '原版正文', files: large ? [file] : [], external: [] },
  })) })
  delivery.history.mockResolvedValue({ items, next: null })
  delivery.outstanding.mockResolvedValue({ draftId, operationId })
  const close = vi.fn()
  await act(async () => {
    render(<DeviceNotebook access={{ session: exampleSession, generation: 1, offline }} onClose={close} />)
  })
  await click(screen.getByRole('button', { name: '查看发送记录' }))
  expect(screen.getByRole('region', { name: '发送记录' })).toBeTruthy()
  expect(screen.getByText(/最近的记录/)).toBeTruthy()
  return close
}

// The list labels each draft with its newest text. A retry must never show that text a second time.
function latestOnlyInList() {
  expect(screen.getByText('后续修改').closest('[data-notebook-draft]')).toBeTruthy()
}

test('retry a paused version with fresh consent, then refresh the same pending filter', async () => {
  await open([{ ...waiting, state: 'paused' }], false, true)
  const filter = screen.getByLabelText('筛选发送状态') as HTMLSelectElement
  await act(async () => { fireEvent.change(filter, { target: { value: 'pending' } }) })
  await click(retry())
  expect(screen.getByText('原版正文')).toBeTruthy()
  latestOnlyInList()
  const submit = screen.getByText('重试此版本') as HTMLButtonElement
  expect(submit.disabled).toBe(true)
  await click(screen.getByLabelText('同意发送大文件'))
  expect(submit.disabled).toBe(false)
  expect(delivery.deliver).not.toHaveBeenCalled()
  const recordId = uuid()
  delivery.deliver.mockResolvedValueOnce({ ...selected, recordId, revisionId: uuid() })
  delivery.history.mockResolvedValue({ items: [{ ...waiting, state: 'confirmed', recordId }], next: null })
  await click(submit)
  expect(delivery.deliver).toHaveBeenCalledExactlyOnceWith({ ...selected, generation, consent: true })
  expect(delivery.enqueue).not.toHaveBeenCalled()
  expect(screen.getByText(/没有匹配项/)).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByText(/第 1 版已确认送达/))
  expect((screen.getByLabelText('筛选发送状态') as HTMLSelectElement).value).toBe('pending')
})

test('a lost delivery reply leaves no false confirmation and the next attempt reuses the same key', async () => {
  await open([waiting])
  const recordId = uuid()
  delivery.deliver.mockRejectedValueOnce(new Error('NETWORK_INTERRUPTED'))
    .mockResolvedValueOnce({ ...selected, recordId, revisionId: uuid() })
  await click(retry())
  await click(screen.getByText('重试此版本'))
  expect(screen.getByRole('alert').textContent).toContain('尚未收到完整确认')
  expect(screen.queryByText(/已确认送达/)).toBeNull()
  await click(retry())
  delivery.history.mockResolvedValue({ items: [{ ...waiting, state: 'confirmed', recordId }], next: null })
  await click(screen.getByText('重试此版本'))
  const request = { ...selected, generation, consent: false }
  expect(delivery.deliver.mock.calls).toEqual([[request], [request]])
  expect(screen.getByText(/第 1 版已确认送达/)).toBeTruthy()
  expect(screen.queryByText('核对并重试')).toBeNull()
})

test('a retry overtaken by a background receipt refreshes the filter without sending a newer draft', async () => {
  await open([waiting])
  const filter = screen.getByLabelText('筛选发送状态') as HTMLSelectElement
  await act(async () => { fireEvent.change(filter, { target: { value: 'pending' } }) })
  delivery.outstanding.mockResolvedValueOnce({ draftId, operationId: null })
  delivery.history.mockResolvedValueOnce({ items: [{ ...waiting, state: 'confirmed', recordId: uuid() }], next: null })
  await click(retry())
  expect(screen.queryByText('核对并重试')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('待发记录已变化')
  expect(screen.getByText(/没有匹配项/)).toBeTruthy()
  expect(filter.value).toBe('pending')
  expect(delivery.deliver).not.toHaveBeenCalled()
  expect(delivery.enqueue).not.toHaveBeenCalled()
})

test('a background receipt replaces the retry only after a successful foreground check', async () => {
  await open([waiting])
  expect(retry()).toBeTruthy()
  const recordId = uuid()
  delivery.history.mockResolvedValue({ items: [{ ...waiting, state: 'confirmed', recordId }], next: null })
  drafts.bind.mockRejectedValueOnce(new Error('STORAGE_FULL'))
  await act(async () => { window.dispatchEvent(new Event('pageshow')) })
  expect(delivery.history).toHaveBeenCalledOnce()
  await click(screen.getByText('重新核验'))
  expect(screen.queryByText('核对并重试')).toBeNull()
  expect((screen.getByLabelText('草稿 1 · 第 1 版的记录号') as HTMLTextAreaElement).value).toBe(recordId)
  expect(delivery.deliver).not.toHaveBeenCalled()
})

test('resuming a newly retryable entry preserves the active filter without sending', async () => {
  await open([{ ...waiting, state: 'sending' }])
  const filter = screen.getByLabelText('筛选发送状态') as HTMLSelectElement
  await act(async () => { fireEvent.change(filter, { target: { value: 'pending' } }) })
  expect(screen.queryByText('核对并重试')).toBeNull()
  delivery.history.mockResolvedValue({ items: [waiting], next: null })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(retry()).toBeTruthy()
  expect(filter.value).toBe('pending')
  expect(delivery.deliver).not.toHaveBeenCalled()
})

test('failed retry keeps its warning and reads the new device deadline before another attempt', async () => {
  await open([waiting])
  await click(retry())
  delivery.deliver.mockRejectedValueOnce(new Error('NETWORK_INTERRUPTED'))
  delivery.history.mockResolvedValue({ items: [{ ...waiting, notBefore: Date.now() + 60_000 }], next: null })
  await click(screen.getByText('重试此版本'))
  expect(screen.getByRole('alert').textContent).toContain('尚未收到完整确认')
  expect(screen.queryByText('核对并重试')).toBeNull()
  expect(screen.getByText(/最早可重试/)).toBeTruthy()
  expect(delivery.deliver).toHaveBeenCalledOnce()
  expect(screen.queryByText(/已确认送达/)).toBeNull()
})

test('a foreground refresh does not retire the retry that still owns a native dispatch', async () => {
  await open([waiting])
  const recordId = uuid()
  let complete!: (result: unknown) => void
  delivery.deliver.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  await click(retry())
  await click(screen.getByText('重试此版本'))
  expect(delivery.deliver).toHaveBeenCalledOnce()
  await act(async () => { window.dispatchEvent(new Event('pageshow')) })
  expect(delivery.history).toHaveBeenCalledOnce()
  expect(screen.getByText('正在发送…')).toBeTruthy()
  delivery.history.mockResolvedValue({ items: [{ ...waiting, state: 'confirmed', recordId }], next: null })
  await act(async () => complete({ ...selected, recordId, revisionId: uuid() }))
  expect(screen.getByText(/第 1 版已确认送达/)).toBeTruthy()
  expect((screen.getByLabelText('草稿 1 · 第 1 版的记录号') as HTMLTextAreaElement).value).toBe(recordId)
  expect(delivery.deliver).toHaveBeenCalledOnce()
})

test('a native policy change during retry closes the session without claiming delivery', async () => {
  const close = await open([waiting])
  delivery.deliver.mockRejectedValueOnce(new Error('POLICY_CHANGED'))
  await click(retry())
  await click(screen.getByText('重试此版本'))
  expect(close).toHaveBeenCalledExactlyOnceWith(true)
  expect(screen.queryByText(/已确认送达/)).toBeNull()
  expect(delivery.enqueue).not.toHaveBeenCalled()
})

test.each(['confirmed', 'different key', 'different version'])('stale retry target (%s) cannot preview another revision', async cause => {
  await open([{ ...waiting, version: cause === 'different version' ? 2 : 1 }])
  if (cause !== 'different version') {
    delivery.outstanding.mockResolvedValue({ draftId, operationId: cause === 'confirmed' ? null : newer })
  }
  await click(retry())
  expect(screen.getByRole('alert').textContent).toBeTruthy()
  latestOnlyInList()
  expect(screen.queryByText(/原版正文|确认发送|重试此版本/)).toBeNull()
  expect(delivery.deliver).not.toHaveBeenCalled()
})

test('an outstanding key replaced after preview cannot redirect a retry to the next edit', async () => {
  await open([waiting])
  await click(retry())
  expect(screen.getByText('原版正文')).toBeTruthy()
  delivery.outstanding.mockResolvedValue({ draftId, operationId: newer })
  await click(screen.getByText('重试此版本'))
  expect(screen.getByRole('alert').textContent).toBeTruthy()
  latestOnlyInList()
  expect(delivery.deliver).not.toHaveBeenCalled()
  expect(delivery.enqueue).not.toHaveBeenCalled()
})

test.each([true, false])('offline=%s respects local ownership, state and retry deadlines', async offline => {
  await open(offline ? [waiting, { ...waiting, operationId: newer, version: 2, state: 'paused' }] : [
    { ...waiting, notBefore: Date.now() + 60_000 },
    { ...waiting, operationId: newer, version: 2, state: 'sending' },
    { ...waiting, operationId: uuid(), version: 3, state: 'damaged' },
    { ...waiting, operationId: uuid(), version: 4, state: 'confirmed', recordId: uuid() },
    { ...waiting, operationId: uuid(), draftId: uuid() },
  ], offline)
  expect(screen.queryByText('核对并重试')).toBeNull()
  expect(delivery.outstanding).not.toHaveBeenCalled()
})
