import { lstat, opendir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { reserveStage } from './staging-budget.ts'

function full(): never { throw new Error('QUOTA_EXCEEDED') }

// Called under the account lock. The grants table records provenance, not
// allocation. Measure only this account in this store, including interrupted
// publications and expired copies. Unknown entries require operator review.
export async function reservePackage(db: PoolClient, root: string, space: string, bytes: number,
  quota: number, reserve: number, signal: AbortSignal) {
  if (!Check(id, space) || !Number.isSafeInteger(quota) || !Number.isSafeInteger(bytes) ||
      bytes < 1 || bytes > quota) full()
  await reserveStage(db, root, [{ bytes }], reserve, signal)
  const dir = join(root, space)
  try {
    const before = await lstat(dir, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
      return null
    })
    if (!before) return
    if (!before.isDirectory() || await realpath(dir) !== dir) full()
    let available = BigInt(quota - bytes)
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted()
      if (!Check(id, entry.name.replace(/\.part$/, ''))) full()
      const stat = await lstat(join(dir, entry.name), { bigint: true })
      if (!stat.isFile() || stat.nlink !== 1n) full()
      available -= stat.size
      if (available < 0n) full()
    }
    const after = await lstat(dir, { bigint: true })
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino ||
        before.mtimeNs !== after.mtimeNs || await realpath(dir) !== dir) full()
  } catch {
    signal.throwIfAborted()
    full()
  }
}
