import { Check, Equal } from '@sinclair/typebox/value'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { id } from '../../../contracts/identity.ts'
import type { openDeviceDrafts } from './device-drafts.ts'

type Store = Awaited<ReturnType<typeof openDeviceDrafts>>
type Revision = Awaited<ReturnType<Store['history']>>[number]
type Preview = Readonly<Omit<DraftInput, 'external'> & { operationId: string }>

function check(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('CANCELLED', 'AbortError')
}

function supported(row: Revision) {
  if (row.missing.length) throw new Error('MISSING_ORIGINAL')
  if (row.input.external.length) throw new Error('UNSUPPORTED_DRAFT')
}

// Native history contains only committed versions. A prepared row can be
// orphaned when a different save wins the same base. It remains recoverable
// separately and never determines the current version.
async function readDraft(store: Store, draftId: string, signal: AbortSignal) {
  check(signal)
  if (!Check(id, draftId)) throw new Error('INVALID_DRAFT')
  const generation = store.generation
  const pending = async () => {
    const rows = await store.pending()
    check(signal)
    return structuredClone(rows.filter(row => row.input.draftId === draftId))
  }
  const before = await pending()
  check(signal)
  // Pending can return to its initial state after a complete prepare + commit.
  // Compare the two history snapshots as well, with the second pending read
  // between them. Keep our own copy even if the bridge reuses result objects.
  const history = structuredClone(await store.history(draftId))
  check(signal)
  const after = await pending()
  check(signal)
  if (store.generation !== generation) throw new Error('STALE_SESSION')
  if (!Equal(before, after)) throw new Error('VERSION_CONFLICT')
  const latest = await store.history(draftId)
  check(signal)
  if (store.generation !== generation) throw new Error('STALE_SESSION')
  const byVersion = (a: Revision, b: Revision) => a.version - b.version
  history.sort(byVersion)
  if (!Equal(history, [...latest].sort(byVersion))) throw new Error('VERSION_CONFLICT')
  if (history.some((row, i) => row.version !== i + 1)) throw new Error('DAMAGED_DRAFT')
  const version = history.length
  const operations = new Set(history.map(row => row.operationId))
  if (after.some(row => operations.has(row.operationId) || row.input.expectedVersion > version)) {
    throw new Error('DAMAGED_DRAFT')
  }
  const current = after.filter(row => row.input.expectedVersion === version)
  const older = after.filter(row => row.input.expectedVersion < version)
  return { generation, head: history.at(-1), previous: history.at(-2), history, current, older }
}

// An independent read-only view, never an editor baseline or a pending-save
// confirmation. Keep the real version visible if a newer revision is damaged.
export async function lastCommittedDraft(store: Store, draftId: string, signal: AbortSignal) {
  const { history, head } = await readDraft(store, draftId, signal)
  check(signal)
  if (!head) throw new Error('DRAFT_NOT_FOUND')
  const row = history.findLast(item => !item.missing.length && !item.input.external.length) ?? head
  supported(row)
  const { text, files } = row.input
  for (const file of files) Object.freeze(file)
  Object.freeze(files)
  return Object.freeze({ version: row.version, text, files })
}

export async function openLatestDraft(store: Store, draftId: string, signal: AbortSignal) {
  const { head, current, older } = await readDraft(store, draftId, signal)
  check(signal)
  if (current.length) throw new Error('DRAFT_PENDING')
  if (!head) throw new Error('DRAFT_NOT_FOUND')
  supported(head)
  return { version: head.version, text: head.input.text, files: head.input.files, olderPending: older.length > 0 }
}

async function candidate(store: Store, draftId: string, signal: AbortSignal) {
  const { generation, head, current, older } = await readDraft(store, draftId, signal)
  check(signal)
  if (current.length > 1) throw new Error('DRAFT_PENDING')
  const row = current[0]
  if (!row) throw new Error('VERSION_CONFLICT')
  supported(row)
  if (head) {
    supported(head)
    // A retake may occupy the same position but must have a new local ID.
    const originals = new Map(head.input.files.map(file => [file.localFileId, file]))
    for (const file of row.input.files) {
      const original = originals.get(file.localFileId)
      if (original && !Equal(original, file)) throw new Error('DAMAGED_DRAFT')
    }
  }
  const { text, expectedVersion, files } = row.input
  const preview: Preview = { draftId, operationId: row.operationId, expectedVersion, text, files }
  return { generation, preview, head, older }
}

const confirmations = new WeakMap<Preview, {
  store: Store, generation: string, head: Revision | undefined, older: Revision[],
}>()

export async function inspectPendingDraft(store: Store, draftId: string, signal: AbortSignal): Promise<Preview> {
  const { generation, preview, head, older } = await candidate(store, draftId, signal)
  check(signal)
  for (const file of preview.files) Object.freeze(file)
  Object.freeze(preview.files)
  confirmations.set(preview, { store, generation, head, older })
  return Object.freeze(preview)
}

export async function finishPendingDraft(store: Store, captured: Preview, signal: AbortSignal) {
  check(signal)
  const prior = confirmations.get(captured)
  if (!prior || prior.store !== store || prior.generation !== store.generation) throw new Error('VERSION_CONFLICT')
  confirmations.delete(captured)
  const { draftId, expectedVersion, text, files, operationId } = captured
  const current = await candidate(store, draftId, signal)
  check(signal)
  if (current.generation !== prior.generation || !Equal(current.preview, captured) ||
      !Equal(current.head, prior.head) || !Equal(current.older, prior.older)) throw new Error('VERSION_CONFLICT')

  // N03 derives the original operation from the exact ordered input. Verify
  // publication independently, including preservation of older orphan rows.
  const input = { draftId, expectedVersion, text, files, external: [] }
  const receipt = await store.save(input, signal)
  check(signal)
  const saved = await readDraft(store, draftId, signal)
  check(signal)
  const { head } = saved
  if (saved.generation !== prior.generation || saved.current.length || !Equal(saved.older, prior.older) ||
      !Equal(saved.previous, prior.head) || !head || head.operationId !== operationId ||
      head.version !== expectedVersion + 1 || receipt.version !== head.version || receipt.draftId !== draftId ||
      receipt.state.state !== 'local' || !Equal(head.input, input)) throw new Error('INVALID_RESPONSE')
  supported(head)
  return { version: head.version, text: head.input.text, files: head.input.files }
}
