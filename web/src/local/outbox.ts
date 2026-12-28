import { Check, Equal } from '@sinclair/typebox/value'
import { session, type Session } from '../../../contracts/core.ts'
import { id } from '../../../contracts/identity.ts'
import type { RecordCommand } from '../../../contracts/records.ts'
import type { DraftInput, DraftSnapshot } from '../../../contracts/drafts.ts'
import { sha256Blob } from '../features/intake-files/index.ts'
import { prepareClear } from './clear-local.ts'
import { prepareOriginals } from './originals.ts'
import { checkpointReplay, replayKeyCount, restoreReplay, savedSourceState, startReplay } from './source-replay.ts'
import { sameLocalOwner, type Owner } from './tab-fence.ts'
import {
  activeOwner, addressOf, assertOwner, damaged, draftKey, openDatabase, ownerCopy, transaction,
  versionNumber, type Key,
} from './outbox-db.ts'
import { checkedJournal, pendingPage, seal, type Cursor } from './pending-revisions.ts'
import { recoverRetryDeadline } from '../platform/source-retry.ts'
import { claimSourceLease } from './source-lease.ts'
import { sendRevision, type Transport } from './outbox-send.ts'

export class DraftConflict extends Error {
  readonly currentVersion: number
  constructor(currentVersion: number) {
    super('DRAFT_CONFLICT')
    this.currentVersion = currentVersion
  }
}

