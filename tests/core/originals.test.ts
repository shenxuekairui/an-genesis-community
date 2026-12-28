import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import type { PoolClient } from 'pg'
import sharp from 'sharp'
import { beforeEach, expect, test, vi } from 'vitest'
import { download, streamOriginal } from '../../server/src/sources/service.ts'
import { originals } from '../../server/src/storage/originals.ts'

const space = randomUUID()
const id = randomUUID()
const abc = Buffer.from('abc')
const expected = { bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
let root: string
let dir: string
let files: ReturnType<typeof originals>

beforeEach(async () => {
  const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'eln-originals-'))
  root = sandbox
  dir = join(root, space)
  files = originals(root)
  return () => rm(sandbox, { recursive: true })
})

async function* body(bytes: Buffer) {
  yield bytes.subarray(0, 1)
  yield bytes.subarray(1)
}

async function store(bytes: Buffer, fileId = id) {
  const meta = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  await files.put(space, fileId, body(bytes), meta)
  return meta
}

test('retry after lost response verifies both streams and never replaces the original', async () => {
  await store(abc)
  const previous = await lstat(join(dir, id), { bigint: true })
  const reopened = originals(root)
  for (const retry of ['ab', 'abcX', 'abX']) {
    await expect(reopened.put(space, id, body(Buffer.from(retry)), expected)).rejects.toThrow('FILE_MISMATCH')
  }
  await reopened.put(space, id, body(abc), expected)
  expect(await reopened.read(space, id, expected)).toEqual(abc)
  const current = await lstat(join(dir, id), { bigint: true })
  expect(current.ino).toBe(previous.ino)
  expect(current.mtimeNs).toBe(previous.mtimeNs)
  expect(await readdir(dir)).toEqual([id])
})

test('empty originals survive an exact replay and reject a nonempty retry', async () => {
  const empty = Buffer.alloc(0)
  const meta = await store(empty)
  await files.put(space, id, body(empty), meta)
  expect(await files.read(space, id, meta)).toHaveLength(0)
  const consume = vi.fn(async () => {})
  expect(await files.present(space, id, meta, consume)).toBe(true)
  await files.stream(space, id, meta, consume)
  expect(consume).not.toHaveBeenCalled()
  await expect(files.put(space, id, body(abc), meta)).rejects.toThrow('FILE_MISMATCH')
})

test('incremental CRC and sequential staging see the same bytes without a whole-file callback', async () => {
  const input = Buffer.alloc(1024 * 1024, 'synthetic-original')
  const meta = await store(input)
  let crc = 0, observed = 0
  expect(await files.present(space, id, meta, chunk => {
    expect(chunk.byteLength).toBeLessThan(input.length)
    crc = crc32(chunk, crc)
    observed++
  })).toBe(true)
  expect(observed).toBeGreaterThan(1)
  expect(crc).toBe(crc32(input))
  const staged = createHash('sha256')
  let writing = false, writes = 0
  await files.stream(space, id, meta, async chunk => {
    expect(writing).toBe(false)
    expect(chunk.byteLength).toBeLessThan(input.length)
    writing = true
    await new Promise<void>(resolve => setImmediate(resolve))
    staged.update(chunk)
    writes++
    writing = false
  })
  expect(writing).toBe(false)
  expect(writes).toBeGreaterThan(1)
  expect(staged.digest('hex')).toBe(meta.sha256)
})

test('cancelled checks and failed writes stop at the first chunk without masking the cause', async () => {
  const meta = await store(Buffer.alloc(1024 * 1024, 17))
  const cancelled = new DOMException('cancelled', 'AbortError')
  const observe = vi.fn(() => { throw cancelled })
  await expect(files.present(space, id, meta, observe)).rejects.toBe(cancelled)
  expect(observe).toHaveBeenCalledTimes(1)
  const failed = new Error('staging failed')
  const write = vi.fn(async () => { throw failed })
  await expect(files.stream(space, id, meta, write)).rejects.toBe(failed)
  expect(write).toHaveBeenCalledTimes(1)
  expect(await files.present(space, id, meta)).toBe(true)
})

test('staging and download require the same visible verified slot and reject changed bytes', async () => {
  await store(abc)
  const actor = { id: randomUUID(), spaceId: space }
  const storage = { root, maxFileBytes: 8192, quotaBytes: 16384, freeReserveBytes: 0 }
  const row = { id, local_file_id: randomUUID(), ...expected, verified: false }
  const rows: (typeof row)[] = []
  const query = vi.fn(async () => ({ rows }))
  const db = { query } as unknown as PoolClient
  const write = vi.fn(async (_chunk: Uint8Array) => {})
  const stage = () => streamOriginal(db, actor, id, storage, write)
  const read = () => download(db, actor, id, false, storage)
  for (const load of [read, stage]) await expect(load()).rejects.toMatchObject({ status: 404, message: 'NOT_FOUND' })
  rows.push(row)
  for (const load of [read, stage]) await expect(load()).rejects.toMatchObject({ status: 409, message: 'ATTACHMENT_MISSING' })
  expect(write).not.toHaveBeenCalled()
  row.verified = true
  await stage()
  expect(write).toHaveBeenCalledWith(abc)
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining("NOT is_trashed('source',f.source_id)"), [id])
  await writeFile(join(dir, id), 'abX')
  await expect(stage()).rejects.toMatchObject({ status: 409, message: 'ATTACHMENT_MISSING' })
})

