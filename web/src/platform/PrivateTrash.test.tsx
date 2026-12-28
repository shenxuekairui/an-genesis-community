// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import type { TrashEntry } from '../../../contracts/trash.ts'
import type { TrashHolds } from '../../../contracts/trash-holds.ts'
import type { TrashPreview, TrashPreviewRequest } from '../../../contracts/trash-preview.ts'
import { PrivateTrash } from './PrivateTrash.tsx'
import type { TrashPort } from './trash-client.ts'

afterEach(cleanup)
const record: TrashPreviewRequest = { kind: 'record', id: crypto.randomUUID(), version: 3 }
const source: TrashPreviewRequest = { kind: 'source', id: crypto.randomUUID(), version: 2 }
const entry: TrashEntry = {
  target: record, trashId: crypto.randomUUID(), deletedAt: '2026-12-25T00:01:02.123456Z',
}
const trash = { items: [{ label: '甲的回收记录', target: record, entry }], nextCursor: null }
const empty = { items: [], nextCursor: null }
const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const find = (name: string) => screen.findByRole('button', { name })

function impact(target: TrashPreviewRequest): TrashPreview {
  return {
    target, counts: {
      versions: target.version, files: target.kind === 'source' ? 2 : 0, pendingFiles: 0,
      activeRecords: 0, historicalRecords: 1, activeWorkflows: 0, historicalWorkflows: 2,
      folders: target.kind === 'record' ? 1 : 0, snapshots: 3,
    },
  }
}

function pending<T>() {
  let complete!: (value: T) => void
  const promise = new Promise<T>(resolve => { complete = resolve })
  return { promise, complete }
}

function protection({ trashId, target }: TrashEntry): TrashHolds {
  const { counts } = impact(target)
  const result: TrashHolds = { trashId, target, counts, holds: ['HISTORY', 'EXPORT_SNAPSHOT'] }
  if (target.kind === 'record') result.holds.push('FOLDER', 'SHARED_REVISION_GROUP')
  return result
}

function props() {
  const list = vi.fn<TrashPort['list']>(async kind => {
    if (kind === 'trash') return trash
    const item = kind === 'record' ? { label: '甲的实验', target: record } : { label: '甲的照片', target: source }
    return { items: [item], nextCursor: null }
  })
  const port = {
    list,
    holds: vi.fn<TrashPort['holds']>(async item => protection(item)),
    preview: vi.fn<TrashPort['preview']>(async target => impact(target)),
    move: vi.fn<TrashPort['move']>(async preview => ({ ...entry, target: preview.target })),
    restore: vi.fn<TrashPort['restore']>(async () => {}),
  }
  return { port, active: true, offline: false, signal: new AbortController().signal, onChange: vi.fn(), onLock: vi.fn() }
}

test('keyboard disclosure reads holds only on demand, clears on collapse and rechecks without writing', async () => {
  const user = userEvent.setup()
  const p = props()
  render(<PrivateTrash {...p} />)
  const trigger = await find('查看保护原因')
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(p.port.holds).not.toHaveBeenCalled()
  trigger.focus()
  await user.keyboard('{Enter}')
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(p.port.holds.mock.calls[0]![0]).toBe(entry)
  const details = document.getElementById(trigger.getAttribute('aria-controls')!)!
  expect(await within(details).findByText('共 3 个版本，0 份文件。')).toBeTruthy()
  expect(details.textContent).toContain('历史版本或证据仍在引用')
  expect(details.textContent).toContain('导出快照仍在引用')
  expect(details.textContent).toContain('仍归属于目录')
  expect(details.textContent).toContain('与其他记录在同一次操作中修订')
  expect(details.textContent).not.toContain(entry.trashId)
  expect(details.textContent).not.toContain(record.id)
  await user.keyboard(' ')
  expect(document.activeElement).toBe(trigger)
  expect(details.isConnected).toBe(false)
  await user.keyboard('{Enter}')
  expect(p.port.holds).toHaveBeenCalledTimes(2)
  click('还原')
  expect(screen.queryByText(/与其他记录在同一次/)).toBeNull()
  click('取消')
  expect(p.port.move).not.toHaveBeenCalled()
  expect(p.port.restore).not.toHaveBeenCalled()
  expect(p.onChange).not.toHaveBeenCalled()
})

