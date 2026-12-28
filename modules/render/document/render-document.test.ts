import { expect, test } from 'vitest'
import type { ReportResult, ReportSnapshot } from '../../../contracts/report.ts'
import { parseTable } from '../../ingest/index.ts'
import { renderReportCsv, renderReportMarkdown } from './index.ts'

const snapshot: ReportSnapshot = {
  title: '电解组会简报', version: 3, selection: '三组实验与次日回传', asOf: '2026-12-24T12:00:00.157Z',
  citations: [
    { code: 'R-1', label: '同名依据', version: 2 },
    { code: 'A-2', label: '同名依据', version: 7, analysisVersion: 3 },
  ],
  statements: [
    { kind: 'executed', text: '三次电解，一次回传。', refs: ['R-1', 'A-2'] },
    { kind: 'exception', text: '参比缺失。', refs: ['R-1'] },
    { kind: 'hypothesis', text: '可能与搅拌有关。', refs: ['R-1'] },
    { kind: 'pending', text: '复测。', refs: [] },
    { kind: 'gap', text: '没有已确认的产率。', refs: [] },
    { kind: 'next', text: '核对来源。', refs: ['A-2'] },
  ],
  comparisons: [
    { metric: '电位', context: 'Ag/AgCl', unit: 'V', rows: [
      { subject: '甲', refs: ['R-1'], result: { state: 'quantified', value: -1.4, original: '-1.40 V',
        role: 'actual', decision: 'confirmed', disputed: false } },
      { subject: '乙', refs: ['A-2'], result: { state: 'quantified', value: 0, original: '0.00 V',
        role: 'result', decision: 'confirmed', disputed: false } },
    ] },
    { metric: '电位', context: '参比未知', unit: 'V', rows: [
      { subject: '丙', refs: ['R-1', 'A-2'], result: { state: 'excluded', original: '−1.50 V', reason: '争议尚未裁决' } },
    ] },
  ],
}

const read = (input: ReportSnapshot) => {
  const parsed = parseTable(renderReportCsv(input), 'csv')
  expect(parsed.issues.filter(issue => issue.severity === 'error')).toEqual([])
  return parsed.rows.map(row => Object.fromEntries(row.map((cell, i) => [parsed.columns[i]!.text, cell.text])))
}

