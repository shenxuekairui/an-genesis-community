import type { ParseTable, ParsedTable, TableFormat, TableIssue } from '../../contracts/table.ts'
import { scanDelimitedTable, type ScanTableResult } from './csv-tsv.ts'
import {
  createTableIssue,
  detectForbiddenTextReason,
  formatColumnCountMessage,
  formatDuplicateHeaderMessage,
  formatEmptyMessage,
  formatFormulaLikeMessage,
  formatInvalidTextMessage,
  formatLimitMessage,
  formatMissingHeaderMessage,
  isFormulaLikeText,
  normalizeHeaderKey,
  type LimitKind,
} from './diagnostics.ts'
import {
  checkUtf8BytesAndCodePoints,
  resolveParseLimits,
  stepCodePoint,
  type TableParseLimits,
} from './limits.ts'
import { scanMarkdownTable } from './markdown.ts'

export interface ParseTableOptions {
  readonly limits?: Partial<TableParseLimits>
}

const SPACE_SEPARATOR_RE = /^\p{Zs}$/u

const ISSUE_CODE_RANK: Readonly<Record<TableIssue['code'], number>> = {
  empty: 0,
  limit: 1,
  'invalid-separator': 2,
  'invalid-quote': 3,
  'column-count': 4,
  'missing-header': 5,
  'duplicate-header': 6,
  'invalid-text': 7,
  'formula-like': 8,
}

function createLimitTable(kind: LimitKind): ParsedTable {
  return {
    columns: [],
    rows: [],
    issues: [createTableIssue(1, 1, 'limit', 'error', formatLimitMessage(kind))],
  }
}

function isSupportedFormat(format: unknown): format is TableFormat {
  return format === 'csv' || format === 'tsv' || format === 'markdown'
}

/**
 * Checks whether the input contains only optional leading UTF-8 BOM and allowed
 * whitespace (` `, `\t`, `\r`, `\n`, `\p{Zs}`). Forbidden control characters
 * like `\x0B` (VT) or `\x0C` (FF) return `false` so they are reported as `invalid-text`.
 * For TSV, a whitespace-only line whose tab delimiter count exceeds `limits.maxColumns`
 * is refused as `'limit'` instead of silently treated as `'empty'`.
 */
function classifyEmptyOrTsvTabLimit(
  text: string,
  format: TableFormat,
  limits: TableParseLimits,
): 'empty' | 'limit-columns' | 'limit-rows' | 'limit-total-cells' | 'non-empty' {
  const len = text.length
  let pos = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0
  let lineTabs = 0
  let tsvTabLines = 0
  let tsvTotalCells = 0
  while (pos < len) {
    const code = text.charCodeAt(pos)
    if (code === 0x09) {
      if (format === 'tsv') {
        if (lineTabs === 0) {
          tsvTabLines += 1
          if (tsvTabLines > limits.maxRows + 1) {
            return 'limit-rows'
          }
          tsvTotalCells += 2
        } else {
          tsvTotalCells += 1
        }
        lineTabs += 1
        if (lineTabs >= limits.maxColumns) {
          return 'limit-columns'
        }
        if (tsvTotalCells > limits.maxTotalCells) {
          return 'limit-total-cells'
        }
      }
      pos += 1
      continue
    }
    if (code === 0x0d || code === 0x0a) {
      lineTabs = 0
      pos += 1
      continue
    }
    if (code === 0x20 || code === 0xa0) {
      pos += 1
      continue
    }
    if (code < 0x1680) {
      return 'non-empty'
    }
    const step = stepCodePoint(text, pos)
    const ch = step === 1 ? (text[pos] ?? '') : text.slice(pos, pos + step)
    if (SPACE_SEPARATOR_RE.test(ch)) {
      pos += step
      continue
    }
    return 'non-empty'
  }
  return 'empty'
}

function compareIssues(a: TableIssue, b: TableIssue): number {
  if (a.row !== b.row) {
    return a.row - b.row
  }
  if (a.column !== b.column) {
    return a.column - b.column
  }
  if (a.severity !== b.severity) {
    return a.severity === 'error' ? -1 : 1
  }
  return ISSUE_CODE_RANK[a.code] - ISSUE_CODE_RANK[b.code]
}

