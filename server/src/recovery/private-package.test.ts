import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { decodePackage, encodePackage } from './private-package.ts'
import type { Inventory } from './recovery-inventory.ts'

type Limits = Parameters<typeof encodePackage>[2]
const invalid = /^INVALID_PRIVATE_PACKAGE$/
const cancelled = /^ARCHIVE_CANCELLED$/
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const time = '2026-12-25T01:02:03.456789Z'
const signal = () => new AbortController().signal
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest()
const magic = Buffer.from('eln-backup/1\n', 'ascii')
const generous: Limits = { maxManifestBytes: 65536, maxEntries: 10, maxExpandedBytes: 131072, maxPackedBytes: 262144 }
const originals = new Map([
  [id(1), Buffer.from([0, 255, 10, 4])], [id(2), Buffer.alloc(0)], [id(3), Buffer.from([0, 255, 10, 5])],
])

function inventory(managed = true): Inventory {
  const authorId = id(10)
  const base = { sourceId: id(11), version: 1, createdAt: time }
  const data: Inventory = {
    sources: {
      heads: [base], files: [],
      versions: [{ authorId, detail: {
        ...base, files: [], parentVersion: null, note: null,
        source: { kind: 'text', text: '甲🧪乙\n' + authorId },
      } }],
    },
    records: { heads: [], revisions: [] }, folders: [], workflows: [],
  }
  if (!managed) return data
  data.sources.files = [...originals].map(([fileId, bytes]) => ({
    fileId, verifiedAt: time, bytes: bytes.length, sha256: digest(bytes).toString('hex'),
  }))
  // Display order differs from the physical package order.
  const files = data.sources.files.toReversed()
  const imageSet = { ...base, sourceId: id(12) }
  data.sources.heads.push(imageSet)
  data.sources.versions.push({ authorId, detail: {
    ...imageSet, parentVersion: null, note: null,
    files: files.map(({ fileId }, i) => ({ fileId, localFileId: id(20 + i), state: 'verified' })),
    source: { kind: 'managed', files: files.map(({ bytes, sha256 }, i) => ({
      localFileId: id(20 + i), name: '同名.bin', mediaType: 'application/octet-stream', bytes, sha256,
    })) },
  } })
  return data
}

// Construct an independent wire fixture so the encoder and decoder cannot
// both pass by sharing a nonstandard length, ordering or hash convention.
function frame(input: Inventory) {
  const json = Buffer.from(JSON.stringify(input))
  const size = Buffer.alloc(4)
  size.writeUInt32BE(json.length)
  const content = Buffer.concat(input.sources.files.map(file => originals.get(file.fileId)!))
  const body = Buffer.concat([magic, size, json, content])
  const bytes = Buffer.concat([body, digest(body)])
  const limits: Limits = {
    maxPackedBytes: bytes.length, maxExpandedBytes: json.length + content.length,
    maxEntries: 1 + input.sources.files.length, maxManifestBytes: json.length,
  }
  return { body, bytes, limits }
}

async function* slices(bytes: Uint8Array, width: number) {
  const padded = Uint8Array.from([17, ...bytes, 23])
  yield padded.subarray(0, 0)
  for (let i = 1; i <= bytes.length; i += width) {
    yield padded.subarray(i, Math.min(i + width, bytes.length + 1))
    yield new Uint8Array()
  }
}
const open = (fileId: string) => slices(originals.get(fileId)!, 3)
async function collect(stream: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}
const decode = (bytes: Uint8Array, limits = generous) => decodePackage(slices(bytes, 37), limits, signal())

test.each([false, true])('exact byte limits and split Unicode manifest, with originals=%s', async managed => {
  const data = inventory(managed)
  const { bytes, limits } = frame(data)
  const opened: string[] = []
  const encoded = await collect(encodePackage(structuredClone(data), key => {
    opened.push(key)
    return open(key)
  }, limits, signal()))
  expect(opened).toEqual(data.sources.files.map(file => file.fileId))
  expect(encoded).toEqual(bytes)
  for (const width of [1, bytes.length]) {
    await expect(decodePackage(slices(encoded, width), limits, signal())).resolves.toEqual({
      inventory: data, sha256: digest(bytes).toString('hex'), bytes: bytes.length,
    })
  }
})

