import { expect, test } from 'vitest'
import { planRestoreIds } from './restore-ids.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const items = [{ kind: 'record', id: id(1) }] as const
const groups = { eventIds: [id(2)], operationIds: [id(3)] }

test('operation and event IDs are private and stable within exactly one restore', () => {
  const plan = planRestoreIds(items, undefined, groups)
  const event = plan.privateId('event', id(2))
  const operation = plan.privateId('operation', id(3))
  expect(new Set([plan.remap('record', id(1)), event, operation]).size).toBe(3)
  expect(plan.privateId('event', id(2))).toBe(event)
  expect(plan.privateId('operation', id(3))).toBe(operation)
  expect(planRestoreIds(items, undefined, groups).privateId('event', id(2))).not.toBe(event)
  expect(plan.mapping()).toEqual([{ ref: 'ref-1', before: 'obj-1', after: 'obj-2' }])
  expect(() => plan.privateId('event', id(3))).toThrow(/^INVALID_RESTORE_IDS$/)
})

test('reserve old IDs before any new allocation and reject duplicate or malformed private keys', () => {
  for (const collision of [1, 2, 3, 4]) {
    expect(() => planRestoreIds(items, () => id(collision), groups)).toThrow(/^INVALID_RESTORE_IDS$/)
  }
  for (const eventIds of [[id(2), id(2)], ['not-an-id']]) {
    expect(() => planRestoreIds(items, undefined, { ...groups, eventIds })).toThrow(/^INVALID_RESTORE_IDS$/)
  }
})
