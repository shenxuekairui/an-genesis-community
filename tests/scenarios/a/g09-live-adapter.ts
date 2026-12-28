import { createHash } from 'node:crypto'
import type { SaveState } from '../../../contracts/core.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import {
  buildDefaultCorpusBlueprints,
  buildExternalLocatorCases,
  type MaterializedFixtureBlueprint,
} from '../../fixtures/files/catalog.ts'
import type { ExternalLocatorCase } from '../../fixtures/files/types.ts'
import { buildOfflineExpectationManifest } from './expectations.ts'
import {
  formatStructuredFailure,
  sanitizeDiagnosticText,
  type G09AcId,
  type G09IssueRecord,
  type G09IssueSeverity,
  type G09NetworkObservationScope,
} from './g09-report.ts'
import {
  DEFAULT_G02_SEED,
  FORBIDDEN_AI_PATH_MARKERS,
  type ObservedCrossAccountProbe,
  type ObservedPathRun,
  type ObservedRecordItem,
  type ValidationResult,
  type ValidationViolation,
  type ViolationCode,
} from './types.ts'
import { evaluatePathObservation, isAllowedLoopbackHost } from './validator.ts'

export type OutboundNetworkAudit = {
  readonly totalRequests: number
  readonly webSocketCount: number
  readonly aiNetworkCallCount: number
  readonly outboundHosts: readonly string[]
  readonly violations: readonly string[]
}

export type OriginalVsThumbnailCheckResult = {
  readonly ok: boolean
  readonly originalBytes: number
  readonly originalSha256: string
  readonly thumbnailBytes: number | null
  readonly thumbnailSha256: string | null
  readonly errors: readonly string[]
}

export type YiCacheObservation =
  | {
      readonly status: 'observed'
      readonly channel: 'browser_cache_storage_and_timing' | 'playwright_response_and_cache_storage'
      readonly cacheStorageHit: boolean
      readonly fromServiceWorker: boolean
      readonly transferSize: number | null
      readonly ageHeader?: string | null | undefined
    }
  | {
      readonly status: 'unobserved'
      readonly reason: string
    }

export type CacheObservationEvaluation = {
  readonly observed: boolean
  readonly cacheHit: boolean | null
  readonly errors: readonly string[]
}

export type StrictNotFoundEnvelopeResult = {
  readonly ok: boolean
  readonly bytesLeaked: number
  readonly errors: readonly string[]
}

export type JiaDirectExpectation =
  | {
      readonly kind: 'binary'
      readonly expectedBytes?: number | undefined
      readonly expectedSha256?: string | undefined
      readonly forbiddenSha256?: string | undefined
      readonly expectedMediaMagic?: 'png' | 'jpeg' | undefined
    }
  | {
      readonly kind: 'source_detail'
      readonly expectedSourceId: string
      readonly expectedSourceKind: 'text' | 'managed' | 'external'
      readonly expectedVersion?: number | undefined
      readonly expectedFileId?: string | undefined
      readonly expectedFileSha256?: string | undefined
      readonly expectedTextContains?: string | undefined
    }
  | {
      readonly kind: 'source_receipt'
      readonly expectedSourceId: string
      readonly expectedFileIds?: readonly string[] | undefined
    }
  | {
      readonly kind: 'record_detail'
      readonly expectedRecordId: string
      readonly expectedKind?: RecordDetail['kind'] | undefined
    }
  | {
      readonly kind: 'record_revisions'
      readonly expectedRecordId: string
      readonly minCount?: number | undefined
    }
  | {
      readonly kind: 'workflow_detail'
      readonly expectedWorkflowId: string
      readonly expectedVersion?: number | undefined
    }

export type VerifiedCrossAccountProbeResult = {
  readonly ok: boolean
  readonly probe: ObservedCrossAccountProbe
  readonly cacheObservation: CacheObservationEvaluation
  readonly errors: readonly string[]
}

export type Ac06RecordSnapshot = {
  readonly recordId: string
  readonly kind: RecordDetail['kind']
  readonly execution: RecordDetail['execution']
  readonly runId?: string | undefined
  readonly sourceRefs: readonly { readonly sourceId: string, readonly version: number }[]
}

export type Ac06ProjectionResult = {
  readonly ok: boolean
  readonly items: readonly ObservedRecordItem[]
  readonly projectIds: readonly string[]
  readonly errors: readonly string[]
}

export type FinalNetworkAuditVerdict = {
  readonly ok: boolean
  readonly aiNetworkCallCount: number
  readonly violationCount: number
  readonly errors: readonly string[]
  readonly issue: G09IssueRecord | null
}

export type A14BoundaryMatrix = {
  readonly sameNamePair: readonly [MaterializedFixtureBlueprint, MaterializedFixtureBlueprint]
  readonly zeroByte: MaterializedFixtureBlueprint
  readonly corruptedPng: MaterializedFixtureBlueprint
  readonly scaledWithinPrompt: MaterializedFixtureBlueprint
  readonly scaledOverPrompt: MaterializedFixtureBlueprint
  readonly scaledOverHard: MaterializedFixtureBlueprint
  readonly validExternal: ExternalLocatorCase
  readonly overMaxExternal: ExternalLocatorCase
  readonly nulExternal: ExternalLocatorCase
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
])

const STRICT_404_ERROR_KEYS = ['code', 'requestId', 'retryable', 'message'] as const
const ALLOWED_SEARCH_RESPONSE_KEYS: ReadonlySet<string> = new Set([
  'items',
  'nextCursor',
  'distinctRunCount',
  'totalMatched',
  'asOf',
  'parsedChips',
  'scope',
])
const ALLOWED_SEARCH_SCOPE_KEYS: ReadonlySet<string> = new Set([
  'query',
  'mode',
  'folderId',
  'dateFrom',
  'dateTo',
  'unfiledOnly',
  'untranscribedImagesOnly',
])
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasExactKeys(obj: Record<string, unknown>, expectedKeys: readonly string[]): boolean {
  const actual = Object.keys(obj)
  if (actual.length !== expectedKeys.length) return false
  const allowed = new Set(expectedKeys)
  return actual.every((key) => allowed.has(key))
}

function hasMagicPrefix(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.byteLength < magic.length) return false
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) return false
  }
  return true
}

function decodeStrictJson(bytes: Uint8Array):
  | { readonly ok: true, readonly text: string, readonly parsed: unknown }
  | { readonly ok: false, readonly reason: string } {
  let text: string
  try {
    text = utf8FatalDecoder.decode(bytes)
  } catch {
    return { ok: false, reason: 'invalid_utf8_binary_payload' }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    return { ok: true, text, parsed }
  } catch {
    return { ok: false, reason: 'invalid_json_payload' }
  }
}

function containsAiMarker(value: string): boolean {
  const lower = value.toLowerCase()
  for (const marker of FORBIDDEN_AI_PATH_MARKERS) {
    if (lower.includes(marker.toLowerCase())) {
      return true
    }
  }
  return false
}

function decodeUpToTwice(segment: string): readonly string[] | null {
  const variants: string[] = [segment]
  let current = segment
  for (let pass = 0; pass < 2; pass += 1) {
    try {
      const decoded = decodeURIComponent(current)
      variants.push(decoded)
      if (decoded === current) {
        break
      }
      current = decoded
    } catch {
      return null
    }
  }
  return variants
}

