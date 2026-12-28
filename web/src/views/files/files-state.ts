import {
  MAX_PATH_PREVIEW_ENTRIES,
  applyAmbiguityResolution,
  buildPathHierarchyTree,
  countPathCodePoints,
  extractBasenameFromRawName,
  isBrowserFakePath,
  isUnsafePathSegment,
  isValidCaptureTimestamp,
  normalizePathLocator,
  validatePathTextCharacters,
  type AmbiguityResolutionDecision,
  type DirectoryIntakePreview,
  type PathEntryAvailability,
  type PathHierarchyNode,
  type PathIssue,
  type PathMatchCandidate,
  type PathPreviewSummary,
  type PathTimestampRecord,
  type PreviewedPathEntry,
  type RawPathFileInput,
} from '../../../../modules/paths/index.ts'
import type {
  ExistingFileAvailability,
  ExistingFileReference,
  ExistingFilesFilter,
  FilesPreviewFilter,
} from './types.ts'

export const MAX_DEVICE_LABEL_CODE_POINTS = 255 as const
export const MAX_RELOCATION_REASON_CODE_POINTS = 500 as const

const UNSAFE_DISPLAY_CHAR_RE = /[\u0000-\u001F\u007F-\u009F\u2028-\u202E\u2066-\u2069]/g

/**
 * Replaces stateful bidirectional overrides/isolates (`\u202A-\u202E`, `\u2066-\u2069`) and
 * control/NUL/line-separator characters (`\u0000-\u001F`, `\u007F-\u009F`, `\u2028`, `\u2029`)
 * with explicit `[U+XXXX]` markers for safe UI display while leaving benign directional marks
 * (`\u200E`, `\u200F`, `\u061C`) and printable text intact (so `<bdi>` isolates them cleanly
 * without mutating stored data).
 */
const DEFINITE_REJECTION_HTTP_STATUSES = new Set<number>([
  400, 401, 403, 404, 405, 409, 410, 412, 422,
])

const DEFINITE_REJECTION_CODES = new Set<string>([
  'BAD_REQUEST',
  'CONFLICT',
  'FORBIDDEN',
  'INVALID_ARGUMENT',
  'INVALID_INPUT',
  'INVALID_STATE',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
  'REJECTED',
  'UNAUTHORIZED',
  'UNPROCESSABLE_ENTITY',
  'VALIDATION_ERROR',
  'VERSION_CONFLICT',
])

const UNCERTAIN_ERROR_NAMES = new Set<string>([
  'TypeError',
  'AbortError',
  'TimeoutError',
  'NetworkError',
])

const UNCERTAIN_CODE_RE =
  /(?:TIMEOUT|TIMEDOUT|NETWORK|ABORT|ECONN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EPIPE|EAI_AGAIN|FETCH|SOCKET|RESET|UNAVAILABLE|GATEWAY|INTERNAL|UNKNOWN)/i

const UNCERTAIN_MESSAGE_RE =
  /(?:failed to fetch|network\s*(?:error|fail)|fetch\s*failed|load failed|timed?\s*out|abort(?:ed)?|econnreset|etimedout|socket hang up|50[0234]|gateway timeout|service unavailable)/i

export type MutationFailureClassification = 'definite_rejection' | 'uncertain'

/**
 * Classifies a failed mutation callback fail-closed:
 * - Returns `'uncertain'` for network/fetch/timeout/5xx/408/0/plain Errors, conflicting wrappers,
 *   or unreadable/throwing getters (bounded depth + WeakSet cycle guard).
 * - Returns `'definite_rejection'` ONLY when explicit structured 4xx/non-persistence metadata
 *   is present AND zero uncertain/transport/5xx/unreadable signals appear anywhere in the graph.
 */
