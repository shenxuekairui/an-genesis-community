import { expect, test } from 'vitest'
import { Check } from '@sinclair/typebox/value'
import { matchesTableInput, rowKind, tableFormat, type ParsedTable, type TableIssue } from './table.ts'

const text = '电位,备注\r\n-1.40,"🧪\n甲"\r\n0,  '
function cell(start: number, raw: string, decoded = raw) {
  return { start, end: start + Array.from(raw).length, raw, text: decoded, blank: !decoded.trim() }
}
const sample: ParsedTable = {
  columns: [cell(0, '电位'), cell(3, '备注')],
  rows: [
    [cell(7, '-1.40'), cell(13, '"🧪\n甲"', '🧪\n甲')],
    [cell(20, '0'), cell(22, '  ')],
  ],
  issues: [],
}
const issue: TableIssue = { row: 3, column: 2, severity: 'error', code: 'column-count', message: '第 3 行缺第 2 列' }

test('quoted multiline cells and whitespace preserve original positions without implicit clearing or execution', () => {
  expect(matchesTableInput(text, sample)).toBe(true)
  expect(matchesTableInput(text, { ...sample, rows: [sample.rows[0], [cell(20, '0'), { ...cell(22, '  '), clear: true }]] })).toBe(false)
  expect(matchesTableInput(text, { ...sample, rowKind: 'run' })).toBe(false)
  expect(matchesTableInput(text, { ...sample, rows: [sample.rows[0], [cell(20, '0'), { ...cell(22, '  '), blank: false }]] })).toBe(false)
  for (const kind of ['run', 'sample', 'reading']) expect(Check(rowKind, kind)).toBe(true)
  expect(Check(rowKind, 'automatic')).toBe(false)
  for (const format of ['tsv', 'csv', 'markdown']) expect(Check(tableFormat, format)).toBe(true)
  expect(Check(tableFormat, 'html')).toBe(false)
})

test('wrong offsets, overlapping or altered original cells and unreported column loss fail', () => {
  for (const row of [
    [cell(21, '0'), cell(22, '  ')], [cell(20, '0'), cell(20, '0')], [cell(20, '1'), cell(22, '  ')], [cell(20, '0')],
  ]) expect(matchesTableInput(text, { ...sample, rows: [sample.rows[0], row] })).toBe(false)
  const incomplete = { ...sample, rows: [sample.rows[0], [cell(20, '0')]], issues: [issue] }
  expect(matchesTableInput(text.slice(0, -3), incomplete)).toBe(true)
  expect(matchesTableInput(text, { ...incomplete, issues: [{ ...issue, row: 2 }] })).toBe(false)
})

test('limit refusal cannot masquerade as a partial successful import', () => {
  const issues = [{ ...issue, row: 1, column: 1, code: 'limit', message: '超出解析限制' }]
  expect(matchesTableInput(text, { columns: [], rows: [], issues })).toBe(true)
  expect(matchesTableInput(text, { ...sample, issues })).toBe(false)
  expect(matchesTableInput(text, { columns: [], rows: [], issues: [] })).toBe(false)
})
