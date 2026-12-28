// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { PendingTransfers } from './PendingTransfers.tsx'
import { summarizePending, type PendingItem, type PendingPort } from './pending-port.ts'

afterEach(cleanup)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function setup(overrides: Partial<PendingItem> = {}) {
  const item: PendingItem = {
    draftId: crypto.randomUUID(), version: 2, latest: 5, kind: 'note', text: '待传原版',
    fileCount: 1, externalCount: 0, notBefore: 0, largeCount: 0, overLimit: false,
    targets: [], damaged: false, ...overrides,
  }
  const list = vi.fn<PendingPort['list']>().mockResolvedValue({ items: [item], after: null })
  const resume = vi.fn<PendingPort['resume']>().mockResolvedValue(undefined)
  const props = { port: { list, resume }, offline: false, onLock: vi.fn() }
  return { props, item, list, resume }
}

async function openConfirmation() {
  fireEvent.click(await screen.findByRole('button', { name: '核实并续传' }))
  return screen.findByRole('button', { name: '确认续传' })
}

test('resumes only the confirmed original version and refreshes after verified success', async () => {
  const { props, item, list, resume } = setup()
  const expected = { ...item }
  list.mockResolvedValueOnce({ items: [item], after: null }).mockResolvedValue({ items: [], after: null })
  const done = deferred<void>()
  resume.mockReturnValueOnce(done.promise)
  render(<PendingTransfers {...props} />)
  const confirm = await openConfirmation()
  expect(resume).not.toHaveBeenCalled()
  fireEvent.click(confirm)
  await waitFor(() => expect(resume).toHaveBeenCalledWith(expected, false, expect.any(AbortSignal)))
  // The port binds its receipt to this exact row.
  expect(resume.mock.calls[0]![0]).toBe(item)
  expect(screen.queryByText(/已核实同步/)).toBeNull()
  expect(list).toHaveBeenCalledTimes(1)
  await act(async () => { done.resolve() })
  await screen.findByText(/已核实同步，其他版本未改动。/)
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  expect(screen.queryByText(/待传原版/)).toBeNull()
  expect(resume).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '刷新' }))
})

test('cancelling restores focus to the exact row even when the click did not focus it', async () => {
  const { props, item, list } = setup()
  list.mockResolvedValue({ items: [item, { ...item, draftId: crypto.randomUUID() }], after: null })
  render(<PendingTransfers {...props} />)
  const triggers = await screen.findAllByRole('button', { name: '核实并续传' })
  fireEvent.click(triggers[1]!)
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(document.activeElement).toBe(triggers[1])
})

test('a late list from the previous login cannot displace or disclose rows in the new session', async () => {
  const old = setup()
  const next = setup({ text: '新账号条目' })
  const late = deferred<Awaited<ReturnType<PendingPort['list']>>>()
  old.list.mockReturnValueOnce(late.promise)
  const view = render(<PendingTransfers {...old.props} />)
  await waitFor(() => expect(old.list).toHaveBeenCalledWith(undefined, expect.any(AbortSignal)))
  view.rerender(<PendingTransfers {...old.props} port={next.props.port} />)
  await screen.findByText(/新账号条目/)
  await act(async () => { late.resolve({ items: [old.item], after: null }) })
  expect(screen.queryByText(/待传原版/)).toBeNull()
  expect(screen.getByText(/新账号条目/)).toBeTruthy()
  expect(old.props.onLock).not.toHaveBeenCalled()
})

test.each(['STALE_SESSION', 'SESSION_EXPIRED'])('locks on a %s response without exposing diagnostics', async code => {
  const { props, resume } = setup()
  resume.mockRejectedValueOnce({ code, message: 'private diagnostic' })
  render(<PendingTransfers {...props} />)
  fireEvent.click(await openConfirmation())
  await waitFor(() => expect(props.onLock).toHaveBeenCalledTimes(1))
  expect(screen.queryByText(/private diagnostic|已核实同步/)).toBeNull()
})

