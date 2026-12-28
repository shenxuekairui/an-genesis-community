import { expect, test } from 'vitest'
import type { FieldDefinition } from '../../../contracts/field-definition.ts'
import { defineField, isFieldHistory } from './versions.ts'

const sample = (): FieldDefinition => ({
  label: '温度', meaning: '温度', subject: '合成对象', method: '合成测温', role: 'planned',
  input: { kind: 'quantity', unit: '°C' },
})

test('renaming and changing unit create one successor without aliasing the input or rewriting older values', () => {
  const input = sample()
  const original = defineField(null, 0, input)
  const edited = defineField(original, 1, { ...input, label: '目标温度', input: { kind: 'quantity', unit: 'K' } })
  input.label = '后改'
  input.input = { kind: 'text' }
  expect(original.definition).toEqual(sample())
  expect(edited).toMatchObject({ fieldId: original.fieldId, version: 2, definition: { input: { unit: 'K' } } })
  expect(edited.fieldVersionId).not.toBe(original.fieldVersionId)
  expect(isFieldHistory([original, edited])).toBe(true)
  expect(() => defineField(edited, 1, sample())).toThrow('VERSION_CONFLICT')
  expect(() => defineField(null, 1, sample())).toThrow('VERSION_CONFLICT')
  for (const rows of [[], [edited], [edited, original], [original, original],
    [original, { ...edited, version: 3 }], [original, { ...edited, fieldVersionId: original.fieldVersionId }]]) {
    expect(isFieldHistory(rows)).toBe(false)
  }
})

test('a new semantic target, role or reference cannot borrow the old key even with an identical name', () => {
  const initial = defineField(null, 0, sample())
  for (const patch of [{ meaning: '温差' }, { subject: '另一对象' }, { method: '另一方法' }, { reference: '新参照' },
    { timepoint: '完成时' }, { role: 'actual' }, { input: { kind: 'text' } }]) {
    const changed = { ...sample(), ...patch }
    expect(() => defineField(initial, 1, changed)).toThrow('NEW_FIELD_REQUIRED')
    const different = defineField(null, 0, changed)
    expect(different.fieldId).not.toBe(initial.fieldId)
    expect(isFieldHistory([initial, { ...different, fieldId: initial.fieldId, version: 2 }])).toBe(false)
  }
})

test('reordering a repeated table preserves column identity but assigning a new type does not', () => {
  const a = { key: 'a', label: '条件', input: { kind: 'text' } }
  const b = { key: 'b', label: '条件', input: { kind: 'quantity', unit: 's' } }
  const withColumns = (...columns: object[]) => ({ ...sample(), input: { kind: 'table', columns } })
  const first = defineField(null, 0, withColumns(a, b))
  const next = defineField(first, 1, withColumns(b, a))
  expect(isFieldHistory([first, next])).toBe(true)
  expect(() => defineField(next, 2, withColumns({ ...a, input: b.input }, b))).toThrow('NEW_FIELD_REQUIRED')
})
