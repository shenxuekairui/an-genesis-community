// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { DeliveryHistory } from './DeliveryHistory.tsx'
import { readDeliveryHistory, type DeliveryStatus } from './delivery-history.ts'
import { enqueueDelivery, previewDelivery, sendDelivery } from './manual-delivery.ts'

const bridge = vi.hoisted(() => ({
  outstanding: vi.fn(), history: vi.fn(), confirmedHistory: vi.fn(), deliver: vi.fn(), enqueue: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridge, Capacitor: {} }))
afterEach(() => { cleanup(); vi.resetAllMocks() })
const uuid = () => crypto.randomUUID()
type Props = ComponentProps<typeof DeliveryHistory>
const draftId = uuid()
function setup() {
  const controller = new AbortController()
  const props: Props = { store: { generation: uuid() } as Props['store'], signal: controller.signal,
    offline: false, ids: [draftId], onExpired: vi.fn(), refresh: 0 }
  return { props, controller }
}

test.each(['SESSION_EXPIRED', 'STALE_SESSION'])('native history rejection %s locks the host', async message => {
  const { CapacitorException } = await vi.importActual<typeof import('@capacitor/core')>('@capacitor/core')
  const { props } = setup()
  bridge.history.mockRejectedValueOnce(new CapacitorException(message))
  await act(async () => { render(<DeliveryHistory {...props} />) })
  expect(props.onExpired).toHaveBeenCalledOnce()
})

function item(version: number): DeliveryStatus {
  return { draftId, version, operationId: uuid(), recordId: uuid(), notBefore: 0, state: 'confirmed' }
}

test('retry becomes available at the deadline without dispatching, and is cleared on grant changes', async () => {
  vi.useFakeTimers()
  try {
    const { props, controller } = setup()
    const retry = { session: exampleSession, disabled: false, onBusyChange: vi.fn() }
    const waiting = { ...item(1), state: 'waiting', recordId: null, notBefore: Date.now() + 2000 }
    bridge.history.mockResolvedValue({ items: [waiting], next: null })
    const view = render(<DeliveryHistory {...props} retry={retry} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText(/最早可重试/)).toBeTruthy()
    act(() => vi.advanceTimersByTime(1999))
    expect(screen.queryByText('核对并重试')).toBeNull()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.getByRole('button', { name: '核对并重试' })).toBeTruthy()
    expect(screen.queryByText(/最早可重试/)).toBeNull()
    expect(bridge.history).toHaveBeenCalledOnce()
    await act(async () => view.rerender(<DeliveryHistory {...props} retry={retry} offline />))
    expect(screen.queryByText('核对并重试')).toBeNull()
    act(() => controller.abort())
    expect(screen.queryByText('等待联网核验')).toBeNull()
    expect(bridge.deliver).not.toHaveBeenCalled()
    expect(bridge.enqueue).not.toHaveBeenCalled()
    expect(bridge.outstanding).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

test('history labels each receipt by revision, pages by operation and resets on refresh', async () => {
  const { props } = setup()
  const items = Array.from({ length: 10 }, (_, i) => item(11 - i))
  const next = items[9]!.operationId
  const waiting = { ...item(1), state: 'waiting', recordId: null, notBefore: Date.now() + 60_000 }
  bridge.history.mockResolvedValueOnce({ items, next }).mockResolvedValueOnce({ items: [waiting], next: null })
    .mockResolvedValueOnce({ items: [], next: null })
  const view = render(<DeliveryHistory {...props} />)
  const receipt = await screen.findByLabelText('草稿 1 · 第 11 版的记录号')
  expect((receipt as HTMLTextAreaElement).value).toBe(items[0]!.recordId)
  fireEvent.click(screen.getByText('查看更早'))
  await screen.findByText('等待重试')
  expect(bridge.history).toHaveBeenLastCalledWith({ generation: props.store.generation, before: next })
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByText(/最早可重试/)).toBeTruthy()
  view.rerender(<DeliveryHistory {...props} refresh={1} />)
  await screen.findByText('暂无发送记录。')
  expect(bridge.history).toHaveBeenLastCalledWith({ generation: props.store.generation, before: null })
  expect(bridge.deliver).not.toHaveBeenCalled()
})

test('a stale account callback cannot expose an earlier receipt or expire the new account', async () => {
  const { props } = setup()
  const next = setup().props
  let release!: (data: unknown) => void
  bridge.history.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    .mockResolvedValueOnce({ items: [{ ...item(1), state: 'waiting', recordId: null }], next: null })
    .mockRejectedValueOnce({ code: 'SESSION_EXPIRED' })
  const view = render(<DeliveryHistory {...props} />)
  view.rerender(<DeliveryHistory {...next} offline />)
  await screen.findByText('等待联网核验')
  expect(screen.getByText(/联网并核验本账号授权后尝试发送/)).toBeTruthy()
  expect(screen.queryByText(/不会发送/)).toBeNull()
  expect(bridge.enqueue).not.toHaveBeenCalled()
  await act(async () => release({ items: [item(1)], next: null }))
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(next.onExpired).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByText('刷新状态')) })
  expect(next.onExpired).toHaveBeenCalledTimes(1)
  expect(bridge.deliver).not.toHaveBeenCalled()
})

