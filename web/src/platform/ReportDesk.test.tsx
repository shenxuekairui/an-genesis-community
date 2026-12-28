// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { describeSelection, type ReportSnapshot, type ReportSourceKind } from '../../../contracts/report.ts'
import type { StoredView } from '../../../contracts/structured-views.ts'
import { renderReport } from '../../../modules/render/report/index.ts'
import { ReportDesk } from './ReportDesk.tsx'
import { reportHistoryClient } from './report-history-client.ts'
import { SessionRequestError } from './request-error.ts'
import type { RecordChoice, RecordPickerPort } from './record-picker-port.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const button = (name: string) => screen.getByText(name, { selector: 'button' }) as HTMLButtonElement
const row = async (name: RegExp) => await screen.findByLabelText(name, { selector: 'input' }) as HTMLInputElement
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const choice = (body: string, version = 1): RecordChoice => ({
  id: crypto.randomUUID(), version, kind: 'experiment', body, modifiedAt: '2026-12-24T12:00:00.000Z', merged: false,
})

function report(...records: RecordChoice[]): ReportSnapshot {
  const citations = records.map((r, i) => ({ code: 'R-' + (i + 1), version: r.version, label: '实验' }))
  return {
    title: '电位比较', version: 1, selection: '手选范围', asOf: '2026-12-26T07:00:00Z',
    citations: [...citations, { code: 'A-1', label: '分析', version: 6, analysisVersion: 3 }],
    statements: [{ kind: 'executed', text: '已选实验', refs: citations.map(item => item.code) }],
    comparisons: [{ metric: '电位', context: '同一参比', unit: 'V', rows: [
      { subject: '实验甲', refs: ['R-1'], result: { state: 'pending' } },
      { subject: '实验乙', refs: ['A-1'], result: { state: 'excluded', reason: '需核实 <原文>' } },
    ] }],
  }
}

function setup() {
  const one = choice('第一组电解', 2), two = choice('第二组电解', 5)
  const merged = { ...choice('旧记录'), merged: true }
  const list = vi.fn<RecordPickerPort['list']>().mockImplementation(async cursor => cursor === null
    ? { items: [one, merged], nextCursor: 'next' } : { items: [two], nextCursor: null })
  const preview = vi.fn<(ids: string[], signal: AbortSignal, sourceKind?: ReportSourceKind) => Promise<ReportSnapshot>>()
    .mockResolvedValue(report(one))
  const owner = new AbortController()
  return { one, two, list, preview, owner, props: {
    picker: { list }, preview, signal: owner.signal, active: true, offline: false,
  } }
}

function storedView(): StoredView {
  return { id: crypto.randomUUID(), version: 1, removed: false, settings: {
    label: '今日复核', mode: 'confirmed', pinned: true, presentation: 'cards',
    showCommon: false, criteria: { keyword: '第一组电解' }, columns: null,
  } }
}

test('确认替换并复核原视图后仅传来源类别，手工重新选中后不沿用视图', async () => {
  const { props, one, preview } = setup()
  const view = storedView()
  const verify = vi.fn().mockResolvedValue(undefined)
  preview.mockResolvedValueOnce({ ...report(one), sourceKind: 'view', selection: describeSelection(1, 'view') })
  render(<ReportDesk {...props} views={{ list: async () => [view], resolve: async () => [one], verify }} />)
  fireEvent.click(await row(/第一组电解/))
  for (const name of ['按智能视图选择', '核对视图 今日复核', '确认替换选区', '生成简报预览']) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
  }
  expect(verify).toHaveBeenCalledWith(view, [one], expect.anything())
  expect(preview.mock.calls[0]).toEqual([[one.id], expect.anything(), 'view'])
  fireEvent.click(button('调整选择'))
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(await row(/第一组电解/))
  await act(async () => { fireEvent.click(button('生成简报预览')) })
  expect(verify).toHaveBeenCalledOnce()
  expect(preview.mock.calls[1]).toEqual([[one.id], expect.anything()])
  expect(screen.getByText('电位比较')).toBeTruthy()
})

