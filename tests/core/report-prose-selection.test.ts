import { expect, test } from 'vitest'
import type { SavedReport } from '../../contracts/report-history.ts'
import { prepareReportProse, type ReportProseSelection } from '../../server/src/reports/prose.ts'
import { markReportProse, reportProseSelection } from '../../web/src/platform/report-prose-selection.ts'

const display = (text: string) => text.replace(/\r\n?/g, '\n')
const points = (text: string) => Array.from(text).length
const swap = JSON.stringify({ parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'space' }] })

// Build the expected raw ranges from known pieces, without either offset mapper.
// A textarea exposes UTF-16 positions after newline normalization.
function passage(groups: string[], prefix = '', separator = '', suffix = '') {
  const body = prefix + groups.join(separator) + suffix
  const reportId = '00000000-0000-4000-8000-000000000001', version = 2
  const codes = ['R-1', 'M-1', 'A-1']
  const head: SavedReport = {
    reportId, version, body, restores: null, snapshot: {
      title: '合成简报', selection: '一次实验', asOf: '2026-12-27T12:00:00.000Z', version, comparisons: [],
      citations: codes.map(code => ({ code, label: '合成依据', version: 1 })),
      statements: [{ kind: 'executed', text: '已记录', refs: codes }],
    },
  }
  const cuts: number[] = []
  let raw = prefix
  const ranges = groups.map((text, index) => {
    if (index) {
      raw += separator
      cuts.push(display(raw).length)
    }
    const start = points(raw)
    raw += text
    return { start, end: points(raw) }
  })
  const scope: ReportProseSelection = { reportId, version, ranges }
  const area = { value: display(body), selectionStart: display(prefix).length, selectionEnd: display(raw).length }
  function choose(breaks: readonly number[] = cuts, field = area) {
    const marked = markReportProse(head, body, field)
    if (!marked.ok) return marked
    return reportProseSelection(head, body, marked.value, breaks)
  }
  return { head, scope, area, cuts, choose, groups }
}

type Passage = ReturnType<typeof passage>
function accepted(sample: Passage, choice = sample.choose()) {
  const { head, scope, groups } = sample
  if (!choice.ok) throw new Error(choice.reason)
  expect(choice.value).toStrictEqual(scope)
  const prepared = prepareReportProse(head, choice.value)
  expect(prepared.render(head)).toStrictEqual({ context: '', items: groups.map(text => ({ kind: 'text', text })) })
  return prepared
}

function refused(sample: Passage, message: string) {
  const { head, scope, choose } = sample
  expect(choose()).toEqual({ ok: false, reason: expect.stringContaining(message) })
  expect(() => prepareReportProse(head, scope)).toThrow('INVALID_INPUT')
}

test('同一选区从 UTF-16 光标到码点范围和实际材料，含组内换行、表情、扩展汉字与小数', () => {
  const lead = '未选🧭。\r\n', tail = '\r\n未选后文。'
  const first = '“电位 −1.400 V（R-1）。”\r\n「仍待『复测？！』」'
  const second = '𠀀组🧪未测，不能填作 0.00 %（M-1）。'
  const third = '假设：温度可能有影响，A-1 未选版。'
  const sample = passage([first, second, third], lead + '　 ', '\r\n\t', '  ' + tail)
  const field = { ...sample.area, selectionStart: display(lead).length, selectionEnd: sample.area.selectionEnd + 2 }
  const cuts = Object.freeze([sample.cuts[1]!, sample.cuts[0]! - 2])
  const prepared = accepted(sample, sample.choose(cuts, field))
  const result = prepared.review(sample.head, JSON.stringify({ parts: [
    { index: 2, before: 'paragraph' }, { index: 1, before: 'paragraph' }, { index: 0, before: 'also' },
  ] }))
  expect(result.original).toBe(sample.groups.join('\r\n\t'))
  expect(result.suggestion).toStrictEqual({
    baseVersion: 2, body: lead + '　 ' + third + '\r\n\r\n' + second + ' 此外，' + first + '  ' + tail,
  })
})

test('分组和选区两端都不能把右引号或连续标点从原句拆出', () => {
  for (const [left, right] of [['“待核实。', '”'], ['「复测！', '」'], ['结果明确？', '！']] as const) {
    refused(passage([left, right + '下一项。']), '完整结束')
    refused(passage(['前句。', left], '', '', right + '后句。'), '完整结束')
    refused(passage([right + '下一项。', '再核对。'], left), '开头')
    accepted(passage([left + right, '下一项。']))
  }
})