test('changing entries cancels the previous read and even an empty result never offers deletion', async () => {
  const p = props()
  const photo = { ...entry, target: source, trashId: crypto.randomUUID() }
  p.port.list.mockResolvedValue({ items: [
    ...trash.items, { label: '乙组照片', target: source, entry: photo },
  ], nextCursor: null })
  const late = pending<TrashHolds>()
  p.port.holds.mockReturnValueOnce(late.promise).mockResolvedValueOnce({
    trashId: photo.trashId, target: source, holds: [],
    counts: { ...impact(source).counts, historicalRecords: 0, historicalWorkflows: 0, snapshots: 0 },
  })
  render(<PrivateTrash {...p} />)
  const [first, second] = await screen.findAllByRole('button', { name: '查看保护原因' })
  fireEvent.click(first!)
  expect(screen.getByText('正在核实保护原因…')).toBeTruthy()
  fireEvent.click(second!)
  expect(p.port.holds.mock.calls[0]![1].aborted).toBe(true)
  expect(p.port.holds.mock.calls[1]![0]).toBe(photo)
  await screen.findByText('当前未发现保护原因。')
  await act(async () => late.complete(protection(entry)))
  expect(screen.getByText('共 2 个版本，2 份文件。')).toBeTruthy()
  expect(screen.getByText(/不能永久删除。已有备份和导出文件不受影响/)).toBeTruthy()
  expect(screen.queryByText('历史版本或证据仍在引用')).toBeNull()
  expect(screen.queryByRole('button', { name: /删除/ })).toBeNull()
})

test('a collapsed, refreshed or switched account never receives late holds, even for the same handle', async () => {
  const p = props()
  const late = pending<TrashHolds>()
  p.port.holds.mockReturnValue(late.promise)
  const view = render(<PrivateTrash {...p} />)
  fireEvent.click(await find('查看保护原因'))
  click('收起保护原因')
  expect(p.port.holds.mock.calls[0]![1].aborted).toBe(true)
  click('查看保护原因')
  click('刷新')
  expect(p.port.holds.mock.calls[1]![1].aborted).toBe(true)
  fireEvent.click(await find('查看保护原因'))
  click('记录')
  expect(p.port.holds.mock.calls[2]![1].aborted).toBe(true)
  await find('查看影响')
  expect(screen.queryByRole('button', { name: '查看保护原因' })).toBeNull()
  click('已回收')
  fireEvent.click(await find('查看保护原因'))
  view.rerender(<PrivateTrash {...p} signal={new AbortController().signal} />)
  expect(p.port.holds.mock.calls[3]![1].aborted).toBe(true)
  await find('查看保护原因')
  await act(async () => late.complete(protection(entry)))
  expect(screen.queryByText(/历史版本或证据仍在引用|正在核实保护原因/)).toBeNull()
  expect(p.onChange).not.toHaveBeenCalled()
})

test('a wrong handle or missing endpoint does not expose stale results or block ordinary restoration', async () => {
  const p = props()
  p.port.holds.mockResolvedValueOnce({ ...protection(entry), trashId: crypto.randomUUID() })
    .mockRejectedValueOnce({ status: 404, code: 'NOT_FOUND' })
  render(<PrivateTrash {...p} />)
  for (let i = 0; i < 2; i++) {
    fireEvent.click(await find('查看保护原因'))
    expect((await screen.findByRole('alert')).textContent).toContain('无法核实保护原因')
    expect(screen.queryByText(/历史版本或证据仍在引用|当前未发现保护原因/)).toBeNull()
    click('收起保护原因')
  }
  click('还原')
  click('确认还原')
  await screen.findByText('已还原。')
  expect(p.port.restore.mock.calls[0]![0]).toBe(entry)
  expect(p.onChange).toHaveBeenCalledTimes(1)
})

test('a revoked session during a protection check hides the list and locks the panel', async () => {
  const p = props()
  p.port.holds.mockRejectedValueOnce({ status: 401 })
  render(<PrivateTrash {...p} />)
  fireEvent.click(await find('查看保护原因'))
  expect((await screen.findByRole('alert')).textContent).toContain('登录已失效')
  expect(screen.queryByText('甲的回收记录')).toBeNull()
  expect(p.onLock).toHaveBeenCalledTimes(1)
  expect(p.onChange).not.toHaveBeenCalled()
})