test('生成前智能视图成员变化不向简报端口提交旧范围，手选后不再套用旧视图', async () => {
  const { props, one, preview } = setup()
  const view = storedView()
  const verify = vi.fn().mockRejectedValue({ code: 'STALE_VIEW' })
  render(<ReportDesk {...props} views={{ list: async () => [view], resolve: async () => [one], verify }} />)
  await row(/第一组电解/)
  for (const name of ['按智能视图选择', '核对视图 今日复核', '确认替换选区', '生成简报预览']) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
  }
  expect(verify).toHaveBeenCalledWith(view, [one], expect.anything())
  expect(preview).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('智能视图或匹配结果已变化')
  expect(button('生成简报预览').disabled).toBe(true)
  fireEvent.click(await row(/第一组电解/))
  await act(async () => { fireEvent.click(button('生成简报预览')) })
  expect(verify).toHaveBeenCalledOnce()
  expect(preview).toHaveBeenCalledWith([one.id], expect.anything())
})

test('selection order spans pages and keeps the filter', async () => {
  const { props, one, two, list, preview } = setup()
  preview.mockResolvedValue(report(two, one))
  render(<ReportDesk {...props} />)
  expect((await row(/旧记录/)).disabled).toBe(true)
  expect(button('生成简报预览').disabled).toBe(true)
  change('筛选本页记录', '电解')
  expect(screen.queryByRole('checkbox', { name: /旧记录/ })).toBeNull()
  fireEvent.click(button('下一页'))
  fireEvent.click(await row(/第二组电解.*第 5 版/))
  fireEvent.click(button('上一页'))
  fireEvent.click(await row(/第一组电解/))
  expect(list.mock.calls.map(call => call[0])).toEqual([null, 'next', null])
  fireEvent.click(button('生成简报预览'))
  await screen.findByRole('region', { name: '比较与简报' })
  expect(preview.mock.calls[0]![0]).toEqual([two.id, one.id])
  fireEvent.click(button('调整选择'))
  expect((screen.getByLabelText('筛选本页记录') as HTMLInputElement).value).toBe('电解')
  expect((await row(/第一组电解/)).checked).toBe(true)
  fireEvent.click(button('下一页'))
  expect((await row(/第二组电解/)).checked).toBe(true)
  fireEvent.click(button('清空选择'))
  expect(screen.queryByRole('region', { name: '比较与简报' })).toBeNull()
})

function previewBinding(data: ReportSnapshot) {
  const operationId = crypto.randomUUID()
  const send = vi.fn<Parameters<typeof reportHistoryClient>[0]>().mockImplementationOnce(async (_path, _req, transfer) => {
    transfer.reportOperation?.(operationId)
    return data
  })
  const history = reportHistoryClient(send, () => {})
  const prepare = vi.spyOn(history, 'prepareCreate')
  return { send, operationId, prepare, history }
}

function previewDesk() {
  const { props, one } = setup()
  const base = report(one)
  const { send, operationId, prepare, history } = previewBinding({
    ...base, citations: [base.citations[0]!, { code: 'M-1', version: 1, label: '合成测量' },
      base.citations[1]!, { code: 'A-2', version: 3, label: '未选版分析' }],
    statements: [...base.statements, { kind: 'pending', text: '待核对读数', refs: ['M-1', 'A-2'] }],
  })
  return { one, send, operationId, prepare, props: { ...props, history, preview: history.preview } }
}

