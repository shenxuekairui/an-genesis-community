import { Check } from '@sinclair/typebox/value'
import {
  rowKind as rowKindSchema,
  type ParsedTable,
  type RowKind,
  type TableCell,
  type TableIssue,
} from '../../contracts/table.ts'
import { normalizeHeaderKey } from './diagnostics.ts'

export type CellEditAction = 'set' | 'keep' | 'clear'

export interface CellEditOperation {
  readonly row: number
  readonly column: number
  readonly header: string
  readonly action: CellEditAction
  readonly value: string | null
  readonly raw: string
  readonly text: string
  readonly blank: boolean
}

export interface CellCoordinate {
  readonly row: number
  readonly column: number
}

export interface PlannedImportRow {
  readonly rowNumber: number
  readonly valid: boolean
  readonly selected: boolean
  readonly errors: readonly TableIssue[]
  readonly warnings: readonly TableIssue[]
  readonly operations: readonly CellEditOperation[]
}

export interface RowIntentCounts {
  readonly totalDataRows: number
  readonly validRows: number
  readonly invalidRows: number
  readonly selectedValidRows: number
  readonly skippedInvalidRows: number
  readonly addedRuns: number
  readonly addedSamples: number
  readonly addedReadings: number
}

export interface RowIntentImportPlan {
  readonly rowKind: RowKind
  readonly blockedByTableErrors: boolean
  readonly tableErrors: readonly TableIssue[]
  readonly rows: readonly PlannedImportRow[]
  readonly validRowNumbers: readonly number[]
  readonly invalidRowNumbers: readonly number[]
  readonly counts: RowIntentCounts
}

export interface RowIntentPlanOptions {
  readonly selectedRowNumbers?: ReadonlySet<number> | readonly number[]
  readonly explicitClears?: ReadonlySet<string> | readonly CellCoordinate[]
}

export interface CommonBatchInputRow {
  readonly rowNumber: number
  readonly values: Readonly<Record<string, string | null>>
  readonly exceptionHeaders?: ReadonlySet<string> | readonly string[]
}

export interface CommonBatchPreviewOptions {
  readonly explicitClearHeaders?: ReadonlySet<string> | readonly string[]
  readonly overrideExceptions?: boolean
}

export interface CommonBatchPreviewRow {
  readonly rowNumber: number
  readonly column: number
  readonly header: string
  readonly previousValue: string | null
  readonly nextValue: string | null
  readonly action: CellEditAction
  readonly preservedException: boolean
}

export interface CommonBatchPreview {
  readonly affectedRowNumbers: readonly number[]
  readonly preservedExceptionRowNumbers: readonly number[]
  readonly cells: readonly CommonBatchPreviewRow[]
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>()

function isReadonlySet<T>(value: unknown): value is ReadonlySet<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'has' in value &&
    typeof (value as { has?: unknown }).has === 'function'
  )
}

