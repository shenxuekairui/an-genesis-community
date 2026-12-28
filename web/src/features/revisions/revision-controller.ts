import { Check } from '@sinclair/typebox/value'
import {
  recordDetail as recordDetailSchema,
  recordReceipt as recordReceiptSchema,
  type Occurred,
  type RecordDetail,
  type RecordKind,
  type RecordReceipt,
  type SourceRef,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import {
  DIFF_SECTION_KEYS,
  canonicalSourceRefKey,
  dedupeSourceRefs,
  isValidEvidenceOccurred,
  isValidPositiveInt,
  isValidUuidV4,
  projectSourceRefToTargetVersion,
  resolvePinnedSourceRef,
  type ExifOrientation,
  type PageImageGeometry,
  type RecordRevisionSnapshot,
  type SubsequentRevisionSummary,
} from '../../../../modules/evidence/index.ts'
import type {
  ActiveRevisionConflict,
  NormalizedRevisionError,
  ResolvedEvidenceCard,
  RevisionErrorContext,
  SourcePagePreviewAsset,
} from './types.ts'

const SAFE_RASTER_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/]+={0,2}$/i

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

const ALLOWED_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  SESSION_EXPIRED: '登录会话已失效，请重新登录原账号后继续操作。',
  FORBIDDEN: '当前账号无权查看或修订该记录。',
  NOT_FOUND: '目标记录或固定来源版本未找到。',
  VERSION_CONFLICT: '服务器已有更新的修订版本，请核对三方差异后再显式决定。',
  INVALID_INPUT: '提交内容未通过契约校验，请检查字段后重试。',
  CONFIRM_EXECUTION_REQUIRED: '进入实际运行状态前，须显式勾选确认计入独立运行次数。',
  NETWORK_INTERRUPTED: '网络连接中断，本机选择与文本已保留，恢复连接后可重试。',
  RATE_LIMITED: '请求过于频繁，请稍后重试。',
  TEMPORARY_FAILURE: '服务暂不可用，请稍后重试。',
  INVALID_RECEIPT: '服务器返回的修订回执与目标记录或预期版本号不匹配，已拦截并保留当前输入。',
  READ_ONLY: '当前处于只读模式，不允许写入修订。',
  OFFLINE: '当前处于离线状态，请联网后再向服务器提交修订。',
  NO_WRITE_PORT: '当前视图未接入写入通道，仅提供核验与对比预览。',
}

/**
 * Unambiguous identity key distinguishing 0 vs -0, NaN, Infinity, numbers vs strings, and recordId.
 */
export function buildRevisionScopeIdentity(
  scopeKey: string | number | undefined,
  recordId: string,
): string {
  let encodedScope: unknown
  if (scopeKey === undefined) {
    encodedScope = ['undefined']
  } else if (typeof scopeKey === 'number') {
    if (Number.isNaN(scopeKey)) {
      encodedScope = ['number', 'NaN']
    } else if (Object.is(scopeKey, -0)) {
      encodedScope = ['number', '-0']
    } else if (!Number.isFinite(scopeKey)) {
      encodedScope = ['number', scopeKey > 0 ? '+Infinity' : '-Infinity']
    } else {
      encodedScope = ['number', scopeKey]
    }
  } else {
    encodedScope = ['string', scopeKey]
  }
  return JSON.stringify([encodedScope, recordId])
}

/**
 * Strictly validates raster preview URLs.
 * Allows controlled raster data URLs (PNG/JPEG/WebP/GIF/AVIF), same-origin blob:, or same-origin paths.
 * Blocks SVG data URLs, cross-origin URLs, protocol-relative URLs, javascript:, backslashes, and control chars.
 */
export function isSafeRasterPreviewUrl(
  rawUrl: string | undefined,
  baseOrigin?: string | undefined,
): boolean {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\')) {
    return false
  }
  if (/^data:/i.test(trimmed)) {
    return SAFE_RASTER_DATA_URL_RE.test(trimmed)
  }
  if (/^javascript:/i.test(trimmed) || trimmed.startsWith('//')) {
    return false
  }
  const effectiveOrigin =
    baseOrigin ??
    (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'http://localhost')

  if (/^blob:/i.test(trimmed)) {
    try {
      const inner = new URL(trimmed.slice('blob:'.length))
      return inner.origin === effectiveOrigin
    } catch {
      return false
    }
  }

  try {
    const parsed = new URL(trimmed, effectiveOrigin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false
    }
    return parsed.origin === effectiveOrigin
  } catch {
    return false
  }
}

