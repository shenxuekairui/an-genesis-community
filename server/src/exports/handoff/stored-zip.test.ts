import { crc32 } from 'node:zlib'
import { expect, test, vi } from 'vitest'
import { storedZip, writeStoredZip, type Member } from './stored-zip.ts'

const payload = Buffer.from('123456789')
function member(path: string, bytes: Buffer): Member {
  return { path, bytes: bytes.length, open: async () => ({
    crc: crc32(bytes),
    async stream(write) {
      for (let i = 0; i < bytes.length; i += 3) await write(bytes.subarray(i, i + 3))
    },
  }) }
}

// Fixed pre-stream layout: the standard CRC32 check vector plus an empty
// member. Header dates, flags, local offsets and directory lengths are literal.
const first = '1400 0008 0000 0000 2100 2639f4cb 09000000 09000000 0100 0000'
const empty = '1400 0008 0000 0000 2100 00000000 00000000 00000000 0100 0000'
const expected = Buffer.from([
  '504b0304', first, '61 313233343536373839',
  '504b0304', empty, '62',
  '504b0102 1400', first, '0000 0000 0000 00000000 00000000 61',
  '504b0102 1400', empty, '0000 0000 0000 00000000 28000000 62',
  '504b0506 0000 0000 0200 0200 5e000000 47000000 0000',
].join('').replaceAll(' ', ''), 'hex')

test('stream and 028 collector preserve ZIP32 STORE bytes and expose only shared entry views', async () => {
  const files = [member('a', payload), member('b', Buffer.alloc(0))]
  const chunks: Buffer[] = []
  const size = await writeStoredZip(files, expected.length, async chunk => { chunks.push(Buffer.from(chunk)) })
  expect(size).toBe(expected.length)
  expect(Buffer.concat(chunks)).toEqual(expected)
  const { entries, zip } = await storedZip(files, size)
  expect(zip).toEqual(expected)
  expect([...entries.keys()]).toEqual(['a', 'b'])
  expect(entries.get('a')).toEqual(payload)
  expect(entries.get('b')).toHaveLength(0)
  for (const bytes of entries.values()) expect(bytes.buffer).toBe(zip.buffer)
})

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

test('holds the next chunk and next member until the sink consumes the current chunk', async () => {
  const started = gate(), consumed = gate()
  const files = [member('a', payload), member('b', Buffer.alloc(0))]
  const openNext = vi.fn(files[1]!.open)
  files[1]!.open = openNext
  const chunks: Buffer[] = []
  const writing = writeStoredZip(files, expected.length, async chunk => {
    chunks.push(Buffer.from(chunk))
    if (chunks.length === 2) {
      started.release()
      await consumed.ready
    }
  })
  await started.ready
  try {
    expect(chunks).toHaveLength(2)
    expect(chunks[1]!.toString()).toBe('123')
    expect(openNext).not.toHaveBeenCalled()
    // Neither caller-side mutation nor reordering may change the pinned plan.
    files[1]!.path = 'later'
    files.reverse()
  } finally {
    consumed.release()
  }
  await writing
  expect(openNext).toHaveBeenCalledTimes(1)
  expect(chunks.slice(1, 4).map(chunk => chunk.toString())).toEqual(['123', '456', '789'])
  expect(Buffer.concat(chunks)).toEqual(expected)
})

test('charges headers, validates sizes and rejects duplicate or unsafe paths before any read or write', async () => {
  const entry = member('a', payload)
  const open = vi.fn(entry.open)
  const file = { ...entry, open }
  const write = vi.fn(async () => {})
  await expect(writeStoredZip([file, member('b', Buffer.alloc(0))], expected.length - 1, write))
    .rejects.toThrow('HANDOFF_TOO_LARGE')
  for (const bad of [{ path: 'a' }, { path: '../b' }, { path: 'b', bytes: -1 }, { path: 'b', bytes: 0.5 }]) {
    await expect(writeStoredZip([file, { ...file, ...bad }], 1024, write)).rejects.toThrow('INVALID_HANDOFF_ARCHIVE')
  }
  expect(open).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
})

test.each([
  { bytes: 8, crc: crc32(payload), chunks: 2 },
  { bytes: 10, crc: crc32(payload), chunks: 3 },
  { bytes: 9, crc: 0, chunks: 3 },
])('rejects a changed payload before the next file or directory ($bytes bytes, CRC $crc)', async scenario => {
  const entry = member('a', payload)
  const bad = { ...entry, bytes: scenario.bytes, open: async () => ({ ...await entry.open(), crc: scenario.crc }) }
  const next = vi.fn(entry.open)
  const files = [bad, { ...entry, path: 'b', open: next }]
  const write = vi.fn(async () => {})
  await expect(writeStoredZip(files, 1024, write)).rejects.toThrow('INVALID_HANDOFF_ARCHIVE')
  expect(write).toHaveBeenCalledTimes(1 + scenario.chunks)
  await expect(storedZip(files, 1024)).rejects.toThrow('INVALID_HANDOFF_ARCHIVE')
  expect(next).not.toHaveBeenCalled()
})

test('propagates sink failure without writing another chunk or opening a later member', async () => {
  const next = vi.fn(member('b', payload).open)
  const write = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('sink stopped'))
  await expect(writeStoredZip([member('a', payload), { path: 'b', bytes: payload.length, open: next }], 1024, write))
    .rejects.toThrow('sink stopped')
  expect(write).toHaveBeenCalledTimes(2)
  expect(next).not.toHaveBeenCalled()
})

test('cancellation during output stops the producer, including during directory and final writes', async () => {
  const entry = member('a', payload)
  for (const at of [1, 2, 5, 6]) {
    const controller = new AbortController()
    let writes = 0
    await expect(writeStoredZip([entry], 1024, async () => {
      if (++writes === at) controller.abort(new Error('cancelled'))
    }, controller.signal)).rejects.toThrow('cancelled')
    expect(writes).toBe(at)
  }
  const open = vi.fn(entry.open)
  await expect(storedZip([{ ...entry, open }], 1024, AbortSignal.abort(new Error('cancelled'))))
    .rejects.toThrow('cancelled')
  expect(open).not.toHaveBeenCalled()
})
