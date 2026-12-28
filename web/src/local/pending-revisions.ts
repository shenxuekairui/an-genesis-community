import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { recoverRetryDeadline } from '../platform/source-retry.ts'
import { restoreReplay } from './source-replay.ts'
import type { Owner } from './tab-fence.ts'
import {
  addressOf, assertOwner, damaged, draftKey, transaction, versionNumber,
  type Database, type Key, type Pending,
} from './outbox-db.ts'

export type Cursor = { draftId: string, version: number }
type Revision = { input: DraftInput, recordKey: string, seal: string }
type Row = { key: Key, revision: Revision, checkpoint: Pending['checkpoint'] }

// Bind the immutable revision to its partition and original set of K2/K3
// operation keys, independently of the evolving receipt journal.
export async function seal(key: Key, input: DraftInput, keys: string[], recordKey: string) {
  const bytes = new TextEncoder().encode(JSON.stringify(['outbox/v1', key, input, keys, recordKey]))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function checkedJournal({ key, revision, checkpoint }: Row) {
  const { input, recordKey } = revision
  const journal = await restoreReplay(addressOf(key), checkpoint)
  if (!Check(id, recordKey) || (journal.reference && journal.reference.key !== recordKey) ||
      (journal.note && journal.note.key !== recordKey) || JSON.stringify(input) !== JSON.stringify(journal.input) ||
      revision.seal !== await seal(key, input, journal.keys, recordKey)) damaged()
  return journal
}

// Scan a bounded page of metadata, including superseded versions. Never read
// original bytes or hold an IDB transaction open while computing a digest.
export async function pendingPage(db: Database, owner: Owner, after: Cursor | undefined, signal: AbortSignal) {
  signal.throwIfAborted()
  const prefix = [owner.instanceId, owner.userId, owner.spaceId]
  const start = after === undefined ? prefix :
    [...draftKey(owner, after.draftId), versionNumber(after.version)]
  const range = IDBKeyRange.bound(start, [...prefix, []], true, true)
  const { rows, more } = await transaction(db, 'readonly', async tx => {
    assertOwner(owner, await tx.objectStore('identity').get('active'))
    const rows = []
    let cursor = await tx.objectStore('queue').openCursor(range)
    while (cursor && rows.length < 30) {
      const key = cursor.key
      if (key.length !== 5 || !Check(id, key[3])) damaged()
      versionNumber(key[4])
      const head = await tx.objectStore('heads').get(draftKey(owner, key[3]))
      const revision = await tx.objectStore('revisions').get(key)
      rows.push({ key, head, revision, pending: cursor.value })
      cursor = await cursor.continue()
    }
    return { rows, more: Boolean(cursor) }
  }, signal)
  let local = 0
  const items = []
  for (const { key, head, revision, pending } of rows) {
    signal.throwIfAborted()
    const draftId = key[3]
    const version = key[4]
    const latest = head && Number.isSafeInteger(head) && head >= version ? head : 0
    try {
      if (!revision || !pending || !latest || !Number.isSafeInteger(pending.notBefore) ||
          pending.notBefore < 0) damaged()
      const journal = await checkedJournal({ key, revision, checkpoint: pending.checkpoint })
      const intent = journal.note ?? journal.reference
      if (!intent) {
        // A superseded, unsubmitted edit is history, not a separate upload.
        // Only expose a count. Local-only drafts cannot be resumed here.
        if (version === latest) local++
        continue
      }
      if (intent.confirmed) continue
      const { input } = journal
      items.push({
        draftId, version, latest, kind: journal.note ? 'note' as const : 'reference' as const,
        received: journal.receipts.length > 0,
        text: input.text.slice(0, 160), fileCount: input.files.length, externalCount: input.external.length,
        targets: journal.reference?.targets ?? [],
        sizes: input.files.map(file => file.bytes), digest: pending.checkpoint.digest,
        notBefore: recoverRetryDeadline(pending.notBefore, Date.now()), damaged: false,
      })
    } catch {
      // Never surface data from a broken journal. Keep other versions reachable.
      items.push({ draftId, version, latest, kind: 'note' as const, text: '', fileCount: 0,
        externalCount: 0, targets: [], sizes: [], digest: '', notBefore: 0, damaged: true })
    }
  }
  assertOwner(owner, await db.get('identity', 'active'))
  signal.throwIfAborted()
  const last = rows.at(-1)?.key
  return { items, ...(local ? { local } : {}), after: more && last ? { draftId: last[3], version: last[4] } : null }
}
