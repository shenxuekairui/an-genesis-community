import { createHash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  buildAc06TwoProjectsScript,
  buildDeviceCriteriaBundle,
  buildGoldenAc06Observation,
  buildGoldenDeviceObservation,
  buildGoldenPrd91Observation,
  buildGoldenShortestObservation,
  buildOfflineExpectationManifest,
  buildPrd91Corpus,
  buildShortestFirstPathScript,
  DEFAULT_G02_SEED,
  evaluateDeviceObservation,
  evaluatePathObservation,
  evaluatePrd91Observation,
  FORBIDDEN_AI_PATH_MARKERS,
  G02_MANIFEST_FORMAT,
  validatePngStructure,
  type OfflineExpectationManifest,
  type SyntheticMediaAsset,
} from '../../../scenarios/a/index.ts'

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
])

const EXPECTED_SIX_PNG_FILENAMES: readonly string[] = [
  'notebook-shortest-p1.png',
  'notebook-ac06-two-projects.png',
  'prd91-s2-page34.png',
  'notebook-ac34-page1.png',
  'notebook-ac34-page2.png',
  'notebook-ac34-page3.png',
]

const FORBIDDEN_MANIFEST_KEY_PATTERN =
  /(secret|token|password|passwd|cookie|apiKey|bearer|authorization|deviceSerial|imei|privateKey)/i

const FORBIDDEN_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._-]{8,}/i,
  /\bsk-[A-Za-z0-9]{16,}/,
  /\bghp_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:password|token|cookie|deviceSerial|imei)\s*[:=]/i,
  /^\d{15}$/,
]

function nodeSha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function collectSixSyntheticPngs(seed: string = DEFAULT_G02_SEED): readonly SyntheticMediaAsset[] {
  const shortest = buildShortestFirstPathScript(seed)
  const ac06 = buildAc06TwoProjectsScript(seed)
  const prd91 = buildPrd91Corpus(seed)
  const device = buildDeviceCriteriaBundle(seed)

  const candidates: readonly SyntheticMediaAsset[] = [
    ...shortest.mediaAssets.filter((asset) => asset.kind === 'png'),
    ...ac06.mediaAssets.filter((asset) => asset.kind === 'png'),
    ...prd91.mediaAssets.filter((asset) => asset.kind === 'png'),
    ...device.ac34.notebookPages,
  ]

  return candidates
}

function collectAllSuiteSyntheticMedia(
  seed: string = DEFAULT_G02_SEED,
): readonly SyntheticMediaAsset[] {
  const shortest = buildShortestFirstPathScript(seed)
  const ac06 = buildAc06TwoProjectsScript(seed)
  const prd91 = buildPrd91Corpus(seed)
  const device = buildDeviceCriteriaBundle(seed)

  return [
    ...shortest.mediaAssets,
    ...ac06.mediaAssets,
    ...prd91.mediaAssets,
    ...device.ac34.notebookPages,
    device.ac34.accompanyingNote,
  ]
}

function assertLoopbackAndNoAiUrl(rawUrl: string): string | null {
  const lower = rawUrl.toLowerCase()
  for (const marker of FORBIDDEN_AI_PATH_MARKERS) {
    expect(lower, `Forbidden AI marker "${marker}" found in request URL: ${rawUrl}`).not.toContain(
      marker.toLowerCase(),
    )
  }

  const parsed = new URL(rawUrl)
  if (
    parsed.protocol === 'http:' ||
    parsed.protocol === 'https:' ||
    parsed.protocol === 'ws:' ||
    parsed.protocol === 'wss:'
  ) {
    const hostname = parsed.hostname.toLowerCase()
    expect(
      LOOPBACK_HOSTS.has(hostname),
      `Non-loopback network request detected: ${rawUrl} (host=${hostname})`,
    ).toBe(true)
    return hostname
  }

  if (parsed.protocol === 'blob:') {
    expect(parsed.origin, `Unexpected opaque blob origin: ${rawUrl}`).not.toBe('null')
    const originHost = new URL(parsed.origin).hostname.toLowerCase()
    expect(
      LOOPBACK_HOSTS.has(originHost),
      `Non-loopback blob URL origin detected: ${rawUrl}`,
    ).toBe(true)
    return originHost
  }

  expect(parsed.protocol, `Unexpected request protocol: ${rawUrl}`).toBe('data:')
  return null
}

