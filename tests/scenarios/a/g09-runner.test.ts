import assert from 'node:assert/strict'
import { describe, expect, it } from 'vitest'
import {
  buildGoldenAc06Observation,
  buildGoldenShortestObservation,
} from './expectations.ts'
import {
  buildA14BoundaryMatrix,
  buildPairedCrossAccountProbe,
  createOutboundNetworkAuditor,
  createSaveStateTracker,
  evaluateFinalNetworkAudit,
  evaluateG09DualPathRuns,
  evaluateYiCacheObservation,
  projectAc06ObservedItems,
  verifyDirectPairedProbeResponse,
  verifyOriginalVsThumbnailBytes,
  verifySearchPairedProbeResponse,
  verifyStrictNotFoundEnvelope,
  type Ac06RecordSnapshot,
  type YiCacheObservation,
} from './g09-live-adapter.ts'
import {
  G09_IN_SCOPE_ACS,
  G09_REPORT_FORMAT,
  assertReportSanitized,
  classifyFailureCategory,
  classifyPageError,
  createG09Report,
  formatG09ReportMarkdown,
  formatStructuredFailure,
  sanitizeDiagnosticText,
  type G09AcResult,
  type G09EnvironmentMeta,
  type G09NetworkObservationScope,
} from './g09-report.ts'
import { buildShortestFirstPathScript } from './scripts.ts'
import { validatePngStructure } from './synthetic-media.ts'
import {
  DEFAULT_G02_SEED,
  EMPTY_SHA256,
  type ObservedPathRun,
} from './types.ts'

const encoder = new TextEncoder()

const OBSERVED_BROWSER_CACHE_MISS: YiCacheObservation = {
  status: 'observed',
  channel: 'browser_cache_storage_and_timing',
  cacheStorageHit: false,
  fromServiceWorker: false,
  transferSize: 312,
  ageHeader: null,
}

const VALID_404_ENVELOPE_BYTES = encoder.encode(
  JSON.stringify({
    error: {
      code: 'NOT_FOUND',
      requestId: 'req-synthetic-404',
      retryable: false,
      message: '请求未完成，请检查输入和权限',
    },
  }),
)

const UNIT_NETWORK_SCOPE: G09NetworkObservationScope = {
  observedChannels: [
    'playwright_page_http_requests',
    'playwright_page_websockets',
    'node_https_test_clients',
    'fastify_api_onRequest_hook',
  ],
  unobservedChannels: [
    'service_worker_background_fetches_outside_page_events',
    'browser_subprocesses_or_os_raw_sockets_outside_playwright_and_fastify',
  ],
}

describe('G09 1. Outbound Network Auditor & Final Audit Pass/Fail Gate', () => {
  it('allows loopback http/https/ws/blob and inline data URLs, tracks WebSocket count, and passes final audit', () => {
    const auditor = createOutboundNetworkAuditor()

    auditor.recordUrl('http://127.0.0.1:5192/api/v1/sources')
    auditor.recordUrl('https://localhost:3100/healthz')
    auditor.recordUrl('http://[::1]:5192/api/v1/records')
    auditor.recordUrl('blob:http://127.0.0.1:5192/550e8400-e29b-41d4-a716-446655440000')
    auditor.recordWebSocketUrl('ws://127.0.0.1:5192/')
    auditor.recordUrl(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    )
    auditor.recordUrl('http://127.0.0.1:5192/api/v1/files/abc/content')

    const audit = auditor.getAudit()
    expect(audit.totalRequests).toBe(7)
    expect(audit.webSocketCount).toBe(1)
    expect(audit.aiNetworkCallCount).toBe(0)
    expect(audit.violations).toEqual([])
    expect(audit.outboundHosts).toEqual(['127.0.0.1', 'localhost', '[::1]'])

    const verdict = evaluateFinalNetworkAudit({
      audit,
      scope: UNIT_NETWORK_SCOPE,
      stepId: 'final_network_audit',
    })
    expect(verdict.ok).toBe(true)
    expect(verdict.issue).toBeNull()
  })

  it('rejects external hosts, AI endpoints, dsapi, double-encoded AI paths, and late WebSocket violations in final audit', () => {
    const auditor = createOutboundNetworkAuditor()
    const secretQueryToken = 'synthetic-secret-query-tok-987654'
    const secretSkKey = 'sk-synthetic999999999'

    auditor.recordUrl(`https://example.com/telemetry?token=${secretQueryToken}`)
    auditor.recordUrl(`blob:https://evil.example/object-1?token=${secretQueryToken}`)
    auditor.recordUrl(
      `http://127.0.0.1:3100/api/v1/ai?token=${secretQueryToken}&api_key=${secretSkKey}`,
    )
    auditor.recordUrl(`https://dsapi.internal/v1/complete?token=${secretQueryToken}`)
    auditor.recordUrl(`http://127.0.0.1:3100/%252fapi%252fv1%252fai?token=${secretQueryToken}`)
    auditor.recordWebSocketUrl(`wss://external-ws.example/stream?accessToken=${secretQueryToken}`)

    const audit = auditor.getAudit()
    expect(audit.totalRequests).toBe(6)
    expect(audit.webSocketCount).toBe(1)
    expect(audit.aiNetworkCallCount).toBe(3)
    expect(audit.outboundHosts).toContain('example.com')
    expect(audit.outboundHosts).toContain('evil.example')
    expect(audit.outboundHosts).toContain('dsapi.internal')
    expect(audit.outboundHosts).toContain('external-ws.example')
    expect(audit.violations.length).toBeGreaterThanOrEqual(6)

    const serializedAudit = JSON.stringify(audit)
    expect(serializedAudit).not.toContain(secretQueryToken)
    expect(serializedAudit).not.toContain(secretSkKey)
    expect(serializedAudit).not.toContain('token=')
    expect(assertReportSanitized(audit).ok).toBe(true)

    const verdict = evaluateFinalNetworkAudit({
      audit,
      scope: UNIT_NETWORK_SCOPE,
      stepId: 'final_network_audit',
    })
    expect(verdict.ok).toBe(false)
    expect(verdict.issue).not.toBeNull()
    expect(verdict.issue?.severity).toBe('P0')
    expect(verdict.issue?.acRefs).toContain('AC09')
    expect(verdict.issue?.observed).toContain('category=network_audit_violation')
    expect(assertReportSanitized(verdict.issue).ok).toBe(true)
  })

  it('negative mutation: late AI call or non-loopback WebSocket after phase check fails final audit, and empty observedChannels fails closed', () => {
    const auditor = createOutboundNetworkAuditor()
    auditor.recordUrl('https://localhost:5192/api/v1/sources')
    expect(
      evaluateFinalNetworkAudit({ audit: auditor.getAudit(), scope: UNIT_NETWORK_SCOPE }).ok,
    ).toBe(true)

    // Simulate a late outbound WebSocket call occurring after earlier phase check.
    auditor.recordWebSocketUrl('wss://late-leak.invalid/api/v1/ai')
    const lateVerdict = evaluateFinalNetworkAudit({
      audit: auditor.getAudit(),
      scope: UNIT_NETWORK_SCOPE,
      stepId: 'post_phase10_final_audit',
    })
    expect(lateVerdict.ok).toBe(false)
    expect(lateVerdict.aiNetworkCallCount).toBe(1)
    expect(lateVerdict.issue?.severity).toBe('P0')

    // Empty observedChannels cannot claim verified zero-AI network isolation.
    const cleanAuditor = createOutboundNetworkAuditor()
    cleanAuditor.recordUrl('https://localhost:5192/api/v1/sources')
    const emptyScopeVerdict = evaluateFinalNetworkAudit({
      audit: cleanAuditor.getAudit(),
      scope: { observedChannels: [], unobservedChannels: ['all'] },
    })
    expect(emptyScopeVerdict.ok).toBe(false)
    expect(emptyScopeVerdict.errors).toContain('network_observation_scope_empty')
  })
})

