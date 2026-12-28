import type { SaveState, Session } from '../../../../contracts/core.ts'
import { validCaptureTime, validDirectory } from '../../../../contracts/directory.ts'
import { validDraft, type DraftInput, type DraftSnapshot } from '../../../../contracts/drafts.ts'
import { directoryPath } from '../../views/capture/directory-entry.ts'
import type {
  CaptureDraftState,
  CaptureLimits,
  CaptureSubmissionPayload,
} from '../../views/capture/index.ts'
import type { PendingItem } from '../../views/home/HomeContent.tsx'
import {
  buildExternalSource,
  buildIntakeManifest,
  countCodePoints,
  findForbiddenUnicode,
  generateLocalFileId,
  isValidLocalFileId,
  type IntakeProgress,
  type ManagedIntakeInput,
} from '../intake-files/index.ts'
import type {
  DraftBuildResult,
  DraftSaveErrorCode,
  NormalizedDraftError,
  PreparedDraftFile,
} from './types.ts'

const MAX_EXTERNAL_NOTE_CODE_POINTS = 4096
const VALID_FAILURE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

const SIMPLE_SAVE_STATES = new Set<string>(['unsaved', 'local', 'syncing', 'synced'])
const FORBIDDEN_OWN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

const ALLOWLISTED_ERROR_CODES: ReadonlyMap<string, DraftSaveErrorCode> = new Map([
  ['LOCAL_QUOTA', 'LOCAL_QUOTA'],
  ['STORAGE_FULL', 'STORAGE_FULL'],
  ['QUOTA_EXCEEDED', 'QUOTA_EXCEEDED'],
  ['LOCAL_WRITE_FAILED', 'LOCAL_WRITE_FAILED'],
  ['FILE_TOO_LARGE', 'FILE_TOO_LARGE'],
  ['SESSION_EXPIRED', 'SESSION_EXPIRED'],
  ['STALE_SESSION', 'STALE_SESSION'],
  ['FORBIDDEN', 'FORBIDDEN'],
  ['VERSION_CONFLICT', 'VERSION_CONFLICT'],
  ['OPERATION_REUSED', 'OPERATION_REUSED'],
  ['NETWORK_INTERRUPTED', 'NETWORK_INTERRUPTED'],
  ['RATE_LIMITED', 'RATE_LIMITED'],
  ['TEMPORARY_FAILURE', 'TEMPORARY_FAILURE'],
  ['INVALID_INPUT', 'INVALID_INPUT'],
  ['ABORT_ERR', 'CANCELLED'],
  ['CANCELLED', 'CANCELLED'],
  ['INVALID_RECEIPT', 'INVALID_RECEIPT'],
  ['UNKNOWN_FAILURE', 'UNKNOWN_FAILURE'],
])

export type DraftSnapshotCursor = {
  readonly draftId: string
  readonly committedVersion: number
  readonly saveState: SaveState
}

export type BuildDraftInputArgs = {
  readonly draftId: string
  readonly expectedVersion: number
  readonly payload: CaptureSubmissionPayload
  readonly limits: CaptureLimits
  readonly existingIdMap?: ReadonlyMap<string, string> | undefined
  readonly signal?: AbortSignal | undefined
  readonly onProgress?: ((progress: IntakeProgress) => void) | undefined
  readonly createId?: (() => string) | undefined
}

export type ActiveDraftPendingState = {
  readonly draftId: string
  readonly hasDraftContent: boolean
  readonly committedVersion: number
  readonly dirtySinceCommit: boolean
  readonly saveState: SaveState
  readonly sessionLocked: boolean
}

function isPlainObjectWithExactKeys(
  value: unknown,
  expectedKeys: readonly string[],
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return false
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return false
  }
  const ownKeys = Object.getOwnPropertyNames(value)
  if (ownKeys.length !== expectedKeys.length) {
    return false
  }
  for (const key of ownKeys) {
    if (FORBIDDEN_OWN_KEYS.has(key) || !expectedKeys.includes(key)) {
      return false
    }
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (!desc || !('value' in desc) || !desc.enumerable) {
      return false
    }
  }
  return true
}

