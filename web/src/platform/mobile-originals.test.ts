import { createHash } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { buildDraftInputFromPayload } from '../features/capture/draft-mapper.ts'
import { buildSubmissionPayload, createFileItem, replaceFileItem } from '../views/capture/index.ts'
import { mobileOriginals } from './mobile-originals.ts'

afterEach(() => vi.unstubAllGlobals())
const draftId = crypto.randomUUID()
const generation = crypto.randomUUID()
const signal = () => new AbortController().signal
const data = Uint8Array.of(255, 216, 0, 255, 217)
const limits = { promptBytes: 1000, maxFileBytes: 2000 }

function receipt(bytes = data) {
  return { localFileId: crypto.randomUUID(), name: '🧪.jpg', bytes: bytes.length, mediaType: 'image/jpeg',
    sha256: createHash('sha256').update(bytes).digest('hex') }
}

function mock(reply = () => new Response(data)) {
  const fetcher = vi.fn(async (_url: string, _options: RequestInit) => reply())
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

// Run the real N12 payload and draft mapper, including their independent hash.
async function build(files: File[]) {
  const payload = buildSubmissionPayload({ text: '实验 🧪',
    items: files.map((file, i) => createFileItem(file, 'camera', limits, () => 'ui-' + i)),
  }, limits)
  const result = await buildDraftInputFromPayload({ draftId, expectedVersion: 1, payload, limits })
  if (!result.ok) throw new Error(result.message)
  return result
}

test('only local, credentialless GET with the native fetch marker is allowed', async () => {
  const get = mock()
  const entry = receipt()
  const life = signal()
  const originals = mobileOriginals(life)
  const file = await originals.read(entry, generation)
  expect(get).toHaveBeenCalledExactlyOnceWith('/_eln/original/' + generation + '/' + entry.localFileId, {
    method: 'GET', mode: 'same-origin', redirect: 'error', credentials: 'omit', cache: 'no-store',
    headers: { 'X-ELN-Original': '1' }, referrerPolicy: 'no-referrer', signal: life,
  })
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(data)
  await expect(originals.read(entry, crypto.randomUUID())).rejects.toThrow('STALE_SESSION')
  expect(get).toHaveBeenCalledTimes(1)
})

test('AI photo selection only resolves the original File of this live login', async () => {
  mock()
  const life = new AbortController()
  const originals = mobileOriginals(life.signal)
  const a = receipt()
  const file = await originals.read(a, generation)
  const resolved = originals.photo(file, generation)
  expect(resolved).toEqual(a)
  resolved.name = 'changed'
  expect(originals.photo(file, generation)).toEqual(a)
  expect(() => originals.photo(new File([data], file.name, { type: file.type }), generation)).toThrow('INVALID_SLOT_SET')
  expect(() => originals.photo(file, crypto.randomUUID())).toThrow('STALE_SESSION')
  life.abort()
  expect(() => originals.photo(file, generation)).toThrow()
})

test('ordered duplicate originals map back by File identity and preserve native metadata', async () => {
  mock()
  const originals = mobileOriginals(signal())
  const a = receipt()
  const b = { ...receipt(), mediaType: 'IMAGE/JPEG' }
  const first = await originals.read(a, generation)
  const second = await originals.read(b, generation)
  const { preparedFiles, draftInput } = await build([second, first])
  const request = signal()
  const temporary = structuredClone(draftInput)
  originals.prepare(draftId, preparedFiles, request)
  const result = originals.resolve(draftInput, request)
  expect(result).toEqual({ ...draftInput, files: [b, a] })
  expect(draftInput).toEqual(temporary)
  expect(result.files[0]).not.toBe(b)
  expect(() => originals.resolve(draftInput, request)).toThrow('INVALID_SLOT_SET')
  expect(() => originals.prepare(crypto.randomUUID(), preparedFiles, signal())).toThrow('INVALID_SLOT_SET')
  const retry = signal()
  originals.prepare(draftId, preparedFiles, retry)
  expect(originals.resolve(draftInput, retry)).toEqual(result)
})

test('a different File, login or repeated original cannot borrow a native slot', async () => {
  mock()
  const originals = mobileOriginals(signal())
  const entry = receipt()
  const file = await originals.read(entry, generation)
  const other = mobileOriginals(signal())
  const one = await build([file])
  expect(() => other.prepare(draftId, one.preparedFiles, signal())).toThrow('INVALID_SLOT_SET')
  const copy = new File([file], file.name, { type: file.type })
  const cloned = await build([copy])
  expect(() => originals.prepare(draftId, cloned.preparedFiles, signal())).toThrow('INVALID_SLOT_SET')
  const duplicate = await build([file, await originals.read(entry, generation)])
  expect(() => originals.prepare(draftId, duplicate.preparedFiles, signal())).toThrow('INVALID_SLOT_SET')
})

test('each request binds exactly one order, manifest, and draft even on failure', async () => {
  mock()
  const originals = mobileOriginals(signal())
  const { draftInput, preparedFiles } = await build([
    await originals.read(receipt(), generation), await originals.read(receipt(), generation),
  ])
  const wrong = [
    { ...draftInput, draftId: crypto.randomUUID() },
    { ...draftInput, files: [] },
    { ...draftInput, files: [...draftInput.files].reverse() },
    { ...draftInput, files: draftInput.files.map(f => ({ ...f, name: 'else.jpg' })) },
    { ...draftInput, files: draftInput.files.map(f => ({ ...f, sha256: '0'.repeat(64) })) },
  ]
  for (const input of wrong) {
    const request = signal()
    originals.prepare(draftId, preparedFiles, request)
    expect(() => originals.resolve(input, request)).toThrow('INVALID_SLOT_SET')
    expect(() => originals.resolve(draftInput, request)).toThrow('INVALID_SLOT_SET')
  }
  const once = signal()
  originals.prepare(draftId, preparedFiles, once)
  expect(() => originals.resolve(draftInput, signal())).toThrow('INVALID_SLOT_SET')
  expect(() => originals.prepare(draftId, preparedFiles, once)).toThrow('INVALID_SLOT_SET')
  expect(() => originals.resolve(draftInput, once)).toThrow('INVALID_SLOT_SET')
  const text = { ...draftInput, files: [] }
  const fresh = signal()
  expect(originals.resolve(text, fresh)).toEqual(text)
  expect(() => originals.resolve(text, fresh)).toThrow('INVALID_SLOT_SET')
})

test('invalid addressing, malformed metadata or oversized data cannot start a read', async () => {
  const get = mock()
  const originals = mobileOriginals(signal())
  for (const item of [{ localFileId: '../escape' }, { name: ' ' }, { name: '\u0000' },
    { bytes: 100 * 1024 * 1024 + 1 }, { bytes: -1 }, { bytes: 1.5 }, { sha256: 'fake' }, { path: 'secret' }]) {
    await expect(originals.read({ ...receipt(), ...item }, generation)).rejects.toThrow()
  }
  await expect(originals.read(receipt(), generation + '/..')).rejects.toThrow('STALE_SESSION')
  expect(get).not.toHaveBeenCalled()
})

test.each([
  () => new Response(data.slice(0, 4)),
  () => new Response(new Uint8Array(data.length)),
  () => new Response(data, { status: 206 }),
  () => new Response(data, { headers: { 'Content-Length': '6' } }),
  () => new Response(data, { headers: { 'Content-Range': 'bytes 0-4/8' } }),
  () => new Response(null, { status: 404 }),
])('rejects short, corrupted, partial or missing data (%#)', async reply => {
  mock(reply)
  await expect(mobileOriginals(signal()).read(receipt(), generation)).rejects.toThrow('MISSING_ORIGINAL')
})

test('a stalled stream stops immediately at the first excess byte', async () => {
  const cancel = vi.fn()
  mock(() => new Response(new ReadableStream({
    start(c) { c.enqueue(data); c.enqueue(Uint8Array.of(1)) }, cancel,
  })))
  await expect(mobileOriginals(signal()).read(receipt(), generation)).rejects.toThrow('MISSING_ORIGINAL')
  expect(cancel).toHaveBeenCalledOnce()
})

test('revocation stops stalled reads and prevents a pending save with the previous login', async () => {
  mock()
  const life = new AbortController()
  const originals = mobileOriginals(life.signal)
  const { preparedFiles, draftInput } = await build([await originals.read(receipt(), generation)])
  const request = signal()
  originals.prepare(draftId, preparedFiles, request)
  const cancel = vi.fn()
  let ready!: () => void
  const started = new Promise<void>(resolve => { ready = resolve })
  mock(() => new Response(new ReadableStream({ pull() { ready() }, cancel }, { highWaterMark: 0 })))
  const pending = originals.read(receipt(), generation)
  await started
  life.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledOnce()
  expect(() => originals.resolve(draftInput, request)).toThrow()
})

test('arbitrary chunk boundaries preserve exact bytes and snapshot the supplied receipt', async () => {
  const bytes = new Uint8Array(530000).map((_, i) => i % 229)
  const entry = receipt(bytes)
  mock(() => new Response(new ReadableStream({
    start(c) {
      c.enqueue(bytes.slice(0, 500))
      c.enqueue(bytes.slice(500))
      c.close()
    },
  })))
  const result = mobileOriginals(signal()).read(entry, generation)
  entry.name = 'changed.jpg'
  const file = await result
  expect(file.name).toBe('🧪.jpg')
  expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true)
})

