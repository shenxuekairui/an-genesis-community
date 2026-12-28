// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { ModelJob } from '../../../contracts/model-job.ts'
import type { ModelPreview } from '../../../contracts/model-preview.ts'
import type { SavedReport } from '../../../contracts/report-history.ts'
import type { ReportHistoryClient } from './report-history-client.ts'
import type { ReportProseClient } from './report-prose-client.ts'
import { SessionRequestError } from './request-error.ts'
import { SavedReports } from './SavedReports.tsx'

afterEach(cleanup)
const entry = 'AI 整理正文'
const send = '确认发送给模型'
const draft = () => screen.getByLabelText<HTMLTextAreaElement>('正文草稿')
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const text = ['R-1 已记录 −1.400 V。', '参比仍待复核。']
const prefix = '未选前言🧪。\r\n'
const suffix = '\r\n未选后文。'
const model = { modelId: 'local', text: true, vision: false, name: '合成模型', service: '本机' }

function setup() {
  const owner = new AbortController()
  const head: SavedReport = {
    reportId: crypto.randomUUID(), version: 2, body: prefix + text.join('\r\n') + suffix, restores: null,
    snapshot: { version: 2, asOf: '2026-12-27T12:00:00.000Z', title: '实验简报', selection: '手选一条记录',
      citations: [{ code: 'R-1', label: '实验', version: 3 }], comparisons: [],
      statements: [{ kind: 'executed', text: '已完成', refs: ['R-1'] }] },
  }
  const updated = { ...head, version: 3, body: '另一版。', snapshot: { ...head.snapshot, version: 3 } }
  const ticket: ModelPreview = { previewId: crypto.randomUUID(), scopeDigest: 'a'.repeat(64), modelId: model.modelId,
    expiresAt: new Date(Date.now() + 90000).toISOString(),
    renderedInputs: { items: text.map(text => ({ kind: 'text', text })), context: '' } }
  const run = { jobId: crypto.randomUUID(), modelId: model.modelId, elapsedMs: 50, failure: null }
  const running: ModelJob = { ...run, status: 'running' }
  const prose = {
    models: vi.fn<ReportProseClient['models']>().mockResolvedValue({ items: [model] }),
    preview: vi.fn<ReportProseClient['preview']>().mockResolvedValue(ticket),
    confirm: vi.fn<ReportProseClient['confirm']>().mockResolvedValue(running),
    status: vi.fn<ReportProseClient['status']>().mockResolvedValue({ ...run, status: 'succeeded' }),
    cancel: vi.fn<ReportProseClient['cancel']>().mockResolvedValue({ ...run, status: 'cancelled' }),
    review: vi.fn<ReportProseClient['review']>().mockResolvedValue({
      parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }],
    }),
  }
  const read = vi.fn<ReportHistoryClient['read']>().mockResolvedValue(head)
  const prepareEdit = vi.fn()
  const list = vi.fn().mockResolvedValue({ items: [], next: null })
  const client = { prose, read, prepareEdit, list } as unknown as ReportHistoryClient
  const props = { client, initial: head, active: true, offline: false, signal: owner.signal,
    onDirtyChange: vi.fn(), onClose: vi.fn() }
  const view = render(<SavedReports {...props} />)
  return { head, updated, owner, prose, read, prepareEdit, run, ticket, props, view }
}

async function choose() {
  click(entry)
  fireEvent.change(await screen.findByLabelText('正文整理模型'), { target: { value: model.modelId } })
  click('选择整理范围')
  const field = screen.getByLabelText<HTMLTextAreaElement>('已保存的简报正文')
  field.setSelectionRange(field.value.indexOf(text[0]!), field.value.indexOf(text[1]!) + text[1]!.length)
  click('使用所选原文')
  const group = screen.getByLabelText<HTMLTextAreaElement>('第 1 组原文')
  group.setSelectionRange(text[0]!.length, text[0]!.length)
  click('在此分组')
  click('确认范围，进入下一步')
}

async function preview() {
  click('预览整理内容')
  return within(await screen.findByRole('region', { name: '正文发送预览' }))
}

test('only hand-picked ranges reach the reviewed preview and a confirmed proposal only fills the draft', async () => {
  const { head, prose, ticket, run, read, prepareEdit, props } = setup()
  expect(prose.models).not.toHaveBeenCalled()
  await choose()
  expect(prose.preview).not.toHaveBeenCalled()
  const area = await preview()
  expect(area.getByText('本机 · 合成模型')).toBeTruthy()
  expect(area.getAllByRole('listitem').map(item => item.textContent)).toEqual(text)
  expect(area.queryByText(/未选/)).toBeNull()
  expect(prose.confirm).not.toHaveBeenCalled()
  click('取消预览')
  expect(screen.queryByRole('button', { name: send })).toBeNull()
  await preview()
  const start = Array.from(prefix).length, end = start + text[0]!.length
  const scope = { modelId: model.modelId, selection: { reportId: head.reportId, version: 2,
    ranges: [{ start, end }, { start: end + 2, end: end + 2 + text[1]!.length }] } }
  expect(prose.preview).toHaveBeenLastCalledWith(scope, expect.anything())
  click(send)
  await screen.findByText('正在整理正文。')
  expect(prose.confirm.mock.calls[0]![0]).toBe(ticket)
  expect(prose.status).not.toHaveBeenCalled()
  expect(prose.review).not.toHaveBeenCalled()
  click('查看整理状态')
  await screen.findByRole('region', { name: '正文整理建议' })
  expect(prose.review).toHaveBeenCalledWith(run.jobId, scope, expect.anything())
  expect(draft().value).toBe(head.body.replaceAll('\r\n', '\n'))
  click('填入正文草稿')
  await screen.findByText(/整理建议已填入正文草稿/)
  expect(read).toHaveBeenCalledWith(head.reportId, undefined, expect.anything())
  expect(draft().value).toBe(('未选前言🧪。\n' + text[1] + ' 此外，' + text[0] + '\n未选后文。'))
  expect(props.onDirtyChange).toHaveBeenCalledWith(true)
  expect(prepareEdit).not.toHaveBeenCalled()
  expect(button('保存简报版本').disabled).toBe(false)
  expect(screen.queryByRole('button', { name: entry })).toBeNull()
})

