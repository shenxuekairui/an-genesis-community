import { expect, test } from 'vitest'
import { verifyArchiveBytes } from './archive-bytes.ts'

const format = 'eln-backup/1'
const limits = { maxPackedBytes: 100, maxExpandedBytes: 3, maxEntries: 3 }
const folder = { kind: 'directory', path: '原件', bytes: 0 }
const file = { kind: 'file', path: '原件/synthetic-private-name', bytes: 3 }
const empty = { kind: 'file', path: '原件/empty', bytes: 0 }
const entries = [folder, file, empty]
const abcSha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const hashes = () => new Map([[file.path, abcSha], [empty.path, emptySha]])
const abc = Uint8Array.of(97, 98, 99)
const signal = () => new AbortController().signal

async function* stream<T>(...items: T[]) {
  yield* items
}

const part = (path: string, ...chunks: Uint8Array[]) => ({ path, chunks: stream(...chunks) })
type Files = Parameters<typeof verifyArchiveBytes>[5]
const verify = (files: Files, abort = signal()) =>
  verifyArchiveBytes(format, 100, entries, limits, hashes(), files, abort)

async function rejected(result: Promise<unknown>) {
  const error: unknown = await result.then(() => undefined, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(Error)
  if (error instanceof Error) {
    expect(error.cause).toBeUndefined()
    expect([error.message, error.stack, JSON.stringify(error)].join(' ')).not.toMatch(
      /synthetic-private-name|decoder-secret|原件/,
    )
  }
}

test('verifies reordered files at exact limits, including empty content and sliced chunk views', async () => {
  const padded = Uint8Array.of(255, 97, 98, 99, 255)
  const files = stream(
    part(empty.path),
    part(file.path, padded.subarray(1, 2), padded.subarray(2, 4)),
  )
  await expect(verify(files)).resolves.toEqual({ files: 2, expandedBytes: 3 })
})

test('refuses unsafe metadata before asking the decoder for a file', async () => {
  let pulls = 0
  async function* files() {
    pulls++
    yield part(file.path, abc)
  }
  for (const [version, size, list] of [
    ['eln-handoff/1', 100, entries],
    [format, 101, entries],
    [format, 100, [folder, file, { ...empty, bytes: 1 }]],
    [format, 100, [folder, { ...file, path: '../synthetic-private-name' }, empty]],
    [format, 100, [folder, { ...file, kind: 'symlink' }, empty]],
  ] as const) {
    await rejected(verifyArchiveBytes(version, size, list, limits, hashes(), files(), signal()))
  }
  expect(pulls).toBe(0)
})

test('requires exactly one lowercase SHA-256 per regular file and none for directories', async () => {
  const missing = hashes()
  missing.delete(empty.path)
  for (const expected of [
    missing, hashes().set(folder.path, emptySha), hashes().set('extra', emptySha),
    hashes().set(file.path, abcSha.toUpperCase()), hashes().set(file.path, abcSha.slice(1)),
    hashes().set(empty.path, abcSha),
  ]) {
    await rejected(verifyArchiveBytes(format, 100, entries, limits, expected,
      stream(part(file.path, abc), part(empty.path)), signal()))
  }
})

test('rejects a same-length mutation and a short read even when the short digest matches', async () => {
  await rejected(verify(stream(part(file.path, Uint8Array.of(97, 98, 100)), part(empty.path))))
  await rejected(verifyArchiveBytes(format, 100, entries, limits, hashes().set(file.path, emptySha),
    stream(part(file.path), part(empty.path)), signal()))
})

test('stops on the first excess chunk and releases both iterators before requesting more', async () => {
  const events: string[] = []
  async function* chunks() {
    try {
      yield abc
      events.push('overflow')
      yield Uint8Array.of(100)
      events.push('read past overflow')
    } finally {
      events.push('closed chunks')
    }
  }
  async function* files() {
    try {
      yield { path: file.path, chunks: chunks() }
      events.push('next file')
      yield part(empty.path)
    } finally {
      events.push('closed files')
    }
  }
  await rejected(verifyArchiveBytes(format, 100, entries, { ...limits, maxExpandedBytes: 100 },
    hashes(), files(), signal()))
  expect(events).toEqual(['overflow', 'closed chunks', 'closed files'])
})

test('requires all and only declared files once, using exact paths', async () => {
  await rejected(verify(stream(part(file.path, abc))))
  for (const path of [empty.path, folder.path, 'extra', empty.path.toUpperCase()]) {
    await rejected(verify(stream(part(file.path, abc), part(empty.path), part(path))))
  }
  await rejected(verify(stream(part(file.path, abc), part(empty.path.toUpperCase()))))
})

test('cancellation before iteration or during an awaited chunk prevents success', async () => {
  let pulls = 0
  async function* files() {
    pulls++
    yield part(file.path, abc)
    yield part(empty.path)
  }
  const controller = new AbortController()
  controller.abort(new Error('decoder-secret'))
  await rejected(verify(files(), controller.signal))
  expect(pulls).toBe(0)

  const active = new AbortController()
  async function* chunks() {
    yield abc.subarray(0, 1)
    active.abort(new Error('decoder-secret'))
    yield abc.subarray(1)
    pulls++
  }
  await rejected(verify(stream(part(empty.path), { path: file.path, chunks: chunks() }), active.signal))
  expect(active.signal.aborted).toBe(true)
  expect(pulls).toBe(0)
})

test('cancellation at the final iterator boundary still invalidates a complete byte count', async () => {
  const controller = new AbortController()
  async function* files() {
    yield part(file.path, abc)
    yield part(empty.path)
    controller.abort(new Error('decoder-secret'))
  }
  await rejected(verify(files(), controller.signal))
  expect(controller.signal.aborted).toBe(true)
})

test('does not leak decoder errors from either iterator, even after the expected bytes', async () => {
  async function* brokenChunks() {
    yield abc
    throw new Error('decoder-secret ' + file.path)
  }
  async function* brokenFiles() {
    yield part(file.path, abc)
    yield part(empty.path)
    throw new Error('decoder-secret ' + file.path)
  }
  await rejected(verify(stream(part(empty.path), { path: file.path, chunks: brokenChunks() })))
  await rejected(verify(brokenFiles()))
})

test('snapshots entry fields and expected hashes before awaiting the decoder', async () => {
  for (const changed of [false, true]) {
    const mutable = { ...file }
    const list = [folder, mutable, empty]
    const expected = hashes()
    async function* files() {
      await Promise.resolve()
      mutable.bytes = 0
      expected.set(file.path, emptySha)
      list.length = 0
      yield part(empty.path)
      yield changed ? part(file.path) : part(file.path, abc)
    }
    const result = verifyArchiveBytes(format, 100, list, limits, expected, files(), signal())
    if (changed) await rejected(result)
    else await expect(result).resolves.toEqual({ files: 2, expandedBytes: 3 })
    expect(list).toHaveLength(0)
  }
})
