import { createCipheriv, createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_PNG_DECODE_SCANLINE_BYTES = 16 * 1024 * 1024 // 16 MiB decompression-bomb cap

const CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table.push(c >>> 0)
  }
  return table
})()

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    const entry = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0
    crc = entry ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1
  let s2 = 0
  for (const byte of bytes) {
    s1 = (s1 + byte) % 65521
    s2 = (s2 + s1) % 65521
  }
  return ((s2 << 16) | s1) >>> 0
}

/**
 * Emits a 100% deterministic RFC 1950 / RFC 1951 stored-block zlib stream
 * without depending on native zlib compression-level heuristics across OS builds.
 */
function zlibStoredStream(raw: Uint8Array): Buffer {
  const maxBlock = 65_535
  const parts: Buffer[] = [Buffer.from([0x78, 0x01])] // CMF=8/32K, FLG=1 (valid FCHECK)
  let offset = 0
  if (raw.byteLength === 0) {
    parts.push(Buffer.from([0x01, 0x00, 0x00, 0xff, 0xff]))
  } else {
    while (offset < raw.byteLength) {
      const remaining = raw.byteLength - offset
      const len = Math.min(remaining, maxBlock)
      const isFinal = offset + len >= raw.byteLength
      const header = Buffer.alloc(5)
      header[0] = isFinal ? 0x01 : 0x00
      header.writeUInt16LE(len, 1)
      header.writeUInt16LE((~len) & 0xffff, 3)
      parts.push(header, Buffer.from(raw.subarray(offset, offset + len)))
      offset += len
    }
  }
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(adler32(raw), 0)
  parts.push(checksum)
  return Buffer.concat(parts)
}

function domainHash(domain: string, seed: string, tag: string): Buffer {
  const hasher = createHash('sha256')
  for (const part of [domain, seed, tag]) {
    const encoded = Buffer.from(part, 'utf8')
    const lenBuf = Buffer.alloc(4)
    lenBuf.writeUInt32BE(encoded.byteLength, 0)
    hasher.update(lenBuf)
    hasher.update(encoded)
  }
  return hasher.digest()
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Generates a deterministic RFC 4122 UUID v4 derived strictly from (seed, tag) with length-prefixed framing.
 * Conforms to contracts/core.ts `^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`.
 */
export function deterministicUuidV4(seed: string, tag: string): string {
  const hash = domainHash('eln-a14-uuid', seed, tag)
  const bytes = Buffer.from(hash.subarray(0, 16))
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Creates a deterministic AES-256-CTR byte stream generator for arbitrarily large fixtures.
 * Hardware-accelerated in Node 24 OpenSSL and 100% platform/endian independent.
 */
export function createDeterministicByteStream(seed: string, tag: string): {
  nextChunk: (length: number) => Buffer
} {
  const key = domainHash('eln-a14-stream-key', seed, tag)
  const iv = domainHash('eln-a14-stream-iv', seed, tag).subarray(0, 16)
  const cipher = createCipheriv('aes-256-ctr', key, iv)
  const zeroBlockSize = 65_536
  const zeroBlock = Buffer.alloc(zeroBlockSize)

  return {
    nextChunk(length: number): Buffer {
      if (!Number.isSafeInteger(length) || length < 0) {
        throw new RangeError(`Invalid chunk length: ${length}`)
      }
      if (length === 0) return Buffer.alloc(0)
      if (length <= zeroBlockSize) {
        return cipher.update(zeroBlock.subarray(0, length))
      }
      const parts: Buffer[] = []
      let remaining = length
      while (remaining > 0) {
        const take = Math.min(remaining, zeroBlockSize)
        parts.push(cipher.update(zeroBlock.subarray(0, take)))
        remaining -= take
      }
      return Buffer.concat(parts, length)
    },
  }
}

export function deterministicBytes(seed: string, tag: string, length: number): Buffer {
  return createDeterministicByteStream(seed, tag).nextChunk(length)
}

export function createPngChunk(type: string, data: Uint8Array): Buffer {
  if (!/^[A-Za-z]{4}$/.test(type)) {
    throw new Error(`PNG chunk type must be 4 ASCII letters, got: ${type}`)
  }
  const typeBytes = Buffer.from(type, 'ascii')
  const lengthBytes = Buffer.alloc(4)
  lengthBytes.writeUInt32BE(data.byteLength, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBytes = Buffer.alloc(4)
  crcBytes.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lengthBytes, typeBytes, data, crcBytes])
}

/**
 * Deterministically builds a valid, standards-compliant 8-bit RGB PNG image
 * using deterministic stored-block zlib framing so bytes are bit-identical across all OS/zlib builds.
 */
export function createDeterministicPng(
  width: number,
  height: number,
  seed: string,
  tag: string,
): Buffer {
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) {
    throw new RangeError(`Invalid PNG dimensions: ${width}x${height}`)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // 8-bit depth
  ihdr[9] = 2 // RGB color type
  ihdr[10] = 0 // deflate
  ihdr[11] = 0 // adaptive filter
  ihdr[12] = 0 // no interlace

  const pixels = deterministicBytes(seed, `png-pixels:${tag}`, width * height * 3)
  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0 // Filter type None
    pixels.copy(raw, rowStart + 1, y * width * 3, (y + 1) * width * 3)
  }

  const compressed = zlibStoredStream(raw)
  const note = Buffer.from(`Software\0AN-Genesis-A14-Synthetic:${tag}`, 'latin1')
  return Buffer.concat([
    PNG_SIGNATURE,
    createPngChunk('IHDR', ihdr),
    createPngChunk('tEXt', note),
    createPngChunk('IDAT', compressed),
    createPngChunk('IEND', Buffer.alloc(0)),
  ])
}

