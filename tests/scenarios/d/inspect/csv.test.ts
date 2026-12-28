import { expect, test } from 'vitest'
import { inspectCsv, inspectHandoff } from '../../../inspect/handoff/index.ts'
import { bait, encode, hash, sample } from './example.ts'

const expected = {
  columns: [{ header: '组别', kind: 'text' }, { header: '电位 / V', kind: 'number' },
    { header: '+备注', kind: 'text' }],
  rows: [['甲,乙', -1.4, '=2+2'], ['甲"乙', 0, '第一行\r\n第二行'], ['未检测', null, '']],
} as const
const csv = '"组别","电位 / V","\'+备注"\r\n"甲,乙",-1.4,"\'=2+2"\r\n"甲""乙",0,"第一行\r\n第二行"\r\n"未检测",,""'

test('read typed CSV with guarded header and formula, multiline, negative, explicit zero, null and empty', () => {
  expect(inspectCsv(csv, expected).ok).toBe(true)
  expect(inspectCsv('\ufeff' + csv + '\r\n', expected).ok).toBe(true)
  expect(inspectCsv(csv.replace(',-1.4,', ',"-1.4",'), expected).ok).toBe(false)
  expect(inspectCsv(csv.replace(',,', ',0,'), expected).ok).toBe(false)
  expect(inspectCsv(csv.slice(0, -2), expected).ok).toBe(false)
})

test.each(['=2+2', '  +1', ' @X', '－1.4', '\ufeff＝1', '\t内容', '\n另起'])(
  'detects unguarded formula-like text %j even inside quotes', expression => {
    const issue = inspectCsv(csv.replace("'=2+2", expression), expected)
    expect(issue.issues).toContainEqual({ code: 'FORMULA', at: 'runs.csv/1/2' })
    expect(inspectCsv(csv.replace("'+备注", expression), expected).issues)
      .toContainEqual({ code: 'FORMULA', at: 'runs.csv/0/2' })
  })

test.each([csv.replace('甲,乙', '甲,乙"junk'), csv + '\n', csv.replace('电位 / V', ' 组别 '),
  csv.replace(',0,', ',0,0,'), csv.slice(0, -1), csv.replace(',0,', ',1e999,'), csv.replace(',0,', ',1e-999,')])(
  'rejects malformed, ambiguous or hidden cells', text => {
    expect(inspectCsv(text, expected).issues.map(issue => issue.code)).toContain('CSV')
  })

test('same-width rehashed CSV tampering fails against the independent table even without an exact text pin', () => {
  const { expected, files, manifest } = sample()
  delete expected.documents
  const data = Buffer.from('"运行","含量 (mM)"\r\n"R-1",1\r\n')
  files.set('runs.csv', data)
  Object.assign(manifest.entries[4]!, { sha256: hash(data), bytes: data.byteLength })
  files.set('manifest.json', Buffer.from(encode(manifest)))
  expect(inspectHandoff(files, expected).issues).toEqual([{ code: 'MISMATCH', at: 'runs.csv/1/1' }])
})

test('leak probes survive escaped characters and invisible separators without echoing the trap', () => {
  const trap = bait.replace('不', '\\u4e0d').replace('-', '\u2060\\-')
  const result = inspectCsv(csv.replace('甲,乙', trap), expected, [bait])
  expect(result.issues).toContainEqual({ code: 'LEAK', at: 'runs.csv' })
  expect(JSON.stringify(result)).not.toContain(bait)
})
