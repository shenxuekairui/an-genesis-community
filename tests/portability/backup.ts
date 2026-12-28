import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import type { BackupReady } from '../../contracts/recovery.ts'
import { maxBackupBytes } from '../../contracts/restore-upload.ts'
import { MAX_EVIDENCE_FILE_BYTES } from '../inspect/restore/index.ts'
import { CheckFailure, inspectInventory, matchRestoreEvidence, parseInventory, requireCheck } from './inventory.ts'

type Pin = Pick<BackupReady, 'bytes' | 'sha256'>
type Input = { size: number, read: (offset: number, size: number) => Buffer }
const magic = Buffer.from('eln-backup/1\n')
const prefix = magic.length + 4
const trailer = 32

function verify(input: Input, pin: Pin, evidence?: Uint8Array) {
  requireCheck(Number.isSafeInteger(pin.bytes) && pin.bytes > 0 && pin.bytes <= maxBackupBytes &&
    typeof pin.sha256 === 'string' && pin.sha256.length === 64 && /^[0-9a-f]{64}$/.test(pin.sha256), 'INVALID_RECEIPT')
  requireCheck(input.size === pin.bytes && input.size >= prefix + 1 + trailer, 'SIZE_MISMATCH')
  const body = createHash('sha256')
  let position = 0
  function read(size: number) {
    requireCheck(size <= input.size - trailer - position, 'MISSING_BYTES')
    const bytes = input.read(position, size)
    requireCheck(bytes.length === size, 'MISSING_BYTES')
    position += size
    body.update(bytes)
    return bytes
  }
  const header = read(prefix)
  requireCheck(header.subarray(0, magic.length).equals(magic), 'UNSUPPORTED_FORMAT')
  const length = header.readUInt32BE(magic.length)
  requireCheck(length > 0 && length <= 32 * 1048576, 'MANIFEST_SIZE')
  const data = parseInventory(read(length))
  const external = inspectInventory(data)
  let fileNumber = 0
  for (const file of data.sources.files) {
    fileNumber++
    const original = createHash('sha256')
    for (let left = file.bytes; left > 0;) {
      const block = read(Math.min(left, 64 * 1024))
      original.update(block)
      left -= block.length
    }
    requireCheck(original.digest('hex') === file.sha256, 'ORIGINAL_DIGEST_' + fileNumber)
  }
  requireCheck(position + trailer === input.size, 'TRAILING_BYTES')
  const footer = input.read(position, trailer)
  // K7 trailer covers the concatenation up to the trailer. The issuer's receipt covers the entire file.
  requireCheck(footer.equals(body.copy().digest()), 'TRAILER_DIGEST')
  requireCheck(body.update(footer).digest('hex') === pin.sha256, 'RECEIPT_DIGEST')
  if (evidence !== undefined) {
    requireCheck(evidence.byteLength <= MAX_EVIDENCE_FILE_BYTES, 'EVIDENCE_SIZE')
    matchRestoreEvidence(data, external, evidence)
  }
  return {
    status: 'copy-verified', format: 'eln-backup/1', bytes: input.size,
    sources: data.sources.heads.length, sourceVersions: data.sources.versions.length,
    records: data.records.heads.length, revisions: data.records.revisions.length,
    workflowVersions: data.workflows.length, templateVersions: data.templates?.length ?? 0,
    measurements: data.measurements?.length ?? 0, verifiedFiles: fileNumber, externalToCheck: external,
    warnings: external ? ['EXTERNAL_FILES_NEED_REVIEW'] : [],
    reconciliation: evidence === undefined ? 'not-supplied' : 'evidence-matched',
  } as const
}

function guarded(run: () => ReturnType<typeof verify>) {
  try { return run() } catch (error) {
    return { status: 'failed', code: error instanceof CheckFailure ? error.message : 'UNREADABLE_INPUT' } as const
  }
}

export function checkBackup(bytes: Buffer, pin: Pin, evidence?: Uint8Array) {
  return guarded(() => verify({
    size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length),
  }, pin, evidence))
}

// Only caller-selected ordinary files. No extraction, directory scan, locator resolution or writes.
function withFile<T>(path: string, limit: number, inspect: (input: Input) => T): T {
  const before = lstatSync(path)
  requireCheck(before.isFile(), 'NOT_REGULAR_FILE')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd)
    requireCheck(opened.isFile() && opened.dev === before.dev && opened.ino === before.ino, 'FILE_CHANGED')
    requireCheck(opened.size > 0 && opened.size <= limit, 'SIZE_LIMIT')
    const result = inspect({
      size: opened.size,
      read(offset, size) {
        const bytes = Buffer.alloc(size)
        let done = 0
        while (done < size) {
          const n = readSync(fd, bytes, done, size - done, offset + done)
          requireCheck(n > 0, 'MISSING_BYTES')
          done += n
        }
        return bytes
      },
    })
    const end = fstatSync(fd)
    requireCheck(opened.size === end.size && opened.mtimeMs === end.mtimeMs, 'FILE_CHANGED')
    return result
  } finally { closeSync(fd) }
}

export function checkBackupFile(path: string, pin: Pin, evidencePath?: string) {
  return guarded(() => {
    const evidence = evidencePath === undefined ? undefined :
      withFile(evidencePath, MAX_EVIDENCE_FILE_BYTES, file => file.read(0, file.size))
    return withFile(path, maxBackupBytes, file => verify(file, pin, evidence))
  })
}
