// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { renderReport, type ReportResult } from '../../../../modules/render/report/index.ts'
import { initialReportView, ReportView, type ReportSnapshot } from './index.ts'

afterEach(cleanup)
const refs = ['E-017']
const second = ['E-018']
const condition = (value: number, original: string) => ({
  state: 'quantified', value, original, role: 'actual', decision: 'confirmed', disputed: false,
} as const)
const row = (subject: string, result: ReportResult, codes = refs) => ({ subject, result, refs: codes })
const snapshot: ReportSnapshot = {
  title: '三组电解', version: 3, selection: '组会选取的合成记录', asOf: '2026-12-24T12:00:00Z',
  citations: [
    { code: 'E-017', label: '同名依据', version: 1 },
    { code: 'E-018', label: '同名依据', version: 5, analysisVersion: 2 },
  ],
  comparisons: [
    { metric: '浓度', unit: 'mM', context: '同一物质', rows: [
      row('A', condition(100, '0.1 M')), row('B', condition(100, '100 mM'), second),
    ] },
    { metric: '电位', unit: 'V', context: 'Ag/AgCl', rows: [
      row('A', condition(-1.4, '−1.40 V')), row('B', { state: 'excluded', reason: '争议待裁决', original: '−1.50 V' }, second),
    ] },
    { metric: '电位', context: '参比未知', unit: 'V', rows: [
      row('C', { state: 'excluded', reason: '缺少参比' }),
    ] },
    { metric: '产率', context: '苹果酸', unit: '%', rows: [
      row('A', { state: 'pending' }), row('B', { state: 'received' }, second), row('C', { state: 'unrecorded' }),
    ] },
  ],
  statements: [
    { kind: 'executed', text: '三次电解，一次回传。', refs },
    { kind: 'hypothesis', text: '需验证搅拌条件。', refs: second },
    { kind: 'gap', text: '无已确认产率。', refs: [] },
  ],
}

const button = (name: string) => screen.getByRole('button', { name })
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

test('AC26 starts with differences, preserves submitted contexts and expands common conditions in their own group', () => {
  render(<ReportView snapshot={snapshot} />)
  expect(screen.queryByText('浓度')).toBeNull()
  expect(screen.getByRole('table', { name: /Ag\/AgCl/ }).textContent).toContain('−1.50 V')
  expect(screen.getByRole('table', { name: /参比未知/ }).textContent).toContain('缺少参比')
  fireEvent.click(button('展开共同条件'))
  const tables = screen.getAllByRole('table')
  expect(tables).toHaveLength(4)
  expect(tables.at(-1)?.textContent).toContain('共同条件')
  expect(tables.at(-1)?.textContent).toContain('0.1 M')
  expect(tables.at(-1)?.textContent).toContain('100 mM')
  fireEvent.click(button('收起共同条件'))
  change('按状态筛选', 'quantified')
  expect(screen.getByRole('table', { name: /同一物质/ }).textContent).toContain('0.1 M')
  expect(screen.queryByText('争议待裁决', { selector: 'td span' })).toBeNull()
  change('按状态筛选', 'excluded')
  expect(screen.getByText('争议待裁决', { selector: 'td span' })).toBeTruthy()
  expect(screen.getByText('缺少参比')).toBeTruthy()
  expect(screen.queryByText('浓度')).toBeNull()
})

test('AC27 filters each detection state independently, including zero and excluded text that looks like zero', () => {
  const results: ReportResult[] = [
    { state: 'unrecorded' }, { state: 'pending' }, { state: 'received' }, { state: 'failed' },
    { state: 'not_detected' }, { state: 'below_loq' }, { state: 'excluded', reason: '待裁决', original: '0.00' },
    { ...condition(0, '0.00'), role: 'result' }, condition(2, '2'),
  ]
  const rows = results.map((result, i) => row('记录' + i, result))
  render(<ReportView snapshot={{ ...snapshot, comparisons: [{ metric: '实测', context: '同一批次', rows }] }} />)
  for (const [index, result] of results.slice(0, 7).entries()) {
    change('按状态筛选', result.state)
    expect(screen.getAllByRole('rowheader').map(item => item.textContent)).toEqual(['记录' + index])
    expect(within(screen.getByRole('table')).queryByText('0')).toBeNull()
  }
  change('按状态筛选', 'quantified')
  expect(screen.getAllByRole('rowheader').map(item => item.textContent)).toEqual(['记录7', '记录8'])
  change('按状态筛选', 'zero')
  expect(screen.getByRole('rowheader').textContent).toBe('记录7')
  expect(screen.getByText('0')).toBeTruthy()
  expect(screen.getByRole('table').textContent).toContain('0.00')
})