test('仅对假设所引记录按原预览授权读取原文，关闭或离开不留存，过期不回退到本地正文', async () => {
  const { props, one, two } = setup()
  const base = report(one, two)
  const data: ReportSnapshot = { ...base, statements: [...base.statements,
    { kind: 'hypothesis', text: '搅拌影响是假设，内容见原记录。', refs: ['R-2'] }] }
  const { send, operationId, prepare, history } = previewBinding(data)
  const text = '增加搅拌可能减小扩散限制。'
  const evidence = { kind: 'record', code: 'R-2', version: two.version, body: two.body, sections: {},
    fields: [], hypotheses: [{ metric: '搅拌影响', text }] }
  send.mockResolvedValueOnce(evidence).mockResolvedValueOnce(evidence)
    .mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409))
  const input = { ...props, history, preview: history.preview }
  const ui = render(<ReportDesk {...input} />)
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(button('下一页'))
  fireEvent.click(await row(/第二组电解/))
  await act(async () => { fireEvent.click(button('生成简报预览')) })
  fireEvent.click(button('打开此版依据'))
  expect(screen.getByRole('dialog', { name: '记录依据 R-1 · 第 2 版' }).textContent).toContain(one.body)
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(button('查看假设'))
  const claim = within(screen.getByRole('region', { name: '假设' }))
  fireEvent.click(claim.getByRole('button', { name: '查看依据 R-2' }))
  expect(send).toHaveBeenCalledOnce()
  expect(document.body.textContent).not.toContain(text)
  fireEvent.click(button('打开此版依据'))
  const dialog = within(screen.getByRole('dialog', { name: '简报依据 R-2 · 第 5 版' }))
  await dialog.findByText(text)
  expect(dialog.getByRole('region', { name: '假设原文' }).textContent).toContain('搅拌影响')
  expect(send.mock.calls[1]).toEqual(['/reports/preview/citations/R-2',
    { method: 'POST', signal: expect.anything(), body: { operationId, recordIds: [one.id, two.id] } }, { status: 200 }])
  expect(JSON.stringify(data)).not.toContain(text)
  expect(renderReport(data)).not.toContain(text)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(document.body.textContent).not.toContain(text)
  fireEvent.click(button('打开此版依据'))
  await screen.findByText(text)
  ui.rerender(<ReportDesk {...input} active={false} />)
  expect(document.body.textContent).not.toContain(text)
  await act(async () => { ui.rerender(<ReportDesk {...input} />) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.body.textContent).not.toContain(text)
  fireEvent.click(button('打开此版依据'))
  expect((await screen.findByRole('alert')).textContent).toContain('重新生成简报预览')
  expect(screen.getByRole('dialog').textContent).not.toContain(two.body)
  expect(document.body.textContent).not.toContain(text)
  expect(send).toHaveBeenCalledTimes(4)
  expect(prepare).not.toHaveBeenCalled()
})

test('未保存预览按原记录、测量和分析各自的固定版本核对，正文草稿不参与请求', async () => {
  const { props, one, send, operationId, prepare } = previewDesk()
  send.mockResolvedValueOnce({ kind: 'measurement', code: 'M-1', version: 1, recordVersion: 1, label: '原测量读数',
    readings: [{ label: '质量', status: 'quantified', raw: '0.00', unit: 'mg' }] })
    .mockResolvedValueOnce({ kind: 'analysis', code: 'A-1', version: 6, selectedVersion: 3, label: '原分析',
      body: '采用第三版基线', readings: [] })
    .mockResolvedValueOnce({ kind: 'analysis', code: 'A-2', version: 3, selectedVersion: null })
  render(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(button('生成简报预览'))
  await screen.findByText('电位比较')
  change('正文草稿', '未保存草稿')
  const refs = screen.getAllByRole('button', { name: '查看依据 R-1' })
  fireEvent.click(refs[0]!)
  expect(screen.getByText('R-1 · 第 2 版')).toBeTruthy()
  fireEvent.click(button('打开此版依据'))
  const dialog = screen.getByRole('dialog', { name: /记录依据 R-1/ })
  expect(dialog.textContent).toContain(one.body)
  expect(send).toHaveBeenCalledOnce()
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(screen.getByRole('button', { name: '查看依据 M-1' }))
  await act(async () => { fireEvent.click(button('打开此版依据')) })
  const measurement = screen.getByRole('dialog', { name: '简报依据 M-1 · 第 1 版' })
  expect(measurement.textContent).toContain('原测量读数')
  expect(measurement.textContent).toContain('对应记录第 1 版')
  expect(measurement.textContent).toContain('0.00 mg')
  fireEvent.keyDown(document, { key: 'Escape' })
  change('切换来源', 'A-1')
  expect(screen.getByText('A-1 · 第 6 版 · 分析第 3 版')).toBeTruthy()
  await act(async () => { fireEvent.click(button('打开此版依据')) })
  const analysis = screen.getByRole('dialog', { name: '简报依据 A-1 · 第 6 版 · 分析第 3 版' })
  expect(analysis.textContent).toContain('采用第三版基线')
  expect(analysis.textContent).not.toContain('原测量读数')
  fireEvent.keyDown(document, { key: 'Escape' })
  change('切换来源', 'A-2')
  await act(async () => { fireEvent.click(button('打开此版依据')) })
  expect(screen.getByText('数据截止时尚未选定分析版本。')).toBeTruthy()
  expect(screen.queryByText('采用第三版基线')).toBeNull()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.getByDisplayValue('未保存草稿')).toBeTruthy()
  expect(prepare).not.toHaveBeenCalled()
  expect(send.mock.calls.slice(1)).toEqual(['M-1', 'A-1', 'A-2'].map(code => [
    '/reports/preview/citations/' + code,
    { method: 'POST', signal: expect.anything(), body: { operationId, recordIds: [one.id] } }, { status: 200 },
  ]))
})

