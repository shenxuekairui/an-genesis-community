import { disputedExclusion, type ReportResult } from '../../../../contracts/report.ts'
import { states, type ReportGroup } from '../../../../modules/render/report/presentation.ts'

export const filters = { all: '全部状态', ...states, disputed: '争议待裁决', zero: '确认零值' }
export type ReportFilter = keyof typeof filters
export type ComparisonState = Readonly<{ filter: ReportFilter, showCommon: boolean, page: number }>
const pageSize = 20

// Collapse repeated actual conditions only within a single approved group.
// Never combine groups or infer a conversion, a role, or a missing value.
function commonCondition({ rows }: ReportGroup) {
  const first = rows[0]
  if (!first || first.result.state !== 'quantified' || first.result.role !== 'actual') return false
  const value = first.result.value
  return rows.some(row => row.subject !== first.subject) &&
    rows.every(({ result }) => result.state === 'quantified' && result.role === 'actual' && result.value === value)
}

function matches(result: ReportResult, filter: ReportFilter) {
  if (filter === 'disputed') return result.state === 'excluded' && result.reason === disputedExclusion
  if (filter === 'zero') return result.state === 'quantified' && result.value === 0
  return filter === 'all' || result.state === filter
}

export function comparisonPage(groups: readonly ReportGroup[], state: ComparisonState) {
  const entries = groups.map((group, index) => ({ group, index, common: commonCondition(group) }))
  const common = entries.filter(entry => entry.common)
  const differences = entries.filter(entry => !entry.common)
  const differenceRows = differences.reduce((n, entry) => n + entry.group.rows.length, 0)
  const firstCommonPage = Math.floor(differenceRows / pageSize) + 1
  // A status search covers *all* original groups, regardless of disclosure.
  const visible = state.showCommon || state.filter !== 'all' ? differences.concat(common) : differences
  const filtered = visible.map(entry => ({
    ...entry, rows: state.filter === 'all' ? entry.group.rows : entry.group.rows.filter(row => matches(row.result, state.filter)),
  }))
  const total = filtered.reduce((n, entry) => n + entry.rows.length, 0)
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const page = Number.isInteger(state.page) ? Math.max(1, Math.min(pages, state.page)) : 1
  const start = (page - 1) * pageSize
  let offset = 0
  const sections = filtered.flatMap(({ rows, ...entry }) => {
    const part = rows.slice(Math.max(0, start - offset), Math.max(0, start + pageSize - offset))
    offset += rows.length
    return part.length ? [{ ...entry, rows: part }] : []
  })
  return { page, pages, sections, hasCommon: common.length > 0, firstCommonPage }
}
