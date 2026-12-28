import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import type { RenderedInputs } from '../../../contracts/model-preview.ts'
import type { ReportProsePlan } from '../../../contracts/report-prose.ts'
import { buildReportFacts } from '../reports/facts.ts'
import { prepareReportProse } from '../reports/prose.ts'
import { modelQuota } from './attempt.ts'
import { attemptProse } from './prose-attempt.ts'

const sentences = ['原记录 R-1 为 −1.400 V。', '仍须人工核对参比。']
const plan: ReportProsePlan = { parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }] }
const raw = JSON.stringify(plan)
const valid = async () => true
const signal = new AbortController().signal
const changed = { status: 'failed', failure: 'scope_changed' }
const invalid = { status: 'failed', failure: 'invalid_response' }
const timeout = { status: 'failed', failure: 'timeout' }

function example(lines = sentences, suffix = '未选结尾。') {
  const reportId = randomUUID()
  const { snapshot } = buildReportFacts({
    title: '未选标题', selection: '仅在本机核对', version: 2, asOf: '2026-12-23T16:00:00.000Z',
    records: [{ recordId: randomUUID(), revisionId: randomUUID(), version: 1, runId: randomUUID(),
      label: '实验', kind: 'experiment', execution: 'ended', fields: [], returns: [] }],
    measurements: [], analyses: [],
  })
  const prefix = '未选开头🧪。\n'
  let start = Array.from(prefix).length
  const ranges = lines.map(text => {
    const range = { start, end: start + Array.from(text).length }
    start = range.end + 1
    return range
  })
  const head = { reportId, version: 2, body: prefix + lines.join(' ') + suffix, restores: null, snapshot }
  const bound = prepareReportProse(head, { reportId, version: 2, ranges })
  return { input: bound.render(head), review: (text: string) => bound.review(head, text), head }
}

test('dispatches a private copy of the exact selection and releases only the reviewed layout', async () => {
  const { input, review, head } = example()
  const current = vi.fn(valid)
  let sent: RenderedInputs | undefined
  const adapter = vi.fn(async (request: RenderedInputs) => {
    sent = structuredClone(request)
    request.items.pop()
    return raw
  })
  const inspect = vi.fn(review)
  const task = attemptProse(input, adapter, signal, 1000, current, inspect)
  input.items[0] = { kind: 'text', text: '迟到修改。' }
  expect(await task).toStrictEqual({ status: 'succeeded', result: plan })
  expect(sent).toStrictEqual({ context: '', items: sentences.map(text => ({ kind: 'text', text })) })
  expect(adapter).toHaveBeenCalledTimes(1)
  expect(current).toHaveBeenCalledTimes(2)
  expect(inspect).toHaveBeenCalledWith(raw)
  expect(review(raw).suggestion?.body).toContain('未选开头')
  expect(head.version).toBe(2)
})

test('a context, extra metadata, non-text material or incomplete selection cannot reach the adapter', async () => {
  const { input, review } = example()
  const adapter = vi.fn(async () => raw)
  const first = input.items[0]!
  const attempts: RenderedInputs[] = [
    { ...input, context: ' ' }, { context: '', items: [first] },
    { context: '', items: [first, { kind: 'image', pngBase64: 'QUJDQUJDQUJD' }] },
    { context: '', items: [first, { kind: 'text', text: '\0' }] },
    Object.assign({}, input, { reportId: randomUUID() }),
    { context: '', items: [first, Object.assign({}, first, { citation: 'R-1' })] },
  ]
  for (const attempt of attempts) {
    expect(await attemptProse(attempt, adapter, signal, 1000, valid, review)).toEqual(changed)
  }
  expect(adapter).not.toHaveBeenCalled()
})

