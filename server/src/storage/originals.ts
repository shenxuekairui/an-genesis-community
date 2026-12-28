import { createHash } from 'node:crypto'
import { lstat, opendir, realpath, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isUint8Array } from 'node:util/types'
import sharp from 'sharp'
import { privateFiles } from '../platform/private-files.ts'

type Expected = { bytes: number, sha256: string }
const partName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/

// Under the caller's per-slot lock, repair only the crash window between
// link(temp, object) and unlink(temp). Never infer ownership from age or size.
async function finishPublication(root: string, spaceId: string, fileId: string) {
  const dir = join(root, spaceId)
  for (const path of [root, dir]) {
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('UNSAFE_FILE_PATH')
  }
  const target = join(dir, fileId)
  const original = await lstat(target, { bigint: true })
  if (!original.isFile() || original.nlink !== 2n) throw new Error('UNSAFE_FILE_PATH')
  const isAlias = async (path: string) => {
    const stat = await lstat(path, { bigint: true })
    return stat.isFile() && stat.nlink === 2n && stat.ino === original.ino && stat.dev === original.dev
  }
  for await (const entry of await opendir(dir)) {
    if (!partName.test(entry.name)) continue
    const temp = join(dir, entry.name)
    try {
      if (await isAlias(temp) && await isAlias(target)) {
        await unlink(temp)
        return
      }
    } catch (error) {
      // Staging files for other slots can disappear during enumeration.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  throw new Error('UNSAFE_FILE_PATH')
}

type Consume = (chunk: Uint8Array) => void | Promise<void>
class ConsumerFailure extends Error {}

async function verify(input: AsyncIterable<Uint8Array>, expected: Expected, collect: boolean, consume?: Consume) {
  const hash = createHash('sha256')
  // The caller supplies the server-approved slot length. Keep only one copy for
  // downloads, and stream through the digest without buffering during retries.
  const result = Buffer.alloc(collect ? expected.bytes : 0)
  let size = 0
  for await (const chunk of input) {
    if (!isUint8Array(chunk) || chunk.byteLength > expected.bytes - size) throw new Error('FILE_MISMATCH')
    if (collect) result.set(chunk, size)
    hash.update(chunk)
    size += chunk.byteLength
    if (consume) {
      // A cancelled export or failed destination says nothing about the original.
      try { await consume(chunk) } catch (cause) { throw new ConsumerFailure('CONSUMER_FAILED', { cause }) }
    }
  }
  if (size !== expected.bytes || hash.digest('hex') !== expected.sha256) throw new Error('FILE_MISMATCH')
  return result
}

function rasterFormat(bytes: Buffer) {
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpeg'
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 15) === 'WEBPVP8') return 'webp'
}

export function originals(root: string) {
  const storage = privateFiles(root)

  async function existing(spaceId: string, fileId: string) {
    try {
      return await storage.open(spaceId, fileId)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      // privateFiles checks both UUIDs before any directory or link checks.
      if (error instanceof Error && error.message === 'UNSAFE_FILE_PATH') {
        await finishPublication(root, spaceId, fileId)
        return storage.open(spaceId, fileId)
      }
      throw error
    }
  }

  async function check(spaceId: string, fileId: string, expected: Expected, collect: boolean, consume?: Consume) {
    try {
      const stream = await existing(spaceId, fileId)
      if (stream) return await verify(stream, expected, collect, consume)
    } catch (error) {
      if (error instanceof ConsumerFailure) throw error.cause
      throw new Error('ATTACHMENT_MISSING')
    }
  }

  async function read(spaceId: string, fileId: string, expected: Expected): Promise<Buffer> {
    const bytes = await check(spaceId, fileId, expected, true)
    if (bytes === undefined) throw new Error('ATTACHMENT_MISSING')
    return bytes
  }

  return {
    async put(spaceId: string, fileId: string, input: AsyncIterable<Uint8Array>, expected: Expected) {
      if (await check(spaceId, fileId, expected, false) !== undefined) {
        // A committed file proves nothing about the retry's payload.
        await verify(input, expected, false)
        return
      }
      await storage.put(spaceId, fileId, input, expected)
    },
    read,
    // Observations (such as a running CRC) are valid only after a true result.
    async present(spaceId: string, fileId: string, expected: Expected, observe?: (chunk: Uint8Array) => void) {
      return await check(spaceId, fileId, expected, false, observe) !== undefined
    },
    // Only for a private, unpublished sink: verification finishes at EOF.
    async stream(spaceId: string, fileId: string, expected: Expected, write: (chunk: Uint8Array) => Promise<void>) {
      if (await check(spaceId, fileId, expected, false, write) === undefined) throw new Error('ATTACHMENT_MISSING')
    },
    async thumbnail(spaceId: string, fileId: string, expected: Expected): Promise<Buffer> {
      const bytes = await read(spaceId, fileId, expected)
      const format = rasterFormat(bytes)
      if (!format) throw new Error('FORMAT_UNSUPPORTED')
      try {
        const image = sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'warning' })
        const metadata = await image.metadata()
        if (metadata.format !== format || (metadata.pages ?? 1) !== 1) throw new Error('FORMAT_UNSUPPORTED')
        return await image.autoOrient().resize(384, 384, { fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' }).jpeg().toBuffer()
      } catch {
        throw new Error('FORMAT_UNSUPPORTED')
      }
    },
  }
}
