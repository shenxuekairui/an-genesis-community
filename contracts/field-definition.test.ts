import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { Check } from '@sinclair/typebox/value'
import { isFieldDefinition, isFieldVersion, writeField, type FieldDefinition } from './field-definition.ts'

const temperature: FieldDefinition = {
  label: '温度 🌡️', meaning: '温度', subject: '合成浴槽', method: '独立探头', role: 'actual',
  timepoint: '开始前', input: { kind: 'quantity', unit: '°C' },
}

test('creation has no client-assigned key and revision requires both identity and baseline', () => {
  const create = { definition: temperature }
  const fieldId = randomUUID()
  expect(Check(writeField, create)).toBe(true)
  expect(Check(writeField, { ...create, fieldId, baseVersion: 1 })).toBe(true)
  for (const patch of [{ fieldId }, { baseVersion: 1 }, { fieldId, baseVersion: 0 }, { spaceId: randomUUID() },
    { fieldId, baseVersion: 1, fieldVersionId: randomUUID() }]) expect(Check(writeField, { ...create, ...patch })).toBe(false)
})

test('one stable field can pin consecutive versions with different displays and units', () => {
  const a = { fieldId: randomUUID(), fieldVersionId: randomUUID(), version: 1, definition: temperature }
  const b = { ...a, fieldVersionId: randomUUID(), version: 2, definition: {
    ...temperature, label: '浴槽温度', input: { kind: 'quantity', unit: 'K' },
  } }
  expect(isFieldVersion(a)).toBe(true)
  expect(isFieldVersion(b)).toBe(true)
  for (const patch of [{ version: 0 }, { fieldVersionId: a.fieldId }, { fieldId: '' }, { spaceId: randomUUID() }]) {
    expect(isFieldVersion({ ...a, ...patch })).toBe(false)
  }
})

test('labels and units are bounded, nonempty plain text, with no malformed Unicode or embedded controls', () => {
  for (const label of [' ', '\t', '温度\u0000', '温度\n', '\udfff', '\ud800X', '\u202e', 'A'.repeat(257)]) {
    expect(isFieldDefinition({ ...temperature, label })).toBe(false)
    expect(isFieldDefinition({ ...temperature, input: { kind: 'quantity', unit: label } })).toBe(false)
  }
  expect(isFieldDefinition({ ...temperature, role: 'executed' })).toBe(false)
  expect(isFieldDefinition({ ...temperature, input: { kind: 'quantity' } })).toBe(false)
})

test('ambiguous choices are rejected even in a repeated column', () => {
  for (const options of [[], ['甲', '甲'], ['甲', ' 甲 '], ['é', 'e\u0301']]) {
    for (const kind of ['single', 'multiple']) {
      const input = { kind, options }
      expect(isFieldDefinition({ ...temperature, input })).toBe(false)
      expect(isFieldDefinition({ ...temperature, input: { kind: 'table', columns: [
        { key: 'mode', label: '方式', input },
      ] } })).toBe(false)
    }
  }
})
