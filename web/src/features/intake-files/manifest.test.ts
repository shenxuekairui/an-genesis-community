import { createHash } from 'node:crypto'
import Ajv from 'ajv'
import { describe, expect, test } from 'vitest'
import { createSource } from '../../../../contracts/core.ts'
import { exampleSession, exampleSources } from '../../../../contracts/examples.ts'
import {
  buildExternalSource,
  buildIntakeManifest,
  EMPTY_SHA256,
  FALLBACK_MEDIA_TYPE,
  MAX_LOCATOR_LENGTH,
  MAX_NAME_LENGTH,
  Sha256Hasher,
  sha256Blob,
  sha256Bytes,
  toCreateSources,
  type BlobLikeFile,
} from './index.ts'

const ajv = new Ajv({ allErrors: true })
const validateCreateSource = ajv.compile(createSource)

function makeFile(name: string, content: Uint8Array | string, type = 'text/plain'): BlobLikeFile {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
  return {
    name,
    size: bytes.byteLength,
    type,
    slice(start = 0, end = bytes.byteLength) {
      const sliceBytes = bytes.slice(start, end)
      return {
        async arrayBuffer() {
          return sliceBytes.buffer.slice(sliceBytes.byteOffset, sliceBytes.byteOffset + sliceBytes.byteLength)
        },
      }
    },
  }
}

