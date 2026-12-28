import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import type { CreateSource } from '../../../contracts/core.ts'
import type { PngValidationResult, SyntheticMediaAsset } from './types.ts'

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_STORED_BLOCK_BYTES = 65_535
const MOD_ADLER = 65_521
const MAX_PNG_PIXELS = 16_777_216

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

const INK_PALETTE: readonly (readonly [number, number, number])[] = [
  [0x1b, 0x49, 0x65], // deep cobalt ink
  [0x7a, 0x20, 0x3b], // burgundy ink
  [0x1e, 0x56, 0x31], // forest green ink
  [0x8f, 0x4f, 0x13], // amber ochre ink
  [0x46, 0x35, 0x73], // slate violet ink
  [0x13, 0x62, 0x69], // lab teal ink
]

const ACCENT_PALETTE: readonly (readonly [number, number, number])[] = [
  [0x3c, 0x8d, 0x99],
  [0xc0, 0x56, 0x6c],
  [0x4c, 0x91, 0x64],
  [0xc9, 0x86, 0x38],
  [0x7b, 0x67, 0xaa],
  [0x2b, 0x8a, 0x8a],
]

export function sha256Hex(data: Uint8Array | string): string {
  const hash = createHash('sha256')
  if (typeof data === 'string') {
    hash.update(data, 'utf8')
  } else {
    hash.update(data)
  }
  return hash.digest('hex')
}

export function deterministicUuidV4(seed: string, tag: string): string {
  const seedBytes = Buffer.from(seed, 'utf8')
  const tagBytes = Buffer.from(tag, 'utf8')
  const hash = createHash('sha256')
  hash.update(`eln-g02-uuid-v4:${seedBytes.byteLength}:`)
  hash.update(seedBytes)
  hash.update(`:${tagBytes.byteLength}:`)
  hash.update(tagBytes)
  const digest = hash.digest()
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i++) {
    bytes[i] = digest[i] ?? 0
  }
  // RFC 4122 version 4 and variant 10xx
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80

  const hex: string[] = []
  for (let i = 0; i < 16; i++) {
    hex.push((bytes[i] ?? 0).toString(16).padStart(2, '0'))
  }
  return [
    hex.slice(0, 4).join(''),
    hex.slice(4, 6).join(''),
    hex.slice(6, 8).join(''),
    hex.slice(8, 10).join(''),
    hex.slice(10, 16).join(''),
  ].join('-')
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.byteLength; i++) {
    const idx = (crc ^ (bytes[i] ?? 0)) & 0xff
    crc = ((CRC32_TABLE[idx] ?? 0) ^ (crc >>> 8)) >>> 0
  }
  return (crc ^ 0xffffffff) >>> 0
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1
  let s2 = 0
  for (let i = 0; i < bytes.byteLength; i++) {
    s1 = (s1 + (bytes[i] ?? 0)) % MOD_ADLER
    s2 = (s2 + s1) % MOD_ADLER
  }
  return (((s2 << 16) | s1) >>> 0)
}

/**
 * Pure deterministic RFC 1950/1951 stored-block zlib encoder.
 * Produces bit-identical bytes across every OS, CPU, and zlib version.
 */
function zlibStoredBlockEncode(raw: Uint8Array): Uint8Array {
  const blockCount = Math.max(1, Math.ceil(raw.byteLength / MAX_STORED_BLOCK_BYTES))
  const totalBytes = 2 + raw.byteLength + blockCount * 5 + 4
  const out = new Uint8Array(totalBytes)
  let pos = 0

  // RFC 1950 header: CMF=0x78 (deflate, 32K window), FLG=0x01 (check bits: 30721 % 31 === 0)
  out[pos++] = 0x78
  out[pos++] = 0x01

  let offset = 0
  for (let b = 0; b < blockCount; b++) {
    const remaining = raw.byteLength - offset
    const blockLen = Math.min(remaining, MAX_STORED_BLOCK_BYTES)
    const isFinal = b === blockCount - 1
    const nlen = (~blockLen) & 0xffff

    out[pos++] = isFinal ? 0x01 : 0x00
    out[pos++] = blockLen & 0xff
    out[pos++] = (blockLen >>> 8) & 0xff
    out[pos++] = nlen & 0xff
    out[pos++] = (nlen >>> 8) & 0xff

    if (blockLen > 0) {
      out.set(raw.subarray(offset, offset + blockLen), pos)
      pos += blockLen
      offset += blockLen
    }
  }

  const checksum = adler32(raw)
  out[pos++] = (checksum >>> 24) & 0xff
  out[pos++] = (checksum >>> 16) & 0xff
  out[pos++] = (checksum >>> 8) & 0xff
  out[pos++] = checksum & 0xff
  return out
}