function readOwnEnumerableDataProperty(
  value: Record<string, unknown>,
  key: string,
): { readonly present: true; readonly value: unknown } | { readonly present: false } {
  const desc = Object.getOwnPropertyDescriptor(value, key)
  if (!desc || !('value' in desc) || !desc.enumerable) {
    return { present: false }
  }
  return { present: true, value: desc.value }
}

function safeReadProperty(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) {
    return undefined
  }
  try {
    return (obj as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function isAbortLikeError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const name = safeReadProperty(error, 'name')
  if (name === 'AbortError') {
    return true
  }
  const code = safeReadProperty(error, 'code')
  return code === 'ABORT_ERR' || code === 'CANCELLED'
}

function isValidCaptureLimits(limits: CaptureLimits): boolean {
  return (
    typeof limits.promptBytes === 'number' &&
    Number.isSafeInteger(limits.promptBytes) &&
    limits.promptBytes >= 0 &&
    typeof limits.maxFileBytes === 'number' &&
    Number.isSafeInteger(limits.maxFileBytes) &&
    limits.maxFileBytes >= 1 &&
    limits.promptBytes <= limits.maxFileBytes
  )
}

function describeForbiddenUnicode(fieldLabel: string, kind: 'nul' | 'lone_surrogate'): string {
  return kind === 'nul'
    ? `${fieldLabel}不能包含空字符（U+0000），原值未改写。`
    : `${fieldLabel}包含无效的孤立代理码元，原值未改写。`
}

export function buildSessionScopeKey(session: Session | null, sessionGeneration: number): string {
  return JSON.stringify(
    session
      ? ['signed-in', session.userId, session.spaceId, sessionGeneration]
      : ['signed-out', sessionGeneration],
  )
}

export function createDraftId(createId?: (() => string) | undefined): string {
  if (createId !== undefined) {
    const candidate = createId()
    if (typeof candidate === 'string') {
      const lowered = candidate.toLowerCase()
      if (isValidLocalFileId(lowered)) {
        return lowered
      }
    }
  }
  return generateLocalFileId()
}

export function isValidDraftId(value: unknown): value is string {
  return typeof value === 'string' && isValidLocalFileId(value)
}

export function isValidSaveState(value: unknown): value is SaveState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return false
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return false
  }

  const stateProp = readOwnEnumerableDataProperty(value as Record<string, unknown>, 'state')
  if (!stateProp.present || typeof stateProp.value !== 'string') {
    return false
  }

  const state = stateProp.value
  if (SIMPLE_SAVE_STATES.has(state)) {
    return isPlainObjectWithExactKeys(value, ['state'])
  }

  if (state === 'partial') {
    if (!isPlainObjectWithExactKeys(value, ['state', 'pendingCount'])) {
      return false
    }
    const pendingCount = value.pendingCount
    return (
      typeof pendingCount === 'number' &&
      Number.isSafeInteger(pendingCount) &&
      pendingCount >= 1
    )
  }

  if (state === 'failed') {
    if (!isPlainObjectWithExactKeys(value, ['state', 'code', 'localCopy'])) {
      return false
    }
    const code = value.code
    const localCopy = value.localCopy
    return (
      typeof code === 'string' &&
      VALID_FAILURE_CODE_PATTERN.test(code) &&
      typeof localCopy === 'boolean'
    )
  }

  if (state === 'conflict') {
    if (!isPlainObjectWithExactKeys(value, ['state', 'baseVersion', 'currentVersion'])) {
      return false
    }
    const baseVersion = value.baseVersion
    const currentVersion = value.currentVersion
    return (
      typeof baseVersion === 'number' &&
      Number.isSafeInteger(baseVersion) &&
      baseVersion >= 0 &&
      typeof currentVersion === 'number' &&
      Number.isSafeInteger(currentVersion) &&
      currentVersion >= 1 &&
      currentVersion >= baseVersion
    )
  }

  return false
}

export function isVersionCommittingState(state: SaveState): boolean {
  return (
    state.state === 'local' ||
    state.state === 'syncing' ||
    state.state === 'partial' ||
    state.state === 'synced' ||
    (state.state === 'failed' && state.localCopy)
  )
}

