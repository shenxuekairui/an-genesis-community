import { Equal } from '@sinclair/typebox/value'
import { assertOwner, damaged, ownerCopy, draftKey, transaction, versionNumber, type Database } from './outbox-db.ts'
import { checkedJournal } from './pending-revisions.ts'
import type { Owner } from './tab-fence.ts'

// Prepare a capability for this exact set of revisions, never a blanket delete.
// The second confirmation can run only while the same account still owns the store.
export async function prepareClear(db: Database, actor: Owner, signal: AbortSignal) {
  const owner = ownerCopy(actor)
  const prefix = [owner.instanceId, owner.userId, owner.spaceId]
  const range = IDBKeyRange.bound(prefix, [...prefix, []], true, true)
  const { rows, headCount, fileCount } = await transaction(db, 'readonly', async tx => {
    assertOwner(owner, await tx.objectStore('identity').get('active'))
    const heads = tx.objectStore('heads')
    const revisions = tx.objectStore('revisions')
    const originals = tx.objectStore('originals')
    const rows = []
    let headCount = 0
    let fileCount = 0
    let cursor = await tx.objectStore('queue').openCursor(range)
    while (cursor) {
      const { key, value: pending } = cursor
      if (key.length !== 5 || !pending?.checkpoint) damaged()
      const revision = await revisions.get(key)
      const head = await heads.get(draftKey(owner, key[3]))
      if (!revision || !head || versionNumber(key[4]) > versionNumber(head)) damaged()
      if (key[4] === head) headCount++
      if (!Array.isArray(revision.input?.files)) damaged()
      for (const file of revision.input.files) {
        if (!await originals.getKey([...key, file.localFileId])) damaged()
        fileCount++
      }
      rows.push({ key, revision, head, pending })
      cursor = await cursor.continue()
    }
    // Gaps between versions are legal. Every head must still have its exact
    // queue row, and every revision and original must be accounted for.
    if (await heads.count(range) !== headCount || await revisions.count(range) !== rows.length ||
        await originals.count(range) !== fileCount) damaged()
    return { rows, headCount, fileCount }
  }, signal)

  const remove: typeof rows = []
  const keep = new Map<string, number>()
  const affected = new Set<string>()
  let total = 0
  for (const row of rows) {
    signal.throwIfAborted()
    const journal = await checkedJournal({ ...row, checkpoint: row.pending.checkpoint })
    const intent = journal.note ?? journal.reference
    const [, , , draft, version] = row.key
    if (intent?.confirmed) keep.set(draft, version)
    else {
      if (intent || row.head === version) {
        total++
        affected.add(draft)
      }
      remove.push(row)
    }
  }
  async function commit() {
    if (!total) throw new Error('DRAFT_CHANGED')
    return transaction(db, 'readwrite', async tx => {
      const identity = tx.objectStore('identity')
      assertOwner(owner, await identity.get('active'))
      const queue = tx.objectStore('queue')
      const heads = tx.objectStore('heads')
      const revisions = tx.objectStore('revisions')
      const originals = tx.objectStore('originals')
      if (await queue.count(range) !== rows.length || await heads.count(range) !== headCount ||
          await revisions.count(range) !== rows.length || await originals.count(range) !== fileCount) {
        throw new Error('DRAFT_CHANGED')
      }
      for (const { key, head, revision, pending } of rows) {
        const item = await queue.get(key)
        if (!item || !Equal(item, pending) || (item.lease && item.lease.expiresAt > Date.now()) ||
            !Equal(await revisions.get(key), revision) ||
            await heads.get(draftKey(owner, key[3])) !== head) throw new Error('DRAFT_CHANGED')
        for (const file of revision.input.files) {
          if (!await originals.getKey([...key, file.localFileId])) throw new Error('DRAFT_CHANGED')
        }
      }
      for (const { key, revision } of remove) {
        if (!affected.has(key[3])) continue
        for (const file of revision.input.files) await originals.delete([...key, file.localFileId])
        await revisions.delete(key)
        await queue.delete(key)
      }
      for (const draft of affected) {
        const head = draftKey(owner, draft)
        const version = keep.get(draft)
        if (version) await heads.put(version, head)
        else await heads.delete(head)
      }
      await identity.delete('offline-policy')
      await identity.put(null, 'active')
      return true
    }, signal)
  }
  return { total, commit }
}