export type PngValidationResult =
  | { ok: true, width: number, height: number }
  | { ok: false, reason: string }

/**
 * Strictly validates PNG signature, IHDR-first & 8-bit RGB format bytes, ASCII chunk names,
 * CRC32 of every chunk, contiguous IDAT, IEND termination, bounded zlib inflate, and scanline filter bytes.
 */
export function validatePngStructure(bytes: Uint8Array): PngValidationResult {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.byteLength < 8 + 25 + 12) {
    return { ok: false, reason: 'PNG too short' }
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, reason: 'Invalid PNG signature' }
  }

  let offset = 8
  let chunkIndex = 0
  let width = 0
  let height = 0
  let sawIhdr = false
  let sawIend = false
  let idatPhase: 'before' | 'inside' | 'after' = 'before'
  const idatParts: Buffer[] = []

  while (offset < buf.byteLength) {
    if (offset + 12 > buf.byteLength) {
      return { ok: false, reason: `Truncated PNG chunk header at offset ${offset}` }
    }
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    if (!/^[A-Za-z]{4}$/.test(type)) {
      return { ok: false, reason: `Invalid PNG chunk type bytes at offset ${offset}` }
    }
    const dataStart = offset + 8
    const dataEnd = dataStart + len
    const crcEnd = dataEnd + 4
    if (crcEnd > buf.byteLength) {
      return { ok: false, reason: `Truncated PNG chunk "${type}" at offset ${offset}` }
    }
    const expectedCrc = buf.readUInt32BE(dataEnd)
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd))
    if (expectedCrc !== actualCrc) {
      return { ok: false, reason: `CRC mismatch in PNG chunk "${type}"` }
    }

    const chunkData = buf.subarray(dataStart, dataEnd)
    if (chunkIndex === 0 && type !== 'IHDR') {
      return { ok: false, reason: 'First PNG chunk must be IHDR' }
    }
    if (type === 'IHDR') {
      if (sawIhdr || len !== 13) {
        return { ok: false, reason: 'Invalid or duplicate IHDR' }
      }
      width = chunkData.readUInt32BE(0)
      height = chunkData.readUInt32BE(4)
      const bitDepth = chunkData[8]
      const colorType = chunkData[9]
      const compression = chunkData[10]
      const filterMethod = chunkData[11]
      const interlace = chunkData[12]
      if (width < 1 || height < 1) {
        return { ok: false, reason: 'Non-positive PNG dimensions' }
      }
      if (bitDepth !== 8 || colorType !== 2 || compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        return {
          ok: false,
          reason: `Unsupported IHDR format (bitDepth=${bitDepth}, colorType=${colorType}, compression=${compression}, filter=${filterMethod}, interlace=${interlace})`,
        }
      }
      sawIhdr = true
    } else if (type === 'IDAT') {
      if (!sawIhdr) return { ok: false, reason: 'IDAT before IHDR' }
      if (idatPhase === 'after') return { ok: false, reason: 'Non-contiguous IDAT chunks' }
      idatPhase = 'inside'
      idatParts.push(chunkData)
    } else if (type === 'IEND') {
      if (len !== 0) return { ok: false, reason: 'Non-empty IEND chunk' }
      sawIend = true
      offset = crcEnd
      break
    } else if (idatPhase === 'inside') {
      idatPhase = 'after'
    }

    offset = crcEnd
    chunkIndex += 1
  }

  if (!sawIhdr || !sawIend || offset !== buf.byteLength || idatParts.length === 0) {
    return { ok: false, reason: 'Missing IHDR/IDAT/IEND or trailing bytes after IEND' }
  }

  const stride = 1 + width * 3
  const expectedScanlines = height * stride
  if (!Number.isSafeInteger(expectedScanlines) || expectedScanlines > MAX_PNG_DECODE_SCANLINE_BYTES) {
    return { ok: false, reason: `PNG decoded scanline size exceeds safety cap (${expectedScanlines} B)` }
  }

  try {
    const inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength: expectedScanlines + 1 })
    if (inflated.byteLength !== expectedScanlines) {
      return {
        ok: false,
        reason: `Unexpected inflated scanline length: ${inflated.byteLength} !== ${expectedScanlines}`,
      }
    }
    for (let y = 0; y < height; y += 1) {
      const filterByte = inflated[y * stride]
      if (filterByte === undefined || filterByte > 4) {
        return { ok: false, reason: `Invalid PNG scanline filter byte ${String(filterByte)} at row ${y}` }
      }
    }
  } catch (err) {
    return {
      ok: false,
      reason: `Zlib inflate failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  return { ok: true, width, height }
}

export function countCodePoints(value: string): number {
  let count = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
      }
    }
    count += 1
  }
  return count
}

export function findForbiddenUnicode(value: string): 'nul_byte' | 'lone_surrogate' | null {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x0000) return 'nul_byte'
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
        continue
      }
      return 'lone_surrogate'
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return 'lone_surrogate'
    }
  }
  return null
}
