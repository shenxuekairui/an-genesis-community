import { expect, test } from 'vitest'
import { parseCriteria } from './criteria.ts'

test.each(['pH 2.5', 'pH=2.5', 'pH 2.5 pH'])('recognizes a standalone pH expression %s', expression => {
  expect(parseCriteria(expression)).toEqual({ field: { label: 'pH', unit: 'pH', min: '2.5', max: '2.5' } })
})

test('a signed, unit-qualified bound requires no prefix and leaves identifiers alone', () => {
  expect(parseCriteria('电位 >= −1.40 V')).toEqual({ field: { label: '电位', unit: 'V', min: '−1.40' } })
  expect(parseCriteria('电位 < 1e-3 V')).toEqual({ field: { label: '电位', unit: 'V', max: '1e-3', maxExclusive: true } })
  for (const v of ['E-018 2.5', '电位 1.23 V', 'pH 2.5 V', 'A 2.50.csv', '电位 > 0']) expect(parseCriteria(v)).toBeNull()
})
