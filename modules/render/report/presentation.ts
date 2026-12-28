import type { ReportResult, ReportSnapshot } from '../../../contracts/report.ts'

export type ReportGroup = ReportSnapshot['comparisons'][number]
export type ReportCitation = ReportSnapshot['citations'][number]
type Statement = ReportSnapshot['statements'][number]

export const states = {
  quantified: '已定量', unrecorded: '未记录', pending: '待检测', received: '已收数据待分析',
  failed: '检测失败', not_detected: '未检出', below_loq: '低于定量限', excluded: '已排除',
} as const satisfies Record<ReportResult['state'], string>

const headings = {
  executed: '已执行', exception: '异常', pending: '待测', gap: '缺项',
  conclusion: '结论', hypothesis: '假设', next: '下一步',
} as const satisfies Record<Statement['kind'], string>

export function statementSections(statements: readonly Statement[]) {
  return (Object.keys(headings) as Statement['kind'][]).map(kind => ({
    kind, title: headings[kind], items: statements.filter(item => item.kind === kind),
  })).filter(section => section.items.length)
}

export function citationVersion(source: ReportCitation) {
  return '第 ' + source.version + ' 版' +
    (source.analysisVersion === undefined ? '' : ' · 分析第 ' + source.analysisVersion + ' 版')
}

// The server already chose the context, display unit and eligible values.
// Nothing here interprets a note or an original expression as a number.
export function describeResult(result: ReportResult, unit?: string) {
  if (result.state === 'quantified') {
    return {
      main: String(result.value) + (unit ? ' ' + unit : ''),
      detail: result.role === 'actual' ? '已确认 · 实际条件' : '已确认 · 定量结果',
      original: result.original,
    }
  }
  return result.state === 'excluded'
    ? { main: states.excluded, detail: result.reason, original: result.original }
    : { main: states[result.state], detail: result.note, original: undefined }
}

export const insufficient = '没有可比较的结果，现有依据不足。'
