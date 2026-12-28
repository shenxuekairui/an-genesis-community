import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { FieldInput, FieldVersion } from './field-definition.ts'
import { confirmedQuantity, matchesFieldValue, type FieldValue } from './field-value.ts'

const version: FieldVersion = {
  fieldId: randomUUID(), fieldVersionId: randomUUID(), version: 1, definition: {
    label: '电位', meaning: '相对参照的电位', subject: '电极', method: '合成测量',
    input: { kind: 'quantity', unit: 'V' }, role: 'result', reference: '参照甲', timepoint: '开始时',
  },
}
const entry: FieldValue = {
  fieldVersionId: version.fieldVersionId, status: 'confirmed', disputed: false, evidence: [], role: 'result',
  reference: '参照甲', timepoint: '开始时', detection: 'quantified', value: { kind: 'quantity', raw: '0.00', unit: 'V' },
}

test('an explicit zero keeps its precision while all six nonquantitative results exclude a number', () => {
  expect(confirmedQuantity(version, entry)).toStrictEqual({ raw: '0.00', unit: 'V' })
  for (const detection of ['unrecorded', 'pending', 'received', 'failed', 'not_detected', 'below_loq']) {
    const empty = { ...entry, detection, value: null }
    expect(matchesFieldValue(version, empty)).toBe(true)
    expect(confirmedQuantity(version, empty)).toBeNull()
    expect(matchesFieldValue(version, { ...empty, value: entry.value })).toBe(false)
  }
  expect(matchesFieldValue(version, { ...entry, value: null })).toBe(false)
  for (const raw of ['−1.40', '-1.40', '1.20e-5', '123456789012345678901234.00', '.125']) {
    expect(confirmedQuantity(version, { ...entry, value: { ...entry.value, raw } })).toEqual({ raw, unit: 'V' })
  }
  for (const raw of [0, ' ', null, 'NaN', '∞', '1/2', '=A1', '1 2', '1V', '1.0\u0000', '3.4e']) {
    expect(matchesFieldValue(version, { ...entry, value: { ...entry.value, raw } })).toBe(false)
  }
})

test('a revision, unit, reference or timepoint mismatch cannot produce a comparable quantity', () => {
  for (const patch of [
    { role: 'planned' }, { fieldVersionId: randomUUID() }, { value: { ...entry.value, unit: 'mV' } },
    { reference: '参照乙' }, { timepoint: '结束时' }, { status: 'disputed' }, { spaceId: randomUUID() },
  ]) expect(matchesFieldValue(version, { ...entry, ...patch })).toBe(false)
  for (const change of [{ status: 'pending' }, { status: 'disputed', disputed: true },
    { status: 'rejected' }, { status: 'superseded' }, { disputed: true }]) {
    expect(matchesFieldValue(version, { ...entry, ...change })).toBe(true)
    expect(confirmedQuantity(version, { ...entry, ...change })).toBeNull()
  }
  const { detection, ...plain } = entry
  expect(confirmedQuantity({ ...version, definition: { ...version.definition, role: 'planned' } },
    { ...plain, role: 'planned' })).toBeNull()
})

function accepts(input: FieldInput, value: unknown) {
  const { detection, ...plain } = entry
  return matchesFieldValue({ ...version, definition: { ...version.definition, input } }, { ...plain, value })
}

test('dates preserve their precision, reject normalized invalid days and require an offset for instants', () => {
  const input = { kind: 'datetime' as const }
  for (const raw of ['2024-02-29', '09:03', '23:59:59.001', '2026-12-24T08:15:40+08:00', '2026-12-24T00:15:40Z']) {
    expect(accepts(input, { ...input, raw })).toBe(true)
  }
  for (const raw of ['2025-02-29', '24:00', '09:60', '2026-04-31T12:00:00Z', '2026-12-24T08:15:40']) {
    expect(accepts(input, { ...input, raw })).toBe(false)
  }
})

test('each repeated cell is bound to a distinct column key, even for identically named columns', () => {
  const multiple = { kind: 'multiple' as const, options: ['甲', '乙'] }
  const input: FieldInput = { kind: 'table', columns: [
    { key: 'first', label: '条件', input: multiple },
    { key: 'second', label: '条件', input: { kind: 'quantity', unit: 'V' } },
  ] }
  const a = { key: 'first', value: { kind: 'multiple', raw: ['甲', '乙'] } }
  const b = { key: 'second', value: entry.value }
  expect(accepts(input, { kind: 'table', rows: [[a, b], [b], [a]] })).toBe(true)
  for (const row of [[], [a, a], [{ ...a, key: 'third' }], [{ ...a, key: 'second' }],
    [{ ...b, value: { ...b.value, unit: 'mV' } }], [{ ...a, value: { ...a.value, raw: ['甲', '甲'] } }],
    [{ ...a, value: { ...a.value, raw: ['丙'] } }]]) {
    expect(accepts(input, { kind: 'table', rows: [[a, b], row] })).toBe(false)
  }
})

test('plain text, a single choice and a pinned object remain distinct', () => {
  expect(accepts({ kind: 'text' }, { kind: 'text', raw: '甲\n乙 🌡️' })).toBe(true)
  expect(accepts({ kind: 'text' }, { kind: 'text', raw: '甲\udfff' })).toBe(false)
  const single = { kind: 'single' as const, options: ['甲', '乙'] }
  expect(accepts(single, { kind: 'single', raw: '甲' })).toBe(true)
  expect(accepts(single, { kind: 'single', raw: '丙' })).toBe(false)
  const raw = { kind: 'sample', id: randomUUID(), version: 2 }
  expect(accepts({ kind: 'reference' }, { kind: 'reference', raw })).toBe(true)
  expect(accepts({ kind: 'reference' }, { kind: 'reference', raw: { ...raw, spaceId: randomUUID() } })).toBe(false)
})