test('malformed, repeated or falsely confirmed entries cannot be displayed', async () => {
  const { props } = setup()
  const one = item(1)
  for (const data of [
    { items: [{ ...one, recordId: null }], next: null },
    { items: [{ ...one, state: 'paused' }], next: null },
    { items: [{ ...one, token: 'synthetic' }], next: null },
    { items: [one, { ...one, version: 2 }], next: null },
    { items: [one, item(1)], next: null },
    { items: [one], next: one.operationId },
    { items: [one], next: null, path: 'never' },
  ]) {
    bridge.history.mockResolvedValueOnce(data)
    await expect(readDeliveryHistory(props.store, null, props.signal)).rejects.toThrow('INVALID_RESPONSE')
  }
})

function versions() {
  const first = item(1), second = item(2)
  const { props } = setup()
  const rows = [second, first].map(({ operationId, version }) => ({ operationId, version, missing: [],
    input: { draftId, expectedVersion: version - 1, text: '合成' + version, files: [], external: [] } }))
  const store = { ...props.store, history: async () => rows, pending: async () => [] } as Props['store']
  return { first, second, store, signal: props.signal, rows }
}

test.each(['changed', 'denied', 'aborted'])('%s grant removes the displayed number and local receipt', async reason => {
  const { props, controller } = setup()
  const { second, store } = versions()
  bridge.history.mockResolvedValue({ items: [second], next: null })
  const view = render(<DeliveryHistory {...props} store={store} />)
  const number = await screen.findByDisplayValue(second.recordId!)
  fireEvent.click(screen.getByText('查看本机版本'))
  await screen.findByText('合成2')
  if (reason === 'aborted') act(() => controller.abort())
  else {
    Object.defineProperty(store, 'generation', { get: () => {
      if (reason === 'denied') throw new Error('STALE_SESSION')
      return props.store.generation
    } })
    view.rerender(<DeliveryHistory {...props} store={store} />)
  }
  expect(number.isConnected).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.body.textContent).not.toContain('合成2')
  await act(async () => view.rerender(<DeliveryHistory {...props} store={store} refresh={1} />))
  expect(bridge.history).toHaveBeenCalledOnce()
  expect(props.onExpired).toHaveBeenCalledTimes(reason === 'aborted' ? 0 : 1)
})

