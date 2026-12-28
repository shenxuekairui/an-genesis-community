import { expect, test } from 'vitest'
import { Ajv } from 'ajv'
import { isProcessSnapshot, processSnapshot, type ProcessRecord, type ProcessSnapshot } from './process.ts'

const record = {
  code: 'E-01', version: 2, kind: 'experiment', execution: 'ended',
  occurred: { localDate: '2026-12-22', precision: 'day' },
  body: '原文含 | 表格与 <标签>，−1.40 V', sections: { interpretation: '待复核' },
  evidence: [{ code: 'S-02', version: 1, location: '第 2 页', status: 'unselected' }],
  events: [{ kind: 'return', occurred: { localDate: null, precision: 'unknown' }, body: '待核', evidence: [] }],
} as const satisfies ProcessRecord
const common = {
  title: '合成研究记录', asOf: '2026-12-23T10:00:00.000Z', distinctRunCount: 1, gaps: ['回传日期未知'], todos: ['复核'],
}
const single = { ...common, scope: 'record', record } as const satisfies ProcessSnapshot
const flow = {
  ...common, scope: 'workflow', code: 'WF-01', version: 3, question: '是否需要复测？', records: [record],
  steps: [
    { action: '执行', state: 'done', records: ['E-01'] },
    { action: '复查原实验', state: 'planned', records: ['E-01'], next: '等待补充证据' },
  ],
} as const satisfies ProcessSnapshot

test('one version can be referenced across steps without adding a run or requiring a method', () => {
  const validate = new Ajv().compile(processSnapshot)
  for (const input of [single, flow, { ...flow, steps: [], records: [], distinctRunCount: 0 }]) {
    expect(validate(input)).toBe(true)
    expect(isProcessSnapshot(input)).toBe(true)
  }
  expect(isProcessSnapshot({ ...flow, steps: [...flow.steps].reverse() })).toBe(true)
  expect(isProcessSnapshot({ ...flow, distinctRunCount: 2 })).toBe(false)
  expect(isProcessSnapshot({ ...single, distinctRunCount: 2 })).toBe(false)
})

test('reject extra fields at every level and invalid evidence status even with an otherwise valid snapshot', () => {
  const evidence = record.evidence[0]
  for (const item of [
    { ...single, spaceId: 'hidden' },
    { ...single, record: { ...record, authorId: 'hidden' } },
    { ...single, record: { ...record, evidence: [{ ...evidence, path: 'hidden' }] } },
    { ...single, record: { ...record, evidence: [{ ...evidence, status: 'attached' }] } },
    { ...flow, steps: [{ ...flow.steps[0], raw: 'hidden' }] },
    { ...flow, asOf: '2026-02-30T00:00:00Z' },
  ]) expect(isProcessSnapshot(item)).toBe(false)
})

test('reject dangling, duplicate and unselected records before rendering', () => {
  for (const item of [
    { ...flow, records: [record, record] },
    { ...flow, records: [record, { ...record, code: 'not-selected' }] },
    { ...flow, records: [{ ...record, code: 'wrong' }] },
    { ...flow, steps: [{ ...flow.steps[0], records: ['E-01', 'E-01'] }] },
    { ...flow, steps: [{ ...flow.steps[0], state: 'unknown' }] },
  ]) expect(isProcessSnapshot(item)).toBe(false)
})
