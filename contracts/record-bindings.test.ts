import { expect, test } from 'vitest'
import { Check } from '@sinclair/typebox/value'
import { createWithBindings, isRecordBindings, patchWithBindings } from './record-bindings.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const row = { fieldVersionId: id(1), entry: {
  fieldVersionId: id(1), role: 'planned', status: 'confirmed', disputed: false,
  value: { kind: 'quantity', raw: '0.00', unit: '°C' }, evidence: [],
} }
const record = { kind: 'experiment' }
const bindings = { fields: [row] }

test('new record forms do not relax legacy access or accept substituted field identities', () => {
  expect(Check(createWithBindings, record)).toBe(true)
  expect(Check(createWithBindings, { record, bindings })).toBe(true)
  expect(Check(createWithBindings, { ...record, bindings })).toBe(false)
  expect(isRecordBindings(bindings)).toBe(true)
  expect(isRecordBindings({ fields: [], template: { templateId: id(2), version: 1 } })).toBe(true)
  for (const fields of [[], [row, row], [{ ...row, fieldVersionId: id(2) }], [{ ...row, definition: {} }]]) {
    expect(isRecordBindings({ fields })).toBe(false)
  }
})

test('copy selects a revision and slots only, and clearing fields is an explicit reasoned change', () => {
  const copyPlan = { recordId: id(2), revisionId: id(3), version: 1, fields: [{ fieldVersionId: id(1), includeProposed: true }] }
  expect(Check(createWithBindings, { copyPlan })).toBe(true)
  for (const invalid of [{ copyPlan, record }, { copyPlan: { ...copyPlan, fields: [row] } },
    { copyPlan: { ...copyPlan, body: 'not allowed' } }]) expect(Check(createWithBindings, invalid)).toBe(false)
  expect(Check(patchWithBindings, { baseVersion: 1, changes: { body: '原格式' } })).toBe(true)
  const patch = { baseVersion: 1, reason: '核准', bindings: null }
  expect(Check(patchWithBindings, patch)).toBe(true)
  expect(Check(patchWithBindings, { ...patch, bindings })).toBe(true)
  expect(Check(patchWithBindings, { ...patch, changes: { body: 'x' } })).toBe(false)
  expect(Check(patchWithBindings, { baseVersion: 1, bindings: null })).toBe(false)
})
