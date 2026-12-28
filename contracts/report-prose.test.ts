import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { isReportProsePlan, isReportProseRequest } from './report-prose.ts'

test('a prose request names a saved edition and ordered ranges without embedding a draft', () => {
  const selection = { reportId: randomUUID(), version: 2, ranges: [{ start: 0, end: 5 }, { start: 5, end: 7 }] }
  const request = { modelId: 'local', selection }
  expect(isReportProseRequest(request)).toBe(true)
  for (const patch of [
    { body: '未保存' }, { version: 0 }, { ranges: selection.ranges.slice(0, 1) },
    { ranges: selection.ranges.toReversed() }, { ranges: [selection.ranges[0], { start: 5, end: 5 }] },
    { ranges: [selection.ranges[0], { start: 4, end: 7 }] },
  ]) expect(isReportProseRequest({ ...request, selection: { ...selection, ...patch } })).toBe(false)
  expect(isReportProseRequest({ ...request, sourceRefs: [] })).toBe(false)
})

test('only a complete permutation of the authorized parts is allowed', () => {
  const first = { index: 1, before: 'paragraph' }
  const last = { index: 0, before: 'space' }
  const parts = [first, last]
  expect(isReportProsePlan({ parts }, 2)).toBe(true)
  expect(isReportProsePlan({ parts }, 3)).toBe(false)
  for (const plan of [
    { parts, body: '改写' }, { parts: [first, first] }, { parts: [last, first] },
    { parts: [first, { ...last, index: 2 }] }, { parts: [first, { ...last, text: '1' }] },
    { parts: [first, { ...last, before: '因此' }] },
  ]) expect(isReportProsePlan(plan, 2)).toBe(false)
})