test.each(['查看本机版本', '查看电脑端记录', '核对并重试', '刷新状态'])(
  'an old %s action cannot use a new generation even before the host rerenders', async name => {
    const { props } = setup()
    const { second, store } = versions()
    const local = vi.spyOn(store, 'history')
    const retry = { session: exampleSession, disabled: false, onBusyChange: vi.fn() }
    const row = name === '核对并重试' ? { ...second, state: 'waiting', recordId: null } : second
    bridge.history.mockResolvedValue({ items: [row], next: null })
    render(<DeliveryHistory {...props} store={store} retry={retry} />)
    await screen.findByText('草稿 1 · 第 2 版')
    const action = screen.getByRole('button', { name })
    Object.defineProperty(store, 'generation', { value: uuid() })
    await act(async () => { fireEvent.click(action) })
    expect(local).not.toHaveBeenCalled()
    expect(bridge.confirmedHistory).not.toHaveBeenCalled()
    expect(bridge.outstanding).not.toHaveBeenCalled()
    expect(bridge.history).toHaveBeenCalledOnce()
    expect(action.isConnected).toBe(false)
    expect(props.onExpired).toHaveBeenCalledOnce()
  },
)

test('changing generation after preview blocks the final retry in the open dialog', async () => {
  const { props } = setup()
  const { second, store } = versions()
  const retry = { session: exampleSession, disabled: false, onBusyChange: vi.fn() }
  bridge.history.mockResolvedValue({ items: [{ ...second, state: 'waiting', recordId: null }], next: null })
  bridge.outstanding.mockResolvedValue({ draftId, operationId: second.operationId })
  render(<DeliveryHistory {...props} store={store} retry={retry} />)
  fireEvent.click(await screen.findByRole('button', { name: '核对并重试' }))
  const submit = await screen.findByRole('button', { name: '重试此版本' })
  expect(submit.matches(':disabled')).toBe(false)
  expect(bridge.outstanding).toHaveBeenCalledWith({ generation: store.generation, draftId })
  Object.defineProperty(store, 'generation', { value: uuid() })
  await act(async () => { fireEvent.click(submit) })
  expect(bridge.deliver).not.toHaveBeenCalled()
  expect(bridge.enqueue).not.toHaveBeenCalled()
  expect(bridge.outstanding).toHaveBeenCalledOnce()
  expect(bridge.history).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(props.onExpired).toHaveBeenCalledOnce()
})

test('retired generations cannot reappear from late pages or a refresh with the previous identifier', async () => {
  const { props } = setup()
  let release!: (page: unknown) => void
  bridge.history.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  const original = props.store.generation
  const view = render(<DeliveryHistory {...props} />)
  Object.defineProperty(props.store, 'generation', { value: uuid() })
  view.rerender(<DeliveryHistory {...props} />)
  Object.defineProperty(props.store, 'generation', { value: original })
  await act(async () => release({ items: [item(2)], next: null }))
  expect(screen.queryByRole('textbox')).toBeNull()
  await act(async () => view.rerender(<DeliveryHistory {...props} refresh={1} />))
  expect(props.onExpired).toHaveBeenCalledOnce()
  expect(bridge.history).toHaveBeenCalledOnce()
})

test('a native denial on a selected desktop receipt also retires the visible list', async () => {
  const { props } = setup()
  const row = item(1)
  bridge.history.mockResolvedValueOnce({ items: [row], next: null })
  bridge.confirmedHistory.mockRejectedValueOnce(new Error('STALE_SESSION'))
  render(<DeliveryHistory {...props} />)
  const number = await screen.findByDisplayValue(row.recordId!)
  await act(async () => { fireEvent.click(screen.getByText('查看电脑端记录')) })
  expect(bridge.confirmedHistory).toHaveBeenCalledOnce()
  expect(props.onExpired).toHaveBeenCalledOnce()
  expect(number.isConnected).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(bridge.history).toHaveBeenCalledOnce()
})

test('offline queuing sends only the approved identifiers and consent to the native queue', async () => {
  const { store, second, signal } = versions()
  bridge.outstanding.mockResolvedValue({ draftId, operationId: null })
  const preview = await previewDelivery(store, draftId, signal)
  const selected = { draftId, operationId: second.operationId, version: 2 }
  bridge.enqueue.mockResolvedValueOnce({ ...selected, state: 'queued' })
  await expect(enqueueDelivery(store, preview, false, signal)).resolves.toEqual({ state: 'queued', version: 2 })
  expect(bridge.enqueue).toHaveBeenCalledWith({ ...selected, generation: store.generation, consent: false })
  expect(bridge.deliver).not.toHaveBeenCalled()
})

