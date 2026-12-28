import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { renderReport, renderSavedReport } from '../report/index.ts'
import { renderReportCsv, renderReportMarkdown, renderSavedMarkdown } from './index.ts'

const report: SavedReport = {
  reportId: randomUUID(), version: 4, restores: 2,
  body: '2026 年复核，保留 −1.40 V，见 R-1。\n# <script>标签</script>\n[图片](https://invalid.example)',
  snapshot: {
    version: 4, asOf: '2026-12-24T12:10:20.000Z', title: '简报', selection: '手选合成记录',
    citations: [{ code: 'R-1', version: 3, label: '实验' }], comparisons: [],
    statements: [{ kind: 'executed', text: '已执行一组', refs: ['R-1'] }],
  },
}

test('saved prose is escaped once and kept separate from facts and private identifiers', () => {
  const html = renderSavedReport(report)
  const md = renderSavedMarkdown(report)
  for (const output of [html, md]) {
    expect(output).toContain('手写正文')
    expect(output).toContain('复核，保留 −1.40 V，见 R-1')
    expect(output).toContain('已执行一组')
    expect(output).toContain('第 4 版')
    expect(output).toContain(report.snapshot.asOf)
    expect(output).not.toContain(report.reportId)
    expect(output).not.toContain('<script>')
    expect(output).toContain('&lt;script&gt;标签&lt;/script&gt;')
  }
  expect(md).not.toContain('[图片](https://')
  for (const structured of [renderReportMarkdown, renderReport, renderReportCsv]) {
    const output = structured(report.snapshot)
    expect(output).not.toContain('复核')
    expect(output).not.toContain('手写正文')
    expect(output).toContain(report.snapshot.asOf)
  }
})

test('mismatched version, impossible restore and a draft disguised as v1 never print', () => {
  for (const invalid of [
    { ...report, version: 5 },
    { ...report, restores: 3 },
    { ...report, restores: null, version: 1, snapshot: { ...report.snapshot, version: 1 } },
  ]) {
    expect(() => renderSavedReport(invalid)).toThrow('INVALID_REPORT_SNAPSHOT')
    expect(() => renderSavedMarkdown(invalid)).toThrow('INVALID_REPORT_SNAPSHOT')
  }
})