function writeUint32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff
  target[offset + 1] = (value >>> 16) & 0xff
  target[offset + 2] = (value >>> 8) & 0xff
  target[offset + 3] = value & 0xff
}

function readUint32BE(source: Uint8Array, offset: number): number {
  const b0 = source[offset] ?? 0
  const b1 = source[offset + 1] ?? 0
  const b2 = source[offset + 2] ?? 0
  const b3 = source[offset + 3] ?? 0
  return (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0)
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  if (type.length !== 4) {
    throw new Error(`Invalid PNG chunk type length: ${type}`)
  }
  const chunk = new Uint8Array(12 + data.byteLength)
  writeUint32BE(chunk, 0, data.byteLength)
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i) & 0xff
  }
  chunk.set(data, 8)
  const crcInput = chunk.subarray(4, 8 + data.byteLength)
  writeUint32BE(chunk, 8 + data.byteLength, crc32(crcInput))
  return chunk
}

function sanitizeLatin1NoNul(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0x20 && code <= 0x7e) {
      out += value[i] ?? ''
    } else if (code !== 0) {
      out += '_'
    }
  }
  return out
}

export function createSyntheticNotebookPng(options: {
  width: number
  height: number
  seed: string
  tag: string
  paletteIndex: number
  pageNumber: number
}): Uint8Array {
  const { width, height, seed, tag, paletteIndex, pageNumber } = options
  if (!Number.isInteger(width) || width < 1 || width > 4096) {
    throw new RangeError(`Invalid PNG width: ${String(width)}`)
  }
  if (!Number.isInteger(height) || height < 1 || height > 4096) {
    throw new RangeError(`Invalid PNG height: ${String(height)}`)
  }

  const rowStride = 1 + width * 3
  const raw = new Uint8Array(height * rowStride)

  const setPixel = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || x >= width || y < 0 || y >= height) return
    const idx = y * rowStride + 1 + x * 3
    raw[idx] = r
    raw[idx + 1] = g
    raw[idx + 2] = b
  }

  const fillRect = (
    x0: number,
    y0: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
  ): void => {
    const xEnd = Math.min(width, x0 + w)
    const yEnd = Math.min(height, y0 + h)
    for (let y = Math.max(0, y0); y < yEnd; y++) {
      for (let x = Math.max(0, x0); x < xEnd; x++) {
        setPixel(x, y, r, g, b)
      }
    }
  }

  // 1. Warm notebook paper background #F8FAF8 (filter byte 0 on every scanline)
  for (let y = 0; y < height; y++) {
    raw[y * rowStride] = 0
    for (let x = 0; x < width; x++) {
      setPixel(x, y, 0xf8, 0xfa, 0xf8)
    }
  }

  // 2. Teal header bar #0C383B
  const headerHeight = Math.max(2, Math.min(16, Math.floor(height * 0.16)))
  fillRect(0, 0, width, headerHeight, 0x0c, 0x38, 0x3b)

  // 3. Subtle horizontal ruled lines every 16 px below header
  for (let y = headerHeight + 12; y < height; y += 16) {
    fillRect(0, y, width, 1, 0xdc, 0xe6, 0xe4)
  }

  // 4. Subtle left margin line #D9A7A7
  const marginX = Math.max(2, Math.min(18, Math.floor(width * 0.13)))
  fillRect(marginX, headerHeight, 1, height - headerHeight, 0xd9, 0xa7, 0xa7)

  // 5. Page-number pip indicators inside header bar
  const pipCount = Math.max(1, Math.min(8, Math.abs(Math.trunc(pageNumber)) || 1))
  for (let p = 0; p < pipCount; p++) {
    const pipX = width - 4 - p * 5
    const pipY = Math.max(1, Math.floor(headerHeight / 2) - 1)
    fillRect(pipX - 2, pipY, 3, Math.min(3, headerHeight - 1), 0xe6, 0xf2, 0xf0)
  }

  // 6. Deterministic ink bars & sketch blocks uniquely driven by (seed, tag, paletteIndex, pageNumber)
  const digest = createHash('sha256')
    .update(`eln-g02-png:${seed.length}:${seed}:${tag.length}:${tag}:${paletteIndex}:${pageNumber}`)
    .digest()
  const normIndex = ((paletteIndex % INK_PALETTE.length) + INK_PALETTE.length) % INK_PALETTE.length
  const ink = INK_PALETTE[normIndex] ?? [0x1b, 0x49, 0x65]
  const accent = ACCENT_PALETTE[normIndex] ?? [0x3c, 0x8d, 0x99]

  const contentLeft = marginX + 4
  const contentWidth = Math.max(4, width - contentLeft - 4)
  const lineRows = Math.max(1, Math.floor((height - headerHeight - 8) / 16))
  for (let row = 0; row < lineRows; row++) {
    const b0 = digest[(row * 3) % digest.byteLength] ?? 0x40
    const b1 = digest[(row * 3 + 1) % digest.byteLength] ?? 0x80
    const b2 = digest[(row * 3 + 2) % digest.byteLength] ?? 0x20
    const baseY = headerHeight + 5 + row * 16
    const seg1W = Math.max(3, Math.floor((contentWidth * (25 + (b0 % 45))) / 100))
    const seg1H = 2 + (b2 % 2)
    fillRect(contentLeft, baseY, seg1W, seg1H, ink[0], ink[1], ink[2])

    const gap = 3 + (b1 % 6)
    const seg2X = contentLeft + seg1W + gap
    const seg2MaxW = Math.max(0, width - 4 - seg2X)
    if (seg2MaxW >= 4) {
      const seg2W = Math.max(3, Math.floor((seg2MaxW * (30 + (b1 % 60))) / 100))
      const useAccent = (b2 & 1) === 1
      const col = useAccent ? accent : ink
      fillRect(seg2X, baseY, seg2W, 2, col[0], col[1], col[2])
    }
  }

  // Lower-right deterministic swatch & unique fingerprint pixels
  const boxW = Math.max(6, Math.min(28, Math.floor(width * 0.22)))
  const boxH = Math.max(6, Math.min(20, Math.floor(height * 0.2)))
  const boxX = Math.max(contentLeft, width - boxW - 4)
  const boxY = Math.max(headerHeight + 2, height - boxH - 4)
  fillRect(boxX, boxY, boxW, boxH, 0xee, 0xf4, 0xf2)
  fillRect(boxX, boxY, boxW, 1, accent[0], accent[1], accent[2])
  fillRect(boxX, boxY + boxH - 1, boxW, 1, accent[0], accent[1], accent[2])
  fillRect(boxX, boxY, 1, boxH, accent[0], accent[1], accent[2])
  fillRect(boxX + boxW - 1, boxY, 1, boxH, accent[0], accent[1], accent[2])

  // Embed deterministic 8-pixel bar inside the swatch so any seed/tag/palette/page change flips pixels
  for (let i = 0; i < Math.min(8, boxW - 2); i++) {
    const val = digest[24 + i] ?? 0
    const barH = Math.max(1, Math.min(boxH - 2, 1 + (val % Math.max(1, boxH - 2))))
    const px = boxX + 1 + i
    const py = boxY + boxH - 1 - barH
    fillRect(px, py, 1, barH, ink[0], ink[1], ink[2])
  }

  // IHDR (13 bytes): 8-bit RGB, compression=0, filter=0, interlace=0
  const ihdrData = new Uint8Array(13)
  writeUint32BE(ihdrData, 0, width)
  writeUint32BE(ihdrData, 4, height)
  ihdrData[8] = 8
  ihdrData[9] = 2
  ihdrData[10] = 0
  ihdrData[11] = 0
  ihdrData[12] = 0

  // tEXt: Software\0AN-Genesis-G02-Synthetic:<tag>
  const textPayload = `Software\0AN-Genesis-G02-Synthetic:${sanitizeLatin1NoNul(tag)}`
  const textData = new Uint8Array(textPayload.length)
  for (let i = 0; i < textPayload.length; i++) {
    textData[i] = textPayload.charCodeAt(i) & 0xff
  }

  // IDAT: deterministic stored-block zlib stream
  const idatData = zlibStoredBlockEncode(raw)

  const ihdrChunk = makePngChunk('IHDR', ihdrData)
  const textChunk = makePngChunk('tEXt', textData)
  const idatChunk = makePngChunk('IDAT', idatData)
  const iendChunk = makePngChunk('IEND', new Uint8Array(0))

  const totalLength =
    PNG_SIGNATURE.byteLength +
    ihdrChunk.byteLength +
    textChunk.byteLength +
    idatChunk.byteLength +
    iendChunk.byteLength
  const png = new Uint8Array(totalLength)
  let offset = 0
  png.set(PNG_SIGNATURE, offset)
  offset += PNG_SIGNATURE.byteLength
  png.set(ihdrChunk, offset)
  offset += ihdrChunk.byteLength
  png.set(textChunk, offset)
  offset += textChunk.byteLength
  png.set(idatChunk, offset)
  offset += idatChunk.byteLength
  png.set(iendChunk, offset)
  return png
}