test('one cutoff and all cited versions appear in both formats, without drawing conclusions', () => {
  const original = structuredClone(snapshot)
  const md = renderReportMarkdown(snapshot)
  expect(md).toContain('# 电解组会简报')
  expect(md).toContain('简报第 3 版 · 数据截止 ' + snapshot.asOf)
  expect(md).toContain('选用范围　' + snapshot.selection)
  expect(md).toContain('三次电解，一次回传。　（依据 R-1、A-2）')
  expect(md).toContain('- R-1 · 同名依据 · 第 2 版')
  expect(md).toContain('- A-2 · 同名依据 · 第 7 版 · 分析第 3 版')
  const sections = ['已执行', '异常', '待测', '缺项', '假设', '下一步']
  expect(md.match(/^## .+$/gm)).toEqual([...sections, '比较明细', '依据与版本'].map(section => '## ' + section))
  const rows = read(snapshot)
  expect(rows[0]).toMatchObject({ 类型: '简报', 标题: snapshot.title, 简报版本: '3', 数据截止: snapshot.asOf, 选用范围: snapshot.selection })
  const statements = rows.filter(row => row.类型 === '陈述')
  expect(statements.map(row => row.陈述分类)).toEqual(sections)
  expect(statements[0]).toMatchObject({ 陈述内容: '三次电解，一次回传。', 依据编号: 'R-1、A-2' })
  expect(rows.slice(-2)).toMatchObject([
    { 类型: '依据', 依据编号: 'R-1', 依据标签: '同名依据', 来源版本: '2', 分析版本: '' },
    { 类型: '依据', 依据编号: 'A-2', 依据标签: '同名依据', 来源版本: '7', 分析版本: '3' },
  ])
  expect(md + renderReportCsv(snapshot)).not.toMatch(/排名|最佳|因果|结论/)
  expect(snapshot).toStrictEqual(original)
})

test('group boundaries and exclusion reasons survive without promoting disputed values to numbers', () => {
  const md = renderReportMarkdown(snapshot)
  expect(md).toContain('### 第 1 组 · 电位\n\nAg/AgCl · 单位 V')
  expect(md).toContain('### 第 2 组 · 电位\n\n参比未知 · 单位 V')
  expect(md).toContain('| 乙 | 0 V | 已确认 · 定量结果 | 0.00 V | A-2 |')
  expect(md).toContain('| 丙 | 已排除 | 争议尚未裁决 | −1.50 V | R-1、A-2 |')
  expect(read(snapshot).filter(row => row.类型 === '比较')).toMatchObject([
    { 组号: '1', 上下文: 'Ag/AgCl', 对象: '甲', 数值: '-1.4', 单位: 'V', 原始表达: "'-1.40 V", 说明或排除原因: '已确认 · 实际条件' },
    { 组号: '1', 对象: '乙', 数值: '0', 原始表达: '0.00 V', 状态: '已定量', 说明或排除原因: '已确认 · 定量结果' },
    { 组号: '2', 上下文: '参比未知', 对象: '丙', 数值: '', 原始表达: '−1.50 V', 状态: '已排除', 说明或排除原因: '争议尚未裁决', 依据编号: 'R-1、A-2' },
  ])
  expect(renderReportCsv(snapshot)).toContain(',-1.4,')
})

function single(result: ReportResult, text = '依据'): ReportSnapshot {
  return {
    ...snapshot, title: text, selection: text, statements: [{ kind: 'conclusion', text, refs: ['R-1'] }],
    comparisons: [{ metric: text, context: text, unit: text, rows: [{ subject: text, refs: ['R-1'], result }] }],
    citations: [{ code: 'R-1', label: text, version: 1 }],
  }
}

test.each([
  ['unrecorded', '未记录'], ['pending', '待检测'], ['received', '已收数据待分析'],
  ['failed', '检测失败'], ['not_detected', '未检出'], ['below_loq', '低于定量限'],
] as const)('preserves %s and keeps the numeric cell empty', (state, label) => {
  const input = single({ state, note: '仍需核对' })
  expect(read(input)[2]).toMatchObject({ 状态: label, 数值: '', 原始表达: '', 说明或排除原因: '仍需核对' })
  expect(renderReportMarkdown(input)).toContain('| ' + label + ' | 仍需核对 |  | R-1 |')
})

test('uses the G32 text guard even with Unicode prefixes, commas, quotes and newlines', () => {
  const formula = '　＝IF(1,"甲","乙")\r\n🧪'
  const input = single({ state: 'excluded', reason: '@SUM(1,2)', original: '+3' }, formula)
  const literal = "'" + formula
  expect(read(input)).toMatchObject([
    { 标题: literal, 选用范围: literal }, { 陈述内容: literal },
    { 指标: literal, 上下文: literal, 单位: literal, 对象: literal, 原始表达: "'+3", 说明或排除原因: "'@SUM(1,2)" },
    { 依据标签: literal },
  ])
  expect(renderReportCsv(input)).toContain('""甲""')
})

test('Markdown cannot activate embedded HTML, links, images, or extra table and heading syntax', () => {
  const text = '<img src=x> ![x](https://invalid.test) | www.invalid.test mailto:x@y.test\n## 私有标题'
  const md = renderReportMarkdown(single({ state: 'excluded', reason: text, original: text }, text))
  expect(md).toContain('&lt;img src=x&gt;')
  expect(md).toContain('\\|')
  expect(md).not.toMatch(/<img|!\[|\]\(|https?:\/\/|www\.|mailto:|x@y|^## 私有标题/m)
  expect(md.match(/^\| /gm)).toHaveLength(3)
})

test('empty data explains insufficient evidence and returns no invented comparisons or sources', () => {
  const empty = { ...snapshot, comparisons: [], statements: [], citations: [] }
  expect(read(empty).map(row => row.类型)).toEqual(['简报', '比较说明'])
  expect(renderReportMarkdown(empty)).toContain('没有可比较的结果，现有依据不足。')
})

test('unapproved fields, invalid cutoffs, uncited outputs and disputed numeric values are rejected', () => {
  const disputed = { ...snapshot.comparisons[0]!.rows[0]!.result, disputed: true } as unknown as ReportResult
  for (const input of [
    { ...snapshot, draft: 'PRIVATE' }, { ...snapshot, asOf: '2026-02-31T00:00:00Z' },
    { ...snapshot, citations: [] }, { ...snapshot, statements: [], comparisons: [] }, single(disputed),
  ]) {
    for (const render of [renderReportMarkdown, renderReportCsv]) {
      expect(() => render(input)).toThrow(/^INVALID_REPORT_SNAPSHOT$/)
    }
  }
})