test('lost confirmation retries only its original preview and cancellation retains the manual editor', async () => {
  const { prose, ticket, run, prepareEdit } = setup()
  prose.confirm.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED'))
  await choose()
  await preview()
  click(send)
  fireEvent.click(await screen.findByRole('button', { name: '重试原确认' }))
  fireEvent.click(await screen.findByRole('button', { name: '取消整理任务' }))
  await screen.findByText('整理任务已取消。')
  expect(prose.preview).toHaveBeenCalledTimes(1)
  expect(prose.confirm).toHaveBeenCalledTimes(2)
  expect(prose.confirm.mock.calls.every(([shown]) => shown === ticket)).toBe(true)
  expect(prose.cancel).toHaveBeenCalledWith(run.jobId, expect.anything())
  expect(prose.review).not.toHaveBeenCalled()
  expect(prepareEdit).not.toHaveBeenCalled()
  expect(draft().disabled).toBe(false)
})

test('mismatched preview cannot be confirmed and late delivery after reselection is discarded', async () => {
  const { prose, ticket } = setup()
  prose.preview.mockResolvedValueOnce({ ...ticket, renderedInputs: { ...ticket.renderedInputs, context: '未选' } })
  await choose()
  click('预览整理内容')
  await screen.findByText(/预览与所选原句不符/)
  expect(screen.queryByRole('button', { name: send })).toBeNull()
  let resolve!: (ticket: ModelPreview) => void
  prose.preview.mockReturnValueOnce(new Promise(done => { resolve = done }))
  click('预览整理内容')
  click('重新选段')
  expect(prose.preview.mock.calls[1]![1].aborted).toBe(true)
  await act(async () => resolve(ticket))
  expect(screen.queryByRole('button', { name: send })).toBeNull()
  expect(prose.confirm).not.toHaveBeenCalled()
})

test('a newer edition found at fill time cannot replace the draft', async () => {
  const { prose, run, read, updated, head, prepareEdit } = setup()
  prose.confirm.mockResolvedValueOnce({ ...run, status: 'succeeded' })
  read.mockResolvedValueOnce(updated)
  await choose()
  await preview()
  click(send)
  fireEvent.click(await screen.findByRole('button', { name: '填入正文草稿' }))
  await screen.findByText(/简报已更新，未改动草稿/)
  expect(screen.queryByRole('button', { name: '填入正文草稿' })).toBeNull()
  expect(draft().value).toBe(head.body.replaceAll('\r\n', '\n'))
  expect(prepareEdit).not.toHaveBeenCalled()
})

test('editing hides the panel and aborts a late review, even when the adapter ignores cancellation', async () => {
  const { prose, run } = setup()
  prose.confirm.mockResolvedValueOnce({ ...run, status: 'succeeded' })
  let finish!: () => void
  prose.review.mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }] })
  }))
  await choose()
  await preview()
  click(send)
  await screen.findByText('正在核对整理结果…')
  fireEvent.change(draft(), { target: { value: '自己的编辑' } })
  expect(prose.review.mock.calls[0]![2].aborted).toBe(true)
  await act(async () => finish())
  expect(draft().value).toBe('自己的编辑')
  expect(screen.queryByRole('region', { name: '正文整理建议' })).toBeNull()
})

test('no models, offline, historical editions and an account switch leave no transferable selection', async () => {
  const { view, props, head, read, prose } = setup()
  prose.models.mockResolvedValueOnce({ items: [] })
  click(entry)
  await screen.findByText(/没有可用的正文整理模型/)
  expect(draft().disabled).toBe(false)
  view.rerender(<SavedReports {...props} offline />)
  expect(screen.queryByRole('button', { name: entry })).toBeNull()
  view.rerender(<SavedReports {...props} />)
  read.mockResolvedValueOnce({ ...head, version: 1, body: '', snapshot: { ...head.snapshot, version: 1 } })
  click('查看此版')
  await screen.findByText(/正在查看第 1 版/)
  expect(screen.queryByRole('button', { name: entry })).toBeNull()
  click('返回最新版')
  await choose()
  await preview()
  view.rerender(<SavedReports {...props} signal={new AbortController().signal} />)
  await screen.findByText('本页暂无已保存的简报。')
  expect(screen.queryByRole('button', { name: send })).toBeNull()
  expect(prose.confirm).not.toHaveBeenCalled()
})
