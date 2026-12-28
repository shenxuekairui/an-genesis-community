import { expect, test } from 'vitest'
import type { ReportResult, ReportSnapshot } from '../../../../contracts/report.ts'
import { comparisonPage } from './comparison.ts'

const zero = {
  state: 'quantified', role: 'actual', decision: 'confirmed', disputed: false, value: 0, original: '0.000',
} as const
const display = { filter: 'all', page: 1, showCommon: false } as const
const group = (...values: ReportResult[]): ReportSnapshot['comparisons'][number] => ({
  metric: '目标物浓度', context: '相同条件', unit: 'M',
  rows: values.map((result, i) => ({ subject: '对象' + i, result, refs: ['E-1'] })),
})

test('never hide equal results, mixed roles, missing states, duplicated labels or singletons as shared conditions', () => {
  const measured = { ...zero, role: 'result' } as const
  const gap = { state: 'unrecorded' } as const
  const duplicate = group(zero, zero)
  const groups = [group(measured, measured), group(zero, measured), group(gap, gap),
    { ...duplicate, rows: duplicate.rows.map(row => ({ ...row, subject: '同名' })) }, group(zero)]
  const view = comparisonPage(groups, display)
  expect(view.hasCommon).toBe(false)
  expect(view.sections.map(section => section.group)).toEqual(groups)
})

test('zero filter includes common zero, without changing frozen values or using rounded display strings', () => {
  const common = group(zero, { ...zero, original: '0 mM' })
  const different = group(zero, { ...zero, value: 0.000001 })
  const groups = [common, different]
  expect(comparisonPage(groups, display).sections.map(item => item.group)).toEqual([different])
  const { sections, page } = comparisonPage(groups, { ...display, filter: 'zero', page: 100 })
  expect(page).toBe(1)
  expect(sections.map(item => item.rows)).toEqual([[different.rows[0]], common.rows])
  expect(groups[1]!.rows).toHaveLength(2)
})

test('status filtering never turns a partial group into a shared condition or drops accepted rows across pages', () => {
  const groups = [group(...Array.from({ length: 45 }, (_, i) => i % 4 ? zero : { state: 'failed' } as const))]
  const filtered = { ...display, filter: 'quantified' } as const
  const first = comparisonPage(groups, filtered)
  const second = comparisonPage(groups, { ...filtered, page: 2 })
  expect(first.hasCommon).toBe(false)
  expect(first.pages).toBe(2)
  expect([...first.sections, ...second.sections].flatMap(section => section.rows)).toEqual(
    groups[0]!.rows.filter(row => row.result.state === 'quantified'))
})