test('offline and hidden panels stop a protection check and never auto-expand on return', async () => {
  const p = props()
  const late = pending<TrashHolds>()
  p.port.holds.mockReturnValue(late.promise)
  const view = render(<PrivateTrash {...p} />)
  for (const state of [{ offline: true }, { active: false }]) {
    fireEvent.click(await find('查看保护原因'))
    const signal = p.port.holds.mock.calls.at(-1)![1]
    view.rerender(<PrivateTrash {...p} {...state} />)
    expect(signal.aborted).toBe(true)
    expect(screen.queryByText('甲的回收记录')).toBeNull()
    view.rerender(<PrivateTrash {...p} />)
  }
  await find('查看保护原因')
  await act(async () => late.complete(protection(entry)))
  expect(screen.queryByText('历史版本或证据仍在引用')).toBeNull()
  expect(p.port.holds).toHaveBeenCalledTimes(2)
})

async function inspect(kind = '记录') {
  await find('还原')
  click(kind)
  fireEvent.click(await find('查看影响'))
  return screen.findByRole('dialog', { name: '移入回收站的影响' })
}

test('keyboard users can inspect a restore, escape back to the same trigger and cancel without writing', async () => {
  const user = userEvent.setup()
  const p = props()
  render(<PrivateTrash {...p} />)
  const trigger = await find('还原')
  trigger.focus()
  await user.keyboard('{Enter}')
  const dialog = screen.getByRole('dialog', { name: '还原此项？' })
  expect(within(dialog).getByText('甲的回收记录')).toBeTruthy()
  expect(document.activeElement).toBe(button('关闭对话框'))
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  await user.keyboard('{Enter}')
  await user.click(button('取消'))
  expect(document.activeElement).toBe(trigger)
  expect(p.port.restore).not.toHaveBeenCalled()
  expect(p.onChange).not.toHaveBeenCalled()
})

test.each(['activeRecords', 'activeWorkflows', 'pendingFiles'] as const)('block confirmation for %s', async field => {
  const p = props()
  const preview = impact(source)
  preview.counts[field] = 1
  p.port.preview.mockResolvedValue(preview)
  render(<PrivateTrash {...p} />)
  const dialog = await inspect('来源')
  expect(p.port.preview.mock.calls[0]![0]).toEqual(source)
  expect(within(dialog).getByRole('alert').textContent).toContain(field === 'pendingFiles' ? '待上传' : '当前引用')
  expect(within(dialog).queryByRole('button', { name: '确认移入回收站' })).toBeNull()
  click('取消')
  expect(p.port.move).not.toHaveBeenCalled()
})

test('a mismatched preview never offers confirmation and cancelling a valid preview makes no change', async () => {
  const p = props()
  p.port.preview.mockResolvedValueOnce(impact(source))
  render(<PrivateTrash {...p} />)
  await find('还原')
  click('记录')
  fireEvent.click(await find('查看影响'))
  expect((await screen.findByRole('alert')).textContent).toContain('无法核实影响')
  expect(screen.queryByRole('dialog')).toBeNull()
  click('查看影响')
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('3 个版本')
  expect(dialog.textContent).toContain('历史引用涉及 1 项记录或复核决定和 2 个流程')
  click('取消')
  expect(p.port.move).not.toHaveBeenCalled()
  expect(p.onChange).not.toHaveBeenCalled()
})

test('a refused move refreshes the list and requires a new preview and a new operation', async () => {
  const p = props()
  p.port.move.mockRejectedValueOnce({ code: 'STALE_PREVIEW', status: 409 })
  render(<PrivateTrash {...p} />)
  await inspect()
  click('确认移入回收站')
  expect((await screen.findByRole('alert')).textContent).toContain('影响已变化')
  expect(screen.queryByRole('button', { name: '重试移入' })).toBeNull()
  expect(p.onChange).not.toHaveBeenCalled()
  fireEvent.click(await find('查看影响'))
  fireEvent.click(await find('确认移入回收站'))
  await screen.findByText('已移入回收站。')
  expect(p.port.preview).toHaveBeenCalledTimes(2)
  expect(p.port.move.mock.calls[1]![1]).not.toBe(p.port.move.mock.calls[0]![1])
  expect(p.onChange).toHaveBeenCalledTimes(1)
})