export function classifyMutationFailure(error: unknown): MutationFailureClassification {
  if (error === null || error === undefined || typeof error !== 'object') {
    return 'uncertain'
  }

  const visited = new WeakSet<object>()
  let sawDefiniteRejection = false
  let sawUncertain = false

  const inspect = (node: unknown, depth: number): void => {
    if (sawUncertain || depth > 6) {
      if (depth > 6) sawUncertain = true
      return
    }
    if (node === null || node === undefined || typeof node !== 'object') return
    if (visited.has(node)) return
    visited.add(node)

    const safeRead = (
      key: string,
    ): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
      try {
        return { ok: true, value: Reflect.get(node, key) }
      } catch {
        return { ok: false }
      }
    }

    const nameProp = safeRead('name')
    if (!nameProp.ok) {
      sawUncertain = true
      return
    }
    if (typeof nameProp.value === 'string' && UNCERTAIN_ERROR_NAMES.has(nameProp.value)) {
      sawUncertain = true
      return
    }

    const persistedProp = safeRead('persisted')
    if (!persistedProp.ok) {
      sawUncertain = true
      return
    }
    if (persistedProp.value === true) {
      sawUncertain = true
      return
    }
    if (persistedProp.value === false) {
      sawDefiniteRejection = true
    }

    for (const statusKey of ['status', 'statusCode', 'httpStatus']) {
      const prop = safeRead(statusKey)
      if (!prop.ok) {
        sawUncertain = true
        return
      }
      if (typeof prop.value === 'number') {
        if (!Number.isFinite(prop.value) || prop.value <= 0 || prop.value === 408 || prop.value >= 500) {
          sawUncertain = true
          return
        }
        if (DEFINITE_REJECTION_HTTP_STATUSES.has(prop.value)) {
          sawDefiniteRejection = true
        } else {
          sawUncertain = true
          return
        }
      }
    }

    const codeProp = safeRead('code')
    if (!codeProp.ok) {
      sawUncertain = true
      return
    }
    if (typeof codeProp.value === 'string' && codeProp.value.trim().length > 0) {
      const normalizedCode = codeProp.value.trim().toUpperCase()
      if (UNCERTAIN_CODE_RE.test(normalizedCode)) {
        sawUncertain = true
        return
      }
      if (DEFINITE_REJECTION_CODES.has(normalizedCode)) {
        sawDefiniteRejection = true
      }
    }

    const messageProp = safeRead('message')
    if (!messageProp.ok) {
      sawUncertain = true
      return
    }
    if (typeof messageProp.value === 'string' && UNCERTAIN_MESSAGE_RE.test(messageProp.value)) {
      sawUncertain = true
      return
    }

    for (const childKey of ['cause', 'error', 'response', 'originalError']) {
      const childProp = safeRead(childKey)
      if (!childProp.ok) {
        sawUncertain = true
        return
      }
      if (childProp.value !== null && childProp.value !== undefined && typeof childProp.value === 'object') {
        inspect(childProp.value, depth + 1)
        if (sawUncertain) return
      }
    }
  }

  inspect(error, 0)
  return !sawUncertain && sawDefiniteRejection ? 'definite_rejection' : 'uncertain'
}

export function formatSafeDisplayText(text: string): string {
  return text.replace(
    UNSAFE_DISPLAY_CHAR_RE,
    (ch) => `[U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}]`,
  )
}

export type FormattedTimestampTriplet = {
  readonly hasAny: boolean
  readonly captured: string
  readonly occurred: string
  readonly synced: string
}

export type ManualLocatorValidationResult =
  | {
      readonly ok: true
      readonly normalizedLocator: string
      readonly basename: string
      readonly directory: string
      readonly isAbsoluteLike: boolean
      readonly device?: string | undefined
    }
  | {
      readonly ok: false
      readonly field: 'locator' | 'device'
      readonly error: string
      readonly issues: readonly PathIssue[]
    }

export type ExternalRelocationValidationResult =
  | {
      readonly ok: true
      readonly normalizedLocator: string
      readonly device?: string | undefined
      readonly reason?: string | undefined
    }
  | {
      readonly ok: false
      readonly field: 'locator' | 'device' | 'reason'
      readonly error: string
      readonly issues: readonly PathIssue[]
    }

export type EffectiveDirectoryPreview = {
  readonly entries: readonly PreviewedPathEntry[]
  readonly tree: readonly PathHierarchyNode[]
  readonly summary: PathPreviewSummary
  readonly issues: readonly PathIssue[]
  readonly ambiguousStageEntries: readonly PreviewedPathEntry[]
  readonly resolvedAmbiguityCount: number
}

export type ExistingFileStatusMeta = {
  readonly label: string
  readonly tone: 'managed' | 'external' | 'other_device' | 'missing'
  readonly detail: string
}

export type BrowserFileWithRelativePath = File & {
  readonly webkitRelativePath?: string | undefined
}

export type ConvertedBrowserFilesResult = {
  readonly inputs: readonly RawPathFileInput[]
  readonly managedFilesByEntryId: ReadonlyMap<string, File>
}

export type PendingRelocateSnapshot = {
  readonly fileId: string
  readonly expectedVersion: number
  readonly sourceId: string
  readonly availabilityAtOpen: ExistingFileAvailability
  readonly relativePathAtOpen: string
  readonly deviceAtOpen: string
  readonly labelAtOpen: string
  readonly requestToken: number
  readonly batchKeyAtOpen?: string | number | undefined
  readonly batchEpochAtOpen?: number | undefined
}

export type RelocateTargetValidityResult =
  | {
      readonly valid: true
      readonly liveFile: ExistingFileReference
    }
  | {
      readonly valid: false
      readonly reason: string
    }