function isAsciiLetter(byte: number): boolean {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)
}

export function validatePngStructure(bytes: Uint8Array): PngValidationResult {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) {
    return { ok: false, reason: 'Buffer too short for PNG signature' }
  }
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return { ok: false, reason: `Invalid PNG signature at byte ${i}` }
    }
  }

  let offset = PNG_SIGNATURE.byteLength
  const chunkTypes: string[] = []
  const idatParts: Uint8Array[] = []
  let idatState: 'none' | 'in_idat' | 'after_idat' = 'none'
  let width = 0
  let height = 0
  let sawIhdr = false
  let sawIend = false

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      return { ok: false, reason: `Truncated chunk header at offset ${offset}` }
    }
    const length = readUint32BE(bytes, offset)
    if (length > 0x7fffffff) {
      return { ok: false, reason: `Chunk length exceeds PNG 31-bit maximum at offset ${offset}` }
    }
    if (offset + 12 + length > bytes.byteLength) {
      return { ok: false, reason: `Chunk at offset ${offset} overflows buffer` }
    }

    let chunkType = ''
    for (let i = 0; i < 4; i++) {
      const code = bytes[offset + 4 + i] ?? 0
      if (!isAsciiLetter(code)) {
        return { ok: false, reason: `Invalid non-ASCII chunk type byte at offset ${offset + 4 + i}` }
      }
      chunkType += String.fromCharCode(code)
    }

    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const expectedCrc = readUint32BE(bytes, dataEnd)
    const actualCrc = crc32(bytes.subarray(offset + 4, dataEnd))
    if (actualCrc !== expectedCrc) {
      return {
        ok: false,
        reason: `CRC32 mismatch for chunk ${chunkType} at offset ${offset}`,
      }
    }

    const chunkData = bytes.subarray(dataStart, dataEnd)
    chunkTypes.push(chunkType)
    offset = dataEnd + 4

    if (chunkTypes.length === 1) {
      if (chunkType !== 'IHDR') {
        return { ok: false, reason: `First chunk must be IHDR, got ${chunkType}` }
      }
      if (length !== 13) {
        return { ok: false, reason: `IHDR must be 13 bytes, got ${length}` }
      }
      width = readUint32BE(chunkData, 0)
      height = readUint32BE(chunkData, 4)
      const bitDepth = chunkData[8] ?? -1
      const colorType = chunkData[9] ?? -1
      const compression = chunkData[10] ?? -1
      const filter = chunkData[11] ?? -1
      const interlace = chunkData[12] ?? -1
      if (width < 1 || height < 1 || width * height > MAX_PNG_PIXELS) {
        return { ok: false, reason: `Invalid IHDR dimensions: ${width}x${height}` }
      }
      if (
        bitDepth !== 8 ||
        colorType !== 2 ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0
      ) {
        return {
          ok: false,
          reason: `Unsupported IHDR format (expected 8-bit RGB non-interlaced), got depth=${bitDepth} color=${colorType} comp=${compression} filter=${filter} interlace=${interlace}`,
        }
      }
      sawIhdr = true
      continue
    }

    if (chunkType === 'IHDR') {
      return { ok: false, reason: 'Duplicate IHDR chunk' }
    }

    if (chunkType === 'IDAT') {
      if (idatState === 'after_idat') {
        return { ok: false, reason: 'Non-contiguous IDAT chunks' }
      }
      idatState = 'in_idat'
      idatParts.push(chunkData)
      continue
    }

    if (idatState === 'in_idat') {
      idatState = 'after_idat'
    }

    if (chunkType === 'IEND') {
      if (length !== 0) {
        return { ok: false, reason: `IEND chunk must be empty, got ${length} bytes` }
      }
      sawIend = true
      if (offset !== bytes.byteLength) {
        return { ok: false, reason: `Trailing ${bytes.byteLength - offset} bytes after IEND` }
      }
      break
    }
  }

  if (!sawIhdr) {
    return { ok: false, reason: 'Missing IHDR chunk' }
  }
  if (idatParts.length === 0) {
    return { ok: false, reason: 'Missing IDAT chunk' }
  }
  if (!sawIend) {
    return { ok: false, reason: 'Missing IEND chunk' }
  }

  let totalIdat = 0
  for (const part of idatParts) {
    totalIdat += part.byteLength
  }
  const combinedIdat = new Uint8Array(totalIdat)
  let idatPos = 0
  for (const part of idatParts) {
    combinedIdat.set(part, idatPos)
    idatPos += part.byteLength
  }

  const rowStride = 1 + width * 3
  const expectedRawBytes = height * rowStride

  let inflated: Buffer
  try {
    inflated = inflateSync(combinedIdat, { maxOutputLength: expectedRawBytes })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `Failed to inflate IDAT stream: ${detail}` }
  }

  if (inflated.byteLength !== expectedRawBytes) {
    return {
      ok: false,
      reason: `Inflated pixel buffer length ${inflated.byteLength} does not match expected ${expectedRawBytes}`,
    }
  }

  for (let y = 0; y < height; y++) {
    const filterByte = inflated[y * rowStride] ?? 255
    if (filterByte > 4) {
      return { ok: false, reason: `Invalid PNG scanline filter byte ${filterByte} at row ${y}` }
    }
  }

  return { ok: true, width, height, chunkTypes }
}