test('missing and corrupted originals cannot yield a preview, download or replacement', async () => {
  const write = vi.fn(async () => {})
  expect(await files.present(space, id, expected, write)).toBe(false)
  await expect(files.stream(space, id, expected, write)).rejects.toThrow('ATTACHMENT_MISSING')
  expect(write).not.toHaveBeenCalled()
  await expect(files.read(space, id, expected)).rejects.toThrow('ATTACHMENT_MISSING')
  await store(abc)
  await expect(files.read(randomUUID(), id, expected)).rejects.toThrow('ATTACHMENT_MISSING')
  for (const damaged of ['abcX', 'ab', 'abX']) {
    await writeFile(join(dir, id), damaged)
    await expect(files.present(space, id, expected, write)).rejects.toThrow('ATTACHMENT_MISSING')
    await expect(files.stream(space, id, expected, write)).rejects.toThrow('ATTACHMENT_MISSING')
    await expect(files.read(space, id, expected)).rejects.toThrow('ATTACHMENT_MISSING')
    await expect(files.thumbnail(space, id, expected)).rejects.toThrow('ATTACHMENT_MISSING')
    await expect(files.put(space, id, body(abc), expected)).rejects.toThrow('ATTACHMENT_MISSING')
    expect(await readFile(join(dir, id), 'utf8')).toBe(damaged)
  }
})

test('repair after publication removes just the matching staging alias', async () => {
  await store(abc)
  const unrelated = randomUUID() + '.part'
  await writeFile(join(dir, unrelated), abc)
  await link(join(dir, id), join(dir, randomUUID() + '.part'))
  const restarted = originals(root)
  await restarted.put(space, id, body(abc), expected)
  expect(await restarted.read(space, id, expected)).toEqual(abc)
  expect((await readdir(dir)).sort()).toEqual([id, unrelated].sort())
  expect((await lstat(join(dir, id))).nlink).toBe(1)
})

test('arbitrary or multiple hard links never trigger cleanup', async () => {
  await store(abc)
  await link(join(dir, id), join(dir, 'unknown.part'))
  const write = vi.fn(async () => {})
  await expect(files.stream(space, id, expected, write)).rejects.toThrow('ATTACHMENT_MISSING')
  expect(write).not.toHaveBeenCalled()
  await expect(files.read(space, id, expected)).rejects.toThrow('ATTACHMENT_MISSING')
  await link(join(dir, id), join(dir, randomUUID() + '.part'))
  await expect(files.put(space, id, body(abc), expected)).rejects.toThrow('ATTACHMENT_MISSING')
  expect((await lstat(join(dir, id))).nlink).toBe(3)
})

test('junctions cannot redirect recovery into a second space', async () => {
  const other = join(root, randomUUID())
  await mkdir(other)
  await writeFile(join(other, id), abc)
  await link(join(other, id), join(other, randomUUID() + '.part'))
  await symlink(other, dir, 'junction')
  await expect(files.read(space, id, expected)).rejects.toThrow('ATTACHMENT_MISSING')
  expect((await lstat(join(other, id))).nlink).toBe(2)
})

function image() {
  return sharp({ create: { width: 800, height: 400, channels: 3, background: '#00685d' } })
}

test('JPEG previews honor EXIF orientation and strip metadata without changing source bytes', async () => {
  const source = await image().withMetadata({ orientation: 6 }).jpeg().toBuffer()
  const meta = await store(source)
  const preview = await files.thumbnail(space, id, meta)
  const info = await sharp(preview).metadata()
  expect(info).toMatchObject({ width: 192, height: 384, format: 'jpeg' })
  expect(info.exif).toBeUndefined()
  expect(info.icc).toBeUndefined()
  expect(await files.read(space, id, meta)).toEqual(source)
})

test('PNG and WebP previews are bounded JPEGs', async () => {
  for (const source of [await image().png().toBuffer(), await image().webp().toBuffer()]) {
    const fileId = randomUUID()
    const meta = await store(source, fileId)
    const preview = await files.thumbnail(space, fileId, meta)
    expect(await sharp(preview).metadata()).toMatchObject({ width: 384, height: 192, format: 'jpeg' })
  }
})

test('rejects active formats, corrupt raster headers and excessive decoded dimensions', async () => {
  const oversized = await image().jpeg().toBuffer()
  const frame = oversized.indexOf(Buffer.from('ffc0', 'hex'))
  expect(frame).toBeGreaterThan(0)
  oversized.writeUInt16BE(7000, frame + 5)
  oversized.writeUInt16BE(6000, frame + 7)
  expect(await sharp(oversized).metadata()).toMatchObject({ width: 6000, height: 7000 })
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="10"></svg>')
  for (const source of [svg, Buffer.from('89504e470d0a1a0a', 'hex'), oversized]) {
    const fileId = randomUUID()
    const meta = await store(source, fileId)
    await expect(files.thumbnail(space, fileId, meta)).rejects.toThrow('FORMAT_UNSUPPORTED')
    expect(await files.read(space, fileId, meta)).toEqual(source)
  }
})
