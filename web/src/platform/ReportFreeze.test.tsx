// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { ReportSnapshot } from '../../../contracts/report.ts'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { ReportDesk } from './ReportDesk.tsx'
import { reportHistoryClient } from './report-history-client.ts'
import { SessionRequestError } from './request-error.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const button = (name: string) => screen.getByText<HTMLButtonElement>(name, { selector: 'button' })
const click = (name: string) => fireEvent.click(button(name))
const draft = () => screen.getByLabelText<HTMLTextAreaElement>('正文草稿')
const write = (value: string) => fireEvent.change(draft(), { target: { value } })
const confirm = '确认保存第 1 版'

// As in web-main, preview and create share one history binding. Keep the
// authorization on the real preview object and substitute only the transport.
function desk(name = '甲组') {
  const owner = new AbortController()
  const record = { id: crypto.randomUUID(), version: 3, kind: 'experiment', merged: false,
    body: name + '电解记录', modifiedAt: '2026-12-26T10:00:00.000Z' }
  const picker = { list: async () => ({ items: [record], nextCursor: null }) }
  const send = vi.fn<Parameters<typeof reportHistoryClient>[0]>()
  const history = reportHistoryClient(send, () => {})
  const prepare = vi.spyOn(history, 'prepareCreate')
  const onDirtyChange = vi.fn()
  const props = { picker, history, preview: history.preview, signal: owner.signal, active: true, offline: false, onDirtyChange }
  const receipt = { reportId: crypto.randomUUID(), version: 1 }
  const fixed = '/reports/' + receipt.reportId + '?version=1'

  function issue(at: string) {
    const key = crypto.randomUUID()
    const snapshot: ReportSnapshot = {
      title: name + '简报', version: 1, selection: '手选' + name + '记录', asOf: at,
      citations: [{ code: 'R-1', label: '实验', version: record.version }],
      statements: [{ kind: 'executed', text: name + '已完成电解', refs: ['R-1'] }], comparisons: [],
    }
    send.mockImplementationOnce(async (_path, _input, transfer) => {
      transfer.reportOperation?.(key)
      return snapshot
    })
    const saved: SavedReport = { ...receipt, body: '', restores: null, snapshot: structuredClone(snapshot) }
    return { key, snapshot, saved }
  }

  const first = issue('2026-12-27T12:00:00.000Z')
  const requests = () => send.mock.calls.map(([path, input]) => input.method + ' ' + path)
  return { record, props, send, prepare, receipt, fixed, first, issue, requests }
}

async function show(record: { body: string }) {
  fireEvent.click(await screen.findByLabelText(new RegExp(record.body), { selector: 'input' }))
  await act(async () => { click('生成简报预览') })
  expect(button('保存为简报').disabled).toBe(false)
}

function prompt() {
  click('保存为简报')
  return screen.getByRole('dialog', { name: '保存这份简报？' })
}

test('取消不准备写入，确认只冻结已核对的预览，正文带入首版后仍待单独保存', async () => {
  const { props, record, prepare, send, first, receipt, requests, fixed } = desk()
  render(<ReportDesk {...props} />)
  await show(record)
  write('初稿')
  const dialog = prompt()
  expect(dialog.textContent).toContain(first.snapshot.selection)
  expect(dialog.textContent).toContain(first.snapshot.asOf)
  expect(dialog.textContent).toContain('第 2 版')
  fireEvent.click(within(dialog).getByText('取消'))
  expect(dialog.hasAttribute('open')).toBe(false)
  expect(prepare).not.toHaveBeenCalled()
  expect(requests()).toEqual(['POST /reports/preview'])
  expect(draft().value).toBe('初稿')

  const prose = 'R-1 仍需复核的独立说明'
  write(prose)
  send.mockResolvedValueOnce(receipt).mockResolvedValueOnce(first.saved)
  const check = prompt()
  expect(prepare).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(within(check).getByText(confirm)) })
  expect(prepare).toHaveBeenCalledOnce()
  expect(prepare.mock.calls[0]![0]).toBe(first.snapshot)
  expect(requests()).toEqual(['POST /reports/preview', 'POST /reports', 'GET ' + fixed])
  expect(send.mock.calls[1]![1].operationId).toBe(first.key)
  expect(send.mock.calls[1]![1].body).toEqual({ recordIds: [record.id] })
  expect(screen.getByText(receipt.reportId)).toBeTruthy()
  expect(screen.getByText(first.snapshot.asOf)).toBeTruthy()
  expect(screen.getByText(/正文草稿尚未保存/)).toBeTruthy()
  expect(draft().value).toBe(prose)
  expect(button('保存简报版本').disabled).toBe(false)
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(true)
})

