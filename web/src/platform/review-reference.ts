import { Check, Equal } from '@sinclair/typebox/value'
import { previewRequest, selectionKey, type SelectedSource } from '../../../contracts/model-preview.ts'
import { recordDetail, recordReceipt, type RecordDetail, type RecordReceipt } from '../../../contracts/records.ts'
import { pixelRange } from '../../../contracts/selected-region.ts'
import type { SourcePage } from '../../../contracts/source-catalog.ts'
import type { CatalogWorkspacePort } from '../features/catalog/index.ts'
import { countCodePoints } from '../views/quick-note/quick-note-state.ts'
import type { RecordChoice, recordPicker } from './record-picker-port.ts'
import { SessionRequestError } from './request-error.ts'

// One stable catalog binding per login. If supplied, verify must belong to
// the very same picker that issued the choice (its provenance is by identity).
export type ReviewReferencePort = Pick<CatalogWorkspacePort, 'readRecord' | 'executeRecordCommand'> & {
  verify?: ReturnType<typeof recordPicker>['verify']
}

export type ReferencePlan = {
  before: RecordDetail
  missing: { position: number, ref: SelectedSource }[]
}

function onPage({ sourceId, version, locator }: SelectedSource, page: SourcePage) {
  const row = page.items.find(item => item.sourceId === sourceId && item.version === version)
  if (locator.kind === 'text') {
    return row?.source.kind === 'text' && locator.start < locator.end && locator.end - locator.start <= 65536 &&
      locator.end <= countCodePoints(row.source.text)
  }
  if (row?.source.kind !== 'managed') return false
  const file = row.source.files[locator.page - 1]
  const slot = row.files[locator.page - 1]
  return !!file && slot?.state === 'verified' && slot.localFileId === file.localFileId &&
    (locator.kind === 'page' || (!!pixelRange(locator.x, locator.w, 1) && !!pixelRange(locator.y, locator.h, 1)))
}

export async function inspectReferences(port: ReviewReferencePort, target: RecordChoice,
  selected: SelectedSource[], page: SourcePage, signal: AbortSignal): Promise<ReferencePlan> {
  const refs = structuredClone(selected)
  const targets = [{ id: target.id, baseVersion: target.version }]
  if (!Check(previewRequest.properties.sourceRefs, refs) ||
      new Set(refs.map(selectionKey)).size !== refs.length || !refs.every(ref => onPage(ref, page))) {
    throw new Error('INVALID_INPUT')
  }
  if (port.verify && !Equal(await port.verify([target], signal), targets)) throw new Error('INVALID_RESPONSE')
  signal.throwIfAborted()
  const before = await port.readRecord(target.id, signal)
  signal.throwIfAborted()
  if (!Check(recordDetail, before) || before.recordId !== target.id) throw new Error('INVALID_RESPONSE')
  if (before.version !== target.version || before.kind !== target.kind || before.body !== target.body ||
      before.modifiedAt !== target.modifiedAt || target.merged || before.mergedInto !== null) {
    throw new SessionRequestError('VERSION_CONFLICT')
  }
  // The K3 field binding requires an exact record-level pin. Neither a
  // containing range, an event's reference nor a whole source can substitute.
  const missing = refs.map((ref, i) => ({ ref, position: i + 1 }))
    .filter(({ ref }) => !before.sourceRefs.some(pin => Equal(pin, ref)))
  return { before, missing }
}

export async function appendReferences(port: ReviewReferencePort, plan: ReferencePlan, signal: AbortSignal) {
  const { before, missing } = plan
  if (!port.executeRecordCommand || !missing.length) return null
  // catalogWrites retains the operation ID for this exact body until it
  // validates a receipt. Never re-read or recompute on an uncertain retry.
  const { items } = await port.executeRecordCommand({
    action: 'reference', targets: [{ id: before.recordId, baseVersion: before.version }],
    sourceRefs: missing.map(item => item.ref),
  }, signal)
  const receipt = items[0]
  // A resolved catalog operation has consumed its key. Even a mismatched
  // revision or run must now go to manual verification, never another POST.
  if (items.length !== 1 || !Check(recordReceipt, receipt) || receipt.recordId !== before.recordId ||
      receipt.version !== before.version + 1 || receipt.revisionId === before.revisionId ||
      receipt.runId !== before.runId) return null
  return receipt
}

export async function verifyReferences(port: ReviewReferencePort, plan: ReferencePlan,
  receipt: RecordReceipt, signal: AbortSignal) {
  const saved = await port.readRecord(receipt.recordId, signal)
  signal.throwIfAborted()
  if (!Check(recordDetail, saved) || saved.recordId !== receipt.recordId) throw new Error('INVALID_RESPONSE')
  if (saved.version > receipt.version) return 'later'
  const expected = {
    ...plan.before, ...receipt, modifiedAt: saved.modifiedAt,
    sourceRefs: [...plan.before.sourceRefs, ...plan.missing.map(item => item.ref)],
  }
  if (!Equal(saved, expected)) throw new Error('INVALID_RESPONSE')
  return 'verified'
}
