import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { openDeviceDrafts } from './device-drafts.ts'

type Store = Awaited<ReturnType<typeof openDeviceDrafts>>
type Revision = Awaited<ReturnType<Store['history']>>[number]

function check(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('CANCELLED', 'AbortError')
}

export async function listMobileDrafts(store: Store, signal: AbortSignal): Promise<string[]> {
  check(signal)
  // Keep the native order and include drafts with only an interrupted save.
  const ids = await store.ids()
  check(signal)
  return ids.slice()
}

function requireText(row: Revision) {
  if (row.missing.length || row.input.files.length || row.input.external.length) {
    throw new Error('UNSUPPORTED_DRAFT')
  }
}

function textHead(history: Revision[]) {
  // The native bridge validates unique positive versions. A complete chain
  // starts at 1 and advances by one, regardless of the order of delivery.
  let latest: Revision | undefined
  for (const row of history) {
    requireText(row)
    if (!latest || row.version > latest.version) latest = row
  }
  if (latest && latest.version !== history.length) throw new Error('DAMAGED_DRAFT')
  return latest
}

// A complete prepare + commit can leave both pending reads unchanged. Compare
// independent snapshots without assuming a particular native row order.
async function requireUnchangedHistory(store: Store, draftId: string, history: Revision[], signal: AbortSignal) {
  check(signal)
  const current = await store.history(draftId)
  check(signal)
  const byVersion = (a: Revision, b: Revision) => a.version - b.version
  if (!Equal(history.sort(byVersion), [...current].sort(byVersion))) throw new Error('VERSION_CONFLICT')
}

async function committed(store: Store, draftId: string, signal: AbortSignal) {
  check(signal)
  if (!Check(id, draftId)) throw new Error('INVALID_DRAFT')
  // A prepared operation has version zero and lives outside history. A save
  // can be interrupted between bridge calls, so check both sides of the read.
  async function rejectPending() {
    const pending = await store.pending()
    check(signal)
    if (pending.some(row => row.input.draftId === draftId)) throw new Error('DRAFT_PENDING')
  }

  await rejectPending()
  check(signal)
  const history = structuredClone(await store.history(draftId))
  check(signal)
  await rejectPending()
  check(signal)
  const latest = textHead(history)
  if (!latest) throw new Error('DRAFT_NOT_FOUND')
  await requireUnchangedHistory(store, draftId, history, signal)
  return latest
}

export async function loadMobileText(store: Store, draftId: string, signal: AbortSignal):
  Promise<{ version: number, text: string }> {
  const latest = await committed(store, draftId, signal)
  check(signal)
  // N12 combines title and body before saving. Never infer a title from line 1.
  return { version: latest.version, text: latest.input.text }
}

type Preview = Readonly<{ draftId: string, operationId: string, expectedVersion: number, text: string }>
const confirmations = new WeakMap<Preview, { store: Store, headId: string | undefined, headText: string | undefined }>()

function samePreview(a: Preview, b: Preview) {
  return a.draftId === b.draftId && a.operationId === b.operationId &&
    a.expectedVersion === b.expectedVersion && a.text === b.text
}

async function pendingText(store: Store, draftId: string, signal: AbortSignal) {
  check(signal)
  if (!Check(id, draftId)) throw new Error('INVALID_DRAFT')
  async function readOne() {
    const rows = (await store.pending()).filter(row => row.input.draftId === draftId)
    check(signal)
    if (rows.length > 1) throw new Error('DRAFT_PENDING')
    const row = rows[0]
    if (!row) throw new Error('VERSION_CONFLICT')
    requireText(row)
    return { draftId, operationId: row.operationId, expectedVersion: row.input.expectedVersion, text: row.input.text }
  }
  const preview = await readOne()
  check(signal)
  const history = structuredClone(await store.history(draftId))
  check(signal)
  const head = textHead(history)
  if (preview.expectedVersion !== history.length ||
      history.some(row => row.operationId === preview.operationId) ||
      !samePreview(preview, await readOne())) throw new Error('VERSION_CONFLICT')
  await requireUnchangedHistory(store, draftId, history, signal)
  return { preview, head }
}

export async function inspectPendingText(store: Store, draftId: string, signal: AbortSignal): Promise<Preview> {
  const { preview, head } = await pendingText(store, draftId, signal)
  check(signal)
  // A preview is valid only in the session that read it, even on same-user relogin.
  confirmations.set(preview, { store, headId: head?.operationId, headText: head?.input.text })
  return Object.freeze(preview)
}

export async function finishPendingText(store: Store, captured: Preview, signal: AbortSignal) {
  check(signal)
  const prior = confirmations.get(captured)
  if (!prior || prior.store !== store) throw new Error('VERSION_CONFLICT')
  confirmations.delete(captured)
  const { draftId, operationId, expectedVersion, text } = captured
  const { preview, head } = await pendingText(store, draftId, signal)
  check(signal)
  if (!samePreview(captured, preview) || head?.operationId !== prior.headId ||
      head?.input.text !== prior.headText) throw new Error('VERSION_CONFLICT')

  // DraftCodec serializes the same fields in fixed order. Replaying this
  // exact input must reuse the original operation, never create a new draft.
  const receipt = await store.save({ draftId, expectedVersion, text, files: [], external: [] }, signal)
  check(signal)
  const latest = await committed(store, draftId, signal)
  check(signal)
  if (latest.operationId !== operationId || latest.input.text !== text ||
      latest.version !== expectedVersion + 1 || latest.version !== receipt.version) {
    throw new Error('INVALID_RESPONSE')
  }
  return { version: latest.version, text }
}
