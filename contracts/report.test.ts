import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import { isReportSnapshot, reportSnapshot, type ReportSnapshot } from './report.ts'

const fact = {
  state: 'quantified', original: '0.00 mM', value: 0, role: 'result', decision: 'confirmed', disputed: false,
} as const
const citation = { code: 'E-01', label: '合成观察', version: 2, analysisVersion: 1 }
const row = { subject: '对照', refs: ['E-01'], result: fact }
const group = { metric: '浓度', unit: 'mM', context: '相同溶剂与温度', rows: [row] }
const statement = { kind: 'hypothesis', text: '可能与条件有关，需复测', refs: ['E-01'] } as const
const example = {
  title: '合成周报', version: 2, selection: '所选记录', asOf: '2026-12-22T00:00:00Z',
  comparisons: [group], citations: [citation], statements: [statement],
} as const satisfies ReportSnapshot
const withResult = (result: object) => ({
  ...example, comparisons: [{ ...group, rows: [{ ...row, result }] }],
})

test('preserve confirmed zero and every non-numeric state independently', () => {
  expect(new Ajv().compile(reportSnapshot)(example)).toBe(true)
  expect(isReportSnapshot(example)).toBe(true)
  for (const state of ['unrecorded', 'pending', 'received', 'failed', 'not_detected', 'below_loq']) {
    expect(isReportSnapshot(withResult({ state }))).toBe(true)
    expect(isReportSnapshot(withResult({ state, value: 0 }))).toBe(false)
  }
  const excluded = { state: 'excluded', original: '0.1 M', reason: '参比不同' }
  expect(isReportSnapshot(withResult(excluded))).toBe(true)
  expect(isReportSnapshot(withResult({ ...excluded, value: 100 }))).toBe(false)
  expect(isReportSnapshot(withResult({ state: 'excluded' }))).toBe(false)
  expect(isReportSnapshot(withResult({ ...fact, value: -1.4, original: '−1.40' }))).toBe(true)
})

test('prevent disputed, planned, undecided and non-finite values from entering numeric results', () => {
  for (const change of [
    { disputed: true }, { decision: 'pending' }, { role: 'planned' }, { role: 'hypothesis' },
    { value: null }, { value: Number.NaN }, { value: Infinity }, { value: '0' }, { value: undefined },
    { path: 'private' },
  ]) expect(isReportSnapshot(withResult({ ...fact, ...change }))).toBe(false)
})

test('claims need approved citations and empty reports can state insufficient evidence', () => {
  const empty = {
    ...example, comparisons: [], citations: [], statements: [{ kind: 'gap', text: '无已确认产率', refs: [] }],
  }
  expect(isReportSnapshot(empty)).toBe(true)
  for (const kind of ['executed', 'exception', 'hypothesis', 'conclusion']) {
    expect(isReportSnapshot({ ...empty, statements: [{ kind, text: '未给出处', refs: [] }] })).toBe(false)
  }
  for (const change of [
    { citations: [] }, { citations: [citation, citation] }, { citations: [citation, { ...citation, code: 'E-02' }] },
    { citations: [{ ...citation, fileId: 'hidden' }] }, { citations: [{ ...citation, analysisVersion: 0 }] },
    { statements: [{ ...statement, refs: ['E-99'] }] }, { statements: [{ ...statement, refs: ['E-01', 'E-01'] }] },
    { asOf: '2026-02-29T12:00:00Z' }, { history: 'private' },
  ]) expect(isReportSnapshot({ ...example, ...change })).toBe(false)
})