function inspectUrlForAiMarkers(rawUrl: string, parsed: URL): {
  readonly aiHit: boolean
  readonly decodeError: boolean
} {
  if (
    containsAiMarker(rawUrl) ||
    containsAiMarker(parsed.hostname) ||
    containsAiMarker(parsed.href)
  ) {
    return { aiHit: true, decodeError: false }
  }

  let decodeError = false
  for (const segment of [parsed.pathname, parsed.search, parsed.hash]) {
    const decodedVariants = decodeUpToTwice(segment)
    if (decodedVariants === null) {
      decodeError = true
      continue
    }
    for (const variant of decodedVariants) {
      if (containsAiMarker(variant)) {
        return { aiHit: true, decodeError }
      }
    }
  }

  return { aiHit: false, decodeError }
}

function formatSafeUrlOriginAndPath(parsed: URL): string {
  const safePath = sanitizeDiagnosticText(parsed.pathname)
  return `${parsed.protocol}//${parsed.host}${safePath}`
}

export function createOutboundNetworkAuditor(): {
  readonly recordUrl: (rawUrl: string) => void
  readonly recordWebSocketUrl: (rawUrl: string) => void
  readonly getAudit: () => OutboundNetworkAudit
} {
  let totalRequests = 0
  let webSocketCount = 0
  let aiNetworkCallCount = 0
  const outboundHostsSet = new Set<string>()
  const violations: string[] = []

  const auditHttpLikeUrl = (
    effectiveRawUrl: string,
    parsed: URL,
    originalProtocol: string,
  ): void => {
    const hostname = parsed.hostname.toLowerCase()
    if (hostname.length > 0) {
      outboundHostsSet.add(hostname)
    }

    const aiCheck = inspectUrlForAiMarkers(effectiveRawUrl, parsed)
    const loopbackCheckUrl =
      originalProtocol === 'ws:' || originalProtocol === 'wss:'
        ? effectiveRawUrl.replace(/^ws(s?):/i, 'http$1:')
        : effectiveRawUrl
    const allowedLoopback = isAllowedLoopbackHost(loopbackCheckUrl)
    const safeOriginPath = formatSafeUrlOriginAndPath(parsed)

    if (aiCheck.aiHit) {
      aiNetworkCallCount += 1
      violations.push(`ai_endpoint_blocked: ${safeOriginPath}`)
    }

    if (!allowedLoopback) {
      if (!LOOPBACK_HOSTNAMES.has(hostname)) {
        violations.push(`disallowed_outbound_host: ${parsed.protocol}//${parsed.host}`)
      } else if (!aiCheck.aiHit) {
        violations.push(`disallowed_outbound_url: ${safeOriginPath}`)
      }
    } else if (aiCheck.decodeError && !aiCheck.aiHit) {
      violations.push(`malformed_url_encoding: ${safeOriginPath}`)
    }
  }

  const recordUrl = (rawUrl: string): void => {
    totalRequests += 1

    if (/^data:/i.test(rawUrl)) {
      return
    }

    if (/^blob:/i.test(rawUrl)) {
      const innerRaw = rawUrl.slice('blob:'.length)
      let innerParsed: URL
      try {
        innerParsed = new URL(innerRaw)
      } catch {
        const decoded = decodeUpToTwice(innerRaw)
        if (containsAiMarker(innerRaw) || (decoded !== null && decoded.some(containsAiMarker))) {
          aiNetworkCallCount += 1
          violations.push('ai_endpoint_blocked: blob:(unparseable)')
        } else {
          violations.push('disallowed_blob_origin: blob:(unparseable)')
        }
        return
      }
      if (innerParsed.protocol !== 'http:' && innerParsed.protocol !== 'https:') {
        violations.push(`disallowed_blob_protocol: blob:${innerParsed.protocol}`)
        return
      }
      auditHttpLikeUrl(innerRaw, innerParsed, innerParsed.protocol)
      return
    }

    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      const decoded = decodeUpToTwice(rawUrl)
      if (containsAiMarker(rawUrl) || (decoded !== null && decoded.some(containsAiMarker))) {
        aiNetworkCallCount += 1
        violations.push('ai_endpoint_blocked: (unparseable_url)')
      } else {
        violations.push('invalid_outbound_url')
      }
      return
    }

    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'ws:' ||
      parsed.protocol === 'wss:'
    ) {
      auditHttpLikeUrl(rawUrl, parsed, parsed.protocol)
      return
    }

    if (parsed.hostname.length > 0) {
      outboundHostsSet.add(parsed.hostname.toLowerCase())
    }
    const aiCheck = inspectUrlForAiMarkers(rawUrl, parsed)
    if (aiCheck.aiHit) {
      aiNetworkCallCount += 1
      violations.push(`ai_endpoint_blocked: ${parsed.protocol}//${parsed.host}`)
    }
    violations.push(`disallowed_protocol: ${parsed.protocol}`)
  }

  const recordWebSocketUrl = (rawUrl: string): void => {
    webSocketCount += 1
    recordUrl(rawUrl)
  }

  const getAudit = (): OutboundNetworkAudit => ({
    totalRequests,
    webSocketCount,
    aiNetworkCallCount,
    outboundHosts: [...outboundHostsSet],
    violations: [...violations],
  })

  return {
    recordUrl,
    recordWebSocketUrl,
    getAudit,
  }
}

export function evaluateFinalNetworkAudit(params: {
  readonly audit: OutboundNetworkAudit
  readonly scope: G09NetworkObservationScope
  readonly stepId?: string | undefined
  readonly issueId?: string | undefined
}): FinalNetworkAuditVerdict {
  const errors: string[] = []
  const stepId = params.stepId ?? 'final_network_audit'

  if (params.scope.observedChannels.length === 0) {
    errors.push('network_observation_scope_empty')
  }
  if (params.audit.aiNetworkCallCount > 0) {
    errors.push(`ai_network_calls_detected(${params.audit.aiNetworkCallCount})`)
  }
  if (params.audit.violations.length > 0) {
    errors.push(`network_audit_violations(${params.audit.violations.length})`)
  }
  for (const host of params.audit.outboundHosts) {
    if (!isAllowedLoopbackHost(host)) {
      errors.push('disallowed_outbound_host_in_final_audit')
      break
    }
  }

  if (errors.length === 0) {
    return {
      ok: true,
      aiNetworkCallCount: params.audit.aiNetworkCallCount,
      violationCount: params.audit.violations.length,
      errors: [],
      issue: null,
    }
  }

  const failureCount = Math.max(
    1,
    params.audit.aiNetworkCallCount + params.audit.violations.length + (params.scope.observedChannels.length === 0 ? 1 : 0),
  )
  const structured = formatStructuredFailure({
    category: 'network_audit_violation',
    stepId,
    failureCount,
    detailCode: params.audit.aiNetworkCallCount > 0 ? 'ai_network_call' : 'outbound_violation',
  })

  return {
    ok: false,
    aiNetworkCallCount: params.audit.aiNetworkCallCount,
    violationCount: params.audit.violations.length,
    errors,
    issue: {
      id: params.issueId ?? 'G09-NET-01',
      acRefs: ['AC09'],
      severity: 'P0',
      owner: 'Integration',
      summary: `AC09 step=${structured.stepId} category=${structured.category} count=${structured.failureCount}`,
      stepsToReproduce: [
        'Run G09 verification and inspect the final OutboundNetworkAudit after all requests complete.',
      ],
      expected: 'Zero AI calls, zero non-loopback violations, and non-empty observedChannels.',
      observed: structured.observedCode,
    },
  }
}