export function isValidDraftSnapshot(value: unknown): value is DraftSnapshot {
  if (!isPlainObjectWithExactKeys(value, ['draftId', 'version', 'state'])) {
    return false
  }
  const draftId = value.draftId
  const version = value.version
  const state = value.state
  if (
    !isValidDraftId(draftId) ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    !isValidSaveState(state)
  ) {
    return false
  }
  if (state.state === 'unsaved') {
    return version === 0
  }
  if (
    state.state === 'local' ||
    state.state === 'syncing' ||
    state.state === 'partial' ||
    state.state === 'synced'
  ) {
    return version >= 1
  }
  if (state.state === 'failed') {
    return state.localCopy ? version >= 1 : version >= 0
  }
  if (state.state === 'conflict') {
    return version >= state.baseVersion
  }
  return false
}

export function shouldAcceptDraftSnapshot(
  current: DraftSnapshotCursor,
  incoming: DraftSnapshot,
): boolean {
  if (!isValidDraftSnapshot(incoming)) {
    return false
  }
  if (!Number.isSafeInteger(current.committedVersion) || current.committedVersion < 0) {
    return false
  }
  if (incoming.draftId !== current.draftId) {
    return false
  }
  if (incoming.version < current.committedVersion) {
    return false
  }
  if (incoming.state.state === 'unsaved' && current.committedVersion >= 1) {
    return false
  }
  if (incoming.version === current.committedVersion) {
    const curState = current.saveState.state
    const nextState = incoming.state.state
    if (
      curState === 'synced' &&
      (nextState === 'unsaved' ||
        nextState === 'local' ||
        nextState === 'syncing' ||
        nextState === 'partial')
    ) {
      return false
    }
    if (curState === 'partial' && (nextState === 'unsaved' || nextState === 'local')) {
      return false
    }
    if ((curState === 'local' || curState === 'syncing') && nextState === 'unsaved') {
      return false
    }
  }
  return true
}

export function hasCaptureDraftContent(draft: CaptureDraftState): boolean {
  return draft.text.trim().length > 0 || draft.items.length > 0
}

export function computeEffectiveUnsyncedCount(
  hostUnsyncedCount: number | undefined,
  draft: CaptureDraftState,
  committedVersion: number,
  dirtySinceCommit: boolean,
  saveState: SaveState,
): number | undefined {
  const hasContent = hasCaptureDraftContent(draft)
  const hasUnpersistedMemoryDraft = hasContent && committedVersion === 0
  const hasUnsyncedActiveDraft =
    hasContent && (committedVersion === 0 || dirtySinceCommit || saveState.state !== 'synced')

  if (
    typeof hostUnsyncedCount === 'number' &&
    Number.isSafeInteger(hostUnsyncedCount) &&
    hostUnsyncedCount >= 0
  ) {
    if (hasUnpersistedMemoryDraft) {
      return hostUnsyncedCount < Number.MAX_SAFE_INTEGER
        ? hostUnsyncedCount + 1
        : Number.MAX_SAFE_INTEGER
    }
    if (hostUnsyncedCount === 0 && hasUnsyncedActiveDraft) {
      return 1
    }
    return hostUnsyncedCount
  }

  return hasUnsyncedActiveDraft ? 1 : undefined
}

const CANCELLED_BUILD_MESSAGE = '已取消本次文件校验与保存，当前文字与原件清单已完整保留。'

function cancelledBuildResult(): DraftBuildResult {
  return {
    ok: false,
    code: 'CANCELLED',
    message: CANCELLED_BUILD_MESSAGE,
    issues: [],
  }
}

