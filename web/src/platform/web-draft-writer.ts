import { Check } from '@sinclair/typebox/value'
import { session, type Session } from '../../../contracts/core.ts'
import { id } from '../../../contracts/identity.ts'
import type { DraftInput, DraftPort } from '../../../contracts/drafts.ts'
import { DraftConflict, type openOutbox } from '../local/outbox.ts'
import { sameLocalOwner, type Owner } from '../local/tab-fence.ts'
import { directoryPath } from '../views/capture/directory-entry.ts'
import { isDraft } from './draft-validation.ts'

type Store = Pick<Awaited<ReturnType<typeof openOutbox>>, 'active' | 'save' | 'load'>
type Slot = DraftInput['files'][number] & { readonly position: number, readonly file: Blob }

// One writer per open editor. A sync notification is never a content read.
// To adopt another tab's version, explicitly reopen and display its snapshot.
export async function openWebDraftWriter(
  db: Store, actor: Owner, account: Session, draftId: string, lifetime: AbortSignal,
  mode: 'open' | 'new' = 'open',
) {
  lifetime.throwIfAborted()
  if (!sameLocalOwner(actor, actor) || !Check(session, account) ||
      actor.userId !== account.userId || actor.spaceId !== account.spaceId) throw new Error('STALE_SESSION')
  if (!Check(id, draftId)) throw new Error('INVALID_DRAFT')
  const owner = Object.freeze({ ...actor })
  const { maxFileBytes } = account
  const loaded = mode === 'new' ? null : await db.load(owner, draftId, undefined, lifetime)
  lifetime.throwIfAborted()
  let base = loaded?.version ?? 0
  let saving = false
  const staged = new WeakMap<AbortSignal, Slot[]>()
  const consumed = new WeakSet<AbortSignal>()

  // Bind files to a single save attempt, never to a mutable global slot map.
  function prepare(target: string, files: readonly Slot[], signal: AbortSignal) {
    lifetime.throwIfAborted()
    signal.throwIfAborted()
    if (target !== draftId || consumed.has(signal) || staged.has(signal) || !files.length) {
      staged.delete(signal)
      consumed.add(signal)
      throw new Error('INVALID_SLOT_SET')
    }
    staged.set(signal, files.map(({ localFileId, name, bytes, sha256, mediaType, position, file }) => {
      const relativePath = file instanceof File ? directoryPath(file) : undefined
      return { localFileId, name, bytes, sha256, mediaType, position, file,
        ...(relativePath !== undefined && { relativePath }) }
    }))
  }

  const save: DraftPort['save'] = async (input, signal) => {
    lifetime.throwIfAborted()
    signal?.throwIfAborted()
    const files = signal && staged.get(signal)
    if (signal && files) {
      staged.delete(signal)
      consumed.add(signal)
    }
    if (saving) throw new Error('DRAFT_BUSY')
    if (!isDraft(input) || input.draftId !== draftId) throw new Error('INVALID_DRAFT')
    if (input.expectedVersion !== base) throw new Error('DRAFT_BASELINE_MISMATCH')
    const slots = new Map<string, Blob>()
    if ((files?.length ?? 0) !== input.files.length) throw new Error('INVALID_SLOT_SET')
    for (const [i, file] of input.files.entries()) {
      const slot = files?.[i]
      if (!slot || slot.position !== i || slot.localFileId !== file.localFileId ||
          slot.name !== file.name || slot.mediaType !== file.mediaType || slot.sha256 !== file.sha256 ||
          slot.bytes !== file.bytes || slot.relativePath !== file.relativePath) throw new Error('INVALID_SLOT_SET')
      slots.set(slot.localFileId, slot.file)
    }

    const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
    saving = true
    try {
      const snapshot = await db.save(owner, input, slots, maxFileBytes, combined)
      combined.throwIfAborted()
      if (snapshot.draftId !== draftId || snapshot.version !== base + 1 || snapshot.state.state !== 'local') {
        throw new Error('INVALID_RECEIPT')
      }
      base = snapshot.version
      return snapshot
    } catch (error) {
      lifetime.throwIfAborted()
      if (!sameLocalOwner(owner, await db.active())) throw new Error('STALE_SESSION')
      lifetime.throwIfAborted()
      if (error instanceof DraftConflict) {
        return { draftId, version: base, state: { state: 'conflict', baseVersion: base, currentVersion: error.currentVersion } }
      }
      if (error instanceof DOMException && error.name === 'QuotaExceededError') throw new Error('STORAGE_FULL')
      throw error
    } finally {
      saving = false
    }
  }
  const initial = loaded && { input: loaded.input, blobs: loaded.blobs, version: loaded.version, state: loaded.state }
  return { initial, prepare, save }
}
