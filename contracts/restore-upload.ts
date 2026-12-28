import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'

// Select exactly these fields from the HTTP headers. The digest is a
// lookup hint only. Check account ownership and measure the actual file.
export const restoreUpload = T.Object({
  'content-type': T.Literal('application/octet-stream'),
  'content-length': T.String({ pattern: '^[1-9][0-9]{0,8}$' }),
  'x-backup-sha256': T.String({ pattern: '^[0-9a-f]{64}$' }),
  'idempotency-key': id,
}, { additionalProperties: false })

export type RestoreUpload = Static<typeof restoreUpload>
export const maxBackupBytes = 512 * 1048576

export function isRestoreUpload(headers: unknown): headers is RestoreUpload {
  return Check(restoreUpload, headers) && Number(headers['content-length']) <= maxBackupBytes
}
