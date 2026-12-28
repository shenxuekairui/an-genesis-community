import { createHash } from 'node:crypto'
import { Failure } from '../identity/service.ts'
import { privateFiles } from '../platform/private-files.ts'

// A query must not finish publication or unlink a staging alias, even when
// the write-side reconciler could recover it. Verify without buffering.
export async function checkOriginal(
  root: string, spaceId: string, fileId: string, expected: { bytes: number, sha256: string },
  check: () => void = () => {},
): Promise<boolean> {
  const store = privateFiles(root)
  check()
  const stream = await store.open(spaceId, fileId).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw new Failure(409, 'ATTACHMENT_MISSING')
  })
  if (!stream) return false
  const hash = createHash('sha256')
  let bytes = 0
  try {
    for await (const chunk of stream) {
      check()
      if (!Buffer.isBuffer(chunk) || chunk.length > expected.bytes - bytes) throw new Failure(409, 'ATTACHMENT_MISSING')
      bytes += chunk.length
      hash.update(chunk)
    }
  } catch {
    check()
    throw new Failure(409, 'ATTACHMENT_MISSING')
  }
  check()
  if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256) throw new Failure(409, 'ATTACHMENT_MISSING')
  return true
}
