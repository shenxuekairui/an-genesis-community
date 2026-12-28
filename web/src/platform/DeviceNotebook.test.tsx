// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { DeviceNotebook } from './DeviceNotebook.tsx'

const drafts = vi.hoisted(() => ({ bind: vi.fn(), ids: vi.fn(), save: vi.fn(), pending: vi.fn(), history: vi.fn() }))
const delivery = vi.hoisted(() => ({ history: vi.fn(), outstanding: vi.fn(), enqueue: vi.fn(), searchCatalog: vi.fn() }))
vi.mock('@capacitor/core', () => ({
  registerPlugin: (name: string) => name === 'DeviceDrafts' ? drafts : delivery,
  Capacitor: { isPluginAvailable: (name: string) => name === 'DeviceDelivery' },
}))
afterEach(() => { cleanup(); vi.resetAllMocks() })

async function library(ids: string[] = [], offline = true, generation = crypto.randomUUID()) {
  drafts.bind.mockResolvedValue({ generation })
  drafts.ids.mockResolvedValue({ ids })
  delivery.history.mockResolvedValue({ items: [], next: null })
  const onClose = vi.fn()
  render(<DeviceNotebook access={{ session: exampleSession, generation: 1, offline }} onClose={onClose} />)
  await screen.findByText('暂无发送记录。')
  return onClose
}

test('draft captions require every version and show only the first line of the newest one', async () => {
  const first = crypto.randomUUID()
  const second = crypto.randomUUID()
  function revision(draftId: string, version: number, text: string) {
    return { operationId: crypto.randomUUID(), version, missing: [],
      input: { draftId, expectedVersion: version - 1, text, files: [], external: [] } }
  }
  drafts.history.mockResolvedValueOnce({ revisions: [revision(first, 2, '缺版旧标题'), revision(first, 3, '缺版新标题')] })
    .mockResolvedValueOnce({ revisions: [revision(second, 2, '光照观察\n正文保留'), revision(second, 1, '已修改标题')] })
  await library([first, second])
  await screen.findByText('光照观察', { exact: true })
  expect(screen.getByRole('group', { name: '本机草稿 1' }).textContent).not.toContain('缺版')
  expect(screen.queryByText(/正文保留|已修改标题/)).toBeNull()
  expect(delivery.enqueue).not.toHaveBeenCalled()
  expect(drafts.save).not.toHaveBeenCalled()
})

test('queued feedback stays with the chosen draft and the history shortcut never resends', async () => {
  const draftId = crypto.randomUUID()
  const operationId = crypto.randomUUID()
  await library([draftId, crypto.randomUUID()])
  delivery.outstanding.mockResolvedValue({ draftId, operationId: null })
  drafts.pending.mockResolvedValue({ revisions: [] })
  drafts.history.mockResolvedValue({ revisions: [{ operationId, version: 1, missing: [],
    input: { draftId, expectedVersion: 0, text: '合成待发草稿', files: [], external: [] } }] })
  delivery.enqueue.mockResolvedValue({ draftId, operationId, version: 1, state: 'queued' })
  const first = within(screen.getByRole('group', { name: '本机草稿 1' }))
  fireEvent.click(first.getByRole('button', { name: '安排发送草稿 1' }))
  expect(delivery.enqueue).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByText('加入待发'))
  await first.findByText('第 1 版已加入待发')
  expect(first.getByRole('status').textContent).toContain('尚未确认送达')
  expect(first.getByRole('button', { name: /打开草稿 1/ }).matches(':enabled')).toBe(true)
  expect(screen.getByRole('group', { name: '本机草稿 2' }).textContent).not.toContain('已加入待发')
  fireEvent.click(screen.getByRole('button', { name: '查看发送记录' }))
  expect(document.activeElement?.contains(screen.getByRole('region', { name: '发送记录' }))).toBe(true)
  // Native delivery finished while the offline notebook stayed in the foreground.
  const receipt = { draftId, operationId, version: 1, state: 'confirmed', recordId: crypto.randomUUID(), notBefore: 0 }
  for (const wrong of [{ operationId: crypto.randomUUID() }, { version: 2 }, { draftId: crypto.randomUUID() }]) {
    const recordId = crypto.randomUUID()
    delivery.history.mockResolvedValueOnce({ next: null, items: [{ ...receipt, ...wrong, recordId }] })
    fireEvent.click(screen.getByText('刷新状态'))
    await screen.findByDisplayValue(recordId)
    expect(first.getByRole('status').textContent).toContain('尚未确认送达')
  }
  delivery.history.mockResolvedValueOnce({ next: null, items: [receipt] })
  fireEvent.click(screen.getByText('刷新状态'))
  await first.findByText('第 1 版已发送')
  expect(first.getByDisplayValue(receipt.recordId)).toBeTruthy()
  fireEvent.click(screen.getByText('刷新状态'))
  await screen.findByText('暂无发送记录。')
  expect(first.getByRole('status').textContent).not.toContain('尚未确认送达')
  expect(delivery.enqueue).toHaveBeenCalledOnce()
})

