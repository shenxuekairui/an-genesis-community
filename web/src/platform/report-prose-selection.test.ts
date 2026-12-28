import { expect, test } from 'vitest'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { markReportProse, reportProseSelection } from './report-prose-selection.ts'

const reportId = '00000000-0000-4000-8000-000000000001'
const display = (text: string) => text.replace(/\r\n?/g, '\n')
const length = (text: string) => Array.from(text).length

function saved(body: string, version = 2): SavedReport {
  return { reportId, version, body, restores: null, snapshot: {
    title: '合成简报', version, selection: '手选一条记录', asOf: '2026-12-27T12:00:00.000Z',
    citations: [{ code: 'R-1', label: '实验', version: 3 }], comparisons: [],
    statements: [{ kind: 'executed', text: '已完成', refs: ['R-1'] }],
  } }
}

function area(head: SavedReport, selectionStart = 0, selectionEnd = display(head.body).length) {
  return { value: display(head.body), selectionStart, selectionEnd }
}

function pick(head: SavedReport, field = area(head)) {
  const result = markReportProse(head, head.body, field)
  if (!result.ok) throw new Error(result.reason)
  return result.value
}

function refused(reason: string) {
  return { ok: false, reason: expect.stringContaining(reason) }
}

test('按原文码点划分用户选择的相邻句群，保留组内换行、引号、数字和多语言字符', () => {
  const prefix = '未选🧭。\r\n'
  const first = 'R-1 🧪 0.125 V。\r\n“仍需复测！”'
  const second = '測定は保留です。'
  const third = 'Cafe\u0301 لم يحدد بعد.'
  const text = '  ' + first + '\r\n　' + second + '\r\t' + third + '  '
  const head = saved(prefix + text + '\r\n未选后文。')
  const start = display(prefix).length
  const mark = pick(head, area(head, start, start + display(text).length))
  expect(mark.text).toBe(display(text))
  const cuts = Object.freeze([start + mark.text.indexOf(third), start + display('  ' + first).length])
  const result = reportProseSelection(structuredClone(head), head.body, mark, cuts)
  const ranges = [first, second, third].map(group => {
    const left = length(head.body.slice(0, head.body.indexOf(group)))
    return { start: left, end: left + length(group) }
  })
  expect(result).toStrictEqual({ ok: true, value: { reportId, version: 2, ranges } })
  expect(cuts[0]).toBeGreaterThan(cuts[1]!)
})

test('空选区不默认选全文，重复句子只取指出的那一段，未分组时不能继续', () => {
  const head = saved('甲。乙。甲。乙。')
  for (const [a, b] of [[0, 0], [4, 3], [-1, 4], [2, 9], [0.5, 8], [NaN, 4], [0, Infinity]] as const) {
    expect(markReportProse(head, head.body, area(head, a, b))).toEqual(refused('拖选'))
  }
  const mark = pick(head, area(head, 4, 8))
  const choose = (cuts: number[]) => reportProseSelection(head, head.body, mark, cuts)
  expect(choose([])).toEqual(refused('手动分成'))
  for (const cuts of [[2], [4], [8], [6, 6], [5.5], [NaN], [Infinity]]) {
    expect(choose(cuts)).toEqual(refused('选区内'))
  }
  expect(choose([6])).toStrictEqual({ ok: true, value: {
    reportId, version: 2, ranges: [{ start: 4, end: 6 }, { start: 6, end: 8 }],
  } })
})

test('最多手选 16 组，多选不能截断，分隔空白不能单独成组', () => {
  for (const count of [16, 17]) {
    const head = saved('甲。'.repeat(count))
    const cuts = Array.from({ length: count - 1 }, (_, i) => 2 * (i + 1))
    const result = reportProseSelection(head, head.body, pick(head), cuts)
    if (count === 17) expect(result).toEqual(refused('2 至 16'))
    else {
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.value.ranges).toHaveLength(16)
    }
  }
  const head = saved('甲。 \r\n乙。')
  expect(reportProseSelection(head, head.body, pick(head), [2, 4])).toEqual(refused('第 2 组缺少文字'))
})

test('选择和分组时都核对草稿与保存版，切换简报或同文新版也必须重选', () => {
  const head = saved('甲。\r\n乙。')
  const field = area(head)
  const mark = pick(head)
  for (const draft of [head.body + '改', display(head.body)]) {
    expect(markReportProse(head, draft, field)).toEqual(refused('未保存'))
    expect(reportProseSelection(head, draft, mark, [2])).toEqual(refused('未保存'))
  }
  expect(markReportProse(head, head.body, { ...field, value: '丙。\n乙。' })).toEqual(refused('重新选择'))
  for (const current of [saved(head.body, 3), saved('丙。\r\n乙。'),
    { ...head, reportId: '00000000-0000-4000-8000-000000000002' }]) {
    expect(reportProseSelection(current, current.body, mark, [2])).toEqual(refused('重新选择'))
  }
  expect(reportProseSelection(undefined, '', mark, [2])).toEqual(refused('读取'))
  expect(markReportProse(saved('', 1), '', area(saved('', 1)))).toEqual(refused('还没有正文'))
  expect(markReportProse(saved(head.body, 2147483647), head.body, field)).toEqual(refused('版本上限'))
})

test('边界落在代理对内部时不扩选、不截断，完整表情和扩展汉字各计一个码点', () => {
  const head = saved('🧪甲。𠀀乙！')
  for (const field of [area(head, 1), area(head, 0, 5)]) {
    expect(markReportProse(head, head.body, field)).toEqual(refused('切开了一个字符'))
  }
  const mark = pick(head)
  expect(reportProseSelection(head, head.body, mark, [5])).toEqual(refused('切开了一个字符'))
  expect(reportProseSelection(head, head.body, mark, [4])).toStrictEqual({ ok: true, value: {
    reportId, version: 2, ranges: [{ start: 0, end: 3 }, { start: 3, end: 6 }],
  } })
  const bad = saved('甲。\ud800乙。')
  expect(markReportProse(bad, bad.body, area(bad))).toEqual(refused('读取'))
})

test('不拆开假设、小数、引文或未选的句尾，不接收隐藏方向控制符', () => {
  for (const [left, right, reason] of [
    ['假设：', '可能与温度有关。', '完整结束'],
    ['电位 0.', '125 V。', '小数'],
    ['参考 R-', '1，尚未核实。', '完整结束'],
    ['未测。', ' [M-1] 待核实。', '引文编号'],
    ['待测。', '【A-1】缺少依据。', '引文编号'],
  ] as const) {
    const head = saved(left + right)
    expect(reportProseSelection(head, head.body, pick(head), [left.length])).toEqual(refused(reason))
  }
  for (const [prefix, text, suffix, reason] of [
    ['可能', '有偏差。仍需复查。', '', '开头'],
    ['', '甲。含量为 0.', '25%。', '小数'],
    ['', '甲。乙。', '（R-1）', '引文编号'],
    ['', '甲。\u202e乙。', '', '方向控制符'],
  ] as const) {
    const head = saved(prefix + text + suffix)
    const field = area(head, prefix.length, prefix.length + text.length)
    expect(markReportProse(head, head.body, field)).toEqual(refused(reason))
  }
})
