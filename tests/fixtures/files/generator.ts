import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { mkdir, open, readdir, readFile, rmdir, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv from 'ajv'
import { createSource } from '../../../contracts/core.ts'
import {
  buildDefaultCorpusBlueprints,
  buildExternalLocatorCases,
  classifyLimitBand,
  evaluateExternalLocatorCase,
  getOversizedPresetInfo,
  MAX_K2_LOCATOR_CODE_POINTS,
  MAX_K2_NAME_CODE_POINTS,
  OVERSIZED_PRESETS,
} from './catalog.ts'
import {
  countCodePoints,
  createDeterministicByteStream,
  deterministicUuidV4,
  findForbiddenUnicode,
  sha256Hex,
  validatePngStructure,
} from './prng.ts'
import {
  CORPUS_FORMAT,
  CORPUS_FORMAT_VERSION,
  DEFAULT_CORPUS_SEED,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_PROMPT_BYTES,
  EMPTY_SHA256,
  SCALED_MAX_FILE_BYTES,
  SCALED_PROMPT_BYTES,
  type CorpusManifest,
  type CorpusVerifyIssue,
  type CorpusVerifyResult,
  type ExternalLocatorCase,
  type FixtureCategory,
  type FixtureFileEntry,
  type GenerateCorpusOptions,
  type GeneratedCorpusResult,
  type GenerateOversizedOptions,
  type OversizedPreset,
  type OversizedSampleResult,
  type OversizedSampleSpec,
} from './types.ts'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..', '..')
const DEFAULT_MAX_OVERSIZED_BYTES = 128 * 1024 * 1024 // 128 MiB safety ceiling unless caller raises it
const STREAM_CHUNK_BYTES = 1024 * 1024 // 1 MiB streaming write chunks
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024 // 10 MiB manifest safety cap
const MAX_STRUCTURAL_PNG_BYTES = 2 * 1024 * 1024 // 2 MiB cap for non-oversized PNG verification
const MAX_JSON_DEPTH = 64

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

const VALID_CATEGORIES = new Set<FixtureCategory>([
  'same_name_different_content',
  'same_name_same_content',
  'zero_byte',
  'corrupted',
  'valid_sample',
  'filename_boundary',
  'size_boundary_scaled',
  'oversized_on_demand',
])

const REQUIRED_DEFAULT_CATEGORIES: readonly FixtureCategory[] = [
  'same_name_different_content',
  'same_name_same_content',
  'zero_byte',
  'corrupted',
  'valid_sample',
  'filename_boundary',
  'size_boundary_scaled',
]

const VALID_EXPECTED_VALIDITIES = new Set(['valid', 'invalid_name_too_long', 'over_hard_limit'])
const VALID_LIMIT_SCALES = new Set(['default_k2', 'scaled_100_200'])
const VALID_LIMIT_BANDS = new Set(['within_limit', 'over_prompt_threshold', 'over_hard_limit'])
const VALID_PRESET_NAMES = new Set<string>(OVERSIZED_PRESETS.map((p) => p.preset))

const TOP_LEVEL_MANIFEST_KEYS = new Set([
  'format',
  'formatVersion',
  'seed',
  'limits',
  'totalFiles',
  'totalBytes',
  'containsOversized',
  'corpusDigest',
  'files',
  'externalCases',
  'oversizedPresetsAvailable',
])

const FILE_ENTRY_KEYS = new Set([
  'id',
  'category',
  'localFileId',
  'logicalName',
  'relativePath',
  'mediaType',
  'bytes',
  'sha256',
  'corrupted',
  'expectedValidity',
  'limitScale',
  'expectedLimitBand',
  'description',
  'k2SourcePreview',
])

const EXTERNAL_CASE_KEYS = new Set([
  'id',
  'locator',
  'device',
  'title',
  'locatorCodePoints',
  'expectedValid',
  'expectedFailureReason',
  'description',
  'k2SourcePreview',
])

const LIMITS_KEYS = new Set([
  'promptBytes',
  'maxFileBytes',
  'scaledPromptBytes',
  'scaledMaxFileBytes',
  'maxNameCodePoints',
  'maxLocatorCodePoints',
])

const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])

const ajv = new Ajv({ allErrors: true, strict: false })
const validateCreateSource = ajv.compile(createSource)

function normalizeCompare(targetPath: string): string {
  const normalized = path.resolve(targetPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  const c = normalizeCompare(candidate)
  const a = normalizeCompare(ancestor)
  if (c === a) return true
  const prefix = a.endsWith(path.sep) ? a : `${a}${path.sep}`
  return c.startsWith(prefix)
}

function isStrictlyInside(candidate: string, ancestor: string): boolean {
  return isSameOrInside(candidate, ancestor) && normalizeCompare(candidate) !== normalizeCompare(ancestor)
}

function resolveExistingPrefixRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  let probe = resolved
  const missingTail: string[] = []
  while (true) {
    try {
      const real = realpathSync.native(probe)
      return missingTail.length === 0 ? real : path.join(real, ...missingTail.reverse())
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err
      }
      try {
        if (lstatSync(probe).isSymbolicLink()) {
          throw new Error(`Refusing dangling symlink or junction in output path: ${probe}`)
        }
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException)?.code
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          throw lstatErr
        }
      }
      const parent = path.dirname(probe)
      if (parent === probe) return resolved
      missingTail.push(path.basename(probe))
      probe = parent
    }
  }
}

/**
 * Ensures fixture files are NEVER written into filesystem roots, Windows UNC/device paths,
 * repository directories, or user home directories (except strictly inside os.tmpdir()).
 * Independently verifies BOTH the lexical resolved path and the realpath-resolved target.
 */
export function assertSafeOutputDir(outDir: string): string {
  if (typeof outDir !== 'string' || outDir.trim().length === 0 || outDir.includes('\u0000')) {
    throw new Error('Output directory must be a non-empty path without NUL characters.')
  }
  if (/^\\\\[?.]\\|^\\\\[^\\]|^\/\/[^/]/.test(outDir)) {
    throw new Error(`Refusing UNC or Win32 device namespace output path: ${outDir}`)
  }

  const resolved = path.resolve(outDir)
  const effective = resolveExistingPrefixRealpath(resolved)
  const repoResolved = path.resolve(REPO_ROOT)
  const repoReal = resolveExistingPrefixRealpath(REPO_ROOT)
  const tmpResolved = path.resolve(os.tmpdir())
  const tmpReal = resolveExistingPrefixRealpath(os.tmpdir())
  const homeResolved = path.resolve(os.homedir())
  const homeReal = resolveExistingPrefixRealpath(os.homedir())

  for (const candidate of [resolved, effective]) {
    if (/^\\\\[?.]\\|^\\\\[^\\]|^\/\/[^/]/.test(candidate)) {
      throw new Error(`Refusing UNC or Win32 device namespace resolved output path: ${candidate}`)
    }
    if (path.parse(candidate).root === candidate) {
      throw new Error(`Refusing to write fixtures to filesystem root: ${candidate}`)
    }
    if (isSameOrInside(candidate, repoResolved) || isSameOrInside(candidate, repoReal)) {
      throw new Error(`Refusing to write fixtures inside repository directory: ${candidate}`)
    }
    if (
      normalizeCompare(candidate) === normalizeCompare(tmpResolved) ||
      normalizeCompare(candidate) === normalizeCompare(tmpReal)
    ) {
      throw new Error('Refusing to write fixtures directly to temp root; pass a dedicated subdirectory.')
    }
    const candidateUnderTmp =
      isStrictlyInside(candidate, tmpResolved) || isStrictlyInside(candidate, tmpReal)
    if (!candidateUnderTmp && (isSameOrInside(candidate, homeResolved) || isSameOrInside(candidate, homeReal))) {
      throw new Error(`Refusing to write fixtures inside user home directory: ${candidate}`)
    }
  }

  return resolved
}

export function assertSafeRelativePath(relPath: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.includes('\u0000')) {
    throw new Error(`Unsafe relative path: ${String(relPath)}`)
  }
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[a-zA-Z]:/.test(relPath)) {
    throw new Error(`Relative path must not be absolute or drive-qualified: ${relPath}`)
  }
  if (relPath.includes('\\')) {
    throw new Error(`Relative path must use POSIX '/' separators: ${relPath}`)
  }
  const segments = relPath.split('/')
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new Error(`Invalid segment in relative path: ${relPath}`)
    }
    if (/[\x00-\x1f\x7f<>:"|?*]/.test(seg)) {
      throw new Error(`Illegal filesystem character in relative path: ${relPath}`)
    }
    if (seg.endsWith(' ') || seg.endsWith('.')) {
      throw new Error(`Relative path segment cannot end with space or dot: ${relPath}`)
    }
    const base = (seg.split('.')[0] ?? '').trim().toUpperCase()
    if (WINDOWS_RESERVED_BASENAMES.has(base)) {
      throw new Error(`Windows reserved filename segment in relative path: ${relPath}`)
    }
  }
  return relPath
}

function assertNoSymlinkSegments(rootDir: string, relSegments: readonly string[]): void {
  const rootReal = realpathSync.native(rootDir)
  let current = rootDir
  for (const seg of relSegments) {
    current = path.join(current, seg)
    try {
      const ls = lstatSync(current)
      if (ls.isSymbolicLink()) {
        throw new Error(`Symlink or junction forbidden at path: ${current}`)
      }
      const curReal = realpathSync.native(current)
      if (!isSameOrInside(curReal, rootReal)) {
        throw new Error(`Resolved path escaped corpus root: ${current}`)
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        return
      }
      throw err
    }
  }
}