export function verifyOriginalVsThumbnailBytes(params: {
  readonly expectedBytes: number
  readonly expectedSha256: string
  readonly downloadedOriginal: Uint8Array
  readonly downloadedThumbnail?: Uint8Array | undefined
}): OriginalVsThumbnailCheckResult {
  const errors: string[] = []
  const originalBytes = params.downloadedOriginal.byteLength
  const originalSha256 = sha256Hex(params.downloadedOriginal)
  const expectedSha256 = params.expectedSha256.toLowerCase()

  if (originalBytes !== params.expectedBytes) {
    errors.push(
      `Original byte length mismatch: expected ${params.expectedBytes}, observed ${originalBytes}.`,
    )
  }
  if (originalSha256 !== expectedSha256) {
    errors.push(
      `Original SHA-256 mismatch: expected ${expectedSha256}, observed ${originalSha256}.`,
    )
  }

  let thumbnailBytes: number | null = null
  let thumbnailSha256: string | null = null

  if (params.downloadedThumbnail !== undefined) {
    thumbnailBytes = params.downloadedThumbnail.byteLength
    thumbnailSha256 = sha256Hex(params.downloadedThumbnail)

    if (thumbnailBytes <= 0) {
      errors.push('Downloaded thumbnail must be non-empty (> 0 bytes).')
    }
    if (thumbnailSha256 === originalSha256) {
      errors.push(
        'Downloaded thumbnail digest matches original bytes; thumbnail must not substitute for original.',
      )
    }
  }

  return {
    ok: errors.length === 0,
    originalBytes,
    originalSha256,
    thumbnailBytes,
    thumbnailSha256,
    errors,
  }
}

export function evaluateYiCacheObservation(
  observation: YiCacheObservation,
): CacheObservationEvaluation {
  if (observation.status === 'unobserved') {
    return {
      observed: false,
      cacheHit: null,
      errors: [
        `Yi cache state unobserved (${sanitizeDiagnosticText(observation.reason)}); refusing to hardcode cacheHit=false.`,
      ],
    }
  }

  const errors: string[] = []
  let hit = false

  if (observation.cacheStorageHit) {
    hit = true
    errors.push('Yi isolation failed: browser CacheStorage contained a cached entry for target URL.')
  }
  if (observation.fromServiceWorker) {
    hit = true
    errors.push('Yi isolation failed: target API response was served from Service Worker.')
  }
  if (observation.ageHeader !== undefined && observation.ageHeader !== null) {
    const parsedAge = Number(observation.ageHeader.trim())
    if (Number.isFinite(parsedAge) && parsedAge > 0) {
      hit = true
      errors.push('Yi isolation failed: positive Age header indicates cached response.')
    }
  }
  if (observation.transferSize === null || !Number.isFinite(observation.transferSize)) {
    return {
      observed: false,
      cacheHit: hit ? true : null,
      errors: [
        ...errors,
        'Yi cache state unobserved (missing PerformanceResourceTiming transferSize); refusing to hardcode cacheHit=false.',
      ],
    }
  }
  if (observation.transferSize <= 0) {
    hit = true
    errors.push(
      'Yi isolation failed: PerformanceResourceTiming transferSize <= 0 indicates browser HTTP cache hit.',
    )
  }

  return {
    observed: true,
    cacheHit: hit,
    errors,
  }
}

/**
 * Strictly validates that a cross-account 404 response body is ONLY the closed
 * server error envelope `{ error: { code: 'NOT_FOUND', requestId, retryable: false, message } }`
 * with zero unauthorized fields, binary bytes, or target resource fragments.
 * NEVER infers bytesLeaked === 0 from HTTP status alone.
 */
export function verifyStrictNotFoundEnvelope(
  bytes: Uint8Array,
  forbiddenFragments: readonly string[] = [],
): StrictNotFoundEnvelopeResult {
  const errors: string[] = []
  if (bytes.byteLength === 0) {
    errors.push('Yi 404 response body was empty instead of strict NOT_FOUND error envelope.')
    return { ok: false, bytesLeaked: 1, errors }
  }

  const decoded = decodeStrictJson(bytes)
  if (!decoded.ok) {
    errors.push(
      `Yi 404 response body failed strict UTF-8/JSON decoding (${decoded.reason}); potential binary/raw leak (${bytes.byteLength} bytes).`,
    )
    return { ok: false, bytesLeaked: bytes.byteLength, errors }
  }

  if (!isPlainObject(decoded.parsed) || !hasExactKeys(decoded.parsed, ['error'])) {
    errors.push('Yi 404 response must be a closed JSON object containing only the "error" key.')
    return { ok: false, bytesLeaked: bytes.byteLength, errors }
  }

  const errObj = decoded.parsed['error']
  if (!isPlainObject(errObj) || !hasExactKeys(errObj, STRICT_404_ERROR_KEYS)) {
    errors.push(
      'Yi 404 error envelope must contain strictly { code, requestId, retryable, message } with no extra or details fields.',
    )
    return { ok: false, bytesLeaked: bytes.byteLength, errors }
  }

  if (errObj['code'] !== 'NOT_FOUND') {
    errors.push('Yi 404 error.code must be strictly "NOT_FOUND".')
  }
  if (errObj['retryable'] !== false) {
    errors.push('Yi 404 error.retryable must be strictly false.')
  }
  const requestId = errObj['requestId']
  if (typeof requestId !== 'string' || requestId.trim().length === 0 || requestId.length > 128) {
    errors.push('Yi 404 error.requestId must be a non-empty bounded string.')
  }
  const message = errObj['message']
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > 200) {
    errors.push('Yi 404 error.message must be a non-empty bounded string.')
  }

  for (const fragment of forbiddenFragments) {
    if (fragment.length > 0 && decoded.text.includes(fragment)) {
      errors.push('Yi 404 response leaked a forbidden target resource fragment.')
      break
    }
  }

  return {
    ok: errors.length === 0,
    bytesLeaked: errors.length === 0 ? 0 : Math.max(1, bytes.byteLength),
    errors,
  }
}

