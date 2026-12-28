import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { moveToTrash, restoreTrash, trashEntry, trashPage, trashQuery, trashRestored, trashSummaryPage } from './trash.ts'

const id = '00000000-0000-4000-8000-000000000001'
const trashId = '00000000-0000-4000-8000-000000000002'
const target = { kind: 'record', id, version: 1 }
const counts = {
  versions: 1, activeRecords: 0, historicalRecords: 0, activeWorkflows: 0, historicalWorkflows: 0,
  folders: 0, snapshots: 0, files: 0, pendingFiles: 0,
}
const preview = { target, counts }
const entry = { target, trashId, deletedAt: '2026-12-25T00:01:02.123456Z' }

test('trash operations require full impact and literal confirmation with no purge or account override', () => {
  expect(Check(moveToTrash, { preview, confirm: true })).toBe(true)
  expect(Check(moveToTrash, { preview: { target }, confirm: true })).toBe(false)
  expect(Check(restoreTrash, { confirm: true })).toBe(true)
  for (const body of [{}, { confirm: false }, { confirm: 'true' }, { confirm: true, purge: true },
    { confirm: true, spaceId: id }]) {
    expect(Check(moveToTrash, { preview, ...body })).toBe(false)
    expect(Check(restoreTrash, body)).toBe(false)
  }
})

test('trash handles, cursor, timestamp precision and restore receipt stay separate from target identity', () => {
  expect(Check(trashEntry, entry)).toBe(true)
  expect(Check(trashEntry, { ...entry, deletedAt: new Date(0).toISOString() })).toBe(false)
  expect(Check(trashPage, { items: [entry], nextCursor: null })).toBe(true)
  expect(Check(trashQuery, { after: trashId, limit: '100' })).toBe(true)
  for (const limit of ['0', '01', '101', '-1']) expect(Check(trashQuery, { limit })).toBe(false)
  expect(Check(trashRestored, { trashId, target, restored: true })).toBe(true)
  expect(Check(trashRestored, { ...entry, restored: true })).toBe(false)
})

test('only the opt-in summary page carries bounded single-line display hints', () => {
  expect(Check(trashQuery, { summary: 'true', limit: '10' })).toBe(true)
  expect(Check(trashQuery, { summary: 'false' })).toBe(false)
  const page = (summary: string) => ({ items: [{ ...entry, summary }], nextCursor: null })
  expect(Check(trashPage, page('文字'))).toBe(false)
  expect(Check(trashSummaryPage, { items: [entry], nextCursor: null })).toBe(false)
  expect(Check(trashSummaryPage, page('🧪'.repeat(80)))).toBe(true)
  for (const hint of ['', '文'.repeat(81), '🧪'.repeat(81), '甲\n乙', '甲\u202e乙', '\ud800']) {
    expect(Check(trashSummaryPage, page(hint))).toBe(false)
  }
})
