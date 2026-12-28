import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'

const closed = { additionalProperties: false }
const index = T.Integer({ minimum: 1 })
const offset = T.Integer({ minimum: 0 })
export const tableFormat = T.Union([T.Literal('csv'), T.Literal('tsv'), T.Literal('markdown')])
// Chosen by the user after parsing. A row alone says nothing about execution.
export const rowKind = T.Union([T.Literal('run'), T.Literal('sample'), T.Literal('reading')])
const cell = T.Object({
  // Original text (including quotes or padding), decoded text, and half-open Unicode code point offsets.
  raw: T.String(), text: T.String(), start: offset, end: offset, blank: T.Boolean(),
}, closed)
const problem = T.Object({
  row: index, column: index,
  code: T.Union([
    T.Literal('empty'), T.Literal('limit'), T.Literal('duplicate-header'), T.Literal('missing-header'),
    T.Literal('invalid-quote'), T.Literal('invalid-separator'), T.Literal('column-count'),
    T.Literal('invalid-text'), T.Literal('formula-like'),
  ]),
  severity: T.Union([T.Literal('error'), T.Literal('warning')]), message: T.String({ pattern: '\\S' }),
}, closed)
export const parsedTable = T.Object({
  columns: T.Array(cell), rows: T.Array(T.Array(cell)), issues: T.Array(problem),
}, closed)

export type TableFormat = Static<typeof tableFormat>
export type RowKind = Static<typeof rowKind>
export type ParsedTable = Static<typeof parsedTable>
export type TableCell = Static<typeof cell>
export type TableIssue = Static<typeof problem>
export type ParseTable = (text: string, format: TableFormat) => ParsedTable

// Conformance check for producers and their fixtures. Keep the original string in the caller's draft.
export function matchesTableInput(text: string, output: unknown): output is ParsedTable {
  if (!Check(parsedTable, output)) return false
  const errors = output.issues.filter(issue => issue.severity === 'error')
  if (!output.columns.length && !errors.length) return false
  if (output.issues.some(issue => issue.code === 'limit')) {
    return !output.rows.length && !output.columns.length && errors.some(issue => issue.code === 'limit')
  }
  const points = Array.from(text)
  let previous = 0
  const invalidWidth = new Set(errors.filter(issue => issue.code === 'column-count').map(issue => issue.row))
  for (const [i, row] of [output.columns, ...output.rows].entries()) {
    if (row.length !== output.columns.length && !invalidWidth.has(i + 1)) return false
    for (const value of row) {
      const { start, end, raw } = value
      if (previous > start || end < start || end > points.length || points.slice(start, end).join('') !== raw) return false
      if (value.blank !== (value.text.trim() === '')) return false
      previous = end
    }
  }
  return true
}
