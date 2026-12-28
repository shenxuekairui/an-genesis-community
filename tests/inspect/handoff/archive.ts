import { crc32, inflateRawSync } from 'node:zlib'
import type { Entry, Finding } from './audit.ts'

function requireZip(condition: boolean) {
  if (!condition) throw Error('INVALID_ZIP')
}

// A bounded ZIP32 reader for synthetic acceptance tests. No file is written,
// and no archive name is ever interpreted as an OS path. Walk the directory
// and require its local records to cover the whole region exactly once.
function readZip(bytes: Uint8Array) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const word = (offset: number) => data.readUInt16LE(offset)
  const long = (offset: number) => data.readUInt32LE(offset)
  const end = data.length - 22
  requireZip(long(end) === 0x06054b50 && long(end + 4) === 0 && word(end + 20) === 0)
  const count = word(end + 10)
  const start = long(end + 16)
  requireZip(count === word(end + 8) && count !== 0xffff && start + long(end + 12) === end)
  let central = start, local = 0, remaining = 64 * 1024 * 1024
  const files: Entry[] = []
  for (let i = 0; i < count; i++) {
    requireZip(long(central) === 0x02014b50 && long(central + 42) === local && long(local) === 0x04034b50)
    const nameLength = word(central + 28)
    const name = data.subarray(central + 46, central + 46 + nameLength)
    const flags = word(central + 8), method = word(central + 10)
    const crc = long(central + 16), compressed = long(central + 20), size = long(central + 24)
    const descriptor = !!(flags & 8)
    // No encryption, extras, comments, other disks, directory entries or symlinks.
    const attrs = long(central + 38)
    requireZip((flags & ~0x0808) === 0 && (method === 0 || method === 8) &&
      long(central + 30) === 0 && long(central + 34) === 0 &&
      (attrs & 0xffff) === 0 && (attrs >>> 28 === 0 || attrs >>> 28 === 8))
    requireZip(data.subarray(central + 6, central + 16).equals(data.subarray(local + 4, local + 14)) &&
      word(local + 26) === nameLength && word(local + 28) === 0 &&
      name.equals(data.subarray(local + 30, local + 30 + nameLength)) &&
      name.length > 0 && name.every(n => n >= 0x20 && n < 0x7f))
    const integrity = data.subarray(central + 16, central + 28)
    requireZip(data.subarray(local + 14, local + 26).equals(descriptor ? Buffer.alloc(12) : integrity))
    local += 30 + nameLength
    requireZip(local + compressed <= start)
    let payload: Uint8Array = data.subarray(local, local + compressed)
    local += compressed
    if (descriptor) {
      if (long(local) === 0x08074b50) local += 4
      requireZip(data.subarray(local, local + 12).equals(integrity))
      local += 12
    }
    if (method === 8) {
      requireZip(size <= remaining)
      remaining -= size
      // Node's sync info overload returns the consumed input count as well as the data.
      const output: unknown = inflateRawSync(payload, { info: true, maxOutputLength: Math.max(1, size) })
      if (!output || typeof output !== 'object' || !('buffer' in output && Buffer.isBuffer(output.buffer)) ||
          !('engine' in output && output.engine && typeof output.engine === 'object' &&
            'bytesWritten' in output.engine && output.engine.bytesWritten === compressed)) throw Error('INVALID_ZIP')
      payload = output.buffer
    }
    requireZip(payload.byteLength === size && crc32(payload) === crc)
    files.push([name.toString('ascii'), payload])
    central += 46 + nameLength
  }
  requireZip(central === end && local === start)
  return files
}

export function inspectZip<T>(zip: Uint8Array, inspect: (files: Entry[]) => T) {
  let files
  try {
    files = readZip(zip)
  } catch {
    return { ok: false, issues: [{ code: 'INVALID_ZIP', at: 'zip' }] as Finding[] }
  }
  return inspect(files)
}