function nodeSha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('sha256Bytes & sha256Blob', () => {
  test('matches NIST vectors, contracts/examples.ts ("abc"), and node:crypto across block boundaries', async () => {
    expect(sha256Bytes(new Uint8Array(0))).toBe(EMPTY_SHA256)
    expect(sha256Bytes(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )

    // Test exact 64-byte block boundaries and scientific UTF-8 text
    for (const length of [0, 1, 55, 56, 63, 64, 65, 127, 128, 129, 2048, 4099]) {
      const buf = new Uint8Array(length)
      for (let i = 0; i < length; i += 1) buf[i] = (i * 31 + 17) & 0xff
      expect(sha256Bytes(buf)).toBe(nodeSha256(buf))
      const streamed = await sha256Blob(makeFile(`len-${length}.bin`, buf), { chunkBytes: 1024 })
      expect(streamed.sha256).toBe(nodeSha256(buf))
      expect(streamed.bytesRead).toBe(length)
    }

    const scientific = 'B 组电位 −1.40 V vs. Ag/AgCl · 100 μM · α-Fe₂O₃ 🧪'
    expect(sha256Bytes(new TextEncoder().encode(scientific))).toBe(nodeSha256(scientific))
  })
})

describe('buildIntakeManifest & K2 compliance', () => {
  test('matches K2 managed example ("demo.txt" / "abc") and passes contracts/core.ts schema validation', async () => {
    const k2ManagedExample = exampleSources.find((item) => item.kind === 'managed')
    expect(k2ManagedExample?.kind).toBe('managed')
    const fixedId =
      k2ManagedExample?.kind === 'managed'
        ? k2ManagedExample.files[0]?.localFileId
        : undefined
    expect(fixedId).toBeTruthy()

    const manifest = await buildIntakeManifest(
      [{ kind: 'managed', file: makeFile('demo.txt', 'abc', 'text/plain'), localFileId: fixedId }],
      exampleSession,
    )

    expect(manifest.serverVerificationRequired).toBe(true)
    expect(manifest.crossAccountDedupPerformed).toBe(false)
    expect(manifest.managedCount).toBe(1)

    const plan = toCreateSources(manifest)
    expect(plan.blockedPositions).toEqual([])
    expect(plan.managed).toEqual(k2ManagedExample)
    expect(validateCreateSource(plan.managed)).toBe(true)
  })

  test('preserves multi-page order for same filename with different content and never auto-merges identical digests', async () => {
    const fileA = makeFile('page.jpg', 'first-page-bytes', 'image/jpeg')
    const fileB = makeFile('page.jpg', 'second-page-bytes-different', 'image/jpeg')
    const fileC = makeFile('copy.jpg', 'first-page-bytes', 'image/jpeg')

    const manifest = await buildIntakeManifest(
      [
        { kind: 'managed', file: fileA },
        { kind: 'managed', file: fileB },
        { kind: 'managed', file: fileC },
      ],
      exampleSession,
    )

    expect(manifest.slots).toHaveLength(3)
    const [s0, s1, s2] = manifest.slots
    expect(s0?.kind).toBe('managed')
    expect(s1?.kind).toBe('managed')
    expect(s2?.kind).toBe('managed')
    if (s0?.kind !== 'managed' || s1?.kind !== 'managed' || s2?.kind !== 'managed') return

    expect([s0.position, s1.position, s2.position]).toEqual([0, 1, 2])
    expect(new Set([s0.localFileId, s1.localFileId, s2.localFileId]).size).toBe(3)

    // Same filename, different content: both kept, distinct sha256, flagged as same-name only
    expect(s0.sha256).not.toBe(s1.sha256)
    expect(s0.duplicateNamePositions).toEqual([1])
    expect(s1.duplicateNamePositions).toEqual([0])
    expect(s1.duplicateDigestPositions).toEqual([])

    // Same content in same batch: flagged as batch-local duplicate, NOT dropped or merged
    expect(s0.sha256).toBe(s2.sha256)
    expect(s0.duplicateDigestPositions).toEqual([2])
    expect(s2.duplicateDigestPositions).toEqual([0])
    expect(manifest.hasBatchDuplicates).toBe(true)

    const plan = toCreateSources(manifest)
    expect(plan.managed?.files).toHaveLength(3)
    expect(validateCreateSource(plan.managed)).toBe(true)
  })

  test('handles zero-byte files and empty mediaType honestly without blocking K2 schema', async () => {
    const emptyFile = makeFile('empty.fid', new Uint8Array(0), '')
    const manifest = await buildIntakeManifest([{ kind: 'managed', file: emptyFile }], exampleSession)

    const slot = manifest.slots[0]
    expect(slot?.kind).toBe('managed')
    if (slot?.kind !== 'managed') return

    expect(slot.bytes).toBe(0)
    expect(slot.zeroByte).toBe(true)
    expect(slot.sha256).toBe(EMPTY_SHA256)
    expect(slot.mediaType).toBe(FALLBACK_MEDIA_TYPE)
    expect(slot.mediaTypeInferred).toBe(true)
    expect(slot.issues.some((i) => i.code === 'ZERO_BYTE_FILE' && i.severity === 'warning')).toBe(true)
    expect(slot.readyForManagedUpload).toBe(true)

    const plan = toCreateSources(manifest)
    expect(validateCreateSource(plan.managed)).toBe(true)
  })

  test('enforces prompt threshold vs hard limit without reading bytes of over-hard-limit files', async () => {
    let oversizedReadCalls = 0
    const oversizedFile: BlobLikeFile = {
      name: 'huge.raw',
      size: 2048,
      type: 'application/octet-stream',
      slice() {
        oversizedReadCalls += 1
        throw new Error('Must not read bytes for file exceeding maxFileBytes')
      },
    }
    const promptedFile = makeFile('medium.bin', new Uint8Array(600), 'application/octet-stream')
    const smallFile = makeFile('small.txt', 'ok', 'text/plain')

    const manifest = await buildIntakeManifest(
      [
        { kind: 'managed', file: smallFile },
        { kind: 'managed', file: promptedFile },
        { kind: 'managed', file: oversizedFile },
      ],
      { promptBytes: 500, maxFileBytes: 1000 },
    )

    expect(oversizedReadCalls).toBe(0)
    expect(manifest.hasPromptThresholdExceeded).toBe(true)
    expect(manifest.hasHardLimitExceeded).toBe(true)

    const [s0, s1, s2] = manifest.slots
    expect(s0?.kind === 'managed' && s0.limitStatus).toBe('within_limit')
    expect(s1?.kind === 'managed' && s1.limitStatus).toBe('over_prompt_threshold')
    expect(s2?.kind === 'managed' && s2.limitStatus).toBe('over_hard_limit')
    expect(s2?.kind === 'managed' && s2.sha256).toBeNull()

    const unconfirmedPlan = toCreateSources(manifest, { allowPromptedFiles: false })
    expect(unconfirmedPlan.managed?.files).toHaveLength(1)
    expect(unconfirmedPlan.awaitingPromptConfirmationPositions).toEqual([1])
    expect(unconfirmedPlan.blockedPositions).toEqual([2])

    const confirmedPlan = toCreateSources(manifest, { allowPromptedFiles: true })
    expect(confirmedPlan.managed?.files).toHaveLength(2)
    expect(confirmedPlan.blockedPositions).toEqual([2])
    expect(validateCreateSource(confirmedPlan.managed)).toBe(true)
  })

  test('cancels cleanly mid-file via AbortSignal and stops reading remaining chunks', async () => {
    const controller = new AbortController()
    let sliceCount = 0
    const slowFile: BlobLikeFile = {
      name: 'multi-chunk.bin',
      size: 4096,
      type: 'application/octet-stream',
      slice(start = 0, end = 4096) {
        sliceCount += 1
        const len = end - start
        return {
          async arrayBuffer() {
            if (sliceCount === 2) {
              controller.abort()
            }
            return new Uint8Array(len).buffer
          },
        }
      },
    }

    await expect(
      buildIntakeManifest(
        [{ kind: 'managed', file: slowFile }],
        exampleSession,
        { signal: controller.signal, chunkBytes: 1024 },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })

    expect(sliceCount).toBe(2)
  })

  test('external location registration performs zero byte reads and rejects >4096 locator without truncating', async () => {
    // Even if a caller accidentally attaches a hostile file-like property, external path never reads it
    let touched = false
    const externalEntry = {
      kind: 'external' as const,
      locator: 'NMR_L18/1/fid',
      device: 'Bruker-400',
    }
    Object.defineProperty(externalEntry, 'file', {
      enumerable: false,
      get() {
        touched = true
        throw new Error('External location must never access file bytes')
      },
    })

    const tooLongLocator = 'a'.repeat(MAX_LOCATOR_LENGTH + 1)
    const manifest = await buildIntakeManifest(
      [
        externalEntry,
        { kind: 'external', locator: tooLongLocator },
      ],
      exampleSession,
    )

    expect(touched).toBe(false)
    expect(manifest.externalCount).toBe(2)

    const [e0, e1] = manifest.slots
    expect(e0?.kind === 'external' && e0.bytesRead === 0 && e0.readyForExternalCreate).toBe(true)
    expect(e1?.kind === 'external' && e1.bytesRead === 0 && e1.readyForExternalCreate).toBe(false)
    expect(e1?.kind === 'external' && e1.locator.length).toBe(MAX_LOCATOR_LENGTH + 1)
    expect(e1?.kind === 'external' && e1.issues[0]?.code).toBe('LOCATOR_TOO_LONG')

    const plan = toCreateSources(manifest)
    expect(plan.externals).toEqual([
      { kind: 'external', locator: 'NMR_L18/1/fid', device: 'Bruker-400' },
    ])
    expect(validateCreateSource(plan.externals[0])).toBe(true)
    expect(plan.blockedPositions).toEqual([1])

    // Direct helper matches K2 external example
    const k2External = exampleSources.find((item) => item.kind === 'external')
    const built = buildExternalSource({ locator: 'NMR_L18/1/fid' })
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.source).toEqual(k2External)
      expect(validateCreateSource(built.source)).toBe(true)
    }
  })

  test('covers misaligned chunks, non-zero byteOffset, post-finalize error, and chunkBytes validation', async () => {
    const raw = new Uint8Array(500)
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 13 + 7) & 0xff

    // Non-zero byteOffset subarray + prime chunk size 13
    const padded = new Uint8Array(530)
    padded.set(raw, 17)
    const sliceView = padded.subarray(17, 517)

    const hasher = new Sha256Hasher()
    for (let pos = 0; pos < sliceView.length; pos += 13) {
      hasher.update(sliceView.subarray(pos, Math.min(sliceView.length, pos + 13)))
    }
    expect(hasher.digestHex()).toBe(nodeSha256(raw))
    expect(() => hasher.update(new Uint8Array([1]))).toThrow()
    expect(() => hasher.digestHex()).toThrow()

    const streamed = await sha256Blob(makeFile('prime.bin', raw), { chunkBytes: 13 })
    expect(streamed.sha256).toBe(nodeSha256(raw))

    await expect(sha256Blob(makeFile('x.bin', 'x'), { chunkBytes: Number.NaN })).rejects.toThrow(RangeError)
    await expect(sha256Blob(makeFile('x.bin', 'x'), { chunkBytes: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError)
    await expect(sha256Blob(makeFile('x.bin', 'x'), { chunkBytes: 0 })).rejects.toThrow(RangeError)
  })

  test('validates exact boundary equality, whitespace names, invalid ids/limits, and batch isolation', async () => {
    // Exact boundary: bytes === promptBytes stays within_limit; +1 triggers over_prompt_threshold
    // bytes === maxFileBytes stays over_prompt_threshold; +1 triggers over_hard_limit
    const limits = { promptBytes: 10, maxFileBytes: 20, maxBatchFiles: 2, maxBatchBytes: 30 }
    const manifest = await buildIntakeManifest(
      [
        { kind: 'managed', file: makeFile('at-prompt.bin', new Uint8Array(10)) },
        { kind: 'managed', file: makeFile('at-max.bin', new Uint8Array(20)) },
        { kind: 'managed', file: makeFile('over-max.bin', new Uint8Array(21)) },
      ],
      limits,
    )
    expect(manifest.batchIssues).toEqual([])
    const [s0, s1, s2] = manifest.slots
    expect(s0?.kind === 'managed' && s0.limitStatus).toBe('within_limit')
    expect(s1?.kind === 'managed' && s1.limitStatus).toBe('over_prompt_threshold')
    expect(s2?.kind === 'managed' && s2.limitStatus).toBe('over_hard_limit')

    // Valid title preserves exact whitespace; whitespace-only or >255 code points throws RangeError
    const plan = toCreateSources(manifest, { allowPromptedFiles: true, title: '  合成批次  ' })
    expect(plan.managed?.title).toBe('  合成批次  ')
    expect(plan.managed?.files).toHaveLength(2)
    expect(validateCreateSource(plan.managed)).toBe(true)
    expect(() => toCreateSources(manifest, { title: '   ' })).toThrow(RangeError)
    expect(() => toCreateSources(manifest, { title: 'x'.repeat(MAX_NAME_LENGTH + 1) })).toThrow(RangeError)

    // Whitespace filename, >255 filename, invalid UUID, duplicate UUID, control-char mediaType
    const dupId = '00000000-0000-4000-a000-000000000099'
    const badManifest = await buildIntakeManifest(
      [
        { kind: 'managed', file: makeFile('   ', 'a', 'text/plain\r\n') },
        { kind: 'managed', file: makeFile('x'.repeat(MAX_NAME_LENGTH + 1), 'b') },
        { kind: 'managed', file: makeFile('ok1.txt', 'c'), localFileId: 'not-a-uuid' },
        { kind: 'managed', file: makeFile('ok2.txt', 'd'), localFileId: dupId },
        { kind: 'managed', file: makeFile('ok3.txt', 'e'), localFileId: dupId },
      ],
      exampleSession,
    )
    expect(badManifest.slots[0]?.kind === 'managed' && badManifest.slots[0].mediaType).toBe(FALLBACK_MEDIA_TYPE)
    expect(badManifest.slots[0]?.kind === 'managed' && badManifest.slots[0].issues.some((i) => i.code === 'INVALID_FILE_NAME')).toBe(true)
    expect(badManifest.slots[1]?.kind === 'managed' && badManifest.slots[1].issues.some((i) => i.code === 'INVALID_FILE_NAME')).toBe(true)
    expect(badManifest.slots[2]?.kind === 'managed' && badManifest.slots[2].issues.some((i) => i.code === 'INVALID_LOCAL_FILE_ID')).toBe(true)
    expect(badManifest.slots[3]?.kind === 'managed' && badManifest.slots[3].readyForManagedUpload).toBe(true)
    expect(badManifest.slots[4]?.kind === 'managed' && badManifest.slots[4].issues.some((i) => i.code === 'DUPLICATE_LOCAL_FILE_ID')).toBe(true)

    // Exact 4096-char locator succeeds; invalid limits throw RangeError
    expect(buildExternalSource({ locator: 'a'.repeat(MAX_LOCATOR_LENGTH) }).ok).toBe(true)
    await expect(buildIntakeManifest([], { promptBytes: -1, maxFileBytes: 10 })).rejects.toThrow(RangeError)
    await expect(buildIntakeManifest([], { promptBytes: 0, maxFileBytes: 10, maxBatchFiles: Number.NaN })).rejects.toThrow(RangeError)
    await expect(buildIntakeManifest([], { promptBytes: 0, maxFileBytes: 10, maxBatchBytes: -1 })).rejects.toThrow(RangeError)

    // Abort inside final onProgress callback still rejects with AbortError
    const controller = new AbortController()
    await expect(
      buildIntakeManifest(
        [{ kind: 'managed', file: makeFile('zero.bin', new Uint8Array(0)) }],
        exampleSession,
        {
          signal: controller.signal,
          onProgress: () => controller.abort(),
        },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  test('REQ-A10-01: preserves intentional locator whitespace, counts Unicode code points, and rejects NUL / lone surrogates without altering bytes', async () => {
    // 1. Leading/trailing intentional whitespace preserved verbatim (only trim to check empty)
    const spacedLocator = '  NMR_L18/run 1  '
    const spacedDevice = '  Bruker 400  '
    const spacedTitle = '  外链记录  '
    const spaced = buildExternalSource({
      locator: spacedLocator,
      device: spacedDevice,
      title: spacedTitle,
    })
    expect(spaced.ok).toBe(true)
    if (spaced.ok) {
      expect(spaced.source.locator).toBe(spacedLocator)
      expect(spaced.source.device).toBe(spacedDevice)
      expect(spaced.source.title).toBe(spacedTitle)
      expect(validateCreateSource(spaced.source)).toBe(true)
    }

    // 2. Unicode code point counting: 4096 astral emoji (8192 UTF-16 units) valid; 4097 invalid
    const emoji4096 = '🧪'.repeat(MAX_LOCATOR_LENGTH)
    expect(emoji4096.length).toBe(MAX_LOCATOR_LENGTH * 2)
    const okEmoji = buildExternalSource({ locator: emoji4096 })
    expect(okEmoji.ok).toBe(true)
    if (okEmoji.ok) {
      expect(okEmoji.source.locator).toBe(emoji4096)
      expect(validateCreateSource(okEmoji.source)).toBe(true)
    }
    const overEmoji = buildExternalSource({ locator: `${emoji4096}🧪` })
    expect(overEmoji.ok).toBe(false)
    if (!overEmoji.ok) {
      expect(overEmoji.issues.some((i) => i.code === 'LOCATOR_TOO_LONG')).toBe(true)
    }

    // 255 astral emoji valid for file.name, device, and title; 256 rejected
    const emoji255 = '🧪'.repeat(MAX_NAME_LENGTH)
    const emoji256 = `${emoji255}🧪`
    expect(buildExternalSource({ locator: 'ok/path', device: emoji255, title: emoji255 }).ok).toBe(true)
    expect(buildExternalSource({ locator: 'ok/path', device: emoji256 }).ok).toBe(false)
    expect(buildExternalSource({ locator: 'ok/path', title: emoji256 }).ok).toBe(false)

    const nodeFile255 = new File(['abc'], emoji255, { type: 'text/plain' })
    const nodeFile256 = new File(['abc'], emoji256, { type: 'text/plain' })
    const emojiManifest = await buildIntakeManifest(
      [
        { kind: 'managed', file: nodeFile255 },
        { kind: 'managed', file: nodeFile256 },
      ],
      exampleSession,
    )
    expect(emojiManifest.slots[0]?.kind === 'managed' && emojiManifest.slots[0].readyForManagedUpload).toBe(true)
    expect(emojiManifest.slots[1]?.kind === 'managed' && emojiManifest.slots[1].readyForManagedUpload).toBe(false)
    const emojiPlan = toCreateSources(emojiManifest, { title: emoji255 })
    expect(emojiPlan.managed?.files).toHaveLength(1)
    expect(emojiPlan.managed?.files[0]?.name).toBe(emoji255)
    expect(validateCreateSource(emojiPlan.managed)).toBe(true)
    expect(() => toCreateSources(emojiManifest, { title: emoji256 })).toThrow(RangeError)

    // 3. Reject U+0000 (NUL) and lone UTF-16 surrogates in File name, locator, device, title
    //    without altering original bytes/locator or triggering external reads
    let externalTouched = false
    const nulExternal = { kind: 'external' as const, locator: 'NMR\u0000fid' }
    Object.defineProperty(nulExternal, 'file', {
      enumerable: false,
      get() {
        externalTouched = true
        throw new Error('Must not read external file')
      },
    })

    const nulFile = new File(['abc'], 'bad\u0000name.txt', { type: 'text/plain' })
    // WebIDL USVString in `new File()` replaces lone surrogates with U+FFFD before reaching us;
    // test lone surrogates via BlobLikeFile (and external locators/device/title) so raw JS strings are also guarded.
    const loneHighFile = makeFile('bad\ud800name.txt', 'abc', 'text/plain')
    const loneLowFile = makeFile('bad\udc00name.txt', 'abc', 'text/plain')
    const validFile = new File(['abc'], 'good.txt', { type: 'text/plain' })

    const badUnicodeManifest = await buildIntakeManifest(
      [
        { kind: 'managed', file: nulFile },
        { kind: 'managed', file: loneHighFile },
        { kind: 'managed', file: loneLowFile },
        nulExternal,
        { kind: 'external', locator: 'path/\ud800/fid' },
        { kind: 'external', locator: 'path/\udc00/fid' },
        { kind: 'external', locator: 'ok/path', device: 'dev\u0000a' },
        { kind: 'external', locator: 'ok/path', title: 'title\ud800' },
        { kind: 'managed', file: validFile },
      ],
      exampleSession,
    )

    expect(externalTouched).toBe(false)
    // Original file bytes and raw names/locators are preserved untouched
    expect(new Uint8Array(await nulFile.arrayBuffer())).toEqual(new TextEncoder().encode('abc'))
    expect(badUnicodeManifest.slots[0]?.kind === 'managed' && badUnicodeManifest.slots[0].name).toBe('bad\u0000name.txt')
    expect(badUnicodeManifest.slots[3]?.kind === 'external' && badUnicodeManifest.slots[3].locator).toBe('NMR\u0000fid')

    const plan = toCreateSources(badUnicodeManifest)
    // Only slot 8 (validFile) enters managed; all 8 bad NUL/lone-surrogate entries are blocked!
    expect(plan.managed?.files).toHaveLength(1)
    expect(plan.managed?.files[0]?.name).toBe('good.txt')
    expect(plan.externals).toEqual([])
    expect(plan.blockedPositions).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(validateCreateSource(plan.managed)).toBe(true)

    expect(() => toCreateSources(badUnicodeManifest, { title: 'bad\u0000title' })).toThrow(RangeError)
    expect(() => toCreateSources(badUnicodeManifest, { title: 'bad\ud800title' })).toThrow(RangeError)
  })
})