export function buildPairedCrossAccountProbe(params: {
  readonly probeId: string
  readonly jiaStatus: number
  readonly jiaResultCount: number
  readonly jiaBytesRead?: number | undefined
  readonly jiaMatchedAlias?: string | undefined
  readonly yiStatus: number
  readonly yiResultCount: number
  readonly yiBytesLeaked: number
  readonly yiCacheControl?: string | null | undefined
  readonly yiCacheObservation: YiCacheObservation
  readonly expectDirectNotFound?: boolean | undefined
}): VerifiedCrossAccountProbeResult {
  const errors: string[] = []

  if (params.probeId.trim().length === 0) {
    errors.push('probeId must be a non-empty string.')
  }

  if (params.jiaStatus !== 200) {
    errors.push(`Jia positive control failed: expected HTTP 200, observed ${params.jiaStatus}.`)
  }

  const hasPositivePayload =
    (Number.isFinite(params.jiaResultCount) && params.jiaResultCount >= 1) ||
    (params.jiaBytesRead !== undefined &&
      Number.isFinite(params.jiaBytesRead) &&
      params.jiaBytesRead > 0)

  if (!hasPositivePayload) {
    errors.push(
      'Jia positive control failed: expected jiaResultCount >= 1 or jiaBytesRead > 0.',
    )
  }

  const expectDirectNotFound = params.expectDirectNotFound !== false
  const expectedYiStatus = expectDirectNotFound ? 404 : 200
  if (params.yiStatus !== expectedYiStatus) {
    errors.push(
      `Yi isolation failed: expected HTTP ${expectedYiStatus}, observed ${params.yiStatus}.`,
    )
  }

  if (params.yiResultCount !== 0) {
    errors.push(
      `Yi isolation failed: expected yiResultCount === 0, observed ${params.yiResultCount}.`,
    )
  }

  if (params.yiBytesLeaked !== 0) {
    errors.push(
      `Yi isolation failed: expected yiBytesLeaked === 0, observed ${params.yiBytesLeaked}.`,
    )
  }

  const cacheEval = evaluateYiCacheObservation(params.yiCacheObservation)
  errors.push(...cacheEval.errors)

  if (params.yiCacheControl === undefined || params.yiCacheControl === null || !/\bno-store\b/i.test(params.yiCacheControl)) {
    errors.push('Yi isolation failed: Cache-Control header must include no-store.')
  }

  // Fail-closed: only report cacheHit=false when cache miss was genuinely observed.
  const probeCacheHit = !(cacheEval.observed && cacheEval.cacheHit === false)

  const probe: ObservedCrossAccountProbe = {
    probeId: params.probeId,
    httpStatus: params.yiStatus,
    resultCount: params.yiResultCount,
    bytesLeaked: params.yiBytesLeaked,
    cacheHit: probeCacheHit,
    jiaPositiveControl: {
      httpStatus: params.jiaStatus,
      resultCount: params.jiaResultCount,
      ...(params.jiaBytesRead !== undefined ? { bytesRead: params.jiaBytesRead } : {}),
      ...(params.jiaMatchedAlias !== undefined
        ? { matchedResourceAlias: params.jiaMatchedAlias }
        : {}),
    },
  }

  return {
    ok: errors.length === 0,
    probe,
    cacheObservation: cacheEval,
    errors,
  }
}

function verifyJiaDirectBody(
  jiaBytes: Uint8Array,
  expectation: JiaDirectExpectation,
): { readonly ok: boolean, readonly resultCount: number, readonly bytesRead?: number | undefined, readonly errors: readonly string[] } {
  const errors: string[] = []

  if (expectation.kind === 'binary') {
    const byteLength = jiaBytes.byteLength
    if (byteLength <= 0) {
      errors.push('Jia positive control binary body must be non-empty (> 0 bytes).')
      return { ok: false, resultCount: 0, bytesRead: 0, errors }
    }
    const actualSha = sha256Hex(jiaBytes)
    if (expectation.expectedBytes !== undefined && byteLength !== expectation.expectedBytes) {
      errors.push(
        `Jia binary byte length mismatch: expected ${expectation.expectedBytes}, observed ${byteLength}.`,
      )
    }
    if (
      expectation.expectedSha256 !== undefined &&
      actualSha !== expectation.expectedSha256.toLowerCase()
    ) {
      errors.push('Jia binary SHA-256 digest mismatch against expected original digest.')
    }
    if (
      expectation.forbiddenSha256 !== undefined &&
      actualSha === expectation.forbiddenSha256.toLowerCase()
    ) {
      errors.push('Jia binary SHA-256 digest illegally matched forbidden original/thumbnail digest.')
    }
    if (expectation.expectedMediaMagic === 'png' && !hasMagicPrefix(jiaBytes, PNG_MAGIC)) {
      errors.push('Jia binary payload does not start with valid PNG header bytes.')
    }
    if (expectation.expectedMediaMagic === 'jpeg' && !hasMagicPrefix(jiaBytes, JPEG_MAGIC)) {
      errors.push('Jia binary payload does not start with valid JPEG header bytes.')
    }
    const ok = errors.length === 0
    return { ok, resultCount: ok ? 1 : 0, bytesRead: ok ? byteLength : 0, errors }
  }

  const decoded = decodeStrictJson(jiaBytes)
  if (!decoded.ok || !isPlainObject(decoded.parsed)) {
    errors.push('Jia positive control JSON body failed strict UTF-8/JSON object parsing.')
    return { ok: false, resultCount: 0, errors }
  }
  const obj = decoded.parsed

  switch (expectation.kind) {
    case 'source_detail': {
      if (obj['sourceId'] !== expectation.expectedSourceId) {
        errors.push('Jia source_detail sourceId mismatch.')
      }
      if (
        expectation.expectedVersion !== undefined &&
        obj['version'] !== expectation.expectedVersion
      ) {
        errors.push('Jia source_detail version mismatch.')
      }
      const source = obj['source']
      if (!isPlainObject(source) || source['kind'] !== expectation.expectedSourceKind) {
        errors.push('Jia source_detail source.kind mismatch.')
      } else {
        if (expectation.expectedTextContains !== undefined) {
          if (
            typeof source['text'] !== 'string' ||
            !source['text'].includes(expectation.expectedTextContains)
          ) {
            errors.push('Jia text source_detail body missing expected content marker.')
          }
        }
        if (expectation.expectedFileSha256 !== undefined) {
          const sourceFiles = source['files']
          const hasMatchingSha =
            Array.isArray(sourceFiles) &&
            sourceFiles.some(
              (f) =>
                isPlainObject(f) &&
                typeof f['sha256'] === 'string' &&
                f['sha256'].toLowerCase() === expectation.expectedFileSha256?.toLowerCase(),
            )
          if (!hasMatchingSha) {
            errors.push('Jia managed source_detail missing expected file SHA-256.')
          }
        }
      }
      if (expectation.expectedFileId !== undefined) {
        const receiptFiles = obj['files']
        const hasVerifiedSlot =
          Array.isArray(receiptFiles) &&
          receiptFiles.some(
            (slot) =>
              isPlainObject(slot) &&
              slot['fileId'] === expectation.expectedFileId &&
              slot['state'] === 'verified',
          )
        if (!hasVerifiedSlot) {
          errors.push('Jia source_detail missing expected verified fileId slot.')
        }
      }
      break
    }
    case 'source_receipt': {
      if (obj['sourceId'] !== expectation.expectedSourceId) {
        errors.push('Jia source_receipt sourceId mismatch.')
      }
      const receiptFiles = obj['files']
      if (!Array.isArray(receiptFiles)) {
        errors.push('Jia source_receipt missing files array.')
      } else if (expectation.expectedFileIds !== undefined) {
        for (const expectedFid of expectation.expectedFileIds) {
          const matched = receiptFiles.some(
            (slot) =>
              isPlainObject(slot) &&
              slot['fileId'] === expectedFid &&
              slot['state'] === 'verified',
          )
          if (!matched) {
            errors.push('Jia source_receipt missing expected verified fileId.')
            break
          }
        }
      }
      break
    }
    case 'record_detail': {
      if (obj['recordId'] !== expectation.expectedRecordId) {
        errors.push('Jia record_detail recordId mismatch.')
      }
      if (typeof obj['version'] !== 'number' || obj['version'] < 1) {
        errors.push('Jia record_detail version missing or invalid.')
      }
      if (typeof obj['revisionId'] !== 'string' || obj['revisionId'].length === 0) {
        errors.push('Jia record_detail revisionId missing.')
      }
      if (expectation.expectedKind !== undefined && obj['kind'] !== expectation.expectedKind) {
        errors.push('Jia record_detail kind mismatch.')
      }
      break
    }
    case 'record_revisions': {
      const items = obj['items']
      const minCount = expectation.minCount ?? 1
      if (!Array.isArray(items) || items.length < minCount) {
        errors.push(`Jia record_revisions expected at least ${minCount} item(s).`)
      } else {
        const allMatchRecord = items.every(
          (rev) =>
            isPlainObject(rev) &&
            isPlainObject(rev['snapshot']) &&
            rev['snapshot']['recordId'] === expectation.expectedRecordId,
        )
        if (!allMatchRecord) {
          errors.push('Jia record_revisions contained a revision not matching expectedRecordId.')
        }
      }
      break
    }
    case 'workflow_detail': {
      if (obj['workflowId'] !== expectation.expectedWorkflowId) {
        errors.push('Jia workflow_detail workflowId mismatch.')
      }
      if (
        expectation.expectedVersion !== undefined &&
        obj['version'] !== expectation.expectedVersion
      ) {
        errors.push('Jia workflow_detail version mismatch.')
      }
      if (!Array.isArray(obj['steps']) || obj['steps'].length < 1) {
        errors.push('Jia workflow_detail missing non-empty steps array.')
      }
      break
    }
  }

  const ok = errors.length === 0
  return { ok, resultCount: ok ? 1 : 0, errors }
}

