// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { DeliveryHistory } from './DeliveryHistory.tsx'
import type { DeliveryStatus } from './delivery-history.ts'

const bridge = vi.hoisted(() => ({
  history: vi.fn(), confirmedHistory: vi.fn(), catalogHistory: vi.fn(), deliver: vi.fn(), enqueue: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridge, Capacitor: {} }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

type Props = ComponentProps<typeof DeliveryHistory>
const uuid = () => crypto.randomUUID()
const action = '查看本机版本'
const title = '本机发送版本'

function setup(state: DeliveryStatus['state'] = 'waiting') {
  const draftId = uuid(), operationId = uuid()
  const entry: DeliveryStatus = { draftId, operationId, version: 1, state, notBefore: 0,
    recordId: state === 'confirmed' ? uuid() : null }
  bridge.history.mockResolvedValue({ items: [entry], next: null })
  const history = vi.fn<Props['store']['history']>()
  const store = { generation: uuid(), history, save: vi.fn(), pending: vi.fn(), ids: vi.fn(), recover: vi.fn() }
  const props: Props = { store, ids: [draftId], offline: true, signal: new AbortController().signal,
    onExpired: vi.fn(), refresh: 0 }
  const files = ['z.jpg', 'a.jpg'].map((name, i) => ({ localFileId: uuid(), name,
    mediaType: 'image/jpeg', bytes: 2, sha256: String(i).repeat(64) }))
  const row = { operationId, version: 1, missing: [files[1]!.localFileId],
    input: { draftId, expectedVersion: 0, text: '合成入队原文', files, external: [] } }
  const newer = { operationId: uuid(), version: 2, missing: [],
    input: { ...row.input, text: '后续修改', expectedVersion: 1, files: [] } }
  history.mockResolvedValue([newer, row])
  return { props, store, row, newer }
}

async function open() {
  const trigger = await screen.findByText(action)
  await act(async () => { fireEvent.click(trigger) })
  return trigger
}

test.each(['waiting', 'paused', 'sending', 'confirmed'] as const)(
  'offline %s shows only the queued local version and ordered manifest, without a write or remote read',
  async state => {
    const { props, store, row, newer } = setup(state)
    render(<DeliveryHistory {...props} />)
    await screen.findByText(action)
    expect(store.history).not.toHaveBeenCalled()
    const filter = screen.getByLabelText('筛选发送状态') as HTMLSelectElement
    const selected = state === 'confirmed' ? 'confirmed' : 'pending'
    fireEvent.change(filter, { target: { value: selected } })
    const trigger = await open()
    const dialog = screen.getByRole('dialog', { name: title })
    expect(store.history).toHaveBeenCalledWith(row.input.draftId)
    expect(dialog.textContent).toContain(row.input.text)
    expect(dialog.textContent).not.toContain(newer.input.text)
    expect(dialog.textContent).toMatch(/z\.jpg[\s\S]*a\.jpg/)
    expect(dialog.textContent).toContain('原件缺失')
    const slots = within(dialog).getAllByRole('listitem')
    expect(slots.map(slot => slot.querySelector('code')?.textContent)).toEqual(row.input.files.map(file => file.sha256))
    expect(slots[1]!.textContent).toContain('保存时的 SHA-256')
    expect(within(dialog).queryByRole('textbox')).toBeNull()
    fireEvent(window, new Event('eln-device-back', { cancelable: true }))
    expect(screen.queryByRole('dialog', { name: title })).toBeNull()
    expect(filter.value).toBe(selected)
    expect(document.activeElement).toBe(trigger)
    for (const call of [store.save, bridge.confirmedHistory, bridge.catalogHistory, bridge.enqueue, bridge.deliver]) {
      expect(call).not.toHaveBeenCalled()
    }
  },
)

test('a damaged delivery cannot select a local version', async () => {
  const { props, store } = setup('damaged')
  render(<DeliveryHistory {...props} />)
  await screen.findByText('发送记录无法核实')
  expect(screen.queryByText(action)).toBeNull()
  expect(store.history).not.toHaveBeenCalled()
})

test('missing, wrong operation, wrong version and foreign draft never fall back to another snapshot', async () => {
  const { props, store, row, newer } = setup()
  for (const rows of [[], [{ ...row, operationId: uuid() }], [{ ...newer, operationId: row.operationId }],
    [{ ...row, input: { ...row.input, draftId: uuid() } }]]) {
    store.history.mockResolvedValue(rows)
    const view = render(<DeliveryHistory {...props} />)
    await open()
    const dialog = screen.getByRole('dialog', { name: title })
    await within(dialog).findByRole('alert')
    expect(dialog.textContent).not.toMatch(/合成入队原文|后续修改|z\.jpg/)
    view.unmount()
  }
})

test('expired local access notifies the current host', async () => {
  const { props, store } = setup()
  store.history.mockRejectedValue(new Error('SESSION_EXPIRED'))
  render(<DeliveryHistory {...props} />)
  await open()
  await waitFor(() => expect(props.onExpired).toHaveBeenCalledTimes(1))
})

test('a late local read after switching accounts cannot reveal the previous text', async () => {
  const { props, store, row } = setup()
  let finish!: () => void
  store.history.mockImplementation(() => new Promise(resolve => { finish = () => resolve([row]) }))
  const view = render(<DeliveryHistory {...props} />)
  await open()
  expect(store.history).toHaveBeenCalled()
  const next = setup('paused').props
  view.rerender(<DeliveryHistory {...next} />)
  await screen.findByText('已暂停，尚未确认')
  await act(async () => finish())
  expect(screen.queryByRole('dialog', { name: title })).toBeNull()
  expect(document.body.textContent).not.toContain(row.input.text)
  expect(next.onExpired).not.toHaveBeenCalled()
})