function assertNotAborted(signal?: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const err = new Error('Fixture generation aborted by caller signal.')
    err.name = 'AbortError'
    throw err
  }
}

type CreatedFileIdentity = {
  dev: bigint
  ino: bigint
  birthtimeNs: bigint
  size: bigint
  mtimeNs: bigint
  sha256: string
}

type CreatedFileRecord = {
  path: string
  identity: CreatedFileIdentity
}

type CreatedDirIdentity = {
  dirPath: string
  dev: bigint
  ino: bigint
  birthtimeNs: bigint
}

function isSameOwnedFileStat(ls: BigIntStats, expected: CreatedFileIdentity): boolean {
  if (ls.isSymbolicLink() || !ls.isFile()) {
    return false
  }
  // If the filesystem reports 0 inode/file-ID, ownership cannot be proven; preserve the file.
  if (expected.ino === 0n || ls.ino === 0n) {
    return false
  }
  return (
    ls.dev === expected.dev &&
    ls.ino === expected.ino &&
    ls.birthtimeNs === expected.birthtimeNs &&
    ls.size === expected.size &&
    ls.mtimeNs === expected.mtimeNs
  )
}

function captureDirIdentity(dirPath: string): CreatedDirIdentity {
  const ds = lstatSync(dirPath, { bigint: true })
  if (ds.isSymbolicLink() || !ds.isDirectory()) {
    throw new Error(`Expected newly created regular directory at path: ${dirPath}`)
  }
  return {
    dirPath,
    dev: ds.dev,
    ino: ds.ino,
    birthtimeNs: ds.birthtimeNs,
  }
}

function isSameOwnedDirStat(ls: BigIntStats, expected: CreatedDirIdentity): boolean {
  if (ls.isSymbolicLink() || !ls.isDirectory()) {
    return false
  }
  if (expected.ino === 0n || ls.ino === 0n) {
    return false
  }
  return (
    ls.dev === expected.dev &&
    ls.ino === expected.ino &&
    ls.birthtimeNs === expected.birthtimeNs
  )
}

async function hashOwnedFileHandle(
  targetPath: string,
  expected: CreatedFileIdentity,
): Promise<{ matched: true, bytes: number, sha256: string } | { matched: false }> {
  const handle = await open(targetPath, 'r')
  const hasher = createHash('sha256')
  const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
  let total = 0
  try {
    const hst = await handle.stat({ bigint: true })
    if (!isSameOwnedFileStat(hst, expected)) {
      return { matched: false }
    }
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null)
      if (bytesRead === 0) break
      hasher.update(buf.subarray(0, bytesRead))
      total += bytesRead
    }
    return { matched: true, bytes: total, sha256: hasher.digest('hex') }
  } finally {
    await handle.close()
  }
}

/**
 * Unlinks `targetPath` ONLY when we can prove it is still the exact file created by our opened
 * handle (non-symlink regular file, non-zero inode, matching pinned dev/ino/birthtimeNs/size/mtimeNs,
 * matching streaming SHA-256 & byte length on disk, and re-verified lstat immediately before unlink).
 * Whenever ownership cannot be proven, leaves the file untouched.
 */
async function unlinkOwnedFileVerified(
  targetPath: string,
  expected: CreatedFileIdentity,
  options?: { ignoreErrors?: boolean },
): Promise<'unlinked' | 'missing' | 'preserved'> {
  const ignoreErrors = options?.ignoreErrors ?? false

  let ls: BigIntStats
  try {
    ls = lstatSync(targetPath, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 'missing'
    }
    if (ignoreErrors) return 'preserved'
    throw err
  }

  if (!isSameOwnedFileStat(ls, expected)) {
    return 'preserved'
  }

  let hashed: { matched: true, bytes: number, sha256: string } | { matched: false }
  try {
    hashed = await hashOwnedFileHandle(targetPath, expected)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 'missing'
    }
    if (ignoreErrors) return 'preserved'
    throw err
  }
  if (!hashed.matched || BigInt(hashed.bytes) !== expected.size || hashed.sha256 !== expected.sha256) {
    return 'preserved'
  }

  // Re-verify identity immediately before unlink to guard against concurrent swap.
  let lsBeforeUnlink: BigIntStats
  try {
    lsBeforeUnlink = lstatSync(targetPath, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 'missing'
    }
    if (ignoreErrors) return 'preserved'
    throw err
  }

  if (!isSameOwnedFileStat(lsBeforeUnlink, expected)) {
    return 'preserved'
  }

  try {
    await unlink(targetPath)
    return 'unlinked'
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 'missing'
    }
    if (ignoreErrors) return 'preserved'
    throw err
  }
}

/**
 * Creates missing directory segments non-recursively, recording ONLY the segments
 * actually created by this call together with their pinned filesystem identity so
 * rollback/cleanup removes them ONLY when still the exact same empty directory.
 */
async function mkdirTracking(targetDir: string, createdDirs: CreatedDirIdentity[]): Promise<void> {
  const resolved = path.resolve(targetDir)
  const missingChain: string[] = []
  let probe = resolved
  while (true) {
    try {
      const st = statSync(probe)
      if (!st.isDirectory()) {
        throw new Error(`Target ancestor exists and is not a directory: ${probe}`)
      }
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err
      }
      const parent = path.dirname(probe)
      if (parent === probe) {
        throw err
      }
      missingChain.push(probe)
      probe = parent
    }
  }

  for (let i = missingChain.length - 1; i >= 0; i -= 1) {
    const segDir = missingChain[i]!
    try {
      await mkdir(segDir)
      createdDirs.push(captureDirIdentity(segDir))
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err
      }
      const ls = lstatSync(segDir)
      if (ls.isSymbolicLink() || !ls.isDirectory()) {
        throw new Error(`Refusing non-directory or symlink at path: ${segDir}`)
      }
    }
  }
}

async function ensureRelDirsTracking(
  rootDir: string,
  dirRelSegments: readonly string[],
  createdDirs: CreatedDirIdentity[],
): Promise<void> {
  const rootReal = realpathSync.native(rootDir)
  let current = rootDir
  for (const seg of dirRelSegments) {
    current = path.join(current, seg)
    try {
      await mkdir(current)
      createdDirs.push(captureDirIdentity(current))
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err
      }
      const ls = lstatSync(current)
      if (ls.isSymbolicLink()) {
        throw new Error(`Symlink or junction forbidden at path: ${current}`)
      }
      if (!ls.isDirectory()) {
        throw new Error(`Expected directory but found non-directory at path: ${current}`)
      }
      const curReal = realpathSync.native(current)
      if (!isSameOrInside(curReal, rootReal)) {
        throw new Error(`Resolved path escaped corpus root: ${current}`)
      }
    }
  }
}

async function removeEmptyOwnedDir(record: CreatedDirIdentity): Promise<void> {
  try {
    const cur = lstatSync(record.dirPath, { bigint: true })
    if (!isSameOwnedDirStat(cur, record)) {
      return
    }
  } catch {
    return
  }
  try {
    await rmdir(record.dirPath)
  } catch {
    // Never recursively remove non-empty directories; ignore ENOENT/ENOTEMPTY/EEXIST/races.
  }
}

async function removeEmptyOwnedDirsReverse(dirs: readonly CreatedDirIdentity[]): Promise<void> {
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    await removeEmptyOwnedDir(dirs[i]!)
  }
}

async function rollbackCreatedEntries(
  createdFiles: readonly CreatedFileRecord[],
  createdDirs: readonly CreatedDirIdentity[],
): Promise<void> {
  for (let i = createdFiles.length - 1; i >= 0; i -= 1) {
    const record = createdFiles[i]!
    await unlinkOwnedFileVerified(record.path, record.identity, { ignoreErrors: true })
  }
  await removeEmptyOwnedDirsReverse(createdDirs)
}

async function writeBufferFileExclusive(
  targetPath: string,
  content: Buffer | string,
  createdFiles: CreatedFileRecord[],
): Promise<void> {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const hasher = createHash('sha256')
  // Open exclusively BEFORE try/catch so EEXIST conflicts never trigger unlink!
  const handle = await open(targetPath, 'wx')
  let openedStat: BigIntStats | undefined
  let lastWriteStat: BigIntStats | undefined
  let written = 0
  let writeCompletedSinceStat = false
  let closed = false

  try {
    openedStat = await handle.stat({ bigint: true })
    lastWriteStat = openedStat

    let offset = 0
    while (offset < buf.byteLength) {
      const res = await handle.write(buf, offset, buf.byteLength - offset)
      if (res.bytesWritten <= 0) {
        throw new Error(`Short write (0 bytes) while writing fixture file: ${targetPath}`)
      }
      hasher.update(buf.subarray(offset, offset + res.bytesWritten))
      offset += res.bytesWritten
      written += res.bytesWritten
      writeCompletedSinceStat = true
    }
    if (writeCompletedSinceStat) {
      lastWriteStat = await handle.stat({ bigint: true })
      writeCompletedSinceStat = false
    }
    await handle.close()
    closed = true

    const sha256 = hasher.digest('hex')
    // Pin identity strictly from the opened handle — NEVER re-claim by path via lstatSync(targetPath)!
    const identity: CreatedFileIdentity = {
      dev: openedStat.dev,
      ino: openedStat.ino,
      birthtimeNs: openedStat.birthtimeNs,
      size: BigInt(buf.byteLength),
      mtimeNs: lastWriteStat.mtimeNs,
      sha256,
    }
    createdFiles.push({ path: targetPath, identity })
  } catch (err) {
    let expectedStat = lastWriteStat
    if (!closed) {
      if (writeCompletedSinceStat) {
        expectedStat = await handle.stat({ bigint: true }).catch(() => undefined)
      }
      await handle.close().catch(() => {})
    }
    if (openedStat && expectedStat && expectedStat.size === BigInt(written)) {
      const expectedPartial: CreatedFileIdentity = {
        dev: openedStat.dev,
        ino: openedStat.ino,
        birthtimeNs: openedStat.birthtimeNs,
        size: BigInt(written),
        mtimeNs: expectedStat.mtimeNs,
        sha256: hasher.copy().digest('hex'),
      }
      await unlinkOwnedFileVerified(targetPath, expectedPartial, { ignoreErrors: true })
    }
    throw err
  }
}