test('首版已确认但回读失败，离线再返回仍只能重读该版', async () => {
  const { props, record, send, prepare, first, receipt, fixed, requests } = desk()
  const ui = render(<ReportDesk {...props} />)
  await show(record)
  send.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('合成内部错误')).mockResolvedValueOnce(first.saved)
  prompt()
  await act(async () => { click(confirm) })
  expect(screen.getByRole('alert').textContent).toContain('重读不会再次写入')
  expect(document.body.textContent).not.toContain('合成内部错误')
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(draft().disabled).toBe(true)
  expect(button('生成简报预览').disabled).toBe(true)
  ui.rerender(<ReportDesk {...props} offline />)
  expect(button('重读已保存版本').disabled).toBe(true)
  ui.rerender(<ReportDesk {...props} />)
  expect(requests()).toEqual(['POST /reports/preview', 'POST /reports', 'GET ' + fixed])
  await act(async () => { click('重读已保存版本') })
  expect(screen.getByText(receipt.reportId)).toBeTruthy()
  expect(prepare).toHaveBeenCalledOnce()
  expect(requests()).toEqual(['POST /reports/preview', 'POST /reports', 'GET ' + fixed, 'GET ' + fixed])
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false)
})

test('未决提交沿用原请求，明确预览过期才恢复草稿，重新预览后仍须确认', async () => {
  const { props, record, send, first, issue, prepare, receipt } = desk()
  render(<ReportDesk {...props} />)
  await show(record)
  write('保留甲组说明')
  send.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED'))
    .mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409, false, undefined, 0, false))
  prompt()
  await act(async () => { click(confirm) })
  expect(draft().disabled).toBe(true)
  await act(async () => { click('重试原提交') })
  expect(screen.getByRole('alert').textContent).toContain('请重新生成预览')
  expect(screen.queryByText('保存为简报')).toBeNull()
  expect(screen.queryByText(first.snapshot.title)).toBeNull()
  expect(draft().value).toBe('保留甲组说明')
  expect(draft().readOnly).toBe(false)
  expect(send.mock.calls.map(([, input]) => input.operationId)).toEqual([undefined, first.key, first.key])

  const fresh = issue('2026-12-28T08:00:00.000Z')
  await act(async () => { click('生成简报预览') })
  expect(draft().value).toBe('保留甲组说明')
  expect(prompt().textContent).toContain(fresh.snapshot.asOf)
  expect(prepare).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledTimes(4)
  send.mockResolvedValueOnce(receipt).mockResolvedValueOnce(fresh.saved)
  await act(async () => { click(confirm) })
  expect(prepare.mock.calls[1]![0]).toBe(fresh.snapshot)
  expect(send.mock.calls[4]![1].operationId).toBe(fresh.key)
  expect(screen.getByText(receipt.reportId)).toBeTruthy()
  expect(draft().value).toBe('保留甲组说明')
})

test('换号期间首版回读迟到，不得在新账号打开原简报或替换正在编辑的草稿', async () => {
  const a = desk(), b = desk('乙组')
  const ui = render(<ReportDesk {...a.props} />)
  await show(a.record)
  write('甲组未保存正文')
  let finish!: (value: SavedReport) => void
  a.send.mockResolvedValueOnce(a.receipt).mockImplementationOnce(() =>
    new Promise<SavedReport>(resolve => { finish = resolve }))
  prompt()
  await act(async () => { click(confirm) })
  expect(a.requests().at(-1)).toBe('GET ' + a.fixed)
  expect(button('正在核对…').disabled).toBe(true)
  ui.rerender(<ReportDesk {...b.props} />)
  await show(b.record)
  expect(draft().value).toBe('')
  write('乙组自己的说明')
  await act(async () => { finish(a.first.saved) })
  expect(document.body.textContent).not.toContain('甲组')
  expect(screen.queryByText(a.receipt.reportId)).toBeNull()
  expect(screen.getByText(b.first.snapshot.title)).toBeTruthy()
  expect(draft().value).toBe('乙组自己的说明')
  expect(a.props.onDirtyChange).toHaveBeenLastCalledWith(false)
  expect(b.requests()).toEqual(['POST /reports/preview'])
})
