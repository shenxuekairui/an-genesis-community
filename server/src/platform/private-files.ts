import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { link, lstat, mkdir, open, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, parse, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { isUint8Array } from 'node:util/types'

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
type ExpectedFile = { bytes: number, sha256: string }

function requireId(value: string) {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new Error('INVALID_FILE_KEY')
}

async function checkDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) {
    throw new Error('UNSAFE_FILE_PATH')
  }
}

function requireSameFile(a: BigIntStats, b: BigIntStats) {
  if (!a.isFile() || !b.isFile() || a.dev !== b.dev || a.ino !== b.ino) {
    throw new Error('UNSAFE_FILE_PATH')
  }
}

async function writeVerified(handle: FileHandle, input: AsyncIterable<Uint8Array>, expected: ExpectedFile) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of input) {
    if (!isUint8Array(chunk) || chunk.byteLength > expected.bytes - bytes) throw new Error('FILE_MISMATCH')
    // Take ownership before hashing so upstream buffer reuse cannot change the bytes in flight.
    const buffer = Buffer.from(chunk)
    hash.update(buffer)
    bytes += buffer.length
    for (let offset = 0; offset < buffer.length;) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
      if (!bytesWritten) throw new Error('FILE_WRITE_FAILED')
      offset += bytesWritten
    }
  }
  if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256) throw new Error('FILE_MISMATCH')
  await handle.sync()
}

// The host owns the dedicated root and its ACL. Never pass a client path or use this
// adapter as an authorization check. The application must authorize even a known ID.
export function privateFiles(root: string) {
  if (!isAbsolute(root) || resolve(root) !== root || parse(root).root === root) {
    throw new Error('UNSAFE_FILE_PATH')
  }

  async function directory(spaceId: string, objectId: string, create: boolean) {
    requireId(spaceId)
    requireId(objectId)
    await checkDirectory(root)
    const dir = join(root, spaceId)
    if (create) {
      try {
        await mkdir(dir, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    await checkDirectory(dir)
    return dir
  }

  return {
    async put(spaceId: string, objectId: string, input: AsyncIterable<Uint8Array>, { bytes, sha256 }: ExpectedFile) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new Error('INVALID_FILE_METADATA')
      }
      const dir = await directory(spaceId, objectId, true)
      const temp = join(dir, randomUUID() + '.part')
      const handle = await open(temp, 'wx', 0o600)
      try {
        const original = await handle.stat({ bigint: true })
        try {
          await writeVerified(handle, input, { bytes, sha256 })
          await checkDirectory(dir)
          const staged = await lstat(temp, { bigint: true })
          requireSameFile(staged, original)
          if (staged.nlink !== 1n || staged.size !== BigInt(bytes)) throw new Error('UNSAFE_FILE_PATH')
          // Same-volume link publishes atomically without rename's overwrite behavior.
          await link(temp, join(dir, objectId))
        } finally {
          await checkDirectory(dir)
          requireSameFile(await lstat(temp, { bigint: true }), original)
          await unlink(temp)
        }
      } finally {
        await handle.close()
      }
    },

    async open(spaceId: string, objectId: string): Promise<Readable> {
      const dir = await directory(spaceId, objectId, false)
      const path = join(dir, objectId)
      const before = await lstat(path, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n) throw new Error('UNSAFE_FILE_PATH')
      const handle = await open(path, 'r')
      try {
        const after = await handle.stat({ bigint: true })
        requireSameFile(before, after)
        if (after.nlink !== 1n) throw new Error('UNSAFE_FILE_PATH')
        return handle.createReadStream()
      } catch (error) {
        await handle.close()
        throw error
      }
    },
  }
}
