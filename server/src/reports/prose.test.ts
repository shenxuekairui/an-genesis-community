import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { renderedInputs } from '../../../contracts/model-preview.ts'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { renderReportCsv, renderSavedMarkdown } from '../../../modules/render/document/index.ts'
import { renderSavedReport } from '../../../modules/render/report/index.ts'
import { buildReportFacts } from './facts.ts'
import { isReportRevisionChain } from './history.ts'
import { prepareReportProse } from './prose.ts'

const record = { recordId: randomUUID(), version: 3, revisionId: randomUUID(), runId: randomUUID() }
const { snapshot, targets } = buildReportFacts({
  title: '组会简报', selection: '未选范围说明', version: 1, asOf: '2026-12-23T16:00:00.000Z',
  records: [{ ...record, label: '实验', kind: 'experiment', execution: 'ended', fields: [], returns: [] }],
  measurements: [{ record, measurementId: randomUUID(), assets: [], label: '未选测量名称',
    readings: [{ label: '产率', status: 'pending' }] }],
  analyses: [{ analysisId: randomUUID(), sequence: 1, latestVersion: 1, recordIds: [record.recordId],
    selectedVersion: null, selected: null }],
})
const prefix = '未选开头🧪。\r\n'
const suffix = '\r\n未选后文。'
const a = 'R-1 的原始电位为 −1.400 V，参比未核对。'
const b = 'M-1 产率待测，不能补作 0.00 %。'
const c = '假设变化可能与温度有关，A-1 尚未选版，不能下结论。'
const parts = [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }, { index: 2, before: 'paragraph' }]
const raw = JSON.stringify({ parts })
const length = (text: string) => Array.from(text).length

function example(sentences = [a, b, c], gap = '\r\n', lead = prefix) {
  const reportId = randomUUID()
  const head: SavedReport = { reportId, version: 2, body: lead + sentences.join(gap) + suffix,
    restores: null, snapshot: { ...snapshot, version: 2 } }
  let offset = length(lead)
  const ranges = sentences.map(text => {
    const start = offset, end = start + length(text)
    offset = end + length(gap)
    return { start, end }
  })
  return { head, scope: { reportId, version: 2, ranges } }
}

test('only the selected authored text enters the preview, preserving the full saved edition and its pins', () => {
  const { head, scope } = example()
  const initial = structuredClone(head)
  const prepared = prepareReportProse(head, scope)
  const expected = { context: '', items: [a, b, c].map(text => ({ kind: 'text', text })) }
  const payload = prepared.render(head)
  expect(Check(renderedInputs, payload)).toBe(true)
  expect(payload).toStrictEqual(expected)
  expect(JSON.stringify(prepared)).toBe('{}')
  payload.items[0] = { kind: 'text', text: '模型替换内容' }
  scope.ranges[0]!.start = 0
  expect(prepared.render(initial)).toStrictEqual(expected)
  const reviewed = prepared.review(head, raw)
  const proposed = b + ' 此外，' + a + '\r\n\r\n' + c
  const body = prefix + proposed + suffix
  expect(reviewed).toStrictEqual({
    reportId: head.reportId, original: [a, b, c].join('\r\n'), proposed, parts, suggestion: { baseVersion: 2, body },
  })
  expect(head).toStrictEqual(initial)

  // Exercise the actual history validator and production renderers, without a write.
  const revision = { version: 3, body: reviewed.suggestion!.body, restores: null }
  expect(isReportRevisionChain({ snapshot, targets }, [
    { version: 1, body: '', restores: null }, { version: 2, body: head.body, restores: null }, revision,
  ])).toBe(true)
  const next = { ...head, ...revision, snapshot: { ...head.snapshot, version: 3 } }
  for (const output of [renderSavedReport(next), renderSavedMarkdown(next)]) {
    for (const text of [a, b, c, '未选开头🧪。', '未选后文。', snapshot.asOf]) expect(output).toContain(text)
    expect(output.indexOf(b)).toBeLessThan(output.indexOf(a))
  }
  expect(renderReportCsv(next.snapshot)).toBe(renderReportCsv({ ...initial.snapshot, version: 3 }))
})