test('AC27 争议待裁决是已排除的子集，不把未核实读数或原始零算成确认零', () => {
  const rows = [
    row('未裁决', { state: 'excluded', reason: '有争议，待裁决', original: '0.00 %' }),
    row('待读数确认', { state: 'excluded', reason: '读数缺少已确认且无争议的依据', original: '0 %' }),
    row('状态不明', { state: 'excluded', reason: '争议状态未核实', original: '1 %' }),
    row('已核准', { ...condition(0, '0.0 %'), role: 'result' }),
  ]
  const data = { ...snapshot, comparisons: [{ metric: '产率', context: '相同批次', rows }] }
  const frozen = structuredClone(data)
  render(<ReportView snapshot={data} />)
  const subjects = () => screen.getAllByRole('rowheader').map(item => item.textContent)
  expect(screen.getByRole<HTMLOptionElement>('option', { name: '争议待裁决' }).value).toBe('disputed')
  change('按状态筛选', 'disputed')
  expect(subjects()).toEqual(['未裁决'])
  expect(screen.getByRole('table').textContent).toContain('0.00 %')
  expect(screen.getByRole('table').textContent).toContain('有争议，待裁决')
  change('按状态筛选', 'excluded')
  expect(subjects()).toEqual(['未裁决', '待读数确认', '状态不明'])
  change('按状态筛选', 'zero')
  expect(subjects()).toEqual(['已核准'])
  expect(data).toEqual(frozen)
})

test('AC28 controlled draft and filter survive navigation, printing always receives the full frozen snapshot', () => {
  const save = vi.fn(), print = vi.fn(), open = vi.fn()
  const baseline = renderReport(snapshot)
  const original = structuredClone(snapshot)
  function Host() {
    const [body, setBody] = useState('原有简报')
    const [view, setView] = useState(initialReportView)
    const [away, navigate] = useState(false)
    return away ? <button onClick={() => navigate(false)}>返回简报</button> :
      <ReportView snapshot={snapshot} body={body} onBodyChange={setBody} onSave={save} onPrint={print}
        onOpenSource={item => { open(item); navigate(true) }} view={view} onViewChange={setView} />
  }
  render(<Host />)
  fireEvent.click(button('编辑正文'))
  expect(document.activeElement).toBe(screen.getByLabelText('正文草稿'))
  const draft = '<img src=x>\n手写内容 99%'
  change('正文草稿', draft)
  change('按状态筛选', 'received')
  fireEvent.click(button('查看假设'))
  expect(document.activeElement?.textContent).toBe('假设')
  const claim = within(screen.getByRole('region', { name: '假设' }))
  const link = claim.getByRole('button', { name: '查看依据 E-018' })
  fireEvent.click(link)
  expect(document.activeElement?.textContent).toBe('依据与版本')
  expect(screen.getByText('E-018 · 第 5 版 · 分析第 2 版')).toBeTruthy()
  change('切换来源', 'E-017')
  expect(screen.getByText('E-017 · 第 1 版')).toBeTruthy()
  fireEvent.click(button('返回引用处'))
  expect(document.activeElement).toBe(link)
  fireEvent.click(link)
  fireEvent.click(button('打开此版依据'))
  expect(open).toHaveBeenCalledWith(snapshot.citations[1])
  fireEvent.click(button('返回简报'))
  expect(screen.getByRole('rowheader').textContent).toBe('B')
  expect(screen.getByLabelText<HTMLTextAreaElement>('正文草稿').value).toBe(draft)
  expect(screen.getByText('E-018 · 第 5 版 · 分析第 2 版')).toBeTruthy()
  fireEvent.click(button('保存简报版本'))
  expect(save).toHaveBeenCalledWith(draft)
  fireEvent.click(button('打印完整快照'))
  expect(print).toHaveBeenCalledWith(snapshot)
  expect(renderReport(print.mock.calls[0]![0])).toBe(baseline)
  expect(snapshot).toEqual(original)
  expect(document.querySelector('img')).toBeNull()
})