describe('G09 2. Original vs Thumbnail Byte Verification', () => {
  const shortestScript = buildShortestFirstPathScript(DEFAULT_G02_SEED)
  const pngAsset = shortestScript.mediaAssets.find((asset) => asset.kind === 'png')

  it('passes exact G02 synthetic PNG original and distinct non-empty thumbnail', () => {
    expect(pngAsset).toBeDefined()
    if (!pngAsset) return

    const distinctThumbnail = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49])
    const withoutThumb = verifyOriginalVsThumbnailBytes({
      expectedBytes: pngAsset.bytes,
      expectedSha256: pngAsset.sha256,
      downloadedOriginal: new Uint8Array(pngAsset.content),
    })
    expect(withoutThumb.ok).toBe(true)
    expect(withoutThumb.errors).toEqual([])
    expect(withoutThumb.originalBytes).toBe(pngAsset.bytes)
    expect(withoutThumb.originalSha256).toBe(pngAsset.sha256)
    expect(withoutThumb.thumbnailBytes).toBeNull()
    expect(withoutThumb.thumbnailSha256).toBeNull()

    const withThumb = verifyOriginalVsThumbnailBytes({
      expectedBytes: pngAsset.bytes,
      expectedSha256: pngAsset.sha256,
      downloadedOriginal: new Uint8Array(pngAsset.content),
      downloadedThumbnail: distinctThumbnail,
    })
    expect(withThumb.ok).toBe(true)
    expect(withThumb.errors).toEqual([])
    expect(withThumb.thumbnailBytes).toBe(distinctThumbnail.byteLength)
    expect(withThumb.thumbnailSha256).not.toBe(withThumb.originalSha256)
  })

  it('fails on 1-byte original tamper, thumbnail substituted for original, and empty thumbnail', () => {
    expect(pngAsset).toBeDefined()
    if (!pngAsset) return

    const tampered = new Uint8Array(pngAsset.content)
    const lastIdx = tampered.byteLength - 1
    tampered[lastIdx] = (tampered[lastIdx] ?? 0) ^ 0x01
    const tamperRes = verifyOriginalVsThumbnailBytes({
      expectedBytes: pngAsset.bytes,
      expectedSha256: pngAsset.sha256,
      downloadedOriginal: tampered,
    })
    expect(tamperRes.ok).toBe(false)
    expect(tamperRes.errors.some((err) => err.includes('SHA-256'))).toBe(true)

    const identicalThumbRes = verifyOriginalVsThumbnailBytes({
      expectedBytes: pngAsset.bytes,
      expectedSha256: pngAsset.sha256,
      downloadedOriginal: new Uint8Array(pngAsset.content),
      downloadedThumbnail: new Uint8Array(pngAsset.content),
    })
    expect(identicalThumbRes.ok).toBe(false)
    expect(identicalThumbRes.errors.some((err) => err.includes('thumbnail'))).toBe(true)

    const emptyThumbRes = verifyOriginalVsThumbnailBytes({
      expectedBytes: pngAsset.bytes,
      expectedSha256: pngAsset.sha256,
      downloadedOriginal: new Uint8Array(pngAsset.content),
      downloadedThumbnail: new Uint8Array(0),
    })
    expect(emptyThumbRes.ok).toBe(false)
    expect(emptyThumbRes.errors.some((err) => err.includes('non-empty'))).toBe(true)
  })
})

