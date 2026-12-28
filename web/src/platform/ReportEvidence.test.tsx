// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { ReportCitation, SavedReport } from '../../../contracts/report-history.ts'
import { ReportEvidence } from './ReportEvidence.tsx'
import type { ReportHistoryClient } from './report-history-client.ts'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)

function setup() {
  const report: SavedReport = {
    reportId: crypto.randomUUID(), version: 3, body: '第三版独立正文', restores: null,
    snapshot: {
      title: '电解简报', version: 3, selection: '手选一条实验', asOf: '2026-12-28T08:00:00.000Z',
      citations: [
        { code: 'R-1', label: '记录', version: 7 }, { code: 'M-1', label: '测量', version: 1 },
        { code: 'A-1', label: '已选择分析', version: 5, analysisVersion: 2 },
        { code: 'A-2', label: '未选择分析', version: 3 },
      ],
      statements: [{ kind: 'executed', text: '完成电解', refs: ['R-1', 'M-1', 'A-1', 'A-2'] }],
      comparisons: [],
    },
  }
  const owner = new AbortController()
  const citation = vi.fn<ReportHistoryClient['citation']>()
  const previewCitation = vi.fn<ReportHistoryClient['previewCitation']>()
  const client: ReportHistoryClient = {
    citation, previewCitation, preview: vi.fn(), prepareCreate: vi.fn(), prepareEdit: vi.fn(), prepareRestore: vi.fn(),
    read: vi.fn(), list: vi.fn(),
  }
  const props = { client, report, signal: owner.signal, onClose: vi.fn() }
  return { props, owner, citation, previewCitation }
}

const record = {
  kind: 'record', code: 'R-1', version: 7, body: '原记录 <b>电解</b>',
  sections: { result: '有沉淀', interpretation: '原因待核实' },
  fields: [
    { metric: '电位', role: 'actual', decision: 'confirmed', disputed: true, detection: 'quantified',
      raw: '−1.40', unit: 'V', reference: 'Ag/AgCl', timepoint: '3 h' },
    { metric: '产量', role: 'result', decision: 'pending', disputed: false, detection: 'below_loq', unit: 'mg' },
  ],
} satisfies ReportCitation
const measurement: ReportCitation = {
  kind: 'measurement', code: 'M-1', version: 1, recordVersion: 6, label: '回传读数',
  readings: [
    { label: '质量变化', status: 'quantified', raw: '0.00', unit: 'mg', timepoint: '3 h' },
    { label: '残留物', status: 'not_detected' },
  ],
}
const analysis = {
  kind: 'analysis', code: 'A-1', version: 5, selectedVersion: 2, label: '复核计算', body: '采用第二版基线',
  readings: [{ label: '面积', status: 'quantified', raw: '3.20', unit: 'cm²' }],
} satisfies ReportCitation

test('未保存依据失效需重新预览，网络中断可按同一预览重开，不回退到已保存版', async () => {
  const { props, citation, previewCitation } = setup()
  const preview = { ...props.report.snapshot, version: 1 }
  const input = { client: props.client, preview, signal: props.signal, onClose: props.onClose }
  previewCitation.mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409, false, '内部信息'))
    .mockRejectedValueOnce(new Error('内部信息')).mockResolvedValueOnce(measurement)
  const ui = render(<ReportEvidence {...input} code="A-1" />)
  expect((await screen.findByRole('alert')).textContent).toContain('重新生成简报预览')
  expect(document.body.textContent).not.toContain('内部信息')
  ui.rerender(<ReportEvidence {...input} code="M-1" />)
  await screen.findByText('无法核对此版依据，请关闭后重新打开。')
  expect(document.body.textContent).not.toContain('内部信息')
  ui.unmount()
  render(<ReportEvidence {...input} code="M-1" />)
  await screen.findByText('对应记录第 6 版')
  expect(previewCitation.mock.calls.map(([, code]) => code)).toEqual(['A-1', 'M-1', 'M-1'])
  expect(previewCitation.mock.calls.every(([snapshot]) => snapshot === preview)).toBe(true)
  expect(citation).not.toHaveBeenCalled()
  expect(props.client.prepareCreate).not.toHaveBeenCalled()
})