export async function buildDraftInputFromPayload(
  args: BuildDraftInputArgs,
): Promise<DraftBuildResult> {
  if (args.signal?.aborted) {
    return cancelledBuildResult()
  }

  if (!isValidDraftId(args.draftId)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: '草稿标识无效，未能构建保存载荷，当前输入已保留。',
      issues: ['草稿标识必须为标准小写 UUID v4。'],
    }
  }

  if (
    typeof args.expectedVersion !== 'number' ||
    !Number.isSafeInteger(args.expectedVersion) ||
    args.expectedVersion < 0
  ) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: '草稿预期版本号无效，未能构建保存载荷，当前输入已保留。',
      issues: ['草稿预期版本号必须为非负安全整数。'],
    }
  }

  if (!isValidCaptureLimits(args.limits)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: '文件限制配置无效，未能构建保存载荷，当前输入已保留。',
      issues: ['文件大小限制参数无效。'],
    }
  }

  const { payload } = args
  const preflightIssues: string[] = []
  // A File can carry path metadata even for ordinary drops. Only retain the
  // paths explicitly selected through the folder picker or restored by Web.
  const paths = payload.managedFiles.map(entry => directoryPath(entry.file))
  const times = payload.managedFiles.map(entry => entry.capturedAt)
  times.forEach((time, i) => {
    if (time !== undefined && !validCaptureTime(time)) {
      preflightIssues.push(`第 ${payload.managedFiles[i]!.position + 1} 项采集时间无效，请填写含时区的完整时间或留空。`)
    }
  })
  if (paths.includes(undefined) && paths.some(path => path !== undefined)) {
    preflightIssues.push('目录原件不能与单独添加的文件混合托管。请移除其中一类，分两份草稿保存。')
  }

  const textForbidden = payload.invalidTextReason ?? findForbiddenUnicode(payload.text)
  if (textForbidden !== null) {
    preflightIssues.push(describeForbiddenUnicode('正文', textForbidden))
  }
  if (payload.awaitingPromptIds.length > 0) {
    preflightIssues.push('仍有超过自动托管提示阈值的原件尚未确认继续托管或改为仅登记外部位置。')
  }
  if (payload.blockedHardLimitIds.length > 0) {
    preflightIssues.push('存在超过托管上限或文件名无效的原件，请改为仅登记外部位置或移除后再保存。')
  }
  if (payload.invalidExternalFallbackIds.length > 0) {
    preflightIssues.push('存在无效或未填写完整的外部位置登记，请修正后再保存。')
  }

  if (preflightIssues.length > 0) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: preflightIssues[0] ?? '当前草稿包含未确认或无效项，未能保存，原输入已保留。',
      issues: preflightIssues,
    }
  }

  if (
    payload.text.trim().length === 0 &&
    payload.managedFiles.length === 0 &&
    payload.externalRefs.length === 0
  ) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: '草稿内容为空，请至少填写正文、添加原件或登记外部位置。',
      issues: ['至少需要填写非空正文、托管原件或外部位置登记。'],
    }
  }

  const external: DraftInput['external'] = []
  const externalIssues: string[] = []
  for (const ref of payload.externalRefs) {
    const built = buildExternalSource({
      locator: ref.locator,
      ...(ref.device !== undefined ? { device: ref.device } : {}),
    })
    if (!built.ok) {
      for (const issue of built.issues) {
        externalIssues.push(issue.message)
      }
      continue
    }

    if (ref.note !== undefined) {
      const noteForbidden = findForbiddenUnicode(ref.note)
      if (noteForbidden !== null) {
        externalIssues.push(describeForbiddenUnicode('外部位置补充说明', noteForbidden))
        continue
      }
      const noteCodePoints = countCodePoints(ref.note)
      if (noteCodePoints > MAX_EXTERNAL_NOTE_CODE_POINTS) {
        externalIssues.push(
          `外部位置补充说明长度为 ${noteCodePoints} 个 Unicode 码点，超过上限 ${MAX_EXTERNAL_NOTE_CODE_POINTS}；系统不会自动截断。`,
        )
        continue
      }
    }

    external.push({
      ...built.source,
      ...(ref.note !== undefined ? { details: { note: ref.note } } : {}),
    })
  }

  if (externalIssues.length > 0) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: externalIssues[0] ?? '外部位置登记未通过校验，未能保存，原输入已保留。',
      issues: externalIssues,
    }
  }

  const usedLocalFileIds = new Set<string>()
  const nextIdMap = new Map<string, string>()
  const assignedIds: string[] = []

  for (const entry of payload.managedFiles) {
    const existing = args.existingIdMap?.get(entry.id)
    let localFileId: string
    if (existing !== undefined && isValidDraftId(existing) && !usedLocalFileIds.has(existing)) {
      localFileId = existing
    } else {
      let candidate = createDraftId(args.createId)
      let attempts = 0
      while (usedLocalFileIds.has(candidate) && attempts < 8) {
        attempts += 1
        candidate =
          args.createId !== undefined && attempts < 4
            ? createDraftId(args.createId)
            : generateLocalFileId()
      }
      while (usedLocalFileIds.has(candidate)) {
        candidate = generateLocalFileId()
      }
      localFileId = candidate
    }
    usedLocalFileIds.add(localFileId)
    nextIdMap.set(entry.id, localFileId)
    assignedIds.push(localFileId)
  }

  const files: DraftInput['files'] = []
  const preparedFiles: PreparedDraftFile[] = []

  if (payload.managedFiles.length > 0) {
    const managedInputs: ManagedIntakeInput[] = payload.managedFiles.map((entry, index) => ({
      kind: 'managed',
      file: entry.file,
      localFileId: assignedIds[index],
    }))

    let manifest
    try {
      manifest = await buildIntakeManifest(managedInputs, args.limits, {
        hashOversized: false,
        signal: args.signal,
        onProgress: args.onProgress,
        createId: args.createId,
      })
    } catch (error) {
      if (isAbortLikeError(error) || args.signal?.aborted) {
        return cancelledBuildResult()
      }
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: '原件读取或校验失败，未能构建保存载荷，当前输入与原件清单已保留。',
        issues: ['原件读取或校验失败。'],
      }
    }

    if (args.signal?.aborted) {
      return cancelledBuildResult()
    }

    const managedErrorIssues: string[] = []
    let hardLimitExceeded = manifest.hasHardLimitExceeded

    for (const batchIssue of manifest.batchIssues) {
      if (batchIssue.severity === 'error') {
        managedErrorIssues.push(batchIssue.message)
      }
    }

    for (let i = 0; i < payload.managedFiles.length; i += 1) {
      const entry = payload.managedFiles[i]
      const slot = manifest.slots[i]
      if (!entry || !slot || slot.kind !== 'managed') {
        managedErrorIssues.push('原件清单槽位不匹配，未能构建保存载荷。')
        continue
      }

      if (slot.limitStatus === 'over_hard_limit') {
        hardLimitExceeded = true
      }

      const slotErrors = slot.issues.filter((issue) => issue.severity === 'error')
      for (const issue of slotErrors) {
        if (issue.code === 'OVER_HARD_LIMIT') {
          hardLimitExceeded = true
        }
        managedErrorIssues.push(issue.message)
      }

      if (!slot.readyForManagedUpload || slot.sha256 === null || slotErrors.length > 0) {
        if (slotErrors.length === 0) {
          managedErrorIssues.push('原件未完成指纹计算或未通过托管校验。')
        }
        continue
      }

      const relativePath = paths[i]
      const capturedAt = times[i]
      files.push({
        localFileId: slot.localFileId,
        name: slot.name,
        ...(relativePath !== undefined && { relativePath }),
        ...(capturedAt !== undefined && { capturedAt }),
        bytes: slot.bytes,
        sha256: slot.sha256,
        mediaType: slot.mediaType,
      })
      preparedFiles.push({
        localFileId: slot.localFileId,
        uiItemId: entry.id,
        position: i,
        file: entry.file,
        name: slot.name,
        bytes: slot.bytes,
        mediaType: slot.mediaType,
        sha256: slot.sha256,
        origin: entry.origin,
      })
    }

    if (hardLimitExceeded) {
      return {
        ok: false,
        code: 'FILE_TOO_LARGE',
        message: '存在超过托管上限的原件，未读取其字节且未保存，可改为仅登记外部位置。',
        issues:
          managedErrorIssues.length > 0
            ? managedErrorIssues
            : ['原件大小超过托管上传上限。'],
      }
    }

    if (managedErrorIssues.length > 0 || files.length !== payload.managedFiles.length) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: managedErrorIssues[0] ?? '部分原件未通过校验，未能保存，当前输入已保留。',
        issues:
          managedErrorIssues.length > 0
            ? managedErrorIssues
            : ['原件清单未通过托管校验。'],
      }
    }
  }

  if (args.signal?.aborted) {
    return cancelledBuildResult()
  }

  if (!validDirectory(files)) {
    const message = '目录路径无效或重名。请检查同一路径下的同名文件、大小写差异和文件与文件夹同名的情况，再重新选择。'
    return { ok: false, code: 'INVALID_INPUT', message, issues: [message] }
  }

  const draftInput: DraftInput = {
    draftId: args.draftId,
    expectedVersion: args.expectedVersion,
    text: payload.text,
    files,
    external,
  }

  if (!validDraft(draftInput)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: '草稿载荷未通过契约校验，未能保存，当前输入已保留。',
      issues: ['草稿载荷不满足契约要求（内容为空或存在重复本地文件标识）。'],
    }
  }

  return {
    ok: true,
    draftInput,
    preparedFiles,
    nextIdMap,
  }
}

