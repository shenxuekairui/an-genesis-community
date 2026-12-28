import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv } from 'ajv'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSource, type CreateSource } from '../../../contracts/core.ts'
import {
  assertSafeOutputDir,
  assertSafeRelativePath,
  countCodePoints,
  DEFAULT_CORPUS_SEED,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_PROMPT_BYTES,
  EMPTY_SHA256,
  findForbiddenUnicode,
  generateFileCorpus,
  generateOversizedSample,
  OVERSIZED_PRESETS,
  SCALED_MAX_FILE_BYTES,
  SCALED_PROMPT_BYTES,
  sha256Hex,
  validatePngStructure,
  verifyCorpusOnDisk,
  type CorpusManifest,
  type ExternalLocatorCase,
  type FixtureFileEntry,
} from './index.ts'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..')
const CLI_PATH = path.join(THIS_DIR, 'cli.ts')

const ajv = new Ajv()
const validateCreateSource = ajv.compile(createSource)

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function listFilesRecursivePosix(rootDir: string, currentRel = ''): Promise<string[]> {
  const targetDir = currentRel ? path.join(rootDir, ...currentRel.split('/')) : rootDir
  const entries = await readdir(targetDir, { withFileTypes: true })
  const results: string[] = []
  for (const entry of entries) {
    const nextRel = currentRel ? `${currentRel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursivePosix(rootDir, nextRel)))
    } else if (entry.isFile()) {
      results.push(nextRel)
    }
  }
  results.sort()
  return results
}

function diskPathForEntry(outDir: string, entry: FixtureFileEntry): string {
  return path.join(outDir, 'files', ...entry.relativePath.split('/'))
}

function requireEntry(manifest: CorpusManifest, id: string): FixtureFileEntry {
  const found = manifest.files.find((item) => item.id === id)
  if (!found) {
    throw new Error(`Expected fixture entry "${id}" to exist in manifest`)
  }
  return found
}

function requireExternalCase(manifest: CorpusManifest, id: string): ExternalLocatorCase {
  const found = manifest.externalCases.find((item) => item.id === id)
  if (!found) {
    throw new Error(`Expected external locator case "${id}" to exist in manifest`)
  }
  return found
}

/**
 * Builds a child-process environment for Windows PowerShell 5.1 (`powershell.exe`) with
 * `PSModulePath` pinned strictly to Windows PowerShell 5.1's default system Modules directory.
 * This prevents inheriting a PowerShell 7 (`pwsh`) `PSModulePath` that breaks `Get-FileHash`.
 */
function buildIsolatedPowerShell51Env(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const ps51ModulePath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') {
      delete env[key]
    }
  }
  env.PSModulePath = ps51ModulePath
  if (extraEnv) {
    Object.assign(env, extraEnv)
  }
  return env
}

/**
 * Computes SHA-256 digests using an independent OS tool (PowerShell Get-FileHash on Windows,
 * sha256sum on POSIX) in a single subprocess invocation.
 */
function computeOsSha256Batch(filePaths: readonly string[]): string[] {
  if (filePaths.length === 0) return []

  if (process.platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$paths = [string[]](ConvertFrom-Json $env:ELN_HASH_PATHS)',
      '$results = New-Object System.Collections.ArrayList',
      'for ($i = 0; $i -lt $paths.Length; $i++) {',
      '  $h = Get-FileHash -LiteralPath $paths[$i] -Algorithm SHA256',
      '  [void]$results.Add([PSCustomObject]@{ index = $i; hash = $h.Hash.ToLowerInvariant() })',
      '}',
      'ConvertTo-Json -InputObject $results -Compress',
    ].join('; ')

    const raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        encoding: 'utf8',
        env: buildIsolatedPowerShell51Env({ ELN_HASH_PATHS: JSON.stringify(filePaths) }),
        maxBuffer: 10 * 1024 * 1024,
      },
    ).trim()

    const parsed = JSON.parse(raw) as Array<{ index: number, hash: string }>
    expect(Array.isArray(parsed)).toBe(true)
    expect(parsed).toHaveLength(filePaths.length)

    const hashes = new Array<string>(filePaths.length)
    for (const item of parsed) {
      expect(item.hash).toMatch(/^[0-9a-f]{64}$/)
      hashes[item.index] = item.hash
    }
    return hashes
  }

  const raw = execFileSync('sha256sum', ['--', ...filePaths], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0)
  expect(lines).toHaveLength(filePaths.length)

  return lines.map((line) => {
    const normalized = line.startsWith('\\') ? line.slice(1) : line
    const digest = normalized.split(/\s+/)[0]?.toLowerCase() ?? ''
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    return digest
  })
}

function runCliSubprocess(args: readonly string[]): {
  status: number | null
  stdout: string
  stderr: string
} {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  if (res.error) {
    throw res.error
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
  }
}

describe('1. Two-round byte-for-byte determinism and default corpus constraints', () => {
  it('generates byte-for-byte identical files and manifest across two separate temp directories', async () => {
    await withTempDir('eln-a14-det-r1-', async (dir1) => {
      await withTempDir('eln-a14-det-r2-', async (dir2) => {
        const round1 = await generateFileCorpus({ outDir: dir1, seed: DEFAULT_CORPUS_SEED })
        const round2 = await generateFileCorpus({ outDir: dir2, seed: DEFAULT_CORPUS_SEED })

        const manifestBuf1 = await readFile(round1.manifestPath)
        const manifestBuf2 = await readFile(round2.manifestPath)
        expect(manifestBuf1.equals(manifestBuf2)).toBe(true)

        const diskFiles1 = await listFilesRecursivePosix(path.join(dir1, 'files'))
        const diskFiles2 = await listFilesRecursivePosix(path.join(dir2, 'files'))
        expect(diskFiles1).toEqual(diskFiles2)

        const manifestPaths = round1.manifest.files.map((f) => f.relativePath).sort()
        expect(diskFiles1).toEqual(manifestPaths)

        for (const relPath of diskFiles1) {
          const buf1 = await readFile(path.join(dir1, 'files', ...relPath.split('/')))
          const buf2 = await readFile(path.join(dir2, 'files', ...relPath.split('/')))
          expect(buf1.equals(buf2), `Byte mismatch for ${relPath}`).toBe(true)
        }

        const verify1 = await verifyCorpusOnDisk(dir1)
        const verify2 = await verifyCorpusOnDisk(dir2)
        expect(verify1.ok).toBe(true)
        expect(verify1.issues).toEqual([])
        expect(verify2.ok).toBe(true)
        expect(verify2.issues).toEqual([])
      })
    })
  })

  it('produces different deterministic payloads and corpusDigest for a different seed while preserving structural invariants', async () => {
    await withTempDir('eln-a14-seed-default-', async (dirDefault) => {
      await withTempDir('eln-a14-seed-alt-1-', async (dirAlt1) => {
        await withTempDir('eln-a14-seed-alt-2-', async (dirAlt2) => {
          const defaultRes = await generateFileCorpus({ outDir: dirDefault, seed: DEFAULT_CORPUS_SEED })
          const altRes1 = await generateFileCorpus({ outDir: dirAlt1, seed: 'eln-a14-alternate-seed-v2' })
          const altRes2 = await generateFileCorpus({ outDir: dirAlt2, seed: 'eln-a14-alternate-seed-v2' })

          // Alternate seed is itself deterministic across two rounds.
          expect(altRes1.manifest.corpusDigest).toBe(altRes2.manifest.corpusDigest)
          expect((await readFile(altRes1.manifestPath)).equals(await readFile(altRes2.manifestPath))).toBe(true)

          // Alternate seed differs from default seed across localFileIds and non-zero payloads.
          expect(altRes1.manifest.corpusDigest).not.toBe(defaultRes.manifest.corpusDigest)
          expect(altRes1.manifest.totalFiles).toBe(defaultRes.manifest.totalFiles)

          for (const defaultEntry of defaultRes.manifest.files) {
            const altEntry = requireEntry(altRes1.manifest, defaultEntry.id)
            expect(altEntry.localFileId).not.toBe(defaultEntry.localFileId)
            // Zero-byte files have fixed empty bytes; every non-zero payload (including
            // mid-IDAT truncated PNG) must vary with the seed.
            if (defaultEntry.category !== 'zero_byte') {
              expect(altEntry.sha256, `Expected seed-sensitive payload for ${defaultEntry.id}`).not.toBe(
                defaultEntry.sha256,
              )
            }
          }

          // Structural invariants remain intact under the alternate seed.
          const verifyAlt = await verifyCorpusOnDisk(dirAlt1)
          expect(verifyAlt.ok).toBe(true)
          expect(verifyAlt.issues).toEqual([])

          for (const zeroId of ['zero-byte-bin', 'zero-byte-txt']) {
            const entry = requireEntry(altRes1.manifest, zeroId)
            expect(entry.bytes).toBe(0)
            expect(entry.sha256).toBe(EMPTY_SHA256)
          }

          const expectedValidPngDims: ReadonlyArray<readonly [string, number, number]> = [
            ['same-name-page-1', 8, 6],
            ['same-name-page-2', 10, 6],
            ['valid-notebook-p1', 12, 8],
            ['valid-notebook-p2', 12, 10],
          ]
          for (const [id, width, height] of expectedValidPngDims) {
            const entry = requireEntry(altRes1.manifest, id)
            const pngCheck = validatePngStructure(await readFile(diskPathForEntry(dirAlt1, entry)))
            expect(pngCheck).toEqual({ ok: true, width, height })
          }
          for (const corruptPngId of ['corrupt-truncated-png', 'corrupt-bad-crc-png']) {
            const entry = requireEntry(altRes1.manifest, corruptPngId)
            expect(validatePngStructure(await readFile(diskPathForEntry(dirAlt1, entry))).ok).toBe(false)
          }

          expect(requireEntry(altRes1.manifest, 'scaled-threshold-100b').bytes).toBe(SCALED_PROMPT_BYTES)
          expect(requireEntry(altRes1.manifest, 'scaled-threshold-101b').bytes).toBe(SCALED_PROMPT_BYTES + 1)
          expect(requireEntry(altRes1.manifest, 'scaled-threshold-200b').bytes).toBe(SCALED_MAX_FILE_BYTES)
          expect(requireEntry(altRes1.manifest, 'scaled-threshold-201b').bytes).toBe(SCALED_MAX_FILE_BYTES + 1)
        })
      })
    })
  })

  it('keeps the default run lightweight with zero oversized files', async () => {
    await withTempDir('eln-a14-default-size-', async (dir) => {
      const { manifest } = await generateFileCorpus({ outDir: dir })

      expect(manifest.containsOversized).toBe(false)
      expect(manifest.totalBytes).toBeLessThan(65_536)
      expect(manifest.files.every((f) => f.category !== 'oversized_on_demand')).toBe(true)

      const maxSingleFileBytes = Math.max(...manifest.files.map((f) => f.bytes))
      expect(maxSingleFileBytes).toBeLessThan(16_384)

      let diskTotalBytes = 0
      for (const entry of manifest.files) {
        const st = await stat(diskPathForEntry(dir, entry))
        expect(st.size).toBe(entry.bytes)
        expect(st.size).toBeLessThan(16_384)
        diskTotalBytes += st.size
      }
      expect(diskTotalBytes).toBe(manifest.totalBytes)
      expect(diskTotalBytes).toBeLessThan(65_536)
      expect(manifest.oversizedPresetsAvailable).toEqual([...OVERSIZED_PRESETS])
    })
  })
})

describe('2. Independent OS tool SHA-256 verification', () => {
  it('matches independent OS SHA-256 hashes for every single generated corpus file', async () => {
    await withTempDir('eln-a14-os-sha256-', async (dir) => {
      const { manifest } = await generateFileCorpus({ outDir: dir })
      const filePaths = manifest.files.map((entry) => diskPathForEntry(dir, entry))

      const osHashes = computeOsSha256Batch(filePaths)
      expect(osHashes).toHaveLength(manifest.files.length)

      for (let i = 0; i < manifest.files.length; i += 1) {
        const entry = manifest.files[i]
        const osHash = osHashes[i]
        expect(entry).toBeDefined()
        expect(osHash, `OS SHA-256 mismatch for ${entry?.id} (${entry?.relativePath})`).toBe(entry?.sha256)
      }
    })
  }, 20_000)
})

describe('3. Fixture categories, invariants, Unicode boundaries, and K2 Ajv schema validation', () => {
  it('satisfies same-name-different-content, same-name-same-content, zero-byte, corrupted, and valid PNG invariants', async () => {
    await withTempDir('eln-a14-categories-', async (dir) => {
      const { manifest } = await generateFileCorpus({ outDir: dir })

      // Same-name, different-content pairs: page.png x2 and notes.txt x2
      const sameNamePairs: ReadonlyArray<readonly [string, string, string]> = [
        ['same-name-page-1', 'same-name-page-2', 'page.png'],
        ['same-name-note-1', 'same-name-note-2', 'notes.txt'],
      ]
      for (const [idA, idB, expectedName] of sameNamePairs) {
        const a = requireEntry(manifest, idA)
        const b = requireEntry(manifest, idB)
        expect(a.category).toBe('same_name_different_content')
        expect(b.category).toBe('same_name_different_content')
        expect(a.logicalName).toBe(expectedName)
        expect(b.logicalName).toBe(expectedName)
        expect(a.relativePath).not.toBe(b.relativePath)
        expect(a.localFileId).not.toBe(b.localFileId)
        expect(a.sha256).not.toBe(b.sha256)
        const bufA = await readFile(diskPathForEntry(dir, a))
        const bufB = await readFile(diskPathForEntry(dir, b))
        expect(bufA.equals(bufB)).toBe(false)
      }

      // Same-name, same-content pair: spectrum.csv x2
      const dup1 = requireEntry(manifest, 'same-content-dup-1')
      const dup2 = requireEntry(manifest, 'same-content-dup-2')
      expect(dup1.category).toBe('same_name_same_content')
      expect(dup2.category).toBe('same_name_same_content')
      expect(dup1.logicalName).toBe('spectrum.csv')
      expect(dup2.logicalName).toBe('spectrum.csv')
      expect(dup1.relativePath).not.toBe(dup2.relativePath)
      expect(dup1.localFileId).not.toBe(dup2.localFileId)
      expect(dup1.sha256).toBe(dup2.sha256)
      expect(dup1.bytes).toBeGreaterThan(0)
      expect((await readFile(diskPathForEntry(dir, dup1))).equals(await readFile(diskPathForEntry(dir, dup2)))).toBe(true)

      // Zero-byte fixtures: zero.bin, empty.txt
      for (const [id, name] of [
        ['zero-byte-bin', 'zero.bin'],
        ['zero-byte-txt', 'empty.txt'],
      ] as const) {
        const entry = requireEntry(manifest, id)
        expect(entry.category).toBe('zero_byte')
        expect(entry.logicalName).toBe(name)
        expect(entry.bytes).toBe(0)
        expect(entry.sha256).toBe(EMPTY_SHA256)
        const diskPath = diskPathForEntry(dir, entry)
        expect((await stat(diskPath)).size).toBe(0)
        expect((await readFile(diskPath)).byteLength).toBe(0)
      }

      // Corrupted fixtures fail strict decoders while preserving exact raw bytes
      const truncatedPngBuf = await readFile(diskPathForEntry(dir, requireEntry(manifest, 'corrupt-truncated-png')))
      const truncatedPngCheck = validatePngStructure(truncatedPngBuf)
      expect(truncatedPngCheck.ok).toBe(false)

      const badCrcPngBuf = await readFile(diskPathForEntry(dir, requireEntry(manifest, 'corrupt-bad-crc-png')))
      const badCrcPngCheck = validatePngStructure(badCrcPngBuf)
      expect(badCrcPngCheck.ok).toBe(false)
      if (!badCrcPngCheck.ok) {
        expect(badCrcPngCheck.reason).toMatch(/CRC mismatch/i)
      }

      const malformedJpgBuf = await readFile(diskPathForEntry(dir, requireEntry(manifest, 'corrupt-malformed-jpg')))
      expect(malformedJpgBuf[0]).toBe(0xff)
      expect(malformedJpgBuf[1]).toBe(0xd8)
      const endsWithJpegEoi =
        malformedJpgBuf.byteLength >= 2 &&
        malformedJpgBuf[malformedJpgBuf.byteLength - 2] === 0xff &&
        malformedJpgBuf[malformedJpgBuf.byteLength - 1] === 0xd9
      expect(endsWithJpegEoi).toBe(false)

      const invalidUtf8Buf = await readFile(diskPathForEntry(dir, requireEntry(manifest, 'corrupt-invalid-utf8')))
      expect(() => new TextDecoder('utf-8', { fatal: true }).decode(invalidUtf8Buf)).toThrow()

      const truncatedJsonText = await readFile(
        diskPathForEntry(dir, requireEntry(manifest, 'corrupt-truncated-json')),
        'utf8',
      )
      expect(() => JSON.parse(truncatedJsonText)).toThrow()

      // Valid PNGs pass validatePngStructure with exact expected dimensions
      const validPngExpected: ReadonlyArray<readonly [string, number, number]> = [
        ['same-name-page-1', 8, 6],
        ['same-name-page-2', 10, 6],
        ['valid-notebook-p1', 12, 8],
        ['valid-notebook-p2', 12, 10],
      ]
      for (const [id, width, height] of validPngExpected) {
        const entry = requireEntry(manifest, id)
        expect(entry.corrupted).toBe(false)
        const buf = await readFile(diskPathForEntry(dir, entry))
        expect(validatePngStructure(buf)).toEqual({ ok: true, width, height })
      }

      // Valid UTF-8 text and CSV controls decode cleanly under fatal UTF-8
      const utf8NoteText = new TextDecoder('utf-8', { fatal: true }).decode(
        await readFile(diskPathForEntry(dir, requireEntry(manifest, 'valid-lab-note-utf8'))),
      )
      expect(utf8NoteText).toContain('🧪🔬⚗️')
      const csvText = new TextDecoder('utf-8', { fatal: true }).decode(
        await readFile(diskPathForEntry(dir, requireEntry(manifest, 'valid-table-csv'))),
      )
      expect(csvText).toContain('run_code,concentration_mm,yield_status,comment')

      // Valid binary all-byte-values control contains every byte 0x00..0xFF
      const binaryBuf = await readFile(diskPathForEntry(dir, requireEntry(manifest, 'valid-binary-all-bytes')))
      expect(binaryBuf.byteLength).toBe(320)
      for (let b = 0; b < 256; b += 1) {
        expect(binaryBuf[b]).toBe(b)
      }
    })
  })

  it('verifies filename/locator length, Unicode code points, whitespace, forbidden code units, and scaled size boundaries', async () => {
    await withTempDir('eln-a14-boundaries-', async (dir) => {
      const { manifest } = await generateFileCorpus({ outDir: dir })

      // Filename length & Unicode boundaries
      const name1 = requireEntry(manifest, 'boundary-name-1')
      expect(countCodePoints(name1.logicalName)).toBe(1)
      expect(name1.expectedValidity).toBe('valid')

      const name255Ascii = requireEntry(manifest, 'boundary-name-255-ascii')
      expect(countCodePoints(name255Ascii.logicalName)).toBe(255)
      expect(name255Ascii.logicalName.length).toBe(255)
      expect(name255Ascii.relativePath).toBe('boundaries/name-255-ascii.txt')
      expect(name255Ascii.expectedValidity).toBe('valid')

      const name255Emoji = requireEntry(manifest, 'boundary-name-255-emoji')
      expect(countCodePoints(name255Emoji.logicalName)).toBe(255)
      expect(name255Emoji.logicalName.length).toBe(506)
      expect(name255Emoji.relativePath).toBe('boundaries/name-255-emoji.txt')
      expect(name255Emoji.expectedValidity).toBe('valid')

      const name256Ascii = requireEntry(manifest, 'boundary-name-256-ascii-invalid')
      expect(countCodePoints(name256Ascii.logicalName)).toBe(256)
      expect(name256Ascii.logicalName.length).toBe(256)
      expect(name256Ascii.relativePath).toBe('boundaries/name-256-ascii-invalid.txt')
      expect(name256Ascii.expectedValidity).toBe('invalid_name_too_long')
      expect(name256Ascii.k2SourcePreview).toBeUndefined()

      const name256Emoji = requireEntry(manifest, 'boundary-name-256-emoji-invalid')
      expect(countCodePoints(name256Emoji.logicalName)).toBe(256)
      expect(name256Emoji.logicalName.length).toBe(508)
      expect(name256Emoji.relativePath).toBe('boundaries/name-256-emoji-invalid.txt')
      expect(name256Emoji.expectedValidity).toBe('invalid_name_too_long')
      expect(name256Emoji.k2SourcePreview).toBeUndefined()

      const nameWhitespace = requireEntry(manifest, 'boundary-name-whitespace')
      expect(nameWhitespace.logicalName).toBe('  spaced  sample.txt  ')
      expect(nameWhitespace.relativePath).toBe('boundaries/name-whitespace.txt')
      expect(nameWhitespace.expectedValidity).toBe('valid')

      // All text/plain filename boundary fixtures carry valid UTF-8 text payloads
      for (const txtEntry of [name255Ascii, name255Emoji, name256Ascii, name256Emoji, nameWhitespace]) {
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(
          await readFile(diskPathForEntry(dir, txtEntry)),
        )
        expect(decoded).toContain('SYNTHETIC_A14:')
      }

      // External locator boundaries (13 cases), whitespace preservation, and forbidden Unicode
      expect(manifest.externalCases).toHaveLength(13)

      const extWhitespace = requireExternalCase(manifest, 'ext-whitespace-preserved')
      expect(extWhitespace.locator).toBe('  /mnt/lab-nas/raw/F2_batch/  ')
      expect(extWhitespace.device).toBe('  Bruker-400  ')
      expect(extWhitespace.expectedValid).toBe(true)

      const ext4096Ascii = requireExternalCase(manifest, 'ext-locator-4096-ascii')
      expect(countCodePoints(ext4096Ascii.locator)).toBe(4096)
      expect(ext4096Ascii.locatorCodePoints).toBe(4096)
      expect(ext4096Ascii.expectedValid).toBe(true)

      const ext4096Emoji = requireExternalCase(manifest, 'ext-locator-4096-emoji')
      expect(countCodePoints(ext4096Emoji.locator)).toBe(4096)
      expect(ext4096Emoji.locator.length).toBe(8192)
      expect(ext4096Emoji.locatorCodePoints).toBe(4096)
      expect(ext4096Emoji.expectedValid).toBe(true)

      const ext4097Ascii = requireExternalCase(manifest, 'ext-locator-4097-ascii-invalid')
      expect(countCodePoints(ext4097Ascii.locator)).toBe(4097)
      expect(ext4097Ascii.expectedValid).toBe(false)
      expect(ext4097Ascii.expectedFailureReason).toBe('locator_too_long')

      const ext4097Emoji = requireExternalCase(manifest, 'ext-locator-4097-emoji-invalid')
      expect(countCodePoints(ext4097Emoji.locator)).toBe(4097)
      expect(ext4097Emoji.locator.length).toBe(8194)
      expect(ext4097Emoji.expectedValid).toBe(false)
      expect(ext4097Emoji.expectedFailureReason).toBe('locator_too_long')

      const extEmpty = requireExternalCase(manifest, 'ext-locator-whitespace-only-invalid')
      expect(extEmpty.expectedValid).toBe(false)
      expect(extEmpty.expectedFailureReason).toBe('empty')

      const extNul = requireExternalCase(manifest, 'ext-locator-nul-invalid')
      expect(findForbiddenUnicode(extNul.locator)).toBe('nul_byte')
      expect(extNul.expectedValid).toBe(false)
      expect(extNul.expectedFailureReason).toBe('nul_byte')

      const extSurrogate = requireExternalCase(manifest, 'ext-locator-lone-surrogate-invalid')
      expect(findForbiddenUnicode(extSurrogate.locator)).toBe('lone_surrogate')
      expect(extSurrogate.expectedValid).toBe(false)
      expect(extSurrogate.expectedFailureReason).toBe('lone_surrogate')

      // Direct unit checks on forbidden Unicode helper for trailing lone surrogate & valid emoji
      expect(findForbiddenUnicode('bad-\uDC00-tail')).toBe('lone_surrogate')
      expect(findForbiddenUnicode('valid-🧪-🔬')).toBeNull()

      const extDev255 = requireExternalCase(manifest, 'ext-device-255-emoji')
      expect(countCodePoints(extDev255.device ?? '')).toBe(255)
      expect(extDev255.expectedValid).toBe(true)

      const extDev256 = requireExternalCase(manifest, 'ext-device-256-emoji-invalid')
      expect(countCodePoints(extDev256.device ?? '')).toBe(256)
      expect(extDev256.expectedValid).toBe(false)
      expect(extDev256.expectedFailureReason).toBe('device_too_long')

      const extTitle255 = requireExternalCase(manifest, 'ext-title-255-emoji')
      expect(countCodePoints(extTitle255.title ?? '')).toBe(255)
      expect(extTitle255.expectedValid).toBe(true)

      const extTitle256 = requireExternalCase(manifest, 'ext-title-256-emoji-invalid')
      expect(countCodePoints(extTitle256.title ?? '')).toBe(256)
      expect(extTitle256.expectedValid).toBe(false)
      expect(extTitle256.expectedFailureReason).toBe('title_too_long')

      // Scaled threshold size boundaries (100 / 101 / 200 / 201 B)
      const scaledChecks: ReadonlyArray<
        readonly [string, number, FixtureFileEntry['expectedLimitBand'], FixtureFileEntry['expectedValidity']]
      > = [
        ['scaled-threshold-100b', 100, 'within_limit', 'valid'],
        ['scaled-threshold-101b', 101, 'over_prompt_threshold', 'valid'],
        ['scaled-threshold-200b', 200, 'over_prompt_threshold', 'valid'],
        ['scaled-threshold-201b', 201, 'over_hard_limit', 'over_hard_limit'],
      ]
      for (const [id, expectedBytes, expectedBand, expectedValidity] of scaledChecks) {
        const entry = requireEntry(manifest, id)
        expect(entry.category).toBe('size_boundary_scaled')
        expect(entry.limitScale).toBe('scaled_100_200')
        expect(entry.bytes).toBe(expectedBytes)
        expect(entry.expectedLimitBand).toBe(expectedBand)
        expect(entry.expectedValidity).toBe(expectedValidity)
        expect((await stat(diskPathForEntry(dir, entry))).size).toBe(expectedBytes)
      }
    })
  })

  it('validates all valid k2SourcePreview payloads against contracts/core.ts createSource Ajv schema and rejects 256/4097 overflows', async () => {
    await withTempDir('eln-a14-ajv-', async (dir) => {
      const { manifest } = await generateFileCorpus({ outDir: dir })

      // Every valid file entry's k2SourcePreview validates as true
      const validFiles = manifest.files.filter((entry) => entry.expectedValidity === 'valid')
      expect(validFiles.length).toBeGreaterThan(0)
      for (const entry of validFiles) {
        expect(entry.k2SourcePreview, `Missing k2SourcePreview for ${entry.id}`).toBeDefined()
        expect(
          validateCreateSource(entry.k2SourcePreview),
          `Ajv rejected valid file preview for ${entry.id}: ${JSON.stringify(validateCreateSource.errors)}`,
        ).toBe(true)
      }

      // Every valid external locator case's k2SourcePreview validates as true
      const validExternal = manifest.externalCases.filter((item) => item.expectedValid)
      expect(validExternal.length).toBeGreaterThan(0)
      for (const extCase of validExternal) {
        expect(extCase.k2SourcePreview, `Missing k2SourcePreview for ${extCase.id}`).toBeDefined()
        expect(
          validateCreateSource(extCase.k2SourcePreview),
          `Ajv rejected valid external preview for ${extCase.id}: ${JSON.stringify(validateCreateSource.errors)}`,
        ).toBe(true)
      }

      // Explicitly verify 255-code-point emoji filename, 4096-code-point emoji locator, and 255-code-point device/title pass Ajv
      expect(validateCreateSource(requireEntry(manifest, 'boundary-name-255-emoji').k2SourcePreview)).toBe(true)
      expect(validateCreateSource(requireExternalCase(manifest, 'ext-locator-4096-emoji').k2SourcePreview)).toBe(true)
      expect(validateCreateSource(requireExternalCase(manifest, 'ext-device-255-emoji').k2SourcePreview)).toBe(true)
      expect(validateCreateSource(requireExternalCase(manifest, 'ext-title-255-emoji').k2SourcePreview)).toBe(true)

      // Invalid 256-code-point ASCII & emoji filenames must FAIL createSource schema validation
      for (const invalidNameId of ['boundary-name-256-ascii-invalid', 'boundary-name-256-emoji-invalid']) {
        const entry = requireEntry(manifest, invalidNameId)
        const candidatePayload: CreateSource = {
          kind: 'managed',
          files: [
            {
              localFileId: entry.localFileId,
              name: entry.logicalName,
              bytes: entry.bytes,
              sha256: entry.sha256,
              mediaType: entry.mediaType,
            },
          ],
        }
        expect(validateCreateSource(candidatePayload), `Expected Ajv to reject ${invalidNameId}`).toBe(false)
      }

      // Invalid 4097-code-point ASCII & emoji external locators and 256-code-point device/title must FAIL validation
      for (const invalidExtId of [
        'ext-locator-4097-ascii-invalid',
        'ext-locator-4097-emoji-invalid',
        'ext-device-256-emoji-invalid',
        'ext-title-256-emoji-invalid',
      ]) {
        const extCase = requireExternalCase(manifest, invalidExtId)
        const candidatePayload: CreateSource = {
          kind: 'external',
          locator: extCase.locator,
          ...(extCase.device !== undefined ? { device: extCase.device } : {}),
          ...(extCase.title !== undefined ? { title: extCase.title } : {}),
        }
        expect(validateCreateSource(candidatePayload), `Expected Ajv to reject ${invalidExtId}`).toBe(false)
      }
    })
  })
})

describe('4. On-demand oversized sample generation, AbortSignal cleanup, and safety ceiling', () => {
  it(
    'generates deterministic real K2 prompt_plus_1 (25 MiB + 1 B) and hard_plus_1 (100 MiB + 1 B), verifies OS SHA-256, and cleans up',
    async () => {
      await withTempDir('eln-a14-oversized-', async (rootDir) => {
        const dirPrompt1 = path.join(rootDir, 'prompt-r1')
        const dirPrompt2 = path.join(rootDir, 'prompt-r2')
        const dirHard = path.join(rootDir, 'hard')

        let samplePrompt1: Awaited<ReturnType<typeof generateOversizedSample>> | undefined
        let samplePrompt2: Awaited<ReturnType<typeof generateOversizedSample>> | undefined
        let sampleHard: Awaited<ReturnType<typeof generateOversizedSample>> | undefined

        try {
          const progressEvents: Array<readonly [number, number]> = []
          samplePrompt1 = await generateOversizedSample({
            outDir: dirPrompt1,
            preset: 'prompt_plus_1',
            seed: DEFAULT_CORPUS_SEED,
            onProgress: (written, total) => {
              progressEvents.push([written, total])
            },
          })

          expect(samplePrompt1.bytes).toBe(DEFAULT_PROMPT_BYTES + 1)
          expect(samplePrompt1.bytes).toBe(26_214_401)
          expect(samplePrompt1.expectedLimitBand).toBe('over_prompt_threshold')
          expect((await stat(samplePrompt1.absolutePath)).size).toBe(26_214_401)
          expect(progressEvents.length).toBeGreaterThan(1)
          expect(progressEvents[progressEvents.length - 1]).toEqual([26_214_401, 26_214_401])

          samplePrompt2 = await generateOversizedSample({
            outDir: dirPrompt2,
            preset: 'prompt_plus_1',
            seed: DEFAULT_CORPUS_SEED,
          })
          expect(samplePrompt2.sha256).toBe(samplePrompt1.sha256)
          expect(samplePrompt2.localFileId).toBe(samplePrompt1.localFileId)
          expect((await stat(samplePrompt2.absolutePath)).size).toBe(26_214_401)

          sampleHard = await generateOversizedSample({
            outDir: dirHard,
            preset: 'hard_plus_1',
            seed: DEFAULT_CORPUS_SEED,
          })
          expect(sampleHard.bytes).toBe(DEFAULT_MAX_FILE_BYTES + 1)
          expect(sampleHard.bytes).toBe(104_857_601)
          expect(sampleHard.expectedLimitBand).toBe('over_hard_limit')
          expect((await stat(sampleHard.absolutePath)).size).toBe(104_857_601)

          // Verify independent OS SHA-256 on both prompt_plus_1 and hard_plus_1 in one invocation
          const [osPromptHash, osHardHash] = computeOsSha256Batch([
            samplePrompt1.absolutePath,
            sampleHard.absolutePath,
          ])
          expect(osPromptHash).toBe(samplePrompt1.sha256)
          expect(osHardHash).toBe(sampleHard.sha256)

          // Verify cleanup() removes generated files from disk
          const promptPath1 = samplePrompt1.absolutePath
          const promptPath2 = samplePrompt2.absolutePath
          const hardPath = sampleHard.absolutePath
          await samplePrompt1.cleanup()
          await samplePrompt2.cleanup()
          await sampleHard.cleanup()

          await expect(stat(promptPath1)).rejects.toMatchObject({ code: 'ENOENT' })
          await expect(stat(promptPath2)).rejects.toMatchObject({ code: 'ENOENT' })
          await expect(stat(hardPath)).rejects.toMatchObject({ code: 'ENOENT' })
        } finally {
          await samplePrompt1?.cleanup().catch(() => {})
          await samplePrompt2?.cleanup().catch(() => {})
          await sampleHard?.cleanup().catch(() => {})
        }
      })
    },
    60_000,
  )

  it('aborts cleanly mid-stream on AbortSignal and removes any partial file', async () => {
    await withTempDir('eln-a14-abort-', async (dir) => {
      const controller = new AbortController()
      let chunksSeen = 0

      await expect(
        generateOversizedSample({
          outDir: dir,
          custom: {
            id: 'abort-midstream',
            name: 'abort-midstream.bin',
            bytes: 8 * 1024 * 1024, // 8 MiB => 8 chunks of 1 MiB
          },
          signal: controller.signal,
          onProgress: () => {
            chunksSeen += 1
            if (chunksSeen === 2) {
              controller.abort()
            }
          },
        }),
      ).rejects.toMatchObject({ name: 'AbortError' })

      expect(chunksSeen).toBe(2)
      const partialPath = path.join(dir, 'oversized', 'abort-midstream.bin')
      await expect(stat(partialPath)).rejects.toMatchObject({ code: 'ENOENT' })

      // Already-aborted signal also throws AbortError without creating any file
      const preAborted = new AbortController()
      preAborted.abort()
      await expect(
        generateOversizedSample({
          outDir: dir,
          custom: {
            id: 'abort-pre',
            name: 'abort-pre.bin',
            bytes: 1024,
          },
          signal: preAborted.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' })
      await expect(stat(path.join(dir, 'oversized', 'abort-pre.bin'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    })
  })

  it('enforces maxAllowedBytes safety ceiling and rejects oversized requests without writing', async () => {
    await withTempDir('eln-a14-ceiling-', async (dir) => {
      await expect(
        generateOversizedSample({
          outDir: dir,
          preset: 'prompt_plus_1',
          maxAllowedBytes: 1024 * 1024,
        }),
      ).rejects.toThrow(RangeError)

      await expect(
        generateOversizedSample({
          outDir: dir,
          custom: {
            id: 'huge-sample',
            name: 'huge.bin',
            bytes: 256 * 1024 * 1024, // Exceeds default 128 MiB ceiling
          },
        }),
      ).rejects.toThrow(RangeError)

      const entries = await readdir(dir)
      expect(entries).toEqual([])
    })
  })

  it('refuses silently clobbering an existing oversized sample via O_EXCL (EEXIST) until cleaned up', async () => {
    await withTempDir('eln-a14-oversized-wx-', async (dir) => {
      const sample1 = await generateOversizedSample({
        outDir: dir,
        custom: { id: 'wx-check', name: 'wx-check.bin', bytes: 4096 },
      })
      try {
        await expect(
          generateOversizedSample({
            outDir: dir,
            custom: { id: 'wx-check', name: 'wx-check.bin', bytes: 4096 },
          }),
        ).rejects.toMatchObject({ code: 'EEXIST' })

        await sample1.cleanup()

        const sample2 = await generateOversizedSample({
          outDir: dir,
          custom: { id: 'wx-check', name: 'wx-check.bin', bytes: 4096 },
        })
        expect(sample2.sha256).toBe(sample1.sha256)
        await sample2.cleanup()
      } finally {
        await sample1.cleanup().catch(() => {})
      }
    })
  })
})

describe('5. Path isolation, tamper detection, and CLI subprocess integration', () => {
  it('rejects unsafe output directories (including UNC and arbitrary home subdirs) and unsafe relative paths', () => {
    const fsRoot = path.parse(os.tmpdir()).root
    const homeRoot = os.homedir()
    const unsafeOutputDirs = [
      path.join(REPO_ROOT, 'tests', 'fixtures', 'files'),
      path.join(REPO_ROOT, 'tests', 'fixtures', 'files', 'nested-out'),
      path.join(REPO_ROOT, 'contracts'),
      path.join(REPO_ROOT, 'web', 'src'),
      path.join(REPO_ROOT, 'scratch-tmp'),
      REPO_ROOT,
      fsRoot,
      homeRoot,
      path.join(homeRoot, 'Desktop'),
      path.join(homeRoot, 'Documents'),
      path.join(homeRoot, 'random-user-dir'),
      '\\\\localhost\\c$\\temp\\x',
      '\\\\server\\share\\fixtures',
      '\\\\?\\C:\\temp\\x',
      os.tmpdir(),
      '',
      '   ',
      path.join(os.tmpdir(), 'bad\u0000dir'),
    ]

    for (const badDir of unsafeOutputDirs) {
      expect(() => assertSafeOutputDir(badDir), `Expected rejection for: ${badDir}`).toThrow()
    }

    const safeTmpChild = path.join(os.tmpdir(), 'eln-a14-safe-child-check')
    expect(assertSafeOutputDir(safeTmpChild)).toBe(path.resolve(safeTmpChild))

    for (const badRel of [
      '',
      '../escape.bin',
      'a/../../escape.bin',
      '/abs/path.bin',
      'C:/drive/path.bin',
      'win\\sep.bin',
      'dir/CON.txt',
      'dir/NUL',
      'bad\u0000name.bin',
      'valid/a.txt:stream',
      'valid/a.',
      'valid/a ',
      'valid/a<b.txt',
      'valid/a|b.txt',
    ]) {
      expect(() => assertSafeRelativePath(badRel), `Expected rejection for relPath: ${badRel}`).toThrow()
    }
  })

  it('detects 1-byte tampering without a size change in verifyCorpusOnDisk', async () => {
    await withTempDir('eln-a14-tamper-', async (dirTamper) => {
      const resA = await generateFileCorpus({ outDir: dirTamper })
      const targetEntry = requireEntry(resA.manifest, 'valid-binary-all-bytes')
      const targetPath = diskPathForEntry(dirTamper, targetEntry)
      const handle = await open(targetPath, 'r+')
      try {
        const oneByte = Buffer.alloc(1)
        await handle.read(oneByte, 0, 1, 0)
        oneByte[0] = (oneByte[0] ?? 0) ^ 0xff
        await handle.write(oneByte, 0, 1, 0)
      } finally {
        await handle.close()
      }
      const verifyTamper = await verifyCorpusOnDisk(dirTamper)
      expect(verifyTamper.ok).toBe(false)
      expect(verifyTamper.issues.some((i) => i.code === 'SHA256_MISMATCH' && i.path === targetEntry.relativePath)).toBe(true)
      expect(verifyTamper.issues.some((i) => i.code === 'SIZE_MISMATCH')).toBe(false)
    })
  })

  it('detects deleted files in verifyCorpusOnDisk', async () => {
    await withTempDir('eln-a14-missing-', async (dirMissing) => {
      const resB = await generateFileCorpus({ outDir: dirMissing })
      const missingEntry = requireEntry(resB.manifest, 'valid-lab-note-utf8')
      await rm(diskPathForEntry(dirMissing, missingEntry))
      const verifyMissing = await verifyCorpusOnDisk(dirMissing)
      expect(verifyMissing.ok).toBe(false)
      expect(verifyMissing.issues.some((i) => i.code === 'FILE_MISSING' && i.path === missingEntry.relativePath)).toBe(true)
    })
  })

  it('rejects extra files in verifyCorpusOnDisk', async () => {
    await withTempDir('eln-a14-extra-', async (dirExtra) => {
      await generateFileCorpus({ outDir: dirExtra })
      await writeFile(path.join(dirExtra, 'files', 'sneaky-extra.txt'), 'unexpected\n', 'utf8')
      const verifyExtra = await verifyCorpusOnDisk(dirExtra)
      expect(verifyExtra.ok).toBe(false)
      expect(verifyExtra.issues.some((i) => i.code === 'UNEXPECTED_FILE' && i.path === 'sneaky-extra.txt')).toBe(true)
    })
  })

  describe.sequential('verifyCorpusOnDisk manifest checks', () => {
    // Only manifest.json changes. Each test replaces it entirely from a pristine snapshot.
    let dir: string
    let corpus: Awaited<ReturnType<typeof generateFileCorpus>>
    let original: Buffer

    beforeAll(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'eln-a14-manifest-'))
      corpus = await generateFileCorpus({ outDir: dir })
      original = await readFile(corpus.manifestPath)
    }, 5_000)

    afterAll(async () => {
      if (dir) await rm(dir, { recursive: true, force: true })
    }, 5_000)

    it('rejects invalid JSON', async () => {
      await writeFile(corpus.manifestPath, '{"format": "broken', 'utf8')
      const verifyBadJson = await verifyCorpusOnDisk(dir)
      expect(verifyBadJson.ok).toBe(false)
      expect(verifyBadJson.issues.some((i) => i.code === 'MANIFEST_INVALID_JSON')).toBe(true)
    })

    it('rejects duplicate JSON keys', async () => {
      const rawDup = original.toString('utf8')
      const withDupKey = rawDup.replace('"seed":', '"seed": "shadow-seed",\n  "seed":')
      expect(withDupKey).not.toBe(rawDup)
      await writeFile(corpus.manifestPath, withDupKey, 'utf8')
      const verifyDup = await verifyCorpusOnDisk(dir)
      expect(verifyDup.ok).toBe(false)
      expect(verifyDup.issues.some((i) => i.code === 'MANIFEST_DUPLICATE_KEY')).toBe(true)
    })

    it('rejects a UTF-8 BOM', async () => {
      const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), original])
      await writeFile(corpus.manifestPath, bomPayload)
      const verifyBom = await verifyCorpusOnDisk(dir)
      expect(verifyBom.ok).toBe(false)
      expect(verifyBom.issues.some((i) => i.code === 'MANIFEST_INVALID_UTF8')).toBe(true)
    })

    it('rejects tampered externalCases', async () => {
      const mutatedExtManifest = structuredClone(corpus.manifest)
      const firstExt = mutatedExtManifest.externalCases[0]
      expect(firstExt).toBeDefined()
      if (firstExt) {
        firstExt.expectedValid = !firstExt.expectedValid
      }
      await writeFile(corpus.manifestPath, `${JSON.stringify(mutatedExtManifest, null, 2)}\n`, 'utf8')
      const verifyExt = await verifyCorpusOnDisk(dir)
      expect(verifyExt.ok).toBe(false)
      expect(verifyExt.issues.some((i) => i.code === 'EXTERNAL_CASE_INVARIANT')).toBe(true)
    })

    it('rejects tampered limits', async () => {
      const mutatedLimitsManifest = structuredClone(corpus.manifest)
      mutatedLimitsManifest.limits.promptBytes = 123
      await writeFile(corpus.manifestPath, `${JSON.stringify(mutatedLimitsManifest, null, 2)}\n`, 'utf8')
      const verifyLimits = await verifyCorpusOnDisk(dir)
      expect(verifyLimits.ok).toBe(false)
      expect(verifyLimits.issues.some((i) => i.code === 'MANIFEST_SCHEMA_ERROR')).toBe(true)
    })

    it('rejects a tampered corpusDigest', async () => {
      const mutatedDigestManifest = structuredClone(corpus.manifest)
      const firstHex = mutatedDigestManifest.corpusDigest[0] === '0' ? '1' : '0'
      mutatedDigestManifest.corpusDigest = `${firstHex}${mutatedDigestManifest.corpusDigest.slice(1)}`
      await writeFile(corpus.manifestPath, `${JSON.stringify(mutatedDigestManifest, null, 2)}\n`, 'utf8')
      const verifyDigest = await verifyCorpusOnDisk(dir)
      expect(verifyDigest.ok).toBe(false)
      expect(verifyDigest.issues.some((i) => i.code === 'CORPUS_DIGEST_MISMATCH')).toBe(true)
    })
  })

  it('rejects duplicate oversized presets without creating partial files and refuses overwriting existing manifest.json', async () => {
    await withTempDir('eln-a14-corpus-guards-', async (rootDir) => {
      // Duplicate preset into non-existent target dir leaves no directory or partial files behind
      const newSubDir = path.join(rootDir, 'dup-preset-new')
      await expect(
        generateFileCorpus({
          outDir: newSubDir,
          includeOversized: ['prompt_exact', 'prompt_exact'],
        }),
      ).rejects.toThrow(/Duplicate or colliding oversized preset/i)
      await expect(stat(newSubDir)).rejects.toMatchObject({ code: 'ENOENT' })

      // Duplicate preset into pre-created empty dir leaves it completely empty
      const emptyDir = path.join(rootDir, 'dup-preset-empty')
      await mkdir(emptyDir, { recursive: true })
      await expect(
        generateFileCorpus({
          outDir: emptyDir,
          includeOversized: ['prompt_exact', 'prompt_exact'],
        }),
      ).rejects.toThrow(/Duplicate or colliding oversized preset/i)
      expect(await readdir(emptyDir)).toEqual([])

      // Existing corpus refuses overwrite even when allowNonEmpty: true and preserves original corpus intact
      const existingDir = path.join(rootDir, 'existing-corpus')
      const initial = await generateFileCorpus({ outDir: existingDir })
      await expect(
        generateFileCorpus({
          outDir: existingDir,
          seed: 'different-seed-should-not-overwrite',
          allowNonEmpty: true,
        }),
      ).rejects.toThrow(/Refusing to overwrite existing corpus path/i)

      const verifyAfterRefusal = await verifyCorpusOnDisk(existingDir)
      expect(verifyAfterRefusal.ok).toBe(true)
      expect(verifyAfterRefusal.manifest?.corpusDigest).toBe(initial.manifest.corpusDigest)
    })
  })

  it('executes Node 24 CLI subprocess commands for list-presets, generate, verify, tampered verify, and unknown preset', async () => {
    await withTempDir('eln-a14-cli-', async (rootDir) => {
      // 1. list-presets --json
      const listRes = runCliSubprocess(['list-presets', '--json'])
      expect(listRes.status).toBe(0)
      const listJson = JSON.parse(listRes.stdout) as { ok: boolean, presets: typeof OVERSIZED_PRESETS }
      expect(listJson.ok).toBe(true)
      expect(listJson.presets).toEqual([...OVERSIZED_PRESETS])

      // 2. generate --out <tmp> --json
      const outDir = path.join(rootDir, 'corpus')
      const genRes = runCliSubprocess(['generate', '--out', outDir, '--json'])
      expect(genRes.status).toBe(0)
      const genJson = JSON.parse(genRes.stdout) as {
        ok: boolean
        outDir: string
        manifestPath: string
        seed: string
        totalFiles: number
        totalBytes: number
        containsOversized: boolean
        corpusDigest: string
      }
      expect(genJson.ok).toBe(true)
      expect(genJson.seed).toBe(DEFAULT_CORPUS_SEED)
      expect(genJson.containsOversized).toBe(false)
      expect(genJson.totalFiles).toBeGreaterThan(0)
      expect(genJson.totalBytes).toBeLessThan(65_536)
      expect(genJson.corpusDigest).toMatch(/^[0-9a-f]{64}$/)

      // 3. verify --dir <tmp> --json (clean corpus -> exit 0)
      const verifyRes = runCliSubprocess(['verify', '--dir', outDir, '--json'])
      expect(verifyRes.status).toBe(0)
      const verifyJson = JSON.parse(verifyRes.stdout) as {
        ok: boolean
        checkedFiles: number
        issues: Array<{ code: string }>
      }
      expect(verifyJson.ok).toBe(true)
      expect(verifyJson.checkedFiles).toBe(genJson.totalFiles)
      expect(verifyJson.issues).toEqual([])

      // 4. Tamper 1 byte -> verify --dir <tmp> --json (exit 1, valid JSON on stdout)
      const manifestRaw = JSON.parse(await readFile(genJson.manifestPath, 'utf8')) as CorpusManifest
      const tamperEntry = requireEntry(manifestRaw, 'scaled-threshold-100b')
      const tamperPath = diskPathForEntry(outDir, tamperEntry)
      const original = await readFile(tamperPath)
      const mutated = Buffer.from(original)
      mutated[0] = (mutated[0] ?? 0) ^ 0x01
      await writeFile(tamperPath, mutated)

      const tamperedVerifyRes = runCliSubprocess(['verify', '--dir', outDir, '--json'])
      expect(tamperedVerifyRes.status).toBe(1)
      const tamperedJson = JSON.parse(tamperedVerifyRes.stdout) as {
        ok: boolean
        issues: Array<{ code: string, path?: string }>
      }
      expect(tamperedJson.ok).toBe(false)
      expect(
        tamperedJson.issues.some((i) => i.code === 'SHA256_MISMATCH' && i.path === tamperEntry.relativePath),
      ).toBe(true)

      // 5. Unknown preset -> exit 2, valid JSON error on stdout
      const badPresetOut = path.join(rootDir, 'bad-preset-out')
      await mkdir(badPresetOut, { recursive: true })
      const unknownPresetRes = runCliSubprocess([
        'generate',
        '--out',
        badPresetOut,
        '--oversized',
        'nonexistent_preset',
        '--json',
      ])
      expect(unknownPresetRes.status).toBe(2)
      const unknownPresetJson = JSON.parse(unknownPresetRes.stdout) as { ok: boolean, error: string }
      expect(unknownPresetJson.ok).toBe(false)
      expect(unknownPresetJson.error).toMatch(/Unknown oversized preset/i)
    })
  }, 30_000)

  it('rejects duplicate flags, cross-command flags, trailing args after --, and emits valid JSON when --json trails a bad flag', async () => {
    await withTempDir('eln-a14-cli-hardening-', async (rootDir) => {
      const dummyOut = path.join(rootDir, 'unused-out')

      // 1. Duplicate flag: --seed a --seed b
      const dupSeedRes = runCliSubprocess(['generate', '--out', dummyOut, '--seed', 'a', '--seed', 'b', '--json'])
      expect(dupSeedRes.status).toBe(2)
      const dupSeedJson = JSON.parse(dupSeedRes.stdout) as { ok: boolean, error: string }
      expect(dupSeedJson.ok).toBe(false)
      expect(dupSeedJson.error).toMatch(/Duplicate flag: --seed/i)

      // 2. Cross-command flag: verify --out <dir>
      const crossCmdRes = runCliSubprocess(['verify', '--out', dummyOut, '--json'])
      expect(crossCmdRes.status).toBe(2)
      const crossCmdJson = JSON.parse(crossCmdRes.stdout) as { ok: boolean, error: string }
      expect(crossCmdJson.ok).toBe(false)
      expect(crossCmdJson.error).toMatch(/Disallowed or unknown argument for verify: --out/i)

      // 3. Trailing args after --
      const trailingRes = runCliSubprocess(['list-presets', '--json', '--', 'unexpected-pos'])
      expect(trailingRes.status).toBe(2)
      const trailingJson = JSON.parse(trailingRes.stdout) as { ok: boolean, error: string }
      expect(trailingJson.ok).toBe(false)
      expect(trailingJson.error).toMatch(/Unexpected positional arguments/i)

      // 4. --json appearing AFTER a bad flag still emits valid JSON on stdout (and nothing on stderr)
      const trailingJsonFlagRes = runCliSubprocess(['generate', '--bogus', '--json'])
      expect(trailingJsonFlagRes.status).toBe(2)
      expect(trailingJsonFlagRes.stderr).toBe('')
      const trailingJsonFlagParsed = JSON.parse(trailingJsonFlagRes.stdout) as { ok: boolean, error: string }
      expect(trailingJsonFlagParsed.ok).toBe(false)
      expect(trailingJsonFlagParsed.error).toMatch(/--bogus/i)

      // 5. Duplicate preset in --oversized rejected cleanly before disk writes
      const dupPresetRes = runCliSubprocess([
        'generate',
        '--out',
        dummyOut,
        '--oversized',
        'prompt_exact,prompt_exact',
        '--json',
      ])
      expect(dupPresetRes.status).toBe(2)
      const dupPresetJson = JSON.parse(dupPresetRes.stdout) as { ok: boolean, error: string }
      expect(dupPresetJson.ok).toBe(false)
      expect(dupPresetJson.error).toMatch(/Duplicate oversized preset/i)
      await expect(stat(dummyOut)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  }, 30_000)
})

async function removeDirLinkSafely(linkPath: string): Promise<void> {
  try {
    const ls = await lstat(linkPath)
    if (!ls.isSymbolicLink()) return
  } catch {
    return
  }
  try {
    await unlink(linkPath)
  } catch {
    await rmdir(linkPath)
  }
}

describe('6. REQ-A14-01 regressions: idempotent identity-verified cleanup, safe rollback, dual-path safety, allowNonEmpty verify, and external preview consistency', () => {
  it('makes oversized sample cleanup() strictly idempotent and identity-verified so recreated or replaced files are never deleted', async () => {
    await withTempDir('eln-a14-req01-cleanup-', async (rootDir) => {
      // Case A: Exact REQ-A14-01 repro — generate 32 B -> cleanup -> recreate unrelated file at same path -> call old cleanup again
      const dirA = path.join(rootDir, 'case-a')
      await mkdir(dirA, { recursive: true })
      const sampleA = await generateOversizedSample({
        outDir: dirA,
        custom: { id: 'req01-repro-32b', name: 'repro-32b.bin', bytes: 32 },
      })
      expect((await stat(sampleA.absolutePath)).size).toBe(32)

      await sampleA.cleanup()
      await expect(stat(sampleA.absolutePath)).rejects.toMatchObject({ code: 'ENOENT' })
      // Empty oversized/ dir created by this call was also cleaned up, while pre-existing dirA remains
      await expect(stat(path.join(dirA, 'oversized'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await stat(dirA)).isDirectory()).toBe(true)

      await mkdir(path.dirname(sampleA.absolutePath), { recursive: true })
      await writeFile(sampleA.absolutePath, 'keep-me', 'utf8')
      await sampleA.cleanup() // Stale second cleanup MUST be a strict no-op
      expect(await readFile(sampleA.absolutePath, 'utf8')).toBe('keep-me')

      // Case B: Non-empty oversized/ dir (with sibling file) is preserved on cleanup, and second cleanup preserves recreated file
      const dirB = path.join(rootDir, 'case-b')
      const oversizedDirB = path.join(dirB, 'oversized')
      await mkdir(oversizedDirB, { recursive: true })
      const siblingPathB = path.join(oversizedDirB, 'sibling-keep.txt')
      await writeFile(siblingPathB, 'keep-sibling', 'utf8')

      const sampleB = await generateOversizedSample({
        outDir: dirB,
        custom: { id: 'req01-sibling-32b', name: 'sibling-32b.bin', bytes: 32 },
      })
      await sampleB.cleanup()
      await expect(stat(sampleB.absolutePath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(siblingPathB, 'utf8')).toBe('keep-sibling')

      await writeFile(sampleB.absolutePath, 'recreated-in-existing-dir', 'utf8')
      await sampleB.cleanup()
      expect(await readFile(sampleB.absolutePath, 'utf8')).toBe('recreated-in-existing-dir')
      expect(await readFile(siblingPathB, 'utf8')).toBe('keep-sibling')

      // Case C: External unlink+replace BEFORE first cleanup() MUST NOT be deleted
      const dirC = path.join(rootDir, 'case-c')
      const sampleC = await generateOversizedSample({
        outDir: dirC,
        custom: { id: 'req01-replaced-32b', name: 'replaced-32b.bin', bytes: 32 },
      })
      await unlink(sampleC.absolutePath)
      await writeFile(sampleC.absolutePath, 'replaced-before-first-cleanup', 'utf8')
      await sampleC.cleanup()
      expect(await readFile(sampleC.absolutePath, 'utf8')).toBe('replaced-before-first-cleanup')

      // Case D: External in-place overwrite with exact same 32-byte length BEFORE first cleanup() MUST NOT be deleted
      const dirD = path.join(rootDir, 'case-d')
      const sampleD = await generateOversizedSample({
        outDir: dirD,
        custom: { id: 'req01-inplace-32b', name: 'inplace-32b.bin', bytes: 32 },
      })
      const sameLengthForeign = 'EXACT_32_BYTES_UNRELATED_PAYLOAD'
      expect(Buffer.byteLength(sameLengthForeign, 'utf8')).toBe(32)
      await writeFile(sampleD.absolutePath, sameLengthForeign, 'utf8')
      await sampleD.cleanup()
      expect(await readFile(sampleD.absolutePath, 'utf8')).toBe(sameLengthForeign)

      // Case E: Non-existent nested outDir created by generateOversizedSample is cleaned up when empty
      const nestedOut = path.join(rootDir, 'nested-root', 'leaf-out')
      const sampleE = await generateOversizedSample({
        outDir: nestedOut,
        custom: { id: 'req01-nested-32b', name: 'nested-32b.bin', bytes: 32 },
      })
      await sampleE.cleanup()
      await expect(stat(path.join(rootDir, 'nested-root'))).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  it('never deletes wx collision targets or unrelated files/non-empty dirs during failure rollback', async () => {
    await withTempDir('eln-a14-req01-rollback-', async (rootDir) => {
      // Case A: Pre-existing target file triggers wx EEXIST and remains 100% untouched
      const dirWx = path.join(rootDir, 'wx-collision')
      const existingTarget = path.join(dirWx, 'oversized', 'existing-target.bin')
      await mkdir(path.dirname(existingTarget), { recursive: true })
      await writeFile(existingTarget, 'precious-preexisting-data', 'utf8')

      await expect(
        generateOversizedSample({
          outDir: dirWx,
          custom: { id: 'wx-conflict', name: 'existing-target.bin', bytes: 32 },
        }),
      ).rejects.toMatchObject({ code: 'EEXIST' })
      expect(await readFile(existingTarget, 'utf8')).toBe('precious-preexisting-data')

      // Case B: Mid-stream abort in generateOversizedSample preserves pre-existing sibling in oversized/
      const dirOversizedAbort = path.join(rootDir, 'oversized-abort-sibling')
      const siblingInOversized = path.join(dirOversizedAbort, 'oversized', 'keep-sibling.txt')
      await mkdir(path.dirname(siblingInOversized), { recursive: true })
      await writeFile(siblingInOversized, 'do-not-delete-sibling', 'utf8')

      const oversizedAbortCtrl = new AbortController()
      let chunks = 0
      await expect(
        generateOversizedSample({
          outDir: dirOversizedAbort,
          custom: { id: 'abort-sibling', name: 'abort-sibling.bin', bytes: 8 * 1024 * 1024 },
          signal: oversizedAbortCtrl.signal,
          onProgress: () => {
            chunks += 1
            if (chunks === 2) oversizedAbortCtrl.abort()
          },
        }),
      ).rejects.toMatchObject({ name: 'AbortError' })
      await expect(stat(path.join(dirOversizedAbort, 'oversized', 'abort-sibling.bin'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(await readFile(siblingInOversized, 'utf8')).toBe('do-not-delete-sibling')

      // Case C: Mid-run abort in generateFileCorpus with allowNonEmpty: true preserves sibling keep.txt
      // AND removes created files & empty files/ dir cleanly
      const dirCorpusClean = path.join(rootDir, 'corpus-abort-clean')
      await mkdir(dirCorpusClean, { recursive: true })
      const keepClean = path.join(dirCorpusClean, 'keep.txt')
      await writeFile(keepClean, 'keep-sibling-clean', 'utf8')

      const ctrlClean = new AbortController()
      const markerPathClean = path.join(dirCorpusClean, 'files', 'valid', 'lab-note-utf8.txt')
      const promiseClean = generateFileCorpus({
        outDir: dirCorpusClean,
        allowNonEmpty: true,
        customOversized: [{ id: 'slow-abort-1', name: 'slow-abort-1.bin', bytes: 64 * 1024 * 1024 }],
        signal: ctrlClean.signal,
      })
      let sawMarkerClean = false
      for (let attempt = 0; attempt < 2000; attempt += 1) {
        try {
          await stat(markerPathClean)
          sawMarkerClean = true
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
      }
      expect(sawMarkerClean).toBe(true)
      ctrlClean.abort()
      await expect(promiseClean).rejects.toMatchObject({ name: 'AbortError' })
      expect(await readFile(keepClean, 'utf8')).toBe('keep-sibling-clean')
      await expect(stat(path.join(dirCorpusClean, 'manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(path.join(dirCorpusClean, 'files'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(dirCorpusClean)).toEqual(['keep.txt'])

      // Case D: Mid-run abort in generateFileCorpus when a foreign file appears inside files/
      // MUST NOT recursively delete files/ or the foreign file, while still rolling back this run's files/empty subdirs
      const dirCorpusForeign = path.join(rootDir, 'corpus-abort-foreign')
      await mkdir(dirCorpusForeign, { recursive: true })
      const keepForeignRoot = path.join(dirCorpusForeign, 'keep.txt')
      await writeFile(keepForeignRoot, 'keep-root-file', 'utf8')

      const ctrlForeign = new AbortController()
      const markerPathForeign = path.join(dirCorpusForeign, 'files', 'valid', 'lab-note-utf8.txt')
      const foreignInsideFiles = path.join(dirCorpusForeign, 'files', 'foreign-do-not-delete.txt')
      const promiseForeign = generateFileCorpus({
        outDir: dirCorpusForeign,
        allowNonEmpty: true,
        customOversized: [{ id: 'slow-abort-2', name: 'slow-abort-2.bin', bytes: 64 * 1024 * 1024 }],
        signal: ctrlForeign.signal,
      })
      let sawMarker = false
      for (let attempt = 0; attempt < 2000; attempt += 1) {
        try {
          await stat(markerPathForeign)
          sawMarker = true
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
      }
      expect(sawMarker).toBe(true)
      await writeFile(foreignInsideFiles, 'foreign-content-survives-rollback', 'utf8')
      ctrlForeign.abort()

      await expect(promiseForeign).rejects.toMatchObject({ name: 'AbortError' })
      expect(await readFile(keepForeignRoot, 'utf8')).toBe('keep-root-file')
      expect(await readFile(foreignInsideFiles, 'utf8')).toBe('foreign-content-survives-rollback')
      await expect(stat(markerPathForeign)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(path.join(dirCorpusForeign, 'files', 'valid'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(path.join(dirCorpusForeign, 'manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(path.join(dirCorpusForeign, 'files'))).toEqual(['foreign-do-not-delete.txt'])
    })
  }, 30_000)

  it('independently validates both lexical and realpath targets in assertSafeOutputDir (blocks temp junctions to home, repo, tmp root, and dangling links)', async () => {
    await withTempDir('eln-a14-req01-realpath-', async (rootDir) => {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      const linkToHome = path.join(rootDir, 'junction-to-home')
      const linkToRepo = path.join(rootDir, 'junction-to-repo')
      const linkToTmpRoot = path.join(rootDir, 'junction-to-tmp-root')
      const linkDangling = path.join(rootDir, 'junction-dangling')

      const createdLinks: string[] = []
      try {
        await symlink(os.homedir(), linkToHome, linkType)
        createdLinks.push(linkToHome)

        await symlink(path.join(REPO_ROOT, 'contracts'), linkToRepo, linkType)
        createdLinks.push(linkToRepo)

        await symlink(os.tmpdir(), linkToTmpRoot, linkType)
        createdLinks.push(linkToTmpRoot)

        // Points to a non-existent probe under os.homedir() — NEVER creates anything in os.homedir()
        await symlink(
          path.join(os.homedir(), '.eln-a14-nonexistent-dangling-probe-never-created'),
          linkDangling,
          linkType,
        )
        createdLinks.push(linkDangling)

        // Lexical path is strictly inside os.tmpdir(), but effective realpath escapes into os.homedir()
        expect(() => assertSafeOutputDir(linkToHome)).toThrow(/user home directory/i)
        expect(() => assertSafeOutputDir(path.join(linkToHome, 'nested-out'))).toThrow(/user home directory/i)

        // Lexical path is strictly inside os.tmpdir(), but effective realpath resolves inside repository
        expect(() => assertSafeOutputDir(linkToRepo)).toThrow(/repository directory/i)
        expect(() => assertSafeOutputDir(path.join(linkToRepo, 'nested-out'))).toThrow(/repository directory/i)

        // Lexical path is strictly inside os.tmpdir(), but effective realpath resolves to os.tmpdir() root itself
        expect(() => assertSafeOutputDir(linkToTmpRoot)).toThrow(/temp root/i)

        // Dangling junction/symlink inside os.tmpdir() MUST also be rejected
        expect(() => assertSafeOutputDir(linkDangling)).toThrow(/dangling symlink or junction/i)
        expect(() => assertSafeOutputDir(path.join(linkDangling, 'nested-out'))).toThrow(
          /dangling symlink or junction/i,
        )
      } finally {
        for (const linkPath of createdLinks) {
          await removeDirLinkSafely(linkPath)
          await expect(lstat(linkPath)).rejects.toMatchObject({ code: 'ENOENT' })
        }
      }
    })
  })

  it('verifies allowNonEmpty: true corpora cleanly while keeping <outDir>/files/ strictly closed', async () => {
    await withTempDir('eln-a14-req01-nonempty-', async (dir) => {
      const siblingFile = path.join(dir, 'unrelated-sibling.txt')
      const siblingSubDir = path.join(dir, 'unrelated-folder')
      const siblingNestedFile = path.join(siblingSubDir, 'note.txt')
      await mkdir(siblingSubDir, { recursive: true })
      await writeFile(siblingFile, 'preexisting-root-sibling\n', 'utf8')
      await writeFile(siblingNestedFile, 'preexisting-nested-sibling\n', 'utf8')

      const generated = await generateFileCorpus({ outDir: dir, allowNonEmpty: true })
      expect(generated.manifest.totalFiles).toBeGreaterThan(0)

      // Independent verification MUST succeed despite unrelated sibling entries in <outDir> root
      const verified = await verifyCorpusOnDisk(dir)
      expect(verified.ok).toBe(true)
      expect(verified.issues).toEqual([])
      expect(await readFile(siblingFile, 'utf8')).toBe('preexisting-root-sibling\n')
      expect(await readFile(siblingNestedFile, 'utf8')).toBe('preexisting-nested-sibling\n')

      // Extra undeclared file inside <outDir>/files/ MUST still fail with UNEXPECTED_FILE
      const extraFileInFiles = path.join(dir, 'files', 'sneaky-extra.txt')
      await writeFile(extraFileInFiles, 'intruder', 'utf8')
      const withExtraFile = await verifyCorpusOnDisk(dir)
      expect(withExtraFile.ok).toBe(false)
      expect(withExtraFile.issues.some((i) => i.code === 'UNEXPECTED_FILE' && i.path === 'sneaky-extra.txt')).toBe(
        true,
      )
      await unlink(extraFileInFiles)

      // Extra undeclared empty directory inside <outDir>/files/ MUST also fail with UNEXPECTED_FILE
      const extraEmptyDirInFiles = path.join(dir, 'files', 'sneaky-empty-dir')
      await mkdir(extraEmptyDirInFiles)
      const withExtraDir = await verifyCorpusOnDisk(dir)
      expect(withExtraDir.ok).toBe(false)
      expect(
        withExtraDir.issues.some((i) => i.code === 'UNEXPECTED_FILE' && i.path === 'sneaky-empty-dir'),
      ).toBe(true)
      await rmdir(extraEmptyDirInFiles)

      // Restored state passes again
      expect((await verifyCorpusOnDisk(dir)).ok).toBe(true)
    })
  })

  it('rejects externalCases k2SourcePreview mismatch (locator/device/title) with EXTERNAL_CASE_INVARIANT even after recomputing corpusDigest', async () => {
    await withTempDir('eln-a14-req01-ext-preview-', async (rootDir) => {
      const writeTamperedExternalPreview = async (
        subName: string,
        mutate: (extCase: ExternalLocatorCase) => void,
      ) => {
        const dir = path.join(rootDir, subName)
        const res = await generateFileCorpus({ outDir: dir })
        const mutated = structuredClone(res.manifest)
        const firstExt = mutated.externalCases[0]
        expect(firstExt).toBeDefined()
        expect(firstExt?.k2SourcePreview?.kind).toBe('external')
        if (firstExt) {
          mutate(firstExt)
        }
        const { corpusDigest: _oldDigest, ...withoutDigest } = mutated
        mutated.corpusDigest = sha256Hex(JSON.stringify(withoutDigest))
        await writeFile(res.manifestPath, `${JSON.stringify(mutated, null, 2)}\n`, 'utf8')
        return verifyCorpusOnDisk(dir)
      }

      // 1. Mutate k2SourcePreview.locator to another valid locator string + recompute corpusDigest
      const locatorMismatch = await writeTamperedExternalPreview('locator-mismatch', (ext) => {
        if (ext.k2SourcePreview?.kind === 'external') {
          ext.k2SourcePreview.locator = 'OTHER/1/fid'
        }
      })
      expect(locatorMismatch.ok).toBe(false)
      expect(locatorMismatch.issues.some((i) => i.code === 'EXTERNAL_CASE_INVARIANT')).toBe(true)
      expect(locatorMismatch.issues.some((i) => i.code === 'CORPUS_DIGEST_MISMATCH')).toBe(false)

      // 2. Mutate k2SourcePreview.device + recompute corpusDigest
      const deviceMismatch = await writeTamperedExternalPreview('device-mismatch', (ext) => {
        if (ext.k2SourcePreview?.kind === 'external') {
          ext.k2SourcePreview.device = 'Spoofed Workstation B'
        }
      })
      expect(deviceMismatch.ok).toBe(false)
      expect(deviceMismatch.issues.some((i) => i.code === 'EXTERNAL_CASE_INVARIANT')).toBe(true)
      expect(deviceMismatch.issues.some((i) => i.code === 'CORPUS_DIGEST_MISMATCH')).toBe(false)

      // 3. Mutate k2SourcePreview.title + recompute corpusDigest
      const titleMismatch = await writeTamperedExternalPreview('title-mismatch', (ext) => {
        if (ext.k2SourcePreview?.kind === 'external') {
          ext.k2SourcePreview.title = 'Spoofed Title'
        }
      })
      expect(titleMismatch.ok).toBe(false)
      expect(titleMismatch.issues.some((i) => i.code === 'EXTERNAL_CASE_INVARIANT')).toBe(true)
      expect(titleMismatch.issues.some((i) => i.code === 'CORPUS_DIGEST_MISMATCH')).toBe(false)
    })
  })
})

describe('7. REQ-A14-02 regressions: pinned handle identity, directory identity, lightweight write parity, and PSModulePath isolation', () => {
  it('Probe 1: preserves file overwritten inside onProgress when callback throws or returns without throwing, while still rolling back unmodified partial files', async () => {
    await withTempDir('eln-a14-req02-probe1-', async (rootDir) => {
      // 1a. Exact Codex REQ-A14-02 repro ①: writeFileSync(file, "keep-me") + throw Error("stop")
      const dir1a = path.join(rootDir, 'overwrite-and-throw')
      const expectedFile1a = path.join(dir1a, 'oversized', 'tiny.bin')
      await expect(
        generateOversizedSample({
          outDir: dir1a,
          custom: { id: 'tiny-probe1a', name: 'tiny.bin', bytes: 32 },
          onProgress: () => {
            writeFileSync(expectedFile1a, 'keep-me', 'utf8')
            throw new Error('stop')
          },
        }),
      ).rejects.toThrow('stop')
      expect(await readFile(expectedFile1a, 'utf8')).toBe('keep-me')

      // 1b. Same-size (32 B) same-tick overwrite inside onProgress + throw Error("stop")
      const dir1b = path.join(rootDir, 'same-size-overwrite-throw')
      const expectedFile1b = path.join(dir1b, 'oversized', 'tiny.bin')
      const foreign32 = 'KEEP_ME_EXACT_32_BYTE_PAYLOAD_!!'
      expect(Buffer.byteLength(foreign32, 'utf8')).toBe(32)
      await expect(
        generateOversizedSample({
          outDir: dir1b,
          custom: { id: 'tiny-probe1b', name: 'tiny.bin', bytes: 32 },
          onProgress: () => {
            writeFileSync(expectedFile1b, foreign32, 'utf8')
            throw new Error('stop')
          },
        }),
      ).rejects.toThrow('stop')
      expect(await readFile(expectedFile1b, 'utf8')).toBe(foreign32)

      // 1c. Overwrite inside onProgress WITHOUT throwing -> subsequent cleanup() MUST still preserve file
      const dir1c = path.join(rootDir, 'overwrite-no-throw')
      const expectedFile1c = path.join(dir1c, 'oversized', 'tiny.bin')
      const sample1c = await generateOversizedSample({
        outDir: dir1c,
        custom: { id: 'tiny-probe1c', name: 'tiny.bin', bytes: 32 },
        onProgress: () => {
          writeFileSync(expectedFile1c, 'keep-me-no-throw', 'utf8')
        },
      })
      await sample1c.cleanup()
      expect(await readFile(expectedFile1c, 'utf8')).toBe('keep-me-no-throw')

      // 1d. Control: onProgress throws WITHOUT modifying the file -> partial file & newly created dir ARE rolled back
      const dir1d = path.join(rootDir, 'unmodified-throw')
      const expectedFile1d = path.join(dir1d, 'oversized', 'tiny.bin')
      await expect(
        generateOversizedSample({
          outDir: dir1d,
          custom: { id: 'tiny-probe1d', name: 'tiny.bin', bytes: 32 },
          onProgress: () => {
            throw new Error('stop-clean')
          },
        }),
      ).rejects.toThrow('stop-clean')
      await expect(stat(expectedFile1d)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(dir1d)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  it('Probe 2: never re-claims a renamed+copied same-content replacement created inside onProgress (on cleanup or throw)', async () => {
    await withTempDir('eln-a14-req02-probe2-', async (rootDir) => {
      // 2a. Exact Codex REQ-A14-02 repro ②: renameSync(file, other) + copyFileSync(other, file) -> succeeds -> cleanup preserves copy
      const dir2a = path.join(rootDir, 'rename-copy-cleanup')
      const expectedFile2a = path.join(dir2a, 'oversized', 'tiny.bin')
      const otherFile2a = path.join(dir2a, 'oversized', 'other.bin')
      const sample2a = await generateOversizedSample({
        outDir: dir2a,
        custom: { id: 'tiny-probe2a', name: 'tiny.bin', bytes: 32 },
        onProgress: () => {
          renameSync(expectedFile2a, otherFile2a)
          copyFileSync(otherFile2a, expectedFile2a)
        },
      })
      expect(sample2a.absolutePath).toBe(expectedFile2a)
      await sample2a.cleanup()

      const copyBuf2a = await readFile(expectedFile2a)
      const otherBuf2a = await readFile(otherFile2a)
      expect(copyBuf2a.byteLength).toBe(32)
      expect(otherBuf2a.byteLength).toBe(32)
      expect(copyBuf2a.equals(otherBuf2a)).toBe(true)

      // 2b. Same renameSync + copyFileSync inside onProgress followed by throw -> catch MUST preserve later copy & original
      const dir2b = path.join(rootDir, 'rename-copy-throw')
      const expectedFile2b = path.join(dir2b, 'oversized', 'tiny.bin')
      const otherFile2b = path.join(dir2b, 'oversized', 'other.bin')
      await expect(
        generateOversizedSample({
          outDir: dir2b,
          custom: { id: 'tiny-probe2b', name: 'tiny.bin', bytes: 32 },
          onProgress: () => {
            renameSync(expectedFile2b, otherFile2b)
            copyFileSync(otherFile2b, expectedFile2b)
            throw new Error('stop-after-swap')
          },
        }),
      ).rejects.toThrow('stop-after-swap')

      expect((await stat(expectedFile2b)).size).toBe(32)
      expect((await stat(otherFile2b)).size).toBe(32)
    })
  })

  it('Probe 3: preserves newly created empty directories when an owned directory is renamed and recreated at the same path before cleanup()', async () => {
    await withTempDir('eln-a14-req02-probe3-', async (rootDir) => {
      // 3a. Exact Codex REQ-A14-02 repro ③: rename oversized/ -> mkdirSync new empty oversized/ -> cleanup()
      const dir3a = path.join(rootDir, 'rename-oversized-dir')
      await mkdir(dir3a, { recursive: true })
      const sample3a = await generateOversizedSample({
        outDir: dir3a,
        custom: { id: 'tiny-probe3a', name: 'tiny.bin', bytes: 32 },
      })
      const oversizedDir3a = path.join(dir3a, 'oversized')
      const renamedDir3a = path.join(dir3a, 'oversized-renamed')
      renameSync(oversizedDir3a, renamedDir3a)
      mkdirSync(oversizedDir3a)

      await sample3a.cleanup()

      expect((await stat(oversizedDir3a)).isDirectory()).toBe(true)
      expect(await readdir(oversizedDir3a)).toEqual([])
      expect((await stat(path.join(renamedDir3a, 'tiny.bin'))).size).toBe(32)

      // 3b. Same directory-identity protection when outDir itself was created by generateOversizedSample and swapped
      const dir3b = path.join(rootDir, 'rename-outdir')
      const renamedOut3b = path.join(rootDir, 'rename-outdir-old')
      const sample3b = await generateOversizedSample({
        outDir: dir3b,
        custom: { id: 'tiny-probe3b', name: 'tiny.bin', bytes: 32 },
      })
      renameSync(dir3b, renamedOut3b)
      mkdirSync(dir3b)

      await sample3b.cleanup()

      expect((await stat(dir3b)).isDirectory()).toBe(true)
      expect(await readdir(dir3b)).toEqual([])
      expect((await stat(path.join(renamedOut3b, 'oversized', 'tiny.bin'))).size).toBe(32)
    })
  })

  it('Probe 4: lightweight corpus writes and rollback verify pinned file & directory identities (preserving overwritten files, later copies, and recreated empty subdirs)', async () => {
    await withTempDir('eln-a14-req02-probe4-', async (rootDir) => {
      const outDir = path.join(rootDir, 'corpus-pinned-rollback')
      await mkdir(outDir, { recursive: true })
      const keepSibling = path.join(outDir, 'keep.txt')
      await writeFile(keepSibling, 'preexisting-sibling', 'utf8')

      const controller = new AbortController()
      const markerAfterValid = path.join(outDir, 'files', 'boundaries', 'name-1.bin')
      const notePath = path.join(outDir, 'files', 'valid', 'lab-note-utf8.txt')
      const csvPath = path.join(outDir, 'files', 'valid', 'table-sample.csv')
      const csvMovedPath = path.join(outDir, 'table-sample-moved.csv')
      const emptySubDir = path.join(outDir, 'files', 'empty')
      const emptyRenamedDir = path.join(outDir, 'empty-renamed')

      const promise = generateFileCorpus({
        outDir,
        allowNonEmpty: true,
        customOversized: [{ id: 'slow-probe4', name: 'slow-probe4.bin', bytes: 64 * 1024 * 1024 }],
        signal: controller.signal,
      })

      let sawMarker = false
      for (let attempt = 0; attempt < 2000; attempt += 1) {
        try {
          await stat(markerAfterValid)
          sawMarker = true
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
      }
      expect(sawMarker).toBe(true)

      // Attack A: Overwrite a lightweight file in-place with an exact same-byte-length foreign payload
      const origNoteBuf = await readFile(notePath)
      const sameLengthForeignNote = Buffer.alloc(origNoteBuf.byteLength, 0x58)
      expect(sameLengthForeignNote.equals(origNoteBuf)).toBe(false)
      writeFileSync(notePath, sameLengthForeignNote)

      // Attack B: Rename a lightweight file and copy identical bytes back to the original path (new inode!)
      renameSync(csvPath, csvMovedPath)
      copyFileSync(csvMovedPath, csvPath)

      // Attack C: Rename a newly created lightweight subdir and create a brand-new empty dir at the same path
      renameSync(emptySubDir, emptyRenamedDir)
      mkdirSync(emptySubDir)

      controller.abort()
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' })

      // Untouched lightweight files & untouched empty dirs created by this run WERE rolled back cleanly
      await expect(stat(path.join(outDir, 'files', 'valid', 'binary-all-bytes.bin'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await expect(stat(path.join(outDir, 'files', 'corrupted', 'truncated.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await expect(stat(path.join(outDir, 'files', 'corrupted'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(path.join(outDir, 'manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' })

      // All three non-owned targets + pre-existing root sibling MUST survive rollback intact
      expect((await readFile(notePath)).equals(sameLengthForeignNote)).toBe(true)
      expect((await readFile(csvPath)).equals(await readFile(csvMovedPath))).toBe(true)
      expect((await stat(emptySubDir)).isDirectory()).toBe(true)
      expect(await readdir(emptySubDir)).toEqual([])
      expect((await stat(path.join(emptyRenamedDir, 'zero.bin'))).size).toBe(0)
      expect(await readFile(keepSibling, 'utf8')).toBe('preexisting-sibling')
    })
  }, 30_000)

  it('Probe 5: isolates powershell.exe PSModulePath from polluted pwsh 7 environment so independent OS SHA-256 verification still succeeds', async () => {
    await withTempDir('eln-a14-req02-probe5-', async (dir) => {
      const samplePath = path.join(dir, 'ps-module-isolation-check.bin')
      const payload = Buffer.from('REQ-A14-02-PSModulePath-isolation-verification\n', 'utf8')
      await writeFile(samplePath, payload)
      const expectedHash = sha256Hex(payload)

      const savedEntries = Object.entries(process.env).filter(
        ([key]) => key.toLowerCase() === 'psmodulepath',
      )

      try {
        for (const [key] of savedEntries) {
          delete process.env[key]
        }
        process.env.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules;C:\\nonexistent-pwsh7'

        if (process.platform === 'win32') {
          const isolatedEnv = buildIsolatedPowerShell51Env()
          const psKeys = Object.keys(isolatedEnv).filter((k) => k.toLowerCase() === 'psmodulepath')
          expect(psKeys).toEqual(['PSModulePath'])
          const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
          expect(isolatedEnv.PSModulePath).toBe(
            path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
          )
          expect(isolatedEnv.PSModulePath).not.toContain('PowerShell\\7')
        }

        const [osHash] = computeOsSha256Batch([samplePath])
        expect(osHash).toBe(expectedHash)
      } finally {
        for (const key of Object.keys(process.env)) {
          if (key.toLowerCase() === 'psmodulepath') {
            delete process.env[key]
          }
        }
        for (const [key, value] of savedEntries) {
          if (value !== undefined) {
            process.env[key] = value
          }
        }
      }
    })
  }, 20_000)
})