test('记录依据取自指定简报版，原文、分节、争议和低于定量限均按原样显示', async () => {
  const { props, citation } = setup()
  citation.mockResolvedValueOnce(record)
  render(<ReportEvidence {...props} code="R-1" />)
  const dialog = screen.getByRole('dialog', { name: '简报依据 R-1 · 第 7 版' })
  await within(dialog).findByText(record.body)
  expect(citation).toHaveBeenCalledWith(props.report.reportId, 3, 'R-1', expect.anything())
  expect(dialog.querySelector('b')).toBeNull()
  expect(dialog.textContent).not.toContain(props.report.body)
  expect(dialog.textContent).toContain('结果有沉淀')
  expect(dialog.textContent).toContain('解释原因待核实')
  const fields = dialog.textContent?.replace(/\s+/g, ' ')
  expect(fields).toContain('电位 · 实测 · 有争议 −1.40 V · 参比 Ag/AgCl · 3 h')
  expect(fields).toContain('产量 · 结果 · 待确认 低于定量限')
  fireEvent.click(within(dialog).getByLabelText('关闭对话框'))
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('历史引文单独展示指定版本的文字假设，重读错版或退出会话均撤下原文', async () => {
  const { props, citation, previewCitation, owner } = setup()
  const hypotheses = [
    { metric: '温度影响', text: '<b>升温</b>可能影响速率。' },
    { metric: '传质假设', text: '搅拌可能影响传质。' },
  ]
  const snapshot = props.report.snapshot
  const report: SavedReport = { ...props.report, snapshot: { ...snapshot, statements: [...snapshot.statements,
    ...hypotheses.map(({ metric }) => ({ kind: 'hypothesis' as const, text: metric + '是假设。', refs: ['R-1'] }))] } }
  const response = { ...record, body: '', sections: {}, fields: [], hypotheses }
  citation.mockResolvedValueOnce(response).mockResolvedValueOnce({ ...response, version: 8 })
    .mockResolvedValueOnce(response)
  const ui = render(<ReportEvidence {...props} report={report} code="R-1" />)
  const details = await screen.findByRole('region', { name: '假设原文' })
  expect(screen.getByText(/单选等其他字段请到同版记录核对/)).toBeTruthy()
  expect(citation).toHaveBeenCalledWith(report.reportId, 3, 'R-1', expect.anything())
  for (const { metric, text } of hypotheses) {
    expect(within(details).getByText(metric)).toBeTruthy()
    expect(within(details).getByText(text)).toBeTruthy()
    expect(JSON.stringify(report)).not.toContain(text)
  }
  expect(details.querySelector('b')).toBeNull()
  const earlier = { ...report, version: 2, snapshot: { ...report.snapshot, version: 2 } }
  ui.rerender(<ReportEvidence {...props} report={earlier} code="R-1" />)
  expect(screen.queryByRole('region', { name: '假设原文' })).toBeNull()
  await screen.findByRole('alert')
  expect(citation).toHaveBeenLastCalledWith(report.reportId, 2, 'R-1', expect.anything())
  for (const { text } of hypotheses) expect(document.body.textContent).not.toContain(text)
  ui.rerender(<ReportEvidence {...props} report={report} code="R-1" />)
  await screen.findByRole('region', { name: '假设原文' })
  act(() => owner.abort())
  expect(screen.queryByRole('dialog')).toBeNull()
  for (const { text } of hypotheses) expect(document.body.textContent).not.toContain(text)
  expect(previewCitation).not.toHaveBeenCalled()
})

test('测量保留所属记录版、显式零及未检出，切换到分析时仅展示选定版', async () => {
  const { props, citation } = setup()
  citation.mockResolvedValueOnce(measurement).mockResolvedValueOnce(analysis)
    .mockResolvedValueOnce({ kind: 'analysis', code: 'A-2', version: 3, selectedVersion: null })
  const ui = render(<ReportEvidence {...props} code="M-1" />)
  const readings = within(screen.getByRole('dialog', { name: '简报依据 M-1 · 第 1 版' }))
  await readings.findByText('对应记录第 6 版')
  expect(readings.getAllByRole('listitem').map(item => item.textContent?.replace(/\s+/g, ' ')))
    .toEqual(['质量变化 · 3 h 0.00 mg', '残留物 未检出'])

  ui.rerender(<ReportEvidence {...props} code="A-1" />)
  const selected = screen.getByRole('dialog', { name: '简报依据 A-1 · 第 5 版 · 分析第 2 版' })
  await within(selected).findByText(analysis.body)
  expect(selected.textContent).toContain('复核计算')
  expect(selected.textContent).toContain('3.20 cm²')
  expect(selected.textContent).not.toContain('回传读数')

  ui.rerender(<ReportEvidence {...props} code="A-2" />)
  const dialog = screen.getByRole('dialog', { name: '简报依据 A-2 · 第 3 版' })
  await within(dialog).findByText('数据截止时尚未选定分析版本。')
  expect(dialog.textContent).not.toContain(analysis.body)
  expect(dialog.textContent).not.toContain('复核计算')
  expect(dialog.querySelector('li')).toBeNull()
  expect(citation.mock.calls.map(([id, version, code]) => [id, version, code])).toEqual(
    ['M-1', 'A-1', 'A-2'].map(code => [props.report.reportId, 3, code]))
})

const mismatches: ReportCitation[] = [
  { ...record, version: 8 },
  { ...analysis, selectedVersion: 3 },
  { ...analysis, code: 'A-2', version: 3, selectedVersion: 1 },
]
test.each(mismatches)('拒绝与 $code 固定版本或采纳决定不符的回包', async result => {
  const { props, citation } = setup()
  citation.mockResolvedValueOnce(result)
  render(<ReportEvidence {...props} code={result.code} />)
  expect((await screen.findByRole('alert')).textContent).toContain('无法核对此版依据')
  expect(document.body.textContent).not.toContain(record.body)
  expect(document.body.textContent).not.toContain(analysis.body)
  expect(document.body.textContent).not.toContain('3.20 cm²')
})

test('相同引文号和版次也不能串号，旧请求撤销且迟到内容不替换当前原文', async () => {
  const a = setup(), b = setup()
  let finish!: (value: ReportCitation) => void
  a.citation.mockImplementationOnce(() => new Promise<ReportCitation>(resolve => { finish = resolve }))
  b.citation.mockResolvedValueOnce({ ...record, body: '乙组原文', fields: [], sections: {} })
  const ui = render(<ReportEvidence {...a.props} code="R-1" />)
  expect(screen.getByRole('status').textContent).toContain('正在读取')
  const request = a.citation.mock.calls[0]![3]
  ui.rerender(<ReportEvidence {...b.props} code="R-1" />)
  expect(request.aborted).toBe(true)
  await screen.findByText('乙组原文')
  await act(async () => { finish(record) })
  expect(screen.getByText('乙组原文')).toBeTruthy()
  expect(document.body.textContent).not.toContain(record.body)
  act(() => b.owner.abort())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.body.textContent).not.toContain('乙组原文')
})
