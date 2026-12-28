import { createHash } from 'node:crypto'
import { lstat, mkdtemp, realpath, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { PoolClient } from 'pg'
import { privateFiles } from '../platform/private-files.ts'
import { reserveStage } from './staging-budget.ts'
import { readPrivateCopy } from './private-copy.ts'
import type { PackageLimits } from './private-package.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'

type Receipt = Parameters<typeof readPrivateCopy>[2]
type Prepared = ReturnType<typeof prepareInventory>
type Staged = { prepared: Prepared, original: Inventory, directory: string, spaceId: string }

function invalid(): never { throw new Error('INVALID_PRIVATE_COPY') }

// The package was already validated against this host receipt. Verify the
// second stream independently while slicing it into the plan's fresh keys.
// A replaced file cannot become visible to the callback, even at equal size.
async function extract(input: AsyncIterable<Uint8Array>, stage: Staged, pin: Receipt, signal: AbortSignal,
  created: string[]) {
  const files = stage.prepared.mapped.sources.files
  const store = privateFiles(stage.directory)
  const digest = createHash('sha256')
  const iterator = input[Symbol.asyncIterator]()
  let chunk: Uint8Array = new Uint8Array()
  let total = 0
  async function* take(length: number) {
    while (length > 0) {
      signal.throwIfAborted()
      if (!chunk.length) {
        const result = await iterator.next()
        if (result.done || result.value.byteLength > pin.bytes - total) invalid()
        chunk = result.value
        total += chunk.byteLength
        digest.update(chunk)
      }
      const count = Math.min(length, chunk.byteLength)
      yield chunk.subarray(0, count)
      chunk = chunk.subarray(count)
      length -= count
    }
  }
  async function skip(count: number) {
    for await (const _ of take(count)) signal.throwIfAborted()
  }
  try {
    const start = files.reduce((offset, file) => offset - file.bytes, pin.bytes - 32)
    if (start <= 0) invalid()
    await skip(start)
    for (const file of files) {
      signal.throwIfAborted()
      await store.put(stage.spaceId, file.fileId, take(file.bytes), file)
      created.push(file.fileId)
    }
    await skip(32)
    if (chunk.length || total !== pin.bytes || !(await iterator.next()).done || digest.digest('hex') !== pin.sha256) {
      invalid()
    }
  } finally { await iterator.return?.() }
}

async function clean(directory: string, spaceId: string, created: string[]) {
  const child = join(directory, spaceId)
  if (await realpath(directory) !== directory || !(await lstat(directory)).isDirectory()) invalid()
  try {
    if (await realpath(child) !== child || !(await lstat(child)).isDirectory()) invalid()
    for (const id of created) {
      // Journaled publication has already unlinked transferred slots.
      try { await unlink(join(child, id)) } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    }
    await rmdir(child)
  } catch (error) {
    if (created.length || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await rmdir(directory)
}

// The caller holds the authenticated transaction. Never pass a request
// path here; these roots are dedicated private directories selected by the host.
export async function withStagedCopy<T>(db: PoolClient, copyRoot: string, stagingRoot: string,
  receipt: Receipt, limits: PackageLimits, signal: AbortSignal, use: (stage: Staged) => Promise<T>,
  reserveBytes = 0) {
  const pin = { ...receipt }
  const original = await readPrivateCopy(db, copyRoot, pin, limits, signal)
  const prepared = prepareInventory(original, new Map(original.sources.files.map(file => [file.fileId, file])))
  const { rows: [scope] } = await db.query<{ id: string }>('SELECT current_space() AS id')
  if (!scope?.id || !/^[0-9a-f-]{36}$/.test(scope.id) || copyRoot === stagingRoot ||
      await realpath(stagingRoot) !== stagingRoot || !(await lstat(stagingRoot)).isDirectory()) invalid()
  signal.throwIfAborted()
  await reserveStage(db, stagingRoot, prepared.mapped.sources.files, reserveBytes, signal)
  const directory = await mkdtemp(join(stagingRoot, 'restore-'))
  const stage = Object.freeze({ prepared, original, directory, spaceId: scope.id })
  const created: string[] = []
  try {
    try {
      const source = await privateFiles(copyRoot).open(scope.id, pin.id)
      try { await extract(source, stage, pin, signal, created) } finally { source.destroy() }
    } catch {
      if (signal.aborted) throw new Error('ARCHIVE_CANCELLED')
      invalid()
    }
    signal.throwIfAborted()
    return await use(stage)
  } finally { await clean(directory, scope.id, created) }
}
