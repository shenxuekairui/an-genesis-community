// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RejectionReceipt } from '../../../contracts/review-rejections.ts'
import type { ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import type { Receipt } from './ModelReceipts.tsx'
import { ReviewRejection, type ReviewRejectionProps } from './ReviewRejection.tsx'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)

const id = () => crypto.randomUUID()
const reason = '未见原文支持此判断。'
const reversal = { reason: '需按原图重新核对。', recordedAt: '2026-12-28T02:00:00.000Z' }
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull()
const click = (name: string) => fireEvent.click(button(name))
const fill = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const retry = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))

function delayed() {
  let resolve!: (value: RejectionReceipt) => void
  const promise = new Promise<RejectionReceipt>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(original = '浅🧪蓝') {
  const modelId = 'synthetic.test'
  const targetRef = { recordId: id(), version: 7 }
  const unrelated = { sourceId: id(), version: 3, locator: { kind: 'text' as const, start: 0, end: 2 } }
  // Same source and version, distinct range. Material order differs from citation order.
  const text = { ...unrelated, locator: { kind: 'text' as const, start: 6, end: 9 } }
  const image = { sourceId: id(), version: 2, locator: {
    kind: 'region' as const, page: 4, x: 0.1, y: 0.2, w: 0.5, h: 0.6,
  } }
  const result: ModelSuggestions = { transcript: '转写不能代替原文', suggestions: [
    { id: id(), role: 'observation', value: '蓝色', reason: '颜色描述', uncertain: false, sourceRefs: [text, image], targetRef },
    { id: id(), role: 'unknown', reason: '字迹模糊', uncertain: true, sourceRefs: [unrelated] },
  ] }
  const item: Receipt = {
    job: { jobId: id(), modelId, status: 'succeeded', elapsedMs: 1, failure: null },
    request: { modelId, context: '', sourceRefs: [unrelated, image, text], targetVersions: [targetRef] },
    preview: { modelId, previewId: id(), scopeDigest: 'a'.repeat(64), expiresAt: '2026-12-28T00:00:00.000Z',
      renderedInputs: { context: '', items: [
        { kind: 'text', text: '旁项' }, { kind: 'image', pngBase64 }, { kind: 'text', text: original },
      ] } },
    result,
  }
  function receipt(index: number): RejectionReceipt {
    const row = result.suggestions[index]!
    return {
      rejectionId: id(), reason, recordedAt: '2026-12-28T01:00:00.000Z',
      basis: { sourceRefs: structuredClone(row.sourceRefs), targetRef: row.targetRef ?? null },
      origin: { jobId: item.job.jobId, suggestionId: row.id }, reversal: null,
    }
  }
  const first = receipt(0), second = receipt(1)
  const reject = vi.fn<ReviewRejectionProps['models']['rejectSuggestion']>().mockResolvedValue(first)
  const undo = vi.fn<ReviewRejectionProps['models']['undoRejection']>().mockResolvedValue({ ...first, reversal })
  const reports = [vi.fn<ReviewRejectionProps['report']>(), vi.fn<ReviewRejectionProps['report']>()]
  const session = new AbortController()
  const view = (selected = 0, readOnly = false, signal = session.signal, reversals: RejectionReceipt[] = []) => <>
    {result.suggestions.map(({ id }, index) => <ReviewRejection key={id} candidate={id}
      item={item} result={result} signal={signal} active={selected === index} readOnly={readOnly} reversals={reversals}
      models={{ rejectSuggestion: reject, undoRejection: undo }} report={reports[index]!} />)}
  </>
  const { rerender } = render(view())
  return { reject, undo, first, second, session, item, targetRef, image, report: reports[0]!, other: reports[1]!,
    show: (...args: Parameters<typeof view>) => rerender(view(...args)) }
}

function confirm() {
  click('拒绝此建议')
  fill('拒绝理由', reason)
  click('确认拒绝')
}

function reverse() {
  click('撤销拒绝')
  fill('撤销理由', reversal.reason)
  click('确认撤销拒绝')
}

test('另一个会话已撤销时，只在历史精确匹配原决定后解锁，切换项也不漏掉', async () => {
  const { first, show, report, undo } = fixture()
  confirm()
  await screen.findByText('已拒绝此建议')
  show(0, true, undefined, [{ ...first, reversal, reason: '不同原决定' }])
  expect(report).toHaveBeenLastCalledWith('rejected')
  show(1, true, undefined, [{ ...first, reversal }])
  expect(report).toHaveBeenLastCalledWith(undefined)
  show(0)
  await screen.findByText('已撤销拒绝')
  absent('撤销拒绝')
  expect(undo).not.toHaveBeenCalled()
})

test('实际预览与原文选区字数不符时，不展示可写入口', () => {
  const { reject, report } = fixture('🧪蓝')
  absent('拒绝此建议')
  expect(reject).not.toHaveBeenCalled()
  expect(report).not.toHaveBeenCalled()
})

test('只核对该项的原图选区、原文及具体目标，确认前可取消，拒绝与撤销分别保留回执', async () => {
  const { reject, undo, report, first, item, targetRef, image, show } = fixture()
  click('拒绝此建议')
  expect(screen.getByRole('region', { name: '确认拒绝建议' })).toBeTruthy()
  expect(screen.getByText('目标记录 ' + targetRef.recordId + ' · 第 7 版')).toBeTruthy()
  expect(screen.getByText('建议内容 蓝色')).toBeTruthy()
  expect(screen.getByText('建议理由 颜色描述')).toBeTruthy()
  expect(screen.getByText('材料 3 · 第 3 版 · 原文第 7 至 9 字')).toBeTruthy()
  expect(screen.getByText('浅🧪蓝')).toBeTruthy()
  expect(screen.queryByText(/旁项|转写不能代替原文/)).toBeNull()
  expect(screen.getByText('来源编号 ' + image.sourceId)).toBeTruthy()
  expect(screen.getByText('选区比例 左 0.1，上 0.2，宽 0.5，高 0.6')).toBeTruthy()
  expect(screen.getByRole('img', { name: '材料 2 · 第 2 版 · 第 4 页选区' }).getAttribute('src'))
    .toBe('data:image/png;base64,' + pngBase64)
  expect(screen.getByText(/不会新增原记录版本，也不会向模型发送材料/)).toBeTruthy()
  for (const invalid of ['', '  ', '\u0000', '\ud800', '甲'.repeat(2001)]) {
    fill('拒绝理由', invalid)
    expect(button('确认拒绝').disabled).toBe(true)
  }
  fill('拒绝理由', '甲'.repeat(2000))
  expect(button('确认拒绝').disabled).toBe(false)
  click('取消拒绝')
  expect(reject).not.toHaveBeenCalled()
  expect(report).not.toHaveBeenCalled()
  click('拒绝此建议')
  expect(screen.getByLabelText<HTMLTextAreaElement>('拒绝理由').value).toBe('')
  fill('拒绝理由', reason)
  const submit = button('确认拒绝')
  fireEvent.click(submit); fireEvent.click(submit)
  await screen.findByText('已拒绝此建议')
  expect(reject).toHaveBeenCalledTimes(1)
  expect(reject).toHaveBeenCalledWith(item.job, item.request, {
    suggestionId: first.origin!.suggestionId, confirmed: true, reason,
  }, expect.any(String), expect.any(AbortSignal))
  expect(screen.getByText('拒绝理由 ' + reason)).toBeTruthy()
  absent('拒绝此建议')
  show(0, true)
  click('撤销拒绝')
  fill('撤销理由', '  ')
  expect(button('确认撤销拒绝').disabled).toBe(true)
  fill('撤销理由', reversal.reason)
  click('取消撤销')
  expect(undo).not.toHaveBeenCalled()
  reverse()
  await screen.findByText('已撤销拒绝')
  expect(undo).toHaveBeenCalledWith(first.rejectionId, { reason: reversal.reason, confirmed: true },
    expect.any(String), expect.any(AbortSignal))
  expect(undo.mock.calls[0]![2]).not.toBe(reject.mock.calls[0]![3])
  expect(report.mock.calls).toEqual([['writing'], ['rejected'], ['undoing'], [undefined]])
  expect(screen.getByText('拒绝理由 ' + reason)).toBeTruthy()
  expect(screen.getByText('撤销理由 ' + reversal.reason)).toBeTruthy()
  absent('撤销拒绝')
  absent('拒绝此建议')
  show()
  expect(button('拒绝此建议')).toBeTruthy()
})

test('换项与只读关闭未提交的确认。未归属的模糊项可拒绝，不套用选区中的目标', async () => {
  const { show, second, reject, report, other } = fixture()
  click('拒绝此建议')
  fill('拒绝理由', reason)
  show(0, true)
  absent('确认拒绝')
  absent('拒绝此建议')
  show()
  click('拒绝此建议')
  expect(screen.getByLabelText<HTMLTextAreaElement>('拒绝理由').value).toBe('')
  fill('拒绝理由', reason)
  show(1)
  absent('确认拒绝')
  reject.mockResolvedValueOnce(second)
  click('拒绝此建议')
  expect(screen.getByText('未指定目标记录')).toBeTruthy()
  expect(screen.getByText('旁项')).toBeTruthy()
  expect(screen.queryByText('浅🧪蓝')).toBeNull()
  expect(screen.queryByRole('img')).toBeNull()
  fill('拒绝理由', reason)
  click('确认拒绝')
  await screen.findByText('已拒绝此建议')
  expect(reject.mock.calls[0]![2].suggestionId).toBe(second.origin!.suggestionId)
  expect(other.mock.calls).toEqual([['writing'], ['rejected']])
  expect(report).not.toHaveBeenCalled()
  click('撤销拒绝')
  show(0)
  absent('确认拒绝')
  absent('撤销拒绝')
  show(1, true)
  absent('确认撤销拒绝')
  expect(button('撤销拒绝')).toBeTruthy()
})

test('切换时中止等待，迟到不更新。只读后拒绝与撤销均能按原键原参数恢复', async () => {
  const { reject, undo, first, show, report, other } = fixture()
  const late = delayed()
  reject.mockReturnValueOnce(late.promise).mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409))
  confirm()
  show(1)
  expect(reject.mock.calls[0]![4].aborted).toBe(true)
  await act(async () => late.resolve(first))
  expect(report.mock.calls).toEqual([['writing']])
  expect(other).not.toHaveBeenCalled()
  absent('重试原拒绝')
  show(0, true)
  absent('拒绝此建议')
  click('重试原拒绝')
  await retry('重试原拒绝')
  await screen.findByText('已拒绝此建议')
  expect(reject).toHaveBeenCalledTimes(3)
  for (const call of reject.mock.calls.slice(1)) {
    expect(call.slice(0, 4)).toEqual(reject.mock.calls[0]!.slice(0, 4))
    expect(call[4].aborted).toBe(false)
  }
  undo.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED', 0, true))
    .mockResolvedValueOnce({ ...first, reversal: { ...reversal, reason: '不是本项撤销理由' } })
  reverse()
  await screen.findByRole('button', { name: '重试原撤销' })
  show(-1)
  absent('重试原撤销')
  show(0, true)
  click('重试原撤销')
  await screen.findByRole('button', { name: '重试原撤销' })
  expect(report.mock.calls.flat()).not.toContain(undefined)
  click('重试原撤销')
  await screen.findByText('已撤销拒绝')
  expect(undo).toHaveBeenCalledTimes(3)
  for (const call of undo.mock.calls.slice(1)) expect(call.slice(0, 3)).toEqual(undo.mock.calls[0]!.slice(0, 3))
  expect(report).toHaveBeenLastCalledWith(undefined)
})

