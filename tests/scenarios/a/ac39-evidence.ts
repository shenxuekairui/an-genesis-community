import { isDeepStrictEqual } from 'node:util'
import { Ajv } from 'ajv'
import { Type as T, type Static } from '@sinclair/typebox'
import { deviceSnapshot, type DeviceSnapshot } from '../../../contracts/device-snapshot.ts'
import { compareUpgradeSnapshots } from '../../device/n13/checker.ts'
import { sha256Hex } from './synthetic-media.ts'
import type { DeviceExpectationManifest, ObservedDeviceRun, ValidationViolation } from './types.ts'

const closed = { additionalProperties: false }
const positive = T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const alias = deviceSnapshot.properties.partitionAlias
const digest = deviceSnapshot.properties.certificateSha256
const revision = { draftId: alias, revision: positive, textSha256: digest }
const historyEntry = T.Object({ revision: positive, textSha256: digest, entrySha256: digest }, closed)

// Observed separately before and after, while offline. Identifiers are snapshot
// aliases. Hash the pending alias for correlation, never include an operation key,
// original file, record body, credential or device identifier in these fields.
const evidence = T.Object({
  versionCode: positive,
  partitionAlias: alias,
  receipts: T.Array(T.Object({
    ...revision, state: T.Literal('confirmed'), recordSha256: digest, receiptSha256: digest,
  }, closed), { minItems: 1 }),
  pending: T.Array(T.Object({ ...revision, keySha256: digest }, closed), { minItems: 1 }),
  photos: T.Array(T.Object({
    draftId: alias, revision: positive, localFileId: alias, bytes: positive, sha256: digest,
    original: T.Literal(true), decodedMediaType: T.Union([
      T.Literal('image/png'), T.Literal('image/jpeg'), T.Literal('image/webp'),
      T.Literal('image/heif'), T.Literal('image/heic'),
    ]),
    width: positive, height: positive,
  }, closed), { minItems: 1 }),
  histories: T.Array(T.Object({
    draftId: alias, versions: T.Array(historyEntry, { minItems: 2 }),
  }, closed), { minItems: 1 }),
  conflict: T.Object({
    draftId: alias, revision: positive, recordSha256: digest, state: T.Literal('conflict'),
    baseVersion: positive, baseRevisionSha256: digest, currentVersion: positive, currentRevisionSha256: digest,
    localBodySha256: digest, editSha256: digest,
  }, closed),
}, closed)
export type Ac39Evidence = Static<typeof evidence>

const observationFields = {
  usedUninstallReinstall: T.Boolean(), beforeEvidence: evidence, afterEvidence: evidence,
}
const validator = new Ajv({ ownProperties: true })
type Observations = Omit<ObservedDeviceRun['ac39'], 'before' | 'after'>
export const isAc39Observations = validator.compile<Observations>(T.Object(observationFields, closed))
const valid = validator.compile(T.Object({
  before: T.Unknown(), after: T.Unknown(), ...observationFields,
}, closed))