function assertManifestFreeOfSecrets(manifest: OfflineExpectationManifest): void {
  const walk = (value: unknown, path: string): void => {
    if (path === 'device.ac34ForbiddenReportFields') {
      return
    }
    if (typeof value === 'string') {
      for (const pattern of FORBIDDEN_SECRET_VALUE_PATTERNS) {
        expect(
          pattern.test(value),
          `Manifest value at ${path} matched forbidden secret/serial pattern ${String(pattern)}: "${value}"`,
        ).toBe(false)
      }
      return
    }
    if (value === null || typeof value !== 'object') {
      return
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        walk(value[i], `${path}[${i}]`)
      }
      return
    }
    for (const [key, nested] of Object.entries(value)) {
      const nextPath = path.length > 0 ? `${path}.${key}` : key
      expect(
        FORBIDDEN_MANIFEST_KEY_PATTERN.test(key),
        `Manifest contains forbidden secret/serial key at ${nextPath}`,
      ).toBe(false)
      walk(nested, nextPath)
    }
  }

  walk(manifest, '')
}

test.describe('G02 Microsoft Edge browser verification for Stage A synthetic media and expectations', () => {
  test('decodes all 6 G02 synthetic PNGs in Edge and verifies canvas pixels, teal header, and uniqueness', async ({
    page,
  }) => {
    const pngAssets = collectSixSyntheticPngs(DEFAULT_G02_SEED)
    expect(pngAssets).toHaveLength(6)
    expect(pngAssets.map((asset) => asset.filename)).toEqual(EXPECTED_SIX_PNG_FILENAMES)

    for (const asset of pngAssets) {
      expect(asset.width).toBeGreaterThan(0)
      expect(asset.height).toBeGreaterThan(0)
      const structure = validatePngStructure(asset.content)
      expect(structure.ok, `Node PNG validation failed for ${asset.filename}`).toBe(true)
      if (structure.ok) {
        expect(structure.width).toBe(asset.width)
        expect(structure.height).toBe(asset.height)
      }
    }

    const serializedPngs = pngAssets.map((asset) => ({
      assetId: asset.assetId,
      filename: asset.filename,
      expectedWidth: asset.width ?? 0,
      expectedHeight: asset.height ?? 0,
      bytes: Array.from(asset.content),
    }))

    await page.goto('/')

    const decoded = await page.evaluate(async (entries) => {
      if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
        throw new Error('Expected window.crypto.subtle.digest in loopback browser context')
      }

      let revokedCount = 0
      const results: {
        assetId: string
        filename: string
        complete: boolean
        naturalWidth: number
        naturalHeight: number
        totalPixels: number
        opaquePixels: number
        distinctRgbCount: number
        tealHeaderPixelCount: number
        pixelFingerprint: string
      }[] = []

      for (const entry of entries) {
        const blob = new Blob([new Uint8Array(entry.bytes)], { type: 'image/png' })
        const objectUrl = URL.createObjectURL(blob)
        try {
          const img = new Image()
          img.src = objectUrl
          await img.decode()

          const canvas = document.createElement('canvas')
          canvas.width = img.naturalWidth
          canvas.height = img.naturalHeight
          const ctx = canvas.getContext('2d')
          if (!ctx) {
            throw new Error(`Unable to obtain 2D canvas context for ${entry.filename}`)
          }
          ctx.drawImage(img, 0, 0)

          const imageData = ctx.getImageData(0, 0, img.naturalWidth, img.naturalHeight)
          const pixels = imageData.data
          const distinctRgb = new Set<number>()
          let opaquePixels = 0
          let tealHeaderPixelCount = 0

          for (let i = 0; i < pixels.length; i += 4) {
            const r = pixels[i] ?? 0
            const g = pixels[i + 1] ?? 0
            const b = pixels[i + 2] ?? 0
            const a = pixels[i + 3] ?? 0
            distinctRgb.add((r << 16) | (g << 8) | b)
            if (a === 255) {
              opaquePixels += 1
            }
            if (r === 0x0c && g === 0x38 && b === 0x3b && a === 255) {
              tealHeaderPixelCount += 1
            }
          }

          const fingerprintInput = new Uint8Array(8 + pixels.byteLength)
          const headerView = new DataView(fingerprintInput.buffer)
          headerView.setUint32(0, img.naturalWidth, false)
          headerView.setUint32(4, img.naturalHeight, false)
          fingerprintInput.set(pixels, 8)

          const digestBuf = await crypto.subtle.digest('SHA-256', fingerprintInput)
          const pixelFingerprint = Array.from(new Uint8Array(digestBuf), (byte) =>
            byte.toString(16).padStart(2, '0'),
          ).join('')

          results.push({
            assetId: entry.assetId,
            filename: entry.filename,
            complete: img.complete,
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
            totalPixels: img.naturalWidth * img.naturalHeight,
            opaquePixels,
            distinctRgbCount: distinctRgb.size,
            tealHeaderPixelCount,
            pixelFingerprint,
          })
        } finally {
          URL.revokeObjectURL(objectUrl)
          revokedCount += 1
        }
      }

      return { revokedCount, results }
    }, serializedPngs)

    expect(decoded.revokedCount).toBe(6)
    expect(decoded.results).toHaveLength(6)

    const fingerprints = new Set<string>()
    for (let i = 0; i < pngAssets.length; i += 1) {
      const asset = pngAssets[i]
      const item = decoded.results[i]
      expect(asset).toBeDefined()
      expect(item).toBeDefined()
      if (!asset || !item) {
        continue
      }

      expect(item.filename).toBe(asset.filename)
      expect(item.complete).toBe(true)
      expect(item.naturalWidth).toBe(asset.width)
      expect(item.naturalHeight).toBe(asset.height)
      expect(item.opaquePixels).toBe(item.totalPixels)
      expect(item.distinctRgbCount).toBeGreaterThanOrEqual(5)
      expect(item.tealHeaderPixelCount).toBeGreaterThan(0)
      expect(item.pixelFingerprint).toMatch(/^[0-9a-f]{64}$/)
      fingerprints.add(item.pixelFingerprint)
    }

    expect(fingerprints.size).toBe(6)
  })

  test('verifies browser crypto.subtle SHA-256 parity and UTF-8 round-trip for all synthetic media', async ({
    page,
  }) => {
    const allAssets = collectAllSuiteSyntheticMedia(DEFAULT_G02_SEED)
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)

    expect(allAssets).toHaveLength(9)
    expect(new Set(allAssets.map((asset) => asset.assetId)).size).toBe(9)
    expect(new Set(allAssets.map((asset) => asset.kind))).toEqual(new Set(['png', 'text', 'csv']))

    const manifestDigestByAssetId = new Map<string, { bytes: number, sha256: string }>()
    for (const digest of [
      ...manifest.shortestPath.expectedManagedDigests,
      ...manifest.ac06Path.expectedManagedDigests,
      ...manifest.device.ac34ExpectedDigests,
    ]) {
      manifestDigestByAssetId.set(digest.assetId, { bytes: digest.bytes, sha256: digest.sha256 })
    }
    const prd91Corpus = buildPrd91Corpus(DEFAULT_G02_SEED)
    for (const expectedManaged of manifest.prd91.expectedManagedDigests) {
      const spec = prd91Corpus.managedAttachments.find((item) => item.id === expectedManaged.id)
      expect(spec).toBeDefined()
      if (spec) {
        manifestDigestByAssetId.set(spec.assetId, {
          bytes: expectedManaged.bytes,
          sha256: expectedManaged.sha256,
        })
      }
    }
    expect(manifestDigestByAssetId.size).toBe(7)

    const serializedAssets = allAssets.map((asset) => ({
      assetId: asset.assetId,
      filename: asset.filename,
      mediaType: asset.mediaType,
      kind: asset.kind,
      bytes: Array.from(asset.content),
    }))

    await page.goto('/')

    const browserResults = await page.evaluate(async (entries) => {
      if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
        throw new Error('Expected window.crypto.subtle.digest in loopback browser context')
      }

      const out: {
        assetId: string
        filename: string
        size: number
        type: string
        subtleSha256: string
        textRoundTrip: string | null
      }[] = []

      for (const entry of entries) {
        const file = new File([new Uint8Array(entry.bytes)], entry.filename, {
          type: entry.mediaType,
        })
        const arrayBuffer = await file.arrayBuffer()
        const digestBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer)
        const subtleSha256 = Array.from(new Uint8Array(digestBuffer), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('')

        const textRoundTrip =
          entry.kind === 'text' || entry.kind === 'csv' ? await file.text() : null

        out.push({
          assetId: entry.assetId,
          filename: entry.filename,
          size: file.size,
          type: file.type,
          subtleSha256,
          textRoundTrip,
        })
      }

      return out
    }, serializedAssets)

    expect(browserResults).toHaveLength(allAssets.length)

    let matchedManifestManagedCount = 0
    let verifiedUtf8NoteCount = 0
    let verifiedCsvLogCount = 0

    for (let i = 0; i < allAssets.length; i += 1) {
      const asset = allAssets[i]
      const observed = browserResults[i]
      expect(asset).toBeDefined()
      expect(observed).toBeDefined()
      if (!asset || !observed) {
        continue
      }

      const expectedNodeSha256 = nodeSha256Hex(asset.content)
      expect(observed.assetId).toBe(asset.assetId)
      expect(observed.filename).toBe(asset.filename)
      expect(observed.size).toBe(asset.bytes)
      expect(observed.size).toBe(asset.content.byteLength)
      expect(observed.type).toBe(asset.mediaType)
      expect(observed.subtleSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(observed.subtleSha256).toBe(expectedNodeSha256)
      expect(observed.subtleSha256).toBe(asset.sha256)

      const manifestDigest = manifestDigestByAssetId.get(asset.assetId)
      if (manifestDigest) {
        expect(observed.size).toBe(manifestDigest.bytes)
        expect(observed.subtleSha256).toBe(manifestDigest.sha256)
        matchedManifestManagedCount += 1
      }

      if (asset.kind === 'text' || asset.kind === 'csv') {
        const expectedUtf8 = Buffer.from(asset.content).toString('utf8')
        expect(observed.textRoundTrip).toBe(expectedUtf8)
        if (asset.kind === 'text') {
          expect(observed.textRoundTrip).toContain('−1.40 V')
          expect(observed.textRoundTrip).toContain('🧪')
          expect(observed.textRoundTrip).toMatch(/[\u4e00-\u9fff]/)
          verifiedUtf8NoteCount += 1
        } else {
          expect(observed.textRoundTrip).toContain('E-018,-1.40,Ag/AgCl,3h,2.5,ended')
          verifiedCsvLogCount += 1
        }
      } else {
        expect(observed.textRoundTrip).toBeNull()
      }
    }

    expect(matchedManifestManagedCount).toBe(7)
    expect(verifiedUtf8NoteCount).toBe(2)
    expect(verifiedCsvLogCount).toBe(1)
  })

  test('rejects canvas-reencoded thumbnail and 1-byte-tampered AC34 page1 in Edge', async ({
    page,
  }) => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const deviceBundle = buildDeviceCriteriaBundle(DEFAULT_G02_SEED)
    const page1 = deviceBundle.ac34.notebookPages[0]
    expect(page1).toBeDefined()
    if (!page1) {
      throw new Error('Expected AC34 notebook-ac34-page1.png asset')
    }
    expect(page1.filename).toBe('notebook-ac34-page1.png')

    const goldenObservation = buildGoldenDeviceObservation(DEFAULT_G02_SEED)
    expect(evaluateDeviceObservation(manifest.device, goldenObservation)).toEqual({
      ok: true,
      violations: [],
    })

    await page.goto('/')

    const mutatedInEdge = await page.evaluate(async (rawBytes) => {
      const sha256Hex = async (buffer: ArrayBuffer): Promise<string> => {
        const digest = await crypto.subtle.digest('SHA-256', buffer)
        return Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('')
      }

      const originalBytes = new Uint8Array(rawBytes)
      const originalSha256 = await sha256Hex(originalBytes.buffer)

      // 1. Decode original PNG in Edge and re-encode as a scaled-down canvas thumbnail PNG
      const originalBlob = new Blob([originalBytes], { type: 'image/png' })
      const objectUrl = URL.createObjectURL(originalBlob)
      let thumbWidth = 0
      let thumbHeight = 0
      let thumbBytes = 0
      let thumbSha256 = ''

      try {
        const img = new Image()
        img.src = objectUrl
        await img.decode()

        thumbWidth = Math.max(1, Math.floor(img.naturalWidth / 2))
        thumbHeight = Math.max(1, Math.floor(img.naturalHeight / 2))

        const canvas = document.createElement('canvas')
        canvas.width = thumbWidth
        canvas.height = thumbHeight
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          throw new Error('Unable to obtain 2D canvas context for thumbnail generation')
        }
        ctx.drawImage(img, 0, 0, thumbWidth, thumbHeight)

        const thumbBlob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((blob) => {
            if (blob) {
              resolve(blob)
            } else {
              reject(new Error('canvas.toBlob("image/png") returned null'))
            }
          }, 'image/png')
        })

        const thumbBuffer = await thumbBlob.arrayBuffer()
        thumbBytes = thumbBuffer.byteLength
        thumbSha256 = await sha256Hex(thumbBuffer)
      } finally {
        URL.revokeObjectURL(objectUrl)
      }

      // 2. Create a 1-byte-tampered copy with identical byte length
      const tamperedBytes = new Uint8Array(originalBytes)
      const tamperOffset = tamperedBytes.byteLength - 1
      tamperedBytes[tamperOffset] = (tamperedBytes[tamperOffset] ?? 0) ^ 0x01
      const tamperedSha256 = await sha256Hex(tamperedBytes.buffer)

      return {
        originalSha256,
        thumbWidth,
        thumbHeight,
        thumbBytes,
        thumbSha256,
        tamperedByteLength: tamperedBytes.byteLength,
        tamperedSha256,
      }
    }, Array.from(page1.content))

    expect(mutatedInEdge.originalSha256).toBe(page1.sha256)
    expect(mutatedInEdge.thumbWidth).toBe(Math.floor((page1.width ?? 0) / 2))
    expect(mutatedInEdge.thumbHeight).toBe(Math.floor((page1.height ?? 0) / 2))
    expect(mutatedInEdge.thumbBytes).toBeGreaterThan(0)
    expect(mutatedInEdge.thumbSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(mutatedInEdge.thumbSha256).not.toBe(page1.sha256)

    expect(mutatedInEdge.tamperedByteLength).toBe(page1.bytes)
    expect(mutatedInEdge.tamperedSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(mutatedInEdge.tamperedSha256).not.toBe(page1.sha256)

    // Flagged thumbnail substitution must be rejected with THUMBNAIL_SUBSTITUTED_FOR_ORIGINAL
    const thumbnailFlaggedResult = evaluateDeviceObservation(manifest.device, {
      ...goldenObservation,
      ac34: {
        ...goldenObservation.ac34,
        downloadedFiles: goldenObservation.ac34.downloadedFiles.map((file) =>
          file.id === page1.assetId
            ? {
                ...file,
                bytes: mutatedInEdge.thumbBytes,
                sha256: mutatedInEdge.thumbSha256,
                isThumbnail: true,
              }
            : file,
        ),
      },
    })
    expect(thumbnailFlaggedResult.ok).toBe(false)
    expect(thumbnailFlaggedResult.violations.map((v) => v.code)).toContain(
      'THUMBNAIL_SUBSTITUTED_FOR_ORIGINAL',
    )

    // Unflagged thumbnail bytes must still be rejected with FILE_DIGEST_OR_BYTES_MISMATCH
    const thumbnailDisguisedResult = evaluateDeviceObservation(manifest.device, {
      ...goldenObservation,
      ac34: {
        ...goldenObservation.ac34,
        downloadedFiles: goldenObservation.ac34.downloadedFiles.map((file) =>
          file.id === page1.assetId
            ? {
                ...file,
                bytes: mutatedInEdge.thumbBytes,
                sha256: mutatedInEdge.thumbSha256,
                isThumbnail: false,
              }
            : file,
        ),
      },
    })
    expect(thumbnailDisguisedResult.ok).toBe(false)
    expect(thumbnailDisguisedResult.violations.map((v) => v.code)).toContain(
      'FILE_DIGEST_OR_BYTES_MISMATCH',
    )

    // 1-byte-tampered copy (same length, altered digest) must be rejected with FILE_DIGEST_OR_BYTES_MISMATCH
    const tamperedByteResult = evaluateDeviceObservation(manifest.device, {
      ...goldenObservation,
      ac34: {
        ...goldenObservation.ac34,
        downloadedFiles: goldenObservation.ac34.downloadedFiles.map((file) =>
          file.id === page1.assetId
            ? {
                ...file,
                bytes: mutatedInEdge.tamperedByteLength,
                sha256: mutatedInEdge.tamperedSha256,
                isThumbnail: false,
              }
            : file,
        ),
      },
    })
    expect(tamperedByteResult.ok).toBe(false)
    expect(tamperedByteResult.violations.map((v) => v.code)).toContain(
      'FILE_DIGEST_OR_BYTES_MISMATCH',
    )
  })

  test('records zero AI or non-loopback requests and verifies offline manifest JSON round-trip without secrets', async ({
    page,
  }) => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const shortestPng = buildShortestFirstPathScript(DEFAULT_G02_SEED).mediaAssets.find(
      (asset) => asset.kind === 'png',
    )
    expect(shortestPng).toBeDefined()
    if (!shortestPng) {
      throw new Error('Expected shortest path PNG asset')
    }

    const recordedUrls: string[] = []
    page.on('request', (request) => {
      recordedUrls.push(request.url())
    })

    await page.goto('/')

    const browserCheck = await page.evaluate(
      async ({ inputManifest, samplePngBytes }) => {
        const serialized = JSON.stringify(inputManifest)
        const roundTripped = JSON.parse(serialized) as OfflineExpectationManifest

        // Exercise crypto.subtle + ObjectURL image decode under the same network monitor
        const file = new File([new Uint8Array(samplePngBytes)], 'monitor-sample.png', {
          type: 'image/png',
        })
        const digestBuf = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
        const sampleSha256 = Array.from(new Uint8Array(digestBuf), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('')

        const objectUrl = URL.createObjectURL(file)
        try {
          const img = new Image()
          img.src = objectUrl
          await img.decode()
          return {
            serializedLength: serialized.length,
            roundTripped,
            sampleSha256,
            decodedWidth: img.naturalWidth,
            decodedHeight: img.naturalHeight,
          }
        } finally {
          URL.revokeObjectURL(objectUrl)
        }
      },
      {
        inputManifest: manifest,
        samplePngBytes: Array.from(shortestPng.content),
      },
    )

    expect(recordedUrls.length).toBeGreaterThan(0)
    const observedHosts = new Set<string>()
    for (const rawUrl of recordedUrls) {
      const host = assertLoopbackAndNoAiUrl(rawUrl)
      if (host !== null) {
        observedHosts.add(host)
      }
    }
    expect(observedHosts.size).toBeGreaterThan(0)

    expect(browserCheck.serializedLength).toBeGreaterThan(0)
    expect(browserCheck.sampleSha256).toBe(shortestPng.sha256)
    expect(browserCheck.decodedWidth).toBe(shortestPng.width)
    expect(browserCheck.decodedHeight).toBe(shortestPng.height)

    const roundTripped = browserCheck.roundTripped
    expect(roundTripped).toEqual(manifest)
    expect(roundTripped.format).toBe(G02_MANIFEST_FORMAT)
    expect(roundTripped.aiEnabled).toBe(false)
    expect(roundTripped.shortestPath.expectedSourceCount).toBe(2)
    expect(roundTripped.ac06Path.expectedSourceCount).toBe(1)
    expect(roundTripped.device.ac34RequiredReportFields).toHaveLength(15)
    expect(roundTripped.device.ac34ForbiddenReportFields).toEqual([
      'deviceSerial',
      'imei',
      'password',
      'token',
      'cookie',
      'personalPhoto',
    ])

    assertManifestFreeOfSecrets(roundTripped)

    // Confirm the browser-round-tripped manifest evaluates golden runs cleanly with real observed loopback hosts
    const outboundHosts = [...observedHosts]
    expect(
      evaluatePathObservation(roundTripped.shortestPath, {
        ...buildGoldenShortestObservation(DEFAULT_G02_SEED),
        outboundHosts,
      }),
    ).toEqual({ ok: true, violations: [] })
    expect(
      evaluatePathObservation(roundTripped.ac06Path, {
        ...buildGoldenAc06Observation(DEFAULT_G02_SEED),
        outboundHosts,
      }),
    ).toEqual({ ok: true, violations: [] })
    expect(
      evaluatePrd91Observation(roundTripped.prd91, {
        ...buildGoldenPrd91Observation(DEFAULT_G02_SEED),
        outboundHosts,
      }),
    ).toEqual({ ok: true, violations: [] })
    expect(
      evaluateDeviceObservation(
        roundTripped.device,
        buildGoldenDeviceObservation(DEFAULT_G02_SEED),
      ),
    ).toEqual({ ok: true, violations: [] })

    // REQ-G02-01: Verify zero raw URL/secret token echo in violation outputs for browser-round-tripped manifest
    const toxicHostResult = evaluatePathObservation(roundTripped.shortestPath, {
      ...buildGoldenShortestObservation(DEFAULT_G02_SEED),
      outboundHosts: ['https://example.invalid/?token=G02_DUMMY'],
    })
    expect(toxicHostResult.ok).toBe(false)
    expect(toxicHostResult.violations.map((v) => v.code)).toContain('AI_NETWORK_CALL_DETECTED')
    const serializedToxicResult = JSON.stringify(toxicHostResult)
    expect(serializedToxicResult).not.toContain('G02_DUMMY')
    expect(serializedToxicResult).not.toContain('example.invalid')

    // REQ-G02-01: Verify normalized AC34 sensitive report keys are rejected without echoing raw keys
    const goldenDevice = buildGoldenDeviceObservation(DEFAULT_G02_SEED)
    const sensitiveReportResult = evaluateDeviceObservation(roundTripped.device, {
      ...goldenDevice,
      ac34: {
        ...goldenDevice.ac34,
        reportKeysPresent: [
          ...goldenDevice.ac34.reportKeysPresent,
          'accessToken',
          'authorization',
          'device_serial',
        ],
      },
    })
    expect(sensitiveReportResult.ok).toBe(false)
    expect(sensitiveReportResult.violations.map((v) => v.code)).toContain(
      'AC34_FORBIDDEN_FIELD_LEAKED',
    )
    const serializedSensitiveReport = JSON.stringify(sensitiveReportResult)
    expect(serializedSensitiveReport).not.toContain('accessToken')
    expect(serializedSensitiveReport).not.toContain('authorization')
    expect(serializedSensitiveReport).not.toContain('device_serial')

    // REQ-G02-01: Verify AC39 coverage flags & missing jia positive control rejection via round-tripped manifest
    expect(roundTripped.device.ac39RequireSyncedDraft).toBe(true)
    expect(roundTripped.device.ac39RequirePendingDraft).toBe(true)
    expect(roundTripped.device.ac39RequirePhotoSlots).toBe(true)
    expect(roundTripped.device.ac39RequireMultiRevisionHistory).toBe(true)

    const shortestObs = buildGoldenShortestObservation(DEFAULT_G02_SEED)
    const failedJiaControl = evaluatePathObservation(roundTripped.shortestPath, {
      ...shortestObs,
      crossAccountProbes: shortestObs.crossAccountProbes.map((probe, idx) =>
        idx === 0
          ? {
              ...probe,
              jiaPositiveControl: {
                ...probe.jiaPositiveControl,
                httpStatus: 404,
                resultCount: 0,
              },
            }
          : probe,
      ),
    })
    expect(failedJiaControl.ok).toBe(false)
    expect(failedJiaControl.violations.map((v) => v.code)).toContain('CROSS_ACCOUNT_LEAK')
  })
})
