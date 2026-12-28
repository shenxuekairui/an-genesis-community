import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import {
  createRecord, recordDetail, recordReceipt, type CreateRecord, type RecordReceipt,
} from '../../../contracts/records.ts'
import { nextStep } from './source-replay.ts'

function invalid(): never { throw new Error('INVALID_NOTE_PROOF') }

// A later edit must neither substitute for nor invalidate the creation receipt.
function creation(history: unknown, revisionId: string) {
  if (!history || typeof history !== 'object' || !('items' in history) || !Array.isArray(history.items)) invalid()
  let snapshot: unknown
  let found = false
  for (const row of history.items as unknown[]) {
    if (!row || typeof row !== 'object' || !('version' in row) || !('revisionId' in row) ||
        !Check(recordReceipt.properties.version, row.version) || !Check(id, row.revisionId)) invalid()
    if (row.version !== 1 && row.revisionId !== revisionId) continue
    if (found || row.version !== 1 || row.revisionId !== revisionId ||
        !('action' in row) || row.action !== 'create' || !('snapshot' in row)) invalid()
    found = true
    snapshot = row.snapshot
  }
  if (!found || !Check(recordDetail, snapshot)) invalid()
  return snapshot
}

export function prepareNote(journal: Parameters<typeof nextStep>[0], checked: string[], key: string) {
  const step = nextStep(journal, checked)
  if (step.kind !== 'received' || journal.reference !== undefined ||
      !Check(id, key) || journal.keys.includes(key)) invalid()
  const pinned: CreateRecord = { kind: 'note', body: journal.input.text, sourceRefs: step.refs }
  if (!Check(createRecord, pinned)) invalid()

  function verify(reply: unknown, history: unknown): RecordReceipt {
    if (!Check(recordReceipt, reply) || reply.version !== 1 || 'runId' in reply) invalid()
    const receipt = { recordId: reply.recordId, version: reply.version, revisionId: reply.revisionId }
    const view = creation(history, receipt.revisionId)
    // Exact ordered references only. A locator, extra source, or changed
    // default (such as an execution or merge) describes a different write.
    if (!Equal(view, {
      ...receipt, ...pinned, createdAt: view.createdAt, modifiedAt: view.createdAt,
      occurred: { precision: 'unknown', localDate: null }, execution: 'draft', filing: 'unfiled',
      sections: {}, relatedIds: [], events: [], mergedInto: null, mergedIds: [],
    })) invalid()
    return receipt
  }
  return Object.freeze({ key, get command() { return structuredClone(pinned) }, verify })
}