export function buildInputItemFingerprint(raw: RawPathFileInput): string {
  return JSON.stringify([
    raw.name,
    raw.relativePath ?? '',
    raw.locator ?? '',
    raw.device ?? '',
    raw.bytes ?? null,
    raw.mediaType ?? '',
    raw.sha256 ?? '',
    raw.origin ?? '',
    raw.externalOnly === true ? '1' : '0',
    raw.permissionDenied === true ? '1' : '0',
    raw.hasRealPath === false ? '0' : '1',
    raw.line ?? null,
    raw.timestamps?.capturedAt ?? null,
    raw.timestamps?.occurred?.localDate ?? null,
    raw.timestamps?.occurred?.localTime ?? null,
    raw.timestamps?.occurred?.zone ?? null,
    raw.timestamps?.occurred?.precision ?? null,
    raw.timestamps?.syncedAt ?? null,
  ])
}

/**
 * Mirrors modules/paths/preview.ts unique entryId allocation so every edit/remove/id-allocation
 * targets the exact unique entry even when explicit `path-entry-N` or duplicate explicit IDs exist.
 */
export function resolveAllocatedInputEntryIds(
  inputs: readonly RawPathFileInput[],
  maxEntries: number = MAX_PATH_PREVIEW_ENTRIES,
): readonly string[] {
  const boundedInputs = inputs.length > maxEntries ? inputs.slice(0, maxEntries) : inputs
  const reservedExplicitIds = new Set<string>()
  for (const raw of boundedInputs) {
    const explicit = raw.id?.trim()
    if (explicit) reservedExplicitIds.add(explicit)
  }

  const allocatedIds = new Set<string>()
  let autoEntrySeq = 1
  const resolved: string[] = []

  for (const raw of boundedInputs) {
    const explicit = raw.id?.trim()
    if (explicit && explicit.length > 0) {
      if (!allocatedIds.has(explicit)) {
        allocatedIds.add(explicit)
        resolved.push(explicit)
      } else {
        let dupSuffix = 2
        let candidateId = `${explicit}#dup-${dupSuffix}`
        while (allocatedIds.has(candidateId) || reservedExplicitIds.has(candidateId)) {
          dupSuffix += 1
          candidateId = `${explicit}#dup-${dupSuffix}`
        }
        allocatedIds.add(candidateId)
        resolved.push(candidateId)
      }
      continue
    }

    let candidateId = `path-entry-${autoEntrySeq}`
    while (allocatedIds.has(candidateId) || reservedExplicitIds.has(candidateId)) {
      autoEntrySeq += 1
      candidateId = `path-entry-${autoEntrySeq}`
    }
    allocatedIds.add(candidateId)
    autoEntrySeq += 1
    resolved.push(candidateId)
  }

  return resolved
}

export function evaluateRelocateTargetValidity(
  snapshot: Pick<
    PendingRelocateSnapshot,
    | 'fileId'
    | 'expectedVersion'
    | 'sourceId'
    | 'availabilityAtOpen'
    | 'relativePathAtOpen'
    | 'deviceAtOpen'
  >,
  liveFiles: readonly ExistingFileReference[],
  options: {
    readonly disabled: boolean
    readonly hasRelocateHandler: boolean
  },
): RelocateTargetValidityResult {
  if (options.disabled || !options.hasRelocateHandler) {
    return {
      valid: false,
      reason: '操作权限已撤销或界面已禁用，旧重新定位确认已废弃。',
    }
  }

  const liveFile = liveFiles.find((file) => file.id === snapshot.fileId)
  if (!liveFile) {
    return {
      valid: false,
      reason: '目标文件已不在当前清单中，旧重新定位确认已废弃。',
    }
  }
  if (liveFile.availability === 'managed') {
    return {
      valid: false,
      reason: '该原件已转为托管原件，无需重新定位外部位置，旧确认已废弃。',
    }
  }
  if (liveFile.version !== snapshot.expectedVersion) {
    return {
      valid: false,
      reason: `原件版本已变更为 v${liveFile.version}（原打开时为 v${snapshot.expectedVersion}），旧确认已废弃。`,
    }
  }
  if (liveFile.sourceId !== snapshot.sourceId) {
    return {
      valid: false,
      reason: '原件来源标识已变化，旧重新定位确认已废弃。',
    }
  }
  if (liveFile.availability !== snapshot.availabilityAtOpen) {
    return {
      valid: false,
      reason: '原件可用性状态已变化，旧重新定位确认已废弃。',
    }
  }
  if (
    liveFile.relativePath !== snapshot.relativePathAtOpen ||
    liveFile.device !== snapshot.deviceAtOpen
  ) {
    return {
      valid: false,
      reason: '原件登记位置或所在设备已变化，旧重新定位确认已废弃。',
    }
  }

  return { valid: true, liveFile }
}