/**
 * Verifies BOTH Jia's HTTP 200 payload identity/bytes/digest AND Yi's HTTP 404
 * strict closed error envelope + real cache observation.
 * NEVER infers content or leak byte counts from HTTP status codes.
 */
export function verifyDirectPairedProbeResponse(params: {
  readonly probeId: string
  readonly alias: string
  readonly jiaStatus: number
  readonly jiaBytes: Uint8Array
  readonly expectation: JiaDirectExpectation
  readonly yiStatus: number
  readonly yiBytes: Uint8Array
  readonly yiCacheControl: string | null
  readonly yiCacheObservation: YiCacheObservation
  readonly forbiddenYiFragments?: readonly string[] | undefined
}): VerifiedCrossAccountProbeResult {
  const bodyErrors: string[] = []
  const jiaBodyCheck =
    params.jiaStatus === 200
      ? verifyJiaDirectBody(params.jiaBytes, params.expectation)
      : { ok: false, resultCount: 0, bytesRead: params.expectation.kind === 'binary' ? 0 : undefined, errors: [] }
  bodyErrors.push(...jiaBodyCheck.errors)

  const yiEnvelopeCheck = verifyStrictNotFoundEnvelope(
    params.yiBytes,
    params.forbiddenYiFragments ?? [],
  )
  bodyErrors.push(...yiEnvelopeCheck.errors)

  const built = buildPairedCrossAccountProbe({
    probeId: params.probeId,
    jiaStatus: params.jiaStatus,
    jiaResultCount: jiaBodyCheck.resultCount,
    ...(jiaBodyCheck.bytesRead !== undefined ? { jiaBytesRead: jiaBodyCheck.bytesRead } : {}),
    jiaMatchedAlias: params.alias,
    yiStatus: params.yiStatus,
    yiResultCount: 0,
    yiBytesLeaked: yiEnvelopeCheck.bytesLeaked,
    yiCacheControl: params.yiCacheControl,
    yiCacheObservation: params.yiCacheObservation,
    expectDirectNotFound: true,
  })

  const allErrors = [...bodyErrors, ...built.errors]
  return {
    ok: allErrors.length === 0,
    probe: built.probe,
    cacheObservation: built.cacheObservation,
    errors: allErrors,
  }
}

/**
 * Verifies BOTH Jia's POST /search response hits the expected target entity IDs
 * AND Yi's POST /search response returns strictly empty items with zero leaked fields
 * and real cache observation.
 */