test('changed limits in another tab require a reload before resuming', async () => {
  const { props, resume } = setup({ largeCount: 1 })
  resume.mockRejectedValueOnce(new Error('POLICY_CHANGED'))
  render(<PendingTransfers {...props} />)
  const confirm = await openConfirmation()
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(confirm)
  await screen.findByText(/上传限制已变化。请重新加载页面后核对再续传/)
  expect(screen.queryByText(/已核实同步/)).toBeNull()
  expect((await openConfirmation()).hasAttribute('disabled')).toBe(true)
})

test('a full server keeps the draft, hides diagnostics and asks for new consent on retry', async () => {
  const { props, resume } = setup({ largeCount: 1 })
  resume.mockRejectedValueOnce({ code: 'QUOTA_EXCEEDED', details: 'private diagnostic' })
  render(<PendingTransfers {...props} />)
  const confirm = await openConfirmation()
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(confirm)
  await screen.findByText(/服务器可用空间仍不足/)
  expect(screen.queryByText(/private diagnostic|已核实同步/)).toBeNull()
  const retry = await openConfirmation()
  expect(retry.hasAttribute('disabled')).toBe(true)
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  expect(resume).toHaveBeenCalledTimes(1)
})

test('locks when the pending list reports an invalid session', async () => {
  const { props, list } = setup()
  list.mockRejectedValueOnce({ code: 'STALE_SESSION' })
  render(<PendingTransfers {...props} />)
  await waitFor(() => expect(props.onLock).toHaveBeenCalledTimes(1))
  expect(screen.queryByText(/待传原版/)).toBeNull()
})

test('logout and backup count each revision once and reject late results after cancellation', async () => {
  const { props, item, list } = setup()
  const stop = new AbortController()
  list.mockResolvedValueOnce({ items: [], local: 2, after: { draftId: item.draftId, version: 1 } })
    .mockResolvedValueOnce({ items: [item, { ...item, version: 3, received: true },
      { ...item, version: 4, damaged: true }], after: null })
  await expect(summarizePending(props.port, stop.signal)).resolves.toEqual({
    local: 2, pending: 1, partial: 1, damaged: 1, total: 5,
  })
  const scan = summarizePending(props.port, stop.signal)
  stop.abort()
  await expect(scan).rejects.toMatchObject({ name: 'AbortError' })
})

test('distinguishes an unsent local draft from partially acknowledged sources', async () => {
  const { props, item, list } = setup({ received: true })
  list.mockResolvedValueOnce({ items: [item], local: 1, after: null })
  render(<PendingTransfers {...props} />)
  await screen.findByText(/1 份仅本机草稿，尚未发起同步/)
  expect(screen.getByText(/已收到部分来源回执，完整同步尚未确认/)).toBeTruthy()
  expect(screen.getAllByRole('button', { name: '核实并续传' })).toHaveLength(1)
})

test('offline rows cannot start a transfer', async () => {
  const { props, resume } = setup()
  render(<PendingTransfers {...props} offline />)
  await screen.findByText(/待传原版/)
  const start = screen.getByRole('button', { name: '核实并续传' })
  expect(start.hasAttribute('disabled')).toBe(true)
  fireEvent.click(start)
  expect(screen.queryByRole('button', { name: '确认续传' })).toBeNull()
  expect(resume).not.toHaveBeenCalled()
})

test('losing connectivity during confirmation also prevents sending', async () => {
  const { props, resume } = setup()
  const view = render(<PendingTransfers {...props} />)
  const confirm = await openConfirmation()
  view.rerender(<PendingTransfers {...props} offline />)
  expect(confirm.hasAttribute('disabled')).toBe(true)
  fireEvent.click(confirm)
  expect(resume).not.toHaveBeenCalled()
})

test.each([{ damaged: true }, { overLimit: true }, { notBefore: Date.now() + 86_400_000 }])(
  'blocks unsafe or premature transfers %o', async overrides => {
    const { props, resume } = setup(overrides)
    render(<PendingTransfers {...props} />)
    const start = await screen.findByRole('button', { name: '核实并续传' })
    expect(start.hasAttribute('disabled')).toBe(true)
    fireEvent.click(start)
    expect(screen.queryByRole('button', { name: '确认续传' })).toBeNull()
    expect(resume).not.toHaveBeenCalled()
  },
)