export function formatFileBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '未知大小'
  }
  if (bytes < 1024) {
    return `${Math.trunc(bytes)} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}

export function formatCapturedTime(capturedAt: string | null | undefined): string {
  if (typeof capturedAt === 'string' && capturedAt.trim().length > 0) {
    return capturedAt.trim()
  }
  return '未记录'
}

export function formatOccurredTime(occurred: PathTimestampRecord['occurred']): string {
  if (!occurred || occurred.precision === 'unknown' || !occurred.localDate) {
    return '日期待补'
  }
  if (occurred.precision === 'day') {
    return occurred.localDate
  }
  const timePart = occurred.localTime ? ` ${occurred.localTime}` : ''
  const zonePart = occurred.zone ? `（${occurred.zone}）` : ''
  return `${occurred.localDate}${timePart}${zonePart}`
}

export function formatSyncedTime(syncedAt: string | null | undefined): string {
  if (typeof syncedAt === 'string' && syncedAt.trim().length > 0) {
    return syncedAt.trim()
  }
  return '待同步'
}

/**
 * Formats capture, scientific occurred, and server sync timestamps strictly separately.
 * Never conflates or falls back across the three time semantics.
 */
export function formatTimestampTriplet(
  timestamps: PathTimestampRecord | undefined,
): FormattedTimestampTriplet {
  const hasAny = Boolean(
    timestamps &&
      (timestamps.capturedAt !== undefined ||
        timestamps.occurred !== undefined ||
        timestamps.syncedAt !== undefined),
  )
  return {
    hasAny,
    captured: formatCapturedTime(timestamps?.capturedAt),
    occurred: formatOccurredTime(timestamps?.occurred),
    synced: formatSyncedTime(timestamps?.syncedAt),
  }
}

export function computeEffectivePreview(
  preview: DirectoryIntakePreview,
  resolutions: Readonly<Record<string, AmbiguityResolutionDecision>> | undefined,
): EffectiveDirectoryPreview {
  let matchedCount = 0
  let ambiguousCount = 0
  let unmatchedCount = 0
  let resolvedAmbiguityCount = 0

  const entries: PreviewedPathEntry[] = preview.entries.map((entry) => {
    const decision = resolutions?.[entry.entryId]
    const resolved = decision ? applyAmbiguityResolution(entry, decision) : entry

    if (entry.matchCandidates.length > 1 && resolved.matchStatus !== 'ambiguous') {
      resolvedAmbiguityCount += 1
    }

    if (resolved.matchStatus === 'matched') matchedCount += 1
    else if (resolved.matchStatus === 'ambiguous') ambiguousCount += 1
    else unmatchedCount += 1

    return resolved
  })

  const ambiguousStageEntries = entries.filter((entry) => entry.matchCandidates.length > 1)

  return {
    entries,
    tree: buildPathHierarchyTree(entries),
    summary: {
      ...preview.summary,
      matchedCount,
      ambiguousCount,
      unmatchedCount,
    },
    issues: preview.issues,
    ambiguousStageEntries,
    resolvedAmbiguityCount,
  }
}

/**
 * Validates manual locator edits and rejects empty, leading/trailing whitespace,
 * traversal (`..`), NUL, lone surrogates, control/bidi chars, `C:\fakepath\`,
 * and >4096 code points. Never fabricates a local absolute path.
 * When `expectManagedRelativeName` is provided and the input is a relative path,
 * enforces strict managed directory rules (canonical forward slashes, no `.`/empty segments,
 * segment/depth/UTF-16 limits) and exact leaf filename parity with the original file.
 */
export function validateManualLocatorEdit(
  rawLocator: string,
  rawDevice?: string | undefined,
  options: { readonly expectManagedRelativeName?: string | undefined } = {},
): ManualLocatorValidationResult {
  const trimmedDevice = rawDevice?.trim() ?? ''
  if (trimmedDevice.length > 0) {
    const deviceIssues = validatePathTextCharacters(trimmedDevice)
    if (deviceIssues.length > 0) {
      return {
        ok: false,
        field: 'device',
        error: deviceIssues[0]!.message,
        issues: deviceIssues,
      }
    }
    const deviceCp = countPathCodePoints(trimmedDevice)
    if (deviceCp > MAX_DEVICE_LABEL_CODE_POINTS) {
      return {
        ok: false,
        field: 'device',
        error: `设备名称长度（${deviceCp}）超出上限 ${MAX_DEVICE_LABEL_CODE_POINTS}。`,
        issues: [
          {
            code: 'locator_too_long',
            severity: 'error',
            message: `设备名称长度（${deviceCp}）超出上限 ${MAX_DEVICE_LABEL_CODE_POINTS}。`,
          },
        ],
      }
    }
  }

  const normalized = normalizePathLocator(rawLocator, {
    allowAbsolute: true,
    trimOuterWhitespace: false,
  })
  if (!normalized.ok) {
    const firstMessage =
      normalized.issues[0]?.message ?? '路径格式无效，请填写有效的相对路径或设备内真实位置。'
    return {
      ok: false,
      field: 'locator',
      error: firstMessage,
      issues: normalized.issues,
    }
  }

  // Defense-in-depth: also reject `..` in UNC host/share segments (e.g. `//host/../share`).
  const rawSegments = rawLocator.replace(/\\/g, '/').split('/')
  if (rawSegments.some((segment) => segment === '..')) {
    const issue: PathIssue = {
      code: 'path_traversal',
      severity: 'error',
      message: '路径包含越界上级段（..），已拒绝该路径。',
    }
    return {
      ok: false,
      field: 'locator',
      error: issue.message,
      issues: [issue],
    }
  }

  if (!normalized.isAbsoluteLike && options.expectManagedRelativeName !== undefined) {
    const strictRel = normalizePathLocator(rawLocator, {
      allowAbsolute: false,
      trimOuterWhitespace: false,
    })
    if (!strictRel.ok) {
      const firstMessage =
        strictRel.issues[0]?.message ??
        '托管相对路径不符合目录规范，请使用正斜杠且不含反斜杠、空段或 . 段。'
      return {
        ok: false,
        field: 'locator',
        error: firstMessage,
        issues: strictRel.issues,
      }
    }
    if (strictRel.basename !== options.expectManagedRelativeName) {
      const issue: PathIssue = {
        code: 'path_traversal',
        severity: 'error',
        message: `托管相对路径末尾文件名「${strictRel.basename}」与原文件名「${options.expectManagedRelativeName}」不一致；若仅登记外部位置请填写完整设备路径。`,
      }
      return {
        ok: false,
        field: 'locator',
        error: issue.message,
        issues: [issue],
      }
    }
    return {
      ok: true,
      normalizedLocator: strictRel.normalized,
      basename: strictRel.basename,
      directory: strictRel.directory,
      isAbsoluteLike: false,
      ...(trimmedDevice.length > 0 ? { device: trimmedDevice } : {}),
    }
  }

  return {
    ok: true,
    normalizedLocator: normalized.normalized,
    basename: normalized.basename,
    directory: normalized.directory,
    isAbsoluteLike: normalized.isAbsoluteLike,
    ...(trimmedDevice.length > 0 ? { device: trimmedDevice } : {}),
  }
}