async function prepareSafeDirectory(
  outDir: string,
  allowNonEmpty: boolean,
  createdDirs: CreatedDirIdentity[],
): Promise<{ resolved: string, createdRoot: boolean }> {
  const resolved = assertSafeOutputDir(outDir)
  try {
    const ls = lstatSync(resolved)
    if (ls.isSymbolicLink()) {
      throw new Error(`Refusing to write into symlink directory: ${resolved}`)
    }
    if (!ls.isDirectory()) {
      throw new Error(`Target path exists and is not a directory: ${resolved}`)
    }
    const existing = await readdir(resolved)
    if (existing.length > 0 && !allowNonEmpty) {
      throw new Error(
        `Output directory is not empty (${existing.length} entries). Pass an empty directory or allowNonEmpty: true.`,
      )
    }
    return { resolved, createdRoot: false }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
    const beforeLen = createdDirs.length
    await mkdirTracking(resolved, createdDirs)
    return { resolved, createdRoot: createdDirs.length > beforeLen }
  }
}

function computeCorpusDigest(manifestWithoutDigest: Omit<CorpusManifest, 'corpusDigest'>): string {
  return sha256Hex(JSON.stringify(manifestWithoutDigest))
}

async function writeDeterministicStreamFile(params: {
  rootDir: string
  relSegments: readonly string[]
  seed: string
  tag: string
  totalBytes: number
  createdDirs: CreatedDirIdentity[]
  createdFiles?: CreatedFileRecord[] | undefined
  signal?: AbortSignal | undefined
  onProgress?: ((writtenBytes: number, totalBytes: number) => void) | undefined
}): Promise<{ sha256: string, targetPath: string, identity: CreatedFileIdentity }> {
  assertNotAborted(params.signal)
  const targetPath = path.join(params.rootDir, ...params.relSegments)
  assertNoSymlinkSegments(params.rootDir, params.relSegments)
  await ensureRelDirsTracking(params.rootDir, params.relSegments.slice(0, -1), params.createdDirs)
  assertNoSymlinkSegments(params.rootDir, params.relSegments)

  const stream = createDeterministicByteStream(params.seed, params.tag)
  const hasher = createHash('sha256')
  // Open exclusively BEFORE try/catch so EEXIST conflicts never trigger unlink!
  const handle = await open(targetPath, 'wx')
  let openedStat: BigIntStats | undefined
  let lastWriteStat: BigIntStats | undefined
  let written = 0
  let writeCompletedSinceStat = false
  let closed = false

  try {
    openedStat = await handle.stat({ bigint: true })
    lastWriteStat = openedStat

    while (written < params.totalBytes) {
      assertNotAborted(params.signal)
      if (params.onProgress && written > 0) {
        let cur: BigIntStats
        try {
          cur = lstatSync(targetPath, { bigint: true })
        } catch {
          throw new Error(`Target file disappeared during streaming write callback: ${targetPath}`)
        }
        if (
          cur.isSymbolicLink() ||
          !cur.isFile() ||
          cur.dev !== openedStat.dev ||
          cur.ino !== openedStat.ino ||
          cur.birthtimeNs !== openedStat.birthtimeNs ||
          cur.size !== BigInt(written) ||
          cur.mtimeNs !== lastWriteStat.mtimeNs
        ) {
          throw new Error(`Target file was modified or replaced during streaming write callback: ${targetPath}`)
        }
      }
      const chunkLen = Math.min(STREAM_CHUNK_BYTES, params.totalBytes - written)
      const chunk = stream.nextChunk(chunkLen)
      let offset = 0
      while (offset < chunk.byteLength) {
        const res = await handle.write(chunk, offset, chunk.byteLength - offset)
        if (res.bytesWritten <= 0) {
          throw new Error(`Short write (0 bytes) while streaming fixture file: ${targetPath}`)
        }
        hasher.update(chunk.subarray(offset, offset + res.bytesWritten))
        offset += res.bytesWritten
        written += res.bytesWritten
        writeCompletedSinceStat = true
      }
      // Snapshot handle stat BEFORE calling user onProgress so mutations inside the callback
      // cannot poison our expected size/mtime baseline.
      if (writeCompletedSinceStat) {
        lastWriteStat = await handle.stat({ bigint: true })
        writeCompletedSinceStat = false
      }
      params.onProgress?.(written, params.totalBytes)
    }

    await handle.close()
    closed = true

    const sha256 = hasher.digest('hex')
    // Pin identity strictly from the opened handle — NEVER re-claim by path via lstatSync(targetPath)!
    const identity: CreatedFileIdentity = {
      dev: openedStat.dev,
      ino: openedStat.ino,
      birthtimeNs: openedStat.birthtimeNs,
      size: BigInt(params.totalBytes),
      mtimeNs: lastWriteStat.mtimeNs,
      sha256,
    }
    params.createdFiles?.push({ path: targetPath, identity })
    return {
      sha256,
      targetPath,
      identity,
    }
  } catch (err) {
    let expectedStat = lastWriteStat
    if (!closed) {
      if (writeCompletedSinceStat) {
        expectedStat = await handle.stat({ bigint: true }).catch(() => undefined)
      }
      await handle.close().catch(() => {})
    }
    if (openedStat && expectedStat && expectedStat.size === BigInt(written)) {
      const expectedPartial: CreatedFileIdentity = {
        dev: openedStat.dev,
        ino: openedStat.ino,
        birthtimeNs: openedStat.birthtimeNs,
        size: BigInt(written),
        mtimeNs: expectedStat.mtimeNs,
        sha256: hasher.copy().digest('hex'),
      }
      await unlinkOwnedFileVerified(targetPath, expectedPartial, { ignoreErrors: true })
    }
    throw err
  }
}

function validateCustomOversizedSpec(
  custom: OversizedSampleSpec,
  maxAllowed: number,
): { id: string, name: string, bytes: number, mediaType: string } {
  if (typeof custom.id !== 'string' || custom.id.trim().length === 0) {
    throw new Error('Custom oversized sample requires a non-empty id.')
  }
  if (typeof custom.name !== 'string' || custom.name.trim().length === 0) {
    throw new Error(`Custom oversized sample "${custom.id}" requires a non-empty name.`)
  }
  if (findForbiddenUnicode(custom.name) !== null) {
    throw new Error(`Custom oversized sample "${custom.id}" name contains forbidden NUL or lone surrogate.`)
  }
  if (countCodePoints(custom.name) > MAX_K2_NAME_CODE_POINTS) {
    throw new Error(`Custom oversized sample "${custom.id}" name exceeds ${MAX_K2_NAME_CODE_POINTS} code points.`)
  }
  const mediaType = custom.mediaType ?? 'application/octet-stream'
  if (typeof mediaType !== 'string' || mediaType.trim().length === 0 || countCodePoints(mediaType) > MAX_K2_NAME_CODE_POINTS || findForbiddenUnicode(mediaType) !== null) {
    throw new Error(`Custom oversized sample "${custom.id}" has invalid mediaType.`)
  }
  if (!Number.isSafeInteger(custom.bytes) || custom.bytes < 0) {
    throw new RangeError(`Oversized sample byte length must be a non-negative safe integer: ${custom.bytes}`)
  }
  if (custom.bytes > maxAllowed) {
    throw new RangeError(
      `Requested sample size (${custom.bytes} B) exceeds safety limit (${maxAllowed} B). Raise maxAllowedBytes explicitly if intended.`,
    )
  }
  return { id: custom.id, name: custom.name, bytes: custom.bytes, mediaType }
}

/**
 * Generates an on-demand oversized sample (25 MiB / 100 MiB boundaries or custom exact byte size)
 * via O(1)-memory deterministic streaming. Uses O_EXCL ('wx') and never silently clobbers existing files.
 */
