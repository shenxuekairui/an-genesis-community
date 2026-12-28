// FIPS 180-4 incremental SHA-256 for browser File/Blob chunks without external dependencies.
// Supports AbortSignal cancellation between chunks and works in non-HTTPS contexts as well as jsdom/Node.

const INITIAL_H = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

export const EMPTY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export const DEFAULT_CHUNK_BYTES = 1024 * 1024

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

export function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('已取消文件指纹计算', 'AbortError')
  }
  const error = new Error('已取消文件指纹计算')
  error.name = 'AbortError'
  return error
}

export function assertNotAborted(signal?: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw createAbortError()
  }
}

export class Sha256Hasher {
  readonly #state = new Uint32Array(INITIAL_H)
  readonly #block = new Uint8Array(64)
  readonly #words = new Uint32Array(64)
  #blockOffset = 0
  #totalBytes = 0n
  #finished = false

  update(data: Uint8Array): this {
    if (this.#finished) {
      throw new Error('Sha256Hasher already finalized')
    }
    let offset = 0
    this.#totalBytes += BigInt(data.byteLength)

    if (this.#blockOffset > 0) {
      const needed = 64 - this.#blockOffset
      const take = Math.min(needed, data.byteLength)
      this.#block.set(data.subarray(0, take), this.#blockOffset)
      this.#blockOffset += take
      offset += take
      if (this.#blockOffset === 64) {
        this.#compress(this.#block, 0)
        this.#blockOffset = 0
      }
    }

    while (offset + 64 <= data.byteLength) {
      this.#compress(data, offset)
      offset += 64
    }

    if (offset < data.byteLength) {
      const remaining = data.subarray(offset)
      this.#block.set(remaining, 0)
      this.#blockOffset = remaining.byteLength
    }

    return this
  }

  digestHex(): string {
    if (this.#finished) {
      throw new Error('Sha256Hasher already finalized')
    }
    this.#finished = true

    const bitLength = this.#totalBytes * 8n
    this.#block[this.#blockOffset] = 0x80
    this.#blockOffset += 1

    if (this.#blockOffset > 56) {
      this.#block.fill(0, this.#blockOffset, 64)
      this.#compress(this.#block, 0)
      this.#blockOffset = 0
    }

    this.#block.fill(0, this.#blockOffset, 56)
    const view = new DataView(this.#block.buffer, this.#block.byteOffset, 64)
    view.setUint32(56, Number((bitLength >> 32n) & 0xffffffffn), false)
    view.setUint32(60, Number(bitLength & 0xffffffffn), false)
    this.#compress(this.#block, 0)

    let hex = ''
    for (let i = 0; i < 8; i += 1) {
      hex += (this.#state[i] ?? 0).toString(16).padStart(8, '0')
    }
    return hex
  }

  #compress(chunk: Uint8Array, offset: number): void {
    const w = this.#words
    for (let i = 0; i < 16; i += 1) {
      const base = offset + i * 4
      w[i] =
        (((chunk[base] ?? 0) << 24) |
          ((chunk[base + 1] ?? 0) << 16) |
          ((chunk[base + 2] ?? 0) << 8) |
          (chunk[base + 3] ?? 0)) >>>
        0
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0
      const w2 = w[i - 2] ?? 0
      const s0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0
      const s1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0
    }

    let a = this.#state[0] ?? 0
    let b = this.#state[1] ?? 0
    let c = this.#state[2] ?? 0
    let d = this.#state[3] ?? 0
    let e = this.#state[4] ?? 0
    let f = this.#state[5] ?? 0
    let g = this.#state[6] ?? 0
    let h = this.#state[7] ?? 0

    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0
      const ch = ((e & f) ^ (~e & g)) >>> 0
      const temp1 = (h + s1 + ch + (K[i] ?? 0) + (w[i] ?? 0)) >>> 0
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0
      const temp2 = (s0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    this.#state[0] = ((this.#state[0] ?? 0) + a) >>> 0
    this.#state[1] = ((this.#state[1] ?? 0) + b) >>> 0
    this.#state[2] = ((this.#state[2] ?? 0) + c) >>> 0
    this.#state[3] = ((this.#state[3] ?? 0) + d) >>> 0
    this.#state[4] = ((this.#state[4] ?? 0) + e) >>> 0
    this.#state[5] = ((this.#state[5] ?? 0) + f) >>> 0
    this.#state[6] = ((this.#state[6] ?? 0) + g) >>> 0
    this.#state[7] = ((this.#state[7] ?? 0) + h) >>> 0
  }
}

export function sha256Bytes(bytes: Uint8Array): string {
  return new Sha256Hasher().update(bytes).digestHex()
}

export type SliceableBlob = {
  readonly size: number
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> }
}

export type HashBlobOptions = {
  chunkBytes?: number | undefined
  signal?: AbortSignal | undefined
  onBytesRead?: ((bytesRead: number, totalBytes: number) => void) | undefined
}

export async function sha256Blob(
  blob: SliceableBlob,
  options: HashBlobOptions = {},
): Promise<{ sha256: string, bytesRead: number }> {
  assertNotAborted(options.signal)

  const total = blob.size
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new RangeError('Invalid blob size')
  }
  if (options.chunkBytes !== undefined) {
    if (!Number.isSafeInteger(options.chunkBytes) || options.chunkBytes < 1) {
      throw new RangeError('chunkBytes must be a positive safe integer')
    }
  }
  if (total === 0) {
    options.onBytesRead?.(0, 0)
    assertNotAborted(options.signal)
    return { sha256: EMPTY_SHA256, bytesRead: 0 }
  }

  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES
  const hasher = new Sha256Hasher()
  let offset = 0

  while (offset < total) {
    assertNotAborted(options.signal)
    const end = Math.min(total, offset + chunkBytes)
    const buffer = await blob.slice(offset, end).arrayBuffer()
    assertNotAborted(options.signal)

    const bytes = new Uint8Array(buffer)
    if (bytes.byteLength !== end - offset) {
      throw new Error(`Unexpected chunk read length: expected ${end - offset}, got ${bytes.byteLength}`)
    }
    hasher.update(bytes)
    offset += bytes.byteLength
    options.onBytesRead?.(offset, total)
  }

  assertNotAborted(options.signal)
  return { sha256: hasher.digestHex(), bytesRead: offset }
}
