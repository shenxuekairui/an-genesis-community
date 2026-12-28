import type { WebAccess } from './web-access.ts'
import type { Cursor } from '../local/pending-revisions.ts'

export type PendingItem = Cursor & {
  latest: number, kind: 'note' | 'reference', text: string, fileCount: number, externalCount: number,
  targets: readonly Readonly<{ id: string, baseVersion: number }>[],
  received?: boolean, notBefore: number, largeCount: number, overLimit: boolean, damaged: boolean,
}

export interface PendingPort {
  list(after: Cursor | undefined, signal: AbortSignal): Promise<{ items: PendingItem[], local?: number, after: Cursor | null }>
  resume(item: PendingItem, consent: boolean, signal: AbortSignal): Promise<void>
}

export type PendingSummary = {
  local: number, pending: number, partial: number, damaged: number, total: number
}

// Keep backup and logout warnings aligned. A queue page may have no items
// and still have saved drafts or more versions. Never return partial counts.
export async function summarizePending(transfers: PendingPort, signal: AbortSignal): Promise<PendingSummary> {
  const counts = { local: 0, pending: 0, partial: 0, damaged: 0, total: 0 }
  const seen = new Set<string>()
  let cursor: Cursor | undefined
  for (;;) {
    signal.throwIfAborted()
    const { items, local = 0, after } = await transfers.list(cursor, signal)
    signal.throwIfAborted()
    counts.local += local
    counts.total += local + items.length
    for (const item of items) {
      if (item.damaged) counts.damaged++
      else if (item.received) counts.partial++
      else counts.pending++
    }
    if (!after) return counts
    const key = after.draftId + '/' + after.version
    if (seen.has(key)) throw new Error('INVALID_CURSOR')
    seen.add(key)
    cursor = after
  }
}

export function pendingPort(access: WebAccess, onConfirmed: (item: PendingItem) => void): PendingPort {
  const { db, owner, client, signal: life } = access
  const account = Object.freeze({ ...access.account })
  const binding = client?.bindSources(account)
  // A row is usable only in the UI that listed it. Do not expose the journal
  // or allow a previous login's selection to target the new account.
  const receipts = new WeakMap<PendingItem, string>()
  return {
    async list(after, cancellation) {
      const signal = AbortSignal.any([life, cancellation])
      binding?.assertActive()
      const page = await db.listPending(owner, after, signal)
      signal.throwIfAborted()
      binding?.assertActive()
      const items = page.items.map(({ sizes, digest, ...summary }) => {
        const row: PendingItem = Object.freeze({
          ...summary, targets: Object.freeze(summary.targets.map(target => Object.freeze(target))),
          largeCount: sizes.filter(bytes => bytes > account.promptBytes).length,
          overLimit: sizes.some(bytes => bytes > account.maxFileBytes),
        })
        if (!row.damaged) receipts.set(row, digest)
        return row
      })
      return { items, local: page.local ?? 0, after: page.after }
    },
    async resume(item, consent, cancellation) {
      const signal = AbortSignal.any([life, cancellation])
      signal.throwIfAborted()
      if (!binding || !navigator.onLine) throw new Error('NETWORK_INTERRUPTED')
      binding.assertActive()
      const digest = receipts.get(item)
      if (!digest) throw new Error('STALE_SOURCE_STEP')
      if (item.overLimit) throw new Error('FILE_TOO_LARGE')
      if (item.largeCount && consent !== true) throw new Error('CONSENT_REQUIRED')
      const result = await db.resumePending(owner, { draftId: item.draftId, version: item.version, digest },
        consent, { account, client: { bindSources: () => binding }, signal })
      binding.assertActive()
      signal.throwIfAborted()
      if (!('confirmed' in result && result.confirmed === true)) throw new Error('REFERENCE_PENDING')
      receipts.delete(item)
      onConfirmed(item)
    },
  }
}
