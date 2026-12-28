import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import type { PoolClient } from 'pg'
import { privateFiles } from '../platform/private-files.ts'
import { decodePackage, encodePackage, type PackageLimits } from './private-package.ts'
import { readInventory } from './recovery-inventory.ts'

type Receipt = { id: string, bytes: number, sha256: string }
function invalid(): never { throw new Error('INVALID_PRIVATE_COPY') }

async function scope(db: PoolClient) {
  const { rows: [row] } = await db.query<{ id: string }>('SELECT space_id AS id FROM spaces WHERE space_id=current_space()')
  return row?.id ?? invalid()
}

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

// Both roots are host-owned private storage, never request fields. The
// caller supplies the authorized business transaction and a storage budget.
export async function makePrivateCopy(db: PoolClient, sourceRoot: string, copyRoot: string,
  limits: PackageLimits, signal: AbortSignal, reserve?: (bytes: number) => Promise<void>): Promise<Receipt> {
  signal.throwIfAborted()
  if (contains(sourceRoot, copyRoot) || contains(copyRoot, sourceRoot)) invalid()
  const original = privateFiles(sourceRoot)
  const copies = privateFiles(copyRoot)
  const space = await scope(db)
  const inventory = await readInventory(db, sourceRoot, signal)
  async function* open(id: string) {
    yield* await original.open(space, id)
  }
  // Premeasure, then atomically publish only if the second stream agrees.
  // The storage adapter syncs the temporary file and never replaces a key.
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of encodePackage(inventory, open, limits, signal)) {
    bytes += chunk.length
    hash.update(chunk)
  }
  const receipt = { id: randomUUID(), bytes, sha256: hash.digest('hex') }
  await reserve?.(receipt.bytes)
  signal.throwIfAborted()
  await copies.put(space, receipt.id, encodePackage(inventory, open, limits, signal), receipt)
  return receipt
}

// Read from the independent root only. A file key is not authorization.
// Use a host-stored receipt, not a digest supplied by the package itself.
export async function readPrivateCopy(db: PoolClient, copyRoot: string, receipt: Receipt,
  limits: PackageLimits, signal: AbortSignal) {
  try {
    signal.throwIfAborted()
    const { id, bytes, sha256 } = receipt
    const space = await scope(db)
    const source = await privateFiles(copyRoot).open(space, id)
    try {
      const result = await decodePackage(source, limits, signal)
      if (result.bytes !== bytes || result.sha256 !== sha256) invalid()
      return result.inventory
    } finally { source.destroy() }
  } catch {
    if (signal.aborted) throw new Error('ARCHIVE_CANCELLED')
    invalid()
  }
}