describe('G09 3. AC02 Paired Cross-Account Probe, Response Body Identity, Strict 404 Envelope & Cache Observation', () => {
  const shortestScript = buildShortestFirstPathScript(DEFAULT_G02_SEED)
  const pngAsset = shortestScript.mediaAssets.find((asset) => asset.kind === 'png')

  it('passes valid 200/404 direct probe and 200/200 search probe when cache miss is genuinely observed', () => {
    const direct = buildPairedCrossAccountProbe({
      probeId: 'probe-source-direct',
      jiaStatus: 200,
      jiaResultCount: 1,
      jiaMatchedAlias: 'source:shortest',
      yiStatus: 404,
      yiResultCount: 0,
      yiBytesLeaked: 0,
      yiCacheControl: 'private, no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
    })
    expect(direct.ok).toBe(true)
    expect(direct.errors).toEqual([])
    expect(direct.probe).toEqual({
      probeId: 'probe-source-direct',
      httpStatus: 404,
      resultCount: 0,
      bytesLeaked: 0,
      cacheHit: false,
      jiaPositiveControl: {
        httpStatus: 200,
        resultCount: 1,
        matchedResourceAlias: 'source:shortest',
      },
    })

    const search = buildPairedCrossAccountProbe({
      probeId: 'probe-search',
      jiaStatus: 200,
      jiaResultCount: 1,
      yiStatus: 200,
      yiResultCount: 0,
      yiBytesLeaked: 0,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
      expectDirectNotFound: false,
    })
    expect(search.ok).toBe(true)
    expect(search.errors).toEqual([])
    expect(search.probe.httpStatus).toBe(200)
  })

  it('bae791a exact mutation: jia 200 0-byte body + yi 404 carrying jia PNG bytes MUST FAIL (never infer body from status)', () => {
    expect(pngAsset).toBeDefined()
    if (!pngAsset) return

    // Positive control first: real PNG for jia + strict 404 envelope for yi passes.
    const clean = verifyDirectPairedProbeResponse({
      probeId: 'shortest-yi-file-content',
      alias: 'file:shortest-photo',
      jiaStatus: 200,
      jiaBytes: pngAsset.content,
      expectation: {
        kind: 'binary',
        expectedBytes: pngAsset.bytes,
        expectedSha256: pngAsset.sha256,
        expectedMediaMagic: 'png',
      },
      yiStatus: 404,
      yiBytes: VALID_404_ENVELOPE_BYTES,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
      forbiddenYiFragments: [pngAsset.filename],
    })
    expect(clean.ok).toBe(true)
    expect(clean.errors).toEqual([])
    expect(clean.probe.bytesLeaked).toBe(0)

    // Exact bae791a fault injection: keep status 200/404 and Cache-Control: no-store,
    // swap jia body to 0 bytes and yi 404 body to jia's original PNG bytes.
    const mutated = verifyDirectPairedProbeResponse({
      probeId: 'shortest-yi-file-content',
      alias: 'file:shortest-photo',
      jiaStatus: 200,
      jiaBytes: new Uint8Array(0),
      expectation: {
        kind: 'binary',
        expectedBytes: pngAsset.bytes,
        expectedSha256: pngAsset.sha256,
        expectedMediaMagic: 'png',
      },
      yiStatus: 404,
      yiBytes: pngAsset.content,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
    })
    expect(mutated.ok).toBe(false)
    expect(mutated.probe.jiaPositiveControl.resultCount).toBe(0)
    expect(mutated.probe.jiaPositiveControl.bytesRead).toBe(0)
    expect(mutated.probe.bytesLeaked).toBe(pngAsset.bytes)
    expect(mutated.errors.some((e) => e.includes('non-empty'))).toBe(true)
    expect(mutated.errors.some((e) => e.includes('UTF-8/JSON'))).toBe(true)

    // Even if passed downstream to G02 evaluator, mutated probe MUST also fail G02 CROSS_ACCOUNT_LEAK.
    const shortestBase = buildGoldenShortestObservation(DEFAULT_G02_SEED)
    const injectedRun: ObservedPathRun = {
      ...shortestBase,
      crossAccountProbes: shortestBase.crossAccountProbes.map((p) =>
        p.probeId === 'shortest-yi-file-content' ? mutated.probe : p,
      ),
    }
    const g02Res = evaluateG09DualPathRuns({ seed: DEFAULT_G02_SEED, shortestObserved: injectedRun })
    expect(g02Res.ok).toBe(false)
    expect(g02Res.issues.some((iss) => iss.summary.includes('CROSS_ACCOUNT_LEAK'))).toBe(true)

    // 483087a independent single-fault mutation #1: ONLY jia 200 original bytes zeroed (yi remains clean 404) -> MUST FAIL.
    const onlyJiaZeroed = verifyDirectPairedProbeResponse({
      probeId: 'shortest-yi-file-content',
      alias: 'file:shortest-photo',
      jiaStatus: 200,
      jiaBytes: new Uint8Array(0),
      expectation: {
        kind: 'binary',
        expectedBytes: pngAsset.bytes,
        expectedSha256: pngAsset.sha256,
        expectedMediaMagic: 'png',
      },
      yiStatus: 404,
      yiBytes: VALID_404_ENVELOPE_BYTES,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
    })
    expect(onlyJiaZeroed.ok).toBe(false)
    expect(onlyJiaZeroed.probe.jiaPositiveControl.resultCount).toBe(0)
    expect(onlyJiaZeroed.probe.jiaPositiveControl.bytesRead).toBe(0)

    // 483087a independent single-fault mutation #2: ONLY yi 404 JSON adds original image base64 (jia remains clean 200) -> MUST FAIL.
    const pngBase64 = Buffer.from(pngAsset.content).toString('base64')
    const yi404WithBase64Field = encoder.encode(
      JSON.stringify({
        error: {
          code: 'NOT_FOUND',
          requestId: 'req-synthetic-404',
          retryable: false,
          message: '请求未完成，请检查输入和权限',
        },
        originalBase64: pngBase64,
      }),
    )
    const onlyYiBase64Leak = verifyDirectPairedProbeResponse({
      probeId: 'shortest-yi-file-content',
      alias: 'file:shortest-photo',
      jiaStatus: 200,
      jiaBytes: pngAsset.content,
      expectation: {
        kind: 'binary',
        expectedBytes: pngAsset.bytes,
        expectedSha256: pngAsset.sha256,
        expectedMediaMagic: 'png',
      },
      yiStatus: 404,
      yiBytes: yi404WithBase64Field,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
      forbiddenYiFragments: [pngAsset.filename, 'iVBORw0KGgo'],
    })
    expect(onlyYiBase64Leak.ok).toBe(false)
    expect(onlyYiBase64Leak.probe.bytesLeaked).toBe(yi404WithBase64Field.byteLength)

    // Also reject PNG base64 prefix even if stuffed inside error.message (under 200 chars).
    const yi404Base64InMessage = encoder.encode(
      JSON.stringify({
        error: {
          code: 'NOT_FOUND',
          requestId: 'req-synthetic-404',
          retryable: false,
          message: `prefix:${pngBase64.slice(0, 32)}`,
        },
      }),
    )
    const yiMsgBase64Leak = verifyStrictNotFoundEnvelope(yi404Base64InMessage, ['iVBORw0KGgo'])
    expect(yiMsgBase64Leak.ok).toBe(false)
    expect(yiMsgBase64Leak.bytesLeaked).toBe(yi404Base64InMessage.byteLength)
  })

  it('rejects wrong jia object identity, thumbnail matching original, and non-closed yi 404 envelopes with extra/leaked fields', () => {
    expect(pngAsset).toBeDefined()
    if (!pngAsset) return

    // 1. Jia source_detail returns wrong sourceId even with HTTP 200
    const wrongSourceId = verifyDirectPairedProbeResponse({
      probeId: 'shortest-yi-source-photo',
      alias: 'source:shortest-photo',
      jiaStatus: 200,
      jiaBytes: encoder.encode(
        JSON.stringify({
          sourceId: 'wrong-source-id',
          version: 1,
          source: { kind: 'managed', files: [{ sha256: pngAsset.sha256 }] },
          files: [{ fileId: 'file-1', state: 'verified' }],
        }),
      ),
      expectation: {
        kind: 'source_detail',
        expectedSourceId: 'expected-source-id',
        expectedSourceKind: 'managed',
        expectedVersion: 1,
        expectedFileId: 'file-1',
        expectedFileSha256: pngAsset.sha256,
      },
      yiStatus: 404,
      yiBytes: VALID_404_ENVELOPE_BYTES,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
    })
    expect(wrongSourceId.ok).toBe(false)
    expect(wrongSourceId.errors.some((e) => e.includes('sourceId mismatch'))).toBe(true)

    // 2. Thumbnail probe returns original PNG instead of distinct JPEG
    const thumbIsOriginal = verifyDirectPairedProbeResponse({
      probeId: 'shortest-yi-file-thumbnail',
      alias: 'file:shortest-photo:thumbnail',
      jiaStatus: 200,
      jiaBytes: pngAsset.content,
      expectation: {
        kind: 'binary',
        forbiddenSha256: pngAsset.sha256,
        expectedMediaMagic: 'jpeg',
      },
      yiStatus: 404,
      yiBytes: VALID_404_ENVELOPE_BYTES,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
    })
    expect(thumbIsOriginal.ok).toBe(false)
    expect(thumbIsOriginal.errors.some((e) => e.includes('forbidden'))).toBe(true)

    // 3. Yi 404 JSON envelope carries extra top-level field or details or leaked fragment
    const extraTopLevel = verifyStrictNotFoundEnvelope(
      encoder.encode(
        JSON.stringify({
          error: {
            code: 'NOT_FOUND',
            requestId: 'req-1',
            retryable: false,
            message: '请求未完成，请检查输入和权限',
          },
          sourceId: 'leaked-jia-source-id',
        }),
      ),
    )
    expect(extraTopLevel.ok).toBe(false)
    expect(extraTopLevel.bytesLeaked).toBeGreaterThan(0)

    const withDetailsField = verifyStrictNotFoundEnvelope(
      encoder.encode(
        JSON.stringify({
          error: {
            code: 'NOT_FOUND',
            requestId: 'req-2',
            retryable: false,
            message: '请求未完成，请检查输入和权限',
            details: { ownerSpace: 'jia-space' },
          },
        }),
      ),
    )
    expect(withDetailsField.ok).toBe(false)
    expect(withDetailsField.bytesLeaked).toBeGreaterThan(0)

    const leakedFragmentInMsg = verifyStrictNotFoundEnvelope(
      encoder.encode(
        JSON.stringify({
          error: {
            code: 'NOT_FOUND',
            requestId: 'req-3',
            retryable: false,
            message: 'Source EXP-A1 belongs to another user',
          },
        }),
      ),
      ['EXP-A1'],
    )
    expect(leakedFragmentInMsg.ok).toBe(false)
    expect(leakedFragmentInMsg.bytesLeaked).toBeGreaterThan(0)

    const empty404 = verifyStrictNotFoundEnvelope(new Uint8Array(0))
    expect(empty404.ok).toBe(false)
    expect(empty404.bytesLeaked).toBeGreaterThan(0)
  })

  it('rejects unobserved cache state and browser cache hits (never hardcodes cacheHit=false)', () => {
    const unobserved = evaluateYiCacheObservation({
      status: 'unobserved',
      reason: 'raw_http_client_without_cache_observer',
    })
    expect(unobserved.observed).toBe(false)
    expect(unobserved.cacheHit).toBeNull()
    expect(unobserved.errors.length).toBeGreaterThan(0)

    const probeUnobserved = buildPairedCrossAccountProbe({
      probeId: 'probe-unobserved-cache',
      jiaStatus: 200,
      jiaResultCount: 1,
      yiStatus: 404,
      yiResultCount: 0,
      yiBytesLeaked: 0,
      yiCacheControl: 'no-store',
      yiCacheObservation: { status: 'unobserved', reason: 'no_browser_timing' },
    })
    expect(probeUnobserved.ok).toBe(false)
    // Fail-closed: unobserved cache cannot claim cacheHit === false.
    expect(probeUnobserved.probe.cacheHit).toBe(true)

    const zeroTransferHit = evaluateYiCacheObservation({
      status: 'observed',
      channel: 'browser_cache_storage_and_timing',
      cacheStorageHit: false,
      fromServiceWorker: false,
      transferSize: 0,
      ageHeader: null,
    })
    expect(zeroTransferHit.observed).toBe(true)
    expect(zeroTransferHit.cacheHit).toBe(true)

    const swHit = evaluateYiCacheObservation({
      status: 'observed',
      channel: 'browser_cache_storage_and_timing',
      cacheStorageHit: false,
      fromServiceWorker: true,
      transferSize: 200,
    })
    expect(swHit.cacheHit).toBe(true)

    const cacheStorageHit = evaluateYiCacheObservation({
      status: 'observed',
      channel: 'browser_cache_storage_and_timing',
      cacheStorageHit: true,
      fromServiceWorker: false,
      transferSize: 200,
    })
    expect(cacheStorageHit.cacheHit).toBe(true)

    const ageHit = evaluateYiCacheObservation({
      status: 'observed',
      channel: 'browser_cache_storage_and_timing',
      cacheStorageHit: false,
      fromServiceWorker: false,
      transferSize: 200,
      ageHeader: '45',
    })
    expect(ageHit.cacheHit).toBe(true)
  })

  it('verifies search paired probe hits expected entity IDs on jia, allows real scope.query echo on yi, and rejects extra top-level keys or leaks', () => {
    const validJiaSearch = encoder.encode(
      JSON.stringify({
        items: [
          {
            id: 'rec-exp-a1',
            kind: 'experiment',
            sourceRefs: [{ sourceId: 'src-ac06', version: 1 }],
          },
        ],
        nextCursor: null,
        distinctRunCount: 1,
        totalMatched: 1,
        asOf: '2026-12-25T00:00:00.000Z',
        parsedChips: [],
        scope: {
          query: 'EXP-A1',
          mode: 'smart',
          folderId: null,
          dateFrom: null,
          dateTo: null,
          unfiledOnly: false,
          untranscribedImagesOnly: false,
        },
      }),
    )
    const validYiSearch = encoder.encode(
      JSON.stringify({
        items: [],
        nextCursor: null,
        distinctRunCount: 0,
        totalMatched: 0,
        asOf: '2026-12-25T00:00:00.000Z',
        parsedChips: [],
        scope: {
          query: 'EXP-A1',
          mode: 'smart',
          folderId: null,
          dateFrom: null,
          dateTo: null,
          unfiledOnly: false,
          untranscribedImagesOnly: false,
        },
      }),
    )

    const passRes = verifySearchPairedProbeResponse({
      probeId: 'ac06-yi-search-exp-a1',
      alias: 'EXP-A1',
      query: 'EXP-A1',
      jiaStatus: 200,
      jiaBytes: validJiaSearch,
      expectedEntityIds: ['rec-exp-a1'],
      expectedKind: 'experiment',
      expectedSourceRefId: 'src-ac06',
      yiStatus: 200,
      yiBytes: validYiSearch,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
      forbiddenYiFragments: ['rec-exp-a1', 'EXP-A1'],
    })
    expect(passRes.ok).toBe(true)
    expect(passRes.errors).toEqual([])

    // Negative mutation 1: jia returns HTTP 200 with 1 unrelated entity ID -> MUST FAIL.
    const wrongEntityRes = verifySearchPairedProbeResponse({
      probeId: 'ac06-yi-search-exp-a1',
      alias: 'EXP-A1',
      query: 'EXP-A1',
      jiaStatus: 200,
      jiaBytes: encoder.encode(
        JSON.stringify({
          items: [{ id: 'rec-unrelated-note', kind: 'note' }],
          nextCursor: null,
          distinctRunCount: 0,
          totalMatched: 1,
        }),
      ),
      expectedEntityIds: ['rec-exp-a1'],
      expectedKind: 'experiment',
      yiStatus: 200,
      yiBytes: validYiSearch,
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
    })
    expect(wrongEntityRes.ok).toBe(false)
    expect(wrongEntityRes.probe.jiaPositiveControl.resultCount).toBe(0)

    // Negative mutation 2: yi returns items:[] but leaks totalMatched:1 or forbidden fragment in parsedChips -> MUST FAIL.
    const yiMetadataLeak = verifySearchPairedProbeResponse({
      probeId: 'ac06-yi-search-exp-a1',
      alias: 'EXP-A1',
      query: 'EXP-A1',
      jiaStatus: 200,
      jiaBytes: validJiaSearch,
      expectedEntityIds: ['rec-exp-a1'],
      expectedKind: 'experiment',
      yiStatus: 200,
      yiBytes: encoder.encode(
        JSON.stringify({
          items: [],
          nextCursor: null,
          distinctRunCount: 0,
          totalMatched: 1,
          asOf: '2026-12-25T00:00:00.000Z',
          parsedChips: [{ label: 'EXP-A1' }],
          scope: {
            query: 'EXP-A1',
            mode: 'smart',
            folderId: null,
            dateFrom: null,
            dateTo: null,
            unfiledOnly: false,
            untranscribedImagesOnly: false,
          },
        }),
      ),
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
      forbiddenYiFragments: ['EXP-A1'],
    })
    expect(yiMetadataLeak.ok).toBe(false)
    expect(yiMetadataLeak.probe.bytesLeaked).toBeGreaterThan(0)

    // Negative mutation 3: yi returns unexpected extra top-level key outside CatalogSearchResponse -> MUST FAIL.
    const yiExtraKeyLeak = verifySearchPairedProbeResponse({
      probeId: 'ac06-yi-search-exp-a1',
      alias: 'EXP-A1',
      query: 'EXP-A1',
      jiaStatus: 200,
      jiaBytes: validJiaSearch,
      expectedEntityIds: ['rec-exp-a1'],
      expectedKind: 'experiment',
      yiStatus: 200,
      yiBytes: encoder.encode(
        JSON.stringify({
          items: [],
          nextCursor: null,
          distinctRunCount: 0,
          totalMatched: 0,
          asOf: '2026-12-25T00:00:00.000Z',
          parsedChips: [],
          scope: {
            query: 'EXP-A1',
            mode: 'smart',
            folderId: null,
            dateFrom: null,
            dateTo: null,
            unfiledOnly: false,
            untranscribedImagesOnly: false,
          },
          debugLeak: 'unexpected-server-field',
        }),
      ),
      yiCacheControl: 'no-store',
      yiCacheObservation: OBSERVED_BROWSER_CACHE_MISS,
    })
    expect(yiExtraKeyLeak.ok).toBe(false)
    expect(yiExtraKeyLeak.probe.bytesLeaked).toBeGreaterThan(0)
  })
})

