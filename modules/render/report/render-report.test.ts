// @vitest-environment jsdom
import { expect, test } from 'vitest'
import { INVALID_REPORT_SNAPSHOT_ERROR, renderReport, type ReportResult, type ReportSnapshot } from './index.ts'

const refs = ['E-017']
const fact = { state: 'quantified', role: 'result', decision: 'confirmed', disputed: false,
  value: 0, original: '0.00 mM' } as const
const summary: ReportSnapshot = {
  title: '苹果酸电解组会', version: 3, asOf: '2026-12-24T09:30:00.000Z', selection: '三组电解及次日回传',
  citations: [{ code: 'E-017', label: '合成纸本', version: 3 },
    { code: 'D-01', label: '组会讨论', version: 2 },
    { code: 'F-01', label: '次日回传', version: 1, analysisVersion: 2 }],
  statements: [
    { kind: 'executed', text: '三次电解，一次回传。', refs: ['E-017', 'F-01'] },
    { kind: 'hypothesis', text: '搅拌条件是否需要调整？', refs: ['D-01'] },
    { kind: 'gap', text: '无已确认产率。', refs: [] },
    { kind: 'next', text: '补齐定量记录。', refs: [] },
  ],
  comparisons: [{ metric: '产率', unit: '%', context: '苹果酸', rows: [
    { subject: 'A', refs, result: { state: 'pending' } },
    { subject: 'B', refs: ['F-01'], result: { state: 'received', note: '等待定量' } },
    { subject: 'C', refs, result: { state: 'pending' } },
  ] }],
}
const parse = (snapshot: ReportSnapshot) => new DOMParser().parseFromString(renderReport(snapshot), 'text/html')
const report = (...results: ReportResult[]): ReportSnapshot => ({
  ...summary, citations: summary.citations.slice(0, 1), statements: [],
  comparisons: [{ metric: '浓度', unit: 'mM', context: '相同溶剂',
    rows: results.map((result, i) => ({ subject: '样品 ' + i, refs, result })) }],
})

test('AC28 prints only supplied statements, grouping hypotheses and gaps apart from conclusions', () => {
  const page = parse(summary)
  const plain = page.body.textContent!
  for (const text of [summary.title, summary.selection, summary.asOf, '简报第 3 版', '三次电解，一次回传。',
    '次日回传 · 第 1 版 · 分析第 2 版', '无已确认产率。', '待检测', '已收数据待分析', '等待定量']) {
    expect(plain).toContain(text)
  }
  expect(plain).not.toMatch(/排名|最佳|因果|结论|0 %/)
  expect(Array.from(page.querySelectorAll('h2'), h => h.textContent)).toEqual(
    ['已执行', '缺项', '假设', '下一步', '比较明细', '依据与版本'])
  expect(page.querySelectorAll('tbody tr')).toHaveLength(3)
  for (const a of page.links) expect(page.getElementById(a.hash.slice(1))).toBeTruthy()
  expect(page.querySelector<HTMLAnchorElement>('li a')?.hash).toBe('#ref-E-017')
  expect(page.querySelector<HTMLAnchorElement>('tbody tr:nth-child(2) a')?.hash).toBe('#ref-F-01')
})

test('AC26–27 keeps explicit zero, all missing states, exclusion reasons and the original expression', () => {
  const page = parse(report(fact, { ...fact, original: '0.1 M', value: 100 }, { state: 'unrecorded' },
    { state: 'pending' }, { state: 'received' }, { state: 'failed' }, { state: 'not_detected' },
    { state: 'below_loq' }, { state: 'excluded', original: '−1.50 V', reason: '参比未知，尚有争议' }))
  expect(Array.from(page.querySelectorAll('td strong'), el => el.textContent)).toEqual(
    ['0 mM', '100 mM', '未记录', '待检测', '已收数据待分析', '检测失败', '未检出', '低于定量限', '已排除'])
  for (const text of ['原始表达　0.00 mM', '原始表达　0.1 M', '原始表达　−1.50 V', '参比未知，尚有争议']) {
    expect(page.body.textContent).toContain(text)
  }
})

test('only closed, cited snapshots can be printed and empty evidence stays empty', () => {
  const empty = { ...summary, citations: [], statements: [], comparisons: [] }
  expect(parse(empty).body.textContent).toContain('现有依据不足')
  for (const invalid of [{ ...summary, citations: [] }, { ...summary, draft: '不应出现' },
    report({ ...fact, disputed: true } as unknown as ReportResult)]) {
    expect(() => renderReport(invalid)).toThrow(INVALID_REPORT_SNAPSHOT_ERROR)
  }
})

test('free text cannot create markup, load resources, or change local citations in standalone HTML', () => {
  const text = '</title></style><script>alert(1)</script><img src="//invalid"><a href="x">&\'\n下一行'
  const snapshot = {
    ...report({ ...fact, original: text }, { state: 'excluded', reason: text }), title: text, selection: text,
    citations: [{ code: 'E-017', version: 1, label: text }], statements: [{ kind: 'gap', refs, text } as const],
  }
  const page = parse(snapshot)
  expect(page.querySelector('script, img, link, [src], iframe, object, form, [href]:not([href^="#ref-"])')).toBeNull()
  expect(page.querySelector('meta[http-equiv]')?.getAttribute('content')).toContain("default-src 'none'")
  expect(page.querySelector('h1')?.textContent).toBe(text)
  expect(page.querySelector('td')?.textContent).toContain(text)
  expect(page.getElementById('ref-E-017')?.textContent).toContain(text)
  expect(renderReport(snapshot)).toBe(renderReport(structuredClone(snapshot)))
})