function bind(snapshot: DeviceSnapshot, observed: Ac39Evidence) {
  if (snapshot.versionCode !== observed.versionCode || snapshot.partitionAlias !== observed.partitionAlias) return
  const drafts = new Map(snapshot.drafts.map(d => [d.id, d]))
  const histories = new Map(observed.histories.map(h => [h.draftId, h.versions]))
  if (histories.size !== observed.histories.length) return
  for (const [id, versions] of histories) {
    const draft = drafts.get(id)
    if (!draft || versions.length !== draft.revision || versions.at(-1)?.textSha256 !== draft.textSha256 ||
      versions.some((entry, i) => entry.revision !== i + 1) ||
      new Set(versions.map(v => v.entrySha256)).size !== versions.length) return
  }
  for (const draft of drafts.values()) {
    if (draft.revision > 1 && !histories.has(draft.id)) return
  }
  // A pinned delivery can belong to an earlier local revision. Do not
  // silently migrate its status to a newer, unsent head.
  function matches(row: { draftId: string, revision: number, textSha256: string }) {
    const draft = drafts.get(row.draftId)
    if (!draft) return false
    const saved = row.revision === draft.revision ? draft : histories.get(row.draftId)?.[row.revision - 1]
    return saved?.textSha256 === row.textSha256
  }
  const receipts = new Map(observed.receipts.map(r => [r.recordSha256, r]))
  const position = (r: { draftId: string, revision: number }) => r.draftId + '/' + r.revision
  const delivered = new Set(observed.receipts.map(position))
  if (receipts.size !== observed.receipts.length || delivered.size !== receipts.size ||
    new Set(observed.receipts.map(r => r.receiptSha256)).size !== receipts.size ||
    observed.receipts.some(r => !matches(r))) return

  const keys = new Map(snapshot.drafts.flatMap(d => d.pendingKeys.map(key => [sha256Hex(key), d.id] as const)))
  const pending = new Map(observed.pending.map(p => [p.keySha256, p]))
  if (pending.size !== observed.pending.length || pending.size !== keys.size) return
  for (const [key, row] of pending) {
    if (keys.get(key) !== row.draftId || !matches(row) || delivered.has(position(row))) return
  }

  const photos = new Map(observed.photos.map(p => [p.localFileId, p]))
  if (photos.size !== observed.photos.length) return
  const photographed = new Set<string>()
  for (const photo of photos.values()) {
    const draft = drafts.get(photo.draftId)
    const slot = draft?.slots.find(s => s.localFileId === photo.localFileId)
    if (!slot || draft?.revision !== photo.revision || slot.bytes !== photo.bytes || slot.sha256 !== photo.sha256) return
    photographed.add(position(photo))
  }
  // Both the already delivered note and the offline queue need a readable
  // original. A binary attachment on an unrelated draft proves neither.
  if (!observed.receipts.some(r => photographed.has(position(r)) && drafts.get(r.draftId)?.pendingKeys.length === 0) ||
    !observed.pending.some(p => photographed.has(position(p)))) return

  const { conflict } = observed
  const origin = receipts.get(conflict.recordSha256)
  if (!origin || position(origin) !== position(conflict) ||
    conflict.currentVersion <= conflict.baseVersion || conflict.baseRevisionSha256 === conflict.currentRevisionSha256) return
  return { histories, receipts, pending, photos, conflict }
}

export function validateAc39(expected: Pick<DeviceExpectationManifest, 'ac39UninstallReinstallForbidden'>,
  observed: ObservedDeviceRun['ac39'],
  violations: ValidationViolation[]) {
  function reject(path: string, message: string) {
    violations.push({ code: 'AC39_UPGRADE_INVARIANT_VIOLATED', path, message })
  }
  if (!valid(observed)) return reject('ac39', 'AC39 requires complete, sanitized evidence on both sides.')
  if (expected.ac39UninstallReinstallForbidden && observed.usedUninstallReinstall) {
    reject('ac39.usedUninstallReinstall', 'AC39 requires in-place installation.')
  }
  // N13 owns the common invariants (schema, uniqueness, versions, signature,
  // slot order and bytes, text and key sets). Do not echo raw diff values.
  const report = compareUpgradeSnapshots(observed.before, observed.after)
  if (!report.ok) {
    for (const issue of report.validationIssues) reject('ac39.' + issue.side, issue.code)
    for (const diff of report.diffs) reject('ac39.snapshots', diff.code)
    return
  }
  const before = bind(observed.before, observed.beforeEvidence)
  const after = bind(observed.after, observed.afterEvidence)
  if (!before) reject('ac39.beforeEvidence', 'AC39 pre-upgrade evidence is incomplete or inconsistent.')
  if (!after) reject('ac39.afterEvidence', 'AC39 post-upgrade evidence is incomplete or inconsistent.')
  if (before && after && !isDeepStrictEqual(before, after)) {
    reject('ac39.afterEvidence', 'AC39 observed receipts, queue, photos, history or unresolved conflict changed offline.')
  }
}