function toStringSet(
  input: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> {
  if (input === undefined) {
    return EMPTY_STRING_SET
  }
  return isReadonlySet<string>(input) ? input : new Set(input)
}

function toNumberSet(
  input: ReadonlySet<number> | readonly number[] | undefined,
): ReadonlySet<number> | null {
  if (input === undefined) {
    return null
  }
  return isReadonlySet<number>(input) ? input : new Set(input)
}

function toExplicitClearSet(
  input: ReadonlySet<string> | readonly CellCoordinate[] | undefined,
): ReadonlySet<string> {
  if (input === undefined) {
    return EMPTY_STRING_SET
  }
  if (isReadonlySet<string>(input)) {
    return input
  }
  const result = new Set<string>()
  for (const coord of input) {
    result.add(cellCoordKey(coord.row, coord.column))
  }
  return result
}

export function cellCoordKey(row: number, column: number): string {
  return `${row}:${column}`
}

/**
 * Classifies a parsed cell edit without mutating the cell or conflating blank
 * cells with explicit clearing.
 */
export function classifyCellEdit(
  cell: TableCell,
  row: number,
  column: number,
  header: string,
  explicitClear = false,
): CellEditOperation {
  if (explicitClear === true) {
    return {
      row,
      column,
      header,
      action: 'clear',
      value: null,
      raw: cell.raw,
      text: cell.text,
      blank: cell.blank,
    }
  }
  if (cell.blank) {
    return {
      row,
      column,
      header,
      action: 'keep',
      value: null,
      raw: cell.raw,
      text: cell.text,
      blank: true,
    }
  }
  return {
    row,
    column,
    header,
    action: 'set',
    value: cell.text,
    raw: cell.raw,
    text: cell.text,
    blank: false,
  }
}

/**
 * Pure row-intent planning helper. Never mutates `ParsedTable` and never adds
 * `rowKind` or `clear` properties onto `ParsedTable` or `TableCell`.
 */
export function planRowIntentImport(
  table: ParsedTable,
  kind: RowKind,
  options?: RowIntentPlanOptions,
): RowIntentImportPlan {
  if (!Check(rowKindSchema, kind)) {
    throw new RangeError('Unsupported row kind')
  }

  const selectedSet = toNumberSet(options?.selectedRowNumbers)
  const explicitClearSet = toExplicitClearSet(options?.explicitClears)

  const tableErrors: TableIssue[] = []
  const rowErrorsByRow = new Map<number, TableIssue[]>()
  const rowWarningsByRow = new Map<number, TableIssue[]>()

  for (const issue of table.issues) {
    if (
      issue.severity === 'error' &&
      (issue.row === 1 || issue.code === 'empty' || issue.code === 'limit')
    ) {
      tableErrors.push(issue)
    }

    if (issue.row >= 2) {
      if (issue.severity === 'error') {
        const list = rowErrorsByRow.get(issue.row)
        if (list !== undefined) {
          list.push(issue)
        } else {
          rowErrorsByRow.set(issue.row, [issue])
        }
      } else {
        const list = rowWarningsByRow.get(issue.row)
        if (list !== undefined) {
          list.push(issue)
        } else {
          rowWarningsByRow.set(issue.row, [issue])
        }
      }
    }
  }

  const blockedByTableErrors = table.columns.length === 0 || tableErrors.length > 0
  const normalizedHeaders: readonly string[] = table.columns.map((col) =>
    normalizeHeaderKey(col.text),
  )

  const plannedRows: PlannedImportRow[] = []
  const validRowNumbers: number[] = []
  const invalidRowNumbers: number[] = []
  let selectedValidRows = 0
  let skippedInvalidRows = 0

  for (let idx = 0; idx < table.rows.length; idx += 1) {
    const row = table.rows[idx]
    if (row === undefined) {
      continue
    }
    const rowNumber = idx + 2
    const errors = rowErrorsByRow.get(rowNumber) ?? []
    const warnings = rowWarningsByRow.get(rowNumber) ?? []
    const valid = !blockedByTableErrors && errors.length === 0
    const requested = selectedSet === null || selectedSet.has(rowNumber)
    const selected = valid && requested

    if (valid) {
      validRowNumbers.push(rowNumber)
    } else {
      invalidRowNumbers.push(rowNumber)
      if (requested) {
        skippedInvalidRows += 1
      }
    }
    if (selected) {
      selectedValidRows += 1
    }

    const operations: CellEditOperation[] = []
    for (let colIdx = 0; colIdx < row.length; colIdx += 1) {
      const cell = row[colIdx]
      if (cell === undefined) {
        continue
      }
      const colNumber = colIdx + 1
      const header = normalizedHeaders[colIdx] ?? ''
      const explicitClear =
        explicitClearSet.size > 0 && explicitClearSet.has(cellCoordKey(rowNumber, colNumber))
      operations.push(classifyCellEdit(cell, rowNumber, colNumber, header, explicitClear))
    }

    plannedRows.push({
      rowNumber,
      valid,
      selected,
      errors,
      warnings,
      operations,
    })
  }

  let addedRuns = 0
  let addedSamples = 0
  let addedReadings = 0

  if (kind === 'run') {
    addedRuns = selectedValidRows
  } else if (kind === 'sample') {
    addedSamples = selectedValidRows
  } else {
    addedRuns = selectedValidRows > 0 ? 1 : 0
    addedReadings = selectedValidRows
  }

  return {
    rowKind: kind,
    blockedByTableErrors,
    tableErrors,
    rows: plannedRows,
    validRowNumbers,
    invalidRowNumbers,
    counts: {
      totalDataRows: plannedRows.length,
      validRows: validRowNumbers.length,
      invalidRows: invalidRowNumbers.length,
      selectedValidRows,
      skippedInvalidRows,
      addedRuns,
      addedSamples,
      addedReadings,
    },
  }
}

/**
 * Pure AC11/R08 preview helper for batch common-value edits:
 * - Applies non-blank `commonValues` across rows
 * - Preserves per-row `exceptionHeaders` unless `overrideExceptions === true`
 * - Treats blank strings / null / undefined in `commonValues` as `'keep'` (NEVER `'clear'`)
 * - Only headers listed in `explicitClearHeaders` produce `'clear'` (`nextValue: null`)
 */
export function previewCommonValueBatch(
  rows: readonly CommonBatchInputRow[],
  commonValues: Readonly<Record<string, string | null | undefined>>,
  options?: CommonBatchPreviewOptions,
): CommonBatchPreview {
  const clearHeaderSet = new Set<string>()
  for (const rawHeader of toStringSet(options?.explicitClearHeaders)) {
    clearHeaderSet.add(normalizeHeaderKey(rawHeader))
  }
  const overrideExceptions = options?.overrideExceptions === true

  const commonValueByKey = new Map<string, string | null | undefined>()
  const targetHeaders: string[] = []
  const seenTargetHeaders = new Set<string>()
  for (const rawKey of Object.keys(commonValues)) {
    const key = normalizeHeaderKey(rawKey)
    if (commonValueByKey.has(key)) {
      throw new RangeError('previewCommonValueBatch: duplicate normalized header key in commonValues')
    }
    commonValueByKey.set(key, commonValues[rawKey])
    seenTargetHeaders.add(key)
    targetHeaders.push(key)
  }
  for (const key of clearHeaderSet) {
    if (!seenTargetHeaders.has(key)) {
      seenTargetHeaders.add(key)
      targetHeaders.push(key)
    }
  }

  const affectedRowNumbers: number[] = []
  const preservedExceptionRowNumbers: number[] = []
  const cells: CommonBatchPreviewRow[] = []

  for (const row of rows) {
    const exceptionSet = new Set<string>()
    for (const rawException of toStringSet(row.exceptionHeaders)) {
      exceptionSet.add(normalizeHeaderKey(rawException))
    }
    const rowValuesByKey = new Map<string, string | null>()
    for (const rawKey of Object.keys(row.values)) {
      const key = normalizeHeaderKey(rawKey)
      if (rowValuesByKey.has(key)) {
        throw new RangeError(
          `previewCommonValueBatch: duplicate normalized header key in row ${row.rowNumber} values`,
        )
      }
      rowValuesByKey.set(key, row.values[rawKey] ?? null)
    }

    let rowAffected = false
    let rowPreservedException = false

    for (let colIdx = 0; colIdx < targetHeaders.length; colIdx += 1) {
      const header = targetHeaders[colIdx]
      if (header === undefined) {
        continue
      }
      const column = colIdx + 1
      const previousValue = rowValuesByKey.get(header) ?? null
      const isExplicitClear = clearHeaderSet.has(header)
      const incoming = commonValueByKey.get(header)
      const hasNonBlankIncoming = typeof incoming === 'string' && incoming.trim() !== ''
      const isException = exceptionSet.has(header)

      if ((isExplicitClear || hasNonBlankIncoming) && isException && !overrideExceptions) {
        rowPreservedException = true
        cells.push({
          rowNumber: row.rowNumber,
          column,
          header,
          previousValue,
          nextValue: previousValue,
          action: 'keep',
          preservedException: true,
        })
        continue
      }

      if (isExplicitClear) {
        if (previousValue !== null) {
          rowAffected = true
        }
        cells.push({
          rowNumber: row.rowNumber,
          column,
          header,
          previousValue,
          nextValue: null,
          action: 'clear',
          preservedException: false,
        })
      } else if (hasNonBlankIncoming) {
        if (previousValue !== incoming) {
          rowAffected = true
        }
        cells.push({
          rowNumber: row.rowNumber,
          column,
          header,
          previousValue,
          nextValue: incoming,
          action: 'set',
          preservedException: false,
        })
      } else {
        cells.push({
          rowNumber: row.rowNumber,
          column,
          header,
          previousValue,
          nextValue: previousValue,
          action: 'keep',
          preservedException: false,
        })
      }
    }

    if (rowAffected) {
      affectedRowNumbers.push(row.rowNumber)
    }
    if (rowPreservedException) {
      preservedExceptionRowNumbers.push(row.rowNumber)
    }
  }

  return {
    affectedRowNumbers,
    preservedExceptionRowNumbers,
    cells,
  }
}
