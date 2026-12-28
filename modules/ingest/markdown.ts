import type { TableCell, TableIssue } from '../../contracts/table.ts'
import type { ScanTableResult } from './csv-tsv.ts'
import {
  createTableIssue,
  detectForbiddenTextReason,
  formatEmptyMessage,
  formatInteriorBlankSeparatorMessage,
  formatInvalidSeparatorMessage,
  formatInvalidTextMessage,
  formatLimitMessage,
  formatMissingPipeRowMessage,
  type LimitKind,
} from './diagnostics.ts'
import { stepCodePoint, type TableParseLimits } from './limits.ts'

interface LineBounds {
  readonly lineEndU: number
  readonly nextStartU: number
}

interface StreamedPipeLine {
  readonly limited: false
  readonly hasUnescapedPipe: boolean
  readonly cells: TableCell[]
  readonly nextLineCp: number
  readonly totalCells: number
}

type StreamPipeLineOutcome =
  | StreamedPipeLine
  | { readonly limited: true; readonly kind: LimitKind }

const SEPARATOR_CELL_RE = /^:?-+:?$/
const ESCAPED_PIPE_RE = /\\\|/g

function createLimitScanResult(kind: LimitKind): ScanTableResult {
  return {
    columns: [],
    rows: [],
    issues: [createTableIssue(1, 1, 'limit', 'error', formatLimitMessage(kind))],
    limited: true,
  }
}

function findLineBounds(text: string, startU: number): LineBounds {
  const len = text.length
  let u = startU
  while (u < len) {
    const code = text.charCodeAt(u)
    if (code === 0x0d) {
      const nextStartU = u + 1 < len && text.charCodeAt(u + 1) === 0x0a ? u + 2 : u + 1
      return { lineEndU: u, nextStartU }
    }
    if (code === 0x0a) {
      return { lineEndU: u, nextStartU: u + 1 }
    }
    u += 1
  }
  return { lineEndU: len, nextStartU: len }
}

function isOnlyHorizontalAsciiSpaces(text: string, startU: number, endU: number): boolean {
  for (let u = startU; u < endU; u += 1) {
    const code = text.charCodeAt(u)
    if (code !== 0x20 && code !== 0x09) {
      return false
    }
  }
  return true
}

function trimHorizontalAsciiSpaces(text: string): string {
  let start = 0
  let end = text.length
  while (start < end) {
    const code = text.charCodeAt(start)
    if (code === 0x20 || code === 0x09) {
      start += 1
    } else {
      break
    }
  }
  while (end > start) {
    const code = text.charCodeAt(end - 1)
    if (code === 0x20 || code === 0x09) {
      end -= 1
    } else {
      break
    }
  }
  return start === 0 && end === text.length ? text : text.slice(start, end)
}

function createMarkdownCell(raw: string, startCp: number, endCp: number): TableCell {
  const trimmed = trimHorizontalAsciiSpaces(raw)
  const text = trimmed.includes('\\|') ? trimmed.replace(ESCAPED_PIPE_RE, '|') : trimmed
  return {
    raw,
    text,
    start: startCp,
    end: endCp,
    blank: text.trim() === '',
  }
}

/**
 * Streams a single non-blank Markdown line directly over `text` without allocating
 * intermediate line arrays, pipe-index arrays, or unbounded cell-slice arrays.
 * Enforces `maxColumns`, `maxCellCodePoints`, and (for non-separator lines)
 * `maxTotalCells` immediately on the fly.
 */