export function verifySearchPairedProbeResponse(params: {
  readonly probeId: string
  readonly alias: string
  readonly query?: string | undefined
  readonly jiaStatus: number
  readonly jiaBytes: Uint8Array
  readonly expectedEntityIds: readonly string[]
  readonly expectedKind?: string | undefined
  readonly expectedSourceRefId?: string | undefined
  readonly yiStatus: number
  readonly yiBytes: Uint8Array
  readonly yiCacheControl: string | null
  readonly yiCacheObservation: YiCacheObservation
  readonly forbiddenYiFragments?: readonly string[] | undefined
}): VerifiedCrossAccountProbeResult {
  const errors: string[] = []

  if (params.expectedEntityIds.length === 0) {
    errors.push('Search positive control must specify at least one expectedEntityId.')
  }

  let jiaMatchedCount = 0
  if (params.jiaStatus === 200) {
    const jiaDecoded = decodeStrictJson(params.jiaBytes)
    if (!jiaDecoded.ok || !isPlainObject(jiaDecoded.parsed) || !Array.isArray(jiaDecoded.parsed['items'])) {
      errors.push('Jia search response is not a valid JSON object with an items array.')
    } else {
      const items = jiaDecoded.parsed['items']
      for (const expectedId of params.expectedEntityIds) {
        const hit = items.find(
          (entry): entry is Record<string, unknown> =>
            isPlainObject(entry) && entry['id'] === expectedId,
        )
        if (!hit) {
          errors.push('Jia search response did not contain expected target entity id.')
          continue
        }
        if (params.expectedKind !== undefined && hit['kind'] !== params.expectedKind) {
          errors.push('Jia search target hit kind did not match expectedKind.')
          continue
        }
        if (params.expectedSourceRefId !== undefined) {
          const refs = hit['sourceRefs']
          const hasRef =
            Array.isArray(refs) &&
            refs.some((r) => isPlainObject(r) && r['sourceId'] === params.expectedSourceRefId)
          if (!hasRef) {
            errors.push('Jia search target hit missing expected sourceRef sourceId.')
            continue
          }
        }
        jiaMatchedCount += 1
      }
    }
  }

  let yiItemCount = 0
  let yiBytesLeaked = 0
  if (params.yiStatus !== 200) {
    yiBytesLeaked = Math.max(1, params.yiBytes.byteLength)
  } else {
    const yiDecoded = decodeStrictJson(params.yiBytes)
    if (!yiDecoded.ok || !isPlainObject(yiDecoded.parsed)) {
      errors.push('Yi search response is not valid JSON.')
      yiBytesLeaked = Math.max(1, params.yiBytes.byteLength)
    } else {
      const yiObj = yiDecoded.parsed
      const unexpectedTopKeys = Object.keys(yiObj).filter((k) => !ALLOWED_SEARCH_RESPONSE_KEYS.has(k))
      if (unexpectedTopKeys.length > 0) {
        errors.push('Yi search response contained unexpected top-level keys outside CatalogSearchResponse.')
        yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
      }

      const yiItems = yiObj['items']
      if (!Array.isArray(yiItems)) {
        errors.push('Yi search response missing items array.')
        yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
      } else {
        yiItemCount = yiItems.length
        if (yiItems.length > 0) {
          yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
        }
      }
      if (yiObj['totalMatched'] !== 0) {
        errors.push('Yi search response totalMatched must be 0.')
        yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
      }
      if (yiObj['distinctRunCount'] !== 0) {
        errors.push('Yi search response distinctRunCount must be 0.')
        yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
      }
      if (yiObj['nextCursor'] !== null) {
        errors.push('Yi search response nextCursor must be null.')
        yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
      }
      if (yiObj['parsedChips'] !== undefined && !Array.isArray(yiObj['parsedChips'])) {
        errors.push('Yi search response parsedChips must be an array when present.')
        yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
      }

      let inspectableObject: Record<string, unknown> = yiObj
      const rawScope = yiObj['scope']
      if (rawScope !== undefined) {
        if (!isPlainObject(rawScope)) {
          errors.push('Yi search response scope must be a plain object.')
          yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
        } else {
          const unexpectedScopeKeys = Object.keys(rawScope).filter(
            (k) => !ALLOWED_SEARCH_SCOPE_KEYS.has(k),
          )
          if (unexpectedScopeKeys.length > 0) {
            errors.push('Yi search response scope contained unexpected keys.')
            yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
          }
          const echoedQuery = rawScope['query']
          if (typeof echoedQuery !== 'string') {
            errors.push('Yi search response scope.query must be a string.')
            yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
          } else if (
            params.query !== undefined &&
            echoedQuery.trim() !== params.query.trim()
          ) {
            errors.push('Yi search response scope.query did not match caller probe query.')
            yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
          } else if (params.query !== undefined && unexpectedScopeKeys.length === 0) {
            // Only the caller's own echoed scope.query is excluded from forbidden-fragment scan;
            // all other fields (items, parsedChips, scope metadata, etc.) are scanned strictly.
            inspectableObject = {
              ...yiObj,
              scope: { ...rawScope, query: '' },
            }
          }
        }
      }

      const inspectableText = JSON.stringify(inspectableObject)
      for (const fragment of params.forbiddenYiFragments ?? []) {
        if (fragment.length > 0 && inspectableText.includes(fragment)) {
          errors.push('Yi search response leaked a forbidden target fragment.')
          yiBytesLeaked = Math.max(yiBytesLeaked, Math.max(1, params.yiBytes.byteLength))
          break
        }
      }
    }
  }

  const built = buildPairedCrossAccountProbe({
    probeId: params.probeId,
    jiaStatus: params.jiaStatus,
    jiaResultCount: jiaMatchedCount === params.expectedEntityIds.length ? jiaMatchedCount : 0,
    jiaMatchedAlias: params.alias,
    yiStatus: params.yiStatus,
    yiResultCount: yiItemCount,
    yiBytesLeaked,
    yiCacheControl: params.yiCacheControl,
    yiCacheObservation: params.yiCacheObservation,
    expectDirectNotFound: false,
  })

  const allErrors = [...errors, ...built.errors]
  return {
    ok: allErrors.length === 0,
    probe: built.probe,
    cacheObservation: built.cacheObservation,
    errors: allErrors,
  }
}

/**
 * Verifies actual persisted `/records?folderId=...` membership sets for BOTH AC06 projects
 * AND actual persisted `kind` / `execution` / `runId` / `sourceRefs` of all 4 items
 * (including reservation actual kind='reservation' and execution='draft', never silently
 * fabricating projectId or appointment tag) BEFORE projecting to G02 ObservedRecordItem[].
 */
