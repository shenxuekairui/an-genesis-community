import { expect, test } from 'vitest'
import { compareDecimal, matchesQuantity, validCriteria, type MatchedValue } from './structured-search.ts'

test('exact decimal order across signs, exponents, zero and values lost to binary floating point', () => {
  const large = '9'.repeat(230)
  for (const [left, right] of [['−.00120', '-12e-4'], ['-0', '+0.000e+' + large], ['2.50', '25e-1']] as const) {
    expect(compareDecimal(left, right)).toBe(0)
  }
  const values = ['-1e' + large, '−1.02', '-1', '-1e-' + large, '0', '1e-' + large, '.9', '1',
    '1.00000000000000000000000001', '1.01', '1.1', '1.2', '2', '11', '1e' + large]
  for (let i = 1; i < values.length; i++) {
    expect(compareDecimal(values[i - 1]!, values[i]!)).toBeLessThan(0)
    expect(compareDecimal(values[i]!, values[i - 1]!)).toBeGreaterThan(0)
  }
})

test('a range needs a unit and ordered, non-empty endpoints, and cannot coerce a missing result to zero', () => {
  const field = { label: '电位', unit: 'V', min: '−1.4', max: '0' }
  expect(validCriteria({ field })).toBe(true)
  for (const patch of [{ unit: undefined }, { max: '-2' }, { min: '0', maxExclusive: true },
    { detection: 'not_detected' }, { min: ' ' }, { min: 'NaN' }, { max: '0 V' }, { spaceId: 'external' }]) {
    expect(validCriteria({ field: { ...field, ...patch } })).toBe(false)
  }
  const value: MatchedValue = { label: '电位', unit: 'V', raw: '-14e-1', status: 'confirmed', detection: 'quantified' }
  expect(matchesQuantity(field, value)).toBe(true)
  expect(matchesQuantity({ ...field, minExclusive: true }, value)).toBe(false)
  expect(matchesQuantity(field, { ...value, unit: 'mV' })).toBe(false)
  expect(matchesQuantity(field, { ...value, raw: '0' })).toBe(true)
  expect(matchesQuantity(field, { ...value, raw: '1e-3000' })).toBe(false)
  expect(matchesQuantity(field, { label: '电位', unit: 'V', status: 'confirmed', detection: 'not_detected' })).toBe(false)
})
