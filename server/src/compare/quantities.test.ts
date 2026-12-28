import { expect, test } from 'vitest'
import { compareQuantities, detectionLabels, filterComparisons, type QuantityFact } from './quantities.ts'

const base: QuantityFact = {
  subject: 'R-1', refs: ['R-1', 'R-1'], metric: '浓度', meaning: '物质的量浓度', object: '苹果酸', method: '配制',
  raw: '0.1', unit: 'M', role: 'actual', decision: 'confirmed', disputed: false, detection: 'quantified',
}
const group = (...changes: Partial<QuantityFact>[]) => compareQuantities(changes.map(c => ({ ...base, ...c })))
const result = (change: Partial<QuantityFact>) => group(change)[0]!.rows[0]!.result

test('AC26 · 同物质按白名单换算，保留原表达，大小写及未约定单位不猜测', () => {
  const groups = group({}, { metric: '新名称', raw: '100', unit: 'mM' }, { raw: '1e-1', unit: 'mol/L' },
    { raw: '100.00', unit: 'mmol/L' }, { unit: 'mm' }, { unit: 'mg/mL' })
  expect(groups.map(g => g.unit)).toEqual(['mM', 'mm', 'mg/mL'])
  expect(groups[0]!.rows.map(r => r.result)).toEqual(
    ['0.1 M', '100 mM', '1e-1 mol/L', '100.00 mmol/L'].map(original => ({
      state: 'quantified', value: 100, original, role: 'actual', decision: 'confirmed', disputed: false,
    })))
  expect(groups[0]!.rows[0]!.refs).toEqual(['R-1'])
  expect(result({ object: '未知' })).toMatchObject({ state: 'excluded', reason: expect.stringContaining('物质') })
})

test('AC26 · 同名不同含义、对象或版本、方法、时点、角色和参比各自分组', () => {
  const changes: Partial<QuantityFact>[] = [
    {}, { object: '酒石酸' }, { meaning: '另一指标' }, { method: '滴定' }, { role: 'result' },
    { timepoint: '结束' }, { target: 'sample/a/1' }, { target: 'sample/a/2' }, { reference: '内标' },
  ]
  expect(group(...changes)).toHaveLength(changes.length)
  const v = { metric: '电位', meaning: '电极电位', unit: 'V', raw: '−1.40' }
  const groups = group({ ...v, reference: 'Ag/AgCl' }, { ...v, reference: 'SCE' }, v, { ...v, reference: '未知' })
  expect(groups).toHaveLength(4)
  expect(groups[0]!.rows[0]!.result).toMatchObject({ state: 'quantified', value: -1.4, original: '−1.40 V' })
  expect(groups[1]!.context).toContain('SCE')
  for (const g of groups.slice(2)) expect(g.rows[0]!.result).toMatchObject({
    state: 'excluded', reason: expect.stringContaining('参比'), original: '−1.40 V',
  })
})

test('AC27 · 六种非定量状态互不替代，筛选不改底稿，明确的零保留单位', () => {
  const { raw: _, ...nonNumeric } = base
  const states = Object.keys(detectionLabels) as (keyof typeof detectionLabels)[]
  const comparisons = compareQuantities([
    ...states.map(detection => ({ ...nonNumeric, detection })), { ...base, raw: '0.00' },
  ])
  const snapshot = { title: '合成', version: 1, asOf: '2026-12-22T00:00:00Z', selection: '手选',
    comparisons, citations: [{ code: 'R-1', version: 1, label: '一' }], statements: [] }
  for (const state of states) {
    expect(filterComparisons(snapshot, [state]).flatMap(g => g.rows.map(r => r.result))).toEqual([{ state }])
  }
  expect(filterComparisons(snapshot, ['quantified'])[0]!.rows[0]!.result).toMatchObject({
    state: 'quantified', value: 0, original: '0.00 M',
  })
  expect(filterComparisons(snapshot, []).flatMap(g => g.rows)).toHaveLength(7)
})

test('AC27 · 争议、非确认值、非实测角色、精度损失与下溢均明确排除', () => {
  const changes: Partial<QuantityFact>[] = [
    { disputed: true }, { disputed: null }, { decision: 'disputed' }, { decision: 'pending' }, { decision: 'superseded' },
    { decision: 'rejected' }, { role: 'planned' }, { role: 'hypothesis' }, { role: 'observation' },
    { role: 'interpretation' }, { raw: '1e-600' }, { raw: '1e600' }, { raw: '9007199254740993' },
    { raw: '' }, { unit: '' }, { raw: '0', blocked: '计划尚未执行' },
  ]
  for (const change of changes) {
    const row = result(change)
    expect(row, JSON.stringify(change)).toMatchObject({ state: 'excluded', reason: expect.any(String) })
    expect(row).not.toHaveProperty('value')
  }
  expect(result({ raw: '0', disputed: true })).toMatchObject({ original: '0 M', reason: expect.stringContaining('争议') })
  for (const flag of [{ disputed: true }, { decision: 'disputed' as const }]) {
    expect(result(flag)).toMatchObject({ state: 'excluded', reason: '有争议，待裁决' })
  }
  expect(result({ raw: '0.00029' })).toMatchObject({ value: 0.29 })
})