export function projectAc06ObservedItems(params: {
  readonly sourceId: string
  readonly expectedSourceVersion?: number | undefined
  readonly projCatId: string
  readonly projMemId: string
  readonly projCatFolderRecordIds: readonly string[]
  readonly projMemFolderRecordIds: readonly string[]
  readonly projCatDistinctRunCount: number
  readonly projMemDistinctRunCount: number
  readonly projCatNextCursor?: string | null | undefined
  readonly projMemNextCursor?: string | null | undefined
  readonly expA1Id: string
  readonly discA1Id: string
  readonly expB1Id: string
  readonly apptB1Id: string
  readonly recordsById: Readonly<Record<string, Ac06RecordSnapshot>>
}): Ac06ProjectionResult {
  const errors: string[] = []
  const expectedVersion = params.expectedSourceVersion ?? 1

  if (params.projCatId.trim().length === 0 || params.projMemId.trim().length === 0) {
    errors.push('AC06 project folder IDs must be non-empty.')
  }
  if (params.projCatId === params.projMemId) {
    errors.push('AC06 projCatId and projMemId must be distinct folders.')
  }
  if (params.projCatNextCursor !== undefined && params.projCatNextCursor !== null) {
    errors.push('AC06 PROJ-CAT folder listing had unexpected nextCursor (hidden extra members).')
  }
  if (params.projMemNextCursor !== undefined && params.projMemNextCursor !== null) {
    errors.push('AC06 PROJ-MEM folder listing had unexpected nextCursor (hidden extra members).')
  }
  if (params.projCatDistinctRunCount !== 1) {
    errors.push(`AC06 PROJ-CAT distinctRunCount expected 1, observed ${params.projCatDistinctRunCount}.`)
  }
  if (params.projMemDistinctRunCount !== 1) {
    errors.push(`AC06 PROJ-MEM distinctRunCount expected 1, observed ${params.projMemDistinctRunCount}.`)
  }

  const catSet = new Set(params.projCatFolderRecordIds)
  const memSet = new Set(params.projMemFolderRecordIds)
  if (catSet.size !== params.projCatFolderRecordIds.length) {
    errors.push('AC06 PROJ-CAT /records?folderId returned duplicate recordIds.')
  }
  if (memSet.size !== params.projMemFolderRecordIds.length) {
    errors.push('AC06 PROJ-MEM /records?folderId returned duplicate recordIds.')
  }

  const expectedCat = new Set([params.expA1Id, params.discA1Id])
  const expectedMem = new Set([params.expB1Id, params.apptB1Id])

  const setEquals = (actual: ReadonlySet<string>, expected: ReadonlySet<string>): boolean =>
    actual.size === expected.size && [...expected].every((id) => actual.has(id))

  if (!setEquals(catSet, expectedCat)) {
    errors.push(
      'AC06 PROJ-CAT /records?folderId membership mismatch: expected exact set {expA1, discA1}.',
    )
  }
  if (!setEquals(memSet, expectedMem)) {
    errors.push(
      'AC06 PROJ-MEM /records?folderId membership mismatch: expected exact set {expB1, apptB1}.',
    )
  }
  for (const id of catSet) {
    if (memSet.has(id)) {
      errors.push('AC06 PROJ-CAT and PROJ-MEM /records?folderId sets overlap.')
      break
    }
  }

  const deriveProjectId = (recordId: string): string => {
    const inCat = catSet.has(recordId)
    const inMem = memSet.has(recordId)
    if (inCat && !inMem) return params.projCatId
    if (inMem && !inCat) return params.projMemId
    errors.push('AC06 record did not resolve to a unique /records?folderId project membership.')
    return ''
  }

  const tracesToSource = (rec: Ac06RecordSnapshot): boolean =>
    rec.sourceRefs.some(
      (ref) => ref.sourceId === params.sourceId && ref.version === expectedVersion,
    )

  const slots: readonly {
    readonly role: 'expA1' | 'discA1' | 'expB1' | 'apptB1'
    readonly recordId: string
    readonly expectedProjectId: string
    readonly expectedKind: RecordDetail['kind']
    readonly expectedExecution: RecordDetail['execution']
    readonly requireRunId: boolean
  }[] = [
    {
      role: 'expA1',
      recordId: params.expA1Id,
      expectedProjectId: params.projCatId,
      expectedKind: 'experiment',
      expectedExecution: 'ended',
      requireRunId: true,
    },
    {
      role: 'discA1',
      recordId: params.discA1Id,
      expectedProjectId: params.projCatId,
      expectedKind: 'discussion',
      expectedExecution: 'draft',
      requireRunId: false,
    },
    {
      role: 'expB1',
      recordId: params.expB1Id,
      expectedProjectId: params.projMemId,
      expectedKind: 'experiment',
      expectedExecution: 'ended',
      requireRunId: true,
    },
    {
      role: 'apptB1',
      recordId: params.apptB1Id,
      expectedProjectId: params.projMemId,
      expectedKind: 'reservation',
      expectedExecution: 'draft',
      requireRunId: false,
    },
  ]

  const items: ObservedRecordItem[] = []
  const runIds = new Set<string>()

  for (const slot of slots) {
    const rec = params.recordsById[slot.recordId]
    if (!rec) {
      errors.push(`AC06 missing persisted RecordDetail for slot ${slot.role}.`)
      continue
    }
    if (rec.recordId !== slot.recordId) {
      errors.push(`AC06 slot ${slot.role} recordId mismatch.`)
    }

    const actualProjectId = deriveProjectId(rec.recordId)
    if (actualProjectId !== slot.expectedProjectId) {
      errors.push(`AC06 slot ${slot.role} belongs to wrong folder project.`)
    }

    if (rec.kind !== slot.expectedKind) {
      errors.push(
        `AC06 slot ${slot.role} persisted kind mismatch: expected "${slot.expectedKind}", observed "${rec.kind}".`,
      )
    }
    if (rec.execution !== slot.expectedExecution) {
      errors.push(
        `AC06 slot ${slot.role} persisted execution mismatch: expected "${slot.expectedExecution}", observed "${rec.execution}".`,
      )
    }
    if (slot.requireRunId) {
      if (typeof rec.runId !== 'string' || rec.runId.trim().length === 0) {
        errors.push(`AC06 slot ${slot.role} missing required runId.`)
      } else if (runIds.has(rec.runId)) {
        errors.push(`AC06 slot ${slot.role} duplicated runId across experiments.`)
      } else {
        runIds.add(rec.runId)
      }
    } else if (rec.runId !== undefined) {
      errors.push(`AC06 non-experiment slot ${slot.role} must have undefined runId.`)
    }

    const traces = tracesToSource(rec)
    if (!traces) {
      errors.push(`AC06 slot ${slot.role} does not trace back to original source version ${expectedVersion}.`)
    }

    // Faithfully project from ACTUAL persisted kind/execution/folder membership (never hardcode role).
    if (rec.kind === 'reservation') {
      items.push({
        id: rec.recordId,
        kind: 'todo',
        semanticTag: 'appointment',
        projectId: actualProjectId,
        executionStatus: rec.execution === 'draft' ? 'planned' : rec.execution,
        runId: rec.runId ?? null,
        tracesToOriginalSource: traces,
      })
    } else if (rec.kind === 'discussion') {
      items.push({
        id: rec.recordId,
        kind: 'discussion',
        projectId: actualProjectId,
        runId: rec.runId ?? null,
        tracesToOriginalSource: traces,
      })
    } else if (rec.kind === 'experiment') {
      items.push({
        id: rec.recordId,
        kind: 'experiment',
        projectId: actualProjectId,
        executionStatus: rec.execution,
        runId: rec.runId ?? null,
        tracesToOriginalSource: traces,
      })
    } else {
      items.push({
        id: rec.recordId,
        kind: 'note',
        projectId: actualProjectId,
        executionStatus: rec.execution,
        runId: rec.runId ?? null,
        tracesToOriginalSource: traces,
      })
    }
  }

  return {
    ok: errors.length === 0,
    items,
    projectIds: [params.projCatId, params.projMemId],
    errors,
  }
}

export function createSaveStateTracker(): {
  readonly record: (state: SaveState['state']) => void
  readonly getStates: () => readonly SaveState['state'][]
  readonly verifyCausalSequence: (
    requireSynced?: boolean,
  ) => { readonly ok: boolean, readonly errors: readonly string[] }
} {
  const states: SaveState['state'][] = []

  const record = (state: SaveState['state']): void => {
    states.push(state)
  }

  const getStates = (): readonly SaveState['state'][] => [...states]

  const verifyCausalSequence = (
    requireSynced = false,
  ): { readonly ok: boolean, readonly errors: readonly string[] } => {
    const errors: string[] = []
    let seenLocal = false
    let seenSyncedAfterLocal = false
    let inPartial = false
    let seenSyncingAfterPartial = false

    for (let i = 0; i < states.length; i += 1) {
      const state = states[i]
      if (state === undefined) {
        continue
      }

      if (state === 'local') {
        seenLocal = true
      } else if (state === 'partial') {
        inPartial = true
        seenSyncingAfterPartial = false
      } else if (state === 'syncing') {
        if (inPartial) {
          seenSyncingAfterPartial = true
        }
      } else if (state === 'synced') {
        if (!seenLocal) {
          errors.push(
            `Save state "synced" at index ${i} occurred without a prior "local" write.`,
          )
        } else {
          seenSyncedAfterLocal = true
        }
        if (inPartial && !seenSyncingAfterPartial) {
          errors.push(
            `Save state "synced" at index ${i} followed "partial" without a later "syncing" transition.`,
          )
        } else if (inPartial && seenSyncingAfterPartial) {
          inPartial = false
          seenSyncingAfterPartial = false
        }
      }
    }

    if (requireSynced) {
      if (!seenLocal) {
        errors.push('Required save state "local" was never observed.')
      }
      if (!seenSyncedAfterLocal) {
        errors.push('Required save state "synced" was never observed after "local".')
      }
    }

    return {
      ok: errors.length === 0,
      errors,
    }
  }

  return {
    record,
    getStates,
    verifyCausalSequence,
  }
}

function requireBlueprint(
  byId: ReadonlyMap<string, MaterializedFixtureBlueprint>,
  id: string,
): MaterializedFixtureBlueprint {
  const found = byId.get(id)
  if (!found) {
    throw new Error(`Missing required A14 fixture blueprint: ${id}`)
  }
  return found
}