export function validateExternalRelocation(input: {
  readonly newLocator: string
  readonly device?: string | undefined
  readonly reason?: string | undefined
}): ExternalRelocationValidationResult {
  const locatorCheck = validateManualLocatorEdit(input.newLocator, input.device)
  if (!locatorCheck.ok) {
    return locatorCheck
  }

  const trimmedReason = input.reason?.trim() ?? ''
  if (trimmedReason.length > 0) {
    const reasonIssues = validatePathTextCharacters(trimmedReason)
    if (reasonIssues.length > 0) {
      return {
        ok: false,
        field: 'reason',
        error: reasonIssues[0]!.message,
        issues: reasonIssues,
      }
    }
    const reasonCp = countPathCodePoints(trimmedReason)
    if (reasonCp > MAX_RELOCATION_REASON_CODE_POINTS) {
      return {
        ok: false,
        field: 'reason',
        error: `变更原因长度（${reasonCp}）超出上限 ${MAX_RELOCATION_REASON_CODE_POINTS}。`,
        issues: [
          {
            code: 'locator_too_long',
            severity: 'error',
            message: `变更原因长度（${reasonCp}）超出上限 ${MAX_RELOCATION_REASON_CODE_POINTS}。`,
          },
        ],
      }
    }
  }

  return {
    ok: true,
    normalizedLocator: locatorCheck.normalizedLocator,
    ...(locatorCheck.device !== undefined ? { device: locatorCheck.device } : {}),
    ...(trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
  }
}

function findTargetInputIndex(
  inputs: readonly RawPathFileInput[],
  target: { readonly entryId: string, readonly orderIndex: number },
  maxEntries: number = MAX_PATH_PREVIEW_ENTRIES,
): number {
  const resolvedIds = resolveAllocatedInputEntryIds(inputs, maxEntries)

  if (target.orderIndex >= 0 && target.orderIndex < resolvedIds.length) {
    if (resolvedIds[target.orderIndex] === target.entryId) {
      return target.orderIndex
    }
  }

  let matchedIndex = -1
  let matchCount = 0
  for (let i = 0; i < resolvedIds.length; i += 1) {
    if (resolvedIds[i] === target.entryId) {
      matchedIndex = i
      matchCount += 1
      if (matchCount > 1) return -1
    }
  }
  return matchCount === 1 ? matchedIndex : -1
}

export function allocateUniqueInputIds(
  existingInputs: readonly RawPathFileInput[],
  prefix: string,
  count: number,
  nextSeq: () => number,
): readonly string[] {
  const used = new Set<string>(resolveAllocatedInputEntryIds(existingInputs))
  for (const item of existingInputs) {
    const explicit = item.id?.trim()
    if (explicit) used.add(explicit)
  }

  const allocated: string[] = []
  for (let i = 0; i < count; i += 1) {
    let candidate = `${prefix}-${nextSeq()}`
    while (used.has(candidate)) {
      candidate = `${prefix}-${nextSeq()}`
    }
    used.add(candidate)
    allocated.push(candidate)
  }
  return allocated
}

export function applyManualLocatorToInputs(
  inputs: readonly RawPathFileInput[],
  target: { readonly entryId: string, readonly orderIndex: number },
  validated: Extract<ManualLocatorValidationResult, { readonly ok: true }>,
  options: {
    readonly maxEntries?: number | undefined
    readonly maxFileBytes?: number | undefined
  } = {},
): readonly RawPathFileInput[] {
  const targetIndex = findTargetInputIndex(
    inputs,
    target,
    options.maxEntries ?? MAX_PATH_PREVIEW_ENTRIES,
  )
  if (targetIndex < 0) return inputs

  return inputs.map((item, idx) => {
    if (idx !== targetIndex) return item

    // Preserve the original file's own basename (even when stripping C:\fakepath\);
    // manual external locators MUST NEVER silently rename the original file.
    const cleanName = isBrowserFakePath(item.name)
      ? extractBasenameFromRawName(item.name) || validated.basename
      : item.name
    const overHardLimit =
      options.maxFileBytes !== undefined &&
      item.bytes !== null &&
      item.bytes !== undefined &&
      Number.isSafeInteger(item.bytes) &&
      item.bytes > options.maxFileBytes
    const keepExternal =
      validated.isAbsoluteLike === true ||
      item.permissionDenied === true ||
      item.externalOnly === true ||
      item.bytes == null ||
      overHardLimit

    const { relativePath: _prevRelativePath, device: _prevDevice, ...restItem } = item

    return {
      ...restItem,
      name: cleanName,
      relativePath: null,
      locator: validated.normalizedLocator,
      ...(validated.device !== undefined ? { device: validated.device } : {}),
      hasRealPath: true,
      permissionDenied: false,
      externalOnly: keepExternal,
      origin: 'manual_locator',
    }
  })
}

export function removeInputByEntry(
  inputs: readonly RawPathFileInput[],
  target: { readonly entryId: string, readonly orderIndex: number },
  options: { readonly maxEntries?: number | undefined } = {},
): readonly RawPathFileInput[] {
  const targetIndex = findTargetInputIndex(
    inputs,
    target,
    options.maxEntries ?? MAX_PATH_PREVIEW_ENTRIES,
  )
  if (targetIndex < 0) return inputs
  return inputs.filter((_, idx) => idx !== targetIndex)
}

export function convertBrowserFilesToInputs(
  files: readonly BrowserFileWithRelativePath[],
  origin: 'directory_picker' | 'file_picker' | 'drag_drop',
  options: {
    readonly device?: string | undefined
    readonly externalOnly?: boolean | undefined
    readonly idPrefix?: string | undefined
    readonly allocatedIds?: readonly string[] | undefined
  } = {},
): readonly RawPathFileInput[] {
  const prefix = options.idPrefix ?? `picked-${Date.now()}`
  const device = options.device?.trim() || undefined

  return files.map((file, idx) => {
    const rawRel = typeof file.webkitRelativePath === 'string' ? file.webkitRelativePath : ''
    const hasRawRel = rawRel.length > 0
    const hasFakeName = isBrowserFakePath(file.name)
    const hasFakeRel = hasRawRel && isBrowserFakePath(rawRel)
    // Preserve raw non-empty webkitRelativePath (including whitespace-only or fakepath traversal)
    // so previewDirectoryFiles surfaces errors instead of silently degrading into a clean bare file.
    const preservedRel = hasRawRel && !hasFakeName ? rawRel : null
    const hasTrustworthyRel = hasRawRel && rawRel.trim().length > 0 && !hasFakeRel && !hasFakeName
    const id = options.allocatedIds?.[idx] ?? `${prefix}-${idx + 1}`

    return {
      id,
      name: file.name,
      relativePath: preservedRel,
      ...(device !== undefined ? { device } : {}),
      bytes: Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : null,
      ...(file.type ? { mediaType: file.type } : {}),
      hasRealPath: hasTrustworthyRel,
      ...(options.externalOnly !== undefined ? { externalOnly: options.externalOnly } : {}),
      origin,
    }
  })
}

/**
 * Converts browser-picked/dropped File objects into RawPathFileInput metadata
 * while retaining opaque File handles ONLY for managed-eligible files (never
 * reading bytes, and never retaining File handles for external-only or over-hard-limit files).
 */
export function convertBrowserFilesWithHandles(
  files: readonly BrowserFileWithRelativePath[],
  origin: 'directory_picker' | 'file_picker' | 'drag_drop',
  options: {
    readonly device?: string | undefined
    readonly externalOnly?: boolean | undefined
    readonly idPrefix?: string | undefined
    readonly allocatedIds?: readonly string[] | undefined
    readonly maxManagedBytes?: number | undefined
  } = {},
): ConvertedBrowserFilesResult {
  const inputs = convertBrowserFilesToInputs(files, origin, options)
  const managedFilesByEntryId = new Map<string, File>()

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    const input = inputs[i]
    if (!file || !input || !input.id) continue
    if (options.externalOnly === true) continue
    if (isBrowserFakePath(file.name)) continue
    const rawRel = typeof file.webkitRelativePath === 'string' ? file.webkitRelativePath : ''
    if (rawRel.length > 0 && isBrowserFakePath(rawRel)) continue
    if (!Number.isSafeInteger(file.size) || file.size < 0) continue
    if (options.maxManagedBytes !== undefined && file.size > options.maxManagedBytes) continue
    managedFilesByEntryId.set(input.id, file)
  }

  return {
    inputs,
    managedFilesByEntryId,
  }
}

