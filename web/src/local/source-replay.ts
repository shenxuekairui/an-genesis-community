import { Check, Equal } from '@sinclair/typebox/value'
import { sourceReceipt, type CreateSource, type SaveState, type SourceReceipt } from '../../../contracts/core.ts'
import { isPinnedSource } from '../../../contracts/source-catalog.ts'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { id } from '../../../contracts/identity.ts'
import { recordCommand, recordReceipt, type RecordCommand, type RecordReceipt } from '../../../contracts/records.ts'
import { isDraft } from '../platform/draft-validation.ts'

// One in-memory journal per immutable draft version. The host owns the account
// partition, lease and durable compare-and-swap. No network or storage here.
type Journal = {
  input: DraftInput
  keys: string[]
  receipts: SourceReceipt[]
  sequence: number
  note?: { key: string, confirmed?: RecordReceipt }
  reference?: { key: string, targets: RecordCommand['targets'], confirmed?: RecordReceipt[] }
}
type Stamp = { sequence: number, checkedCount: number, key: string }
type Request = Stamp & (
  | { kind: 'create', source: CreateSource }
  | { kind: 'check', sourceId: string, version: number }
  | { kind: 'upload', sourceId: string, fileId: string, file: DraftInput['files'][number] }
)
type Step = Request | { kind: 'received', refs: { sourceId: string, version: number }[] }

function invalid(): never { throw new Error('INVALID_SOURCE_RECEIPT') }

function split(input: DraftInput): CreateSource[] {
  if (!isDraft(input)) throw new Error('INVALID_DRAFT')
  const sources: CreateSource[] = []
  if (input.text.trim()) sources.push({ kind: 'text', text: input.text })
  if (input.files.length) sources.push({ kind: 'managed', files: input.files })
  return sources.concat(input.external)
}

function validate(source: CreateSource, receipt: unknown, previous?: SourceReceipt): asserts receipt is SourceReceipt {
  if (!Check(sourceReceipt, receipt) || receipt.version !== 1 ||
      (previous && previous.sourceId !== receipt.sourceId)) invalid()
  const expected = new Set(source.kind === 'managed' ? source.files.map(f => f.localFileId) : [])
  const prior = new Map(previous?.files.map(f => [f.localFileId, f]))
  const seen = new Set<string>()
  for (const slot of receipt.files) {
    if (!slot) invalid()
    const known = prior.get(slot.localFileId)
    if (!expected.delete(slot.localFileId) || seen.has(slot.fileId) ||
        (known && (known.fileId !== slot.fileId || known.state === 'verified' && slot.state !== 'verified'))) invalid()
    seen.add(slot.fileId)
  }
  if (expected.size) invalid()
}

function inspect({ input, keys, receipts, sequence, reference, note }: Journal) {
  const sources = split(input)
  if (!Array.isArray(keys) || keys.length !== sources.length + input.files.length ||
      new Set(keys).size !== keys.length || !Array.from(keys).every(key => Check(id, key)) ||
      !Array.isArray(receipts) || receipts.length > sources.length ||
      !Number.isSafeInteger(sequence) || sequence < receipts.length) throw new Error('INVALID_REPLAY')
  const ids = new Set<string>()
  for (const [i, receipt] of receipts.entries()) {
    validate(sources[i]!, receipt)
    if (ids.has(receipt.sourceId) ||
        (i < receipts.length - 1 && receipt.files.some(f => f.state !== 'verified'))) invalid()
    ids.add(receipt.sourceId)
  }
  if (note !== undefined) {
    if (reference !== undefined || !note || !Check(id, note.key) || keys.includes(note.key)) invalid()
    const receipt = note.confirmed
    if (receipt !== undefined && (!Check(recordReceipt, receipt) || receipt.version !== 1 ||
        receipt.runId !== undefined || receipts.length !== sources.length ||
        receipts.some(r => r.files.some(file => file.state !== 'verified')))) invalid()
  }
  if (reference !== undefined) {
    if (!reference || !Check(id, reference.key) || keys.includes(reference.key) ||
        !Check(recordCommand.properties.targets, reference.targets)) invalid()
    const expected = new Map(reference.targets.map(t => [t.id, t.baseVersion + 1]))
    if (expected.size !== reference.targets.length ||
        [...expected.values()].some(version => !Check(recordReceipt.properties.version, version))) invalid()
    const rows = reference.confirmed
    if (rows !== undefined) {
      if (!Array.isArray(rows) || rows.length !== expected.size || receipts.length !== sources.length ||
          receipts.some(r => r.files.some(file => file.state !== 'verified'))) invalid()
      const revisions = new Set<string>()
      for (const row of rows) {
        if (!Check(recordReceipt, row) || revisions.has(row.revisionId) ||
            expected.get(row.recordId) !== row.version) invalid()
        expected.delete(row.recordId)
        revisions.add(row.revisionId)
      }
    }
  }
  return sources
}

// Allocate UUIDs once, in source order and then file order, before committing
// the draft and bytes. A retry reuses the journal, never a fresh set of keys.
export function replayKeyCount(input: DraftInput): number {
  return split(input).length + input.files.length
}

export function startReplay(input: DraftInput, keys: string[]): Journal {
  const journal = { input, keys, receipts: [], sequence: 0 }
  inspect(journal)
  return structuredClone(journal)
}

