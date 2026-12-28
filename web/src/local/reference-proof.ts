import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import {
  recordCommand, recordDetail, recordReceipt, type RecordCommand, type RecordReceipt, type SourceRef,
} from '../../../contracts/records.ts'
import { nextStep } from './source-replay.ts'

function invalid(): never { throw new Error('INVALID_REFERENCE_PROOF') }

function items(reply: unknown): unknown[] {
  if (!reply || typeof reply !== 'object' || !('items' in reply) || !Array.isArray(reply.items)) invalid()
  return reply.items
}

// Later edits may have changed the live record. Verify only the immutable
// snapshot of the revision returned by this operation, never the latest row.
function verifyRevision(receipt: RecordReceipt, history: unknown, refs: SourceRef[]) {
  let matched = false
  for (const row of items(history)) {
    if (!row || typeof row !== 'object' || !('version' in row) || !('revisionId' in row)) invalid()
    if (row.version !== receipt.version && row.revisionId !== receipt.revisionId) continue
    if (matched || row.version !== receipt.version || row.revisionId !== receipt.revisionId ||
        !('action' in row) || row.action !== 'reference' || !('snapshot' in row)) invalid()
    const view = row.snapshot
    if (!Check(recordDetail, view) || view.recordId !== receipt.recordId || view.version !== receipt.version ||
        view.revisionId !== receipt.revisionId || view.runId !== receipt.runId) invalid()
    const full = new Set(view.sourceRefs.filter(ref => ref.locator === undefined)
      .map(ref => ref.sourceId + '/' + ref.version))
    if (refs.some(ref => !full.has(ref.sourceId + '/' + ref.version))) invalid()
    matched = true
  }
  if (!matched) invalid()
}

// The host pins the explicit targets and a separate operation key to the
// draft version before sending. Missing intent never implies a new record.
export function prepareReference(
  journal: Parameters<typeof nextStep>[0], checked: string[], targets: RecordCommand['targets'], key: string,
) {
  const step = nextStep(journal, checked)
  if (step.kind !== 'received' || !Check(id, key) || journal.keys.includes(key)) invalid()
  const { refs } = step
  const command: RecordCommand = { action: 'reference', targets, sourceRefs: refs }
  if (!Check(recordCommand, command)) invalid()
  const expected = new Map(targets.map(target => [target.id, target.baseVersion + 1]))
  if (expected.size !== targets.length) invalid()
  for (const version of expected.values()) if (!Check(recordReceipt.properties.version, version)) invalid()
  const pinned = structuredClone(command)

  // No status or persistence here. The owner/lease and checkpoint digest
  // must still match in the host's final conditional write.
  function verify(reply: unknown, histories: ReadonlyMap<string, unknown>): RecordReceipt[] {
    const rows = items(reply)
    if (rows.length !== expected.size) invalid()
    const remaining = new Map(expected)
    const revisions = new Set<string>()
    return Array.from(rows, row => {
      if (!Check(recordReceipt, row) || remaining.get(row.recordId) !== row.version ||
          revisions.has(row.revisionId)) invalid()
      remaining.delete(row.recordId)
      revisions.add(row.revisionId)
      verifyRevision(row, histories.get(row.recordId), refs)
      return { ...row }
    })
  }
  return { key, get command() { return structuredClone(pinned) }, verify }
}