test('a closed snapshot still revokes its live notebook when the native read is denied', async () => {
  const draftId = crypto.randomUUID()
  const closed = await library([draftId])
  let deny!: (error: Error) => void
  drafts.history.mockClear()
  drafts.history.mockResolvedValueOnce({ revisions: [] })
  drafts.history.mockReturnValueOnce(new Promise((_, reject) => { deny = reject }))
  delivery.history.mockResolvedValueOnce({ next: null, items: [{ draftId, version: 1, state: 'waiting',
    operationId: crypto.randomUUID(), recordId: null, notBefore: 0 }] })
  fireEvent.click(screen.getByText('刷新列表'))
  await waitFor(() => expect(drafts.history).toHaveBeenCalledOnce())
  drafts.history.mockClear()
  fireEvent.click(screen.getByRole('button', { name: '查看发送记录' }))
  fireEvent.click(await screen.findByText('查看本机版本'))
  await waitFor(() => expect(drafts.history).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }))
  await act(async () => deny(new Error('SESSION_EXPIRED')))
  expect(closed).toHaveBeenCalledExactlyOnceWith(true)
})

test.each([false, true])('late search denial after editing the query, notebook replaced=%s', async replaced => {
  const close = await library([], false)
  let reject!: (error: Error) => void
  delivery.searchCatalog.mockReturnValueOnce(new Promise((_, deny) => { reject = deny }))
  fireEvent.click(screen.getByRole('navigation').querySelector('[data-notebook-tab="find"]')!)
  const input = screen.getByRole('searchbox', { name: '关键词' })
  fireEvent.change(input, { target: { value: '旧关键词' } })
  fireEvent.click(screen.getByText('查找全库'))
  await waitFor(() => expect(delivery.searchCatalog).toHaveBeenCalledOnce())
  fireEvent.change(input, { target: { value: '另一关键词' } })
  if (replaced) {
    // Rebinding can reuse the native generation. A refusal belongs only to
    // the lifetime which opened the search, never its replacement.
    fireEvent.click(screen.getByRole('button', { name: '工作台' }))
    fireEvent.click(screen.getByText('刷新列表'))
    await waitFor(() => expect(delivery.history).toHaveBeenCalledTimes(2))
  }
  await act(async () => reject(Object.assign(new Error('SESSION_EXPIRED'), { code: undefined })))
  if (replaced) expect(close).not.toHaveBeenCalled()
  else expect(close).toHaveBeenCalledExactlyOnceWith(true)
})

async function interrupt() {
  drafts.bind.mockRejectedValueOnce(new Error('STORAGE_FULL'))
  await act(async () => { window.dispatchEvent(new Event('pageshow')) })
  return screen.getByRole('dialog', { name: '暂时无法核验本机身份' })
}

function pendingBinding() {
  let finish!: (reply: { generation: string }) => void
  drafts.bind.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  return (generation: string) => finish({ generation })
}