test('stopping an uncertain move preserves the exact preview and key across offline and hidden states', async () => {
  const p = props()
  const late = pending<TrashEntry>()
  const retry = pending<TrashEntry>()
  p.port.move.mockReturnValueOnce(late.promise).mockReturnValueOnce(retry.promise)
  const view = render(<PrivateTrash {...p} />)
  await inspect()
  click('确认移入回收站')
  const [selected, key, signal] = p.port.move.mock.calls[0]!
  expect(selected).toEqual(impact(record))
  expect(key).toMatch(/^[a-f0-9-]{36}$/)
  click('停止等待')
  expect(signal.aborted).toBe(true)
  view.rerender(<PrivateTrash {...p} offline />)
  expect(screen.getByRole('status').textContent).toContain('上次操作尚未确认')
  expect(screen.queryByText('甲的实验')).toBeNull()
  view.rerender(<PrivateTrash {...p} active={false} />)
  expect(screen.queryByRole('region')).toBeNull()
  view.rerender(<PrivateTrash {...p} />)
  expect(p.port.move).toHaveBeenCalledTimes(1)
  expect(p.port.list).toHaveBeenCalledTimes(2)
  click('重试移入')
  const second = p.port.move.mock.calls[1]!
  expect(second[0]).toBe(selected)
  expect(second[1]).toBe(key)
  expect(second[2].aborted).toBe(false)
  await act(async () => late.complete(entry))
  expect(p.onChange).not.toHaveBeenCalled()
  expect(screen.getByText('正在等待回执…')).toBeTruthy()
  await act(async () => retry.complete(entry))
  expect(screen.getByText('已移入回收站。')).toBeTruthy()
  expect(p.onChange).toHaveBeenCalledTimes(1)
})

test('a lost restore response only retries manually, with the original handle and operation', async () => {
  const p = props()
  p.port.restore.mockRejectedValueOnce(new Error('NETWORK_INTERRUPTED'))
  render(<PrivateTrash {...p} />)
  fireEvent.click(await find('还原'))
  click('确认还原')
  await find('重试还原')
  expect(p.onChange).not.toHaveBeenCalled()
  expect(p.port.restore).toHaveBeenCalledTimes(1)
  click('重试还原')
  await screen.findByText('已还原。')
  const first = p.port.restore.mock.calls[0]!
  expect(first[0]).toBe(entry)
  expect(p.port.restore.mock.calls[1]![0]).toBe(entry)
  expect(p.port.restore.mock.calls[1]![1]).toBe(first[1])
  expect(p.onChange).toHaveBeenCalledTimes(1)
})

test('switching accounts aborts a confirmed write and never carries its receipt or retry to another account', async () => {
  const a = props()
  const b = props()
  b.port.list.mockResolvedValue(empty)
  const late = pending<void>()
  a.port.restore.mockReturnValueOnce(late.promise)
  const view = render(<PrivateTrash {...a} />)
  fireEvent.click(await find('还原'))
  click('确认还原')
  view.rerender(<PrivateTrash {...b} />)
  expect(a.port.restore.mock.calls[0]![2].aborted).toBe(true)
  await screen.findByText('回收站为空。')
  await act(async () => late.complete())
  expect(screen.queryByText('甲的回收记录')).toBeNull()
  expect(screen.queryByText(/已还原|重试还原/)).toBeNull()
  expect(a.onChange).not.toHaveBeenCalled()
  expect(b.onChange).not.toHaveBeenCalled()
  expect(b.port.restore).not.toHaveBeenCalled()
})

test('offline never loads data and a stale page cannot populate the next login on the same port', async () => {
  const p = props()
  const late = pending<typeof trash>()
  p.port.list.mockReturnValueOnce(late.promise).mockResolvedValue(empty)
  const view = render(<PrivateTrash {...p} offline />)
  expect(screen.getByRole('status').textContent).toContain('当前离线')
  expect(p.port.list).not.toHaveBeenCalled()
  view.rerender(<PrivateTrash {...p} />)
  view.rerender(<PrivateTrash {...p} signal={new AbortController().signal} />)
  expect(p.port.list.mock.calls[0]![2].aborted).toBe(true)
  await screen.findByText('回收站为空。')
  await act(async () => late.complete(trash))
  expect(screen.queryByText('甲的回收记录')).toBeNull()
  expect(screen.getByText('回收站为空。')).toBeTruthy()
})