describe('G09 4. Save State Causal Tracker', () => {
  it('passes valid causal sequence unsaved -> local -> syncing -> synced and partial recovery via syncing', () => {
    const tracker = createSaveStateTracker()
    tracker.record('unsaved')
    tracker.record('local')
    tracker.record('syncing')
    tracker.record('synced')

    expect(tracker.getStates()).toEqual(['unsaved', 'local', 'syncing', 'synced'])
    expect(tracker.verifyCausalSequence(true)).toEqual({ ok: true, errors: [] })

    const partialRecovery = createSaveStateTracker()
    partialRecovery.record('unsaved')
    partialRecovery.record('local')
    partialRecovery.record('syncing')
    partialRecovery.record('partial')
    partialRecovery.record('syncing')
    partialRecovery.record('synced')
    expect(partialRecovery.verifyCausalSequence(true)).toEqual({ ok: true, errors: [] })
  })

  it('fails when synced precedes local or follows partial without syncing', () => {
    const syncedBeforeLocal = createSaveStateTracker()
    syncedBeforeLocal.record('unsaved')
    syncedBeforeLocal.record('syncing')
    syncedBeforeLocal.record('synced')
    syncedBeforeLocal.record('local')

    const resBefore = syncedBeforeLocal.verifyCausalSequence(true)
    expect(resBefore.ok).toBe(false)
    expect(resBefore.errors.some((e) => e.includes('prior "local"'))).toBe(true)

    const partialToSynced = createSaveStateTracker()
    partialToSynced.record('unsaved')
    partialToSynced.record('local')
    partialToSynced.record('syncing')
    partialToSynced.record('partial')
    partialToSynced.record('synced')

    const resPartial = partialToSynced.verifyCausalSequence(true)
    expect(resPartial.ok).toBe(false)
    expect(resPartial.errors.some((e) => e.includes('"partial"'))).toBe(true)

    const localOnly = createSaveStateTracker()
    localOnly.record('unsaved')
    localOnly.record('local')
    expect(localOnly.verifyCausalSequence(false)).toEqual({ ok: true, errors: [] })
    expect(localOnly.verifyCausalSequence(true).ok).toBe(false)
  })
})

