import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
const count = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const bytes = T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const expiresAt = T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' })
const counts = T.Object({
  objects: count, versions: count, files: count, links: count, external: count,
}, closed)

// The HTTP result has no server file key. Download by job after reauthorization.
export const backupStartRequest = T.Object({}, closed)
export const backupDownloadParams = T.Object({ id }, closed)
export const backupReady = T.Object({
  jobId: id, kind: T.Literal('backup'), state: T.Literal('succeeded'), stage: T.Literal('ready'),
  bytes, sha256: T.String({ pattern: '^[0-9a-f]{64}$' }), expiresAt, downloadReady: T.Literal(true),
}, closed)

// Only successful preflight returns a capability. Other outcomes use the
// error envelope. A response cannot embed a locator, raw warning or filename.
export const restoreValidated = T.Object({
  validationId: id, expiresAt, packageBytes: bytes, formatVersion: T.Literal('eln-backup/1'),
  valid: T.Literal(true), supportedFormat: T.Literal(true), isHandoffPackage: T.Literal(false),
  targetSpaceEmpty: T.Literal(true), targetExistingCount: T.Literal(0), counts, externalCount: count,
  warnings: T.Array(T.Literal('EXTERNAL_FILES_NEED_REVIEW'), { maxItems: 1 }),
  errors: T.Array(T.String(), { maxItems: 0 }),
}, closed)

export const restoreStartRequest = T.Object({ validationId: id, confirmEmpty: T.Literal(true) }, closed)
export const restoreCompleted = T.Object({
  jobId: id, kind: T.Literal('restore'), state: T.Literal('succeeded'), stage: T.Literal('verified'),
  counts, remapped: count, verifiedFiles: count, externalToCheck: count,
}, closed)

export type BackupReady = Static<typeof backupReady>
export type RestoreValidated = Static<typeof restoreValidated>
export type RestoreStartRequest = Static<typeof restoreStartRequest>
export type RestoreCompleted = Static<typeof restoreCompleted>
