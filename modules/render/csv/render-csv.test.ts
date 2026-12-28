import { expect, test } from 'vitest'
import { parseTable } from '../../ingest/index.ts'
import { renderCsv, type CsvTable, type RenderCsv } from './index.ts'

const render: RenderCsv = renderCsv
const columns = [
  { header: '标本', kind: 'text' },
  { header: '电位 / V', kind: 'number' },
  { header: '＋查看', kind: 'text' },
] as const

test('typed cells preserve units, scientific notation, signed zero and distinct blanks', () => {
  const table = { columns, rows: [
    ['组,"甲"', -1.4, '-1.40 V'],
    ['对照🧪\r\n第二页', 0, ''],
    ['未测', null, null],
    ['方向', -0, '−0.00 V'],
    ['原值', -2.7e-12, '3.200e-5'],
  ] } as const
  const before = structuredClone(table)
  const csv = render(table)
  expect(csv).toBe([
    '"标本","电位 / V","\'＋查看"',
    '"组,""甲""",-1.4,"\'-1.40 V"',
    '"对照🧪\r\n第二页",0,""',
    '"未测",,',
    '"方向",-0,"−0.00 V"',
    '"原值",-2.7e-12,"3.200e-5"',
  ].join('\r\n'))
  const read = parseTable(new TextDecoder().decode(new TextEncoder().encode(csv)), 'csv')
  expect(read.issues.filter(i => i.severity === 'error')).toEqual([])
  expect(read.rows[0]?.map(cell => cell.text)).toEqual(['组,"甲"', '-1.4', "'-1.40 V"])
  expect(read.rows[1]?.[0]?.text).toBe('对照🧪\r\n第二页')
  expect(read.rows[1]?.[2]?.raw).toBe('""')
  expect(read.rows[2]?.[2]?.raw).toBe('')
  expect(table).toEqual(before)
})

test('guard the original text and header before quoting, even behind controls and alternate forms', () => {
  for (const input of ['=1+2', '+3', '-1', '@SUM(A1)', '  =A1', '\ufeff+2', '\u200b-3', '　＝4',
    '＠A1', '\t开头', '\r开头', ' \n开头', '=IF(1,"甲","乙")']) {
    const expected = '"\'' + input.replaceAll('"', '""') + '"'
    expect(render({ columns: [{ kind: 'text', header: input }], rows: [[input]] }))
      .toBe(expected + '\r\n' + expected)
  }
  expect(render({ columns: [{ kind: 'number', header: '=保留' }], rows: [] })).toBe('"\'=保留"')
  expect(render({ columns, rows: [["'=1", 1e21, '行\n内\r换行']] }))
    .toBe('"标本","电位 / V","\'＋查看"\r\n"\'=1",1e+21,"行\n内\r换行"')
})

test('reject malformed or unapproved shapes without disclosing their contents', () => {
  for (const input of [
    { columns, rows: [['机密', '0', null]] },
    { columns, rows: [['机密', NaN, null]] },
    { columns, rows: [['机密', Infinity, null]] },
    { columns, rows: [['机密', null]] },
    { columns, rows: [[true, 0, '机密']] },
    { columns, rows: [['\ud800', null, '机密']] },
    { columns, rows: [], private: '机密' },
    { columns: [columns[0], { ...columns[0], header: ' 标本' }], rows: [] },
  ]) expect(() => render(input as CsvTable)).toThrow(/^INVALID_CSV_TABLE$/)
})
