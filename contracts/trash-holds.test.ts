import { expect, test } from 'vitest'
import type { TrashEntry } from './trash.ts'
import { matchesTrashHolds } from './trash-holds.ts'

const target = { kind: 'record' as const, id: '00000000-0000-4000-8000-000000000001', version: 2 }
const trashId = '00000000-0000-4000-8000-000000000002'
const entry: TrashEntry = { target, trashId, deletedAt: '2026-12-25T00:01:02.123456Z' }
const counts = {
  versions: 2, activeRecords: 0, historicalRecords: 0, activeWorkflows: 0, historicalWorkflows: 0,
  snapshots: 0, folders: 0, files: 0, pendingFiles: 0,
}
const reply = { target, trashId, counts, holds: [] }

test('only the current handle, frozen version and closed read-only response match', () => {
  expect(matchesTrashHolds(entry, reply)).toBe(true)
  for (const change of [{ trashId: target.id }, { target: { ...target, version: 1 } },
    { target: { ...target, id: trashId } }, { counts: { ...counts, versions: 1 } },
    { canDelete: true }, { holds: ['UNRECOGNIZED'] }, { holds: ['ACTIVE_RUN', 'ACTIVE_RUN'] },
    { holds: ['HISTORY'] }, { counts: { ...counts, activeRecords: 1 } }]) {
    expect(matchesTrashHolds(entry, { ...reply, ...change })).toBe(false)
  }
})

test('record-only holds can coexist with counted dependencies and must not suppress them', () => {
  const all = {
    ...reply, counts: { ...counts, activeWorkflows: 2, historicalRecords: 1, snapshots: 1, folders: 2 },
    holds: ['ACTIVE_RUN', 'FOLDER', 'SHARED_REVISION_GROUP', 'EXPORT_SNAPSHOT', 'HISTORY', 'ACTIVE_REFERENCE'],
  }
  expect(matchesTrashHolds(entry, all)).toBe(true)
  for (const reason of all.holds.slice(3)) {
    expect(matchesTrashHolds(entry, { ...all, holds: all.holds.filter(h => h !== reason) })).toBe(false)
  }
})

test('source protection rejects impossible counts and record-only states', () => {
  const source = { ...entry, target: { ...target, kind: 'source' as const } }
  const files = { ...counts, files: 3, pendingFiles: 2 }
  const result = { ...reply, target: source.target, counts: files, holds: ['UPLOAD_INCOMPLETE'] }
  expect(matchesTrashHolds(source, result)).toBe(true)
  for (const change of [{ counts: { ...files, files: 1 } }, { holds: [] },
    { holds: [...result.holds, 'ACTIVE_RUN'] }, { holds: [...result.holds, 'SHARED_REVISION_GROUP'] }]) {
    expect(matchesTrashHolds(source, { ...result, ...change })).toBe(false)
  }
})