export function buildSyntheticPngAsset(params: {
  assetId: string
  filename: string
  seed: string
  tag: string
  width?: number | undefined
  height?: number | undefined
  paletteIndex: number
  pageNumber: number
  title?: string | undefined
}): SyntheticMediaAsset {
  const width = params.width ?? 120
  const height = params.height ?? 80
  const content = createSyntheticNotebookPng({
    width,
    height,
    seed: params.seed,
    tag: params.tag,
    paletteIndex: params.paletteIndex,
    pageNumber: params.pageNumber,
  })
  const bytes = content.byteLength
  const sha256 = sha256Hex(content)
  const localFileId = deterministicUuidV4(params.seed, `local-file:${params.assetId}:${params.tag}`)
  const provenanceTag = `AN-Genesis-G02-Synthetic:${params.tag}`
  const k2CreateSource: CreateSource = {
    kind: 'managed',
    files: [
      {
        localFileId,
        name: params.filename,
        bytes,
        sha256,
        mediaType: 'image/png',
      },
    ],
    ...(params.title !== undefined ? { title: params.title } : {}),
  }

  return {
    assetId: params.assetId,
    localFileId,
    filename: params.filename,
    mediaType: 'image/png',
    kind: 'png',
    width,
    height,
    bytes,
    sha256,
    content,
    provenanceTag,
    k2CreateSource,
  }
}