test('retaking one page replaces just its native slot, even when N12 reuses both temporary IDs', async () => {
  mock()
  const originals = mobileOriginals(signal())
  const first = receipt()
  const second = receipt()
  const replacement = receipt()
  const items = [
    createFileItem(await originals.read(first, generation), 'camera', limits, () => 'a'),
    createFileItem(await originals.read(second, generation), 'camera', limits, () => 'b'),
  ]
  const initial = await buildDraftInputFromPayload({
    draftId, expectedVersion: 0, payload: buildSubmissionPayload({ text: '', items }, limits), limits,
  })
  if (!initial.ok) throw new Error(initial.message)
  const save = signal()
  originals.prepare(draftId, initial.preparedFiles, save)
  const saved = originals.resolve(initial.draftInput, save)
  const retaken = replaceFileItem(items, 'a', await originals.read(replacement, generation), 'camera', limits)
  const next = await buildDraftInputFromPayload({
    draftId, expectedVersion: 1, existingIdMap: initial.nextIdMap, limits,
    payload: buildSubmissionPayload({ text: '', items: retaken }, limits),
  })
  if (!next.ok) throw new Error(next.message)
  expect(next.draftInput.files).toEqual(initial.draftInput.files)
  const request = signal()
  originals.prepare(draftId, next.preparedFiles, request)
  expect(originals.resolve(next.draftInput, request).files).toEqual([replacement, second])
  expect(saved.files).toEqual([first, second])
})

test.each([401, 403])('an HTTP %i denial cancels the response without consuming the body', async status => {
  const cancel = vi.fn()
  mock(() => new Response(new ReadableStream({ cancel }), { status }))
  await expect(mobileOriginals(signal()).read(receipt(), generation)).rejects.toThrow('STALE_SESSION')
  expect(cancel).toHaveBeenCalledOnce()
})