test('a resume while listing drafts requires a new grant before the list is usable', async () => {
  const generation = crypto.randomUUID()
  drafts.bind.mockResolvedValue({ generation })
  let deliver!: (reply: { ids: string[] }) => void
  drafts.ids.mockReturnValueOnce(new Promise(resolve => { deliver = resolve }))
  delivery.history.mockResolvedValue({ items: [], next: null })
  const onClose = vi.fn()
  render(<DeviceNotebook access={{ session: exampleSession, generation: 1, offline: true }} onClose={onClose} />)
  await waitFor(() => expect(drafts.ids).toHaveBeenCalledOnce())
  const finish = pendingBinding()
  act(() => { window.dispatchEvent(new Event('pageshow')) })
  await act(async () => deliver({ ids: [crypto.randomUUID()] }))
  expect(screen.queryByRole('button', { name: '新建文字快记' })).toBeNull()
  expect(screen.getByRole('dialog', { name: '正在核验本机身份' })).toBeTruthy()
  expect(drafts.bind).toHaveBeenCalledTimes(2)
  await act(async () => finish(crypto.randomUUID()))
  expect(onClose).toHaveBeenCalledExactlyOnceWith(true)
  expect(drafts.save).not.toHaveBeenCalled()
  expect(delivery.enqueue).not.toHaveBeenCalled()
})

async function unsavedEditor() {
  const generation = crypto.randomUUID()
  const onClose = await library([], true, generation)
  fireEvent.click(screen.getByText('新建文字快记'))
  const input = await screen.findByLabelText('实验快记正文') as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: '前台核验前的未存输入' } })
  return { generation, onClose, input }
}

test('pageshow shields an unsaved editor immediately and restores it only for the same grant', async () => {
  const { generation, onClose, input } = await unsavedEditor()
  const finish = pendingBinding()
  act(() => { window.dispatchEvent(new Event('pageshow')) })
  expect(input.closest('[hidden][inert]')).not.toBeNull()
  expect(screen.queryByRole('textbox', { name: '实验快记正文' })).toBeNull()
  expect(screen.getByRole('dialog').hasAttribute('open')).toBe(true)
  expect(drafts.bind).toHaveBeenCalledTimes(2)
  await act(async () => finish(generation))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('textbox', { name: '实验快记正文' })).toBe(input)
  expect(input.value).toBe('前台核验前的未存输入')
  expect(onClose).not.toHaveBeenCalled()
  expect(drafts.save).not.toHaveBeenCalled()
})

test('pageshow blocks the offline send confirmation while the native grant read is pending', async () => {
  const draftId = crypto.randomUUID()
  const generation = crypto.randomUUID()
  const onClose = await library([draftId], true, generation)
  delivery.outstanding.mockResolvedValue({ draftId, operationId: null })
  drafts.pending.mockResolvedValue({ revisions: [] })
  drafts.history.mockResolvedValue({ revisions: [{ operationId: crypto.randomUUID(), version: 1, missing: [],
    input: { draftId, expectedVersion: 0, text: '合成正文', files: [], external: [] } }] })
  fireEvent.click(screen.getByRole('button', { name: '安排发送草稿 1' }))
  const confirm = await screen.findByText('加入待发')
  expect(confirm.hasAttribute('disabled')).toBe(false)
  const finish = pendingBinding()
  act(() => { window.dispatchEvent(new Event('pageshow')) })
  expect(confirm.hasAttribute('disabled')).toBe(true)
  fireEvent.click(confirm)
  expect(delivery.enqueue).not.toHaveBeenCalled()
  await act(async () => finish(generation))
  expect(screen.getByText('加入待发').hasAttribute('disabled')).toBe(false)
  expect(delivery.enqueue).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})

test('a successful older poll cannot unlock a new foreground check that reports a changed grant', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const { generation, onClose, input } = await unsavedEditor()
    const poll = pendingBinding()
    act(() => { vi.advanceTimersByTime(5000) })
    expect(drafts.bind).toHaveBeenCalledTimes(2)
    const foreground = pendingBinding()
    act(() => { window.dispatchEvent(new Event('pageshow')) })
    await act(async () => poll(generation))
    expect(drafts.bind).toHaveBeenCalledTimes(3)
    expect(input.closest('[hidden][inert]')).not.toBeNull()
    expect(screen.queryByRole('textbox', { name: '实验快记正文' })).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => foreground(crypto.randomUUID()))
    expect(onClose).toHaveBeenCalledExactlyOnceWith(true)
    expect(screen.queryByRole('textbox', { name: '实验快记正文' })).toBeNull()
    expect(drafts.save).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

