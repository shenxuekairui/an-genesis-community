import {
  DEFAULT_TABLE_PARSE_LIMITS, detectForbiddenTextReason, normalizeHeaderKey, type ParsedTable, type RowIntentImportPlan,
} from '../../../modules/ingest/index.ts'
import { computeCommonBatchPreview, rowExceptionKey } from '../views/batch/batch-state.ts'
import type { BatchCommitPayload } from '../views/batch/types.ts'

// Absent = inherit. An empty exception keeps the source. Only null explicitly clears.
export type Overrides = ReadonlyMap<string, string | null>
export type Conditions = { common: Overrides, exceptions: Overrides }
export type ConditionDraft = {
  draft: Conditions, applied: Conditions, previous?: Conditions, revision: number,
}
export const bodyColumn = '合并后的运行正文'
export function beginConditions(): ConditionDraft {
  const empty: Conditions = { common: new Map(), exceptions: new Map() }
  return { draft: empty, applied: empty, revision: 0 }
}

type Cell = { value: string, clear: boolean, exception: boolean, changed: boolean }
export function conditionCells(parsed: ParsedTable, plan: RowIntentImportPlan, conditions: Conditions) {
  const { common, exceptions } = conditions
  const headers = parsed.columns.map(col => normalizeHeaderKey(col.text))
  const values = Object.fromEntries([...common].map(([key, value]) => [key, value ?? '']))
  const clears = new Set([...common].flatMap(([key, value]) => value === null ? [key] : []))
  const { preview } = computeCommonBatchPreview(parsed, plan, new Set(), new Set(exceptions.keys()),
    new Set(), headers, values, clears, false)
  const result = new Map<number, Map<string, Cell>>()
  const indexes = new Map(headers.map((header, index) => [header, index]))
  for (const cell of preview.cells) {
    const { rowNumber, header } = cell
    const override = exceptions.get(rowExceptionKey(rowNumber, header))
    const original = parsed.rows[rowNumber - 2]![indexes.get(header)!]!.text
    const exception = override !== undefined
    const clear = exception ? override === null : cell.action === 'clear'
    const value = clear ? '' : exception ? (override?.trim() ? override : original)
      : cell.action === 'set' ? cell.nextValue! : original
    if (!result.has(rowNumber)) result.set(rowNumber, new Map())
    result.get(rowNumber)!.set(header, { value, clear, exception, changed: clear || value !== original })
  }
  return result
}

export function validConditions({ common, exceptions }: Conditions) {
  for (const changes of [common, exceptions]) {
    for (const text of changes.values()) {
      if (text && (detectForbiddenTextReason(text) || [...text].length > DEFAULT_TABLE_PARSE_LIMITS.maxCellCodePoints)) {
        return false
      }
    }
  }
  return true
}

// Explicit user-selected run-body mapping. Preserve the original source rows separately for review.
// Literal values are quoted to distinguish even multiline text and literal “（明确清空）” from the markers.
export function composeRunBodies(source: BatchCommitPayload, parsed: ParsedTable, plan: RowIntentImportPlan,
  conditions: Conditions): BatchCommitPayload {
  if (source.rowKind !== 'run' || !validConditions(conditions) || plan.blockedByTableErrors) throw new Error('INVALID_INPUT')
  const cells = conditionCells(parsed, { ...plan, rows: plan.rows.filter(row => row.selected && row.valid) }, conditions)
  if (source.rows.length !== cells.size) throw new Error('INVALID_INPUT')
  let length = 0
  const rows = source.rows.map(row => {
    const { rowNumber } = row
    const projected = cells.get(rowNumber)
    if (!projected || row.cells.length !== parsed.columns.length || projected.size !== row.cells.length) {
      throw new Error('INVALID_INPUT')
    }
    const text = row.cells.map(({ header }, index) => {
      const cell = projected.get(header)
      const name = parsed.columns[index]!.text
      if (!cell || normalizeHeaderKey(name) !== header) throw new Error('INVALID_INPUT')
      const value = cell.clear ? '（明确清空）' : cell.value === '' ? '（未填写）' : JSON.stringify(cell.value)
      const line = JSON.stringify(name) + '：' + value
      length += line.length
      if (length > 65536) throw new Error('TOO_LARGE')
      return line
    }).join('\n')
    if ([...text].length > DEFAULT_TABLE_PARSE_LIMITS.maxCellCodePoints) throw new Error('TOO_LARGE')
    return { rowNumber, cells: [{ row: rowNumber, column: 1, header: bodyColumn, text, raw: text, value: text,
      isException: [...projected.values()].some(cell => cell.exception), action: 'set' as const }] }
  })
  return { ...source, rows }
}
