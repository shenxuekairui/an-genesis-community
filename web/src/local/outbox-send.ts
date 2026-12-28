import { Equal } from '@sinclair/typebox/value'
import { SessionRequestError } from '../platform/session-client.ts'
import { queueRetryDelay, recoverRetryDeadline } from '../platform/source-retry.ts'
import { runSourceAttempt } from './source-attempt.ts'
import { claimSourceLease, ownsSourceLease } from './source-lease.ts'
import type { Owner } from './tab-fence.ts'
import { addressOf, assertOwner, damaged, transaction, type Database, type Key, type Pending } from './outbox-db.ts'

export type Transport = Pick<Parameters<typeof runSourceAttempt>[2], 'account' | 'client' | 'signal'>
type Snapshot = { blobs: Map<string, Blob>, checkpoint: Pending['checkpoint'] }

// One foreground attempt only. A dead tab loses its lease. A late response
// cannot publish the checkpoint or release a successor's lease.
export async function sendRevision(
  db: Database, owner: Owner, key: Key, host: Transport, read: () => Promise<Snapshot | null>,
) {
  const address = addressOf(key)
  const { signal } = host
  const account = { ...host.account }
  if (account.userId !== owner.userId || account.spaceId !== owner.spaceId) throw new Error('STALE_SESSION')
  signal.throwIfAborted()
  const bound = host.client.bindSources(account)
  // Both direct retries and the queue enter here. A peer can change limits
  // after selection, or between two network steps under the same lease.
  const expected = { owner, promptBytes: account.promptBytes, maxFileBytes: account.maxFileBytes }
  function checkPolicy(policy: unknown) {
    // Older stores without an offline grant still use the authenticated profile.
    if (policy !== undefined && !Equal(policy, expected)) throw new Error('POLICY_CHANGED')
  }
  const ticket = await transaction(db, 'readwrite', async tx => {
    const active = await tx.objectStore('identity').get('active')
    assertOwner(owner, active)
    checkPolicy(await tx.objectStore('identity').get('offline-policy'))
    const queue = tx.objectStore('queue')
    const row = await queue.get(key)
    if (!row || !Number.isSafeInteger(row.failures) || row.failures < 0) damaged()
    if (!Number.isSafeInteger(row.notBefore) || row.notBefore < 0) damaged()
    const now = Date.now()
    const notBefore = recoverRetryDeadline(row.notBefore, now)
    const lease = claimSourceLease({
      owner, active, address, now, duration: 120_000, leaseId: crypto.randomUUID(), notBefore,
    }, row.lease)
    if (!lease) throw new Error(now < notBefore ? 'RETRY_LATER' : 'LEASE_UNAVAILABLE')
    bound.assertActive()
    await queue.put({ ...row, notBefore, lease }, key)
    return lease
  }, signal)

  function owns() {
    return transaction(db, 'readonly', async tx => {
      const active = await tx.objectStore('identity').get('active')
      const row = await tx.objectStore('queue').get(key)
      if (!ownsSourceLease(ticket, row?.lease, active, Date.now())) return false
      checkPolicy(await tx.objectStore('identity').get('offline-policy'))
      return true
    }, signal)
  }

  function replace(expected: string, checkpoint: Pending['checkpoint']) {
    return transaction(db, 'readwrite', async tx => {
      const active = await tx.objectStore('identity').get('active')
      const queue = tx.objectStore('queue')
      const row = await queue.get(key)
      if (!row || row.checkpoint.digest !== expected || !ownsSourceLease(ticket, row.lease, active, Date.now())) return false
      bound.assertActive()
      await queue.put({ ...row, checkpoint }, key)
      return true
    }, signal)
  }

  let failure: SessionRequestError | undefined
  let complete = false
  try {
    bound.assertActive()
    const stored = await read()
    if (!stored) damaged()
    const result = await runSourceAttempt(address, stored.checkpoint, {
      account, signal, client: { bindSources: () => bound }, owns,
      read: async (_, slot) => stored.blobs.get(slot),
      replace: (_, digest, checkpoint) => replace(digest, checkpoint),
    })
    complete = true
    return result
  } catch (error) {
    if (error instanceof SessionRequestError) failure = error
    throw error
  } finally {
    // Cancellation stops the transfer but not this conditional release.
    const released = await transaction(db, 'readwrite', async tx => {
      const active = await tx.objectStore('identity').get('active')
      const queue = tx.objectStore('queue')
      const row = await queue.get(key)
      const now = Date.now()
      if (!row || !ownsSourceLease(ticket, row.lease, active, now)) return false
      const notBefore = now + (failure ? queueRetryDelay(failure, row.failures) : 0)
      const failures = complete ? 0 : Math.min(3, row.failures + 1)
      await queue.put({ checkpoint: row.checkpoint, notBefore, failures }, key)
      return true
    })
    if (complete) {
      signal.throwIfAborted()
      bound.assertActive()
      if (!released) throw new Error('STALE_LEASE')
    }
  }
}