test('光标不能切开代理对，服务端不能直接把 UTF-16 下标当作码点下标', () => {
  const sample = passage(['🧪甲。', '𠀀乙！'])
  const cut = sample.cuts[0]!
  expect(sample.choose([cut + 1])).toEqual({ ok: false, reason: expect.stringContaining('切开了一个字符') })
  const ranges = [{ start: 0, end: cut }, { start: cut, end: sample.area.selectionEnd }]
  expect(() => prepareReportProse(sample.head, { ...sample.scope, ranges })).toThrow('INVALID_INPUT')
  accepted(sample)
})

test('同一行的引文在开头、组间和结尾均不能脱离前一句，另起一段可独立选取', () => {
  for (const ref of ['[R-1]', '（M-1）', '【A-1】']) {
    const cited = ref + '乙。'
    refused(passage([cited, '丙。'], '甲。　'), '引文编号')
    refused(passage(['甲。', cited], '', '\t'), '引文编号')
    refused(passage(['甲。', cited], '', '\u00a0'), '引文编号')
    refused(passage(['甲。', '乙。'], '', '', ' ' + ref), '引文编号')
    accepted(passage([cited, '丙。'], '甲。\r\n　'))
    accepted(passage(['甲' + ref + '。', '乙。']))
  }
})

test('句群可按任一完整换行划分，提交的原始范围不能把 CRLF 削成半个换行', () => {
  for (const separator of ['\n', '\r', '\r\n']) {
    const sample = passage(['甲🧪。', '乙。'], '', separator)
    accepted(sample)
    accepted(sample, sample.choose([sample.cuts[0]! - 1]))
  }
  const { head, scope } = passage(['甲🧪。', '乙。'], '', '\r\n')
  const [a, b] = scope.ranges
  for (const ranges of [
    [{ ...a!, end: a!.end + 1 }, b!],
    [a!, { ...b!, start: b!.start - 1 }],
  ]) expect(() => prepareReportProse(head, { ...scope, ranges })).toThrow('INVALID_INPUT')
})

test('只接收连续的 2 至 16 组完整句子，重复句仍按所选位置读取', () => {
  refused(passage(['甲。']), '2 至 16')
  refused(passage(Array<string>(17).fill('甲。')), '2 至 16')
  accepted(passage(Array<string>(16).fill('甲。'), '甲。🧪。', '', '甲。'))
  refused(passage(['假设：', '仍需核实。']), '完整结束')
  refused(passage(['产率为 0.', '125 %。']), '小数')
  refused(passage(['参见 R-', '1 的原始数据。']), '完整结束')
  accepted(passage(['0.', '125 %。'], '', ' '))
  const sample = passage(['甲。', '乙。', '丙。'])
  const [first, , last] = sample.scope.ranges
  expect(() => prepareReportProse(sample.head, { ...sample.scope, ranges: [first!, last!] })).toThrow('INVALID_INPUT')
  accepted(passage(['甲。乙。', '丙。']))
})

test('重排不能使选区外的数字连成新小数，也不能把段首引文移接到未选的前一句', () => {
  const numeric = passage(['电流为 0.', '乙。'], '', '\n', '25 分钟后复测。')
  expect(() => accepted(numeric).review(numeric.head, swap)).toThrow('INVALID_MODEL_RESPONSE')
  const cited = passage(['乙。', '[R-1]丙。'], '未选甲。', '\r\n')
  const prepared = accepted(cited)
  expect(() => prepared.review(cited.head, swap)).toThrow('INVALID_MODEL_RESPONSE')
  const keepOrder = (before: string) => JSON.stringify({ parts: [{ index: 0, before: 'paragraph' }, { index: 1, before }] })
  expect(() => prepared.review(cited.head, keepOrder('space'))).toThrow('INVALID_MODEL_RESPONSE')
  expect(prepared.review(cited.head, keepOrder('paragraph')).proposed).toBe('乙。\r\n\r\n[R-1]丙。')
})

test('保存版本变化后不得凭相同正文复用选区或接受旧回复', () => {
  const sample = passage(['甲。', '乙。'])
  const { head, scope, area } = sample
  const next = { ...head, version: 3, snapshot: { ...head.snapshot, version: 3 } }
  const marked = markReportProse(head, head.body, area)
  if (!marked.ok) throw new Error(marked.reason)
  expect(reportProseSelection(next, next.body, marked.value, sample.cuts).ok).toBe(false)
  expect(() => prepareReportProse(next, scope)).toThrow('STALE_PREVIEW')
  const prepared = accepted(sample)
  expect(() => prepared.review(next, swap)).toThrow('STALE_PREVIEW')
})
