// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RejectionHistory as Page, RejectionReceipt } from '../../../contracts/review-rejections.ts'
import type { RejectionPort } from './rejection-requests.ts'
import { RejectionHistory } from './RejectionHistory.tsx'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)
const id = () => crypto.randomUUID()
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => act(async () => { fireEvent.click(button(name)) })
const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull()
const open = '查看拒绝历史', confirm = '确认撤销拒绝', verify = '用原请求核对撤销'
const reason = '已核对原文，重新考虑。'
const change = (value: string) => fireEvent.change(screen.getByLabelText('撤销理由'), { target: { value } })

function delay<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function receipt(restored = false): RejectionReceipt {
  return {
    rejectionId: id(), origin: restored ? null : { jobId: id(), suggestionId: id() },
    reason: restored ? '旧版原件需要核对' : '合成建议与原文不符', recordedAt: '2026-12-28T09:28:11.050Z', reversal: null,
    basis: {
      sourceRefs: [
        { sourceId: id(), version: 2, locator: { kind: 'text', start: 10, end: 17 } },
        { sourceId: id(), version: 3, locator: { kind: 'region', page: 4, x: 0.25, y: 0, w: 0.5, h: 0.8 } },
        { sourceId: id(), version: 1, locator: { kind: 'page', page: 9 } },
      ],
      targetRef: restored ? null : { recordId: id(), version: 7 },
    },
  }
}

function reverse(row: RejectionReceipt) {
  return { ...row, reversal: { reason, recordedAt: '2026-12-29T12:30:00.000Z' } }
}

function port(row: RejectionReceipt) {
  return {
    rejectionHistory: vi.fn<RejectionPort['rejectionHistory']>().mockResolvedValue({ items: [row], next: null }),
    undoRejection: vi.fn<RejectionPort['undoRejection']>().mockResolvedValue(reverse(row)),
  }
}

function panel(row = receipt(), liveJobs: string[] = []) {
  const owner = new AbortController()
  const models = port(row)
  const props = { models, signal: owner.signal, available: true, liveJobs }
  const { rerender } = render(<RejectionHistory {...props} />)
  const show = (changes: Partial<typeof props>) => rerender(<RejectionHistory {...props} {...changes} />)
  async function begin() {
    await click(open)
    await click('撤销拒绝')
    change(reason)
  }
  return { ...models, show, owner, row, begin }
}

test('按需分段查看完整依据，同页任务引导回原卡，后页读取失败不误报空历史', async () => {
  const row = receipt(), old = receipt(true)
  const { rejectionHistory, undoRejection } = panel(row, [row.origin!.jobId])
  expect(rejectionHistory).not.toHaveBeenCalled()
  rejectionHistory.mockResolvedValueOnce({ items: [row], next: row.rejectionId })
    .mockRejectedValueOnce(new Error('内部错误详情'))
    .mockResolvedValueOnce({ items: [reverse(old)], next: null })
  await click(open)
  expect(rejectionHistory).toHaveBeenCalledWith({}, expect.anything())
  expect(screen.getByText(/原任务卡/)).toBeTruthy()
  absent('撤销拒绝')
  const history = screen.getByRole('region', { name: '拒绝历史' })
  expect(history.textContent).toContain('第 2 版 · 原文第 11 至 17 字')
  expect(history.textContent).toContain('第 3 版 · 第 4 页选区')
  expect(history.textContent).toContain('左 0.25，上 0，宽 0.5，高 0.8')
  expect(history.textContent).toContain('第 1 版 · 第 9 页整页')
  expect(history.textContent).toContain('目标记录 · 第 7 版')
  expect(history.textContent).toContain(row.basis.targetRef!.recordId)
  expect(history.querySelector('time')?.dateTime).toBe(row.recordedAt)
  for (const ref of row.basis.sourceRefs) expect(history.textContent).toContain(ref.sourceId)
  await click('加载更早记录')
  expect(screen.getByRole('alert').textContent).toMatch(/可再次加载/)
  expect(history.textContent).not.toMatch(/内部错误详情|暂无可查看/)
  expect(history.textContent).toContain(row.reason)
  await click('加载更早记录')
  expect(rejectionHistory.mock.calls.map(([query]) => query)).toEqual([{}, { before: row.rejectionId }, { before: row.rejectionId }])
  const previous = within(screen.getByRole('article', { name: '拒绝记录 2' }))
  expect(previous.getByText(/从备份恢复/)).toBeTruthy()
  expect(previous.getByText('建议未指定目标记录')).toBeTruthy()
  expect(previous.getByText('已撤销拒绝')).toBeTruthy()
  absent('加载更早记录')
  absent('撤销拒绝')
  expect(undoRejection).not.toHaveBeenCalled()
})

