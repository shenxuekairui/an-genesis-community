import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { fieldQuery, isFieldPage } from './field-catalog.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const first = { fieldId: id(1), fieldVersionId: id(2), version: 2, label: '温度',
  meaning: '温度', subject: '浴槽', method: '探头', role: 'planned' }
const second = { ...first, fieldId: id(3), fieldVersionId: id(4), subject: '芯部' }

test('the field catalog paginates by distinct stable keys and contains only summary metadata', () => {
  expect(isFieldPage({ items: [], next: null })).toBe(true)
  expect(isFieldPage({ items: [first, second], next: second.fieldId })).toBe(true)
  expect(isFieldPage({ items: [second], next: null })).toBe(true)
  for (const items of [[first, first], [second, first], [first, { ...second, fieldVersionId: id(2) }],
    [{ ...first, fieldVersionId: id(1) }], [{ ...first, authorId: id(6) }], [{ ...first, version: 0 }]]) {
    expect(isFieldPage({ items, next: null })).toBe(false)
  }
  expect(isFieldPage({ items: [first, second], next: first.fieldId })).toBe(false)
  expect(isFieldPage({ items: [], next: first.fieldId })).toBe(false)
})

test('clients cannot select another space, request an unbounded page or pass a raw sort expression', () => {
  for (const query of [{}, { limit: '1' }, { after: id(4), limit: '100' }]) expect(Check(fieldQuery, query)).toBe(true)
  for (const query of [{ space: id(3) }, { limit: '0' }, { limit: '101' }, { limit: '1.0' }, { after: 'field_id' }]) {
    expect(Check(fieldQuery, query)).toBe(false)
  }
})
