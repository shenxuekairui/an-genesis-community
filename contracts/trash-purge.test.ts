import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { trashPurgeRequest, trashPurged } from './trash-purge.ts'

const target = { kind: 'record', id: '00000000-0000-4000-8000-000000000001', version: 2 }
const trashId = '00000000-0000-4000-8000-000000000002'
const counts = {
  versions: 2, activeRecords: 0, historicalRecords: 0, activeWorkflows: 0, historicalWorkflows: 0,
  snapshots: 0, folders: 0, files: 0, pendingFiles: 0,
}
const preview = { target, trashId, counts, holds: [] }

test('a restore confirmation or a partial impact cannot authorize permanent removal', () => {
  const body = { preview, confirmPermanent: true, acknowledgeCopies: true }
  expect(Check(trashPurgeRequest, body)).toBe(true)
  for (const input of [{ confirm: true }, { preview, confirmPermanent: true }, { preview, acknowledgeCopies: true },
    { ...body, confirmPermanent: false }, { ...body, acknowledgeCopies: 'true' }, { ...body, spaceId: trashId },
    { ...body, preview: { target, counts, holds: [] } }, { ...body, preview: { ...preview, counts: {} } },
    { ...body, preview: { ...preview, force: true } }]) expect(Check(trashPurgeRequest, input)).toBe(false)
})

test('receipt names only the record version and handle', () => {
  const result = { trashId, target, purged: true }
  expect(Check(trashPurged, result)).toBe(true)
  for (const change of [{ target: { ...target, kind: 'source' } }, { purged: false }, { body: 'x' }]) {
    expect(Check(trashPurged, { ...result, ...change })).toBe(false)
  }
})