test('checks the closed permutation before local review even if the callback would accept extras', async () => {
  const { input } = example()
  const inspect = vi.fn(() => plan)
  const [first, second] = plan.parts
  const replies = [
    raw + '原句', ' '.repeat(4096) + raw, JSON.stringify({ ...plan, reportId: randomUUID() }),
    JSON.stringify({ ...plan, transcript: sentences[0] }), JSON.stringify({ parts: [first, first] }),
    JSON.stringify({ parts: [first, second, { index: 2, before: 'space' }] }),
    ...[{ before: 'also' }, { index: 2 }, { text: sentences[0] }, { value: 7 }, { refs: ['R-1'] }]
      .map(extra => JSON.stringify({ parts: [{ ...first, ...extra }, second] })),
  ]
  for (const reply of replies) {
    expect(await attemptProse(input, async () => reply, signal, 1000, valid, inspect)).toEqual(invalid)
  }
  expect(inspect).not.toHaveBeenCalled()
})

test('a valid permutation cannot bypass host review, change a number at the boundary or use a different head', async () => {
  const { input, review, head } = example(['The result was 0.', '第二组未测。'], '25 分钟后复测。')
  expect(await attemptProse(input, async () => raw, signal, 1000, valid, review)).toEqual(invalid)
  expect(await attemptProse(input, async () => raw, signal, 1000, valid, () => ({
    parts: [{ index: 0, before: 'paragraph' }, { index: 1, before: 'also' }],
  }))).toEqual(invalid)
  head.body += '已更新。'
  expect(await attemptProse(input, async () => raw, signal, 1000, valid, review)).toEqual(changed)
})

test('authorization before dispatch and after review, quota and provider failure match ordinary attempts', async () => {
  const { input, review } = example()
  const adapter = vi.fn(async () => raw)
  expect(await attemptProse(input, adapter, signal, 1000, async () => false, review)).toEqual(changed)
  expect(adapter).not.toHaveBeenCalled()
  let checked = 0
  expect(await attemptProse(input, adapter, signal, 1000, async () => ++checked === 1, review)).toEqual(changed)
  expect(adapter).toHaveBeenCalledTimes(1)
  for (const error of [modelQuota, new Error('PRIVATE')]) {
    expect(await attemptProse(input, async () => { throw error }, signal, 1000, valid, review))
      .toEqual({ status: 'failed', failure: error === modelQuota ? 'quota' : 'unavailable' })
  }
})

test('an expired dispatch, cancellation or timeout with a late adapter cannot publish a proposal', async () => {
  const { input, review } = example()
  vi.useFakeTimers()
  try {
    for (const manual of [true, false]) {
      let deliver!: (raw: string) => void
      const blocked = new Promise<string>(resolve => { deliver = resolve })
      const controller = new AbortController()
      const adapter = vi.fn(async (_: RenderedInputs, local: AbortSignal) => blocked)
      const inspect = vi.fn(review)
      const call = (until: number) => attemptProse(input, adapter, controller.signal, 1000, valid, inspect, until)
      expect(await call(performance.now())).toEqual(timeout)
      expect(adapter).not.toHaveBeenCalled()
      const task = call(performance.now() + 100)
      await vi.advanceTimersByTimeAsync(1)
      expect(adapter).toHaveBeenCalledTimes(1)
      if (manual) controller.abort()
      else await vi.advanceTimersByTimeAsync(100)
      expect(await task).toEqual(manual ? { status: 'cancelled' } : timeout)
      expect(adapter.mock.calls[0]![1].aborted).toBe(true)
      deliver(raw)
      await vi.advanceTimersByTimeAsync(1)
      expect(inspect).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    }
  } finally { vi.useRealTimers() }
})

test('review consumes the same absolute deadline, even before an overdue timer can fire', async () => {
  const { input, review } = example()
  const current = vi.fn(valid)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
  try {
    const task = attemptProse(input, async () => raw, signal, 1000, current, text => {
      clock.mockReturnValue(201)
      return review(text)
    }, 200)
    expect(await task).toEqual(timeout)
    expect(current).toHaveBeenCalledTimes(1)
  } finally { clock.mockRestore() }
})