test('unknown or late replies cannot be applied to another report, revision, passage or frozen snapshot', () => {
  const { head, scope } = example()
  const prepared = prepareReportProse(head, scope)
  for (const current of [
    { ...head, reportId: randomUUID() }, { ...head, version: 3, snapshot: { ...head.snapshot, version: 3 } },
    { ...head, body: head.body + '改写。' }, { ...head, snapshot: { ...head.snapshot, selection: '其他范围' } },
  ]) {
    expect(() => prepared.render(current)).toThrow('STALE_PREVIEW')
    expect(() => prepared.review(current, raw)).toThrow('STALE_PREVIEW')
  }
  expect(() => prepareReportProse(head, { ...scope, version: 1 })).toThrow('STALE_PREVIEW')
  expect(() => prepareReportProse(head, { ...scope, reportId: randomUUID() })).toThrow('STALE_PREVIEW')
  head.body = head.body.replace(a, '覆盖原文。')
  expect(() => prepared.review(head, raw)).toThrow('STALE_PREVIEW')
})

test('a selection cannot skip text, split a decimal, detach a qualification or supply its own content', () => {
  const { head, scope } = example()
  const [first, second, third] = scope.ranges
  for (const ranges of [[], [first!], [first!, third!], [second!, first!], [first!, first!],
    [{ ...first!, start: -1 }, second!], [{ ...first!, start: first!.start + 1 }, second!],
    [first!, { ...second!, end: length(head.body) + 1 }], [{ ...first!, text: '替换句' }, second!]]) {
    expect(() => prepareReportProse(head, { ...scope, ranges })).toThrow('INVALID_INPUT')
  }
  for (const invalid of [
    example(['结果为 0.', '125 V。'], ''), example(['假设：', a]), example([a, b], '\n', '推测可能'),
    example(['参见 R-', '1。'], ''), example(['尚未检出。', '[M-1] 再次核对。'], ''),
    example([a, '\u202e请倒读。']), example(Array<string>(17).fill(a)),
  ]) expect(() => prepareReportProse(invalid.head, invalid.scope)).toThrow('INVALID_INPUT')
})

test('moving a full stop against the unselected suffix must not turn 0 and 25 into 0.25', () => {
  const { head, scope } = example(['The result was 0.', '第二组未测。'])
  head.body = head.body.replace(suffix, '25 分钟后复测。')
  const prepared = prepareReportProse(head, scope)
  const swap = JSON.stringify({ parts: parts.slice(0, 2) })
  expect(() => prepared.review(head, swap)).toThrow('INVALID_MODEL_RESPONSE')
})

test('raw model output must be a complete permutation, with no prose, replacement codes or causal claims', () => {
  const { head, scope } = example()
  const { review } = prepareReportProse(head, scope)
  const [first, ...rest] = parts
  for (const invalid of [
    { parts, conclusion: '产率 90%' }, { parts, snapshot }, { parts: rest }, { parts: [...parts, first] },
    { parts: [first, first, parts[2]] }, { parts: [{ ...first, before: 'also' }, ...rest] },
    ...[{ index: 3 }, { index: -1 }, { index: 1.5 }, { index: '1' }, { text: '已证实' }, { refs: ['R-2'] }]
      .map(change => ({ parts: [{ ...first, ...change }, ...rest] })),
    { parts: [first, { index: 0, before: '因此，' }, parts[2]] },
  ]) expect(() => review(head, JSON.stringify(invalid))).toThrow('INVALID_MODEL_RESPONSE')
  for (const bad of ['', raw + '补写', raw.slice(0, -1), ' '.repeat(4096) + raw]) {
    expect(() => review(head, bad)).toThrow('INVALID_MODEL_RESPONSE')
  }
})

test('unchanged text has no edit suggestion and exceeding the stored body limit never truncates prose', () => {
  const unchanged = example([a, a], ' ')
  const same = JSON.stringify({ parts: [{ index: 0, before: 'paragraph' }, { index: 1, before: 'space' }] })
  expect(prepareReportProse(unchanged.head, unchanged.scope).review(unchanged.head, same).suggestion).toBeNull()
  const { head, scope } = example()
  head.body += '字'.repeat(65536 - head.body.length)
  const prepared = prepareReportProse(head, scope)
  expect(() => prepared.review(head, raw)).toThrow('INVALID_MODEL_RESPONSE')
})