function streamPipeLine(
  text: string,
  lineStartU: number,
  lineEndU: number,
  nextStartU: number,
  lineStartCp: number,
  limits: TableParseLimits,
  countTowardsTotalCells: boolean,
  currentTotalCells: number,
): StreamPipeLineOutcome {
  let firstNonSpaceU = lineStartU
  while (firstNonSpaceU < lineEndU) {
    const code = text.charCodeAt(firstNonSpaceU)
    if (code === 0x20 || code === 0x09) {
      firstNonSpaceU += 1
    } else {
      break
    }
  }

  const hasLeadingOuterPipe =
    firstNonSpaceU < lineEndU && text.charCodeAt(firstNonSpaceU) === 0x7c
  const contentStartU = hasLeadingOuterPipe ? firstNonSpaceU + 1 : lineStartU
  const contentStartCp = lineStartCp + (contentStartU - lineStartU)

  let lastNonSpaceU = lineEndU
  while (lastNonSpaceU > lineStartU) {
    const code = text.charCodeAt(lastNonSpaceU - 1)
    if (code === 0x20 || code === 0x09) {
      lastNonSpaceU -= 1
    } else {
      break
    }
  }

  let hasTrailingOuterPipe = false
  if (lastNonSpaceU > contentStartU && text.charCodeAt(lastNonSpaceU - 1) === 0x7c) {
    let trailingBackslashes = 0
    let bsIdx = lastNonSpaceU - 2
    while (bsIdx >= contentStartU && text.charCodeAt(bsIdx) === 0x5c) {
      trailingBackslashes += 1
      bsIdx -= 1
    }
    if (trailingBackslashes % 2 === 0) {
      hasTrailingOuterPipe = true
    }
  }

  const contentEndU = hasTrailingOuterPipe ? lastNonSpaceU - 1 : lineEndU

  let hasUnescapedPipe = hasLeadingOuterPipe || hasTrailingOuterPipe
  const cells: TableCell[] = []
  let totalCells = currentTotalCells

  let u = contentStartU
  let curCp = contentStartCp
  let cellStartU = contentStartU
  let cellStartCp = contentStartCp
  let cellCpLen = 0
  let backslashRun = 0

  while (u < contentEndU) {
    const code = text.charCodeAt(u)
    if (code === 0x5c) {
      backslashRun += 1
      u += 1
      curCp += 1
      cellCpLen += 1
      if (cellCpLen > limits.maxCellCodePoints) {
        return { limited: true, kind: 'cell-code-points' }
      }
    } else if (code === 0x7c && backslashRun % 2 === 0) {
      hasUnescapedPipe = true
      if (cells.length + 1 > limits.maxColumns) {
        return { limited: true, kind: 'columns' }
      }
      if (countTowardsTotalCells) {
        totalCells += 1
        if (totalCells > limits.maxTotalCells) {
          return { limited: true, kind: 'total-cells' }
        }
      }
      cells.push(createMarkdownCell(text.slice(cellStartU, u), cellStartCp, curCp))
      // Another cell is guaranteed to follow this unescaped pipe delimiter.
      if (cells.length + 1 > limits.maxColumns) {
        return { limited: true, kind: 'columns' }
      }
      if (countTowardsTotalCells && totalCells + 1 > limits.maxTotalCells) {
        return { limited: true, kind: 'total-cells' }
      }
      u += 1
      curCp += 1
      cellStartU = u
      cellStartCp = curCp
      cellCpLen = 0
      backslashRun = 0
    } else {
      backslashRun = 0
      const step = stepCodePoint(text, u)
      u += step
      curCp += 1
      cellCpLen += 1
      if (cellCpLen > limits.maxCellCodePoints) {
        return { limited: true, kind: 'cell-code-points' }
      }
    }
  }

  if (cells.length + 1 > limits.maxColumns) {
    return { limited: true, kind: 'columns' }
  }
  if (countTowardsTotalCells) {
    totalCells += 1
    if (totalCells > limits.maxTotalCells) {
      return { limited: true, kind: 'total-cells' }
    }
  }
  cells.push(createMarkdownCell(text.slice(cellStartU, contentEndU), cellStartCp, curCp))

  // [contentEndU, nextStartU) contains strictly ASCII `|`, `' '`, `'\t'`, `\r`, `\n`.
  const nextLineCp = curCp + (nextStartU - contentEndU)

  return {
    limited: false,
    hasUnescapedPipe,
    cells,
    nextLineCp,
    totalCells,
  }
}

/**
 * Single-pass streaming O(N) GFM pipe-table scanner directly over `text: string`
 * with bounded O(admitted cells) memory and exact half-open Unicode code-point offsets.
 */
