// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState, type ComponentProps } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { ManualDelivery } from './ManualDelivery.tsx'
import { enqueueDelivery, previewDelivery, sendDelivery } from './manual-delivery.ts'

vi.mock('./manual-delivery.ts', () => ({ enqueueDelivery: vi.fn(), previewDelivery: vi.fn(), sendDelivery: vi.fn() }))

type Props = ComponentProps<typeof ManualDelivery>
const preview = vi.mocked(previewDelivery)
const send = vi.mocked(sendDelivery)
const enqueue = vi.mocked(enqueueDelivery)

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function setup(bytes = 11) {
  const life = new AbortController()
  const props: Props = {
    draftId: crypto.randomUUID(), index: 1, disabled: false, signal: life.signal, onExpired: vi.fn(),
    store: { generation: crypto.randomUUID() } as Props['store'],
    session: {
      userId: crypto.randomUUID(), spaceId: crypto.randomUUID(), canInvite: false,
      aiEnabled: false, promptBytes: 10, maxFileBytes: 20,
    },
  }
  const row = {
    replay: false, olderPending: false,
    draftId: props.draftId, operationId: crypto.randomUUID(), version: 3, text: '合成观测',
    files: [bytes, 3].map(size => ({
      localFileId: crypto.randomUUID(), name: '同名.png', bytes: size,
      mediaType: 'image/png', sha256: 'a'.repeat(64),
    })),
  }
  const receipt = { recordId: crypto.randomUUID(), revisionId: crypto.randomUUID() }
  preview.mockResolvedValue(row)
  send.mockResolvedValue(receipt)
  return { life, props, row, receipt }
}

function entry() { return screen.getByRole('button', { name: '发送草稿 1' }) }
async function inspect() {
  fireEvent.click(entry())
  return await screen.findByRole('button', { name: '确认发送' })
}

async function inspectOffline() {
  fireEvent.click(screen.getByRole('button', { name: '安排发送草稿 1' }))
  return screen.findByRole('button', { name: '加入待发' })
}

