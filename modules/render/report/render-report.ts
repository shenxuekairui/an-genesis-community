import { isReportSnapshot, type RenderReport, type ReportSnapshot } from '../../../contracts/report.ts'
import { isSavedReport, type SavedReport } from '../../../contracts/report-history.ts'
import { citationVersion, describeResult, insufficient, statementSections, type ReportGroup } from './presentation.ts'

export const INVALID_REPORT_SNAPSHOT_ERROR = 'INVALID_REPORT_SNAPSHOT'

function escape(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

function references(refs: readonly string[]) {
  return refs.map(code => '<a href="#ref-' + escape(code) + '">[' + escape(code) + ']</a>').join(' ')
}

function table(group: ReportGroup) {
  const unit = group.unit ? ' · 单位 ' + escape(group.unit) : ''
  const rows = group.rows.map(row => {
    const { main, detail, original } = describeResult(row.result, group.unit)
    return '<tr><th scope="row">' + escape(row.subject) + '</th><td><strong>' + escape(main) + '</strong>' +
      (detail ? '<small>' + escape(detail) + '</small>' : '') +
      (original ? '<small>原始表达　' + escape(original) + '</small>' : '') +
      '</td><td>' + references(row.refs) + '</td></tr>'
  })
  // Repeat the context with the column headers if a group crosses a page.
  return '<table><colgroup><col><col class="value"><col></colgroup><thead>' +
    '<tr><th colspan="3"><strong>' + escape(group.metric) + '</strong> · ' + escape(group.context) + unit +
    '</th></tr><tr><th scope="col">对象</th><th scope="col">记录值或状态</th><th scope="col">依据</th></tr>' +
    '</thead><tbody>' + rows.join('') + '</tbody></table>'
}

const styles = `
@page { size: A4; margin: 16mm 15mm 18mm; }
body { color: #183035; font: 11pt/1.6 "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
  margin: 0 auto; max-width: 48rem; padding: 1rem; overflow-wrap: anywhere; }
header { border-bottom: 2px solid #00685d; padding-bottom: .6rem; }
h1, h2, p { margin: 0 0 .35rem; }
h1 { font-size: 19pt; }
h2 { font-size: 14pt; margin-top: 1.2rem; color: #00544b; }
h1, h2, thead { break-after: avoid; }
ul { margin: 0; padding-inline-start: 1.4rem; }
li { margin-block: .35rem; }
li, tr { break-inside: avoid; }
li, th, td, h1, p { white-space: pre-wrap; }
a { color: #1e40af; text-decoration: none; }
small { display: block; font-size: 10pt; color: #394e54; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; margin-block: .8rem; }
.value { width: 50%; }
thead { display: table-header-group; }
th, td { border: 1px solid #9aafaa; padding: .35rem .5rem; text-align: left; vertical-align: top; }
thead th { background: #eff4f2; }
@media print { body { max-width: none; padding: 0; } a { color: inherit; } }
@media screen and (max-width: 480px) { body { padding: .6rem; } th, td { padding: .3rem; } }
`

export const renderReport: RenderReport = snapshot => page(snapshot, '')

export function renderSavedReport(saved: SavedReport) {
  if (!isSavedReport(saved)) throw new TypeError(INVALID_REPORT_SNAPSHOT_ERROR)
  return page(saved.snapshot, saved.body)
}

function page(snapshot: ReportSnapshot, prose: string) {
  if (!isReportSnapshot(snapshot)) throw new TypeError(INVALID_REPORT_SNAPSHOT_ERROR)
  const { title, version, selection, asOf, comparisons, statements, citations } = snapshot
  const sections = statementSections(statements).map(({ title, items }) =>
    '<section><h2>' + title + '</h2><ul>' + items.map(item =>
      '<li>' + escape(item.text) + (item.refs.length ? '　' + references(item.refs) : '') + '</li>'
    ).join('') + '</ul></section>')
  const evidence = citations.map(source => '<li id="ref-' + escape(source.code) + '"><strong>[' +
    escape(source.code) + ']</strong> ' + escape(source.label) + ' · ' + citationVersion(source) + '</li>')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title><style>${styles}</style></head>
<body><main><header><h1>${escape(title)}</h1>
<p>简报第 ${version} 版 · 数据截止 <time>${escape(asOf)}</time></p>
<p>选用范围　${escape(selection)}</p></header>
${prose ? '<section><h2>手写正文</h2><p dir="auto">' + escape(prose) + '</p></section>\n' : ''}${sections.join('\n')}
<section><h2>比较明细</h2>${comparisons.length ? comparisons.map(table).join('\n') : '<p>' + insufficient + '</p>'}</section>
${evidence.length ? '<section><h2>依据与版本</h2><ul>' + evidence.join('') + '</ul></section>' : ''}
</main></body></html>`
}