export function isAbortLikeError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error && error.name === 'AbortError') return true
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  ) {
    return true
  }
  return false
}

const VALID_EXECUTIONS = new Set([
  'draft',
  'planned',
  'running',
  'ended',
  'aborted',
  'cancelled',
])

const VALID_FILINGS = new Set(['unfiled', 'partial', 'archived'])

function isRecordSnapshotLike(value: unknown): value is RecordRevisionSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.body === 'string' &&
    typeof obj.sections === 'object' &&
    obj.sections !== null &&
    typeof obj.occurred === 'object' &&
    obj.occurred !== null &&
    typeof obj.execution === 'string' &&
    VALID_EXECUTIONS.has(obj.execution) &&
    typeof obj.filing === 'string' &&
    VALID_FILINGS.has(obj.filing) &&
    Array.isArray(obj.sourceRefs) &&
    obj.sourceRefs.every((item) => typeof item === 'object' && item !== null) &&
    Array.isArray(obj.relatedIds) &&
    obj.relatedIds.every((item) => typeof item === 'string')
  )
}

function isSubsequentRevisionLike(value: unknown): value is SubsequentRevisionSummary {
  if (typeof value !== 'object' || value === null) return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.revisionId === 'string' &&
    isValidPositiveInt(obj.version) &&
    typeof obj.action === 'string' &&
    typeof obj.authorLabel === 'string' &&
    typeof obj.createdAt === 'string'
  )
}

/**
 * Extracts structured VERSION_CONFLICT payload from an error object without ever guessing
 * currentVersion (never fabricates baseVersion + 1), and strictly enforces expectedRecordId when given.
 */