test('large files require explicit consent before sending', async () => {
  const { props, item, resume } = setup({ largeCount: 1 })
  render(<PendingTransfers {...props} />)
  const confirm = await openConfirmation()
  const consent = screen.getByRole('checkbox')
  expect((consent as HTMLInputElement).checked).toBe(false)
  fireEvent.click(confirm)
  expect(resume).not.toHaveBeenCalled()
  fireEvent.click(consent)
  fireEvent.click(confirm)
  await waitFor(() => expect(resume).toHaveBeenCalledWith(item, true, expect.any(AbortSignal)))
  await screen.findByText(/已核实同步，其他版本未改动。/)
})

test('unmount aborts the pending list request', async () => {
  const { props, list, item } = setup()
  const late = deferred<Awaited<ReturnType<PendingPort['list']>>>()
  list.mockReturnValueOnce(late.promise)
  const view = render(<PendingTransfers {...props} />)
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
  const signal = list.mock.calls[0]![1]
  expect(signal.aborted).toBe(false)
  view.unmount()
  expect(signal.aborted).toBe(true)
  await act(async () => { late.resolve({ items: [item], after: null }) })
  expect(props.onLock).not.toHaveBeenCalled()
})

test('unmount cancels an active resume and ignores its late completion', async () => {
  const { props, list, resume } = setup()
  const late = deferred<void>()
  resume.mockReturnValueOnce(late.promise)
  const view = render(<PendingTransfers {...props} />)
  fireEvent.click(await openConfirmation())
  await waitFor(() => expect(resume).toHaveBeenCalledTimes(1))
  const signal = resume.mock.calls[0]![2]
  expect(signal.aborted).toBe(false)
  view.unmount()
  expect(signal.aborted).toBe(true)
  await act(async () => { late.resolve() })
  expect(list).toHaveBeenCalledTimes(1)
  expect(props.onLock).not.toHaveBeenCalled()
})

test.each(['success', 'failure', 'unmount'])('host sees active resume immediately, then one release on %s', async outcome => {
  const { props, resume } = setup()
  const done = deferred<void>()
  const busy = vi.fn()
  resume.mockImplementationOnce(async () => {
    expect(busy.mock.calls).toEqual([[true]])
    await done.promise
    if (outcome === 'failure') throw new Error('offline')
  })
  const view = render(<PendingTransfers {...props} onBusyChange={busy} />)
  const confirm = await openConfirmation()
  expect(busy).not.toHaveBeenCalled()
  fireEvent.click(confirm)
  expect(busy.mock.calls).toEqual([[true]])
  if (outcome === 'unmount') {
    view.unmount()
    expect(busy.mock.calls).toEqual([[true], [false]])
  }
  await act(async () => { done.resolve() })
  expect(busy.mock.calls).toEqual([[true], [false]])
  if (outcome === 'failure') expect(screen.getByRole('alert').textContent).toContain('续传未确认')
  if (outcome === 'success') expect(screen.getByText(/已核实同步/)).toBeTruthy()
})

test('cancelled resume cannot clear the replacement transfer guard on late settlement', async () => {
  const { props, resume } = setup()
  const stale = deferred<void>()
  const current = deferred<void>()
  const busy = vi.fn()
  resume.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise)
  render(<PendingTransfers {...props} onBusyChange={busy} />)
  fireEvent.click(await openConfirmation())
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(resume.mock.calls[0]![2].aborted).toBe(true)
  expect(busy.mock.calls).toEqual([[true], [false]])
  fireEvent.click(await openConfirmation())
  await act(async () => { stale.resolve() })
  expect(busy.mock.calls).toEqual([[true], [false], [true]])
  expect(screen.queryByText(/已核实同步/)).toBeNull()
  await act(async () => { current.resolve() })
  expect(busy.mock.calls).toEqual([[true], [false], [true], [false]])
})