test.each([false, true])('identity pause hides the preview without losing consent or acting on back (offline=%s)', async offline => {
  const { props, row } = setup()
  const view = render(<ManualDelivery {...props} offline={offline} />)
  const submit = offline ? await inspectOffline() : await inspect()
  const checkbox = screen.getByRole('checkbox') as HTMLInputElement
  fireEvent.click(checkbox)
  expect(checkbox.checked).toBe(true)
  view.rerender(<ManualDelivery {...props} offline={offline} paused />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(checkbox.disabled).toBe(true)
  expect(submit.hasAttribute('disabled')).toBe(true)
  fireEvent.click(submit)
  fireEvent.click(screen.getByLabelText('关闭对话框'))
  window.dispatchEvent(new Event('eln-device-back', { cancelable: true }))
  expect(send).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
  view.rerender(<ManualDelivery {...props} offline={offline} />)
  expect(screen.getByRole('dialog').textContent).toContain(row.text)
  expect(screen.getByRole('checkbox')).toBe(checkbox)
  expect(checkbox.checked).toBe(true)
  expect(submit.hasAttribute('disabled')).toBe(false)
  expect(preview).toHaveBeenCalledOnce()
})

test('a network switch releases the old send and a late rejection cannot unlock its replacement', async () => {
  const { props } = setup(1)
  const pending = deferred<Awaited<ReturnType<typeof sendDelivery>>>()
  const queued = deferred<Awaited<ReturnType<typeof enqueueDelivery>>>()
  send.mockReturnValueOnce(pending.promise)
  enqueue.mockReturnValueOnce(queued.promise)
  const changes = vi.fn()
  const settled = vi.fn()
  function Host({ offline }: { offline: boolean }) {
    const [busy, setBusy] = useState(false)
    return <ManualDelivery {...props} offline={offline} disabled={busy} onSettled={settled}
      onBusyChange={value => { changes(value); setBusy(value) }} />
  }
  const view = render(<Host offline={false} />)
  fireEvent.click(await inspect())
  view.rerender(<Host offline />)
  expect(send.mock.calls[0]![3].aborted).toBe(true)
  expect(changes.mock.calls).toEqual([[true], [false]])
  fireEvent.click(await inspectOffline())
  await act(async () => pending.reject(new Error('SESSION_EXPIRED')))
  expect(changes.mock.calls).toEqual([[true], [false], [true]])
  expect(props.onExpired).not.toHaveBeenCalled()
  expect(settled).not.toHaveBeenCalled()
  await act(async () => queued.resolve({ state: 'queued', version: 3 }))
  expect(changes.mock.calls).toEqual([[true], [false], [true], [false]])
  expect(settled).toHaveBeenCalledTimes(1)
})

test.each(['unmount', 'abort', 'policy'])('releases a pending enqueue exactly once on %s', async reason => {
  const { props, life } = setup(1)
  const queued = deferred<Awaited<ReturnType<typeof enqueueDelivery>>>()
  enqueue.mockReturnValueOnce(queued.promise)
  const busy = vi.fn()
  const settled = vi.fn()
  const view = render(<ManualDelivery {...props} offline onBusyChange={busy} onSettled={settled} />)
  fireEvent.click(await inspectOffline())
  if (reason === 'unmount') view.unmount()
  else if (reason === 'abort') act(() => life.abort())
  else view.rerender(<ManualDelivery {...props} offline onBusyChange={busy} onSettled={settled}
    session={{ ...props.session, maxFileBytes: 40 }} />)
  expect(busy.mock.calls).toEqual([[true], [false]])
  expect(enqueue.mock.calls[0]![3].aborted).toBe(true)
  await act(async () => queued.resolve({ state: 'queued', version: 3 }))
  expect(busy.mock.calls).toEqual([[true], [false]])
  expect(settled).not.toHaveBeenCalled()
  expect(screen.queryByText(/已加入待发/)).toBeNull()
})

test('offline approval freezes only this revision after consent without claiming delivery', async () => {
  const { props, row } = setup(20)
  const busy = vi.fn()
  const settled = vi.fn()
  const attempt = deferred<Awaited<ReturnType<typeof enqueueDelivery>>>()
  enqueue.mockReturnValueOnce(attempt.promise)
  render(<ManualDelivery {...props} offline onBusyChange={busy} onSettled={settled} />)
  expect(screen.queryByRole('button', { name: '发送草稿 1' })).toBeNull()
  const confirm = await inspectOffline()
  expect(screen.getByText('草稿 1 · 第 3 版')).toBeTruthy()
  expect(screen.getByText(row.text)).toBeTruthy()
  expect(screen.getByText(/联网后自动核验本账号授权/)).toBeTruthy()
  expect(screen.getAllByRole('listitem').map(e => e.textContent)).toEqual([
    '同名.png · 20 字节（大文件）', '同名.png · 3 字节',
  ])
  expect(confirm.hasAttribute('disabled')).toBe(true)
  fireEvent.click(confirm)
  expect(enqueue).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('checkbox', { name: '同意发送大文件' }))
  fireEvent.click(confirm)
  fireEvent.click(confirm)
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(enqueue).toHaveBeenCalledWith(props.store, row, true, expect.any(AbortSignal))
  expect(busy).toHaveBeenLastCalledWith(true)
  expect(screen.queryByText(/已加入待发/)).toBeNull()
  await act(async () => attempt.resolve({ state: 'queued', version: row.version }))
  expect(screen.getByText('第 3 版已加入待发')).toBeTruthy()
  expect(screen.getByText(/尚未确认送达/)).toBeTruthy()
  expect(busy).toHaveBeenLastCalledWith(false)
  expect(settled).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
  expect(screen.queryByText(/已发送/)).toBeNull()
  expect(screen.queryByLabelText('记录 ID')).toBeNull()
})