export function extractConflictFromError(
  error: unknown,
  fallbackLocal: RecordRevisionSnapshot,
  expectedRecordId?: string | undefined,
): ActiveRevisionConflict | null {
  try {
    if (typeof error !== 'object' || error === null) return null
    const errObj = error as Record<string, unknown>
    const code = typeof errObj.code === 'string' ? errObj.code : undefined
    if (code !== 'VERSION_CONFLICT') return null

    const details =
      typeof errObj.details === 'object' && errObj.details !== null
        ? (errObj.details as Record<string, unknown>)
        : null
    if (!details) return null

    const targetId = typeof details.targetId === 'string' ? details.targetId : undefined
    const baseVersion = details.baseVersion
    const currentVersion = details.currentVersion
    if (
      !targetId ||
      !isValidUuidV4(targetId) ||
      (expectedRecordId !== undefined && targetId !== expectedRecordId) ||
      !isValidPositiveInt(baseVersion) ||
      !isValidPositiveInt(currentVersion) ||
      currentVersion < baseVersion
    ) {
      return null
    }
    if (!isRecordSnapshotLike(details.current)) {
      return null
    }
    const base =
      details.base === null || details.base === undefined
        ? null
        : isRecordSnapshotLike(details.base)
          ? details.base
          : null

    const rawSubs = Array.isArray(details.subsequentRevisions)
      ? details.subsequentRevisions.filter(isSubsequentRevisionLike)
      : undefined

    return {
      recordId: targetId,
      baseVersion,
      currentVersion,
      base,
      local: fallbackLocal,
      current: details.current,
      ...(rawSubs ? { subsequentRevisions: rawSubs } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Maps unknown errors strictly through an allowlist so raw tokens, URLs, paths, or stack traces
 * are NEVER echoed to the user interface.
 */
export function normalizeRevisionError(
  error: unknown,
  context: RevisionErrorContext,
  fallbackLocal?: RecordRevisionSnapshot | undefined,
  expectedRecordId?: string | undefined,
): NormalizedRevisionError {
  let code = 'TEMPORARY_FAILURE'
  try {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const rawCode = (error as { code?: unknown }).code
      if (typeof rawCode === 'string' && Object.hasOwn(ALLOWED_ERROR_MESSAGES, rawCode)) {
        code = rawCode
      }
    }
  } catch {
    code = 'TEMPORARY_FAILURE'
  }

  // Detect cross-record VERSION_CONFLICT spoofing explicitly
  if (code === 'VERSION_CONFLICT' && expectedRecordId !== undefined) {
    try {
      const details =
        typeof error === 'object' && error !== null && 'details' in error
          ? (error as { details?: unknown }).details
          : null
      if (
        typeof details === 'object' &&
        details !== null &&
        typeof (details as { targetId?: unknown }).targetId === 'string' &&
        (details as { targetId: string }).targetId !== expectedRecordId
      ) {
        return {
          code: 'INVALID_RECEIPT',
          message: `${ALLOWED_ERROR_MESSAGES.INVALID_RECEIPT!}（已拦截跨记录冲突并保留当前输入）`,
        }
      }
    } catch {
      return {
        code: 'INVALID_RECEIPT',
        message: ALLOWED_ERROR_MESSAGES.INVALID_RECEIPT!,
      }
    }
  }

  const conflict =
    code === 'VERSION_CONFLICT' && fallbackLocal
      ? (extractConflictFromError(error, fallbackLocal, expectedRecordId) ?? undefined)
      : undefined

  const baseMessage = ALLOWED_ERROR_MESSAGES[code] ?? ALLOWED_ERROR_MESSAGES.TEMPORARY_FAILURE!
  const contextSuffix =
    context === 'patch_conflict' && code !== 'VERSION_CONFLICT'
      ? '（已保留您的全部合并选择与自定义文本）'
      : ''

  return {
    code,
    message: `${baseMessage}${contextSuffix}`,
    ...(conflict ? { conflict } : {}),
  }
}

const VALID_RECORD_KINDS = new Set<RecordKind>([
  'experiment',
  'observation',
  'measurement',
  'discussion',
  'plan',
  'todo',
  'note',
  'reservation',
])

const VALID_EVENT_KINDS = new Set(['observation', 'measurement', 'return', 'note'])

const DETAIL_ONLY_KEYS = [
  'kind',
  'body',
  'sections',
  'occurred',
  'execution',
  'filing',
  'sourceRefs',
  'relatedIds',
  'events',
  'createdAt',
  'modifiedAt',
  'mergedInto',
  'mergedIds',
] as const

function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  if (Object.getOwnPropertySymbols(value).length > 0) return false
  return true
}

function canonicalOccurredSig(occ: Occurred): string {
  return JSON.stringify([occ.precision, occ.localDate, occ.localTime ?? null, occ.zone ?? null])
}

function isValidEventEntry(value: unknown): value is RecordDetail['events'][number] {
  if (!isPlainRecordObject(value)) return false
  if (
    !isValidUuidV4(value.id) ||
    typeof value.kind !== 'string' ||
    !VALID_EVENT_KINDS.has(value.kind) ||
    typeof value.body !== 'string' ||
    value.body.length === 0 ||
    typeof value.recordedAt !== 'string' ||
    value.recordedAt.length === 0 ||
    !isPlainRecordObject(value.occurred) ||
    !isValidEvidenceOccurred(value.occurred as Occurred)
  ) {
    return false
  }
  return true
}

function canonicalRefsListSig(refs: readonly SourceRef[] | undefined): string {
  return JSON.stringify((refs ?? []).map(canonicalSourceRefKey))
}

function canonicalRelatedSetSig(ids: readonly string[]): string {
  return JSON.stringify(Array.from(new Set(ids)).sort())
}

function detailMatchesExpectedSnapshot(
  detail: RecordDetail,
  expected: RecordRevisionSnapshot,
): boolean {
  if (detail.body !== expected.body) return false
  for (const key of DIFF_SECTION_KEYS) {
    if ((detail.sections[key] ?? '') !== (expected.sections[key] ?? '')) {
      return false
    }
  }
  if (canonicalOccurredSig(detail.occurred) !== canonicalOccurredSig(expected.occurred)) {
    return false
  }
  if (detail.execution !== expected.execution) return false
  if (detail.filing !== expected.filing) return false
  if (
    canonicalRefsListSig(dedupeSourceRefs(detail.sourceRefs)) !==
    canonicalRefsListSig(dedupeSourceRefs(expected.sourceRefs))
  ) {
    return false
  }
  if (canonicalRelatedSetSig(detail.relatedIds) !== canonicalRelatedSetSig(expected.relatedIds)) {
    return false
  }
  return true
}

function eventsPreserveHistory(
  previousEvents: readonly RecordDetail['events'][number][],
  nextEvents: readonly RecordDetail['events'][number][],
): boolean {
  if (nextEvents.length < previousEvents.length) return false
  const nextById = new Map<string, { idx: number, event: RecordDetail['events'][number] }>()
  for (let i = 0; i < nextEvents.length; i += 1) {
    const ev = nextEvents[i]!
    if (nextById.has(ev.id)) return false
    nextById.set(ev.id, { idx: i, event: ev })
  }
  let lastIdx = -1
  for (const prev of previousEvents) {
    const found = nextById.get(prev.id)
    if (!found || found.idx <= lastIdx) return false
    lastIdx = found.idx
    if (
      found.event.kind !== prev.kind ||
      found.event.body !== prev.body ||
      found.event.recordedAt !== prev.recordedAt ||
      canonicalOccurredSig(found.event.occurred) !== canonicalOccurredSig(prev.occurred) ||
      canonicalRefsListSig(found.event.sourceRefs) !== canonicalRefsListSig(prev.sourceRefs)
    ) {
      return false
    }
  }
  return true
}

export function isRecordDetailReceipt(value: unknown): value is RecordDetail {
  try {
    if (!isPlainRecordObject(value)) return false
    if (!Check(recordDetailSchema, value)) return false
    return (
      isValidEvidenceOccurred(value.occurred as Occurred) &&
      Array.isArray(value.events) &&
      value.events.every(isValidEventEntry)
    )
  } catch {
    return false
  }
}

export type PatchReceiptValidationOptions = {
  readonly forbiddenRevisionIds?: readonly string[] | undefined
  readonly existingRunId?: string | undefined
  readonly expectCountedRun?: boolean | undefined
  readonly expectedKind?: RecordKind | undefined
  readonly expectedPreservedEvents?: readonly RecordDetail['events'][number][] | undefined
  readonly expectedSnapshot?: RecordRevisionSnapshot | undefined
}

export function validatePatchMutationReceipt(
  receipt: unknown,
  expectedRecordId: string,
  expectedNextVersion: number,
  options?: PatchReceiptValidationOptions | undefined,
):
  | {
      readonly ok: true
      readonly version: number
      readonly revisionId: string
      readonly runId?: string | undefined
      readonly detail?: RecordDetail | undefined
    }
  | { readonly ok: false, readonly code: 'INVALID_RECEIPT', readonly message: string } {
  const fail = (): {
    readonly ok: false
    readonly code: 'INVALID_RECEIPT'
    readonly message: string
  } => ({
    ok: false,
    code: 'INVALID_RECEIPT',
    message: ALLOWED_ERROR_MESSAGES.INVALID_RECEIPT!,
  })

  try {
    if (!isPlainRecordObject(receipt)) return fail()
    const recordId = receipt.recordId
    const version = receipt.version
    const revisionId = receipt.revisionId
    const rawRunId = receipt.runId

    if (
      recordId !== expectedRecordId ||
      version !== expectedNextVersion ||
      !isValidUuidV4(revisionId) ||
      (rawRunId !== undefined && !isValidUuidV4(rawRunId))
    ) {
      return fail()
    }

    if (options?.forbiddenRevisionIds) {
      const revLower = revisionId.toLowerCase()
      for (const oldRev of options.forbiddenRevisionIds) {
        if (typeof oldRev === 'string' && oldRev.toLowerCase() === revLower) {
          return fail()
        }
      }
    }

    const runId = typeof rawRunId === 'string' ? rawRunId : undefined
    const hasDetailKeys = DETAIL_ONLY_KEYS.some((key) =>
      Object.prototype.hasOwnProperty.call(receipt, key),
    )

    // Immutable runId invariant: once assigned, runId MUST remain present & unchanged in BOTH
    // minimal RecordReceipt and full RecordDetail (matches A05 server/src/records/store.ts).
    if (options?.existingRunId !== undefined) {
      if (runId !== options.existingRunId) {
        return fail()
      }
    } else if (options?.expectCountedRun === true && runId === undefined) {
      return fail()
    } else if (options?.expectCountedRun === false && runId !== undefined) {
      return fail()
    }

    if (hasDetailKeys) {
      if (!isRecordDetailReceipt(receipt)) {
        return fail()
      }
      if (options?.expectedKind !== undefined && receipt.kind !== options.expectedKind) {
        return fail()
      }
      if (
        options?.expectedSnapshot !== undefined &&
        !detailMatchesExpectedSnapshot(receipt, options.expectedSnapshot)
      ) {
        return fail()
      }
      if (
        options?.expectedPreservedEvents &&
        options.expectedPreservedEvents.length > 0 &&
        !eventsPreserveHistory(options.expectedPreservedEvents, receipt.events)
      ) {
        return fail()
      }
      return {
        ok: true,
        version: receipt.version,
        revisionId: receipt.revisionId,
        ...(runId !== undefined ? { runId } : {}),
        detail: receipt,
      }
    }

    if (!Check(recordReceiptSchema, receipt)) {
      return fail()
    }

    return {
      ok: true,
      version: expectedNextVersion,
      revisionId,
      ...(runId !== undefined ? { runId } : {}),
    }
  } catch {
    return fail()
  }
}

export type CreateReceiptValidationOptions = {
  readonly forbiddenRecordIds?: readonly string[] | undefined
  readonly forbiddenRevisionIds?: readonly string[] | undefined
  readonly forbiddenRunIds?: readonly string[] | undefined
  readonly expectCountedRun?: boolean | undefined
}

export function validateCreateMutationReceipt(
  receipt: unknown,
  options?: CreateReceiptValidationOptions | undefined,
):
  | { readonly ok: true, readonly receipt: RecordReceipt }
  | { readonly ok: false, readonly code: 'INVALID_RECEIPT', readonly message: string } {
  const fail = (): {
    readonly ok: false
    readonly code: 'INVALID_RECEIPT'
    readonly message: string
  } => ({
    ok: false,
    code: 'INVALID_RECEIPT',
    message: ALLOWED_ERROR_MESSAGES.INVALID_RECEIPT!,
  })

  try {
    if (!isPlainRecordObject(receipt)) return fail()
    const recordId = receipt.recordId
    const version = receipt.version
    const revisionId = receipt.revisionId
    const rawRunId = receipt.runId

    if (
      !isValidUuidV4(recordId) ||
      version !== 1 ||
      !isValidUuidV4(revisionId) ||
      (rawRunId !== undefined && !isValidUuidV4(rawRunId))
    ) {
      return fail()
    }

    if (options?.forbiddenRecordIds) {
      const idLower = recordId.toLowerCase()
      for (const forbidden of options.forbiddenRecordIds) {
        if (typeof forbidden === 'string' && forbidden.toLowerCase() === idLower) {
          return fail()
        }
      }
    }
    if (options?.forbiddenRevisionIds) {
      const revLower = revisionId.toLowerCase()
      for (const forbidden of options.forbiddenRevisionIds) {
        if (typeof forbidden === 'string' && forbidden.toLowerCase() === revLower) {
          return fail()
        }
      }
    }
    if (typeof rawRunId === 'string') {
      if (options?.expectCountedRun === false) return fail()
      if (options?.forbiddenRunIds) {
        const runLower = rawRunId.toLowerCase()
        for (const forbidden of options.forbiddenRunIds) {
          if (typeof forbidden === 'string' && forbidden.toLowerCase() === runLower) {
            return fail()
          }
        }
      }
    }

    if (!Check(recordReceiptSchema, receipt)) {
      return fail()
    }

    return {
      ok: true,
      receipt: {
        recordId,
        version,
        revisionId,
        ...(typeof rawRunId === 'string' ? { runId: rawRunId } : {}),
      },
    }
  } catch {
    return fail()
  }
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(',')}}`
}

/**
 * Value-based conflict signature so parent re-renders passing structuredClone(activeConflict)
 * keep user choices intact, while any genuine version/content change is detected immediately.
 */
export function buildActiveConflictSignature(conflict: ActiveRevisionConflict | null | undefined): string {
  if (!conflict) return 'none'
  return stableSerialize({
    recordId: conflict.recordId,
    baseVersion: conflict.baseVersion,
    currentVersion: conflict.currentVersion,
    base: conflict.base,
    local: conflict.local,
    current: conflict.current,
    subsequentRevisions: conflict.subsequentRevisions ?? [],
  })
}

export function resolveEvidenceCards(
  sourceRefs: readonly SourceRef[],
  sourceVersions: readonly SourceDetail[],
  pageAssets: readonly SourcePagePreviewAsset[],
  compareVersionByRefKey: Readonly<Record<string, number>>,
): readonly ResolvedEvidenceCard[] {
  return sourceRefs.map((ref) => {
    const key = canonicalSourceRefKey(ref)
    const geometries: PageImageGeometry[] = pageAssets
      .filter((asset) => asset.sourceId === ref.sourceId && asset.version === ref.version)
      .map((asset) => ({
        page: asset.page,
        rawWidth: asset.rawWidth,
        rawHeight: asset.rawHeight,
        orientation: asset.orientation,
      }))

    const resolved = resolvePinnedSourceRef(ref, sourceVersions, {
      contextCodePoints: 18,
      pageGeometries: geometries,
    })

    const availableVersions = Array.from(
      new Set(
        sourceVersions
          .filter((detail) => detail.sourceId === ref.sourceId)
          .map((detail) => detail.version),
      ),
    ).sort((a, b) => a - b)

    const requestedCompare = compareVersionByRefKey[key]
    const compareVersion =
      requestedCompare !== undefined && availableVersions.includes(requestedCompare)
        ? requestedCompare
        : ref.version

    const projection =
      availableVersions.length > 0
        ? projectSourceRefToTargetVersion(ref, sourceVersions, compareVersion)
        : null

    let previewAsset: SourcePagePreviewAsset | null = null
    if (resolved.ok && (resolved.precision === 'page' || resolved.precision === 'region')) {
      const matchingAssets = pageAssets.filter(
        (asset) =>
          asset.sourceId === ref.sourceId &&
          asset.version === ref.version &&
          asset.page === resolved.page,
      )
      if (matchingAssets.length === 1) {
        previewAsset = matchingAssets[0]!
      } else if (matchingAssets.length > 1) {
        const first = matchingAssets[0]!
        const allIdentical = matchingAssets.every(
          (asset) =>
            asset.imageUrl === first.imageUrl &&
            asset.rawWidth === first.rawWidth &&
            asset.rawHeight === first.rawHeight &&
            asset.orientation === first.orientation,
        )
        previewAsset = allIdentical ? first : null
      }
    }

    return {
      key,
      ref,
      resolved,
      availableVersions,
      compareVersion,
      projection,
      previewAsset,
    }
  })
}

export function getExifCssTransform(orientation: ExifOrientation): {
  readonly transform: string
  readonly label: string
  readonly swapsAxes: boolean
} {
  switch (orientation) {
    case 1:
      return { transform: 'none', label: 'EXIF 1（正常 0°）', swapsAxes: false }
    case 2:
      return { transform: 'scaleX(-1)', label: 'EXIF 2（水平镜像）', swapsAxes: false }
    case 3:
      return { transform: 'rotate(180deg)', label: 'EXIF 3（旋转 180°）', swapsAxes: false }
    case 4:
      return { transform: 'scaleY(-1)', label: 'EXIF 4（垂直镜像）', swapsAxes: false }
    case 5:
      return { transform: 'rotate(90deg) scaleY(-1)', label: 'EXIF 5（转置）', swapsAxes: true }
    case 6:
      return { transform: 'rotate(90deg)', label: 'EXIF 6（顺时针 90°）', swapsAxes: true }
    case 7:
      return { transform: 'rotate(270deg) scaleY(-1)', label: 'EXIF 7（反转置）', swapsAxes: true }
    case 8:
      return { transform: 'rotate(270deg)', label: 'EXIF 8（逆时针 90°）', swapsAxes: true }
  }
}
