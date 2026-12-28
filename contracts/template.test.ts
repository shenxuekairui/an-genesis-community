import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import { isTemplateSnapshot, templateSnapshot, type TemplateSnapshot } from './template.ts'

const prepare = {
  action: '准备对照', optional: false, dependsOn: [], inputs: ['待测材料'], outputs: ['对照组'], fields: [],
}
const compare = {
  action: '比较', optional: false, dependsOn: [1, 2], inputs: ['对照组', '处理组'], outputs: ['差异'],
  experiment: { title: '通用比较', version: 2 }, rule: '条件不同则分列',
  fields: [
    { label: '偏移', unit: 'mV', proposed: { role: 'planned', value: 0 } },
    { label: '启用补偿', proposed: { role: 'planned', value: false } },
    { label: '重复次数' },
  ],
} as const
const method = {
  scope: 'method', title: '对照方案', version: 3, execution: 'planned',
  steps: [prepare, { ...prepare, action: '准备处理组', outputs: ['处理组'] }, compare],
} as const satisfies TemplateSnapshot

test('planned parallel branches can converge in any display order without changing the source', () => {
  expect(new Ajv().compile(templateSnapshot)(method)).toBe(true)
  const before = structuredClone(method)
  expect(isTemplateSnapshot(method)).toBe(true)
  expect(isTemplateSnapshot({ ...method, steps: [{ ...compare, dependsOn: [2, 3] }, ...method.steps.slice(0, 2)] })).toBe(true)
  expect(method).toEqual(before)
})

test('reject execution, source, hidden metadata and actual defaults even in nested objects', () => {
  for (const extra of [
    { recordId: 'E-018' }, { sample: 'L-18' }, { retryOf: 1 }, { sourceRefs: [] }, { files: [] },
    { path: 'PRIVATE_PATH' }, { person: 'PRIVATE_USER' }, { comments: 'PRIVATE_DISCUSSION' },
  ]) {
    for (const value of [
      { ...method, ...extra },
      { ...method, steps: [{ ...prepare, ...extra }] },
      { ...method, steps: [{ ...prepare, fields: [{ label: '指标', ...extra }] }] },
      { ...method, steps: [{ ...prepare, experiment: { title: '配置', version: 1, ...extra } }] },
      { ...method, steps: [{ ...prepare, fields: [
        { label: '指标', proposed: { role: 'planned', value: 1, ...extra } },
      ] }] },
    ]) expect(isTemplateSnapshot(value)).toBe(false)
  }
  for (const role of ['actual', 'result', 'interpretation']) {
    const fields = [{ label: '指标', proposed: { role, value: 1 } }]
    expect(isTemplateSnapshot({ ...method, steps: [{ ...prepare, fields }] })).toBe(false)
  }
  expect(isTemplateSnapshot({ ...method, execution: 'ended' })).toBe(false)
})

test('reject missing, repeated and cyclic links, including a disconnected cycle', () => {
  for (const edges of [[], [[0]], [[1]], [[2]], [[], [1, 1]], [[2], [1]], [[], [3], [2]], [[2], [3], [1]]]) {
    const steps = edges.map(dependsOn => ({ ...prepare, dependsOn }))
    expect(isTemplateSnapshot({ ...method, steps })).toBe(false)
  }
  const steps = Array.from({ length: 12000 }, (_, i) => ({ ...prepare, dependsOn: i ? [i] : [] }))
  expect(isTemplateSnapshot({ ...method, steps })).toBe(true)
})