test('switching to online review clears the offline choice and large-file consent', async () => {
  const { props } = setup()
  const view = render(<ManualDelivery {...props} offline />)
  await inspectOffline()
  fireEvent.click(screen.getByRole('checkbox'))
  view.rerender(<ManualDelivery {...props} offline={false} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect((await inspect()).hasAttribute('disabled')).toBe(true)
  expect(enqueue).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

test.each([
  ['ALREADY_CONFIRMED', '此版本已有回执'],
  ['MANUAL_REQUIRED', '重新在线核验账号后手动处理'],
  ['INVALID_RESPONSE', '未确认加入待发'],
])('offline %s refreshes the history without reporting success', async (code, hint) => {
  const { props } = setup(1)
  const settled = vi.fn()
  enqueue.mockRejectedValueOnce({ code, message: 'private diagnostic' })
  render(<ManualDelivery {...props} offline onSettled={settled} />)
  fireEvent.click(await inspectOffline())
  expect((await screen.findByRole('alert')).textContent).toContain(hint)
  expect(screen.queryByText(/已发送|已加入待发|private diagnostic/)).toBeNull()
  expect(screen.queryByLabelText('记录 ID')).toBeNull()
  expect(settled).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})

test('a late enqueue acknowledgment cannot affect the next account', async () => {
  const first = setup(1)
  const pending = deferred<Awaited<ReturnType<typeof enqueueDelivery>>>()
  enqueue.mockReturnValueOnce(pending.promise)
  const view = render(<ManualDelivery {...first.props} offline />)
  fireEvent.click(await inspectOffline())
  const second = setup(2)
  view.rerender(<ManualDelivery {...second.props} offline />)
  expect(enqueue.mock.calls[0]![3].aborted).toBe(true)
  await act(async () => pending.resolve({ state: 'queued', version: 3 }))
  expect(screen.queryByText(/已加入待发|已发送/)).toBeNull()
  expect(second.props.onExpired).not.toHaveBeenCalled()
})

test('manual replay clearly marks the selected older version and locks the parent while sending', async () => {
  const { props, row, receipt } = setup(3)
  const busy = vi.fn()
  const settled = vi.fn()
  const attempt = deferred<typeof receipt>()
  preview.mockResolvedValue({ ...row, replay: true })
  send.mockReturnValue(attempt.promise)
  render(<ManualDelivery {...props} onBusyChange={busy} onSettled={settled} />)
  fireEvent.click(entry())
  const retry = await screen.findByText('重试此版本')
  expect(screen.getByRole('alert').textContent).toContain('不发送后续修改')
  fireEvent.click(retry)
  expect(busy).toHaveBeenLastCalledWith(true)
  await act(async () => attempt.resolve(receipt))
  expect(busy).toHaveBeenLastCalledWith(false)
  expect(settled).toHaveBeenCalledTimes(1)
})

test('an older unfinished save is flagged before approval', async () => {
  const { props, row } = setup(3)
  preview.mockResolvedValue({ ...row, olderPending: true })
  render(<ManualDelivery {...props} />)
  fireEvent.click(entry())
  await screen.findByText(/更早的未完成保存/)
  expect(send).not.toHaveBeenCalled()
})

test('shows the precise revision, same-name file order and consent before sending once', async () => {
  const { props, row, receipt } = setup(20)
  const pending = deferred<typeof receipt>()
  send.mockReturnValueOnce(pending.promise)
  render(<ManualDelivery {...props} />)
  const confirm = await inspect()
  expect(screen.getByText('草稿 1 · 第 3 版')).toBeTruthy()
  expect(screen.getByText(row.text)).toBeTruthy()
  expect(screen.getAllByRole('listitem').map(e => e.textContent)).toEqual([
    '同名.png · 20 字节（大文件）', '同名.png · 3 字节',
  ])
  expect(confirm.hasAttribute('disabled')).toBe(true)
  fireEvent.click(confirm)
  expect(send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('checkbox', { name: '同意发送大文件' }))
  fireEvent.click(confirm)
  fireEvent.click(confirm)
  fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }))
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  expect(window.dispatchEvent(new Event('eln-device-back', { cancelable: true }))).toBe(false)
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith(props.store, row, true, expect.any(AbortSignal))
  expect(send.mock.calls[0]![1]).toBe(row)
  expect(screen.queryByText(/已发送/)).toBeNull()
  await act(async () => { pending.resolve(receipt) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('第 3 版已发送')).toBeTruthy()
  expect((screen.getByLabelText('记录 ID') as HTMLInputElement).value).toBe(receipt.recordId)
})

test('the maximum overrides consent and disabled or aborted bindings cannot start', async () => {
  const { props, life } = setup(21)
  const view = render(<ManualDelivery {...props} disabled />)
  fireEvent.click(entry())
  expect(preview).not.toHaveBeenCalled()
  view.rerender(<ManualDelivery {...props} />)
  const confirm = await inspect()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('大小上限')
  expect(confirm.hasAttribute('disabled')).toBe(true)
  fireEvent.click(confirm)
  act(() => life.abort())
  expect(screen.queryByText('合成观测')).toBeNull()
  expect(send).not.toHaveBeenCalled()
})

test('only files over the prompt threshold require a checkbox', async () => {
  const { props } = setup(10)
  render(<ManualDelivery {...props} />)
  const confirm = await inspect()
  expect(screen.queryByRole('checkbox')).toBeNull()
  fireEvent.click(confirm)
  await screen.findByText('第 3 版已发送')
  expect(send.mock.calls[0]![2]).toBe(false)
})

test('closing, reopening and retrying after an interruption each require new consent', async () => {
  const { props } = setup()
  send.mockRejectedValueOnce(new Error('private diagnostic'))
  render(<ManualDelivery {...props} />)
  await inspect()
  fireEvent.click(screen.getByRole('checkbox'))
  act(() => { window.dispatchEvent(new Event('eln-device-back', { cancelable: true })) })
  expect(send).not.toHaveBeenCalled()
  const confirm = await inspect()
  expect(confirm.hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(confirm)
  expect((await screen.findByRole('alert')).textContent).toContain('重试同一版本')
  expect(screen.queryByText(/private diagnostic|已发送/)).toBeNull()
  expect((await inspect()).hasAttribute('disabled')).toBe(true)
  expect(preview).toHaveBeenCalledTimes(3)
  expect(send).toHaveBeenCalledTimes(1)
})

test.each(['STALE_SESSION', 'SESSION_EXPIRED', 'POLICY_CHANGED'])('locks on %s without retaining text', async code => {
  const { props } = setup(2)
  send.mockRejectedValueOnce({ code, message: 'private diagnostic' })
  render(<ManualDelivery {...props} />)
  fireEvent.click(await inspect())
  await waitFor(() => expect(props.onExpired).toHaveBeenCalledTimes(1))
  expect(screen.queryByText(/合成观测|private diagnostic|已发送/)).toBeNull()
})

test('a late confirmation or authorization error cannot affect a different binding', async () => {
  const first = setup(1)
  const receipt = deferred<typeof first.receipt>()
  send.mockReturnValueOnce(receipt.promise)
  const view = render(<ManualDelivery {...first.props} />)
  fireEvent.click(await inspect())
  const second = setup(2)
  view.rerender(<ManualDelivery {...second.props} />)
  expect(send.mock.calls[0]![3].aborted).toBe(true)
  expect(screen.queryByText(first.row.text)).toBeNull()
  await act(async () => { receipt.resolve(first.receipt) })
  expect(screen.queryByLabelText('记录 ID')).toBeNull()
  const loading = deferred<typeof second.row>()
  preview.mockReturnValueOnce(loading.promise)
  fireEvent.click(entry())
  view.unmount()
  await act(async () => { loading.reject(new Error('SESSION_EXPIRED')) })
  expect(second.props.onExpired).not.toHaveBeenCalled()
})

test.each([
  ['DRAFT_PENDING', '未完成的保存'], ['MISSING_ORIGINAL', '原件缺失'],
  ['COMMAND_TOO_LARGE', '清单过长'], ['VERSION_CONFLICT', '版本已变化'],
  ['CONSENT_REQUIRED', '需要确认大文件'], ['DELIVERY_BUSY', '等待重试'],
])('shows a safe %s diagnostic and never confirms a failed preview', async (code, hint) => {
  const { props } = setup()
  preview.mockRejectedValueOnce(new Error(code))
  render(<ManualDelivery {...props} />)
  fireEvent.click(entry())
  expect((await screen.findByRole('alert')).textContent).toContain(hint)
  expect(send).not.toHaveBeenCalled()
})
