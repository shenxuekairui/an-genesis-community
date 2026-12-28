// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { StoredView } from '../../../contracts/structured-views.ts'
import type { RecordChoice } from './record-picker-port.ts'
import type { ReportViewScope } from './report-view-scope.ts'
import { ReportViewScopePicker } from './ReportViewScope.tsx'

afterEach(cleanup)

const open = '按智能视图选择'
const inspect = '核对视图 酸性样品'
const confirm = '确认替换选区'
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = async (name: string) => { await act(async () => { fireEvent.click(button(name)) }) }
const noConfirm = () => expect(screen.queryByRole('button', { name: confirm })).toBeNull()

function view(label: string, pinned: boolean): StoredView {
  return {
    id: crypto.randomUUID(), version: 3, removed: false,
    settings: {
      label, pinned, mode: pinned ? 'confirmed' : 'original', presentation: 'cards', columns: null,
      showCommon: false, criteria: { field: { label: 'pH', unit: 'pH', min: '2.5', max: '2.5' } },
    },
  }
}
const row = (body: string, version = 1): RecordChoice => ({
  id: crypto.randomUUID(), body, version, kind: 'experiment', modifiedAt: '2026-12-28T05:12:00Z', merged: false,
})
function fixture() {
  const owner = new AbortController()
  const views = [view('酸性样品', true), view('原始数据', false)]
  const rows = [row('合成测量乙', 4), row('合成测量甲')]
  const port = {
    list: vi.fn<ReportViewScope['list']>().mockResolvedValue(views),
    resolve: vi.fn<ReportViewScope['resolve']>().mockResolvedValue(rows),
    verify: vi.fn<ReportViewScope['verify']>(),
  }
  const onChoose = vi.fn<(view: StoredView, rows: RecordChoice[]) => void>()
  const props = { port, active: true, signal: owner.signal, disabled: false, onChoose }
  return { owner, views, rows, port, props, onChoose }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

test('按端口顺序展示视图与记录，取消保留原选区，明确确认才传回原对象', async () => {
  const { port, props, onChoose, rows, views } = fixture()
  render(<ReportViewScopePicker {...props} />)
  expect(port.list).not.toHaveBeenCalled()
  expect(button(open).getAttribute('aria-expanded')).toBe('false')
  await click(open)
  const list = screen.getByRole('list', { name: '已保存的智能视图' })
  expect(within(list).getAllByRole('button')[0]).toBe(button(inspect))
  expect(list.textContent).toContain('已固定 · 第 3 版')
  expect(list.textContent).toContain('pH = 2.5 pH')
  expect(list.textContent).toContain('含原值和争议')
  expect(port.resolve).not.toHaveBeenCalled()
  await click(inspect)
  expect(port.resolve.mock.calls[0]![0]).toBe(views[0])
  const review = screen.getByRole('list', { name: '待选记录' })
  const items = within(review).getAllByRole('listitem')
  expect(items[0]!.textContent).toContain('合成测量乙')
  expect(items[0]!.textContent).toContain('第 4 版')
  expect(items[1]!.textContent).toContain('合成测量甲')
  expect(review.textContent).not.toContain(rows[0]!.id)
  expect(screen.getByRole('status').textContent).toContain('共 2 条记录')
  await click('取消选择')
  expect(onChoose).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(button(open))
  expect(screen.queryByText('合成测量甲')).toBeNull()
  await click(open)
  await click(inspect)
  await click(confirm)
  expect(onChoose).toHaveBeenCalledOnce()
  expect(onChoose.mock.calls[0]![0]).toBe(views[0])
  expect(onChoose.mock.calls[0]![1]).toBe(rows)
  expect(port.verify).not.toHaveBeenCalled()
  expect(button(open).getAttribute('aria-expanded')).toBe('false')
})

test('无视图、已移除视图与空匹配均不清空原选择，重读可核对满 100 条', async () => {
  const { port, props, views, onChoose } = fixture()
  const full = Array.from({ length: 100 }, (_, i) => row('合成组' + (i + 1)))
  port.list.mockResolvedValueOnce([{ ...views[0]!, removed: true }])
  port.resolve.mockResolvedValueOnce([]).mockResolvedValueOnce(full)
  render(<ReportViewScopePicker {...props} />)
  await click(open)
  expect(screen.getByRole('status').textContent).toContain('还没有智能视图')
  noConfirm()
  await click('重新读取视图')
  await click(inspect)
  expect(screen.getByRole('status').textContent).toContain('没有匹配记录')
  noConfirm()
  await click('重选视图')
  await click(inspect)
  expect(screen.getByText('合成组100')).toBeTruthy()
  expect(onChoose).not.toHaveBeenCalled()
  await click(confirm)
  expect(onChoose).toHaveBeenCalledWith(views[0], full)
})

test('读取失败可重试，过大和过时只给纠正指引，不交付部分范围', async () => {
  const { port, props, onChoose } = fixture()
  port.list.mockRejectedValueOnce(new Error('internal-detail'))
  port.resolve.mockRejectedValueOnce({ code: 'VIEW_TOO_LARGE' }).mockRejectedValueOnce({ code: 'STALE_VIEW' })
    .mockResolvedValueOnce([row('正常'), { ...row('已合并'), merged: true }])
  render(<ReportViewScopePicker {...props} />)
  await click(open)
  expect(screen.getByRole('alert').textContent).toContain('检查连接')
  expect(screen.queryByText(/internal-detail/)).toBeNull()
  for (const message of ['超过 100 条', '已变更', '已变更']) {
    await click('重新读取视图')
    await click(inspect)
    expect(screen.getByRole('alert').textContent).toContain(message)
    noConfirm()
  }
  expect(onChoose).not.toHaveBeenCalled()
  expect(port.verify).not.toHaveBeenCalled()
})

test('取消进行中的核对后，即使旧请求迟到也不能替换新视图结果', async () => {
  const { port, props, onChoose, views, rows } = fixture()
  const old = deferred<RecordChoice[]>()
  port.resolve.mockReturnValueOnce(old.promise)
  render(<ReportViewScopePicker {...props} />)
  await click(open)
  await click(inspect)
  const life = port.resolve.mock.calls[0]![1]
  expect(screen.getByRole('status').textContent).toContain('正在核对')
  fireEvent.keyDown(button(open), { key: 'Escape' })
  expect(life.aborted).toBe(true)
  await click(open)
  await click('核对视图 原始数据')
  await act(async () => { old.resolve([row('过期结果')]) })
  expect(screen.queryByText('过期结果')).toBeNull()
  await click(confirm)
  expect(onChoose).toHaveBeenCalledExactlyOnceWith(views[1], rows)
})

test('切离时中止加载，禁用和换端口均清除待确认范围，注销立即隐藏', async () => {
  const { port, props, owner, onChoose } = fixture()
  const old = deferred<StoredView[]>()
  port.list.mockReturnValueOnce(old.promise)
  const { rerender } = render(<ReportViewScopePicker {...props} />)
  await click(open)
  const life = port.list.mock.calls[0]![0]
  rerender(<ReportViewScopePicker {...props} active={false} />)
  expect(life.aborted).toBe(true)
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<ReportViewScopePicker {...props} />)
  await act(async () => { old.resolve([view('已切离的视图', true)]) })
  expect(screen.queryByText('已切离的视图')).toBeNull()
  await click(open)
  await click(inspect)
  rerender(<ReportViewScopePicker {...props} disabled />)
  expect(button(open).disabled).toBe(true)
  noConfirm()
  rerender(<ReportViewScopePicker {...props} />)
  noConfirm()
  await click(open)
  await click(inspect)
  const next = fixture()
  rerender(<ReportViewScopePicker {...props} port={next.port} />)
  expect(screen.queryByText('合成测量乙')).toBeNull()
  noConfirm()
  await click(open)
  act(() => owner.abort())
  expect(screen.queryByRole('button')).toBeNull()
  expect(onChoose).not.toHaveBeenCalled()
})
