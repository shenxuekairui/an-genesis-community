import { isReportSnapshot, type ReportSnapshot } from '../../../contracts/report.ts'
import { isSavedReport, type SavedReport } from '../../../contracts/report-history.ts'
import { renderCsv } from '../csv/index.ts'
import { escapeMarkdownBlock, escapeMarkdownInline as inline } from '../markdown/escape.ts'
import { INVALID_REPORT_SNAPSHOT_ERROR } from '../report/index.ts'
import { citationVersion, describeResult, insufficient, statementSections, states } from '../report/presentation.ts'

// Both formats consume the same approved, closed projection as the print view.
// Draft prose, record details and internal pin IDs have no input channel here.
export function renderReportMarkdown(snapshot: ReportSnapshot): string {
  return markdown(snapshot, '')
}

export function renderSavedMarkdown(report: SavedReport): string {
  if (!isSavedReport(report)) throw new TypeError(INVALID_REPORT_SNAPSHOT_ERROR)
  return markdown(report.snapshot, report.body)
}

function markdown(snapshot: ReportSnapshot, prose: string) {
  if (!isReportSnapshot(snapshot)) throw new TypeError(INVALID_REPORT_SNAPSHOT_ERROR)
  const { title, version, selection, asOf, statements, comparisons, citations } = snapshot
  const lines = [
    '# ' + inline(title), '',
    '简报第 ' + version + ' 版 · 数据截止 ' + asOf, '',
    '选用范围　' + inline(selection),
  ]
  if (prose) lines.push('', '## 手写正文', '', escapeMarkdownBlock(prose))
  for (const section of statementSections(statements)) {
    lines.push('', '## ' + section.title, '')
    for (const item of section.items) {
      const evidence = item.refs.length ? '　（依据 ' + item.refs.join('、') + '）' : ''
      lines.push('- ' + inline(item.text) + evidence)
    }
  }
  lines.push('', '## 比较明细')
  if (!comparisons.length) lines.push('', insufficient)
  for (const [index, group] of comparisons.entries()) {
    lines.push('', '### 第 ' + (index + 1) + ' 组 · ' + inline(group.metric), '',
      inline(group.context) + (group.unit ? ' · 单位 ' + inline(group.unit) : ''), '',
      '| 对象 | 记录值或状态 | 说明或排除原因 | 原始表达 | 依据 |', '| --- | --- | --- | --- | --- |')
    for (const row of group.rows) {
      const { main, detail, original } = describeResult(row.result, group.unit)
      const fields = [row.subject, main, detail ?? '', original ?? '', row.refs.join('、')]
      lines.push('| ' + fields.map(inline).join(' | ') + ' |')
    }
  }
  if (citations.length) lines.push('', '## 依据与版本', '')
  for (const item of citations) lines.push('- ' + item.code + ' · ' + inline(item.label) + ' · ' + citationVersion(item))
  return lines.join('\n') + '\n'
}

// One rectangular CSV. Keep prose, exact source expressions and display labels
// in text columns. A blank numeric cell never carries an inferred reading.
const columns = [
  ['type', '类型', 'text'], ['title', '标题', 'text'], ['version', '简报版本', 'number'],
  ['asOf', '数据截止', 'text'], ['selection', '选用范围', 'text'],
  ['section', '陈述分类', 'text'], ['statement', '陈述内容', 'text'],
  ['group', '组号', 'number'], ['metric', '指标', 'text'], ['context', '上下文', 'text'],
  ['unit', '单位', 'text'], ['subject', '对象', 'text'], ['state', '状态', 'text'],
  ['value', '数值', 'number'], ['original', '原始表达', 'text'], ['detail', '说明或排除原因', 'text'],
  ['refs', '依据编号', 'text'], ['label', '依据标签', 'text'],
  ['sourceVersion', '来源版本', 'number'], ['analysisVersion', '分析版本', 'number'],
] as const

type Row = Partial<Record<typeof columns[number][0], string | number | undefined>>

export function renderReportCsv(snapshot: ReportSnapshot): string {
  if (!isReportSnapshot(snapshot)) throw new TypeError(INVALID_REPORT_SNAPSHOT_ERROR)
  const { title, version, selection, asOf, statements, comparisons, citations } = snapshot
  const rows: Row[] = [{ type: '简报', title, version, asOf, selection }]
  for (const { title, items } of statementSections(statements)) {
    for (const { text, refs } of items) rows.push({
      type: '陈述', section: title, statement: text, refs: refs.length ? refs.join('、') : undefined,
    })
  }
  if (!comparisons.length) rows.push({ type: '比较说明', detail: insufficient })
  for (const [index, group] of comparisons.entries()) {
    for (const { subject, result, refs } of group.rows) {
      const { original, detail } = describeResult(result, group.unit)
      rows.push({
        type: '比较', group: index + 1, metric: group.metric, context: group.context, unit: group.unit, subject,
        state: states[result.state], value: result.state === 'quantified' ? result.value : undefined,
        original, detail, refs: refs.join('、'),
      })
    }
  }
  for (const { code, label, version, analysisVersion } of citations) {
    rows.push({ type: '依据', refs: code, label, sourceVersion: version, analysisVersion })
  }
  return renderCsv({
    columns: columns.map(([, header, kind]) => ({ header, kind })),
    rows: rows.map(row => columns.map(([key]) => row[key] ?? null)),
  })
}