export async function openOutbox(name?: string) {
  const db = await openDatabase(name)

  async function active() {
    return activeOwner(await db.get('identity', 'active'))
  }

  // Only the authenticated host grants a new random generation. Offline
  // resumption reuses the active owner, never writes a grant from a stale tab.
  async function switchOwner(expected: Owner | null, next: Owner | null, profile?: Session) {
    const previous = expected === null ? null : ownerCopy(expected)
    const grant = next === null ? null : ownerCopy(next)
    const account = profile && { ...profile }
    if (account && (!grant || !Check(session, account) || account.userId !== grant.userId ||
        account.spaceId !== grant.spaceId)) throw new Error('INVALID_OWNER')
    return transaction(db, 'readwrite', async tx => {
      const identity = tx.objectStore('identity')
      const current = activeOwner(await identity.get('active'))
      if (previous === null ? current !== null : !sameLocalOwner(previous, current)) return false
      if (grant) {
        if (await identity.getKey(grant.generation) !== undefined) return false
        await identity.add(true, grant.generation)
      }
      if (grant && account) {
        const { promptBytes, maxFileBytes } = account
        await identity.put({ owner: grant, promptBytes, maxFileBytes }, 'offline-policy')
      } else await identity.delete('offline-policy')
      await identity.put(grant, 'active')
      return true
    })
  }

  // Only an authenticated refresh of the exact local generation can change
  // the cached limits. Never issue another grant or adopt a different login.
  async function refreshPolicy(actor: Owner, profile: Session) {
    const owner = ownerCopy(actor)
    const account = { ...profile }
    const { promptBytes, maxFileBytes } = account
    if (!Check(session, account) || !Number.isSafeInteger(promptBytes) ||
        !Number.isSafeInteger(maxFileBytes) || owner.userId !== account.userId ||
        owner.spaceId !== account.spaceId) throw new Error('STALE_SESSION')
    await transaction(db, 'readwrite', async tx => {
      const identity = tx.objectStore('identity')
      assertOwner(owner, await identity.get('active'))
      const next = { owner, promptBytes, maxFileBytes }
      if (!Equal(await identity.get('offline-policy'), next)) await identity.put(next, 'offline-policy')
    })
  }

  // The local policy grants no server privileges. Read it and the active
  // generation together, never infer membership from a draft or a cookie.
  async function offlineAccount(actor: Owner): Promise<Session | null> {
    const owner = ownerCopy(actor)
    return transaction(db, 'readonly', async tx => {
      const identity = tx.objectStore('identity')
      assertOwner(owner, await identity.get('active'))
      const policy = await identity.get('offline-policy')
      if (!policy || typeof policy !== 'object' || !('owner' in policy) ||
          !sameLocalOwner(owner, policy.owner)) return null
      const { userId, spaceId } = owner
      const { promptBytes, maxFileBytes } = policy
      const profile = { userId, spaceId, canInvite: false, aiEnabled: false, promptBytes, maxFileBytes }
      if (!Check(session, profile) || !Number.isSafeInteger(promptBytes) ||
          !Number.isSafeInteger(maxFileBytes)) damaged()
      return profile
    })
  }

  async function save(
    actor: Owner, draft: DraftInput, slots: ReadonlyMap<string, Blob>, maxFileBytes: number,
    signal = new AbortController().signal,
  ): Promise<DraftSnapshot> {
    const owner = ownerCopy(actor)
    const { input, blobs } = await prepareOriginals(draft, slots, maxFileBytes, signal)
    const { draftId, expectedVersion } = input
    const version = expectedVersion + 1
    const head = draftKey(owner, draftId)
    const key: Key = [...head, version]
    const keys = Array.from({ length: replayKeyCount(input) }, () => crypto.randomUUID())
    const recordKey = crypto.randomUUID()
    const checkpoint = await checkpointReplay(addressOf(key), startReplay(input, keys))
    const revision = { input, recordKey, seal: await seal(key, input, keys, recordKey) }
    await transaction(db, 'readwrite', async tx => {
      assertOwner(owner, await tx.objectStore('identity').get('active'))
      const heads = tx.objectStore('heads')
      const current = await heads.get(head)
      if ((current === undefined ? 0 : versionNumber(current)) !== expectedVersion) {
        if (current === undefined || current < expectedVersion) damaged()
        throw new DraftConflict(current)
      }
      await tx.objectStore('revisions').add(revision, key)
      await tx.objectStore('queue').add({ checkpoint, notBefore: 0, failures: 0 }, key)
      for (const [slot, bytes] of blobs) await tx.objectStore('originals').add(bytes, [...key, slot])
      await heads.put(version, head)
    }, signal)
    assertOwner(owner, await active())
    return { draftId, version, state: { state: 'local' } }
  }

  async function load(actor: Owner, draftId: string, version?: number, signal = new AbortController().signal) {
    signal.throwIfAborted()
    const owner = ownerCopy(actor)
    const head = draftKey(owner, draftId)
    const row = await transaction(db, 'readonly', async tx => {
      assertOwner(owner, await tx.objectStore('identity').get('active'))
      const current = await tx.objectStore('heads').get(head)
      if (current === undefined || (version !== undefined && versionNumber(version) > versionNumber(current))) return null
      const key: Key = [...head, version ?? versionNumber(current)]
      const revision = await tx.objectStore('revisions').get(key)
      const pending = await tx.objectStore('queue').get(key)
      if (!revision || !pending || !Check(id, revision.recordKey)) damaged()
      const blobs = new Map<string, Blob>()
      for (const file of revision.input.files) {
        const blob = await tx.objectStore('originals').get([...key, file.localFileId])
        if (!(blob instanceof Blob)) damaged()
        blobs.set(file.localFileId, blob)
      }
      return { key, revision, blobs, checkpoint: pending.checkpoint }
    })
    if (!row) return null
    const { key, revision, checkpoint, blobs } = row
    const { input, recordKey } = revision
    const journal = await checkedJournal(row)
    for (const file of input.files) {
      const blob = blobs.get(file.localFileId)!
      if (blob.size !== file.bytes || (await sha256Blob(blob, { signal })).sha256 !== file.sha256) {
        throw new Error('DAMAGED_ORIGINAL')
      }
    }
    assertOwner(owner, await active())
    signal.throwIfAborted()
    return { input, version: key[4], recordKey, blobs, checkpoint, state: savedSourceState(journal) }
  }

  async function list(actor: Owner, after?: string) {
    const owner = ownerCopy(actor)
    const prefix = [owner.instanceId, owner.userId, owner.spaceId]
    const lower = after === undefined ? prefix : draftKey(owner, after)
    const range = IDBKeyRange.bound(lower, [...prefix, []], true, true)
    return transaction(db, 'readonly', async tx => {
      assertOwner(owner, await tx.objectStore('identity').get('active'))
      const drafts: { draftId: string, version: number }[] = []
      let cursor = await tx.objectStore('heads').openCursor(range)
      while (cursor && drafts.length < 30) {
        const draftId = cursor.key[3]
        if (!Check(id, draftId)) damaged()
        drafts.push({ draftId, version: versionNumber(cursor.value) })
        cursor = await cursor.continue()
      }
      return { drafts, after: cursor ? drafts.at(-1)!.draftId : null }
    })
  }

  // Explicit intent, pinned once per displayed version. No target is
  // inferred from a search result, the most recent record or a retry.
  async function pinIntent(
    actor: Owner, draftId: string, version: number, intent: { targets: RecordCommand['targets'] } | 'note',
    signal = new AbortController().signal, profile?: Session,
  ) {
    const owner = ownerCopy(actor)
    const head = draftKey(owner, draftId)
    const key: Key = [...head, versionNumber(version)]
    const address = addressOf(key)
    const selected = structuredClone(intent)
    const expected = profile && { owner, promptBytes: profile.promptBytes, maxFileBytes: profile.maxFileBytes }
    const row = await load(owner, draftId, version, signal)
    if (!row) throw new Error('DRAFT_BASELINE_MISMATCH')
    const journal = await restoreReplay(address, row.checkpoint)
    const existing = journal.reference ?? journal.note
    if (selected === 'note') {
      if (journal.reference) throw new Error('REFERENCE_ALREADY_PINNED')
      journal.note ??= { key: row.recordKey }
    } else {
      if (journal.note || (journal.reference && !Equal(journal.reference.targets, selected.targets))) {
        throw new Error('REFERENCE_ALREADY_PINNED')
      }
      journal.reference ??= { key: row.recordKey, targets: selected.targets }
    }
    const checkpoint = await checkpointReplay(address, journal)
    await transaction(db, 'readwrite', async tx => {
      assertOwner(owner, await tx.objectStore('identity').get('active'))
      if (await tx.objectStore('heads').get(head) !== version) throw new Error('DRAFT_BASELINE_MISMATCH')
      const queue = tx.objectStore('queue')
      const pending = await queue.get(key)
      if (!pending) damaged()
      // A peer may have refreshed limits while this tab showed the dialog.
      if (expected && !Equal(await tx.objectStore('identity').get('offline-policy'), expected)) {
        throw new Error('POLICY_CHANGED')
      }
      if (pending.checkpoint.digest !== row.checkpoint.digest) throw new Error('STALE_SOURCE_STEP')
      if (existing) return
      // Use the same owner/address validation as the sender. This is only
      // an availability check, no lease or retry deadline is changed here.
      if (pending.lease !== undefined && !claimSourceLease({
        owner, active: owner, address, now: Date.now(), duration: 120_000,
        leaseId: crypto.randomUUID(), notBefore: 0,
      }, pending.lease)) throw new Error('LEASE_UNAVAILABLE')
      await queue.put({ ...pending, checkpoint }, key)
    }, signal)
    signal.throwIfAborted()
    assertOwner(owner, await active())
  }

  function pinReference(actor: Owner, draftId: string, version: number,
    targets: RecordCommand['targets'], signal?: AbortSignal, profile?: Session) {
    return pinIntent(actor, draftId, version, { targets }, signal, profile)
  }

  function pinNote(actor: Owner, draftId: string, version: number, signal?: AbortSignal, profile?: Session) {
    return pinIntent(actor, draftId, version, 'note', signal, profile)
  }

  function retryDeadline(actor: Owner, draftId: string, version: number) {
    const owner = ownerCopy(actor)
    const head = draftKey(owner, draftId)
    return transaction(db, 'readonly', async tx => {
      assertOwner(owner, await tx.objectStore('identity').get('active'))
      if (await tx.objectStore('heads').get(head) !== version) throw new Error('DRAFT_BASELINE_MISMATCH')
      const row = await tx.objectStore('queue').get([...head, versionNumber(version)])
      if (!row || !Number.isSafeInteger(row.notBefore) || row.notBefore < 0) damaged()
      return recoverRetryDeadline(row.notBefore, Date.now())
    })
  }

  function sendSources(actor: Owner, draftId: string, version: number, host: Transport) {
    const owner = ownerCopy(actor)
    const key: Key = [...draftKey(owner, draftId), versionNumber(version)]
    return sendRevision(db, owner, key, host, () => load(owner, draftId, version, host.signal))
  }

  function listPending(actor: Owner, after?: Cursor, signal = new AbortController().signal) {
    return pendingPage(db, ownerCopy(actor), after, signal)
  }

  // Older versions can only resume an existing intent. Never run pinIntent
  // here, promote a draft head, or borrow the current revision's operation ID.
  async function resumePending(actor: Owner, selection: Cursor & { digest: string }, consent: boolean, host: Transport) {
    const owner = ownerCopy(actor)
    const { draftId, version, digest } = selection
    const key: Key = [...draftKey(owner, draftId), versionNumber(version)]
    const { signal, client } = host
    const account = Object.freeze({ ...host.account })
    if (!Check(session, account) || !Number.isSafeInteger(account.maxFileBytes) ||
        !Number.isSafeInteger(account.promptBytes)) throw new Error('INVALID_OWNER')
    return sendRevision(db, owner, key, { account, client, signal }, async () => {
      const saved = await load(owner, draftId, version, signal)
      if (!saved || saved.checkpoint.digest !== digest) throw new Error('STALE_SOURCE_STEP')
      const journal = await restoreReplay(addressOf(key), saved.checkpoint)
      const intent = journal.note ?? journal.reference
      if (!intent || intent.confirmed) throw new Error('STALE_SOURCE_STEP')
      for (const file of journal.input.files) {
        if (file.bytes > account.maxFileBytes) throw new Error('FILE_TOO_LARGE')
        if (file.bytes > account.promptBytes && consent !== true) throw new Error('CONSENT_REQUIRED')
      }
      return saved
    })
  }

  return { close: () => db.close(), active, switchOwner, refreshPolicy, offlineAccount, save, load, list,
    prepareClear: (actor: Owner, signal: AbortSignal) => prepareClear(db, actor, signal),
    pinReference, pinNote, retryDeadline, sendSources, listPending, resumePending }
}