function matchAllowlistedCode(raw: unknown): DraftSaveErrorCode | null {
  if (typeof raw !== 'string') {
    return null
  }
  return ALLOWLISTED_ERROR_CODES.get(raw) ?? null
}

function matchErrorName(raw: unknown): DraftSaveErrorCode | null {
  if (raw === 'AbortError') {
    return 'CANCELLED'
  }
  if (raw === 'QuotaExceededError' || raw === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return 'LOCAL_QUOTA'
  }
  return null
}

function extractNormalizedCode(
  error: unknown,
  fallbackCode: DraftSaveErrorCode,
): DraftSaveErrorCode {
  if (typeof error === 'string') {
    return matchAllowlistedCode(error) ?? fallbackCode
  }
  if (typeof error !== 'object' || error === null) {
    return fallbackCode
  }

  const directCode = matchAllowlistedCode(safeReadProperty(error, 'code'))
  if (directCode !== null) {
    return directCode
  }

  const nestedError = safeReadProperty(error, 'error')
  if (typeof nestedError === 'object' && nestedError !== null) {
    const nestedCode = matchAllowlistedCode(safeReadProperty(nestedError, 'code'))
    if (nestedCode !== null) {
      return nestedCode
    }
    const nestedName = matchErrorName(safeReadProperty(nestedError, 'name'))
    if (nestedName !== null) {
      return nestedName
    }
    const nestedMessageCode = matchAllowlistedCode(safeReadProperty(nestedError, 'message'))
    if (nestedMessageCode !== null) {
      return nestedMessageCode
    }
  }

  const directName = matchErrorName(safeReadProperty(error, 'name'))
  if (directName !== null) {
    return directName
  }

  const directMessageCode = matchAllowlistedCode(safeReadProperty(error, 'message'))
  if (directMessageCode !== null) {
    return directMessageCode
  }

  return fallbackCode
}