/**
 * Verifies that a held browser `File` handle strictly matches its previewed managed entry:
 * actual `File.name`, non-negative size within hard limit, exact byte-count parity, and
 * canonical relative path leaf parity when staging a managed directory.
 */
export function isManagedFileHandleMatchingEntry(
  entry: PreviewedPathEntry,
  file: File,
  maxFileBytes: number,
): boolean {
  if (
    entry.availability !== 'managed_candidate' ||
    entry.externalOnly ||
    entry.sizeBand === 'over_hard_limit'
  ) {
    return false
  }
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxFileBytes) {
    return false
  }
  if (entry.bytes !== null && file.size !== entry.bytes) {
    return false
  }
  if (file.name.length === 0 || file.name !== entry.basename) {
    return false
  }
  if (!isBrowserFakePath(entry.rawName) && file.name !== entry.rawName) {
    return false
  }
  if (entry.normalizedPath !== null) {
    const norm = normalizePathLocator(entry.normalizedPath, {
      allowAbsolute: false,
      trimOuterWhitespace: false,
    })
    if (
      !norm.ok ||
      norm.isAbsoluteLike ||
      norm.normalized !== entry.normalizedPath ||
      norm.basename !== file.name
    ) {
      return false
    }
  }
  return true
}

/**
 * Final defense-in-depth validator run right before `onStageManaged`: verifies every staged
 * managed entry's filename, held `File` handle parity, capture timestamp, valid canonical
 * relative path (when any entry carries a directory path), and zero directory/file collisions.
 */