function requireExternalCase(
  byId: ReadonlyMap<string, ExternalLocatorCase>,
  id: string,
): ExternalLocatorCase {
  const found = byId.get(id)
  if (!found) {
    throw new Error(`Missing required A14 external locator case: ${id}`)
  }
  return found
}

export function buildA14BoundaryMatrix(seed: string = DEFAULT_G02_SEED): A14BoundaryMatrix {
  const blueprints = buildDefaultCorpusBlueprints(seed)
  const externalCases = buildExternalLocatorCases()

  const blueprintById = new Map<string, MaterializedFixtureBlueprint>(
    blueprints.map((bp) => [bp.entry.id, bp]),
  )
  const externalById = new Map<string, ExternalLocatorCase>(
    externalCases.map((ext) => [ext.id, ext]),
  )

  const sameNameFirst = requireBlueprint(blueprintById, 'same-name-page-1')
  const sameNameSecond = requireBlueprint(blueprintById, 'same-name-page-2')

  return {
    sameNamePair: [sameNameFirst, sameNameSecond],
    zeroByte: requireBlueprint(blueprintById, 'zero-byte-bin'),
    corruptedPng: requireBlueprint(blueprintById, 'corrupt-truncated-png'),
    scaledWithinPrompt: requireBlueprint(blueprintById, 'scaled-threshold-100b'),
    scaledOverPrompt: requireBlueprint(blueprintById, 'scaled-threshold-101b'),
    scaledOverHard: requireBlueprint(blueprintById, 'scaled-threshold-201b'),
    validExternal: requireExternalCase(externalById, 'ext-locator-4096-ascii'),
    overMaxExternal: requireExternalCase(externalById, 'ext-locator-4097-ascii-invalid'),
    nulExternal: requireExternalCase(externalById, 'ext-locator-nul-invalid'),
  }
}

function classifyViolation(
  code: ViolationCode,
  scenarioId: ObservedPathRun['scenarioId'],
): {
  readonly acRefs: readonly G09AcId[]
  readonly severity: G09IssueSeverity
  readonly owner: G09IssueRecord['owner']
} {
  switch (code) {
    case 'CROSS_ACCOUNT_LEAK':
      return { acRefs: ['AC02', 'AC03'], severity: 'P0', owner: 'Codex' }
    case 'AI_NETWORK_CALL_DETECTED':
      return { acRefs: ['AC01', 'AC09'], severity: 'P0', owner: 'Integration' }
    case 'FILE_DIGEST_OR_BYTES_MISMATCH':
    case 'THUMBNAIL_SUBSTITUTED_FOR_ORIGINAL':
    case 'EXTERNAL_FILE_MARKED_AS_MANAGED':
    case 'MANAGED_ATTACHMENT_MISSING':
      return { acRefs: ['AC04', 'AC05'], severity: 'P0', owner: 'Codex' }
    case 'SOURCE_COUNT_MISMATCH':
      return { acRefs: ['AC04'], severity: 'P0', owner: 'Codex' }
    case 'DISTINCT_RUN_COUNT_MISMATCH':
    case 'APPOINTMENT_MISCLASSIFIED_AS_RUN':
    case 'REMAINDER_FRAGMENT_LOST':
      return {
        acRefs: scenarioId === 'ac06-two-projects-four-items' ? ['AC06'] : ['AC06', 'AC07'],
        severity: 'P0',
        owner: 'Antigravity',
      }
    case 'ITEM_COUNT_MISMATCH':
    case 'PROJECT_COUNT_MISMATCH':
    case 'SOURCE_TRACEBACK_MISSING':
      return {
        acRefs: scenarioId === 'ac06-two-projects-four-items' ? ['AC06'] : ['AC06', 'AC07'],
        severity: 'P1',
        owner: 'Antigravity',
      }
    case 'EXPORT_OFFLINE_INCOMPLETE':
      return { acRefs: ['AC08'], severity: 'P1', owner: 'Codex' }
    case 'SAVE_STATE_OBSERVATION_MISSING':
      return { acRefs: ['AC04', 'AC06'], severity: 'P1', owner: 'Integration' }
    default:
      return { acRefs: ['AC01'], severity: 'P1', owner: 'Integration' }
  }
}

function violationToIssueRecord(
  violation: ValidationViolation,
  scenarioId: ObservedPathRun['scenarioId'],
  seed: string,
  issueNumber: number,
): G09IssueRecord {
  const meta = classifyViolation(violation.code, scenarioId)
  const id = `G09-ISS-${String(issueNumber).padStart(2, '0')}`
  const safePath = sanitizeDiagnosticText(violation.path)
  const structured = formatStructuredFailure({
    category: 'g02_manifest_violation',
    stepId: `${scenarioId}.${violation.code}`,
    failureCount: 1,
    detailCode: violation.code,
  })

  return {
    id,
    acRefs: meta.acRefs,
    severity: meta.severity,
    owner: meta.owner,
    summary: `[${scenarioId}] ${violation.code} at ${safePath}`,
    stepsToReproduce: [
      `Execute ${scenarioId} black-box verification with seed "${sanitizeDiagnosticText(seed)}".`,
      `Evaluate observed run against offline G02 expectation manifest at "${safePath}".`,
    ],
    expected: `Zero ${violation.code} violations at "${safePath}".`,
    observed: structured.observedCode,
  }
}

export function evaluateG09DualPathRuns(params: {
  readonly seed?: string | undefined
  readonly shortestObserved?: ObservedPathRun | undefined
  readonly ac06Observed?: ObservedPathRun | undefined
}): {
  readonly ok: boolean
  readonly shortestResult: ValidationResult | null
  readonly ac06Result: ValidationResult | null
  readonly issues: readonly G09IssueRecord[]
} {
  const seed = params.seed ?? DEFAULT_G02_SEED
  const manifest = buildOfflineExpectationManifest(seed)
  const issues: G09IssueRecord[] = []
  let nextIssueNumber = 1

  let shortestResult: ValidationResult | null = null
  if (params.shortestObserved !== undefined) {
    shortestResult = evaluatePathObservation(manifest.shortestPath, params.shortestObserved)
    for (const violation of shortestResult.violations) {
      issues.push(
        violationToIssueRecord(violation, 'shortest-first-path', seed, nextIssueNumber),
      )
      nextIssueNumber += 1
    }
  }

  let ac06Result: ValidationResult | null = null
  if (params.ac06Observed !== undefined) {
    ac06Result = evaluatePathObservation(manifest.ac06Path, params.ac06Observed)
    for (const violation of ac06Result.violations) {
      issues.push(
        violationToIssueRecord(
          violation,
          'ac06-two-projects-four-items',
          seed,
          nextIssueNumber,
        ),
      )
      nextIssueNumber += 1
    }
  }

  const hasAnyRun = shortestResult !== null || ac06Result !== null
  const ok =
    hasAnyRun &&
    (shortestResult === null || shortestResult.ok) &&
    (ac06Result === null || ac06Result.ok)

  return {
    ok,
    shortestResult,
    ac06Result,
    issues,
  }
}
