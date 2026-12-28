import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import type { RestoreValidated } from '../../../contracts/recovery.ts'
import type { RestoreEvidence } from '../../../contracts/restore-snapshot.ts'
import { enterBusiness } from '../identity/service.ts'
import { readInventory, type Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence, readPendingExternal } from './restore-evidence.ts'
import { publishInventory } from './restore-publish.ts'
import { issueValidation, requireEmptyTarget } from './restore-validation.ts'
import { withStagedCopy } from './stage-copy.ts'

type Actor = Parameters<typeof issueValidation>[1]
type Receipt = Parameters<typeof issueValidation>[2]
type Limits = Parameters<typeof withStagedCopy>[4]

// Normalize table scan order only. File positions, citations, events,
// folder memberships, steps and all arrays inside each snapshot stay exact.
function ordered(data: Inventory) {
  const { sources, records } = data
  return {
    heads: sources.heads.toSorted((a, b) => a.sourceId.localeCompare(b.sourceId)),
    sources: sources.versions.toSorted(({ detail: a }, { detail: b }) =>
      a.sourceId.localeCompare(b.sourceId) || a.version - b.version),
    files: sources.files.toSorted((a, b) => a.fileId.localeCompare(b.fileId)),
    records: records.heads.toSorted((a, b) => a.recordId.localeCompare(b.recordId)),
    revisions: records.revisions.toSorted(({ snapshot: a }, { snapshot: b }) =>
      a.recordId.localeCompare(b.recordId) || a.version - b.version),
    trash: (data.trash ?? []).toSorted((a, b) => a.kind.localeCompare(b.kind) || a.objectId.localeCompare(b.objectId)),
    folders: data.folders.toSorted((a, b) => a.id.localeCompare(b.id)),
    analysisEvents: (data.analysisEvents ?? []).toSorted(({ snapshot: a }, { snapshot: b }) =>
      a.analysisId.localeCompare(b.analysisId) || a.sequence - b.sequence),
    measurements: (data.measurements ?? []).toSorted((a, b) => a.snapshot.measurementId.localeCompare(b.snapshot.measurementId)),
    runSamples: (data.runSamples ?? []).toSorted((a, b) => a.snapshot.eventId.localeCompare(b.snapshot.eventId)),
    sampleEvents: data.sampleEvents ?? [],
    batches: (data.batches ?? []).toSorted((a, b) => a.batchId.localeCompare(b.batchId)),
    reports: (data.reports ?? []).toSorted((a, b) => a.reportId.localeCompare(b.reportId)),
    rejections: (data.rejections ?? []).toSorted((a, b) => a.rejectionId.localeCompare(b.rejectionId)),
    fields: (data.fields ?? []).toSorted(({ snapshot: a }, { snapshot: b }) =>
      a.fieldId.localeCompare(b.fieldId) || a.version - b.version),
    templates: (data.templates ?? []).toSorted(({ snapshot: a }, { snapshot: b }) =>
      a.templateId.localeCompare(b.templateId) || a.version - b.version),
    workflows: data.workflows.toSorted(({ snapshot: a }, { snapshot: b }) =>
      a.workflowId.localeCompare(b.workflowId) || a.version - b.version),
  }
}

type Stage = Parameters<Parameters<typeof withStagedCopy>[6]>[0]

// A faulty mapping could be written and read back faithfully. Compare the
// source digests too, using the stable comparison refs, never the new UUIDs.
// The independent A13 inspection still checks relationships and aliases.
export function requireMatchingVersions({ before, after }: RestoreEvidence) {
  function mismatch(): never { throw new Error('RESTORE_READBACK_MISMATCH') }
  if (!isDeepStrictEqual(before.counts, after.counts)) mismatch()
  const targets = new Map(after.objects.map(o => [o.ref, o]))
  if (targets.size !== after.objects.length) mismatch()
  for (const { ref, kind, current, versions } of before.objects) {
    const saved = targets.get(ref)
    if (!saved || saved.kind !== kind || saved.current !== current ||
        !isDeepStrictEqual(versions, saved.versions)) mismatch()
    targets.delete(ref)
  }
  if (targets.size) mismatch()
}

export async function publishAndReadBack(db: PoolClient, root: string, stage: Stage, signal: AbortSignal) {
  await publishInventory(db, root, stage.prepared, signal)
  const actual = await readInventory(db, root, signal)
  const pending = await readPendingExternal(db)
  if (!isDeepStrictEqual(ordered(actual), ordered(stage.prepared.mapped)) ||
      pending.length !== stage.prepared.external.length) throw new Error('RESTORE_READBACK_MISMATCH')
  const pair = buildRestoreEvidence(stage.prepared.plan, stage.original, actual, pending)
  requireMatchingVersions(pair)
  if (pair.after.external.some(e => !e.needsReview)) throw new Error('RESTORE_READBACK_MISMATCH')
  return pair
}

// Called from authorized(), before switching to the business role. Use the
// exact publish path, but ALWAYS roll back its rows and clean staging before
// issuing a session-bound confirmation. Never issue on a partial readback.
export async function probeRestore(db: PoolClient, actor: Actor, copyRoot: string, stagingRoot: string,
  receipt: Receipt, limits: Limits, signal: AbortSignal, reserveBytes = 0) {
  const pin = { ...receipt }
  await db.query('SAVEPOINT restore_probe')
  const evidence = await (async () => {
    try {
      await enterBusiness(db)
      const space = await requireEmptyTarget(db)
      if (space !== actor.spaceId) throw new Error('INVALID_PRIVATE_COPY')
      return await withStagedCopy(db, copyRoot, stagingRoot, pin, limits, signal, async stage => {
        // Restore the original authorized role at our own savepoint.
        await db.query('ROLLBACK TO SAVEPOINT restore_probe')
        return publishAndReadBack(db, stage.directory, stage, signal)
      }, reserveBytes)
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT restore_probe')
      await db.query('RELEASE SAVEPOINT restore_probe')
    }
  })()
  signal.throwIfAborted()
  await enterBusiness(db)
  const ticket = await issueValidation(db, actor, pin)
  signal.throwIfAborted()
  // Explicit projection only. Keep the mapping and private package key
  // inside the trusted host even if the evidence format grows new fields.
  const { objects, versions, files, links, external } = evidence.after.counts
  const validation: RestoreValidated = {
    validationId: ticket.validationId, expiresAt: ticket.expiresAt, packageBytes: pin.bytes,
    formatVersion: 'eln-backup/1', valid: true, supportedFormat: true, isHandoffPackage: false,
    targetSpaceEmpty: true, targetExistingCount: 0,
    counts: { objects, versions, files, links, external }, externalCount: external,
    warnings: external ? ['EXTERNAL_FILES_NEED_REVIEW'] : [], errors: [],
  }
  return { validation, evidence }
}