test.each(['maxPackedBytes', 'maxExpandedBytes', 'maxManifestBytes', 'maxEntries'] as const)(
  'rejects one byte or entry above %s in both directions', async key => {
    const data = inventory()
    const { bytes, limits } = frame(data)
    const short = { ...limits, [key]: limits[key] - 1 }
    await expect(decode(bytes, short)).rejects.toThrow(invalid)
    await expect(collect(encodePackage(data, open, short, signal()))).rejects.toThrow(invalid)
  })

test('rejects incomplete magic, length, manifest, file and trailer, and trailing data', async () => {
  const { bytes, body } = frame(inventory())
  for (const end of [0, magic.length - 1, magic.length + 3, magic.length + 9, body.length - 1,
    body.length, bytes.length - 1]) {
    await expect(decode(bytes.subarray(0, end))).rejects.toThrow(invalid)
  }
  await expect(decode(Buffer.concat([bytes, Buffer.of(0)]))).rejects.toThrow(invalid)
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
  await expect(decode(bytes)).rejects.toThrow(invalid)
})

test.each(['magic', 'length', 'utf8', 'original'])('recomputed trailer cannot hide bad %s', async fault => {
  const { body } = frame(inventory())
  if (fault === 'magic') body[0] = 0
  if (fault === 'length') body.writeUInt32BE(0xffffffff, magic.length)
  if (fault === 'utf8') body[body.indexOf('甲')] = 0xff
  if (fault === 'original') body[body.length - 1] = 4
  await expect(decode(Buffer.concat([body, digest(body)]))).rejects.toThrow(invalid)
})

test('rejects a false file digest even if both metadata copies agree and the trailer is valid', async () => {
  const data = inventory()
  const detail = data.sources.versions[1]!.detail
  if (detail.source.kind !== 'managed') throw new Error('fixture')
  data.sources.files[0]!.sha256 = detail.source.files[2]!.sha256 = '0'.repeat(64)
  await expect(decode(frame(data).bytes)).rejects.toThrow(invalid)
  await expect(collect(encodePackage(data, open, generous, signal()))).rejects.toThrow(invalid)
})

test('rejects unlisted private fields even in an intact package', async () => {
  const data = inventory()
  Object.assign(data, { session: 'synthetic-secret' })
  await expect(decode(frame(data).bytes)).rejects.toThrow(invalid)
  await expect(collect(encodePackage(data, open, generous, signal()))).rejects.toThrow(invalid)
})

test.each(['short', 'long', 'swapped', 'failed'])('encoder cannot complete with a %s original', async fault => {
  async function* faulty(key: string) {
    const bytes = originals.get(key)!
    if (key !== id(1)) yield bytes
    else if (fault === 'short') yield bytes.subarray(1)
    else if (fault === 'swapped') yield originals.get(id(3))!
    else {
      yield bytes
      if (fault === 'failed') throw new Error('synthetic-secret')
      yield Buffer.of(0)
    }
  }
  await expect(collect(encodePackage(inventory(), faulty, generous, signal()))).rejects.toThrow(invalid)
})

test('cancellation before the first read cannot access an original or pull input', async () => {
  const stopped = AbortSignal.abort(new Error('synthetic-secret'))
  let reads = 0
  async function* input() { reads++; yield Buffer.of(1) }
  await expect(decodePackage(input(), generous, stopped)).rejects.toThrow(cancelled)
  await expect(collect(encodePackage(inventory(), input, generous, stopped))).rejects.toThrow(cancelled)
  expect(reads).toBe(0)
})

test('cancellation at EOF still invalidates a complete stream', async () => {
  const controller = new AbortController()
  async function* late() {
    yield frame(inventory()).bytes
    controller.abort(new Error('synthetic-secret'))
  }
  await expect(decodePackage(late(), generous, controller.signal)).rejects.toThrow(cancelled)
})

test('a decoder read failure after the trailer cannot masquerade as EOF', async () => {
  async function* broken() {
    yield frame(inventory()).bytes
    throw new Error('synthetic-secret')
  }
  await expect(decodePackage(broken(), generous, signal())).rejects.toThrow(invalid)
})

test('cancellation while reading the original closes it without visiting the next file', async () => {
  const controller = new AbortController()
  const visited: string[] = []
  async function* interrupted(key: string) {
    visited.push(key)
    try {
      const file = originals.get(key)!
      yield file.subarray(0, 1)
      controller.abort(new Error('synthetic-secret'))
      yield file.subarray(1)
    } finally {
      visited.push('closed')
    }
  }
  await expect(collect(encodePackage(inventory(), interrupted, generous, controller.signal))).rejects.toThrow(cancelled)
  expect(visited).toEqual([id(1), 'closed'])
})
