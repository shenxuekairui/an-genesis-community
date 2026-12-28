import { createHash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { Ajv } from 'ajv'
import { createSource } from '../../../../contracts/core.ts'
import { exampleSession, exampleSources } from '../../../../contracts/examples.ts'
import type * as IntakeFilesModule from '../../../../web/src/features/intake-files/index.ts'

type IntakeFilesApi = typeof IntakeFilesModule

const INTAKE_FILES_MODULE_PATH = '/src/features/intake-files/index.ts'
const DEMO_ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const EXPECTED_EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const ajv = new Ajv({ allErrors: true })
const validateCreateSource = ajv.compile(createSource)

test.describe('A10 browser intake-files manifest and SHA-256 guarantees', () => {
  test('computes known bytes and multi-kilobyte UTF-8 browser File digests with crypto.subtle parity', async ({
    page,
  }) => {
    const k2ManagedExample = exampleSources.find((item) => item.kind === 'managed')
    expect(k2ManagedExample?.kind).toBe('managed')
    if (k2ManagedExample?.kind !== 'managed') {
      throw new Error('Expected K2 managed example in contracts/examples.ts')
    }
    const exampleLocalFileId = k2ManagedExample.files[0]?.localFileId
    if (!exampleLocalFileId) {
      throw new Error('Expected localFileId in K2 managed example')
    }

    const scientificLine =
      '实验记录 E-018：B 组电位 −1.40 V vs. Ag/AgCl，苹果酸 pH 2.5，100 μM α-Fe₂O₃ 催化剂，含气泡观察 🧪。\n'
    const scientificText = scientificLine.repeat(60)
    const expectedScientificSha256 = createHash('sha256')
      .update(scientificText, 'utf8')
      .digest('hex')
    const expectedScientificBytes = Buffer.byteLength(scientificText, 'utf8')
    expect(expectedScientificBytes).toBeGreaterThan(4096)

    await page.goto('/')

    const result = await page.evaluate(
      async ({ modulePath, fixedLocalFileId, scientificContent, limits }) => {
        const moduleUrl = new URL(modulePath, window.location.origin).href
        const mod = (await import(moduleUrl)) as IntakeFilesApi

        const subtleAvailable =
          typeof globalThis.crypto?.subtle?.digest === 'function'
        if (!subtleAvailable) {
          throw new Error('Expected browser crypto.subtle.digest to be available on 127.0.0.1')
        }

        const subtleSha256Hex = async (file: File): Promise<string> => {
          const digestBuffer = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
          return Array.from(new Uint8Array(digestBuffer), (b) =>
            b.toString(16).padStart(2, '0'),
          ).join('')
        }

        const demoFile = new File(['abc'], 'demo.txt', { type: 'text/plain' })
        const scientificFile = new File([scientificContent], 'scientific-notes.txt', {
          type: 'text/plain;charset=utf-8',
        })

        const [demoSubtleSha256, scientificSubtleSha256] = await Promise.all([
          subtleSha256Hex(demoFile),
          subtleSha256Hex(scientificFile),
        ])

        const manifest = await mod.buildIntakeManifest(
          [
            { kind: 'managed', file: demoFile, localFileId: fixedLocalFileId },
            { kind: 'managed', file: scientificFile },
          ],
          limits,
          { chunkBytes: 1024 },
        )
        const plan = mod.toCreateSources(manifest)

        return {
          isSecureContext: window.isSecureContext,
          demoIsFile: demoFile instanceof File,
          scientificIsFile: scientificFile instanceof File,
          demoSubtleSha256,
          scientificSubtleSha256,
          manifest,
          plan,
        }
      },
      {
        modulePath: INTAKE_FILES_MODULE_PATH,
        fixedLocalFileId: exampleLocalFileId,
        scientificContent: scientificText,
        limits: {
          promptBytes: exampleSession.promptBytes,
          maxFileBytes: exampleSession.maxFileBytes,
        },
      },
    )

    expect(result.isSecureContext).toBe(true)
    expect(result.demoIsFile).toBe(true)
    expect(result.scientificIsFile).toBe(true)
    expect(result.demoSubtleSha256).toBe(DEMO_ABC_SHA256)
    expect(result.scientificSubtleSha256).toBe(expectedScientificSha256)

    expect(result.manifest.managedCount).toBe(2)
    expect(result.manifest.externalCount).toBe(0)
    expect(result.manifest.serverVerificationRequired).toBe(true)
    expect(result.manifest.crossAccountDedupPerformed).toBe(false)
    expect(result.manifest.slots).toHaveLength(2)

    const demoSlot = result.manifest.slots[0]
    const scientificSlot = result.manifest.slots[1]
    if (demoSlot?.kind !== 'managed' || scientificSlot?.kind !== 'managed') {
      throw new Error('Expected two managed slots in manifest')
    }

    expect(demoSlot.position).toBe(0)
    expect(demoSlot.localFileId).toBe(exampleLocalFileId)
    expect(demoSlot.name).toBe('demo.txt')
    expect(demoSlot.bytes).toBe(3)
    expect(demoSlot.mediaType).toBe('text/plain')
    expect(demoSlot.mediaTypeInferred).toBe(false)
    expect(demoSlot.sha256).toBe(DEMO_ABC_SHA256)
    expect(demoSlot.sha256).toBe(result.demoSubtleSha256)
    expect(demoSlot.readyForManagedUpload).toBe(true)

    expect(scientificSlot.position).toBe(1)
    expect(scientificSlot.localFileId).toMatch(UUID_V4_PATTERN)
    expect(scientificSlot.name).toBe('scientific-notes.txt')
    expect(scientificSlot.bytes).toBe(expectedScientificBytes)
    expect(scientificSlot.sha256).toBe(expectedScientificSha256)
    expect(scientificSlot.sha256).toBe(result.scientificSubtleSha256)
    expect(scientificSlot.readyForManagedUpload).toBe(true)

    expect(result.plan.blockedPositions).toEqual([])
    expect(result.plan.awaitingPromptConfirmationPositions).toEqual([])
    expect(result.plan.managed?.files).toHaveLength(2)
    expect(result.plan.managed?.files[0]).toEqual(k2ManagedExample.files[0])
    expect(validateCreateSource(result.plan.managed)).toBe(true)
  })

  test('preserves multi-page same filename with different content and batch-local identical digest without auto-merging', async ({
    page,
  }) => {
    await page.goto('/')

    const result = await page.evaluate(
      async ({ modulePath, limits }) => {
        const moduleUrl = new URL(modulePath, window.location.origin).href
        const mod = (await import(moduleUrl)) as IntakeFilesApi

        const subtleSha256Hex = async (file: File): Promise<string> => {
          const digestBuffer = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
          return Array.from(new Uint8Array(digestBuffer), (b) =>
            b.toString(16).padStart(2, '0'),
          ).join('')
        }

        const pageOneBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x04])
        const pageTwoBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x09, 0x08, 0x07, 0x06, 0x05])

        const slot0File = new File([pageOneBytes], 'page.jpg', { type: 'image/jpeg' })
        const slot1File = new File([pageTwoBytes], 'page.jpg', { type: 'image/jpeg' })
        const slot2File = new File([pageOneBytes], 'dup.jpg', { type: 'image/jpeg' })

        const subtleDigests = await Promise.all([
          subtleSha256Hex(slot0File),
          subtleSha256Hex(slot1File),
          subtleSha256Hex(slot2File),
        ])

        const manifest = await mod.buildIntakeManifest(
          [
            { kind: 'managed', file: slot0File },
            { kind: 'managed', file: slot1File },
            { kind: 'managed', file: slot2File },
          ],
          limits,
        )
        const plan = mod.toCreateSources(manifest)
        const validIds = manifest.slots.map((slot) =>
          slot.kind === 'managed' ? mod.isValidLocalFileId(slot.localFileId) : false,
        )

        return { subtleDigests, manifest, plan, validIds }
      },
      {
        modulePath: INTAKE_FILES_MODULE_PATH,
        limits: {
          promptBytes: exampleSession.promptBytes,
          maxFileBytes: exampleSession.maxFileBytes,
        },
      },
    )

    expect(result.manifest.slots).toHaveLength(3)
    expect(result.manifest.managedCount).toBe(3)
    expect(result.manifest.hasBatchDuplicates).toBe(true)
    expect(result.manifest.crossAccountDedupPerformed).toBe(false)
    expect(result.manifest.serverVerificationRequired).toBe(true)
    expect(result.validIds).toEqual([true, true, true])

    const s0 = result.manifest.slots[0]
    const s1 = result.manifest.slots[1]
    const s2 = result.manifest.slots[2]
    if (s0?.kind !== 'managed' || s1?.kind !== 'managed' || s2?.kind !== 'managed') {
      throw new Error('Expected three managed slots in manifest')
    }

    expect([s0.position, s1.position, s2.position]).toEqual([0, 1, 2])
    expect([s0.name, s1.name, s2.name]).toEqual(['page.jpg', 'page.jpg', 'dup.jpg'])

    const ids = [s0.localFileId, s1.localFileId, s2.localFileId]
    for (const id of ids) {
      expect(id).toMatch(UUID_V4_PATTERN)
    }
    expect(new Set(ids).size).toBe(3)

    expect(s0.sha256).toBe(result.subtleDigests[0])
    expect(s1.sha256).toBe(result.subtleDigests[1])
    expect(s2.sha256).toBe(result.subtleDigests[2])
    expect(s0.sha256).not.toBe(s1.sha256)
    expect(s0.sha256).toBe(s2.sha256)

    expect(s0.duplicateNamePositions).toEqual([1])
    expect(s1.duplicateNamePositions).toEqual([0])
    expect(s2.duplicateNamePositions).toEqual([])

    expect(s0.duplicateDigestPositions).toEqual([2])
    expect(s1.duplicateDigestPositions).toEqual([])
    expect(s2.duplicateDigestPositions).toEqual([0])

    expect(result.plan.blockedPositions).toEqual([])
    expect(result.plan.awaitingPromptConfirmationPositions).toEqual([])
    expect(result.plan.managed?.files).toHaveLength(3)
    expect(result.plan.managed?.files.map((f) => f.localFileId)).toEqual(ids)
    expect(result.plan.managed?.files.map((f) => f.name)).toEqual([
      'page.jpg',
      'page.jpg',
      'dup.jpg',
    ])
    expect(result.plan.managed?.files.map((f) => f.sha256)).toEqual([
      s0.sha256,
      s1.sha256,
      s2.sha256,
    ])
    expect(validateCreateSource(result.plan.managed)).toBe(true)
  })

  test('handles zero-byte real browser File honestly with EMPTY_SHA256 and fallback mediaType', async ({
    page,
  }) => {
    await page.goto('/')

    const result = await page.evaluate(
      async ({ modulePath, limits }) => {
        const moduleUrl = new URL(modulePath, window.location.origin).href
        const mod = (await import(moduleUrl)) as IntakeFilesApi

        const emptyFile = new File([], 'empty.bin')
        const subtleBuffer = await crypto.subtle.digest('SHA-256', await emptyFile.arrayBuffer())
        const subtleSha256 = Array.from(new Uint8Array(subtleBuffer), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('')

        const manifest = await mod.buildIntakeManifest(
          [{ kind: 'managed', file: emptyFile }],
          limits,
        )
        const plan = mod.toCreateSources(manifest)

        return {
          rawSize: emptyFile.size,
          rawType: emptyFile.type,
          emptyConstant: mod.EMPTY_SHA256,
          fallbackMediaType: mod.FALLBACK_MEDIA_TYPE,
          subtleSha256,
          manifest,
          plan,
        }
      },
      {
        modulePath: INTAKE_FILES_MODULE_PATH,
        limits: {
          promptBytes: exampleSession.promptBytes,
          maxFileBytes: exampleSession.maxFileBytes,
        },
      },
    )

    expect(result.rawSize).toBe(0)
    expect(result.rawType).toBe('')
    expect(result.emptyConstant).toBe(EXPECTED_EMPTY_SHA256)
    expect(result.subtleSha256).toBe(EXPECTED_EMPTY_SHA256)
    expect(result.fallbackMediaType).toBe('application/octet-stream')

    const slot = result.manifest.slots[0]
    if (slot?.kind !== 'managed') {
      throw new Error('Expected managed slot for empty.bin')
    }

    expect(slot.name).toBe('empty.bin')
    expect(slot.bytes).toBe(0)
    expect(slot.sha256).toBe(EXPECTED_EMPTY_SHA256)
    expect(slot.zeroByte).toBe(true)
    expect(slot.mediaType).toBe('application/octet-stream')
    expect(slot.mediaTypeInferred).toBe(true)
    expect(slot.readyForManagedUpload).toBe(true)
    expect(
      slot.issues.some((issue) => issue.code === 'ZERO_BYTE_FILE' && issue.severity === 'warning'),
    ).toBe(true)
    expect(slot.issues.some((issue) => issue.severity === 'error')).toBe(false)

    expect(result.plan.blockedPositions).toEqual([])
    expect(result.plan.managed?.files).toHaveLength(1)
    expect(result.plan.managed?.files[0]).toMatchObject({
      name: 'empty.bin',
      bytes: 0,
      sha256: EXPECTED_EMPTY_SHA256,
      mediaType: 'application/octet-stream',
    })
    expect(validateCreateSource(result.plan.managed)).toBe(true)
  })

  test('cancels mid-stream via AbortController on first progress callback and stops reading remaining bytes', async ({
    page,
  }) => {
    await page.goto('/')

    const result = await page.evaluate(
      async ({ modulePath, limits }) => {
        const moduleUrl = new URL(modulePath, window.location.origin).href
        const mod = (await import(moduleUrl)) as IntakeFilesApi

        const totalBytes = 8192
        const chunkBytes = 1024
        const payload = new Uint8Array(totalBytes)
        for (let i = 0; i < totalBytes; i += 1) {
          payload[i] = (i * 29 + 7) & 0xff
        }

        const file = new File([payload], 'multi-chunk-8k.bin', {
          type: 'application/octet-stream',
        })
        const originalSlice = file.slice.bind(file)
        let sliceCalls = 0
        file.slice = (start?: number, end?: number, contentType?: string): Blob => {
          sliceCalls += 1
          return originalSlice(start, end, contentType)
        }

        const controller = new AbortController()
        const progressEvents: IntakeFilesModule.IntakeProgress[] = []

        let rejected = false
        let errorName: string | null = null
        let isDomException = false

        try {
          await mod.buildIntakeManifest([{ kind: 'managed', file }], limits, {
            chunkBytes,
            signal: controller.signal,
            onProgress(progress) {
              progressEvents.push(progress)
              if (progressEvents.length === 1) {
                controller.abort()
              }
            },
          })
        } catch (error: unknown) {
          rejected = true
          if (error instanceof Error) {
            errorName = error.name
          }
          isDomException = error instanceof DOMException
        }

        // Also verify pre-aborted signal performs zero slice calls.
        let preAbortedSliceCalls = 0
        const preAbortedFile = new File([payload], 'pre-aborted.bin', {
          type: 'application/octet-stream',
        })
        const originalPreSlice = preAbortedFile.slice.bind(preAbortedFile)
        preAbortedFile.slice = (start?: number, end?: number, contentType?: string): Blob => {
          preAbortedSliceCalls += 1
          return originalPreSlice(start, end, contentType)
        }

        let preAbortedErrorName: string | null = null
        try {
          await mod.buildIntakeManifest([{ kind: 'managed', file: preAbortedFile }], limits, {
            chunkBytes,
            signal: controller.signal,
          })
        } catch (error: unknown) {
          if (error instanceof Error) {
            preAbortedErrorName = error.name
          }
        }

        return {
          totalBytes,
          isRealFile: file instanceof File,
          rejected,
          errorName,
          isDomException,
          sliceCalls,
          progressEvents,
          preAbortedSliceCalls,
          preAbortedErrorName,
        }
      },
      {
        modulePath: INTAKE_FILES_MODULE_PATH,
        limits: {
          promptBytes: exampleSession.promptBytes,
          maxFileBytes: exampleSession.maxFileBytes,
        },
      },
    )

    expect(result.isRealFile).toBe(true)
    expect(result.rejected).toBe(true)
    expect(result.errorName).toBe('AbortError')
    expect(result.isDomException).toBe(true)
    expect(result.sliceCalls).toBe(1)
    expect(result.progressEvents).toEqual([
      {
        slotIndex: 0,
        totalSlots: 1,
        slotBytesRead: 1024,
        slotTotalBytes: 8192,
      },
    ])
    const maxBytesRead = result.progressEvents[0]?.slotBytesRead ?? 0
    expect(maxBytesRead).toBeLessThan(result.totalBytes)

    expect(result.preAbortedErrorName).toBe('AbortError')
    expect(result.preAbortedSliceCalls).toBe(0)
  })

  test('enforces 25 MiB prompt threshold, 100 MiB hard limit with zero reads, and scaled real File boundaries', async ({
    page,
  }) => {
    const promptBytes = 25 * 1024 * 1024
    const maxFileBytes = 100 * 1024 * 1024
    const zeroMiBChunk = Buffer.alloc(1024 * 1024)
    const promptPlusOneHasher = createHash('sha256')
    for (let i = 0; i < 25; i += 1) {
      promptPlusOneHasher.update(zeroMiBChunk)
    }
    promptPlusOneHasher.update(Buffer.alloc(1))
    const expectedPromptPlusOneSha256 = promptPlusOneHasher.digest('hex')

    await page.goto('/')

    const result = await page.evaluate(
      async ({ modulePath, prodPromptBytes, prodMaxFileBytes }) => {
        const moduleUrl = new URL(modulePath, window.location.origin).href
        const mod = (await import(moduleUrl)) as IntakeFilesApi

        // 1. Production 25 MiB / 100 MiB boundaries using lightweight virtual BlobLikeFile objects.
        const reusableOneMiB = new Uint8Array(1024 * 1024)
        const promptPlusOneSize = prodPromptBytes + 1
        const virtualOverPrompt: IntakeFilesModule.BlobLikeFile = {
          name: 'spectrum-25mib-plus-1.raw',
          size: promptPlusOneSize,
          type: 'application/octet-stream',
          slice(start = 0, end = promptPlusOneSize) {
            const len = end - start
            return {
              async arrayBuffer() {
                if (len === reusableOneMiB.byteLength) {
                  return reusableOneMiB.buffer
                }
                return reusableOneMiB.buffer.slice(0, len)
              },
            }
          },
        }

        let prodHardLimitSliceCalls = 0
        const virtualOverHardLimit: IntakeFilesModule.BlobLikeFile = {
          name: 'microscopy-100mib-plus-1.tif',
          size: prodMaxFileBytes + 1,
          type: 'image/tiff',
          slice() {
            prodHardLimitSliceCalls += 1
            throw new Error('Must never slice or read bytes for file over 100 MiB hard limit')
          },
        }

        const prodManifest = await mod.buildIntakeManifest(
          [
            { kind: 'managed', file: virtualOverPrompt },
            { kind: 'managed', file: virtualOverHardLimit },
          ],
          { promptBytes: prodPromptBytes, maxFileBytes: prodMaxFileBytes },
        )
        const prodPlanUnconfirmed = mod.toCreateSources(prodManifest, {
          allowPromptedFiles: false,
        })
        const prodPlanConfirmed = mod.toCreateSources(prodManifest, {
          allowPromptedFiles: true,
        })

        // 2. Real browser File objects around scaled limits { promptBytes: 1024, maxFileBytes: 2048 }.
        const subtleSha256Hex = async (file: File): Promise<string> => {
          const digestBuffer = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
          return Array.from(new Uint8Array(digestBuffer), (b) =>
            b.toString(16).padStart(2, '0'),
          ).join('')
        }

        const atPromptFile = new File([new Uint8Array(1024).fill(0x11)], 'at-prompt.bin', {
          type: 'application/octet-stream',
        })
        const overPromptFile = new File([new Uint8Array(1025).fill(0x22)], 'over-prompt.bin', {
          type: 'application/octet-stream',
        })
        const atHardFile = new File([new Uint8Array(2048).fill(0x33)], 'at-hard.bin', {
          type: 'application/octet-stream',
        })
        const overHardFile = new File([new Uint8Array(2049).fill(0x44)], 'over-hard.bin', {
          type: 'application/octet-stream',
        })

        let scaledHardLimitSliceCalls = 0
        overHardFile.slice = (): Blob => {
          scaledHardLimitSliceCalls += 1
          throw new Error('Must never slice or read bytes for scaled over-hard-limit File')
        }

        const [atPromptSubtle, overPromptSubtle, atHardSubtle] = await Promise.all([
          subtleSha256Hex(atPromptFile),
          subtleSha256Hex(overPromptFile),
          subtleSha256Hex(atHardFile),
        ])

        const scaledManifest = await mod.buildIntakeManifest(
          [
            { kind: 'managed', file: atPromptFile },
            { kind: 'managed', file: overPromptFile },
            { kind: 'managed', file: atHardFile },
            { kind: 'managed', file: overHardFile },
          ],
          { promptBytes: 1024, maxFileBytes: 2048 },
        )
        const scaledPlanUnconfirmed = mod.toCreateSources(scaledManifest, {
          allowPromptedFiles: false,
        })
        const scaledPlanConfirmed = mod.toCreateSources(scaledManifest, {
          allowPromptedFiles: true,
        })

        return {
          defaultPromptBytes: mod.DEFAULT_PROMPT_BYTES,
          defaultMaxFileBytes: mod.DEFAULT_MAX_FILE_BYTES,
          prodHardLimitSliceCalls,
          prodManifest,
          prodPlanUnconfirmed,
          prodPlanConfirmed,
          scaledHardLimitSliceCalls,
          scaledSubtleDigests: [atPromptSubtle, overPromptSubtle, atHardSubtle] as const,
          scaledManifest,
          scaledPlanUnconfirmed,
          scaledPlanConfirmed,
        }
      },
      {
        modulePath: INTAKE_FILES_MODULE_PATH,
        prodPromptBytes: promptBytes,
        prodMaxFileBytes: maxFileBytes,
      },
    )

    expect(result.defaultPromptBytes).toBe(promptBytes)
    expect(result.defaultMaxFileBytes).toBe(maxFileBytes)
    expect(result.prodHardLimitSliceCalls).toBe(0)
    expect(result.prodManifest.hasPromptThresholdExceeded).toBe(true)
    expect(result.prodManifest.hasHardLimitExceeded).toBe(true)

    const prodOverPrompt = result.prodManifest.slots[0]
    const prodOverHard = result.prodManifest.slots[1]
    if (prodOverPrompt?.kind !== 'managed' || prodOverHard?.kind !== 'managed') {
      throw new Error('Expected two managed slots for production boundary check')
    }

    expect(prodOverPrompt.bytes).toBe(promptBytes + 1)
    expect(prodOverPrompt.limitStatus).toBe('over_prompt_threshold')
    expect(prodOverPrompt.sha256).toBe(expectedPromptPlusOneSha256)
    expect(prodOverPrompt.readyForManagedUpload).toBe(true)
    expect(
      prodOverPrompt.issues.some(
        (issue) => issue.code === 'OVER_PROMPT_THRESHOLD' && issue.severity === 'warning',
      ),
    ).toBe(true)

    expect(prodOverHard.bytes).toBe(maxFileBytes + 1)
    expect(prodOverHard.limitStatus).toBe('over_hard_limit')
    expect(prodOverHard.sha256).toBeNull()
    expect(prodOverHard.readyForManagedUpload).toBe(false)
    expect(
      prodOverHard.issues.some(
        (issue) => issue.code === 'OVER_HARD_LIMIT' && issue.severity === 'error',
      ),
    ).toBe(true)

    expect(result.prodPlanUnconfirmed.managed).toBeNull()
    expect(result.prodPlanUnconfirmed.awaitingPromptConfirmationPositions).toEqual([0])
    expect(result.prodPlanUnconfirmed.blockedPositions).toEqual([1])

    expect(result.prodPlanConfirmed.managed?.files).toHaveLength(1)
    expect(result.prodPlanConfirmed.managed?.files[0]?.name).toBe('spectrum-25mib-plus-1.raw')
    expect(result.prodPlanConfirmed.awaitingPromptConfirmationPositions).toEqual([])
    expect(result.prodPlanConfirmed.blockedPositions).toEqual([1])
    expect(validateCreateSource(result.prodPlanConfirmed.managed)).toBe(true)

    // Verify scaled real browser File boundaries { promptBytes: 1024, maxFileBytes: 2048 }.
    expect(result.scaledHardLimitSliceCalls).toBe(0)
    expect(result.scaledManifest.hasPromptThresholdExceeded).toBe(true)
    expect(result.scaledManifest.hasHardLimitExceeded).toBe(true)

    const scaled0 = result.scaledManifest.slots[0]
    const scaled1 = result.scaledManifest.slots[1]
    const scaled2 = result.scaledManifest.slots[2]
    const scaled3 = result.scaledManifest.slots[3]
    if (
      scaled0?.kind !== 'managed' ||
      scaled1?.kind !== 'managed' ||
      scaled2?.kind !== 'managed' ||
      scaled3?.kind !== 'managed'
    ) {
      throw new Error('Expected four managed slots for scaled real File boundary check')
    }

    expect(scaled0.limitStatus).toBe('within_limit')
    expect(scaled0.sha256).toBe(result.scaledSubtleDigests[0])
    expect(scaled0.readyForManagedUpload).toBe(true)

    expect(scaled1.limitStatus).toBe('over_prompt_threshold')
    expect(scaled1.sha256).toBe(result.scaledSubtleDigests[1])
    expect(scaled1.readyForManagedUpload).toBe(true)

    expect(scaled2.limitStatus).toBe('over_prompt_threshold')
    expect(scaled2.sha256).toBe(result.scaledSubtleDigests[2])
    expect(scaled2.readyForManagedUpload).toBe(true)

    expect(scaled3.limitStatus).toBe('over_hard_limit')
    expect(scaled3.sha256).toBeNull()
    expect(scaled3.readyForManagedUpload).toBe(false)

    expect(result.scaledPlanUnconfirmed.managed?.files.map((f) => f.name)).toEqual([
      'at-prompt.bin',
    ])
    expect(result.scaledPlanUnconfirmed.awaitingPromptConfirmationPositions).toEqual([1, 2])
    expect(result.scaledPlanUnconfirmed.blockedPositions).toEqual([3])
    expect(validateCreateSource(result.scaledPlanUnconfirmed.managed)).toBe(true)

    expect(result.scaledPlanConfirmed.managed?.files.map((f) => f.name)).toEqual([
      'at-prompt.bin',
      'over-prompt.bin',
      'at-hard.bin',
    ])
    expect(result.scaledPlanConfirmed.awaitingPromptConfirmationPositions).toEqual([])
    expect(result.scaledPlanConfirmed.blockedPositions).toEqual([3])
    expect(validateCreateSource(result.scaledPlanConfirmed.managed)).toBe(true)
  })

  test('registers external location with zero byte reads and rejects >4096 locator without truncation', async ({
    page,
  }) => {
    const k2ExternalExample = exampleSources.find((item) => item.kind === 'external')
    expect(k2ExternalExample?.kind).toBe('external')
    if (k2ExternalExample?.kind !== 'external') {
      throw new Error('Expected K2 external example in contracts/examples.ts')
    }

    await page.goto('/')

    const result = await page.evaluate(
      async ({ modulePath, limits }) => {
        const moduleUrl = new URL(modulePath, window.location.origin).href
        const mod = (await import(moduleUrl)) as IntakeFilesApi

        let hostileFileAccessed = false
        const validExternal: IntakeFilesModule.ExternalIntakeInput = {
          kind: 'external',
          locator: 'NMR_L18/1/fid',
        }
        Object.defineProperty(validExternal, 'file', {
          enumerable: false,
          get() {
            hostileFileAccessed = true
            throw new Error('External location registration must never access file bytes')
          },
        })

        const maxValidLocator = 'd'.repeat(mod.MAX_LOCATOR_LENGTH)
        const overLimitLocator = 'x'.repeat(mod.MAX_LOCATOR_LENGTH + 1)

        const progressEvents: IntakeFilesModule.IntakeProgress[] = []
        const manifest = await mod.buildIntakeManifest(
          [
            validExternal,
            { kind: 'external', locator: maxValidLocator },
            { kind: 'external', locator: overLimitLocator },
          ],
          limits,
          {
            onProgress(progress) {
              progressEvents.push(progress)
            },
          },
        )
        const plan = mod.toCreateSources(manifest)
        const directValid = mod.buildExternalSource({ locator: 'NMR_L18/1/fid' })
        const directTooLong = mod.buildExternalSource({ locator: overLimitLocator })

        return {
          maxLocatorLength: mod.MAX_LOCATOR_LENGTH,
          hostileFileAccessed,
          progressEvents,
          manifest,
          plan,
          directValid,
          directTooLong,
        }
      },
      {
        modulePath: INTAKE_FILES_MODULE_PATH,
        limits: {
          promptBytes: exampleSession.promptBytes,
          maxFileBytes: exampleSession.maxFileBytes,
        },
      },
    )

    expect(result.maxLocatorLength).toBe(4096)
    expect(result.hostileFileAccessed).toBe(false)
    expect(result.manifest.managedCount).toBe(0)
    expect(result.manifest.externalCount).toBe(3)
    expect(result.manifest.totalManagedBytes).toBe(0)
    expect(result.progressEvents).toEqual([
      { slotIndex: 0, totalSlots: 3, slotBytesRead: 0, slotTotalBytes: 0 },
      { slotIndex: 1, totalSlots: 3, slotBytesRead: 0, slotTotalBytes: 0 },
      { slotIndex: 2, totalSlots: 3, slotBytesRead: 0, slotTotalBytes: 0 },
    ])

    const e0 = result.manifest.slots[0]
    const e1 = result.manifest.slots[1]
    const e2 = result.manifest.slots[2]
    if (e0?.kind !== 'external' || e1?.kind !== 'external' || e2?.kind !== 'external') {
      throw new Error('Expected three external slots in manifest')
    }

    expect(e0.locator).toBe('NMR_L18/1/fid')
    expect(e0.bytesRead).toBe(0)
    expect(e0.issues).toEqual([])
    expect(e0.readyForExternalCreate).toBe(true)

    expect(e1.locator.length).toBe(4096)
    expect(e1.bytesRead).toBe(0)
    expect(e1.issues).toEqual([])
    expect(e1.readyForExternalCreate).toBe(true)

    expect(e2.locator.length).toBe(4097)
    expect(e2.bytesRead).toBe(0)
    expect(e2.readyForExternalCreate).toBe(false)
    expect(
      e2.issues.some((issue) => issue.code === 'LOCATOR_TOO_LONG' && issue.severity === 'error'),
    ).toBe(true)

    expect(result.plan.managed).toBeNull()
    expect(result.plan.blockedPositions).toEqual([2])
    expect(result.plan.awaitingPromptConfirmationPositions).toEqual([])
    expect(result.plan.externals).toHaveLength(2)
    expect(result.plan.externals[0]).toEqual(k2ExternalExample)
    expect(result.plan.externals[1]).toEqual({
      kind: 'external',
      locator: 'd'.repeat(4096),
    })
    for (const externalSource of result.plan.externals) {
      expect(validateCreateSource(externalSource)).toBe(true)
    }

    expect(result.directValid).toEqual({
      ok: true,
      source: k2ExternalExample,
    })
    expect(result.directTooLong.ok).toBe(false)
    if (!result.directTooLong.ok) {
      expect(
        result.directTooLong.issues.some(
          (issue) => issue.code === 'LOCATOR_TOO_LONG' && issue.severity === 'error',
        ),
      ).toBe(true)
    }
  })

  test('REQ-A10-01: preserves intentional locator whitespace, counts Unicode code points, and rejects NUL / lone surrogates in browser', async ({
    page,
  }) => {
    await page.goto('/')

    const result = await page.evaluate(async (modulePath) => {
      const mod = (await import(new URL(modulePath, window.location.origin).href)) as IntakeFilesApi
      const spacedLocator = '  NMR_L18/run 1  '
      const emoji4096 = '🧪'.repeat(4096)
      const emoji4097 = `${emoji4096}🧪`
      const nulFile = new File(['abc'], 'bad\u0000.txt', { type: 'text/plain' })
      const rawSurrogateBytes = new TextEncoder().encode('abc')
      const surrogateFile = {
        name: 'bad\ud800.txt',
        size: rawSurrogateBytes.byteLength,
        type: 'text/plain',
        slice(start = 0, end = rawSurrogateBytes.byteLength) {
          const part = rawSurrogateBytes.slice(start, end)
          return { async arrayBuffer() { return part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) } }
        },
      }
      const okEmojiFile = new File(['abc'], '🧪'.repeat(255), { type: 'text/plain' })

      const manifest = await mod.buildIntakeManifest(
        [
          { kind: 'external', locator: spacedLocator },
          { kind: 'external', locator: emoji4096 },
          { kind: 'external', locator: emoji4097 },
          { kind: 'external', locator: 'NMR\u0000fid' },
          { kind: 'external', locator: 'NMR\ud800fid' },
          { kind: 'managed', file: nulFile },
          { kind: 'managed', file: surrogateFile },
          { kind: 'managed', file: okEmojiFile },
        ],
        { promptBytes: 26214400, maxFileBytes: 104857600 },
      )
      const plan = mod.toCreateSources(manifest)
      return { manifest, plan }
    }, INTAKE_FILES_MODULE_PATH)

    expect(result.plan.externals).toEqual([
      { kind: 'external', locator: '  NMR_L18/run 1  ' },
      { kind: 'external', locator: '🧪'.repeat(4096) },
    ])
    for (const ext of result.plan.externals) {
      expect(validateCreateSource(ext)).toBe(true)
    }
    expect(result.plan.managed?.files).toHaveLength(1)
    expect(result.plan.managed?.files[0]?.name).toBe('🧪'.repeat(255))
    expect(validateCreateSource(result.plan.managed)).toBe(true)
    expect(result.plan.blockedPositions).toEqual([2, 3, 4, 5, 6])
  })
})
