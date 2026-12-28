import { lstat, realpath, statfs } from 'node:fs/promises'
import { isAbsolute, parse, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PoolClient } from 'pg'

function quota(): never { throw new Error('QUOTA_EXCEEDED') }

// Take the same transaction lock as original uploads. Waiting on the
// blocking SQL variant would leave a cancelled restore queued indefinitely.
async function lock(db: PoolClient, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted()
    const { rows: [row] } = await db.query<{ held: boolean }>(
      'SELECT pg_try_advisory_xact_lock(134717, 1) AS held')
    signal.throwIfAborted()
    if (row?.held === true) return
    if (row?.held !== false) quota()
    await delay(50, undefined, { signal })
  }
}

// The caller keeps this business transaction open through extraction.
// Staging uses physical capacity, independent of the final account quota.
export async function reserveStage(db: PoolClient, root: string, files: readonly { bytes: number }[],
  reserveBytes: number, signal: AbortSignal): Promise<void> {
  try {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(reserveBytes) || reserveBytes < 0 || !Array.isArray(files) ||
        !isAbsolute(root) || resolve(root) !== root || parse(root).root === root) quota()
    let total = 0
    for (const { bytes } of files) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) quota()
      total += bytes
      if (!Number.isSafeInteger(total)) quota()
    }
    await lock(db, signal)
    if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) quota()
    signal.throwIfAborted()
    const { bavail, bsize } = await statfs(root, { bigint: true })
    signal.throwIfAborted()
    const remaining = bsize * bavail - BigInt(reserveBytes)
    if (bsize <= 0n || remaining < BigInt(total)) quota()
    // Pending reservations from every space are visible only to can_reserve.
    const { rows: [result] } = await db.query<{ fits: boolean }>(
      'SELECT can_reserve($1,$2) AS fits', [total, remaining.toString()])
    signal.throwIfAborted()
    if (result?.fits !== true) quota()
  } catch {
    // Never surface a filesystem path, database detail or cancellation reason.
    throw new Error(signal.aborted ? 'ARCHIVE_CANCELLED' : 'QUOTA_EXCEEDED')
  }
}