test('offline queue rejects an incorrect version, foreign IDs, or a delivery receipt', async () => {
  const { store, first, signal } = versions()
  bridge.outstanding.mockResolvedValue({ draftId, operationId: first.operationId })
  const preview = await previewDelivery(store, draftId, signal)
  const selected = { draftId, operationId: first.operationId, version: 1, state: 'queued' }
  for (const invalid of [
    { ...selected, version: 2 }, { ...selected, draftId: uuid() }, { ...selected, operationId: uuid() },
    { ...selected, state: 'confirmed' }, { ...selected, recordId: uuid() }, null,
  ]) {
    bridge.enqueue.mockResolvedValueOnce(invalid)
    await expect(enqueueDelivery(store, preview, true, signal)).rejects.toThrow('INVALID_RESPONSE')
  }
  expect(bridge.deliver).not.toHaveBeenCalled()
})

test('a changed selection cannot be enqueued under an earlier preview', async () => {
  const { first, store, signal } = versions()
  bridge.outstanding.mockResolvedValueOnce({ draftId, operationId: null })
  const preview = await previewDelivery(store, draftId, signal)
  bridge.outstanding.mockResolvedValueOnce({ draftId, operationId: first.operationId })
  await expect(enqueueDelivery(store, preview, false, signal)).rejects.toThrow('VERSION_CONFLICT')
  expect(bridge.enqueue).not.toHaveBeenCalled()
  expect(bridge.deliver).not.toHaveBeenCalled()
})

test('a lost receipt and a later edit replay only the originally selected version', async () => {
  const { first, store, signal } = versions()
  bridge.outstanding.mockResolvedValue({ draftId, operationId: first.operationId })
  const preview = await previewDelivery(store, draftId, signal)
  expect(preview).toMatchObject({ version: 1, replay: true, text: '合成1' })
  const selected = { draftId, operationId: first.operationId, version: 1 }
  bridge.deliver.mockResolvedValueOnce({ ...selected, recordId: first.recordId, revisionId: uuid() })
  await sendDelivery(store, preview, false, signal)
  expect(bridge.deliver).toHaveBeenCalledWith({ ...selected, generation: store.generation, consent: false })
  bridge.outstanding.mockResolvedValue({ draftId, operationId: null })
  await expect(sendDelivery(store, preview, false, signal)).rejects.toThrow('VERSION_CONFLICT')
  expect(bridge.deliver).toHaveBeenCalledTimes(1)
})

test('an earlier unfinished save stays visible without blocking the current committed version', async () => {
  const { store, signal, rows } = versions()
  bridge.outstanding.mockResolvedValue({ draftId, operationId: null })
  const pending = { ...rows[1]!, operationId: uuid(), version: 0 }
  store.pending = async () => [pending]
  await expect(previewDelivery(store, draftId, signal)).resolves.toMatchObject({
    version: 2, text: '合成2', olderPending: true, replay: false,
  })
  pending.input = { ...pending.input, expectedVersion: 2 }
  await expect(previewDelivery(store, draftId, signal)).rejects.toThrow('DRAFT_PENDING')
  expect(bridge.deliver).not.toHaveBeenCalled()
})

function fullHistoryPage(top: number) {
  const items = Array.from({ length: 10 }, (_, i) => item(top - i))
  return { items, next: items[9]!.operationId }
}

function filterHistory(value: 'pending' | 'confirmed' | 'all') {
  fireEvent.change(screen.getByRole('combobox', { name: '筛选发送状态' }), { target: { value } })
}