export function parseTableWithOptions(
  text: string,
  format: TableFormat,
  options?: ParseTableOptions,
): ParsedTable {
  if (!isSupportedFormat(format)) {
    return {
      columns: [],
      rows: [],
      issues: [createTableIssue(1, 1, 'invalid-text', 'error', '不支持的表格格式')],
    }
  }
  if (typeof text !== 'string') {
    return {
      columns: [],
      rows: [],
      issues: [createTableIssue(1, 1, 'invalid-text', 'error', '表格内容必须是字符串')],
    }
  }

  const limits = resolveParseLimits(options?.limits)

  // Check BOTH byte and exact code-point limits in one zero-allocation pass before scanning.
  const sizeCheck = checkUtf8BytesAndCodePoints(text, limits.maxBytes, limits.maxCodePoints)
  if (sizeCheck.exceeded !== null) {
    return createLimitTable(sizeCheck.exceeded)
  }

  const emptyCheck = classifyEmptyOrTsvTabLimit(text, format, limits)
  if (emptyCheck === 'limit-columns') {
    return createLimitTable('columns')
  }
  if (emptyCheck === 'limit-rows') {
    return createLimitTable('rows')
  }
  if (emptyCheck === 'limit-total-cells') {
    return createLimitTable('total-cells')
  }
  if (emptyCheck === 'empty') {
    return {
      columns: [],
      rows: [],
      issues: [createTableIssue(1, 1, 'empty', 'error', formatEmptyMessage())],
    }
  }

  let scan: ScanTableResult
  if (format === 'csv') {
    scan = scanDelimitedTable(text, ',', limits)
  } else if (format === 'tsv') {
    scan = scanDelimitedTable(text, '\t', limits)
  } else {
    scan = scanMarkdownTable(text, limits)
  }

  if (scan.limited) {
    return {
      columns: [],
      rows: [],
      issues: scan.issues,
    }
  }

  const issues: TableIssue[] = [...scan.issues]
  const expectedColumns = scan.columns.length

  if (expectedColumns > 0) {
    const seenHeaders = new Map<string, number>()

    for (let colIdx = 0; colIdx < expectedColumns; colIdx += 1) {
      const cell = scan.columns[colIdx]
      if (cell === undefined) {
        continue
      }
      const colNumber = colIdx + 1

      if (cell.blank) {
        issues.push(
          createTableIssue(
            1,
            colNumber,
            'missing-header',
            'error',
            formatMissingHeaderMessage(1, colNumber),
          ),
        )
      } else {
        const key = normalizeHeaderKey(cell.text)
        const firstCol = seenHeaders.get(key)
        if (firstCol !== undefined) {
          issues.push(
            createTableIssue(
              1,
              colNumber,
              'duplicate-header',
              'error',
              formatDuplicateHeaderMessage(1, colNumber, firstCol),
            ),
          )
        } else {
          seenHeaders.set(key, colNumber)
        }
      }

      const forbidden = detectForbiddenTextReason(cell.text) ?? detectForbiddenTextReason(cell.raw)
      if (forbidden !== null) {
        issues.push(
          createTableIssue(
            1,
            colNumber,
            'invalid-text',
            'error',
            formatInvalidTextMessage(1, colNumber, forbidden),
          ),
        )
      }

      if (isFormulaLikeText(cell.text)) {
        issues.push(
          createTableIssue(
            1,
            colNumber,
            'formula-like',
            'warning',
            formatFormulaLikeMessage(1, colNumber),
          ),
        )
      }
    }
  }

  for (let rowIdx = 0; rowIdx < scan.rows.length; rowIdx += 1) {
    const row = scan.rows[rowIdx]
    if (row === undefined) {
      continue
    }
    const rowNumber = rowIdx + 2

    if (row.length !== expectedColumns) {
      const offendingCol = row.length < expectedColumns ? row.length + 1 : expectedColumns + 1
      issues.push(
        createTableIssue(
          rowNumber,
          offendingCol,
          'column-count',
          'error',
          formatColumnCountMessage(rowNumber, offendingCol, row.length, expectedColumns),
        ),
      )
    }

    for (let colIdx = 0; colIdx < row.length; colIdx += 1) {
      const cell = row[colIdx]
      if (cell === undefined) {
        continue
      }
      const colNumber = colIdx + 1

      const forbidden = detectForbiddenTextReason(cell.text) ?? detectForbiddenTextReason(cell.raw)
      if (forbidden !== null) {
        issues.push(
          createTableIssue(
            rowNumber,
            colNumber,
            'invalid-text',
            'error',
            formatInvalidTextMessage(rowNumber, colNumber, forbidden),
          ),
        )
      }

      if (isFormulaLikeText(cell.text)) {
        issues.push(
          createTableIssue(
            rowNumber,
            colNumber,
            'formula-like',
            'warning',
            formatFormulaLikeMessage(rowNumber, colNumber),
          ),
        )
      }
    }
  }

  issues.sort(compareIssues)

  return {
    columns: scan.columns,
    rows: scan.rows,
    issues,
  }
}

export const parseTable: ParseTable = (text, format) => parseTableWithOptions(text, format)