export async function generateOversizedSample(
  options: GenerateOversizedOptions,
): Promise<OversizedSampleResult> {
  assertNotAborted(options.signal)
  if (options.preset && options.custom) {
    throw new Error('Specify either preset or custom for generateOversizedSample, not both.')
  }
  if (!options.preset && !options.custom) {
    throw new Error('Either preset or custom must be specified for generateOversizedSample.')
  }

  const seed = options.seed ?? options.custom?.seed ?? DEFAULT_CORPUS_SEED
  if (typeof seed !== 'string' || seed.length === 0) {
    throw new Error('Seed must be a non-empty string.')
  }
  const maxAllowed = options.maxAllowedBytes ?? DEFAULT_MAX_OVERSIZED_BYTES

  let id: string
  let name: string
  let bytes: number
  let mediaType: string

  if (options.preset) {
    const info = getOversizedPresetInfo(options.preset)
    if (info.bytes > maxAllowed) {
      throw new RangeError(
        `Requested preset size (${info.bytes} B) exceeds safety limit (${maxAllowed} B).`,
      )
    }
    id = `oversized-${info.preset}`
    name = info.name
    bytes = info.bytes
    mediaType = info.mediaType
  } else if (options.custom) {
    const validated = validateCustomOversizedSpec(options.custom, maxAllowed)
    id = validated.id
    name = validated.name
    bytes = validated.bytes
    mediaType = validated.mediaType
  } else {
    throw new Error('Unreachable: neither preset nor custom provided.')
  }

  const safeBase = assertSafeRelativePath(path.posix.basename(name))
  const relativePath = assertSafeRelativePath(`oversized/${safeBase}`)
  const relSegments = relativePath.split('/')
  const createdDirs: CreatedDirIdentity[] = []

  let absolutePath: string
  let sha256: string
  let createdId: CreatedFileIdentity

  try {
    const { resolved: resolvedOut } = await prepareSafeDirectory(
      options.outDir,
      options.allowNonEmpty ?? true,
      createdDirs,
    )
    const written = await writeDeterministicStreamFile({
      rootDir: resolvedOut,
      relSegments,
      seed,
      tag: `oversized:${id}:${bytes}`,
      totalBytes: bytes,
      createdDirs,
      signal: options.signal,
      onProgress: options.onProgress,
    })
    absolutePath = written.targetPath
    sha256 = written.sha256
    createdId = written.identity
  } catch (err) {
    await removeEmptyOwnedDirsReverse(createdDirs)
    throw err
  }

  let cleaned = false

  return {
    id,
    localFileId: deterministicUuidV4(seed, `oversized-uuid:${id}:${bytes}`),
    name,
    relativePath,
    absolutePath,
    mediaType,
    bytes,
    sha256,
    expectedLimitBand: classifyLimitBand(bytes, DEFAULT_PROMPT_BYTES, DEFAULT_MAX_FILE_BYTES),
    cleanup: async () => {
      if (cleaned) return
      cleaned = true

      const outcome = await unlinkOwnedFileVerified(absolutePath, createdId, { ignoreErrors: false })
      if (outcome === 'preserved') {
        return
      }

      await removeEmptyOwnedDirsReverse(createdDirs)
    },
  }
}

/**
 * Generates the complete, reproducible file fixture corpus and deterministic manifest.json
 * inside a safe temporary output directory. Pre-validates all inputs before writing and rolls
 * back cleanly on failure or abort. Default run contains NO oversized files (< 50 KiB).
 */
export async function generateFileCorpus(
  options: GenerateCorpusOptions,
): Promise<GeneratedCorpusResult> {
  assertNotAborted(options.signal)
  const seed = options.seed ?? DEFAULT_CORPUS_SEED
  if (typeof seed !== 'string' || seed.length === 0) {
    throw new Error('Corpus seed must be a non-empty string.')
  }
  const maxAllowed = options.maxAllowedBytes ?? DEFAULT_MAX_OVERSIZED_BYTES

  // Pre-validate blueprints, presets, custom specs, and path/ID uniqueness BEFORE touching disk.
  const blueprints = buildDefaultCorpusBlueprints(seed)
  const usedIds = new Set<string>(blueprints.map((b) => b.entry.id))
  const usedLocalIds = new Set<string>(blueprints.map((b) => b.entry.localFileId))
  const usedRelPathsLower = new Set<string>(blueprints.map((b) => b.entry.relativePath.toLowerCase()))

  const validatedPresets: Array<{
    preset: OversizedPreset
    id: string
    localFileId: string
    name: string
    rel: string
    bytes: number
    mediaType: string
    expectedLimitBand: FixtureFileEntry['expectedLimitBand']
    description: string
  }> = []

  for (const preset of options.includeOversized ?? []) {
    const info = getOversizedPresetInfo(preset)
    if (info.bytes > maxAllowed) {
      throw new RangeError(`Preset "${preset}" (${info.bytes} B) exceeds maxAllowedBytes (${maxAllowed} B).`)
    }
    const id = `oversized-${info.preset}`
    const rel = assertSafeRelativePath(`oversized/${info.name}`)
    const localFileId = deterministicUuidV4(seed, `oversized-uuid:${id}:${info.bytes}`)
    if (usedIds.has(id) || usedLocalIds.has(localFileId) || usedRelPathsLower.has(rel.toLowerCase())) {
      throw new Error(`Duplicate or colliding oversized preset "${preset}" (${rel}).`)
    }
    usedIds.add(id)
    usedLocalIds.add(localFileId)
    usedRelPathsLower.add(rel.toLowerCase())
    validatedPresets.push({
      preset,
      id,
      localFileId,
      name: info.name,
      rel,
      bytes: info.bytes,
      mediaType: info.mediaType,
      expectedLimitBand: info.expectedLimitBand,
      description: info.description,
    })
  }

  const validatedCustoms: Array<{
    id: string
    localFileId: string
    name: string
    rel: string
    bytes: number
    mediaType: string
    effectiveSeed: string
  }> = []

  for (const custom of options.customOversized ?? []) {
    const checked = validateCustomOversizedSpec(custom, maxAllowed)
    const effectiveSeed = custom.seed ?? seed
    if (effectiveSeed.length === 0) {
      throw new Error(`Custom oversized sample "${checked.id}" has empty seed.`)
    }
    const safeBase = assertSafeRelativePath(path.posix.basename(checked.name))
    const rel = assertSafeRelativePath(`oversized/${safeBase}`)
    const localFileId = deterministicUuidV4(effectiveSeed, `oversized-uuid:${checked.id}:${checked.bytes}`)
    if (usedIds.has(checked.id) || usedLocalIds.has(localFileId) || usedRelPathsLower.has(rel.toLowerCase())) {
      throw new Error(`Duplicate or colliding custom oversized sample "${checked.id}" (${rel}).`)
    }
    usedIds.add(checked.id)
    usedLocalIds.add(localFileId)
    usedRelPathsLower.add(rel.toLowerCase())
    validatedCustoms.push({
      id: checked.id,
      localFileId,
      name: checked.name,
      rel,
      bytes: checked.bytes,
      mediaType: checked.mediaType,
      effectiveSeed,
    })
  }

  const createdDirs: CreatedDirIdentity[] = []
  const createdFiles: CreatedFileRecord[] = []

  try {
    const { resolved: resolvedOut } = await prepareSafeDirectory(
      options.outDir,
      options.allowNonEmpty ?? false,
      createdDirs,
    )
    const manifestPath = path.join(resolvedOut, 'manifest.json')
    const filesRoot = path.join(resolvedOut, 'files')

    // Reject pre-existing corpus outputs even when allowNonEmpty: true (prevents silent clobber / stale files).
    for (const probePath of [manifestPath, filesRoot]) {
      try {
        lstatSync(probePath)
        throw new Error(`Refusing to overwrite existing corpus path: ${probePath}`)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err
        }
      }
    }

    await ensureRelDirsTracking(resolvedOut, ['files'], createdDirs)
    const entries: FixtureFileEntry[] = []

    for (const item of blueprints) {
      assertNotAborted(options.signal)
      const rel = assertSafeRelativePath(item.entry.relativePath)
      const relSegments = ['files', ...rel.split('/')]
      assertNoSymlinkSegments(resolvedOut, relSegments)
      await ensureRelDirsTracking(resolvedOut, relSegments.slice(0, -1), createdDirs)
      assertNoSymlinkSegments(resolvedOut, relSegments)
      const diskPath = path.join(resolvedOut, ...relSegments)
      await writeBufferFileExclusive(diskPath, item.content, createdFiles)
      entries.push(item.entry)
    }

    let containsOversized = false
    for (const item of validatedPresets) {
      assertNotAborted(options.signal)
      const { sha256 } = await writeDeterministicStreamFile({
        rootDir: resolvedOut,
        relSegments: ['files', ...item.rel.split('/')],
        seed,
        tag: `oversized:${item.id}:${item.bytes}`,
        totalBytes: item.bytes,
        createdDirs,
        createdFiles,
        signal: options.signal,
      })
      const expectedValidity = item.expectedLimitBand === 'over_hard_limit' ? 'over_hard_limit' : 'valid'
      const preview =
        expectedValidity === 'valid'
          ? {
              kind: 'managed' as const,
              files: [
                {
                  localFileId: item.localFileId,
                  name: item.name,
                  bytes: item.bytes,
                  sha256,
                  mediaType: item.mediaType,
                },
              ],
            }
          : undefined
      entries.push({
        id: item.id,
        category: 'oversized_on_demand',
        localFileId: item.localFileId,
        logicalName: item.name,
        relativePath: item.rel,
        mediaType: item.mediaType,
        bytes: item.bytes,
        sha256,
        corrupted: false,
        expectedValidity,
        limitScale: 'default_k2',
        expectedLimitBand: item.expectedLimitBand,
        description: item.description,
        ...(preview !== undefined ? { k2SourcePreview: preview } : {}),
      })
      containsOversized = true
    }

    for (const custom of validatedCustoms) {
      assertNotAborted(options.signal)
      const { sha256 } = await writeDeterministicStreamFile({
        rootDir: resolvedOut,
        relSegments: ['files', ...custom.rel.split('/')],
        seed: custom.effectiveSeed,
        tag: `oversized:${custom.id}:${custom.bytes}`,
        totalBytes: custom.bytes,
        createdDirs,
        createdFiles,
        signal: options.signal,
      })
      const band = classifyLimitBand(custom.bytes, DEFAULT_PROMPT_BYTES, DEFAULT_MAX_FILE_BYTES)
      const expectedValidity = band === 'over_hard_limit' ? 'over_hard_limit' : 'valid'
      const preview =
        expectedValidity === 'valid'
          ? {
              kind: 'managed' as const,
              files: [
                {
                  localFileId: custom.localFileId,
                  name: custom.name,
                  bytes: custom.bytes,
                  sha256,
                  mediaType: custom.mediaType,
                },
              ],
            }
          : undefined
      entries.push({
        id: custom.id,
        category: 'oversized_on_demand',
        localFileId: custom.localFileId,
        logicalName: custom.name,
        relativePath: custom.rel,
        mediaType: custom.mediaType,
        bytes: custom.bytes,
        sha256,
        corrupted: false,
        expectedValidity,
        limitScale: 'default_k2',
        expectedLimitBand: band,
        description: `Custom on-demand deterministic sample (${custom.bytes} B).`,
        ...(preview !== undefined ? { k2SourcePreview: preview } : {}),
      })
      containsOversized = true
    }

    const externalCases = buildExternalLocatorCases()
    const totalBytes = entries.reduce((sum, item) => sum + item.bytes, 0)
    const manifestBase: Omit<CorpusManifest, 'corpusDigest'> = {
      format: CORPUS_FORMAT,
      formatVersion: CORPUS_FORMAT_VERSION,
      seed,
      limits: {
        promptBytes: DEFAULT_PROMPT_BYTES,
        maxFileBytes: DEFAULT_MAX_FILE_BYTES,
        scaledPromptBytes: SCALED_PROMPT_BYTES,
        scaledMaxFileBytes: SCALED_MAX_FILE_BYTES,
        maxNameCodePoints: MAX_K2_NAME_CODE_POINTS,
        maxLocatorCodePoints: MAX_K2_LOCATOR_CODE_POINTS,
      },
      totalFiles: entries.length,
      totalBytes,
      containsOversized,
      files: entries,
      externalCases,
      oversizedPresetsAvailable: [...OVERSIZED_PRESETS],
    }
    const manifest: CorpusManifest = {
      ...manifestBase,
      corpusDigest: computeCorpusDigest(manifestBase),
    }

    assertNoSymlinkSegments(resolvedOut, ['manifest.json'])
    await writeBufferFileExclusive(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, createdFiles)

    return {
      outDir: resolvedOut,
      manifestPath,
      manifest,
    }
  } catch (err) {
    // Non-recursive rollback: unlink ONLY files created by this call, then rmdir ONLY empty dirs created by this call.
    await rollbackCreatedEntries(createdFiles, createdDirs)
    throw err
  }
}