test('a transient native read failure shields the real unsaved editor until its original grant returns', async () => {
  const onClose = await library()
  fireEvent.click(screen.getByText('新建文字快记'))
  const input = await screen.findByLabelText('实验快记正文')
  fireEvent.change(input, { target: { value: '合成未保存的输入' } })
  const shield = await interrupt()
  expect(input.closest('[hidden][inert]')).not.toBeNull()
  expect(screen.queryByRole('textbox', { name: '实验快记正文' })).toBeNull()
  expect(fireEvent(shield, new Event('cancel', { cancelable: true }))).toBe(false)
  expect(window.dispatchEvent(new Event('eln-device-back', { cancelable: true }))).toBe(false)
  expect(shield.hasAttribute('open')).toBe(true)
  drafts.bind.mockRejectedValueOnce(new Error('STORAGE_UNAVAILABLE'))
  await act(async () => { fireEvent.click(screen.getByText('重新核验')) })
  expect(input.closest('[hidden][inert]')).not.toBeNull()
  fireEvent.click(screen.getByText('重新核验'))
  await waitFor(() => expect(shield.isConnected).toBe(false))
  expect(screen.getByRole('textbox', { name: '实验快记正文' })).toBe(input)
  expect((input as HTMLTextAreaElement).value).toBe('合成未保存的输入')
  expect(onClose).not.toHaveBeenCalled()
  expect(drafts.save).not.toHaveBeenCalled()
})

test.each(['SESSION_EXPIRED', 'STALE_SESSION', 'new generation'])('a %s never unlocks hidden content', async code => {
  const onClose = await library()
  const shield = await interrupt()
  if (code === 'new generation') drafts.bind.mockResolvedValueOnce({ generation: crypto.randomUUID() })
  else drafts.bind.mockRejectedValueOnce(new Error(code))
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(onClose).toHaveBeenCalledWith(true)
  expect(shield.hasAttribute('open')).toBe(true)
  await act(async () => { window.dispatchEvent(new Event('pageshow')) })
  expect(drafts.bind).toHaveBeenCalledTimes(3)
})

test('the offline send portal cannot approve a revision during a failed authorization check', async () => {
  const draftId = crypto.randomUUID()
  const onClose = await library([draftId])
  delivery.outstanding.mockResolvedValue({ draftId, operationId: null })
  drafts.pending.mockResolvedValue({ revisions: [] })
  drafts.history.mockResolvedValue({ revisions: [{ operationId: crypto.randomUUID(), version: 1, missing: [],
    input: { draftId, expectedVersion: 0, text: '合成正文', files: [], external: [] } }] })
  fireEvent.click(screen.getByRole('button', { name: '安排发送草稿 1' }))
  const confirm = await screen.findByText('加入待发')
  expect(confirm.hasAttribute('disabled')).toBe(false)
  const shield = await interrupt()
  expect(shield.hasAttribute('open')).toBe(true)
  expect(confirm.hasAttribute('disabled')).toBe(true)
  fireEvent.click(confirm)
  expect(delivery.enqueue).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})

test('the notebook routes back to an open preview before leaving the clean editor, even with no other back listener', async () => {
  const closed = await library()
  fireEvent.click(screen.getByText('新建文字快记'))
  const input = await screen.findByLabelText('实验快记正文')
  const preview = document.createElement('dialog')
  preview.dataset.originalViewer = ''
  preview.open = true
  const cancel = vi.fn((e: Event) => e.preventDefault())
  preview.addEventListener('cancel', cancel)
  document.body.appendChild(preview)
  try {
    act(() => { expect(window.dispatchEvent(new Event('eln-device-back', { cancelable: true }))).toBe(false) })
    expect(cancel).toHaveBeenCalledOnce()
    expect(input.isConnected).toBe(true)
    expect(closed).not.toHaveBeenCalled()
    expect(drafts.save).not.toHaveBeenCalled()
    expect(delivery.enqueue).not.toHaveBeenCalled()
  } finally { preview.remove() }
})