export function validateManagedStageBatch(
  entries: readonly PreviewedPathEntry[],
  filesByEntryId: ReadonlyMap<string, File>,
  maxFileBytes: number,
): { readonly ok: true } | { readonly ok: false, readonly reason: string } {
  if (entries.length === 0) {
    return { ok: false, reason: '当前没有可暂存的托管原件。' }
  }

  const hasAnyDirectoryPath = entries.some((entry) => entry.normalizedPath !== null)
  type StageTrieNode = {
    children: Map<string, StageTrieNode>
    isLeaf: boolean
    hasDescendant: boolean
  }
  const createStageNode = (): StageTrieNode => ({
    children: new Map(),
    isLeaf: false,
    hasDescendant: false,
  })
  const trieRoot = createStageNode()
  const foldCache = new Map<string, string>()
  const foldSegment = (part: string): string => {
    const cached = foldCache.get(part)
    if (cached !== undefined) return cached
    const folded = part.normalize('NFC').toUpperCase().normalize('NFC')
    foldCache.set(part, folded)
    return folded
  }

  for (const entry of entries) {
    if (
      entry.availability !== 'managed_candidate' ||
      entry.externalOnly ||
      entry.sizeBand === 'over_hard_limit'
    ) {
      return {
        ok: false,
        reason: `条目「${entry.basename || entry.rawName}」不可作为托管原件暂存。`,
      }
    }

    if (
      typeof entry.timestamps?.capturedAt === 'string' &&
      !isValidCaptureTimestamp(entry.timestamps.capturedAt)
    ) {
      return {
        ok: false,
        reason: `条目「${entry.basename || entry.rawName}」的采集时间格式无效，已阻止托管暂存。`,
      }
    }

    const heldFile = filesByEntryId.get(entry.entryId)
    if (heldFile !== undefined && !isManagedFileHandleMatchingEntry(entry, heldFile, maxFileBytes)) {
      return {
        ok: false,
        reason: `本地文件「${heldFile.name}」与托管条目「${entry.basename || entry.rawName}」名称、大小或相对路径不一致，已阻止暂存。`,
      }
    }

    if (!hasAnyDirectoryPath) {
      if (
        entry.basename.length === 0 ||
        entry.basename !== entry.rawName ||
        /[\\/]/.test(entry.basename) ||
        isUnsafePathSegment(entry.basename, { enforceDirectoryLimits: true })
      ) {
        return {
          ok: false,
          reason: `托管文件名「${entry.basename || entry.rawName}」不合法，已阻止暂存。`,
        }
      }
      continue
    }

    if (entry.normalizedPath === null) {
      return {
        ok: false,
        reason: `托管目录批次不可混入无相对路径的裸文件「${entry.basename || entry.rawName}」。`,
      }
    }

    const norm = normalizePathLocator(entry.normalizedPath, {
      allowAbsolute: false,
      trimOuterWhitespace: false,
    })
    if (
      !norm.ok ||
      norm.isAbsoluteLike ||
      norm.normalized !== entry.normalizedPath ||
      norm.basename !== entry.basename ||
      norm.basename !== entry.rawName
    ) {
      return {
        ok: false,
        reason: `托管目录项「${entry.normalizedPath}」未通过相对路径或文件名一致性校验，已阻止暂存。`,
      }
    }

    let cur = trieRoot
    for (let i = 0; i < norm.segments.length; i += 1) {
      const foldedPart = foldSegment(norm.segments[i]!)
      let child = cur.children.get(foldedPart)
      if (!child) {
        child = createStageNode()
        cur.children.set(foldedPart, child)
      }
      if (i < norm.segments.length - 1) {
        if (child.isLeaf) {
          return {
            ok: false,
            reason: `托管目录路径「${entry.normalizedPath}」存在重复或目录/文件冲突，已阻止暂存。`,
          }
        }
        child.hasDescendant = true
      } else {
        if (child.isLeaf || child.hasDescendant) {
          return {
            ok: false,
            reason: `托管目录路径「${entry.normalizedPath}」存在重复或目录/文件冲突，已阻止暂存。`,
          }
        }
        child.isLeaf = true
      }
      cur = child
    }
  }

  return { ok: true }
}

