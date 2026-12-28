import { createHash } from 'node:crypto'
import { isUint8Array } from 'node:util/types'
import { preflightArchive } from './archive-preflight.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'

export type PackageLimits = {
  maxPackedBytes: number, maxExpandedBytes: number, maxEntries: number, maxManifestBytes: number,
}
type Stream = AsyncIterable<Uint8Array>
const magic = Buffer.from('eln-backup/1\n', 'ascii')
const prefix = magic.length + 4
const footer = 32
function invalid(): never { throw new Error('INVALID_PRIVATE_PACKAGE') }
function failed(signal: AbortSignal): never {
  if (signal.aborted) throw new Error('ARCHIVE_CANCELLED')
  invalid()
}

function bounds(limits: PackageLimits) {
  const values = [limits.maxManifestBytes, limits.maxExpandedBytes, limits.maxPackedBytes, limits.maxEntries]
  if (values.some(n => !Number.isSafeInteger(n) || n <= 0)) invalid()
  return Math.min(limits.maxManifestBytes, limits.maxExpandedBytes, limits.maxPackedBytes - prefix - footer, 0xffffffff)
}

// Paths are implicit. Never interpret the title, original filename or
// external locator as an archive path. The manifest is the sole directory.
function layout(input: Inventory, length: number, limits: PackageLimits) {
  const files = input.sources.files
  if (!Array.isArray(files) || files.length >= limits.maxEntries) invalid()
  let total = prefix + length + footer
  const entries = [{ path: 'manifest.json', bytes: length, kind: 'file' }]
  for (const file of files) {
    if (typeof file.fileId !== 'string' || !Number.isSafeInteger(file.bytes) || file.bytes < 0) invalid()
    entries.push({ path: 'objects/' + file.fileId, bytes: file.bytes, kind: 'file' })
    total += file.bytes
  }
  if (!preflightArchive('eln-backup/1', total, entries, limits).ok) invalid()
  return total
}

// Only the backup host may supply open(), bound to its locked source space.
// The caller must discard all partial output if iteration does not finish.
export async function* encodePackage(input: Inventory, open: (fileId: string) => Stream,
  limits: PackageLimits, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  try {
    signal.throwIfAborted()
    const cap = bounds(limits)
    const inventory: Inventory = structuredClone(input)
    const manifest = Buffer.from(JSON.stringify(inventory))
    if (manifest.length > cap) invalid()
    layout(inventory, manifest.length, limits)
    const files = inventory.sources.files
    // Validate structure before writing. Verify the actual streams below.
    prepareInventory(inventory, new Map(files.map(file => [file.fileId, file])))
    const start = Buffer.alloc(prefix)
    magic.copy(start)
    start.writeUInt32BE(manifest.length, magic.length)
    const hash = createHash('sha256').update(start).update(manifest)
    yield start
    signal.throwIfAborted()
    yield manifest
    for (const file of files) {
      signal.throwIfAborted()
      const digest = createHash('sha256')
      let left = file.bytes
      for await (const block of open(file.fileId)) {
        signal.throwIfAborted()
        if (!isUint8Array(block) || block.byteLength > left) invalid()
        if (!block.byteLength) continue
        const bytes = Buffer.from(block)
        left -= bytes.length
        hash.update(bytes)
        digest.update(bytes)
        yield bytes
      }
      if (left || digest.digest('hex') !== file.sha256) invalid()
    }
    signal.throwIfAborted()
    yield hash.digest()
    signal.throwIfAborted()
  } catch { failed(signal) }
}

function parseManifest(data: Buffer): Inventory {
  const value: Inventory = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data))
  // Reject duplicate names, alternative number encodings and trailing data.
  if (!data.equals(Buffer.from(JSON.stringify(value)))) invalid()
  return value
}

// A bounded sequential verification pass. Only the manifest is buffered.
// The trailing digest detects damage, never ownership. Bind the full package
// digest to the authenticated validation job and recheck on consumption.
export async function decodePackage(stream: Stream, limits: PackageLimits, signal: AbortSignal) {
  try {
    signal.throwIfAborted()
    const cap = bounds(limits)
    const hash = createHash('sha256')
    const all = createHash('sha256')
    const header = Buffer.alloc(prefix)
    const trailer = Buffer.alloc(footer)
    let manifest: Buffer | undefined
    let input: Inventory | undefined
    let cursor = 0, total = 0, bytes = 0, index = 0
    let fileHash = createHash('sha256')
    const measured = new Map<string, { bytes: number, sha256: string }>()
    function finishFiles() {
      while (input && index < input.sources.files.length) {
        const file = input.sources.files[index]!
        if (cursor !== file.bytes) break
        const sha256 = fileHash.digest('hex')
        if (file.sha256 !== sha256) invalid()
        measured.set(file.fileId, { bytes: cursor, sha256 })
        fileHash = createHash('sha256')
        cursor = 0
        index++
      }
    }
    for await (const chunk of stream) {
      signal.throwIfAborted()
      if (!isUint8Array(chunk) || chunk.byteLength > limits.maxPackedBytes - bytes) invalid()
      bytes += chunk.byteLength
      all.update(chunk)
      let pos = 0
      while (pos < chunk.length) {
        const file = input?.sources.files[index]
        const end = !manifest ? header : !input ? manifest : file ? undefined : trailer
        const remaining = (end?.length ?? file!.bytes) - cursor
        if (remaining <= 0) invalid()
        const part = chunk.subarray(pos, pos + remaining)
        pos += part.byteLength
        if (end !== trailer) hash.update(part)
        if (end) end.set(part, cursor)
        else fileHash.update(part)
        cursor += part.length
        if (part.length < remaining) continue
        if (end === header) {
          if (!header.subarray(0, magic.length).equals(magic)) invalid()
          const length = header.readUInt32BE(magic.length)
          if (!length || length > cap) invalid()
          manifest = Buffer.alloc(length)
          cursor = 0
        } else if (end === manifest && manifest) {
          input = parseManifest(manifest)
          total = layout(input, manifest.length, limits)
          cursor = 0
          finishFiles()
        } else if (file) finishFiles()
      }
    }
    signal.throwIfAborted()
    if (!input || bytes !== total || index !== input.sources.files.length ||
        cursor !== footer || !trailer.equals(hash.digest())) invalid()
    prepareInventory(input, measured)
    return { inventory: input, sha256: all.digest('hex'), bytes }
  } catch { failed(signal) }
}