test('恢复后的回执可独立撤销，须填写有效理由并明确确认，可取消', async () => {
  const { begin, undoRejection, row } = panel(receipt(true))
  await begin()
  await click('取消撤销')
  expect(undoRejection).not.toHaveBeenCalled()
  await click('撤销拒绝')
  for (const invalid of ['', ' \n', '\u0000', '\ud800', '甲'.repeat(2001)]) {
    change(invalid)
    expect(button(confirm).disabled).toBe(true)
  }
  change(reason)
  expect(undoRejection).not.toHaveBeenCalled()
  await click(confirm)
  expect(undoRejection).toHaveBeenCalledOnce()
  expect(undoRejection).toHaveBeenCalledWith(row.rejectionId, { reason, confirmed: true }, expect.any(String), expect.anything())
  expect(screen.getByText('已撤销拒绝')).toBeTruthy()
  expect(screen.getByText(/旧版原件需要核对/)).toBeTruthy()
  expect(screen.getByText(/已核对原文，重新考虑/)).toBeTruthy()
  absent('撤销拒绝')
})

test('其他会话的决定在丢回执、错依据和后续冲突时始终复用同一理由与操作键', async () => {
  const { begin, undoRejection, row } = panel()
  undoRejection.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED', 0, true))
    .mockResolvedValueOnce({ ...reverse(row), basis: receipt().basis })
    .mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409))
  await begin()
  await click(confirm)
  absent('取消撤销')
  expect(screen.queryByLabelText('撤销理由')).toBeNull()
  await click(verify)
  await click(verify)
  expect(screen.queryByText('已撤销拒绝')).toBeNull()
  await click(verify)
  expect(undoRejection).toHaveBeenCalledTimes(4)
  const first = undoRejection.mock.calls[0]!.slice(0, 3)
  for (const attempt of undoRejection.mock.calls) expect(attempt.slice(0, 3)).toStrictEqual(first)
  expect(screen.getByText('已撤销拒绝')).toBeTruthy()
  absent(verify)
})

test('收起和离线会中断请求，迟到的成功不会覆盖未决状态，也不自动重发', async () => {
  const { begin, show, row, undoRejection, rejectionHistory } = panel()
  const first = delay<RejectionReceipt>(), second = delay<RejectionReceipt>()
  undoRejection.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  await begin()
  await click(confirm)
  absent(confirm)
  await click('收起拒绝历史')
  expect(undoRejection.mock.calls[0]![3].aborted).toBe(true)
  await click(open)
  await click(verify)
  show({ available: false })
  expect(undoRejection.mock.calls[1]![3].aborted).toBe(true)
  expect(button(open).disabled).toBe(true)
  expect(screen.queryByText(/合成建议与原文不符/)).toBeNull()
  show({ available: true })
  await act(async () => { first.resolve(reverse(row)); second.resolve(reverse(row)) })
  await click(open)
  expect(undoRejection).toHaveBeenCalledTimes(2)
  expect(rejectionHistory).toHaveBeenCalledOnce()
  await click(verify)
  expect(new Set(undoRejection.mock.calls.map(call => call[2])).size).toBe(1)
  expect(screen.getByText('已撤销拒绝')).toBeTruthy()
})

