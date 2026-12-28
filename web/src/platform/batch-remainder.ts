import type { ParsedTable, TableFormat } from '../../../contracts/table.ts'
import { buildCodePointToUtf16Map, evaluateRawTable } from '../views/batch/batch-state.ts'

function bounds(source: string, format: TableFormat, row: ParsedTable['columns'] | undefined,
  offsets: Int32Array) {
  const first = row?.[0], last = row?.at(-1)
  if (!first || !last) return null
  let start = offsets[first.start], end = offsets[last.end]
  if (start === undefined || end === undefined || end < start) return null
  if (format === 'markdown') {
    while (start > 0 && source[start - 1] !== '\n' && source[start - 1] !== '\r') start--
    while (end < source.length && source[end] !== '\n' && source[end] !== '\r') end++
  }
  return { start, end }
}

function same(a: ParsedTable['columns'], b: ParsedTable['columns']) {
  return a.length === b.length && a.every((cell, i) => cell.raw === b[i]!.raw && cell.text === b[i]!.text)
}

export function originalRow(source: string, format: TableFormat, parsed: ParsedTable, n: number) {
  const at = bounds(source, format, parsed.rows[n - 2], buildCodePointToUtf16Map(source))
  return at && source.slice(at.start, at.end)
}

// Markdown attaches interior blank separators to the following logical row.
// Keep the terminator (and trailing spaces) of the preceding nonblank line.
function markdownRepairStart(source: string, start: number) {
  while (start > 0 && (source[start - 1] === '\n' || source[start - 1] === '\r')) {
    let before = start - 1
    if (source[before] === '\n' && source[before - 1] === '\r') before--
    while (before > 0 && (source[before - 1] === ' ' || source[before - 1] === '\t')) before--
    if (!before || (source[before - 1] !== '\n' && source[before - 1] !== '\r')) break
    start = before
  }
  return start
}

// Preserve logical row identity even for a quoted multiline value. A replacement must
// occupy exactly one row and leave every other decoded cell and raw source untouched.
export function replaceBatchRow(source: string, format: TableFormat, parsed: ParsedTable, n: number, value: string) {
  const at = bounds(source, format, parsed.rows[n - 2], buildCodePointToUtf16Map(source))
  if (!at) return null
  const start = format === 'markdown' ? markdownRepairStart(source, at.start) : at.start
  const result = source.slice(0, start) + value + source.slice(at.end)
  const { validInputMatch, parsed: next } = evaluateRawTable(result, format)
  if (!validInputMatch || !same(parsed.columns, next.columns) || next.rows.length !== parsed.rows.length ||
      next.issues.some(issue => issue.severity === 'error' && issue.row === n) ||
      next.rows.some((row, i) => i !== n - 2 && !same(row, parsed.rows[i]!))) return null
  const now = bounds(result, format, next.rows[n - 2], buildCodePointToUtf16Map(result))
  return now && now.start === start && now.end === start + value.length ? result : null
}

// A quoted CSV cell can span lines, and Markdown has an unnumbered divider.
// Cut only acknowledged logical rows from the source, never from normalized textarea text.
export function remainingBatchText(source: string, format: TableFormat, parsed: ParsedTable, committed: readonly number[]) {
  const done = new Set(committed)
  if (done.size !== committed.length || !done.size || done.size >= parsed.rows.length) return null
  const offsets = buildCodePointToUtf16Map(source)
  const chunks: string[] = []
  let from = 0
  for (const [index, row] of parsed.rows.entries()) {
    if (!done.has(index + 2)) continue
    const at = bounds(source, format, row, offsets)
    if (!at || at.start < from) return null
    const { start } = at
    let { end } = at
    chunks.push(source.slice(from, start))
    if (source[end] === '\r') end++
    if (source[end] === '\n') end++
    from = end
  }
  if (chunks.length !== done.size) return null
  const rest = chunks.join('') + source.slice(from)
  const check = evaluateRawTable(rest, format)
  const expected = parsed.rows.filter((_, i) => !done.has(i + 2))
  if (!check.validInputMatch || !same(parsed.columns, check.parsed.columns) ||
      check.parsed.rows.length !== expected.length ||
      !check.parsed.rows.every((row, i) => same(expected[i]!, row))) return null
  return rest
}
