import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { id } from '../../../contracts/identity.ts'
import { restoreEvidence } from '../../../contracts/restore-snapshot.ts'
import { planRestoreIds } from './restore-ids.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const record = { kind: 'record', id: uuid(1) } as const
const file = { kind: 'file', id: uuid(2) } as const

function invalid(work: () => unknown) {
  let error: unknown
  try { work() } catch (caught) { error = caught }
  expect(error).toBeInstanceOf(Error)
  if (error instanceof Error) {
    expect(error.message).toBe('INVALID_RESTORE_IDS')
    expect(error.cause).toBeUndefined()
    expect([error.stack, JSON.stringify(error)].join(' ')).not.toMatch(/synthetic-secret|00000000-0000-4000/)
  }
}

test('one old UUID in different tables gets independent targets and only pseudonyms leave the plan', () => {
  const plan = planRestoreIds([record, { kind: 'file', id: record.id }])
  const mapping = plan.mapping()
  expect(Check(restoreEvidence.properties.mapping, mapping)).toBe(true)
  expect(mapping).toHaveLength(2)
  for (const key of ['ref', 'before', 'after'] as const) {
    expect(new Set(mapping.map(row => row[key])).size).toBe(2)
  }
  const ids = (['record', 'file'] as const).map(kind => {
    const next = plan.remap(kind, record.id)
    expect(Check(id, next)).toBe(true)
    expect(next).not.toBe(record.id)
    const before = plan.before(kind, record.id)
    const after = plan.after(kind, next)
    expect(before.ref).toBe(after.ref)
    expect(mapping).toContainEqual({ ref: before.ref, before: before.alias, after: after.alias })
    return next
  })
  expect(new Set(ids).size).toBe(2)
  for (const value of [record.id, ...ids]) expect(JSON.stringify(plan)).not.toContain(value)
})

test('input changes and edits to returned mapping cannot redirect a lookup', () => {
  const item = { kind: 'record' as const, id: String(record.id) }
  const plan = planRestoreIds([item], () => uuid(3))
  const expected = structuredClone(plan.mapping())
  item.id = uuid(4)
  const rows = plan.mapping()
  Reflect.set(rows[0]!, 'after', 'obj-999')
  Reflect.set(rows, 'length', 0)
  expect(plan.mapping()).toEqual(expected)
  expect(plan.remap('record', record.id)).toBe(uuid(3))
  invalid(() => plan.remap('record', item.id))
  invalid(() => plan.remap('file', record.id))
  invalid(() => plan.before('record', uuid(3)))
  invalid(() => plan.after('record', record.id))
  invalid(() => plan.after('file', uuid(3)))
})

test('rejects missing or repeated declarations, credentials and invalid UUIDs', () => {
  for (const input of [
    [], [record, { ...record }], [{ ...record, id: 'synthetic-secret' }],
    [{ ...record, kind: 'account' }], [{ ...record, token: 'synthetic-secret' }],
  ]) invalid(() => planRestoreIds(input as Parameters<typeof planRestoreIds>[0]))
})

test('allocation cannot reuse even a later old ID, collide across tables or expose private errors', () => {
  for (const pair of [[record.id, uuid(3)], [file.id, uuid(3)], [uuid(3), uuid(3)], ['synthetic-secret', uuid(3)]]) {
    invalid(() => planRestoreIds([record, file], () => pair.shift()!))
  }
  invalid(() => planRestoreIds([record], () => { throw new Error('synthetic-secret') }))
})