test.each(['切离', '离线', '换号'])('%s时中止未保存引文，迟到的依据不能进入后续界面', async reason => {
  const { props, send, prepare } = previewDesk()
  let finish!: (value: unknown) => void
  send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = render(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  await act(async () => { fireEvent.click(button('生成简报预览')) })
  change('正文草稿', '当前账号的说明')
  change('切换来源', 'A-1')
  fireEvent.click(button('打开此版依据'))
  expect(screen.getByRole('dialog').textContent).toContain('正在读取')
  const request = send.mock.calls[1]![1]
  if (reason === '换号') view.rerender(<ReportDesk {...previewDesk().props} />)
  else view.rerender(<ReportDesk {...props} active={reason !== '切离'} offline={reason === '离线'} />)
  expect(request.signal.aborted).toBe(true)
  expect(screen.queryByRole('dialog')).toBeNull()
  if (reason === '离线') expect(screen.queryByRole('button', { name: '打开此版依据' })).toBeNull()
  await act(async () => {
    finish({ kind: 'analysis', code: 'A-1', version: 6, selectedVersion: 3, label: '分析', body: '迟到原文', readings: [] })
  })
  if (reason === '换号') expect(screen.queryByDisplayValue('当前账号的说明')).toBeNull()
  else {
    view.rerender(<ReportDesk {...props} />)
    await waitFor(() => expect(button('打开此版依据').disabled).toBe(false))
    expect(screen.getByDisplayValue('当前账号的说明')).toBeTruthy()
  }
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('迟到原文')).toBeNull()
  expect(send).toHaveBeenCalledTimes(2)
  expect(prepare).not.toHaveBeenCalled()
})

test('引文请求失去权限后停止显示本会话的预览与草稿', async () => {
  const { props, send, prepare } = previewDesk()
  send.mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403))
  render(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  await act(async () => { fireEvent.click(button('生成简报预览')) })
  change('正文草稿', '本会话内容')
  change('切换来源', 'M-1')
  fireEvent.click(button('打开此版依据'))
  await screen.findByText('当前会话已失效，请重新登录。')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('电位比较')).toBeNull()
  expect(screen.queryByDisplayValue('本会话内容')).toBeNull()
  expect(prepare).not.toHaveBeenCalled()
})

test('draft and filters survive navigation, offline HTML is the full approved snapshot only', async () => {
  const { props, one, preview } = setup()
  const view = render(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(button('生成简报预览'))
  await screen.findByLabelText('正文草稿')
  const draft = '未保存的独立草稿'
  change('正文草稿', draft)
  change('按状态筛选', 'pending')
  expect(screen.queryByText('需核实 <原文>')).toBeNull()
  expect(screen.queryByRole('button', { name: '保存简报版本' })).toBeNull()
  const warning = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(warning)
  expect(warning.defaultPrevented).toBe(true)
  view.rerender(<ReportDesk {...props} active={false} />)
  expect(screen.queryByText('电位比较')).toBeNull()
  view.rerender(<ReportDesk {...props} />)
  await waitFor(() => expect(button('打印完整快照').disabled).toBe(false))
  expect((screen.getByLabelText('按状态筛选') as HTMLSelectElement).value).toBe('pending')
  expect((screen.getByLabelText('正文草稿') as HTMLTextAreaElement).value).toBe(draft)
  const create = vi.fn((_blob: Blob) => 'blob:test')
  const revoke = vi.fn()
  vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
  const click = vi.fn()
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function(this: HTMLAnchorElement) { click(this.download) })
  vi.useFakeTimers()
  fireEvent.click(button('打印完整快照'))
  vi.advanceTimersByTime(1000)
  vi.useRealTimers()
  expect(revoke).toHaveBeenCalledWith('blob:test')
  expect(click).toHaveBeenCalledWith('an-genesis-report-v1.html')
  const html = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reject
    reader.onload = () => resolve(String(reader.result))
    reader.readAsText(create.mock.calls[0]![0])
  })
  expect(html).toBe(renderReport(report(one)))
  expect(html).toContain('需核实 &lt;原文&gt;')
  expect(html).not.toContain(draft)
  expect(html).not.toContain(one.id)
  expect(preview).toHaveBeenCalledOnce()
})