test('empty and invalid snapshots are distinct, and invalid sources never reach the host', () => {
  const empty = { ...snapshot, comparisons: [], statements: [], citations: [] }
  const { rerender } = render(<ReportView snapshot={empty} />)
  expect(screen.getByText(/现有依据不足/)).toBeTruthy()
  expect(screen.queryByLabelText('切换来源')).toBeNull()
  rerender(<ReportView snapshot={{ ...snapshot, citations: [] }} body="不显示" onPrint={vi.fn()} onOpenSource={vi.fn()} />)
  expect(screen.getByRole('alert').textContent).toContain('引用不完整')
  expect(screen.queryByText('不显示')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

test('expanding common conditions reaches their first page and the print snapshot stays unpaged', () => {
  const unit = '微摩尔每升（按初始反应液体积计）· μmol·L⁻¹'.repeat(5)
  const many: ReportSnapshot = { ...snapshot, comparisons: [
    snapshot.comparisons[0]!,
    { metric: '浓度', context: '另一物质', unit, rows: Array.from({ length: 21 }, (_, i) =>
      row('样品 ' + i, condition(i, String(i) + '.00'))) },
  ] }
  const print = vi.fn()
  render(<ReportView snapshot={many} onPrint={print} />)
  expect(screen.getAllByRole('rowheader')).toHaveLength(20)
  expect(screen.getByRole('table').textContent).toContain('0 ' + unit)
  fireEvent.click(button('下一页'))
  expect(screen.getByRole('rowheader').textContent).toBe('样品 20')
  expect(screen.getByRole('table').textContent).toContain('20 ' + unit)
  fireEvent.click(button('上一页'))
  fireEvent.click(button('展开共同条件'))
  expect(screen.getByRole('status').textContent).toContain('第 2 页')
  expect(screen.getAllByRole('rowheader').map(cell => cell.textContent)).toEqual(['样品 20', 'A', 'B'])
  change('按状态筛选', 'zero')
  expect(screen.getByRole('rowheader').textContent).toBe('样品 0')
  change('按状态筛选', 'failed')
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.getByRole('status').textContent).toContain('此状态下没有记录')
  fireEvent.click(button('打印完整快照'))
  const page = new DOMParser().parseFromString(renderReport(print.mock.calls[0]![0]), 'text/html')
  expect(page.querySelectorAll('tbody tr')).toHaveLength(23)
  expect(page.querySelectorAll('thead')[1]?.textContent).toContain(unit)
})

test('stale source selections never fall through to another citation, read-only and busy actions stay closed', () => {
  const open = vi.fn(), save = vi.fn(), print = vi.fn()
  const { rerender } = render(<ReportView snapshot={snapshot} view={{ ...initialReportView, sourceCode: 'F-999' }}
    onOpenSource={open} body="原正文" />)
  expect(screen.getByRole('alert').textContent).toContain('先前选择的来源')
  expect(screen.queryByText('打开此版依据')).toBeNull()
  expect(screen.queryByLabelText('正文草稿')).toBeNull()
  expect(screen.getByText('原正文')).toBeTruthy()
  rerender(<ReportView snapshot={snapshot} busy onOpenSource={open} body="原正文" onBodyChange={vi.fn()}
    onSave={save} onPrint={print} />)
  for (const action of ['打开此版依据', '保存简报版本', '打印完整快照']) fireEvent.click(button(action))
  expect(screen.getByLabelText<HTMLTextAreaElement>('正文草稿').disabled).toBe(true)
  for (const callback of [open, save, print]) expect(callback).not.toHaveBeenCalled()
})