test('a revoked lifetime aborts an outstanding preview and hides its label and late dialog', async () => {
  const p = props()
  const life = new AbortController()
  const late = pending<TrashPreview>()
  p.port.preview.mockReturnValueOnce(late.promise)
  render(<PrivateTrash {...p} signal={life.signal} />)
  await find('还原')
  click('记录')
  fireEvent.click(await find('查看影响'))
  act(() => life.abort())
  expect(p.port.preview.mock.calls[0]![1].aborted).toBe(true)
  await act(async () => late.complete(impact(record)))
  expect(screen.getByRole('alert').textContent).toContain('登录已失效')
  expect(screen.queryByText('甲的实验')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(p.port.move).not.toHaveBeenCalled()
})

test.each([{ status: 401 }, { code: 'STALE_SESSION' }])('a login failure on restore locks the panel: %o', async error => {
  const p = props()
  p.port.restore.mockRejectedValueOnce(error)
  render(<PrivateTrash {...p} />)
  fireEvent.click(await find('还原'))
  click('确认还原')
  expect((await screen.findByRole('alert')).textContent).toContain('登录已失效')
  expect(screen.queryByRole('button')).toBeNull()
  expect(p.onLock).toHaveBeenCalledTimes(1)
  expect(p.onChange).not.toHaveBeenCalled()
})

test('cursor navigation supports back, rejects loops, and refreshes from the first page', async () => {
  const p = props()
  const cursor = entry.trashId
  const first = { ...trash, nextCursor: cursor }
  p.port.list.mockResolvedValueOnce(first).mockResolvedValueOnce(empty).mockResolvedValueOnce(first)
    .mockResolvedValueOnce(first).mockResolvedValueOnce(empty)
  render(<PrivateTrash {...p} />)
  await find('还原')
  expect(button('上一页').hasAttribute('disabled')).toBe(true)
  click('下一页')
  await screen.findByText('第 2 页')
  expect(button('下一页').hasAttribute('disabled')).toBe(true)
  click('上一页')
  await find('还原')
  click('下一页')
  expect((await screen.findByRole('alert')).textContent).toContain('请刷新重试')
  expect(screen.queryByText('甲的回收记录')).toBeNull()
  click('刷新')
  await screen.findByText('第 1 页')
  expect(p.port.list.mock.calls.map(call => call[1])).toEqual([null, cursor, null, cursor, null])
})

function clearPreview(): TrashHolds {
  const { counts } = impact(record)
  return {
    target: record, trashId: entry.trashId, holds: [],
    counts: { ...counts, historicalRecords: 0, historicalWorkflows: 0, folders: 0, snapshots: 0 },
  }
}

function purgeProps() {
  const base = props()
  const previewPurge = vi.fn<NonNullable<TrashPort['previewPurge']>>(async () => clearPreview())
  const purgeRecord = vi.fn<NonNullable<TrashPort['purgeRecord']>>(async () => {})
  return { ...base, port: { ...base.port, previewPurge, purgeRecord } }
}

async function approvePurge() {
  fireEvent.click(await find('核对清除影响'))
  fireEvent.click(await find('继续核对'))
  fireEvent.click(screen.getByRole('checkbox', { name: /我已了解永久删除无法恢复/ }))
}

test('only a recycled record with both operations can request a separate purge review', async () => {
  const p = purgeProps()
  const photo = { ...entry, target: source, trashId: crypto.randomUUID() }
  p.port.list.mockResolvedValue({ items: [
    ...trash.items, { label: '来源照片', target: source, entry: photo },
  ], nextCursor: null })
  const { purgeRecord, ...readOnly } = p.port
  const view = render(<PrivateTrash {...p} port={readOnly} />)
  await screen.findByText('来源照片')
  expect(screen.queryByText('核对清除影响')).toBeNull()
  view.rerender(<PrivateTrash {...p} />)
  const trigger = await find('核对清除影响')
  expect(within(screen.getByText('来源照片').closest('li')!).queryByText('核对清除影响')).toBeNull()
  p.port.holds.mockResolvedValueOnce(clearPreview())
  fireEvent.click(screen.getAllByRole('button', { name: '查看保护原因' })[0]!)
  await screen.findByText('当前未发现保护原因。')
  expect(p.port.previewPurge).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
  p.port.previewPurge.mockResolvedValueOnce(protection(entry))
  fireEvent.click(trigger)
  await screen.findByText(/仍受保护/)
  expect(p.port.previewPurge).toHaveBeenCalledExactlyOnceWith(entry, expect.any(AbortSignal))
  expect(screen.getByText('历史版本或证据仍在引用')).toBeTruthy()
  expect(screen.queryByText('继续核对')).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  click('取消')
  expect(purgeRecord).not.toHaveBeenCalled()
  expect(p.port.restore).not.toHaveBeenCalled()
})

test('two-step approval is reset by back, escape and a fresh review, with focus returned to its trigger', async () => {
  const p = purgeProps()
  const user = userEvent.setup()
  render(<PrivateTrash {...p} />)
  const trigger = await find('核对清除影响')
  await user.click(trigger)
  const dialog = within(await screen.findByRole('dialog', { name: /核对永久清除影响/ }))
  expect(document.activeElement).toBe(dialog.getByText('取消'))
  expect(dialog.getByText('甲的回收记录')).toBeTruthy()
  expect(dialog.getByText(/全部 3 个版本/)).toBeTruthy()
  expect(dialog.getByText(/历史备份不会因本次永久删除而自动销毁/)).toBeTruthy()
  expect(screen.queryByText('确认永久清除')).toBeNull()
  click('继续核对')
  expect(button('确认永久清除').hasAttribute('disabled')).toBe(true)
  expect(document.activeElement).toBe(screen.getByRole('checkbox'))
  fireEvent.click(screen.getByRole('checkbox'))
  click('返回核对')
  click('继续核对')
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  fireEvent.click(screen.getByRole('checkbox'))
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(trigger)
  fireEvent.click(await find('继续核对'))
  expect(button('确认永久清除').hasAttribute('disabled')).toBe(true)
  click('取消')
  expect(p.port.previewPurge).toHaveBeenCalledTimes(2)
  expect(p.port.purgeRecord).not.toHaveBeenCalled()
  expect(p.onChange).not.toHaveBeenCalled()
})

test('a wrong handle and a preview altered before final confirmation both fail closed', async () => {
  const p = purgeProps()
  const data = clearPreview()
  p.port.previewPurge.mockResolvedValueOnce({ ...data, trashId: crypto.randomUUID() }).mockResolvedValueOnce(data)
  render(<PrivateTrash {...p} />)
  fireEvent.click(await find('核对清除影响'))
  await screen.findByText(/无法核实影响/)
  expect(screen.queryByRole('dialog')).toBeNull()
  await approvePurge()
  data.holds.push('ACTIVE_RUN')
  click('确认永久清除')
  await screen.findByText(/无法核实这条记录/)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(p.port.purgeRecord).not.toHaveBeenCalled()
})

test('a stopped purge survives hidden and offline states, ignores its late receipt and retries the identical request', async () => {
  const p = purgeProps()
  const late = pending<void>()
  const replay = pending<void>()
  const preview = clearPreview()
  p.port.previewPurge.mockResolvedValueOnce(preview)
  p.port.purgeRecord.mockReturnValueOnce(late.promise).mockReturnValueOnce(replay.promise)
  const view = render(<PrivateTrash {...p} />)
  await approvePurge()
  const submit = button('确认永久清除')
  act(() => { fireEvent.click(submit); fireEvent.click(submit) })
  const [selected, request, key, signal] = p.port.purgeRecord.mock.calls[0]!
  expect(selected).toBe(entry)
  expect(request).toEqual({ preview, confirmPermanent: true, acknowledgeCopies: true })
  expect(request.preview).toBe(preview)
  expect(key).toMatch(/^[a-f0-9-]{36}$/)
  expect(p.port.purgeRecord).toHaveBeenCalledTimes(1)
  click('停止等待')
  expect(signal.aborted).toBe(true)
  view.rerender(<PrivateTrash {...p} active={false} />)
  view.rerender(<PrivateTrash {...p} offline />)
  expect(screen.queryByText('甲的回收记录')).toBeNull()
  view.rerender(<PrivateTrash {...p} />)
  expect(p.port.purgeRecord).toHaveBeenCalledTimes(1)
  expect(p.port.list).toHaveBeenCalledTimes(1)
  click('重试原永久清除请求')
  const second = p.port.purgeRecord.mock.calls[1]!
  expect(second[0]).toBe(selected)
  expect(second[1]).toBe(request)
  expect(second[2]).toBe(key)
  expect(second[3].aborted).toBe(false)
  await act(async () => late.complete())
  expect(p.onChange).not.toHaveBeenCalled()
  expect(screen.getByText('正在等待回执…')).toBeTruthy()
  p.port.list.mockResolvedValueOnce(empty)
  await act(async () => replay.complete())
  await screen.findByText('回收站为空。')
  expect(screen.getByText(/已永久清除这条记录/)).toBeTruthy()
  expect(p.onChange).toHaveBeenCalledTimes(1)
  expect(p.port.restore).not.toHaveBeenCalled()
  expect(p.port.move).not.toHaveBeenCalled()
})

test('malformed receipt keeps the key, definite refusal requires another review and confirmation', async () => {
  const p = purgeProps()
  p.port.purgeRecord.mockRejectedValueOnce(new Error('INVALID_RESPONSE'))
    .mockRejectedValueOnce(new Error('STALE_PREVIEW'))
  render(<PrivateTrash {...p} />)
  await approvePurge()
  click('确认永久清除')
  fireEvent.click(await find('重试原永久清除请求'))
  await screen.findByText(/影响已变化/)
  const key = p.port.purgeRecord.mock.calls[0]![2]
  expect(p.port.purgeRecord.mock.calls[1]![2]).toBe(key)
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(p.onChange).not.toHaveBeenCalled()
  await approvePurge()
  click('确认永久清除')
  await screen.findByText(/已永久清除这条记录/)
  expect(p.port.previewPurge).toHaveBeenCalledTimes(2)
  expect(p.port.purgeRecord.mock.calls[2]![2]).not.toBe(key)
})

test.each(['preview', 'approval', 'submission'])('switching account during purge %s clears all authority', async phase => {
  const p = purgeProps()
  const next = purgeProps()
  const read = pending<TrashHolds>()
  const write = pending<void>()
  next.port.list.mockResolvedValueOnce(empty)
  const view = render(<PrivateTrash {...p} />)
  if (phase === 'preview') {
    p.port.previewPurge.mockReturnValueOnce(read.promise)
    fireEvent.click(await find('核对清除影响'))
  } else {
    await approvePurge()
    if (phase === 'submission') {
      p.port.purgeRecord.mockReturnValueOnce(write.promise)
      click('确认永久清除')
    }
  }
  view.rerender(<PrivateTrash {...next} />)
  if (phase === 'preview') expect(p.port.previewPurge.mock.calls[0]![1].aborted).toBe(true)
  if (phase === 'submission') expect(p.port.purgeRecord.mock.calls[0]![3].aborted).toBe(true)
  await act(async () => { read.complete(clearPreview()); write.complete() })
  await screen.findByText('回收站为空。')
  expect(screen.queryByText('甲的回收记录')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('重试原永久清除请求')).toBeNull()
  expect(next.port.purgeRecord).not.toHaveBeenCalled()
  expect(p.onChange).not.toHaveBeenCalled()
  expect(next.onChange).not.toHaveBeenCalled()
})

test('expired purge session locks the panel without offering a retry', async () => {
  const p = purgeProps()
  p.port.purgeRecord.mockRejectedValueOnce({ status: 401 })
  render(<PrivateTrash {...p} />)
  await approvePurge()
  click('确认永久清除')
  await screen.findByText(/当前登录已失效/)
  expect(screen.queryByRole('button')).toBeNull()
  expect(p.onLock).toHaveBeenCalledTimes(1)
  expect(p.onChange).not.toHaveBeenCalled()
})

test.each(['offline', 'hidden'])('unsubmitted confirmation is discarded while %s', async mode => {
  const p = purgeProps()
  const view = render(<PrivateTrash {...p} />)
  await approvePurge()
  view.rerender(<PrivateTrash {...p} offline={mode === 'offline'} active={mode !== 'hidden'} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  view.rerender(<PrivateTrash {...p} />)
  fireEvent.click(await find('核对清除影响'))
  fireEvent.click(await find('继续核对'))
  expect(button('确认永久清除').hasAttribute('disabled')).toBe(true)
  expect(p.port.previewPurge).toHaveBeenCalledTimes(2)
  expect(p.port.purgeRecord).not.toHaveBeenCalled()
})