// Store the serialized checkpoint, not a bare Journal. Hash the exact bytes with
// the expected storage key, supplied independently by the authenticated host.
// This detects storage corruption and misrouting, not a malicious same-origin writer.
type Address = { instanceId: string, userId: string, spaceId: string, draftId: string, version: number }
type Checkpoint = { payload: string, digest: string }

async function checksum(address: Address, payload: string) {
  const { instanceId, userId, spaceId, draftId, version } = address
  if (typeof instanceId !== 'string' || !instanceId.trim() || !Check(id, userId) || !Check(id, spaceId) ||
      !Check(id, draftId) || !Number.isSafeInteger(version) || version < 1) throw new Error('INVALID_REPLAY')
  const input = JSON.stringify(['source-replay/v1', instanceId, userId, spaceId, draftId, version, payload])
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

function checkAddress(address: Address, journal: Journal) {
  inspect(journal)
  if (address.draftId !== journal.input.draftId || address.version !== journal.input.expectedVersion + 1) {
    throw new Error('INVALID_REPLAY')
  }
}

export async function checkpointReplay(address: Address, journal: Journal): Promise<Checkpoint> {
  checkAddress(address, journal)
  const payload = JSON.stringify(journal)
  return { payload, digest: await checksum(address, payload) }
}

export async function restoreReplay(address: Address, saved: Checkpoint): Promise<Journal> {
  const expected = { ...address }
  const { payload, digest } = saved
  if (typeof payload !== 'string' || digest !== await checksum(expected, payload)) throw new Error('DAMAGED_REPLAY')
  try {
    const journal = JSON.parse(payload) as Journal
    checkAddress(expected, journal)
    return journal
  } catch {
    throw new Error('DAMAGED_REPLAY')
  }
}

// Project only durable facts for display. This does not grant any checked
// keys for the next request, which must still revalidate every receipt.
export function savedSourceState(journal: Journal): SaveState {
  const sources = inspect(journal)
  const { receipts, input } = journal
  if (journal.reference?.confirmed || journal.note?.confirmed) return { state: 'synced' }
  if (!receipts.length) return { state: 'local' }
  const verified = receipts.reduce((n, r) => n + r.files.filter(f => f.state === 'verified').length, 0)
  const pendingCount = input.files.length - verified
  if (input.text.trim() && pendingCount > 0) return { state: 'partial', pendingCount }
  const complete = receipts.length === sources.length && pendingCount === 0
  return { state: 'failed', code: complete ? (journal.reference || journal.note ? 'REFERENCE_PENDING' : 'REFERENCE_REQUIRED') : 'TRANSFER_INCOMPLETE', localCopy: true }
}

// checked is the ordered prefix of creation keys confirmed in this run only.
// On restart discard it, then GET the pinned receipt before sending any more bytes.
export function nextStep(journal: Journal, checked: string[]): Step {
  const sources = inspect(journal)
  const { keys, receipts, sequence } = journal
  if (!Array.isArray(checked) || checked.length > receipts.length ||
      Array.from(checked).some((key, i) => key !== keys[i])) throw new Error('INVALID_REPLAY')
  const checkedCount = checked.length
  for (const [i, source] of sources.entries()) {
    const receipt = receipts[i]
    const key = keys[i]!
    if (!receipt) return { kind: 'create', key, sequence, checkedCount, source: structuredClone(source) }
    const { sourceId, version } = receipt
    if (i >= checkedCount) return { kind: 'check', key, sequence, checkedCount, sourceId, version }
    if (source.kind !== 'managed') continue
    const slots = new Map(receipt.files.map(f => [f.localFileId, f]))
    for (const [position, file] of source.files.entries()) {
      const slot = slots.get(file.localFileId)!
      if (slot.state === 'pending') return {
        kind: 'upload', key: keys[sources.length + position]!, sequence, checkedCount,
        sourceId, fileId: slot.fileId, file: structuredClone(file),
      }
    }
  }
  // K3 links and draft-level confirmation are still outstanding.
  return { kind: 'received', refs: receipts.map(({ sourceId, version }) => ({ sourceId, version })) }
}

// A receipt alone cannot identify the text or external location a version
// contains. Compare the authorized snapshot before pinning a K3 reference.
export function verifySource(journal: Journal, index: number, detail: unknown) {
  const source = inspect(journal)[index]
  const receipt = journal.receipts[index]
  if (!receipt || !source || !isPinnedSource(detail, { sourceId: receipt.sourceId, version: receipt.version }) ||
      !Equal(detail.source, source)) invalid()
  const slots = new Map(receipt.files.map(slot => [slot.localFileId, slot]))
  for (const slot of detail.files) {
    if (!Equal(slot, slots.get(slot.localFileId))) invalid()
  }
}

export function acceptReceipt(journal: Journal, step: Request, reply: unknown): Journal {
  if (journal.sequence !== step.sequence || journal.sequence >= Number.MAX_SAFE_INTEGER ||
      !Equal(step, nextStep(journal, journal.keys.slice(0, step.checkedCount)))) {
    throw new Error('STALE_SOURCE_STEP')
  }
  const index = step.kind === 'upload' ? step.checkedCount - 1 : step.checkedCount
  const source = split(journal.input)[index]!
  validate(source, reply, journal.receipts[index])
  if (step.kind === 'upload' && !reply.files.some(f => f.fileId === step.fileId && f.state === 'verified')) invalid()
  const updated = structuredClone(journal)
  updated.receipts[index] = structuredClone(reply)
  updated.sequence++
  inspect(updated)
  return updated
}
