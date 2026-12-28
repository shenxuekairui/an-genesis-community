import { expect, test } from 'vitest'
import { isRestoreUpload, maxBackupBytes } from './restore-upload.ts'

const headers = {
  'content-type': 'application/octet-stream',
  'content-length': String(maxBackupBytes),
  'x-backup-sha256': 'a'.repeat(64),
  'idempotency-key': '00000000-0000-4000-8000-000000000001',
}

test('restore upload binds one operation and one measured private file', () => {
  expect(isRestoreUpload(headers)).toBe(true)
  for (const field of Object.keys(headers)) {
    expect(isRestoreUpload({ ...headers, [field]: undefined })).toBe(false)
  }
  for (const value of ['', '0', '01', '-1', '1.0', '1e3', '2,2', 2, String(maxBackupBytes + 1)]) {
    expect(isRestoreUpload({ ...headers, 'content-length': value })).toBe(false)
  }
})

test('reject mixed or caller-selected scope, location, content framing or digest', () => {
  for (const change of [{ actor: 'other' }, { target: 'other' }, { path: '../file' }, { 'content-type': 'text/plain' },
    { 'x-backup-sha256': 'A'.repeat(64) }, { 'x-backup-sha256': '1'.repeat(63) }, { 'idempotency-key': 'other' },
    { 'transfer-encoding': 'chunked' }, { 'content-encoding': 'gzip' }]) {
    expect(isRestoreUpload({ ...headers, ...change })).toBe(false)
  }
})
