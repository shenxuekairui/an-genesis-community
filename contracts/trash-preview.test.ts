import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { matchesTrashPreview, trashPreviewRequest, type TrashImpactCounts, type TrashPreviewRequest } from './trash-preview.ts'

const target: TrashPreviewRequest = { kind: 'source', id: 'c723c1b0-f931-4e4d-b348-ad6f8189c1e6', version: 2 }
const counts: TrashImpactCounts = {
  versions: 2, files: 2, pendingFiles: 1, activeRecords: 1, historicalRecords: 1,
  activeWorkflows: 0, historicalWorkflows: 1, snapshots: 2, folders: 0,
}

test('a source may have pending files, a record may belong to several folders', () => {
  expect(matchesTrashPreview(target, { target, counts })).toBe(true)
  const record = { ...target, kind: 'record' } as const
  expect(matchesTrashPreview(record, { target: record, counts: { ...counts, files: 0, pendingFiles: 0, folders: 3 } })).toBe(true)
  expect(matchesTrashPreview(record, { target: record, counts })).toBe(false)
})

test('no credentials, space selectors, write commands or unsupported targets in a preview', () => {
  for (const change of [{ kind: 'file' }, { version: 0 }, { version: 2.5 }, { version: 2147483648 },
    { id: '../slot' }, { spaceId: target.id }, { token: 'private' }, { confirm: true }, { action: 'purge' }]) {
    expect(Check(trashPreviewRequest, { ...target, ...change })).toBe(false)
  }
})

test('reject mismatched receipts, impossible counts and disclosures', () => {
  for (const other of [{ kind: 'record' }, { version: 1 }, { id: 'c723c1b0-f931-4e4d-b348-ad6f8189c1e7' }]) {
    expect(matchesTrashPreview(target, { target: { ...target, ...other }, counts })).toBe(false)
  }
  for (const extra of [{ files: -1 }, { pendingFiles: 3 }, { folders: 1 }, { versions: 1 },
    { historicalRecords: 0.5 }, { snapshots: undefined }, { fileName: 'private' }, { canPurge: true }]) {
    expect(matchesTrashPreview(target, { target, counts: { ...counts, ...extra } })).toBe(false)
  }
  expect(matchesTrashPreview(target, { target, counts, body: 'private' })).toBe(false)
})
