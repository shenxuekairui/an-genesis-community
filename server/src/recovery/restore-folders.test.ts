import { expect, test } from 'vitest'
import type { Folder } from '../../../contracts/catalog.ts'
import { remapFolders } from './restore-folders.ts'
import { planRestoreIds } from './restore-ids.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const folder = (n: number): Folder => ({
  id: uuid(n), label: '相同名称', kind: 'folder', version: 1, removed: false, recordIds: [],
})
const row = { ...folder(1), version: 2, recordIds: [uuid(1), uuid(2)] }
const records = [1, 2].map(n => ({ kind: 'record' as const, id: uuid(n) }))

function plan(...folders: number[]) {
  // ID 1 exists in both namespaces. Reverse the record order on purpose.
  let next = 100
  return planRestoreIds([...records, ...folders.map(n => ({ kind: 'folder' as const, id: uuid(n) }))],
    () => uuid(next--))
}

test('preserves folder order, labels, kinds and versions while sorting new membership IDs', () => {
  const input: Folder[] = [
    { ...folder(3), kind: 'series', version: 4, removed: true },
    { ...row, kind: 'project' },
    { ...folder(4), label: '  🧪' + '测'.repeat(251) + ' ' },
    { ...folder(5), kind: 'tag', version: 3, recordIds: [uuid(1)] },
  ]
  const before = structuredClone(input)
  for (const entry of input) {
    Object.freeze(entry.recordIds)
    Object.freeze(entry)
  }
  Object.freeze(input)
  const ids = plan(1, 3, 4, 5)
  const output = remapFolders(ids, input)
  expect(output).toEqual([
    { ...before[0], id: uuid(97) },
    { ...before[1], id: uuid(98), recordIds: [uuid(99), uuid(100)] },
    { ...before[2], id: uuid(96) },
    { ...before[3], id: uuid(95), recordIds: [uuid(100)] },
  ])
  expect(input).toEqual(before)
  expect(remapFolders(plan(), [])).toEqual([])
})

function rejected(ids: ReturnType<typeof planRestoreIds>, input: Folder[]) {
  expect(() => remapFolders(ids, input)).toThrow(/^INVALID_RESTORE_FOLDERS$/)
}

test('the inventory must match the plan exactly, including removed folders and kind-specific IDs', () => {
  const ids = plan(1, 3)
  rejected(ids, [row])
  rejected(ids, [row, folder(3), folder(4)])
  rejected(ids, [row, { ...row }])
  rejected(ids, [row, folder(2)]) // 2 belongs only to records
  rejected(plan(), [row])
  rejected(plan(1), [])
})

test('rejects duplicate, dangling and wrong-kind references and impossible folder states', () => {
  const ids = plan(1, 3)
  for (const change of [
    { recordIds: [uuid(1), uuid(1)] }, { recordIds: [uuid(3)] }, { recordIds: [uuid(999)] },
    { removed: true }, { version: 1 }, { version: 1, removed: true, recordIds: [] },
    { version: 0 }, { version: 1.5 }, { version: 2_147_483_648 },
    { unexpected: 'synthetic-secret' },
  ]) rejected(ids, [folder(3), { ...row, ...change }])
})

test('counts Unicode code points and rejects whitespace-only, NUL and malformed labels', () => {
  const ids = plan(1)
  const label = '🧪'.repeat(255)
  expect(remapFolders(ids, [{ ...row, label }])[0]?.label).toBe(label)
  for (const invalid of ['', ' \t\u3000\n', label + '测', '前\u0000后', '前\ud800后', '前\udfff后']) {
    rejected(ids, [{ ...row, label: invalid }])
  }
})