test('不能用无任务历史、串项、错目标、变动的选区或已撤销的回执确认拒绝', async () => {
  const { first, second, reject, report, targetRef } = fixture()
  const wrong: RejectionReceipt[] = [
    { ...first, origin: null }, second,
    { ...first, basis: { ...first.basis, targetRef: { ...targetRef, version: targetRef.version + 1 } } },
    { ...first, basis: { ...first.basis, sourceRefs: [second.basis.sourceRefs[0]!, first.basis.sourceRefs[1]!] } },
    { ...first, basis: { ...first.basis, sourceRefs: first.basis.sourceRefs.toReversed() } },
    { ...first, reversal },
  ]
  for (const response of wrong) reject.mockResolvedValueOnce(response)
  confirm()
  for (const _ of wrong) {
    await screen.findByRole('button', { name: '重试原拒绝' })
    expect(report).not.toHaveBeenCalledWith('rejected')
    absent('撤销拒绝')
    click('重试原拒绝')
  }
  await screen.findByText('已拒绝此建议')
  expect(new Set(reject.mock.calls.map(call => call[3])).size).toBe(1)
})

test('会话撤销立即隐藏待核对内容，新会话不复用原操作或接收迟到回执', async () => {
  const { first, reject, session, show, report } = fixture()
  const late = delayed()
  reject.mockReturnValueOnce(late.promise)
  confirm()
  act(() => session.abort())
  expect(reject.mock.calls[0]![4].aborted).toBe(true)
  expect(screen.queryByRole('region', { name: '单项拒绝' })).toBeNull()
  show(0, false, new AbortController().signal)
  await act(async () => late.resolve(first))
  absent('撤销拒绝')
  absent('重试原拒绝')
  expect(report.mock.calls).toEqual([['writing']])
  confirm()
  await screen.findByText('已拒绝此建议')
  expect(reject.mock.calls[1]![3]).not.toBe(reject.mock.calls[0]![3])
})

test('明确未写入可解除锁定。操作键冲突保留该项，不能重新拒绝或误报成功', async () => {
  const { reject, report } = fixture()
  reject.mockRejectedValueOnce(new SessionRequestError('NOT_FOUND', 404, false, undefined, 0, false))
    .mockRejectedValueOnce(new SessionRequestError('OPERATION_REUSED', 409))
  confirm()
  await screen.findByText(/本项未能登记拒绝/)
  expect(report.mock.calls).toEqual([['writing'], [undefined]])
  absent('重试原拒绝')
  confirm()
  await screen.findByText(/操作编号冲突/)
  expect(report).toHaveBeenLastCalledWith('writing')
  absent('拒绝此建议')
  absent('重试原拒绝')
  absent('撤销拒绝')
})