export function scanMarkdownTable(
  text: string,
  limits: TableParseLimits,
): ScanTableResult {
  const len = text.length
  let u = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0
  let cp = u

  // 1. Skip leading blank lines (' ' / '\t' only) in O(1) extra memory.
  let headerStartU = -1
  let headerEndU = -1
  let headerNextStartU = -1
  let headerStartCp = 0

  while (u < len) {
    const { lineEndU, nextStartU } = findLineBounds(text, u)
    if (isOnlyHorizontalAsciiSpaces(text, u, lineEndU)) {
      cp += nextStartU - u
      u = nextStartU
      continue
    }
    headerStartU = u
    headerEndU = lineEndU
    headerNextStartU = nextStartU
    headerStartCp = cp
    break
  }

  if (headerStartU === -1) {
    return {
      columns: [],
      rows: [],
      issues: [createTableIssue(1, 1, 'empty', 'error', formatEmptyMessage())],
      limited: false,
    }
  }

  // 2. Stream header line.
  const headerStream = streamPipeLine(
    text,
    headerStartU,
    headerEndU,
    headerNextStartU,
    headerStartCp,
    limits,
    true,
    0,
  )
  if (headerStream.limited) {
    return createLimitScanResult(headerStream.kind)
  }

  if (!headerStream.hasUnescapedPipe) {
    const headerIssues: TableIssue[] = []
    const headerRaw = headerStream.cells[0]?.raw ?? ''
    const headerForbidden = detectForbiddenTextReason(headerRaw)
    if (headerForbidden !== null) {
      headerIssues.push(
        createTableIssue(1, 1, 'invalid-text', 'error', formatInvalidTextMessage(1, 1, headerForbidden)),
      )
    }
    headerIssues.push(
      createTableIssue(1, 1, 'invalid-separator', 'error', formatInvalidSeparatorMessage(1, 1)),
    )
    return {
      columns: [],
      rows: [],
      issues: headerIssues,
      limited: false,
    }
  }

  const columns = headerStream.cells
  let totalCells = headerStream.totalCells
  u = headerNextStartU
  cp = headerStream.nextLineCp

  const issues: TableIssue[] = []
  const rows: TableCell[][] = []

  // 3. Validate separator line (immediately after header, does not increment logical row).
  if (u >= len) {
    issues.push(
      createTableIssue(1, 1, 'invalid-separator', 'error', formatInvalidSeparatorMessage(1, 1)),
    )
    return { columns, rows, issues, limited: false }
  }

  const sepBounds = findLineBounds(text, u)
  if (isOnlyHorizontalAsciiSpaces(text, u, sepBounds.lineEndU)) {
    issues.push(
      createTableIssue(1, 1, 'invalid-separator', 'error', formatInvalidSeparatorMessage(1, 1)),
    )
    cp += sepBounds.nextStartU - u
    u = sepBounds.nextStartU

    // Skip any contiguous blank lines immediately after the header gap so trailing data resumes cleanly.
    while (u < len) {
      const nextBounds = findLineBounds(text, u)
      if (isOnlyHorizontalAsciiSpaces(text, u, nextBounds.lineEndU)) {
        cp += nextBounds.nextStartU - u
        u = nextBounds.nextStartU
      } else {
        break
      }
    }
  } else {
    const sepStream = streamPipeLine(
      text,
      u,
      sepBounds.lineEndU,
      sepBounds.nextStartU,
      cp,
      limits,
      false,
      totalCells,
    )
    if (sepStream.limited) {
      return createLimitScanResult(sepStream.kind)
    }

    const invalidSeparatorCols = new Set<number>()
    for (let idx = 0; idx < sepStream.cells.length; idx += 1) {
      const cell = sepStream.cells[idx]
      if (cell === undefined) {
        continue
      }
      const rawCell = cell.raw
      const forbidden = detectForbiddenTextReason(rawCell)
      if (forbidden !== null) {
        issues.push(
          createTableIssue(
            1,
            idx + 1,
            'invalid-text',
            'error',
            formatInvalidTextMessage(1, idx + 1, forbidden),
          ),
        )
      }
      const trimmed = trimHorizontalAsciiSpaces(rawCell)
      if (!SEPARATOR_CELL_RE.test(trimmed)) {
        invalidSeparatorCols.add(idx + 1)
        issues.push(
          createTableIssue(
            1,
            idx + 1,
            'invalid-separator',
            'error',
            formatInvalidSeparatorMessage(1, idx + 1),
          ),
        )
      }
    }

    if (!sepStream.hasUnescapedPipe && !invalidSeparatorCols.has(1)) {
      invalidSeparatorCols.add(1)
      issues.push(
        createTableIssue(1, 1, 'invalid-separator', 'error', formatInvalidSeparatorMessage(1, 1)),
      )
    }

    if (sepStream.cells.length !== columns.length) {
      const offendingColumn =
        sepStream.cells.length < columns.length ? sepStream.cells.length + 1 : columns.length + 1
      if (!invalidSeparatorCols.has(offendingColumn)) {
        invalidSeparatorCols.add(offendingColumn)
        issues.push(
          createTableIssue(
            1,
            offendingColumn,
            'invalid-separator',
            'error',
            formatInvalidSeparatorMessage(1, offendingColumn),
          ),
        )
      }
    }

    u = sepBounds.nextStartU
    cp = sepStream.nextLineCp
  }

  // 4. Stream data rows; defer interior-blank reporting so trailing blank lines at EOF are ignored cleanly.
  let sawInteriorBlank = false
  while (u < len) {
    const bounds = findLineBounds(text, u)
    if (isOnlyHorizontalAsciiSpaces(text, u, bounds.lineEndU)) {
      sawInteriorBlank = true
      cp += bounds.nextStartU - u
      u = bounds.nextStartU
      continue
    }

    if (rows.length >= limits.maxRows) {
      return createLimitScanResult('rows')
    }

    const rowNumber = rows.length + 2
    let emittedRowSeparatorIssue = false
    if (sawInteriorBlank) {
      issues.push(
        createTableIssue(
          rowNumber,
          1,
          'invalid-separator',
          'error',
          formatInteriorBlankSeparatorMessage(rowNumber),
        ),
      )
      emittedRowSeparatorIssue = true
      sawInteriorBlank = false
    }

    const rowStream = streamPipeLine(
      text,
      u,
      bounds.lineEndU,
      bounds.nextStartU,
      cp,
      limits,
      true,
      totalCells,
    )
    if (rowStream.limited) {
      return createLimitScanResult(rowStream.kind)
    }

    if (!rowStream.hasUnescapedPipe && columns.length === 1 && !emittedRowSeparatorIssue) {
      issues.push(
        createTableIssue(
          rowNumber,
          1,
          'invalid-separator',
          'error',
          formatMissingPipeRowMessage(rowNumber),
        ),
      )
    }

    rows.push(rowStream.cells)
    totalCells = rowStream.totalCells
    u = bounds.nextStartU
    cp = rowStream.nextLineCp
  }

  return {
    columns,
    rows,
    issues,
    limited: false,
  }
}