/**
 * Strict RFC 8259 JSON parser rejecting duplicate object keys and excessive nesting depth.
 */
function parseStrictJson(text: string): { ok: true, value: unknown } | { ok: false, duplicateKey: boolean, reason: string } {
  let i = 0
  const n = text.length

  function skipWs(): void {
    while (i < n) {
      const ch = text.charCodeAt(i)
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        i += 1
      } else {
        break
      }
    }
  }

  function parseString(): string {
    if (text.charCodeAt(i) !== 0x22) throw new SyntaxError(`Expected '"' at ${i}`)
    const start = i
    i += 1
    while (i < n) {
      const ch = text.charCodeAt(i)
      if (ch === 0x22) {
        i += 1
        return JSON.parse(text.slice(start, i)) as string
      }
      if (ch === 0x5c) {
        i += 2
        continue
      }
      if (ch < 0x20) throw new SyntaxError(`Unescaped control char in string at ${i}`)
      i += 1
    }
    throw new SyntaxError('Unterminated JSON string')
  }

  function parseValue(depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) throw new SyntaxError(`JSON nesting exceeds ${MAX_JSON_DEPTH}`)
    skipWs()
    if (i >= n) throw new SyntaxError('Unexpected end of JSON input')
    const ch = text[i]
    if (ch === '{') return parseObject(depth + 1)
    if (ch === '[') return parseArray(depth + 1)
    if (ch === '"') return parseString()
    if (ch === 't' && text.startsWith('true', i)) {
      i += 4
      return true
    }
    if (ch === 'f' && text.startsWith('false', i)) {
      i += 5
      return false
    }
    if (ch === 'n' && text.startsWith('null', i)) {
      i += 4
      return null
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i))
    if (numMatch) {
      i += numMatch[0].length
      return Number(numMatch[0])
    }
    throw new SyntaxError(`Unexpected token "${ch}" at ${i}`)
  }

  function parseArray(depth: number): unknown[] {
    i += 1 // '['
    const out: unknown[] = []
    skipWs()
    if (text[i] === ']') {
      i += 1
      return out
    }
    while (true) {
      out.push(parseValue(depth))
      skipWs()
      if (text[i] === ']') {
        i += 1
        return out
      }
      if (text[i] !== ',') throw new SyntaxError(`Expected ',' or ']' at ${i}`)
      i += 1
    }
  }

  function parseObject(depth: number): Record<string, unknown> {
    i += 1 // '{'
    const out: Record<string, unknown> = {}
    const seen = new Set<string>()
    skipWs()
    if (text[i] === '}') {
      i += 1
      return out
    }
    while (true) {
      skipWs()
      const key = parseString()
      if (seen.has(key)) {
        const dup = new Error(`Duplicate JSON key "${key}"`)
        dup.name = 'DuplicateKeyError'
        throw dup
      }
      seen.add(key)
      skipWs()
      if (text[i] !== ':') throw new SyntaxError(`Expected ':' after key "${key}" at ${i}`)
      i += 1
      const val = parseValue(depth)
      Object.defineProperty(out, key, { value: val, enumerable: true, writable: true, configurable: true })
      skipWs()
      if (text[i] === '}') {
        i += 1
        return out
      }
      if (text[i] !== ',') throw new SyntaxError(`Expected ',' or '}' at ${i}`)
      i += 1
    }
  }

  try {
    const value = parseValue(0)
    skipWs()
    if (i !== n) {
      return { ok: false, duplicateKey: false, reason: `Trailing JSON content at offset ${i}` }
    }
    return { ok: true, value }
  } catch (err) {
    return {
      ok: false,
      duplicateKey: err instanceof Error && err.name === 'DuplicateKeyError',
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function hasOnlyAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(obj).filter((k) => !allowed.has(k))
}

async function hashFileStreaming(filePath: string): Promise<{ bytes: number, sha256: string }> {
  const handle = await open(filePath, 'r')
  const hasher = createHash('sha256')
  const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
  let total = 0
  try {
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null)
      if (bytesRead === 0) break
      hasher.update(buf.subarray(0, bytesRead))
      total += bytesRead
    }
    return { bytes: total, sha256: hasher.digest('hex') }
  } finally {
    await handle.close()
  }
}

async function collectDiskFilesStrict(
  rootDir: string,
  filesRoot: string,
  issues: CorpusVerifyIssue[],
): Promise<{ files: Set<string>, dirs: Set<string> }> {
  const discoveredFiles = new Set<string>()
  const discoveredDirs = new Set<string>()
  const rootReal = realpathSync.native(rootDir)

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true })
    for (const dirent of entries) {
      const full = path.join(currentDir, dirent.name)
      const relPosix = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name
      const ls = lstatSync(full)
      if (ls.isSymbolicLink()) {
        issues.push({
          code: 'SYMLINK_FORBIDDEN',
          path: relPosix,
          detail: 'Symlink or junction found inside files/ tree.',
        })
        continue
      }
      const real = realpathSync.native(full)
      if (!isSameOrInside(real, rootReal)) {
        issues.push({
          code: 'PATH_UNSAFE',
          path: relPosix,
          detail: 'Resolved path inside files/ escaped corpus root.',
        })
        continue
      }
      if (ls.isDirectory()) {
        discoveredDirs.add(relPosix)
        await walk(full, relPosix)
      } else if (ls.isFile()) {
        discoveredFiles.add(relPosix)
      } else {
        issues.push({
          code: 'UNEXPECTED_FILE',
          path: relPosix,
          detail: 'Non-regular filesystem entry found inside files/ tree.',
        })
      }
    }
  }

  try {
    const ls = lstatSync(filesRoot)
    if (ls.isSymbolicLink()) {
      issues.push({
        code: 'SYMLINK_FORBIDDEN',
        path: 'files',
        detail: 'files/ directory cannot be a symlink or junction.',
      })
      return { files: discoveredFiles, dirs: discoveredDirs }
    }
    if (!ls.isDirectory()) {
      issues.push({
        code: 'FILE_MISSING',
        path: 'files',
        detail: 'files/ must be a directory.',
      })
      return { files: discoveredFiles, dirs: discoveredDirs }
    }
    if (!isSameOrInside(realpathSync.native(filesRoot), rootReal)) {
      issues.push({
        code: 'PATH_UNSAFE',
        path: 'files',
        detail: 'files/ realpath escaped corpus root.',
      })
      return { files: discoveredFiles, dirs: discoveredDirs }
    }
    await walk(filesRoot, '')
  } catch {
    issues.push({
      code: 'FILE_MISSING',
      path: 'files',
      detail: 'files/ directory is missing.',
    })
  }
  return { files: discoveredFiles, dirs: discoveredDirs }
}

