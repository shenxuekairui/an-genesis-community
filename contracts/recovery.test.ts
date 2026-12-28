import { Ajv } from 'ajv'
import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import {
  backupDownloadParams, backupReady, backupStartRequest, restoreCompleted, restoreStartRequest, restoreValidated,
  type BackupReady, type RestoreCompleted, type RestoreValidated,
} from './recovery.ts'

const ajv = new Ajv()
const id = '00000000-0000-4000-8000-000000000001'
const expiresAt = '2026-12-24T18:01:02.003Z'
const counts = { objects: 11, versions: 15, files: 1, links: 27, external: 1 }

test('only the server selects the account, target and file for each operation', () => {
  const start = { validationId: id, confirmEmpty: true }
  for (const [schema, input] of [
    [backupStartRequest, {}], [backupDownloadParams, { id }], [restoreStartRequest, start],
  ] as const) {
    const validate = ajv.compile(schema)
    expect(validate(input)).toBe(true)
    for (const key of ['actorId', 'spaceId', 'sessionId', 'packageId', 'path', 'sha256', 'overwrite']) {
      const extra = { ...input, [key]: id }
      expect(validate(extra)).toBe(false)
      expect(Check(schema, extra)).toBe(false)
    }
  }
  const confirm = ajv.compile(restoreStartRequest)
  for (const sample of [{}, { validationId: id }, { confirmEmpty: true }, { ...start, confirmEmpty: false },
    { ...start, confirmEmpty: 'true' }, { ...start, validationId: '../x' }, { ...start, validationId: id.replace('4000', '1000') }]) {
    expect(confirm(sample)).toBe(false)
    expect(Check(restoreStartRequest, sample)).toBe(false)
  }
  expect(ajv.compile(backupDownloadParams)({ id: '../../backup' })).toBe(false)
})

test('only completed private copies with measured metadata can be ready', () => {
  const sample: BackupReady = { jobId: id, kind: 'backup', state: 'succeeded', stage: 'ready',
    bytes: 92, sha256: '0'.repeat(64), expiresAt, downloadReady: true }
  const valid = ajv.compile(backupReady)
  expect(valid(sample)).toBe(true)
  for (const change of [{ state: 'cancelled' }, { kind: 'restore' }, { downloadReady: false }, { bytes: 0 },
    { sha256: 'abc' }, { expiresAt: 'never' }, { id }, { url: '/private' }]) expect(valid({ ...sample, ...change })).toBe(false)
})

test('successful preflight never conveys a foreign format, failure, path or object list', () => {
  const sample: RestoreValidated = { validationId: id, expiresAt, packageBytes: 2038, formatVersion: 'eln-backup/1',
    valid: true, supportedFormat: true, isHandoffPackage: false, targetSpaceEmpty: true, targetExistingCount: 0,
    counts, externalCount: 1, warnings: ['EXTERNAL_FILES_NEED_REVIEW'], errors: [] }
  const valid = ajv.compile(restoreValidated)
  expect(valid(sample)).toBe(true)
  for (const change of [{ formatVersion: 'eln-backup/2' }, { formatVersion: 'eln-handoff/1' },
    { isHandoffPackage: true }, { targetSpaceEmpty: false }, { targetExistingCount: 1 }, { errors: ['failure'] },
    { warnings: ['PRIVATE_PATH'] }, { mapping: [] }, { counts: { ...counts, fileIds: [id] } },
    { counts: { ...counts, objects: -1 } }, { packageBytes: Number.MAX_SAFE_INTEGER + 1 }]) {
    expect(valid({ ...sample, ...change })).toBe(false)
  }
})

test('restore completion requires verified totals and excludes host evidence', () => {
  const sample: RestoreCompleted = { jobId: id, kind: 'restore', state: 'succeeded', stage: 'verified',
    counts, remapped: 11, verifiedFiles: 1, externalToCheck: 1 }
  const valid = ajv.compile(restoreCompleted)
  expect(valid(sample)).toBe(true)
  for (const change of [{ stage: 'ready' }, { state: 'running' }, { remapped: 1.2 }, { verifiedFiles: undefined },
    { externalToCheck: -1 }, { evidence: {} }, { validationId: id }]) expect(valid({ ...sample, ...change })).toBe(false)
})