export function filterPreviewEntries(
  entries: readonly PreviewedPathEntry[],
  filter: FilesPreviewFilter,
): readonly PreviewedPathEntry[] {
  switch (filter) {
    case 'all':
      return entries
    case 'same_name':
      return entries.filter((entry) => entry.sameNameGroup !== null)
    case 'ambiguous':
      return entries.filter((entry) => entry.matchStatus === 'ambiguous')
    case 'needs_manual':
      return entries.filter((entry) => entry.availability === 'needs_manual_locator')
    case 'permission_denied':
      return entries.filter((entry) => entry.availability === 'permission_denied')
    case 'external_only':
      return entries.filter((entry) => entry.availability === 'external_only')
    case 'managed_candidate':
      return entries.filter((entry) => entry.availability === 'managed_candidate')
    case 'invalid':
      return entries.filter((entry) => entry.availability === 'invalid')
  }
}

export function filterExistingFiles(
  files: readonly ExistingFileReference[],
  filter: ExistingFilesFilter,
): readonly ExistingFileReference[] {
  switch (filter) {
    case 'all':
      return files
    case 'managed':
      return files.filter((file) => file.availability === 'managed')
    case 'external':
      return files.filter((file) => file.availability === 'external')
    case 'other_device':
      return files.filter(
        (file) => file.availability === 'external' && file.isCurrentDevice === false,
      )
    case 'missing':
      return files.filter((file) => file.availability === 'missing')
  }
}

export function getExistingFileStatusMeta(file: ExistingFileReference): ExistingFileStatusMeta {
  if (file.availability === 'managed') {
    return {
      label: '托管原件',
      tone: 'managed',
      detail: '已托管保存原件，可直接打开与溯源。',
    }
  }
  if (file.availability === 'missing') {
    return {
      label: '外链缺失',
      tone: 'missing',
      detail: '原登记路径当前缺失或已移动，可重新定位并保留变更历史。',
    }
  }
  if (file.isCurrentDevice === false) {
    return {
      label: '需在原设备打开',
      tone: 'other_device',
      detail: `仅登记位置引用，需在原设备「${file.device}」打开。`,
    }
  }
  return {
    label: '仅位置引用',
    tone: 'external',
    detail: '仅登记文件位置，未上传原件字节。',
  }
}

export function getPreviewAvailabilityLabel(availability: PathEntryAvailability): string {
  switch (availability) {
    case 'managed_candidate':
      return '可托管原件'
    case 'external_only':
      return '仅位置引用'
    case 'needs_manual_locator':
      return '需补手工位置'
    case 'permission_denied':
      return '无权限读取'
    case 'invalid':
      return '路径无效'
  }
}

export function getCandidateKindLabel(kind: PathMatchCandidate['targetKind']): string {
  switch (kind) {
    case 'sample':
      return '样品'
    case 'measurement':
      return '测量'
    case 'run':
      return '运行'
    case 'record':
      return '记录'
    case 'folder':
      return '目录'
    case 'site':
      return '点位'
  }
}

export function getStageablePreviewEntries(entries: readonly PreviewedPathEntry[]): {
  readonly managedEntries: readonly PreviewedPathEntry[]
  readonly externalEntries: readonly PreviewedPathEntry[]
} {
  const managedEntries = entries.filter((entry) => entry.availability === 'managed_candidate')
  const externalEntries = entries.filter(
    (entry) =>
      entry.availability === 'external_only' ||
      (entry.availability === 'managed_candidate' && entry.normalizedPath !== null),
  )
  return { managedEntries, externalEntries }
}