describe('G09 5. A14 Boundary Matrix (Zero Disk Write)', () => {
  it('exposes exact same-name pair, zero-byte, corrupted PNG, scaled 100/200 B bands, and external locator boundaries', () => {
    const matrix = buildA14BoundaryMatrix(DEFAULT_G02_SEED)

    const [firstSameName, secondSameName] = matrix.sameNamePair
    expect(firstSameName.entry.logicalName).toBe('page.png')
    expect(secondSameName.entry.logicalName).toBe('page.png')
    expect(firstSameName.entry.sha256).not.toBe(secondSameName.entry.sha256)
    expect(firstSameName.entry.localFileId).not.toBe(secondSameName.entry.localFileId)
    expect(validatePngStructure(firstSameName.content).ok).toBe(true)
    expect(validatePngStructure(secondSameName.content).ok).toBe(true)

    expect(matrix.zeroByte.entry.bytes).toBe(0)
    expect(matrix.zeroByte.content.byteLength).toBe(0)
    expect(matrix.zeroByte.entry.sha256).toBe(EMPTY_SHA256)

    expect(matrix.corruptedPng.entry.corrupted).toBe(true)
    expect(validatePngStructure(matrix.corruptedPng.content).ok).toBe(false)

    expect(matrix.scaledWithinPrompt.entry.bytes).toBe(100)
    expect(matrix.scaledWithinPrompt.entry.expectedLimitBand).toBe('within_limit')
    expect(matrix.scaledOverPrompt.entry.bytes).toBe(101)
    expect(matrix.scaledOverPrompt.entry.expectedLimitBand).toBe('over_prompt_threshold')
    expect(matrix.scaledOverHard.entry.bytes).toBe(201)
    expect(matrix.scaledOverHard.entry.expectedLimitBand).toBe('over_hard_limit')

    expect(matrix.validExternal.locatorCodePoints).toBe(4096)
    expect(matrix.validExternal.expectedValid).toBe(true)
    expect(matrix.overMaxExternal.locatorCodePoints).toBe(4097)
    expect(matrix.overMaxExternal.expectedValid).toBe(false)
    expect(matrix.overMaxExternal.expectedFailureReason).toBe('locator_too_long')
    expect(matrix.nulExternal.expectedValid).toBe(false)
    expect(matrix.nulExternal.expectedFailureReason).toBe('nul_byte')
  })
})

describe('G09 6. AC06 Persisted /records?folderId Membership & Reservation Kind/Status Projection', () => {
  const baseSourceId = 'src-ac06-page'
  const projCatId = 'folder-proj-cat'
  const projMemId = 'folder-proj-mem'
  const expA1Id = 'rec-exp-a1'
  const discA1Id = 'rec-disc-a1'
  const expB1Id = 'rec-exp-b1'
  const apptB1Id = 'rec-appt-b1'

  function makeValidRecords(): Record<string, Ac06RecordSnapshot> {
    return {
      [expA1Id]: {
        recordId: expA1Id,
        kind: 'experiment',
        execution: 'ended',
        runId: 'run-a1',
        sourceRefs: [{ sourceId: baseSourceId, version: 1 }],
      },
      [discA1Id]: {
        recordId: discA1Id,
        kind: 'discussion',
        execution: 'draft',
        sourceRefs: [{ sourceId: baseSourceId, version: 1 }],
      },
      [expB1Id]: {
        recordId: expB1Id,
        kind: 'experiment',
        execution: 'ended',
        runId: 'run-b1',
        sourceRefs: [{ sourceId: baseSourceId, version: 1 }],
      },
      [apptB1Id]: {
        recordId: apptB1Id,
        kind: 'reservation',
        execution: 'draft',
        sourceRefs: [{ sourceId: baseSourceId, version: 1 }],
      },
    }
  }

  it('passes verified /records?folderId sets and actual reservation kind/draft status and feeds cleanly into G02', () => {
    const projected = projectAc06ObservedItems({
      sourceId: baseSourceId,
      expectedSourceVersion: 1,
      projCatId,
      projMemId,
      projCatFolderRecordIds: [expA1Id, discA1Id],
      projMemFolderRecordIds: [expB1Id, apptB1Id],
      projCatDistinctRunCount: 1,
      projMemDistinctRunCount: 1,
      projCatNextCursor: null,
      projMemNextCursor: null,
      expA1Id,
      discA1Id,
      expB1Id,
      apptB1Id,
      recordsById: makeValidRecords(),
    })

    expect(projected.ok).toBe(true)
    expect(projected.errors).toEqual([])
    expect(projected.items).toHaveLength(4)
    expect(projected.items.find((i) => i.id === apptB1Id)).toEqual({
      id: apptB1Id,
      kind: 'todo',
      semanticTag: 'appointment',
      projectId: projMemId,
      executionStatus: 'planned',
      runId: null,
      tracesToOriginalSource: true,
    })

    const ac06Golden = buildGoldenAc06Observation(DEFAULT_G02_SEED)
    const g02Eval = evaluateG09DualPathRuns({
      seed: DEFAULT_G02_SEED,
      ac06Observed: {
        ...ac06Golden,
        items: projected.items,
        projectIds: projected.projectIds,
      },
    })
    expect(g02Eval.ok).toBe(true)
    expect(g02Eval.issues).toEqual([])
  })

  it('bae791a negative mutation: swapping discussion and reservation kinds MUST FAIL', () => {
    const records = makeValidRecords()
    const swappedRecords: Record<string, Ac06RecordSnapshot> = {
      ...records,
      [discA1Id]: { ...records[discA1Id]!, kind: 'reservation' },
      [apptB1Id]: { ...records[apptB1Id]!, kind: 'discussion' },
    }

    const res = projectAc06ObservedItems({
      sourceId: baseSourceId,
      projCatId,
      projMemId,
      projCatFolderRecordIds: [expA1Id, discA1Id],
      projMemFolderRecordIds: [expB1Id, apptB1Id],
      projCatDistinctRunCount: 1,
      projMemDistinctRunCount: 1,
      expA1Id,
      discA1Id,
      expB1Id,
      apptB1Id,
      recordsById: swappedRecords,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.includes('discA1') && e.includes('kind mismatch'))).toBe(true)
    expect(res.errors.some((e) => e.includes('apptB1') && e.includes('kind mismatch'))).toBe(true)
  })

  it('bae791a negative mutation: swapping folder membership between PROJ-CAT and PROJ-MEM MUST FAIL even when both keep distinctRunCount===1', () => {
    const res = projectAc06ObservedItems({
      sourceId: baseSourceId,
      projCatId,
      projMemId,
      // Swapped discA1 and apptB1 across the two folders while keeping 1 experiment run in each folder!
      projCatFolderRecordIds: [expA1Id, apptB1Id],
      projMemFolderRecordIds: [expB1Id, discA1Id],
      projCatDistinctRunCount: 1,
      projMemDistinctRunCount: 1,
      expA1Id,
      discA1Id,
      expB1Id,
      apptB1Id,
      recordsById: makeValidRecords(),
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.includes('PROJ-CAT /records?folderId membership mismatch'))).toBe(true)
    expect(res.errors.some((e) => e.includes('PROJ-MEM /records?folderId membership mismatch'))).toBe(true)
  })

  it('negative mutation: reservation with non-draft execution, non-null runId, or hidden extra folder page MUST FAIL', () => {
    const records = makeValidRecords()
    const mutatedAppt: Record<string, Ac06RecordSnapshot> = {
      ...records,
      [apptB1Id]: {
        ...records[apptB1Id]!,
        execution: 'ended',
        runId: 'illegal-reservation-run',
      },
    }

    const res = projectAc06ObservedItems({
      sourceId: baseSourceId,
      projCatId,
      projMemId,
      projCatFolderRecordIds: [expA1Id, discA1Id],
      projMemFolderRecordIds: [expB1Id, apptB1Id],
      projCatDistinctRunCount: 1,
      projMemDistinctRunCount: 1,
      projCatNextCursor: 'unexpected-cursor-page-2',
      expA1Id,
      discA1Id,
      expB1Id,
      apptB1Id,
      recordsById: mutatedAppt,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.includes('execution mismatch'))).toBe(true)
    expect(res.errors.some((e) => e.includes('undefined runId'))).toBe(true)
    expect(res.errors.some((e) => e.includes('nextCursor'))).toBe(true)
  })
})

