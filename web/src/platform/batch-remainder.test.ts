import { expect, test } from 'vitest'
import { evaluateRawTable } from '../views/batch/batch-state.ts'
import { originalRow, remainingBatchText, replaceBatchRow } from './batch-remainder.ts'

test.each([
  ['csv', '甲,乙\r\n前,1\n"🧪\r\n中",2\r\n后,3', '甲,乙\r\n"🧪\r\n中",2\r\n'],
  ['csv', '甲,乙\n"第\n一",a\n缺列\r\n末,3', '甲,乙\n缺列\r\n'],
  ['tsv', '甲\t乙\n🧪\t0\n乙\t-1.00\r\n丙\t3', '甲\t乙\n乙\t-1.00\r\n'],
  ['markdown', '| 甲 | 乙 |\n| --- | --- |\n| 一 | 1 |\n| 🧪 | 2 |\n| 三 | 3 |', '| 甲 | 乙 |\n| --- | --- |\n| 🧪 | 2 |\n'],
] as const)('keeps the exact unsubmitted source of %s', (format, raw, expected) => {
  const { parsed } = evaluateRawTable(raw, format)
  expect(remainingBatchText(raw, format, parsed, [2, 4])).toBe(expected)
  expect(remainingBatchText(raw, format, parsed, [4, 4])).toBeNull()
  expect(remainingBatchText(raw, format, parsed, [1])).toBeNull()
})

test.each([
  ['csv', '甲,乙\r\n前,1\n缺列\r\n后,3', '缺列', '"🧪\r\n中",2'],
  ['tsv', '甲\t乙\n前\t1\n缺列\r\n后\t3', '缺列', '值\t-1.00'],
  ['markdown', '| 甲 | 乙 |\n| --- | --- |\n| 一 | 1 |\n| 🧪 | 2 |\n| 三 | 3 |', '| 🧪 | 2 |', '| 二 | 2.00 |'],
] as const)('edits just one logical %s row and rejects inserted lines', (format, source, old, replacement) => {
  const { parsed } = evaluateRawTable(source, format)
  expect(originalRow(source, format, parsed, 3)).toBe(old)
  expect(replaceBatchRow(source, format, parsed, 3, replacement)).toBe(source.replace(old, replacement))
  expect(replaceBatchRow(source, format, parsed, 3, replacement + '\n' + replacement)).toBeNull()
})

test.each(['\n', '\r\n', '\r'])('repairing a Markdown row removes only its own preceding blank lines (%j)', eol => {
  const prefix = ['|名称|状态|', '|---|---|', '|🧪|pending|  ', ''].join(eol)
  const suffix = [ '', ' ', '|丙|pending|', '' ].join(eol)
  const row = '|乙|pending|'
  const source = prefix + ' \t' + eol + eol + row + suffix
  const { parsed } = evaluateRawTable(source, 'markdown')
  expect(parsed.issues.filter(i => i.code === 'invalid-separator').map(i => i.row)).toEqual([3, 4])
  expect(originalRow(source, 'markdown', parsed, 3)).toBe(row)
  const repaired = replaceBatchRow(source, 'markdown', parsed, 3, row)
  expect(repaired).toBe(prefix + row + suffix)
  expect(evaluateRawTable(repaired!, 'markdown').parsed.issues.map(i => i.row)).toEqual([4])
  expect(replaceBatchRow(source, 'markdown', parsed, 3, row + eol + row)).toBeNull()
})