export function buildSyntheticTextAsset(params: {
  assetId: string
  filename: string
  seed: string
  tag: string
  text: string
  title?: string | undefined
}): SyntheticMediaAsset {
  const content = new Uint8Array(Buffer.from(params.text, 'utf8'))
  const bytes = content.byteLength
  const sha256 = sha256Hex(content)
  const localFileId = deterministicUuidV4(params.seed, `local-file:${params.assetId}:${params.tag}`)
  const provenanceTag = `AN-Genesis-G02-Synthetic:${params.tag}`
  const k2CreateSource: CreateSource = {
    kind: 'text',
    text: params.text,
    ...(params.title !== undefined ? { title: params.title } : {}),
  }

  return {
    assetId: params.assetId,
    localFileId,
    filename: params.filename,
    mediaType: 'text/plain',
    kind: 'text',
    bytes,
    sha256,
    content,
    textPreview: params.text.slice(0, 160),
    provenanceTag,
    k2CreateSource,
  }
}

export function buildSyntheticCsvAsset(params: {
  assetId: string
  filename: string
  seed: string
  tag: string
  csvText: string
  title?: string | undefined
}): SyntheticMediaAsset {
  const content = new Uint8Array(Buffer.from(params.csvText, 'utf8'))
  const bytes = content.byteLength
  const sha256 = sha256Hex(content)
  const localFileId = deterministicUuidV4(params.seed, `local-file:${params.assetId}:${params.tag}`)
  const provenanceTag = `AN-Genesis-G02-Synthetic:${params.tag}`
  const k2CreateSource: CreateSource = {
    kind: 'managed',
    files: [
      {
        localFileId,
        name: params.filename,
        bytes,
        sha256,
        mediaType: 'text/csv',
      },
    ],
    ...(params.title !== undefined ? { title: params.title } : {}),
  }

  return {
    assetId: params.assetId,
    localFileId,
    filename: params.filename,
    mediaType: 'text/csv',
    kind: 'csv',
    bytes,
    sha256,
    content,
    textPreview: params.csvText.slice(0, 160),
    provenanceTag,
    k2CreateSource,
  }
}