describe('G09 7. Dual-Path Observation Evaluator', () => {
  it('passes cleanly on G02 golden shortest and AC06 observations', () => {
    const res = evaluateG09DualPathRuns({
      seed: DEFAULT_G02_SEED,
      shortestObserved: buildGoldenShortestObservation(DEFAULT_G02_SEED),
      ac06Observed: buildGoldenAc06Observation(DEFAULT_G02_SEED),
    })

    expect(res.ok).toBe(true)
    expect(res.shortestResult?.ok).toBe(true)
    expect(res.ac06Result?.ok).toBe(true)
    expect(res.issues).toEqual([])
  })

  it('converts mutated path violations (3 runs, appointment as run, remainder lost, 1-byte leak) into structured G09IssueRecords', () => {
    const shortestBase = buildGoldenShortestObservation(DEFAULT_G02_SEED)
    const ac06Base = buildGoldenAc06Observation(DEFAULT_G02_SEED)

    const mutatedRuns: ObservedPathRun = {
      ...shortestBase,
      reportedDistinctRunCount: 3,
    }
    const runEval = evaluateG09DualPathRuns({
      seed: DEFAULT_G02_SEED,
      shortestObserved: mutatedRuns,
    })
    expect(runEval.ok).toBe(false)
    expect(runEval.issues.length).toBeGreaterThanOrEqual(1)
    expect(runEval.issues[0]?.id).toBe('G09-ISS-01')
    expect(runEval.issues.some((iss) => iss.summary.includes('DISTINCT_RUN_COUNT_MISMATCH'))).toBe(true)

    const mutatedAppt: ObservedPathRun = {
      ...ac06Base,
      items: ac06Base.items.map((item) =>
        item.semanticTag === 'appointment'
          ? { ...item, kind: 'experiment', runId: 'fake-appt-run-id', executionStatus: 'ended' }
          : item,
      ),
    }
    const apptEval = evaluateG09DualPathRuns({
      seed: DEFAULT_G02_SEED,
      ac06Observed: mutatedAppt,
    })
    expect(apptEval.ok).toBe(false)
    expect(
      apptEval.issues.some((iss) => iss.summary.includes('APPOINTMENT_MISCLASSIFIED_AS_RUN')),
    ).toBe(true)

    const mutatedRemainder: ObservedPathRun = {
      ...ac06Base,
      remainderFragmentPreserved: false,
    }
    const remEval = evaluateG09DualPathRuns({
      seed: DEFAULT_G02_SEED,
      ac06Observed: mutatedRemainder,
    })
    expect(remEval.ok).toBe(false)
    expect(remEval.issues.some((iss) => iss.summary.includes('REMAINDER_FRAGMENT_LOST'))).toBe(true)

    const firstProbe = shortestBase.crossAccountProbes[0]
    expect(firstProbe).toBeDefined()
    if (!firstProbe) return

    const mutatedLeak: ObservedPathRun = {
      ...shortestBase,
      crossAccountProbes: [
        { ...firstProbe, bytesLeaked: 1 },
        ...shortestBase.crossAccountProbes.slice(1),
      ],
    }
    const leakEval = evaluateG09DualPathRuns({
      seed: DEFAULT_G02_SEED,
      shortestObserved: mutatedLeak,
    })
    expect(leakEval.ok).toBe(false)
    const leakIssue = leakEval.issues.find((iss) => iss.summary.includes('CROSS_ACCOUNT_LEAK'))
    expect(leakIssue).toBeDefined()
    expect(leakIssue?.severity).toBe('P0')
    expect(leakIssue?.acRefs).toContain('AC02')
    expect(assertReportSanitized(leakEval.issues).ok).toBe(true)
  })
})