function extractConflictFromDetails(
  details: unknown,
): { readonly baseVersion: number; readonly currentVersion: number } | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) {
    return undefined
  }
  const baseVersion = safeReadProperty(details, 'baseVersion')
  const currentVersion = safeReadProperty(details, 'currentVersion')
  if (
    typeof baseVersion === 'number' &&
    Number.isSafeInteger(baseVersion) &&
    baseVersion >= 0 &&
    typeof currentVersion === 'number' &&
    Number.isSafeInteger(currentVersion) &&
    currentVersion >= 1 &&
    currentVersion >= baseVersion
  ) {
    return { baseVersion, currentVersion }
  }
  return undefined
}

function extractConflictDetails(
  error: unknown,
): { readonly baseVersion: number; readonly currentVersion: number } | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined
  }
  const fromRoot = extractConflictFromDetails(safeReadProperty(error, 'details'))
  if (fromRoot !== undefined) {
    return fromRoot
  }
  const nestedError = safeReadProperty(error, 'error')
  if (typeof nestedError === 'object' && nestedError !== null) {
    return extractConflictFromDetails(safeReadProperty(nestedError, 'details'))
  }
  return undefined
}

export function normalizeDraftError(
  error: unknown,
  fallbackCode: DraftSaveErrorCode = 'UNKNOWN_FAILURE',
): NormalizedDraftError {
  const safeFallback: DraftSaveErrorCode =
    ALLOWLISTED_ERROR_CODES.get(fallbackCode) ?? 'UNKNOWN_FAILURE'
  const code = extractNormalizedCode(error, safeFallback)

  switch (code) {
    case 'LOCAL_QUOTA':
      return {
        code,
        message: '本机存储空间不足，本次未能写入本机草稿；当前页面输入与原件清单已保留，请清理空间后重试或另存。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
        localCopyOverride: false,
      }
    case 'STORAGE_FULL':
      return {
        code,
        message: '本机存储空间已满，本次未能写入本机草稿；当前页面输入与原件清单已保留，请释放空间后重试或另存。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
        localCopyOverride: false,
      }
    case 'LOCAL_WRITE_FAILED':
      return {
        code,
        message: '本机草稿写入失败，本次变更尚未落盘；当前页面输入与原件清单已保留，请重试或另存。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
        localCopyOverride: false,
      }
    case 'QUOTA_EXCEEDED':
      return {
        code,
        message: '服务器空间不足，未能完成同步；当前内容已保留，可改为仅登记外部位置或释放空间后重试。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
      }
    case 'FILE_TOO_LARGE':
      return {
        code,
        message: '原件超过托管上传上限，未能提交；当前输入已保留，可改为仅登记外部位置。',
        retryable: false,
        sessionFatal: false,
        cancelled: false,
      }
    case 'SESSION_EXPIRED':
      return {
        code,
        message: '当前登录会话已过期，请重新登录原账号后再继续保存或同步，当前草稿内容已保留。',
        retryable: false,
        sessionFatal: true,
        cancelled: false,
      }
    case 'STALE_SESSION':
      return {
        code,
        message: '当前登录状态已变更或失效，已暂停写入以防跨账号混淆；请确认账号并重新登录后继续。',
        retryable: false,
        sessionFatal: true,
        cancelled: false,
      }
    case 'FORBIDDEN':
      return {
        code,
        message: '当前账号无权执行此保存操作，当前草稿内容已保留，请核对空间权限。',
        retryable: false,
        sessionFatal: false,
        cancelled: false,
      }
    case 'VERSION_CONFLICT': {
      const conflict = extractConflictDetails(error)
      return {
        code,
        message: conflict
          ? `检测到版本冲突（本机基线 v${conflict.baseVersion}，当前版本 v${conflict.currentVersion}），双方内容均已保留，请查看差异后再处理。`
          : '检测到版本冲突，服务器已有更新版本；当前草稿内容已保留，请刷新查看差异后再处理。',
        retryable: false,
        sessionFatal: false,
        cancelled: false,
        ...(conflict !== undefined ? { conflict } : {}),
      }
    }
    case 'OPERATION_REUSED':
      return {
        code,
        message: '检测到重复提交请求，已阻止重复写入；请核对当前状态后再试。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
      }
    case 'NETWORK_INTERRUPTED':
      return {
        code,
        message: '网络连接中断，未能完成同步；当前内容已保留，网络恢复后可重试。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
      }
    case 'RATE_LIMITED':
      return {
        code,
        message: '请求过于频繁，已暂停同步；当前内容已保留，请稍后重试。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
      }
    case 'TEMPORARY_FAILURE':
      return {
        code,
        message: '服务暂不可用，未能完成同步；当前内容已保留，请稍后重试。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
      }
    case 'INVALID_INPUT':
      return {
        code,
        message: '当前草稿内容或原件信息未通过校验，未能保存；原输入已保留，请修正后重试。',
        retryable: false,
        sessionFatal: false,
        cancelled: false,
      }
    case 'CANCELLED':
      return {
        code,
        message: '已取消本次保存操作，当前输入与原件清单已完整保留。',
        retryable: true,
        sessionFatal: false,
        cancelled: true,
      }
    case 'INVALID_RECEIPT':
      return {
        code,
        message: '收到无效的保存回执，尚未确认写入成功；当前输入已保留，请核对状态后重试。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
        localCopyOverride: false,
      }
    case 'UNKNOWN_FAILURE':
      return {
        code,
        message: '保存或同步未能完成，当前输入与原件清单已保留，请稍后重试。',
        retryable: true,
        sessionFatal: false,
        cancelled: false,
      }
  }
}

