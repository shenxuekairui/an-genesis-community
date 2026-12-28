import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { DraftInput } from '../../../contracts/drafts.ts'
import type { checkpointReplay } from './source-replay.ts'
import { sameLocalOwner, type Owner } from './tab-fence.ts'
import type { SourceLease } from './source-lease.ts'

type Head = [string, string, string, string]
export type Key = [...Head, number]
type Checkpoint = Awaited<ReturnType<typeof checkpointReplay>>
type Revision = { input: DraftInput, recordKey: string, seal: string }
export type Pending = { checkpoint: Checkpoint, lease?: SourceLease, notBefore: number, failures: number }
type OfflinePolicy = { owner: Owner, promptBytes: number, maxFileBytes: number }
interface Outbox extends DBSchema {
  identity: { key: string, value: Owner | null | true | OfflinePolicy }
  heads: { key: Head, value: number }
  revisions: { key: Key, value: Revision }
  originals: { key: [...Key, string], value: Blob }
  queue: { key: Key, value: Pending }
}

const stores = ['identity', 'heads', 'revisions', 'originals', 'queue'] as const
type Mode = 'readonly' | 'readwrite'
type Tx<M extends Mode> = IDBPTransaction<Outbox, typeof stores, M>
export type Database = IDBPDatabase<Outbox>

// Do not let hashing, network or timers outlive an IDB transaction. Only
// IndexedDB requests may be awaited by work. A request success is not a commit.
export async function transaction<M extends Mode, R>(
  db: Database, mode: M, work: (tx: Tx<M>) => Promise<R>, signal?: AbortSignal,
): Promise<R> {
  signal?.throwIfAborted()
  const tx = db.transaction(stores, mode, { durability: 'strict' })
  const abort = () => {
    try { tx.abort() } catch { /* already settled */ }
  }
  signal?.addEventListener('abort', abort, { once: true })
  const done = tx.done
  void done.catch(() => {})
  try {
    const result = await work(tx)
    await done
    return result
  } catch (error) {
    abort()
    await done.catch(() => {})
    signal?.throwIfAborted()
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

export function damaged(): never { throw new Error('DAMAGED_OUTBOX') }
export function ownerCopy(owner: Owner): Owner {
  if (!sameLocalOwner(owner, owner)) throw new Error('INVALID_OWNER')
  return Object.freeze({ ...owner })
}
export function activeOwner(value: unknown): Owner | null {
  if (value === undefined || value === null) return null
  return ownerCopy(value as Owner)
}
export function assertOwner(owner: Owner, value: unknown) {
  if (!sameLocalOwner(owner, value)) throw new Error('STALE_SESSION')
}

export function draftKey(owner: Owner, draftId: string): Head {
  if (!Check(id, draftId)) throw new Error('INVALID_DRAFT')
  return [owner.instanceId, owner.userId, owner.spaceId, draftId]
}

export function addressOf([instanceId, userId, spaceId, draftId, version]: Key) {
  return { instanceId, userId, spaceId, draftId, version }
}

export function versionNumber(value: number) {
  if (!Number.isSafeInteger(value) || value < 1) damaged()
  return value
}

export async function openDatabase(name = 'an-genesis-web') {
  const db = await openDB<Outbox>(name, 1, {
    upgrade(database) {
      for (const store of stores) database.createObjectStore(store)
    },
    blocking() { db.close() },
  })
  if (db.objectStoreNames.length !== stores.length || stores.some(store => !db.objectStoreNames.contains(store))) {
    db.close()
    damaged()
  }

  return db
}
