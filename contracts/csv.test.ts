import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import { csvTable, isCsvTable, needsCsvTextGuard, type CsvTable } from './csv.ts'

const table = {
  columns: [
    { header: '项目', kind: 'text' }, { header: '电位 / V', kind: 'number' }, { header: '+备注', kind: 'text' },
  ],
  rows: [
    ['对照, "第一组"', -1.4, '=1+1'],
    ['🧪\r\n第二组', 0, '−1.40 V'],
    ['待测', null, ''],
  ],
} as const satisfies CsvTable

test('accept typed finite negatives and zero without inventing missing data', () => {
  const before = structuredClone(table)
  expect(new Ajv().compile(csvTable)(table)).toBe(true)
  expect(isCsvTable(table)).toBe(true)
  expect(isCsvTable({ ...table, rows: [] })).toBe(true)
  expect(needsCsvTextGuard(table.columns[2].header)).toBe(true)
  expect(needsCsvTextGuard(table.rows[0][2])).toBe(true)
  expect(table).toEqual(before)
})

test('guard formula-like text and leading controls without classifying negative numbers as text', () => {
  for (const input of ['=1+1', '+1', '-1.40', '@SUM(A1)', '  =A1', '\ufeff+1', '\u200b-3',
    '＝1', '＋2', '－1', '＠A1', '\tvalue', '\rfirst', ' \nline', '\u00a0\t=1']) {
    expect(needsCsvTextGuard(input)).toBe(true)
  }
  for (const input of ['中文注释', '3.2e-5', '换\n行', 'V vs. RHE', '−1.40 V', '', 'x=3', 'a,"b"']) {
    expect(needsCsvTextGuard(input)).toBe(false)
  }
})

test('fail on type drift, ambiguous headers, ragged rows, hidden fields or data loss', () => {
  const column = table.columns[0]
  for (const columns of [[], [column, { ...column, header: ' 项目 ' }], [{ ...column, kind: 'auto' }],
    [{ ...column, fileId: 'hidden' }], [{ ...column, header: ' ' }]]) {
    expect(isCsvTable({ columns, rows: [] })).toBe(false)
  }
  for (const row of [
    ['一', 3], ['一', 3, '', '四'], ['一', '-1.40', ''], ['一', '=1', ''],
    ['一', Infinity, ''], ['一', NaN, ''], ['一', false, ''], [3, 0, ''],
    ['一', 0, { formula: '=1' }], ['\ud800', 0, ''], ['一', 0, '\0'], Array(3),
  ]) expect(isCsvTable({ ...table, rows: [row] })).toBe(false)
  expect(isCsvTable({ ...table, privatePath: 'hidden' })).toBe(false)
})