describe('G09 8. Report Sanitization, Compound Secret Keys, Structured Failures & Markdown Formatting', () => {
  const cleanEnv: G09EnvironmentMeta = {
    date: '2026-12-25',
    baseSha: 'c57d582',
    seed: DEFAULT_G02_SEED,
    os: 'Windows 11',
    nodeVersion: 'v22.0.0',
    browserChannel: 'msedge',
    postgresVersion: 'PostgreSQL 17',
    executionMode: 'unit_synthetic',
  }

  it('bae791a exact repro: rejects and scrubs compound JSON secrets (oldPassword/newPassword/accessToken/csrfToken/sessionCookie/clientSecret)', () => {
    const exactCodexPayload = JSON.stringify({
      oldPassword: 'SYNTHETIC_A',
      newPassword: 'SYNTHETIC_B',
    })
    const extendedCompoundPayload = JSON.stringify({
      accessToken: 'SYNTHETIC_ACCESS_TOK',
      refreshToken: 'SYNTHETIC_REFRESH_TOK',
      csrfToken: 'SYNTHETIC_CSRF_TOK',
      sessionCookie: 'SYNTHETIC_COOKIE_VAL',
      clientSecret: 'SYNTHETIC_SECRET_VAL',
      apiKey: 'SYNTHETIC_API_KEY',
    })
    const queryCompound = 'https://localhost:5192/reset?accessToken=SYNTHETIC_Q1&oldPassword=SYNTHETIC_Q2'
    const partialRedactedTamper = '{"oldPassword":"[REDACTED]LEAK_TAIL"}'
    const unquotedRedactedTamper = 'oldPassword=[REDACTED]LEAK_UNQUOTED'
    const delimiterTailLeak = 'oldPassword=abc]SECRET_TAIL_BRACKET password=foo)SECRET_TAIL_PAREN'
    const escapedJsonCompound = '{\\"oldPassword\\":\\"SYNTHETIC_ESC_A\\",\\"newPassword\\":\\"SYNTHETIC_ESC_B\\"}'
    const multilineQuotedSecret = 'oldPassword: "SYNTHETIC_ML_A\nSYNTHETIC_ML_B"'
    const bearerTamper = 'Bearer [REDACTED]LEAK_BEARER'
    const basicTamper = 'Basic [REDACTED]LEAK_BASIC'
    const authMultiToken = 'Authorization: Token secret999'
    const basicAuth = 'Authorization: Basic c3ludGhldGljOnBhc3M='

    // 1. Unsanitized payloads MUST fail assertReportSanitized without echoing values.
    const dirtyCheck = assertReportSanitized({
      observed: exactCodexPayload,
      extended: extendedCompoundPayload,
      query: queryCompound,
      tamper: partialRedactedTamper,
      unquotedTamper: unquotedRedactedTamper,
      delimiterTail: delimiterTailLeak,
      escapedJson: escapedJsonCompound,
      multiline: multilineQuotedSecret,
      case09: bearerTamper,
      case10: basicTamper,
      case11: authMultiToken,
      case12: basicAuth,
    })
    expect(dirtyCheck.ok).toBe(false)
    expect(dirtyCheck.violations.length).toBeGreaterThanOrEqual(12)
    const dirtyViolations = dirtyCheck.violations.join('\n')
    for (const secret of [
      'SYNTHETIC_A',
      'SYNTHETIC_B',
      'SYNTHETIC_ACCESS_TOK',
      'SYNTHETIC_REFRESH_TOK',
      'SYNTHETIC_CSRF_TOK',
      'SYNTHETIC_COOKIE_VAL',
      'SYNTHETIC_SECRET_VAL',
      'SYNTHETIC_API_KEY',
      'SYNTHETIC_Q1',
      'SYNTHETIC_Q2',
      'LEAK_TAIL',
      'LEAK_UNQUOTED',
      'SECRET_TAIL_BRACKET',
      'SECRET_TAIL_PAREN',
      'SYNTHETIC_ESC_A',
      'SYNTHETIC_ESC_B',
      'SYNTHETIC_ML_A',
      'SYNTHETIC_ML_B',
      'LEAK_BEARER',
      'LEAK_BASIC',
      'secret999',
      'c3ludGhldGljOnBhc3M=',
    ]) {
      expect(dirtyViolations).not.toContain(secret)
    }

    // 2. sanitizeDiagnosticText MUST scrub every compound secret value completely, then pass assertReportSanitized.
    const scrubbedCodex = sanitizeDiagnosticText(exactCodexPayload)
    expect(scrubbedCodex).not.toContain('SYNTHETIC_A')
    expect(scrubbedCodex).not.toContain('SYNTHETIC_B')
    expect(scrubbedCodex).toBe('{"oldPassword":"[REDACTED]","newPassword":"[REDACTED]"}')
    expect(assertReportSanitized({ observed: scrubbedCodex })).toEqual({ ok: true, violations: [] })

    const scrubbedAll = {
      observed: scrubbedCodex,
      extended: sanitizeDiagnosticText(extendedCompoundPayload),
      query: sanitizeDiagnosticText(queryCompound),
      tamper: sanitizeDiagnosticText(partialRedactedTamper),
      unquotedTamper: sanitizeDiagnosticText(unquotedRedactedTamper),
      delimiterTail: sanitizeDiagnosticText(delimiterTailLeak),
      escapedJson: sanitizeDiagnosticText(escapedJsonCompound),
      multiline: sanitizeDiagnosticText(multilineQuotedSecret),
      case09: sanitizeDiagnosticText(bearerTamper),
      case10: sanitizeDiagnosticText(basicTamper),
      case11: sanitizeDiagnosticText(authMultiToken),
      case12: sanitizeDiagnosticText(basicAuth),
    }
    const serializedScrubbed = JSON.stringify(scrubbedAll)
    for (const secret of [
      'SYNTHETIC_A',
      'SYNTHETIC_B',
      'SYNTHETIC_ACCESS_TOK',
      'SYNTHETIC_REFRESH_TOK',
      'SYNTHETIC_CSRF_TOK',
      'SYNTHETIC_COOKIE_VAL',
      'SYNTHETIC_SECRET_VAL',
      'SYNTHETIC_API_KEY',
      'SYNTHETIC_Q1',
      'SYNTHETIC_Q2',
      'LEAK_TAIL',
      'LEAK_UNQUOTED',
      'SECRET_TAIL_BRACKET',
      'SECRET_TAIL_PAREN',
      'SYNTHETIC_ESC_A',
      'SYNTHETIC_ESC_B',
      'SYNTHETIC_ML_A',
      'SYNTHETIC_ML_B',
      'LEAK_BEARER',
      'LEAK_BASIC',
      'secret999',
      'c3ludGhldGljOnBhc3M=',
    ]) {
      expect(serializedScrubbed).not.toContain(secret)
    }
    expect(assertReportSanitized(scrubbedAll)).toEqual({ ok: true, violations: [] })
  })

  it('bae791a failure path: classifyFailureCategory/classifyPageError/formatStructuredFailure never emit free-text error or pageerror messages in JSON, Markdown, or console', () => {
    let caughtAssertion: unknown
    try {
      assert.equal(
        1,
        2,
        `Request failed for ${JSON.stringify({ oldPassword: 'SYNTHETIC_A', newPassword: 'SYNTHETIC_B' })} at C:\\Users\\lab\\secret.txt`,
      )
    } catch (err) {
      caughtAssertion = err
    }

    const dirtyPageError = new TypeError(
      'Uncaught pageerror: {"oldPassword":"SYNTHETIC_A","newPassword":"SYNTHETIC_B"} __Host-eln=secretCookie123',
    )

    const catAssertion = classifyFailureCategory(caughtAssertion)
    const catPageErr = classifyPageError(dirtyPageError)
    expect(catAssertion).toBe('assertion_error')
    expect(catPageErr).toBe('type_error')

    const failure1 = formatStructuredFailure({
      category: catAssertion,
      stepId: 'ac01_password_change',
      failureCount: 1,
    })
    const failure2 = formatStructuredFailure({
      category: 'page_error',
      stepId: 'final_pageerror_audit',
      failureCount: 2,
      detailCode: 'pageerror_detected',
    })

    expect(failure1.observedCode).toBe('category=assertion_error step=ac01_password_change count=1')
    expect(failure2.observedCode).toBe(
      'category=page_error step=final_pageerror_audit count=2 code=pageerror_detected',
    )

    const report = createG09Report({
      environment: cleanEnv,
      aiNetworkCallCount: 0,
      outboundHosts: ['127.0.0.1'],
      networkObservationScope: UNIT_NETWORK_SCOPE,
      results: G09_IN_SCOPE_ACS.map((ac) => ({
        ac,
        status: ac === 'AC01' ? 'fail' : 'pass',
        attribution: 'codex_blackbox_cross_review',
        checksPassed: 1,
        checksFailed: ac === 'AC01' ? 1 : 0,
        summary: ac === 'AC01' ? `AC01 fail (1 passed, 1 failed)` : `${ac} passed`,
        details: [],
        issueIds: ac === 'AC01' ? ['G09-LIVE-01'] : [],
      })),
      issues: [
        {
          id: 'G09-LIVE-01',
          acRefs: ['AC01'],
          severity: 'P0',
          owner: 'Codex',
          summary: `AC01 step=${failure1.stepId} category=${failure1.category} count=${failure1.failureCount}`,
          stepsToReproduce: ['Run node tests/e2e/ag/g09/g09-live.ts', 'Inspect AC01 step=ac01_password_change'],
          expected: 'step=ac01_password_change passes with 0 failures',
          observed: failure1.observedCode,
        },
      ],
    })

    const jsonText = JSON.stringify(report)
    const mdText = formatG09ReportMarkdown(report)
    const consoleText = `ISSUE G09-LIVE-01 [P0] (AC01): ${failure1.observedCode}`

    for (const surface of [jsonText, mdText, consoleText]) {
      expect(surface).not.toContain('SYNTHETIC_A')
      expect(surface).not.toContain('SYNTHETIC_B')
      expect(surface).not.toContain('secretCookie123')
      expect(surface).not.toContain('secret.txt')
    }
    expect(assertReportSanitized({ report, mdText, consoleText })).toEqual({ ok: true, violations: [] })
  })

  it('rejects secret keys and secret values without ever echoing the offending secret value', () => {
    const syntheticCookie = '__Host-eln=syntheticCookiePayloadABC123'
    const syntheticBearer = 'Bearer eyJsyntheticBearerPayloadXYZ789'
    const syntheticSk = 'sk-syntheticKeyValue123456'
    const syntheticGhp = 'ghp_syntheticGhToken123456'
    const syntheticAws = 'AKIAIOSFODNN7EXAMPLE'
    const syntheticPem = '-----BEGIN PRIVATE KEY-----\nSYNTHETICKEYBODY\n-----END PRIVATE KEY-----'
    const syntheticInvite = 'http://127.0.0.1:5192/invite?token=syntheticInviteTok555'
    const syntheticImei = '356938035643809'
    const syntheticWinPath = 'C:\\Users\\synthetic-user\\private\\eln.db'
    const syntheticPosixPath = '/home/synthetic-user/private/eln.db'
    const syntheticPasswordVal = 'ultra-secret-pass-val-001'
    const syntheticCsrfVal = 'csrf-secret-val-002'

    const dirtyReport = {
      note01: syntheticCookie,
      note02: syntheticBearer,
      note03: syntheticSk,
      note04: syntheticGhp,
      note05: syntheticAws,
      note06: syntheticPem,
      note07: syntheticInvite,
      note08: syntheticImei,
      note09: syntheticWinPath,
      note10: syntheticPosixPath,
      nested: {
        oldPassword: syntheticPasswordVal,
        csrfToken: syntheticCsrfVal,
      },
    }

    const check = assertReportSanitized(dirtyReport)
    expect(check.ok).toBe(false)
    expect(check.violations.length).toBeGreaterThanOrEqual(12)

    const joined = check.violations.join('\n')
    expect(joined).toContain('forbidden_secret_value(cookie_value)')
    expect(joined).toContain('forbidden_secret_value(bearer_token)')
    expect(joined).toContain('forbidden_secret_value(windows_absolute_path)')
    expect(joined).toContain('forbidden_secret_value(posix_user_path)')
    expect(joined).toContain('nested.oldPassword: forbidden_secret_key')
    expect(joined).toContain('nested.csrfToken: forbidden_secret_key')

    for (const secretFragment of [
      'syntheticCookiePayloadABC123',
      'eyJsyntheticBearerPayloadXYZ789',
      syntheticSk,
      syntheticGhp,
      syntheticAws,
      'SYNTHETICKEYBODY',
      'syntheticInviteTok555',
      syntheticImei,
      'synthetic-user',
      syntheticPasswordVal,
      syntheticCsrfVal,
    ]) {
      expect(joined).not.toContain(secretFragment)
    }

    const sanitizedBundle = {
      note01: sanitizeDiagnosticText(syntheticCookie),
      note02: sanitizeDiagnosticText(syntheticBearer),
      note03: sanitizeDiagnosticText(syntheticSk),
      note04: sanitizeDiagnosticText(syntheticGhp),
      note05: sanitizeDiagnosticText(syntheticAws),
      note06: sanitizeDiagnosticText(syntheticPem),
      note07: sanitizeDiagnosticText(syntheticInvite),
      note08: sanitizeDiagnosticText(syntheticImei),
      note09: sanitizeDiagnosticText(syntheticWinPath),
      note10: sanitizeDiagnosticText(syntheticPosixPath),
    }
    expect(assertReportSanitized(sanitizedBundle)).toEqual({ ok: true, violations: [] })
  })

  it('rejects and sanitizes unquoted/JSON key-value secrets, AIza keys, and Windows paths with spaces without echoing secrets', () => {
    const csrfHeader = 'x-csrf-token: abc123'
    const rawPassword = 'password=myRealPass'
    const jsonToken = '{"token":"secretVal"}'
    const jsonPassword = '{"password":"secretVal"}'
    const googleApiKey = 'AIzaSyDummyKey1234567890'
    const spacedWinPath = 'Failed to open C:\\Program Files\\ELN\\secret.txt (errno -2)'

    const unsanitized = {
      note01: csrfHeader,
      note02: rawPassword,
      note03: jsonToken,
      note04: jsonPassword,
      note05: googleApiKey,
      note06: spacedWinPath,
    }

    const check = assertReportSanitized(unsanitized)
    expect(check.ok).toBe(false)
    expect(check.violations.length).toBeGreaterThanOrEqual(6)

    const sanitized = {
      note01: sanitizeDiagnosticText(csrfHeader),
      note02: sanitizeDiagnosticText(rawPassword),
      note03: sanitizeDiagnosticText(jsonToken),
      note04: sanitizeDiagnosticText(jsonPassword),
      note05: sanitizeDiagnosticText(googleApiKey),
      note06: sanitizeDiagnosticText(spacedWinPath),
    }

    expect(sanitized.note01).toBe('x-csrf-token: [REDACTED]')
    expect(sanitized.note02).toBe('password=[REDACTED]')
    expect(sanitized.note03).toBe('{"token":"[REDACTED]"}')
    expect(sanitized.note04).toBe('{"password":"[REDACTED]"}')
    expect(sanitized.note05).toBe('[REDACTED]')
    expect(sanitized.note06).toBe('Failed to open [REDACTED] (errno -2)')
    expect(assertReportSanitized(sanitized)).toEqual({ ok: true, violations: [] })
  })

  it('handles cyclic objects safely and fails closed beyond max depth 32', () => {
    const cyclic: Record<string, unknown> = { status: 'clean' }
    cyclic['self'] = cyclic
    expect(assertReportSanitized(cyclic)).toEqual({ ok: true, violations: [] })

    let deep: Record<string, unknown> = { leaf: 'clean' }
    for (let i = 0; i < 35; i += 1) {
      deep = { child: deep }
    }
    const deepCheck = assertReportSanitized(deep)
    expect(deepCheck.ok).toBe(false)
    expect(deepCheck.violations.some((v) => v.includes('max_depth_exceeded'))).toBe(true)
  })

  it('creates a sanitized G09 report and formats Markdown with AC01-AC09, observation scope, deferred items, and G09-ISS tickets', () => {
    const acResults: G09AcResult[] = G09_IN_SCOPE_ACS.map((ac) => ({
      ac,
      status: ac === 'AC06' ? 'partial' : 'pass',
      attribution: ac === 'AC06' ? 'author_self_test' : 'codex_blackbox_cross_review',
      checksPassed: 3,
      checksFailed: ac === 'AC06' ? 1 : 0,
      summary: `${ac} synthetic verification summary`,
      details: [`${ac} detail verified within observed loopback scope.`],
      issueIds: ac === 'AC06' ? ['G09-ISS-01'] : [],
    }))

    const report = createG09Report({
      environment: cleanEnv,
      aiNetworkCallCount: 0,
      outboundHosts: ['127.0.0.1', 'localhost'],
      networkObservationScope: UNIT_NETWORK_SCOPE,
      results: acResults,
      issues: [
        {
          id: 'G09-ISS-01',
          acRefs: ['AC06'],
          severity: 'P1',
          owner: 'Antigravity',
          summary: 'AC06 step=ac06_projection category=assertion_error count=1',
          stepsToReproduce: [
            'Run AC06 synthetic verification path.',
            'Inspect manual split/merge remainder preservation.',
          ],
          expected: 'Unprocessed remainder fragment stays visible after undo.',
          observed: 'category=assertion_error step=ac06_projection count=1',
        },
      ],
    })

    expect(report.format).toBe(G09_REPORT_FORMAT)
    expect(report.task).toBe('G09')
    expect(report.networkObservationScope.observedChannels).toContain('playwright_page_websockets')
    expect(report.networkObservationScope.unobservedChannels.length).toBeGreaterThan(0)
    expect(assertReportSanitized(report)).toEqual({ ok: true, violations: [] })

    const markdown = formatG09ReportMarkdown(report)
    for (const ac of G09_IN_SCOPE_ACS) {
      expect(markdown).toContain(`| ${ac} |`)
    }
    expect(markdown).toContain('AC10')
    expect(markdown).toContain('A09')
    expect(markdown).toContain('AC33–AC40')
    expect(markdown).toContain('N10 / A09')
    expect(markdown).toContain('codex_blackbox_cross_review')
    expect(markdown).toContain('author_self_test')
    expect(markdown).toContain('G09-ISS-01')
    expect(markdown).toContain('AI Network Calls (Observed Scope)**: 0')
    expect(markdown).toContain('Observed Channels')
    expect(markdown).toContain('Unobserved Channels (NOT verified)')
    expect(assertReportSanitized({ markdown })).toEqual({ ok: true, violations: [] })
  })
})