/**
 * Independently verifies an on-disk generated corpus against its manifest.json:
 * - rejects symlinks/junctions at root, manifest.json, files/, intermediate dirs, and leaves
 * - allows unrelated pre-existing sibling entries in <outDir> root (matching allowNonEmpty: true)
 *   while keeping <outDir>/files/ strictly closed (zero undeclared files, dirs, or symlinks)
 * - parses manifest.json with strict UTF-8 (no BOM), byte cap, and duplicate-key rejection
 * - validates closed schema, limits, K2 Ajv previews (including external preview field consistency),
 *   externalCases, and oversizedPresetsAvailable
 * - verifies streaming SHA-256 & exact bytes, zero-byte, same-name-different/same-content,
 *   PNG/JPEG/UTF-8/JSON invariants, and full corpusDigest
 */
export async function verifyCorpusOnDisk(outDir: string): Promise<CorpusVerifyResult> {
  const resolvedOut = path.resolve(outDir)
  const manifestPath = path.join(resolvedOut, 'manifest.json')
  const filesRoot = path.join(resolvedOut, 'files')
  const issues: CorpusVerifyIssue[] = []

  // 1. Validate root directory & manifest.json symlink/size/UTF-8 safety.
  let rootReal: string
  try {
    const rootStat = lstatSync(resolvedOut)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return {
        ok: false,
        outDir: resolvedOut,
        checkedFiles: 0,
        checkedExternalCases: 0,
        issues: [{ code: 'SYMLINK_FORBIDDEN', path: resolvedOut, detail: 'Corpus root must be a regular directory, not a symlink.' }],
      }
    }
    rootReal = realpathSync.native(resolvedOut)
  } catch (err) {
    return {
      ok: false,
      outDir: resolvedOut,
      checkedFiles: 0,
      checkedExternalCases: 0,
      issues: [{ code: 'MANIFEST_MISSING', path: resolvedOut, detail: `Unable to stat corpus root: ${err instanceof Error ? err.message : String(err)}` }],
    }
  }

  let rawBuf: Buffer
  try {
    const ms = lstatSync(manifestPath)
    if (ms.isSymbolicLink()) {
      return {
        ok: false,
        outDir: resolvedOut,
        checkedFiles: 0,
        checkedExternalCases: 0,
        issues: [{ code: 'SYMLINK_FORBIDDEN', path: manifestPath, detail: 'manifest.json cannot be a symlink.' }],
      }
    }
    if (!ms.isFile()) {
      return {
        ok: false,
        outDir: resolvedOut,
        checkedFiles: 0,
        checkedExternalCases: 0,
        issues: [{ code: 'MANIFEST_MISSING', path: manifestPath, detail: 'manifest.json is not a regular file.' }],
      }
    }
    if (!isSameOrInside(realpathSync.native(manifestPath), rootReal)) {
      return {
        ok: false,
        outDir: resolvedOut,
        checkedFiles: 0,
        checkedExternalCases: 0,
        issues: [{ code: 'PATH_UNSAFE', path: manifestPath, detail: 'manifest.json realpath escaped corpus root.' }],
      }
    }
    if (ms.size > MAX_MANIFEST_BYTES) {
      return {
        ok: false,
        outDir: resolvedOut,
        checkedFiles: 0,
        checkedExternalCases: 0,
        issues: [{ code: 'MANIFEST_TOO_LARGE', path: manifestPath, detail: `manifest.json (${ms.size} B) exceeds ${MAX_MANIFEST_BYTES} B limit.` }],
      }
    }
    rawBuf = await readFile(manifestPath)
  } catch (err) {
    return {
      ok: false,
      outDir: resolvedOut,
      checkedFiles: 0,
      checkedExternalCases: 0,
      issues: [{ code: 'MANIFEST_MISSING', path: manifestPath, detail: `Unable to read manifest.json: ${err instanceof Error ? err.message : String(err)}` }],
    }
  }

  // Reject UTF-8 BOM explicitly and require valid UTF-8.
  if (rawBuf.byteLength >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf) {
    return {
      ok: false,
      outDir: resolvedOut,
      checkedFiles: 0,
      checkedExternalCases: 0,
      issues: [{ code: 'MANIFEST_INVALID_UTF8', path: manifestPath, detail: 'manifest.json must not contain UTF-8 BOM.' }],
    }
  }

  let rawText: string
  try {
    rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBuf)
  } catch (err) {
    return {
      ok: false,
      outDir: resolvedOut,
      checkedFiles: 0,
      checkedExternalCases: 0,
      issues: [{ code: 'MANIFEST_INVALID_UTF8', path: manifestPath, detail: `manifest.json is not valid UTF-8: ${err instanceof Error ? err.message : String(err)}` }],
    }
  }

  const parsedResult = parseStrictJson(rawText)
  if (!parsedResult.ok) {
    return {
      ok: false,
      outDir: resolvedOut,
      checkedFiles: 0,
      checkedExternalCases: 0,
      issues: [
        {
          code: parsedResult.duplicateKey ? 'MANIFEST_DUPLICATE_KEY' : 'MANIFEST_INVALID_JSON',
          path: manifestPath,
          detail: parsedResult.reason,
        },
      ],
    }
  }

  const rawManifest = parsedResult.value
  if (!isPlainObject(rawManifest)) {
    return {
      ok: false,
      outDir: resolvedOut,
      checkedFiles: 0,
      checkedExternalCases: 0,
      issues: [{ code: 'MANIFEST_SCHEMA_ERROR', path: manifestPath, detail: 'manifest.json root must be a JSON object.' }],
    }
  }

  const extraTop = hasOnlyAllowedKeys(rawManifest, TOP_LEVEL_MANIFEST_KEYS)
  if (extraTop.length > 0) {
    issues.push({
      code: 'MANIFEST_SCHEMA_ERROR',
      path: manifestPath,
      detail: `Unexpected top-level manifest keys: ${extraTop.join(', ')}`,
    })
  }

  if (
    rawManifest.format !== CORPUS_FORMAT ||
    rawManifest.formatVersion !== CORPUS_FORMAT_VERSION ||
    typeof rawManifest.seed !== 'string' ||
    rawManifest.seed.length === 0 ||
    !Number.isSafeInteger(rawManifest.totalFiles) ||
    !Number.isSafeInteger(rawManifest.totalBytes) ||
    typeof rawManifest.containsOversized !== 'boolean' ||
    typeof rawManifest.corpusDigest !== 'string' ||
    !SHA256_HEX_RE.test(rawManifest.corpusDigest) ||
    !Array.isArray(rawManifest.files) ||
    !Array.isArray(rawManifest.externalCases) ||
    !Array.isArray(rawManifest.oversizedPresetsAvailable) ||
    !isPlainObject(rawManifest.limits)
  ) {
    return {
      ok: false,
      outDir: resolvedOut,
      checkedFiles: 0,
      checkedExternalCases: 0,
      issues: [
        ...issues,
        {
          code: 'MANIFEST_SCHEMA_ERROR',
          path: manifestPath,
          detail: 'Manifest missing or invalid required top-level fields.',
        },
      ],
    }
  }

  const extraLimits = hasOnlyAllowedKeys(rawManifest.limits, LIMITS_KEYS)
  if (
    extraLimits.length > 0 ||
    rawManifest.limits.promptBytes !== DEFAULT_PROMPT_BYTES ||
    rawManifest.limits.maxFileBytes !== DEFAULT_MAX_FILE_BYTES ||
    rawManifest.limits.scaledPromptBytes !== SCALED_PROMPT_BYTES ||
    rawManifest.limits.scaledMaxFileBytes !== SCALED_MAX_FILE_BYTES ||
    rawManifest.limits.maxNameCodePoints !== MAX_K2_NAME_CODE_POINTS ||
    rawManifest.limits.maxLocatorCodePoints !== MAX_K2_LOCATOR_CODE_POINTS
  ) {
    issues.push({
      code: 'MANIFEST_SCHEMA_ERROR',
      path: manifestPath,
      detail: 'Manifest limits block does not match frozen K2 bounds.',
    })
  }

  // Validate oversizedPresetsAvailable strictly matches catalog.
  if (
    rawManifest.oversizedPresetsAvailable.length !== OVERSIZED_PRESETS.length ||
    JSON.stringify(rawManifest.oversizedPresetsAvailable) !== JSON.stringify(OVERSIZED_PRESETS)
  ) {
    issues.push({
      code: 'MANIFEST_SCHEMA_ERROR',
      path: manifestPath,
      detail: 'Manifest oversizedPresetsAvailable does not match frozen preset definitions.',
    })
  }

  // Walk files/ tree strictly to detect any undeclared files, directories, or symlinks.
  // Pre-existing unrelated sibling entries in <outDir> root are permitted to honor allowNonEmpty: true.
  const { files: discoveredDiskFiles, dirs: discoveredDiskDirs } = await collectDiskFilesStrict(
    resolvedOut,
    filesRoot,
    issues,
  )

  const seenIds = new Set<string>()
  const seenLocalIds = new Set<string>()
  const seenRelPathsLower = new Set<string>()
  const declaredDiskFiles = new Set<string>()
  const declaredDiskDirs = new Set<string>()
  const validatedFiles: FixtureFileEntry[] = []
  const presentCategories = new Set<FixtureCategory>()

  let checkedFiles = 0
  let actualTotalBytes = 0

  for (let idx = 0; idx < rawManifest.files.length; idx += 1) {
    const rawEntry = rawManifest.files[idx]
    if (!isPlainObject(rawEntry)) {
      issues.push({
        code: 'MANIFEST_SCHEMA_ERROR',
        detail: `manifest.files[${idx}] must be a JSON object.`,
      })
      continue
    }
    const extraKeys = hasOnlyAllowedKeys(rawEntry, FILE_ENTRY_KEYS)
    if (extraKeys.length > 0) {
      issues.push({
        code: 'MANIFEST_SCHEMA_ERROR',
        detail: `manifest.files[${idx}] has unexpected keys: ${extraKeys.join(', ')}`,
      })
      continue
    }

    if (
      typeof rawEntry.id !== 'string' ||
      rawEntry.id.length === 0 ||
      typeof rawEntry.category !== 'string' ||
      !VALID_CATEGORIES.has(rawEntry.category as FixtureCategory) ||
      typeof rawEntry.localFileId !== 'string' ||
      !UUID_V4_RE.test(rawEntry.localFileId) ||
      typeof rawEntry.logicalName !== 'string' ||
      rawEntry.logicalName.length === 0 ||
      typeof rawEntry.relativePath !== 'string' ||
      typeof rawEntry.mediaType !== 'string' ||
      rawEntry.mediaType.length === 0 ||
      !Number.isSafeInteger(rawEntry.bytes) ||
      (rawEntry.bytes as number) < 0 ||
      typeof rawEntry.sha256 !== 'string' ||
      !SHA256_HEX_RE.test(rawEntry.sha256) ||
      typeof rawEntry.corrupted !== 'boolean' ||
      typeof rawEntry.expectedValidity !== 'string' ||
      !VALID_EXPECTED_VALIDITIES.has(rawEntry.expectedValidity) ||
      typeof rawEntry.limitScale !== 'string' ||
      !VALID_LIMIT_SCALES.has(rawEntry.limitScale) ||
      typeof rawEntry.expectedLimitBand !== 'string' ||
      !VALID_LIMIT_BANDS.has(rawEntry.expectedLimitBand) ||
      typeof rawEntry.description !== 'string'
    ) {
      issues.push({
        code: 'MANIFEST_SCHEMA_ERROR',
        detail: `manifest.files[${idx}] has missing or invalid field types.`,
      })
      continue
    }

    const entry = rawEntry as unknown as FixtureFileEntry
    validatedFiles.push(entry)
    presentCategories.add(entry.category)

    const relLower = entry.relativePath.toLowerCase()
    if (seenIds.has(entry.id) || seenLocalIds.has(entry.localFileId) || seenRelPathsLower.has(relLower)) {
      issues.push({
        code: 'MANIFEST_SCHEMA_ERROR',
        path: entry.relativePath,
        detail: `Duplicate id, localFileId, or case-folded relativePath detected for "${entry.id}".`,
      })
      continue
    }
    seenIds.add(entry.id)
    seenLocalIds.add(entry.localFileId)
    seenRelPathsLower.add(relLower)

    try {
      assertSafeRelativePath(entry.relativePath)
    } catch (err) {
      issues.push({
        code: 'PATH_UNSAFE',
        path: entry.relativePath,
        detail: err instanceof Error ? err.message : String(err),
      })
      continue
    }
    declaredDiskFiles.add(entry.relativePath)
    const relPathSegments = entry.relativePath.split('/')
    for (let segIdx = 1; segIdx < relPathSegments.length; segIdx += 1) {
      declaredDiskDirs.add(relPathSegments.slice(0, segIdx).join('/'))
    }

    // Validate expectedLimitBand & K2 preview consistency.
    const promptB = entry.limitScale === 'scaled_100_200' ? SCALED_PROMPT_BYTES : DEFAULT_PROMPT_BYTES
    const maxB = entry.limitScale === 'scaled_100_200' ? SCALED_MAX_FILE_BYTES : DEFAULT_MAX_FILE_BYTES
    if (classifyLimitBand(entry.bytes, promptB, maxB) !== entry.expectedLimitBand) {
      issues.push({
        code: 'MANIFEST_SCHEMA_ERROR',
        path: entry.relativePath,
        detail: `expectedLimitBand "${entry.expectedLimitBand}" disagrees with ${entry.bytes} B under ${entry.limitScale}.`,
      })
    }

    const namePoints = countCodePoints(entry.logicalName)
    if (entry.expectedValidity === 'invalid_name_too_long' && namePoints <= MAX_K2_NAME_CODE_POINTS) {
      issues.push({
        code: 'MANIFEST_SCHEMA_ERROR',
        path: entry.relativePath,
        detail: `Entry marked invalid_name_too_long has only ${namePoints} code points.`,
      })
    }
    if (entry.expectedValidity === 'valid') {
      if (!entry.k2SourcePreview || !validateCreateSource(entry.k2SourcePreview)) {
        issues.push({
          code: 'MANIFEST_SCHEMA_ERROR',
          path: entry.relativePath,
          detail: 'Valid entry missing or invalid K2 k2SourcePreview.',
        })
      } else if (entry.k2SourcePreview.kind !== 'managed' || entry.k2SourcePreview.files.length !== 1) {
        issues.push({
          code: 'MANIFEST_SCHEMA_ERROR',
          path: entry.relativePath,
          detail: 'Managed file entry k2SourcePreview must have kind="managed" and 1 file slot.',
        })
      } else {
        const slot = entry.k2SourcePreview.files[0]
        if (
          !slot ||
          entry.k2SourcePreview.title !== undefined ||
          slot.localFileId !== entry.localFileId ||
          slot.name !== entry.logicalName ||
          slot.bytes !== entry.bytes ||
          slot.sha256 !== entry.sha256 ||
          slot.mediaType !== entry.mediaType
        ) {
          issues.push({
            code: 'MANIFEST_SCHEMA_ERROR',
            path: entry.relativePath,
            detail: 'k2SourcePreview fields do not match file entry fields.',
          })
        }
      }
    } else if (entry.k2SourcePreview !== undefined) {
      issues.push({
        code: 'MANIFEST_SCHEMA_ERROR',
        path: entry.relativePath,
        detail: `Non-valid entry (${entry.expectedValidity}) must not carry k2SourcePreview.`,
      })
    }

    // Check symlink safety along every segment from root to file.
    const relSegments = ['files', ...entry.relativePath.split('/')]
    try {
      assertNoSymlinkSegments(resolvedOut, relSegments)
    } catch (err) {
      issues.push({
        code: 'SYMLINK_FORBIDDEN',
        path: entry.relativePath,
        detail: err instanceof Error ? err.message : String(err),
      })
      continue
    }

    const diskPath = path.join(resolvedOut, ...relSegments)
    try {
      const ls = lstatSync(diskPath)
      if (ls.isSymbolicLink()) {
        issues.push({
          code: 'SYMLINK_FORBIDDEN',
          path: entry.relativePath,
          detail: 'Fixture entry must be a regular file, not a symlink.',
        })
        continue
      }
      if (!ls.isFile()) {
        issues.push({
          code: 'FILE_MISSING',
          path: entry.relativePath,
          detail: 'Fixture path is not a regular file.',
        })
        continue
      }
      if (!isSameOrInside(realpathSync.native(diskPath), rootReal)) {
        issues.push({
          code: 'PATH_UNSAFE',
          path: entry.relativePath,
          detail: 'Fixture realpath escaped corpus root.',
        })
        continue
      }
    } catch {
      issues.push({
        code: 'FILE_MISSING',
        path: entry.relativePath,
        detail: 'Fixture file missing on disk.',
      })
      continue
    }

    const { bytes, sha256 } = await hashFileStreaming(diskPath)
    checkedFiles += 1
    actualTotalBytes += bytes

    if (bytes !== entry.bytes) {
      issues.push({
        code: 'SIZE_MISMATCH',
        path: entry.relativePath,
        detail: `Expected ${entry.bytes} B, found ${bytes} B.`,
      })
    }
    if (sha256 !== entry.sha256) {
      issues.push({
        code: 'SHA256_MISMATCH',
        path: entry.relativePath,
        detail: `Expected sha256 ${entry.sha256}, found ${sha256}.`,
      })
    }

    if (entry.category === 'zero_byte' && (bytes !== 0 || sha256 !== EMPTY_SHA256)) {
      issues.push({
        code: 'ZERO_BYTE_INVARIANT',
        path: entry.relativePath,
        detail: 'Zero-byte fixture must have 0 bytes and EMPTY_SHA256.',
      })
    }

    // Structural & corruption checks
    if (entry.mediaType === 'image/png' && entry.category !== 'oversized_on_demand') {
      if (bytes > MAX_STRUCTURAL_PNG_BYTES) {
        issues.push({
          code: 'PNG_STRUCTURE_ERROR',
          path: entry.relativePath,
          detail: `Non-oversized PNG (${bytes} B) exceeds structural check cap (${MAX_STRUCTURAL_PNG_BYTES} B).`,
        })
      } else {
        const raw = await readFile(diskPath)
        const pngCheck = validatePngStructure(raw)
        if (!entry.corrupted && !pngCheck.ok) {
          issues.push({
            code: 'PNG_STRUCTURE_ERROR',
            path: entry.relativePath,
            detail: `Valid PNG failed structural decode: ${pngCheck.reason}`,
          })
        } else if (entry.corrupted && pngCheck.ok) {
          issues.push({
            code: 'CORRUPTION_INVARIANT',
            path: entry.relativePath,
            detail: 'Corrupted PNG unexpectedly passed strict PNG validation.',
          })
        }
      }
    } else if (entry.id === 'corrupt-malformed-jpg') {
      const raw = await readFile(diskPath)
      const hasSoi = raw.byteLength >= 2 && raw[0] === 0xff && raw[1] === 0xd8
      const hasEoi = raw.byteLength >= 2 && raw[raw.byteLength - 2] === 0xff && raw[raw.byteLength - 1] === 0xd9
      if (!hasSoi || hasEoi) {
        issues.push({
          code: 'CORRUPTION_INVARIANT',
          path: entry.relativePath,
          detail: 'corrupt-malformed-jpg must start with JPEG SOI (FF D8) and omit valid EOI (FF D9).',
        })
      }
    } else if (entry.id === 'corrupt-invalid-utf8') {
      const raw = await readFile(diskPath)
      let decodedValid = true
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(raw)
      } catch {
        decodedValid = false
      }
      if (decodedValid) {
        issues.push({
          code: 'CORRUPTION_INVARIANT',
          path: entry.relativePath,
          detail: 'invalid-utf8 fixture unexpectedly decoded as valid UTF-8.',
        })
      }
    } else if (entry.id === 'corrupt-truncated-json') {
      const raw = await readFile(diskPath, 'utf8')
      let parsedOk = true
      try {
        JSON.parse(raw)
      } catch {
        parsedOk = false
      }
      if (parsedOk) {
        issues.push({
          code: 'CORRUPTION_INVARIANT',
          path: entry.relativePath,
          detail: 'truncated.json unexpectedly parsed as valid JSON.',
        })
      }
    }
  }

  // Reject any unexpected extra files or directories on disk not declared in manifest.files.
  for (const rel of discoveredDiskFiles) {
    if (!declaredDiskFiles.has(rel)) {
      issues.push({
        code: 'UNEXPECTED_FILE',
        path: rel,
        detail: `Undeclared file found on disk inside files/: ${rel}`,
      })
    }
  }
  for (const relDir of discoveredDiskDirs) {
    if (!declaredDiskDirs.has(relDir)) {
      issues.push({
        code: 'UNEXPECTED_FILE',
        path: relDir,
        detail: `Undeclared directory found on disk inside files/: ${relDir}`,
      })
    }
  }

  // Enforce required default categories are present.
  for (const requiredCat of REQUIRED_DEFAULT_CATEGORIES) {
    if (!presentCategories.has(requiredCat)) {
      issues.push({
        code: 'MANIFEST_SCHEMA_ERROR',
        path: manifestPath,
        detail: `Required default fixture category missing: ${requiredCat}`,
      })
    }
  }

  // Verify containsOversized matches actual files.
  const actualHasOversized = validatedFiles.some((f) => f.category === 'oversized_on_demand')
  if (rawManifest.containsOversized !== actualHasOversized) {
    issues.push({
      code: 'MANIFEST_SCHEMA_ERROR',
      path: manifestPath,
      detail: `containsOversized (${String(rawManifest.containsOversized)}) disagrees with manifest files.`,
    })
  }

  // Strict same_name_different_content invariant: every logicalName group has >= 2 slots and all distinct digests.
  const sameNameDiff = validatedFiles.filter((f) => f.category === 'same_name_different_content')
  const diffGroups = new Map<string, FixtureFileEntry[]>()
  for (const item of sameNameDiff) {
    const list = diffGroups.get(item.logicalName) ?? []
    list.push(item)
    diffGroups.set(item.logicalName, list)
  }
  if (diffGroups.size === 0) {
    issues.push({
      code: 'SAME_NAME_INVARIANT',
      detail: 'Expected at least one same_name_different_content group.',
    })
  }
  for (const [logicalName, group] of diffGroups) {
    const distinctDigests = new Set(group.map((g) => g.sha256))
    if (group.length < 2 || distinctDigests.size !== group.length) {
      issues.push({
        code: 'SAME_NAME_INVARIANT',
        detail: `same_name_different_content group "${logicalName}" must have >=2 entries with pairwise distinct digests.`,
      })
    }
  }

  // Strict same_name_same_content invariant: every logicalName group has >= 2 slots, identical sha256, distinct localFileId.
  const sameNameSame = validatedFiles.filter((f) => f.category === 'same_name_same_content')
  const sameGroups = new Map<string, FixtureFileEntry[]>()
  for (const item of sameNameSame) {
    const list = sameGroups.get(item.logicalName) ?? []
    list.push(item)
    sameGroups.set(item.logicalName, list)
  }
  if (sameGroups.size === 0) {
    issues.push({
      code: 'SAME_NAME_INVARIANT',
      detail: 'Expected at least one same_name_same_content group.',
    })
  }
  for (const [logicalName, group] of sameGroups) {
    const distinctDigests = new Set(group.map((g) => g.sha256))
    const distinctIds = new Set(group.map((g) => g.localFileId))
    if (group.length < 2 || distinctDigests.size !== 1 || distinctIds.size !== group.length) {
      issues.push({
        code: 'SAME_NAME_INVARIANT',
        detail: `same_name_same_content group "${logicalName}" must have >=2 entries with identical sha256 and distinct localFileId.`,
      })
    }
  }

  // Validate every externalCases entry rigorously.
  const seenExtIds = new Set<string>()
  let checkedExternalCases = 0
  if (rawManifest.externalCases.length === 0) {
    issues.push({
      code: 'EXTERNAL_CASE_INVARIANT',
      path: manifestPath,
      detail: 'Manifest externalCases must not be empty.',
    })
  }
  for (let idx = 0; idx < rawManifest.externalCases.length; idx += 1) {
    const rawExt = rawManifest.externalCases[idx]
    if (!isPlainObject(rawExt)) {
      issues.push({
        code: 'EXTERNAL_CASE_INVARIANT',
        detail: `manifest.externalCases[${idx}] must be a JSON object.`,
      })
      continue
    }
    const extraExtKeys = hasOnlyAllowedKeys(rawExt, EXTERNAL_CASE_KEYS)
    if (extraExtKeys.length > 0) {
      issues.push({
        code: 'EXTERNAL_CASE_INVARIANT',
        detail: `manifest.externalCases[${idx}] has unexpected keys: ${extraExtKeys.join(', ')}`,
      })
      continue
    }
    if (
      typeof rawExt.id !== 'string' ||
      rawExt.id.length === 0 ||
      typeof rawExt.locator !== 'string' ||
      (rawExt.device !== undefined && typeof rawExt.device !== 'string') ||
      (rawExt.title !== undefined && typeof rawExt.title !== 'string') ||
      !Number.isSafeInteger(rawExt.locatorCodePoints) ||
      typeof rawExt.expectedValid !== 'boolean' ||
      typeof rawExt.description !== 'string'
    ) {
      issues.push({
        code: 'EXTERNAL_CASE_INVARIANT',
        detail: `manifest.externalCases[${idx}] has invalid field types.`,
      })
      continue
    }
    if (seenExtIds.has(rawExt.id)) {
      issues.push({
        code: 'EXTERNAL_CASE_INVARIANT',
        detail: `Duplicate externalCases id: ${rawExt.id}`,
      })
      continue
    }
    seenExtIds.add(rawExt.id)
    checkedExternalCases += 1

    const ext = rawExt as unknown as ExternalLocatorCase
    const recomputed = evaluateExternalLocatorCase({
      locator: ext.locator,
      device: ext.device,
      title: ext.title,
    })
    if (
      ext.locatorCodePoints !== recomputed.locatorCodePoints ||
      ext.expectedValid !== recomputed.expectedValid ||
      ext.expectedFailureReason !== recomputed.expectedFailureReason
    ) {
      issues.push({
        code: 'EXTERNAL_CASE_INVARIANT',
        detail: `External case "${ext.id}" metadata disagrees with recomputed validation.`,
      })
    }
    if (ext.expectedValid) {
      if (!ext.k2SourcePreview || !validateCreateSource(ext.k2SourcePreview) || ext.k2SourcePreview.kind !== 'external') {
        issues.push({
          code: 'EXTERNAL_CASE_INVARIANT',
          detail: `Valid external case "${ext.id}" missing or invalid K2 k2SourcePreview.`,
        })
      } else if (
        ext.k2SourcePreview.locator !== ext.locator ||
        ext.k2SourcePreview.device !== ext.device ||
        ext.k2SourcePreview.title !== ext.title
      ) {
        issues.push({
          code: 'EXTERNAL_CASE_INVARIANT',
          detail: `External case "${ext.id}" k2SourcePreview fields (locator/device/title) disagree with outer external case.`,
        })
      }
    } else if (ext.k2SourcePreview !== undefined) {
      issues.push({
        code: 'EXTERNAL_CASE_INVARIANT',
        detail: `Invalid external case "${ext.id}" must not carry k2SourcePreview.`,
      })
    }
  }

  // Recompute full canonical corpusDigest over every manifest field except corpusDigest.
  const manifest = rawManifest as unknown as CorpusManifest
  const { corpusDigest: _ignoredDigest, ...manifestWithoutDigest } = manifest
  const expectedDigest = computeCorpusDigest(manifestWithoutDigest)
  if (
    manifest.corpusDigest !== expectedDigest ||
    manifest.totalFiles !== validatedFiles.length ||
    manifest.totalBytes !== actualTotalBytes
  ) {
    issues.push({
      code: 'CORPUS_DIGEST_MISMATCH',
      path: manifestPath,
      detail: 'Manifest corpusDigest, totalFiles, or totalBytes does not match verified contents.',
    })
  }

  // Ensure preset names set referenced cleanly
  void VALID_PRESET_NAMES

  return {
    ok: issues.length === 0,
    outDir: resolvedOut,
    checkedFiles,
    checkedExternalCases,
    manifest,
    issues,
  }
}