test('pending skips confirmed pages, stops on the first matching page and never sends', async () => {
  const { props } = setup()
  const first = fullHistoryPage(30)
  const mixed = fullHistoryPage(20)
  mixed.items[0] = { ...mixed.items[0]!, state: 'waiting', recordId: null }
  mixed.items[1] = { ...mixed.items[1]!, state: 'paused', recordId: null }
  bridge.history.mockResolvedValueOnce(first).mockResolvedValueOnce(first).mockResolvedValueOnce(mixed)
    .mockResolvedValueOnce(mixed)
  render(<DeliveryHistory {...props} />)
  await screen.findByLabelText('草稿 1 · 第 30 版的记录号')
  filterHistory('pending')
  await screen.findByText('等待重试')
  expect(screen.getByText('已暂停，尚未确认')).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(bridge.history.mock.calls.map(([req]) => req.before)).toEqual([null, null, first.next])
  filterHistory('confirmed')
  await screen.findByLabelText('草稿 1 · 第 18 版的记录号')
  expect(screen.getAllByRole('textbox')).toHaveLength(8)
  expect(screen.queryByText('等待重试')).toBeNull()
  expect(bridge.history).toHaveBeenLastCalledWith({ generation: props.store.generation, before: null })
  expect(bridge.enqueue).not.toHaveBeenCalled()
  expect(bridge.deliver).not.toHaveBeenCalled()
})

test('the five-page bound leaves a usable cursor without claiming the whole history is empty', async () => {
  const { props } = setup()
  const pages = Array.from({ length: 5 }, (_, i) => fullHistoryPage(51 - 10 * i))
  bridge.history.mockResolvedValueOnce(pages[0])
  for (const page of pages) bridge.history.mockResolvedValueOnce(page)
  bridge.history.mockResolvedValueOnce({ items: [{ ...item(1), state: 'damaged', recordId: null }], next: null })
  render(<DeliveryHistory {...props} />)
  await screen.findByLabelText('草稿 1 · 第 51 版的记录号')
  filterHistory('pending')
  await screen.findByText('这 50 条记录中没有匹配项。')
  expect(bridge.history).toHaveBeenCalledTimes(6)
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByText('查看更早'))
  await screen.findByText('发送记录无法核实')
  expect(bridge.history.mock.calls.map(([req]) => req.before)).toEqual([null, null, ...pages.map(p => p.next)])
  expect(screen.queryByText('查看更早')).toBeNull()
  expect(bridge.enqueue).not.toHaveBeenCalled()
  expect(bridge.deliver).not.toHaveBeenCalled()
})

test('a filtered scan rejects reused operation IDs and draft versions even from skipped pages', async () => {
  const { props } = setup()
  const first = fullHistoryPage(11)
  for (const duplicate of [{ ...item(1), operationId: first.items[0]!.operationId }, item(11)]) {
    bridge.history.mockResolvedValueOnce(first).mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ items: [{ ...duplicate, state: 'waiting', recordId: null }], next: null })
    const view = render(<DeliveryHistory {...props} />)
    await screen.findByLabelText('草稿 1 · 第 11 版的记录号')
    filterHistory('pending')
    await screen.findByRole('alert')
    expect(screen.queryByText('等待重试')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    view.unmount()
  }
  expect(bridge.deliver).not.toHaveBeenCalled()
  expect(bridge.enqueue).not.toHaveBeenCalled()
})

test('account changes reset filtering and discard an old in-flight confirmed receipt', async () => {
  const { props } = setup()
  const other = setup().props
  let release!: (data: unknown) => void
  bridge.history.mockResolvedValueOnce({ items: [item(3)], next: null })
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    .mockResolvedValueOnce({ items: [{ ...item(1), state: 'sending', recordId: null }], next: null })
  const view = render(<DeliveryHistory {...props} />)
  await screen.findByLabelText('草稿 1 · 第 3 版的记录号')
  filterHistory('confirmed')
  expect(screen.queryByRole('textbox')).toBeNull()
  view.rerender(<DeliveryHistory {...other} />)
  await screen.findByText('发送中，等待确认')
  await act(async () => release({ items: [item(2)], next: null }))
  expect((screen.getByLabelText('筛选发送状态') as HTMLSelectElement).value).toBe('all')
  expect(screen.getByText('发送中，等待确认')).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(bridge.history).toHaveBeenLastCalledWith({ generation: other.store.generation, before: null })
  expect(bridge.enqueue).not.toHaveBeenCalled()
  expect(bridge.deliver).not.toHaveBeenCalled()
})
