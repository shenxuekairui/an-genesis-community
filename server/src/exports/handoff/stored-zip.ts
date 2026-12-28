import { isUint8Array } from 'node:util/types'
import { crc32 } from 'node:zlib'

type Write = (chunk: Uint8Array) => Promise<void>
export type Member = {
  path: string
  bytes: number
  open: () => Promise<{ crc: number, stream: (write: Write) => Promise<void> }>
}

type File = Member & { offset: number }
type Layout = { files: File[], directory: number, total: number }
const localSize = 30, centralSize = 46, endSize = 22

function invalid(): never { throw new Error('INVALID_HANDOFF_ARCHIVE') }
function tooLarge(): never { throw new RangeError('HANDOFF_TOO_LARGE') }

// Pin D06's ASCII names, sizes and readers before the first await. Neither a
// sink nor an original is touched until all headers fit, including the EOCD.
function layout(members: Member[], maxBytes: number): Layout {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) invalid()
  if (members.length >= 0xffff || maxBytes < endSize) tooLarge()
  const names = new Set<string>()
  const files: File[] = []
  let directory = 0, total = endSize
  for (const { path, bytes, open } of members) {
    if (typeof path !== 'string' || path.length > 0xffff || names.has(path) ||
        !path.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part)) ||
        !Number.isSafeInteger(bytes) || bytes < 0 || typeof open !== 'function') invalid()
    names.add(path)
    total += localSize + centralSize + 2 * path.length + bytes
    if (total > maxBytes || total > 0xffffffff) tooLarge()
    files.push({ path, bytes, open, offset: directory })
    directory += localSize + path.length + bytes
  }
  return { files, directory, total }
}

// STORE, UTF-8 flag only, fixed DOS epoch. Both headers contain the known
// CRC and sizes so the writer never seeks backwards or adds a descriptor.
function header({ path, bytes, offset }: File, crc: number, central: boolean) {
  const size = central ? centralSize : localSize
  const out = Buffer.alloc(size + path.length)
  out.writeUInt32LE(central ? 0x02014b50 : 0x04034b50)
  if (central) {
    out.writeUInt16LE(20, 4)
    out.writeUInt32LE(offset, 42)
  }
  const common = central ? 6 : 4
  out.writeUInt16LE(20, common)
  out.writeUInt16LE(0x0800, common + 2)
  out.writeUInt16LE(33, common + 8)
  out.writeUInt32LE(crc, common + 10)
  out.writeUInt32LE(bytes, common + 14)
  out.writeUInt32LE(bytes, common + 18)
  out.writeUInt16LE(path.length, common + 22)
  out.write(path, size, 'ascii')
  return out
}

async function emit({ files, directory, total }: Layout, write: Write, signal?: AbortSignal) {
  const checksums: number[] = []
  async function send(chunk: Uint8Array) {
    signal?.throwIfAborted()
    await write(chunk)
    signal?.throwIfAborted()
  }

  for (const file of files) {
    signal?.throwIfAborted()
    const { crc, stream } = await file.open()
    signal?.throwIfAborted()
    if (!Number.isInteger(crc) || crc < 0 || crc > 0xffffffff || typeof stream !== 'function') invalid()
    await send(header(file, crc, false))
    let count = 0, actual = 0, busy = false, closed = false
    try {
      await stream(async chunk => {
        if (closed || busy || !isUint8Array(chunk) || chunk.byteLength > file.bytes - count) {
          closed = true
          invalid()
        }
        busy = true
        count += chunk.byteLength
        actual = crc32(chunk, actual)
        await send(chunk)
        busy = false
      })
      signal?.throwIfAborted()
      if (closed || busy || count !== file.bytes || actual !== crc) invalid()
    } finally {
      closed = true
    }
    checksums.push(crc)
  }

  for (const [i, file] of files.entries()) await send(header(file, checksums[i]!, true))
  const end = Buffer.alloc(endSize)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(total - endSize - directory, 12)
  end.writeUInt32LE(directory, 16)
  await send(end)
  return total
}

// A sink must consume each chunk before resolving and discard all staged
// bytes on failure. No unverified prefix is suitable for publication.
export async function writeStoredZip(members: Member[], maxBytes: number, write: Write, signal?: AbortSignal) {
  signal?.throwIfAborted()
  return emit(layout(members, maxBytes), write, signal)
}

// 028 requires a single atomic bytea insert. Only this sink holds the ZIP.
// Expose shared entry views only after all content and CRC checks succeed.
export async function storedZip(members: Member[], maxBytes: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const plan = layout(members, maxBytes)
  const zip = Buffer.alloc(plan.total)
  let cursor = 0
  await emit(plan, async chunk => {
    zip.set(chunk, cursor)
    cursor += chunk.byteLength
  }, signal)
  if (cursor !== plan.total) invalid()
  const entries = new Map<string, Buffer>()
  for (const { path, bytes, offset } of plan.files) {
    const start = offset + localSize + path.length
    entries.set(path, zip.subarray(start, start + bytes))
  }
  return { entries, zip }
}
