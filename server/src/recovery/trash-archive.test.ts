import { expect, test } from 'vitest'
import { planRestoreIds } from './restore-ids.ts'
import { remapTrash, type BackupTrash } from './trash-archive.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const heads = {
  records: [{ recordId: uuid(1), version: 3 }, { recordId: uuid(2), version: 1 }],
  sources: [{ sourceId: uuid(1), version: 2 }],
}
const record: BackupTrash = {
  kind: 'record', objectId: uuid(1), version: 3, deletedAt: '2024-02-29T23:59:59.123456Z',
}
const source: BackupTrash = {
  kind: 'source', objectId: uuid(1), version: 2, deletedAt: '2026-12-25T00:00:00.000001Z',
}
const plan = planRestoreIds([
  { kind: 'record', id: uuid(1) }, { kind: 'record', id: uuid(2) }, { kind: 'source', id: uuid(1) },
])

function rejected(rows: unknown) {
  expect(() => remapTrash(rows, heads, plan)).toThrow(/^INVALID_RESTORE_TRASH$/)
}

test('maps one head per kind, preserving exact timestamps, versions and order without mutating input', () => {
  const input = Object.freeze([Object.freeze({ ...source }), Object.freeze({ ...record })])
  const mapped = remapTrash(input, heads, plan)
  expect(mapped).toEqual([
    { ...source, objectId: plan.remap('source', source.objectId) },
    { ...record, objectId: plan.remap('record', record.objectId) },
  ])
  expect(mapped[0]!.objectId).not.toBe(mapped[1]!.objectId)
  expect(JSON.stringify(mapped)).not.toContain(record.objectId)
  expect(input).toEqual([source, record])
  expect(remapTrash([], heads, plan)).toEqual([])
})

test('rejects unknown, ambiguous, stale or missing targets and duplicate membership', () => {
  rejected([record, source, { ...record, deletedAt: source.deletedAt }])
  rejected([source, { ...source }])
  rejected([{ ...source, objectId: uuid(2), version: 1 }])
  rejected([{ ...record, objectId: uuid(999) }])
  for (const version of [2, 4, 0, -1, 1.5, 2147483648, '3']) rejected([{ ...record, version }])
  expect(() => remapTrash([record], { ...heads, records: [...heads.records, heads.records[0]!] }, plan))
    .toThrow(/^INVALID_RESTORE_TRASH$/)
  const sourceOnly = planRestoreIds([{ kind: 'source', id: uuid(1) }])
  expect(() => remapTrash([record], heads, sourceOnly)).toThrow(/^INVALID_RESTORE_TRASH$/)
})

test('rejects impossible calendar values and noncanonical precision or zone', () => {
  for (const deletedAt of [
    '0000-01-01T00:00:00.000000Z', '2025-02-29T00:00:00.000000Z', '2024-02-30T00:00:00.000000Z',
    '2024-13-01T00:00:00.000000Z', '2024-03-01T24:00:00.000000Z', '2024-03-01T23:59:60.000000Z',
    '2024-03-01T00:00:00.123Z', '2024-03-01T00:00:00.1234567Z', '2024-03-01T00:00:00.123456+00:00',
    record.deletedAt + '\n', 'private',
  ]) rejected([{ ...record, deletedAt }])
})

test('malformed rows and leaked handles, operation keys or credentials fail with a fixed error', () => {
  for (const value of [null, undefined, {}, record, [null], new Array(1)]) rejected(value)
  for (const change of [
    { kind: 'file' }, { objectId: 'PRIVATE_ID' }, { version: undefined }, { deletedAt: undefined },
    { trashId: uuid(111) }, { operationId: uuid(112) }, { token: 'SECRET' }, { path: 'PRIVATE_PATH' },
    { spaceId: uuid(113) }, { actorId: uuid(114) }, { authorization: 'PRIVATE_GRANT' },
  ]) rejected([{ ...record, ...change }])
  rejected([JSON.parse(JSON.stringify(record).slice(0, -1) + ',"__proto__":{"token":"PRIVATE"}}')])
})