test('切换账号或退出立即清掉历史和旧请求，迟到加载不覆盖新账号', async () => {
  const { show, row, rejectionHistory } = panel()
  const late = delay<Page>()
  rejectionHistory.mockReturnValueOnce(late.promise)
  await click(open)
  const other = receipt(true), owner = new AbortController(), models = port(other)
  show({ models, signal: owner.signal })
  expect(rejectionHistory.mock.calls[0]![1].aborted).toBe(true)
  await click(open)
  await act(async () => { late.resolve({ items: [row], next: null }) })
  expect(screen.getByText(/旧版原件需要核对/)).toBeTruthy()
  expect(screen.queryByText(/合成建议与原文不符/)).toBeNull()
  await click('撤销拒绝')
  change(reason)
  act(() => owner.abort())
  expect(screen.queryByRole('region', { name: '拒绝历史' })).toBeNull()
  expect(models.undoRejection).not.toHaveBeenCalled()
})

test('同页任务接手后不再提供历史撤销，依据被隐藏后不留陈旧详情', async () => {
  const { begin, row, show, undoRejection, rejectionHistory } = panel()
  await begin()
  show({ liveJobs: [row.origin!.jobId] })
  absent(confirm)
  expect(screen.getByText(/原任务卡/)).toBeTruthy()
  show({ liveJobs: [] })
  await click('撤销拒绝')
  change(reason)
  undoRejection.mockRejectedValueOnce(new SessionRequestError('NOT_FOUND', 404, false, { raw: '敏感详情' }))
  await click(confirm)
  expect(screen.getByRole('alert').textContent).toMatch(/无法查看/)
  expect(document.body.textContent).not.toMatch(/合成建议与原文不符|敏感详情/)
  absent(verify)
  rejectionHistory.mockResolvedValueOnce({ items: [], next: null })
  await click('重新读取拒绝历史')
  expect(screen.getByText(/暂无可查看/)).toBeTruthy()
})

test('停止核对需要再次确认风险，重新读取服务器结果后才能继续', async () => {
  const { begin, undoRejection, rejectionHistory, row } = panel()
  undoRejection.mockRejectedValueOnce(new Error('掉线'))
  await begin()
  await click(confirm)
  await click('停止核对')
  expect(screen.getByText(/撤销可能已生效/)).toBeTruthy()
  await click('继续核对')
  absent('确认停止核对')
  await click('停止核对')
  await click('确认停止核对')
  absent(verify)
  absent('撤销拒绝')
  rejectionHistory.mockResolvedValueOnce({ items: [reverse(row)], next: null })
  await click('重新读取拒绝历史')
  expect(screen.getByText('已撤销拒绝')).toBeTruthy()
  expect(undoRejection).toHaveBeenCalledOnce()
})

test('切离保留尚未提交的理由，首次明确过时后要求重新读取', async () => {
  const { begin, show, undoRejection, rejectionHistory, row } = panel()
  await begin()
  show({ available: false })
  show({ available: true })
  await click(open)
  expect(screen.getByLabelText<HTMLTextAreaElement>('撤销理由').value).toBe(reason)
  expect(undoRejection).not.toHaveBeenCalled()
  undoRejection.mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409))
  await click(confirm)
  expect(screen.getByRole('alert').textContent).toMatch(/此次撤销未写入/)
  absent(verify)
  absent('撤销拒绝')
  rejectionHistory.mockResolvedValueOnce({ items: [reverse(row)], next: null })
  await click('重新读取拒绝历史')
  expect(screen.getByText('已撤销拒绝')).toBeTruthy()
})

test('更换会话端口时撤销回执不能流入下一账号或重放旧键', async () => {
  const { begin, show, undoRejection, row } = panel()
  const pending = delay<RejectionReceipt>()
  undoRejection.mockReturnValueOnce(pending.promise)
  await begin()
  await click(confirm)
  const models = port(receipt(true))
  show({ models })
  expect(undoRejection.mock.calls[0]![3].aborted).toBe(true)
  await click(open)
  await act(async () => { pending.resolve(reverse(row)) })
  expect(screen.getByText(/旧版原件需要核对/)).toBeTruthy()
  expect(screen.queryByText('已撤销拒绝')).toBeNull()
  absent(verify)
  expect(models.undoRejection).not.toHaveBeenCalled()
})