test('changed records invalidate the selection on a re-read without silently advancing its version', async () => {
  const { props, one, list, preview } = setup()
  render(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  list.mockResolvedValue({ items: [{ ...one, version: 3 }], nextCursor: null })
  fireEvent.click(button('刷新记录'))
  expect((await row(/第一组电解.*第 3 版/)).checked).toBe(false)
  expect(screen.getByRole('alert').textContent).toContain('已取消相应选择')
  expect(button('生成简报预览').disabled).toBe(true)
  expect(preview).not.toHaveBeenCalled()
})

test.each(['changed', 'extra', 'missing', 'source', 'conflict', 'removed'])('a %s pin retires the previous preview, preserving only independent prose', async problem => {
  const { props, one, two, preview } = setup()
  render(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(button('生成简报预览'))
  await screen.findByLabelText('正文草稿')
  change('正文草稿', '保留我的说明')
  if (problem === 'changed') preview.mockResolvedValue(report({ ...one, version: 3 }))
  if (problem === 'extra') preview.mockResolvedValue(report(one, two))
  if (problem === 'missing') preview.mockResolvedValue({ ...report(one), citations: [] })
  if (problem === 'source') preview.mockResolvedValue({
    ...report(one), sourceKind: 'date', selection: describeSelection(1, 'date'),
  })
  if (problem === 'conflict' || problem === 'removed') preview.mockRejectedValue({ status: problem === 'conflict' ? 409 : 404 })
  fireEvent.click(button('生成简报预览'))
  expect((await screen.findByRole('alert')).textContent).toContain('重新选择')
  expect(screen.queryByText('电位比较')).toBeNull()
  expect(screen.queryByRole('button', { name: '打印完整快照' })).toBeNull()
  expect(screen.getByDisplayValue('保留我的说明')).toBeTruthy()
  expect(button('生成简报预览').disabled).toBe(true)
})

test('does not start offline and ignores a late result after leaving or replacing the session', async () => {
  const { props, preview, one, list } = setup()
  let finish!: (report: ReportSnapshot) => void
  preview.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const view = render(<ReportDesk {...props} offline />)
  expect(list).not.toHaveBeenCalled()
  expect(button('生成简报预览').disabled).toBe(true)
  view.rerender(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(button('生成简报预览'))
  view.rerender(<ReportDesk {...props} active={false} />)
  expect(preview.mock.calls[0]![1].aborted).toBe(true)
  await act(async () => finish(report(one)))
  view.rerender(<ReportDesk {...props} />)
  await waitFor(() => expect(button('生成简报预览').disabled).toBe(false))
  expect(screen.queryByText('电位比较')).toBeNull()
  fireEvent.click(button('生成简报预览'))
  const next = setup()
  next.list.mockResolvedValue({ items: [choice('新账号')], nextCursor: null })
  view.rerender(<ReportDesk {...next.props} />)
  expect(preview.mock.calls[1]![1].aborted).toBe(true)
  await act(async () => finish(report(one)))
  expect((await row(/新账号/)).checked).toBe(false)
  expect(screen.queryByText('第一组电解')).toBeNull()
  expect(screen.queryByText('电位比较')).toBeNull()
  act(() => next.owner.abort())
  expect(screen.queryByText('新账号')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('会话已失效')
})

test.each(['leave', 'offline'])('interrupting a second preview (%s) restores the editable selection and keeps prose', async reason => {
  const { props, one, preview } = setup()
  const view = render(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(button('生成简报预览'))
  await screen.findByText('电位比较')
  expect(button('调整选择').getAttribute('aria-expanded')).toBe('false')
  const draft = '再次核对后保留'
  change('正文草稿', draft)

  let finish!: (value: ReportSnapshot) => void
  preview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(button('生成简报预览'))
  if (reason === 'offline') {
    view.rerender(<ReportDesk {...props} offline />)
    expect((await row(/第一组电解/)).disabled).toBe(true)
    expect(button('清空选择').disabled).toBe(true)
    expect(button('生成简报预览').disabled).toBe(true)
    expect(screen.getByDisplayValue<HTMLTextAreaElement>(draft).readOnly).toBe(true)
  } else {
    view.rerender(<ReportDesk {...props} active={false} />)
    expect(screen.queryByDisplayValue(draft)).toBeNull()
  }
  expect(preview.mock.calls[1]![1].aborted).toBe(true)
  view.rerender(<ReportDesk {...props} />)
  const selected = await row(/第一组电解/)
  expect(selected.checked).toBe(true)
  expect(selected.disabled).toBe(false)
  fireEvent.click(selected)
  await act(async () => finish(report(one)))
  expect(selected.checked).toBe(false)
  expect(button('生成简报预览').disabled).toBe(true)
  expect(screen.queryByText('电位比较')).toBeNull()
  expect(screen.getByDisplayValue<HTMLTextAreaElement>(draft).readOnly).toBe(false)
  expect(preview).toHaveBeenCalledTimes(2)
})

test('only independent prose warns on exit and the next session cannot inherit it', async () => {
  const { props } = setup()
  const onDirtyChange = vi.fn()
  const view = render(<ReportDesk {...props} onDirtyChange={onDirtyChange} />)
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(button('生成简报预览'))
  await screen.findByLabelText('正文草稿')
  expect(onDirtyChange).not.toHaveBeenCalledWith(true)
  change('正文草稿', '仅属于当前账号')
  expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  view.rerender(<ReportDesk {...props} active={false} onDirtyChange={onDirtyChange} />)
  expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  view.rerender(<ReportDesk {...setup().props} onDirtyChange={onDirtyChange} />)
  await row(/第一组电解/)
  expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  expect(screen.queryByDisplayValue('仅属于当前账号')).toBeNull()
})

const printButton = () => button('系统打印或另存为 PDF')
const printFrame = () => document.querySelector<HTMLIFrameElement>('iframe[title="简报打印版"]')

async function printable() {
  const { props, owner, one, preview } = setup()
  const snapshot = { ...report(one), title: '中文简报 <script>示例</script><img src="/extra">' }
  preview.mockResolvedValue(snapshot)
  const view = render(<ReportDesk {...props} />)
  fireEvent.click(await row(/第一组电解/))
  fireEvent.click(button('生成简报预览'))
  await screen.findByLabelText('正文草稿')
  return { props, owner, preview, snapshot, view }
}

// JSDOM doesn't navigate to srcdoc or provide a native print dialog.
function preparePrint() {
  fireEvent.click(printButton())
  const frame = printFrame()!
  const content = new DOMParser().parseFromString(frame.srcdoc, 'text/html')
  let ready!: () => void
  const fonts = new Promise<void>(resolve => { ready = resolve })
  Object.defineProperty(content, 'fonts', { value: { ready: fonts } })
  Object.defineProperty(frame, 'contentDocument', { value: content })
  const win = frame.contentWindow!
  const print = vi.spyOn(win, 'print').mockImplementation(() => {})
  return { frame, win, content, print, ready }
}

test('an explicit system print waits for the same offline, full snapshot and never claims a PDF was saved', async () => {
  const { snapshot, preview, view, props } = await printable()
  change('正文草稿', '私有草稿')
  change('按状态筛选', 'pending')
  view.rerender(<ReportDesk {...props} offline />)
  expect(printFrame()).toBeNull()
  expect(screen.getByText(/不直接下载 PDF/)).toBeTruthy()
  const { frame, win, content, print, ready } = preparePrint()
  expect(frame.srcdoc).toBe(renderReport(snapshot))
  expect(frame.srcdoc).not.toContain('私有草稿')
  expect(frame.getAttribute('sandbox')?.split(' ').sort()).toEqual(['allow-modals', 'allow-same-origin'])
  expect(content.querySelector('script, [src], [href]:not([href^="#ref-"])')).toBeNull()
  expect(content.querySelector('meta[http-equiv]')?.getAttribute('content')).toContain("default-src 'none'")
  expect(content.querySelector('h1')?.textContent).toBe(snapshot.title)
  expect(content.body.textContent).toContain('需核实 <原文>')
  expect(printButton().disabled).toBe(true)
  fireEvent.click(printButton())
  expect(document.querySelectorAll('iframe')).toHaveLength(1)
  fireEvent.load(frame)
  fireEvent.load(frame)
  expect(print).not.toHaveBeenCalled()
  await act(async () => ready())
  expect(print).toHaveBeenCalledOnce()
  expect(printButton().disabled).toBe(true)
  expect(printFrame()).toBe(frame)
  await act(async () => { win.dispatchEvent(new Event('afterprint')) })
  expect(printFrame()).toBeNull()
  expect(printButton().disabled).toBe(false)
  expect(screen.getByText(/以系统结果为准/)).toBeTruthy()
  expect(screen.getByDisplayValue('私有草稿')).toBeTruthy()
  expect(preview).toHaveBeenCalledOnce()
})

test.each(['cancel', 'leave', 'unmount', 'expire', 'reselect'])('late font readiness cannot print after %s', async reason => {
  const { props, owner, view } = await printable()
  const { frame, print, ready } = preparePrint()
  fireEvent.load(frame)
  if (reason === 'cancel') fireEvent.click(button('取消准备'))
  if (reason === 'leave') view.rerender(<ReportDesk {...props} active={false} />)
  if (reason === 'unmount') view.unmount()
  if (reason === 'expire') act(() => owner.abort())
  if (reason === 'reselect') {
    fireEvent.click(button('调整选择'))
    fireEvent.click(button('清空选择'))
  }
  expect(frame.isConnected).toBe(false)
  await act(async () => ready())
  expect(print).not.toHaveBeenCalled()
  if (reason === 'cancel') expect(printButton().disabled).toBe(false)
})

test.each(['load', 'timeout', 'cutoff', 'unsupported', 'print'])('allows retry after %s failure without exposing the error', async reason => {
  await printable()
  vi.useFakeTimers()
  const { frame, content, win, print, ready } = preparePrint()
  print.mockImplementation(() => { throw new Error('private details') })
  if (reason === 'cutoff') content.querySelector('time')!.textContent = '2026-12-20T00:00:00Z'
  if (reason === 'unsupported') Object.defineProperty(win, 'print', { value: undefined, configurable: true })
  await act(async () => {
    if (reason === 'load') fireEvent.error(frame)
    else if (reason === 'timeout') vi.advanceTimersByTime(60_000)
    else { fireEvent.load(frame); ready() }
  })
  expect(print).toHaveBeenCalledTimes(reason === 'print' ? 1 : 0)
  expect(printFrame()).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('打印完整快照')
  expect(document.body.textContent).not.toContain('private details')
  expect(printButton().disabled).toBe(false)
  expect(button('打印完整快照').disabled).toBe(false)
})

test('retry owns a fresh frame even when the cancelled job finishes loading', async () => {
  await printable()
  const first = preparePrint()
  fireEvent.load(first.frame)
  fireEvent.click(button('取消准备'))
  const second = preparePrint()
  fireEvent.load(second.frame)
  await act(async () => first.ready())
  expect(first.print).not.toHaveBeenCalled()
  expect(printFrame()).toBe(second.frame)
  expect(printButton().disabled).toBe(true)
  await act(async () => second.ready())
  expect(second.print).toHaveBeenCalledOnce()
})

test.each(['stop', 'timeout'])('missing afterprint has a neutral, recoverable outcome on %s', async reason => {
  await printable()
  vi.useFakeTimers()
  const { frame, print, ready } = preparePrint()
  fireEvent.load(frame)
  await act(async () => ready())
  expect(print).toHaveBeenCalledOnce()
  await act(async () => {
    if (reason === 'stop') fireEvent.click(button('停止等待'))
    else vi.advanceTimersByTime(300_000)
  })
  expect(printFrame()).toBeNull()
  expect(printButton().disabled).toBe(false)
  expect(screen.getByText(/无法确认/)).toBeTruthy()
})