function buildActiveDraftPendingItem(state: ActiveDraftPendingState): PendingItem {
  const id = `active-draft:${state.draftId}`
  const isSessionFailure =
    state.sessionLocked ||
    (state.saveState.state === 'failed' &&
      (state.saveState.code === 'SESSION_EXPIRED' || state.saveState.code === 'STALE_SESSION'))

  if (isSessionFailure) {
    const detail =
      state.committedVersion === 0
        ? '当前草稿仅保留在页面内存中且尚未写入本机，请重新登录原账号后再保存。'
        : state.dirtySinceCommit
          ? '当前草稿包含未保存的新修改，请重新登录原账号后再继续保存与同步。'
          : '当前登录会话已失效，已暂停同步；本机草稿已保留，请重新登录原账号后继续。'
    return {
      id,
      title: '会话已过期需重登',
      detail,
      actionLabel: '查看并重试',
      severity: 'warning',
    }
  }

  if (state.saveState.state === 'conflict') {
    return {
      id,
      title: '存在版本冲突',
      detail: `本机基线 v${state.saveState.baseVersion} 与服务器当前 v${state.saveState.currentVersion} 存在版本冲突，双方内容均已保留，请查看差异后再处理。`,
      actionLabel: '查看并重试',
      severity: 'warning',
    }
  }

  if (state.saveState.state === 'failed') {
    return {
      id,
      title: '保存失败需重试',
      detail: state.saveState.localCopy
        ? '最近一次保存或同步失败，本机副本已保留，请查看原因并重试。'
        : '最近一次保存未能写入本机存储，当前页面输入已保留，请查看原因并重试。',
      actionLabel: '查看并重试',
      severity: 'warning',
    }
  }

  if (state.saveState.state === 'partial') {
    const validCount =
      Number.isSafeInteger(state.saveState.pendingCount) && state.saveState.pendingCount >= 1
    const detail = !validCount
      ? '待传附件数量异常，尚未确认同步完成，请查看并重试。'
      : state.dirtySinceCommit
        ? `仍有 ${state.saveState.pendingCount} 项附件等待上传核验，且当前草稿包含未保存的新修改。`
        : `正文已收件，仍有 ${state.saveState.pendingCount} 项附件等待上传并核验，尚未完成全部同步。`
    return {
      id,
      title: '部分待传',
      detail,
      actionLabel: '查看并重试',
      severity: validCount && !state.dirtySinceCommit ? 'info' : 'warning',
    }
  }

  if (state.committedVersion === 0) {
    return {
      id,
      title: '未保存草稿',
      detail: '当前草稿仅保留在页面内存中，尚未写入本机存储，离开前请继续编辑并保存。',
      actionLabel: '继续编辑',
      severity: 'warning',
    }
  }

  if (state.dirtySinceCommit || state.saveState.state === 'unsaved') {
    return {
      id,
      title: '未保存草稿',
      detail: `已存至本机 v${state.committedVersion}，但当前还有未保存的新修改，请继续编辑并保存。`,
      actionLabel: '继续编辑',
      severity: 'warning',
    }
  }

  return {
    id,
    title: '已存本机待同步',
    detail:
      state.saveState.state === 'syncing'
        ? '当前草稿已写入本机，正在与服务器核验并同步。'
        : '当前草稿已写入本机存储，尚未完成服务器同步。',
    actionLabel: '继续编辑',
    severity: 'info',
  }
}

export function mergePendingItemsWithDraft(
  hostPending: readonly PendingItem[],
  state: ActiveDraftPendingState,
): readonly PendingItem[] {
  if (!state.hasDraftContent && state.saveState.state === 'unsaved') {
    return hostPending
  }

  const needsAttention =
    (state.hasDraftContent &&
      (state.committedVersion === 0 ||
        state.dirtySinceCommit ||
        state.saveState.state !== 'synced')) ||
    state.saveState.state === 'failed' ||
    state.saveState.state === 'conflict' ||
    state.saveState.state === 'partial'

  if (!needsAttention) {
    return hostPending
  }

  const activeItem = buildActiveDraftPendingItem(state)
  const deduped = hostPending.filter((item) => item.id !== activeItem.id)
  return [activeItem, ...deduped]
}
