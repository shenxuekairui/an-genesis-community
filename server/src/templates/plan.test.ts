import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { FieldDefinition, FieldInput } from '../../../contracts/field-definition.ts'
import type { FieldValue } from '../../../contracts/field-value.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { defineField } from '../fields/versions.ts'
import { preparePlan, type HistoricalField } from './plan.ts'

const occurred = { localDate: '2026-12-24', precision: 'day' as const }
const stamp = '2026-12-24T09:00:00.000Z'
const source: RecordDetail = {
  kind: 'experiment', recordId: randomUUID(), revisionId: randomUUID(), version: 5,
  runId: randomUUID(), execution: 'ended', body: '原始正文', sections: {
    plan: '附带旧样品号', result: '实际结果', procedure: '旧日期', interpretation: '结论',
  },
  sourceRefs: [{ sourceId: randomUUID(), version: 3 }], occurred, relatedIds: [randomUUID()],
  filing: 'archived', mergedInto: null, mergedIds: [], createdAt: stamp, modifiedAt: stamp,
  events: [{ kind: 'observation', occurred, body: '观察', id: randomUUID(), recordedAt: stamp }],
}
const temperature = { kind: 'quantity' as const, unit: '°C' }
function field(input: FieldInput, value: FieldValue['value'], role: FieldDefinition['role'] = 'planned') {
  const version = defineField(null, 0, {
    label: '条件', meaning: '合成条件', method: '合成方法', subject: '对象类型', input, role,
  })
  return {
    version, entry: {
      fieldVersionId: version.fieldVersionId, status: 'confirmed' as const, role, disputed: false,
      value, evidence: source.sourceRefs,
    },
  }
}
const planned = field(temperature, { ...temperature, raw: '0.00' })
const result = field(temperature, { ...temperature, raw: '27.5' }, 'result')
const request = (...fields: HistoricalField[]) => ({
  recordId: source.recordId, revisionId: source.revisionId, version: source.version,
  fields: fields.map(item => ({ fieldVersionId: item.version.fieldVersionId, includeProposed: true })),
})

test('copying a prior revision takes only selected structure and planned values, preserving its old unit and zero', () => {
  const current = defineField(planned.version, 1, {
    ...planned.version.definition, label: '已改名', input: { kind: 'quantity', unit: 'K' },
  })
  const selection = request(planned, result)
  selection.fields[1]!.includeProposed = false
  const plan = preparePlan(source, [result, planned], selection)
  expect(plan).toStrictEqual({
    from: { recordId: source.recordId, revisionId: source.revisionId, version: source.version },
    record: { kind: 'plan', execution: 'planned', relatedIds: [source.recordId] },
    fields: [
      { fieldVersionId: planned.version.fieldVersionId, proposed: { ...temperature, raw: '0.00' } },
      { fieldVersionId: result.version.fieldVersionId },
    ],
  })
  expect(preparePlan(source, [planned], request()).fields).toStrictEqual([])
  expect(() => preparePlan(source, [planned], request({ version: current }))).toThrow('INVALID_SELECTION')
  expect(() => preparePlan(source, [planned, { version: current }], request())).toThrow('INVALID_FIELD_HISTORY')
})

test('the copy cannot smuggle in hidden history via a proposed value, a selection or an object', () => {
  const unsafe = [
    result, field({ kind: 'text' }, { kind: 'text', raw: '样品和文件名' }),
    field({ kind: 'datetime' }, { kind: 'datetime', raw: '2026-12-24' }),
    field({ kind: 'reference' }, { kind: 'reference', raw: { kind: 'sample', id: randomUUID(), version: 1 } }),
    field({ kind: 'table', columns: [{ key: 'old', label: '温度', input: temperature }] },
      { kind: 'table', rows: [[{ key: 'old', value: { ...temperature, raw: '27' } }]] }),
    ...[{ disputed: true }, { status: 'pending' as const }, { runId: randomUUID() },
      { timepoint: '旧时点' }, { measurementId: randomUUID() },
      { subjectRef: { kind: 'sample' as const, id: randomUUID(), version: 1 } }]
      .map(change => ({ ...planned, entry: { ...planned.entry, ...change } })),
  ]
  for (const item of unsafe) {
    expect(() => preparePlan(source, [item], request(item))).toThrow('UNSAFE_PROPOSAL')
  }
  const injected = { ...request(planned), execution: 'ended', confirmExecution: true }
  expect(() => preparePlan(source, [planned], injected)).toThrow('INVALID_PLAN')
  expect(() => preparePlan(source, [planned], request(planned, planned))).toThrow('INVALID_SELECTION')
  for (const change of [{ revisionId: randomUUID() }, { recordId: randomUUID() }, { version: 4 }]) {
    expect(() => preparePlan(source, [planned], { ...request(planned), ...change })).toThrow('STALE_PREVIEW')
  }
})

test('the picked choices have no mutable reference back to the historic row', () => {
  const raw = ['甲', '乙']
  const item = field({ kind: 'multiple', options: [...raw] }, { kind: 'multiple', raw })
  const plan = preparePlan(source, [item], request(item))
  raw[0] = '历史变化'
  expect(plan.fields[0]!.proposed).toEqual({ kind: 'multiple', raw: ['甲', '乙'] })
})
