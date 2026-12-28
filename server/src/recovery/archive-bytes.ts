import { createHash } from 'node:crypto'
import { isUint8Array } from 'node:util/types'
import { preflightArchive } from './archive-preflight.ts'

type Directory = Parameters<typeof preflightArchive>[2]
type Limits = Parameters<typeof preflightArchive>[3]
type FileStream = { path: string, chunks: AsyncIterable<Uint8Array> }
type Pin = { bytes: number, sha256: string }

function plan(format: string, packedBytes: number, entries: Directory, limits: Limits,
  expected: ReadonlyMap<string, string>) {
  const checked = preflightArchive(format, packedBytes, entries, limits)
  if (!checked.ok) return
  const remaining = new Map<string, Pin>()
  for (const entry of entries) {
    if (entry.kind === 'directory') continue
    const sha256 = expected.get(entry.path)
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return
    remaining.set(entry.path, { bytes: entry.bytes, sha256 })
  }
  if (!remaining.size || remaining.size !== expected.size) return
  return { remaining, total: checked.expandedBytes }
}

async function matches(chunks: FileStream['chunks'], pin: Pin, signal: AbortSignal) {
  const hash = createHash('sha256')
  let left = pin.bytes
  for await (const chunk of chunks) {
    signal.throwIfAborted()
    if (!isUint8Array(chunk) || chunk.byteLength > left) return false
    left -= chunk.byteLength
    hash.update(chunk)
  }
  return !left && hash.digest('hex') === pin.sha256
}

// Pins are private staging metadata, including a separately pinned manifest.
// They do not authenticate an owner. The decoder must separately bound packed
// input and chunk size, honor cancellation on pending reads and never publish
// data from this pass. Any later restore must use the same immutable bytes.
export async function verifyArchiveBytes(
  format: string, packedBytes: number, entries: Directory, limits: Limits,
  expected: ReadonlyMap<string, string>, files: AsyncIterable<FileStream>, signal: AbortSignal,
) {
  try {
    signal.throwIfAborted()
    const checked = plan(format, packedBytes, entries, limits, expected)
    if (!checked) throw new Error()
    const { remaining, total } = checked
    const count = remaining.size
    let expandedBytes = 0
    for await (const file of files) {
      signal.throwIfAborted()
      const path = file.path
      const pin = remaining.get(path)
      if (!pin || pin.bytes > total - expandedBytes || !await matches(file.chunks, pin, signal)) throw new Error()
      signal.throwIfAborted()
      remaining.delete(path)
      expandedBytes += pin.bytes
    }
    signal.throwIfAborted()
    if (remaining.size || expandedBytes !== total) throw new Error()
    return { files: count, expandedBytes }
  } catch {
    // Decoder errors, including iterator cleanup and abort reasons, may contain private paths.
    throw new Error(signal.aborted ? 'ARCHIVE_CANCELLED' : 'INVALID_ARCHIVE_BYTES')
  }
}
