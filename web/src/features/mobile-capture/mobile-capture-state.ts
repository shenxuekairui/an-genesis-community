import type { SaveState } from '../../../../contracts/core.ts'
import {
  MAX_DEVICE_LENGTH,
  MAX_EXTERNAL_LOCATOR_LENGTH,
  MAX_EXTERNAL_NOTE_LENGTH,
  countCodePoints,
  findForbiddenUnicode,
  type CaptureEntryOrigin,
  type CaptureExternalItem,
  type CaptureItem,
} from '../../views/capture/index.ts'
import {
  MAX_QUICK_NOTE_TITLE_LENGTH,
  hasUnpersistedQuickNoteContent,
} from '../../views/quick-note/index.ts'
import type { CaptureIntentKind } from '../mobile-navigation/index.ts'
import {
  isValidDraftId,
  isValidSaveState,
  normalizeDraftError,
} from '../capture/index.ts'
import type {
  MobileCaptureActionBinding,
  MobileCaptureNativeAction,
  MobileCaptureNativeKind,
  MobileCapturePanel,
  MobileCaptureSnapshot,
  SerializedExternalCaptureItem,
} from './types.ts'

export const MOBILE_CAPTURE_SNAPSHOT_FORMAT = 'eln-mobile-capture/1'
export const MAX_SERIALIZED_EXTERNAL_ITEMS = 1024
export const MAX_SNAPSHOT_ITEM_ORDER_ENTRIES = 2048
export const MAX_SNAPSHOT_TITLE_RECOVERY_LENGTH = 4096

const FORBIDDEN_OWN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])
const ALLOWED_PANELS = new Set<string>(['note', 'attachments'])
const ALLOWED_NATIVE_KINDS = new Set<string>([
  'camera-append',
  'camera-retake',
  'album-pick',
  'file-import',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  try {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      return false
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return false
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_OWN_KEYS.has(key)) return false
      const desc = Object.getOwnPropertyDescriptor(value, key)
      if (!desc || !desc.enumerable || !('value' in desc)) return false
    }
    return true
  } catch {
    return false
  }
}

function hasOnlyAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) return false
  }
  return true
}

function isSafeNonEmptyString(value: unknown, maxCodePoints = 256): value is string {
  if (typeof value !== 'string') return false
  if (value.trim().length === 0) return false
  if (findForbiddenUnicode(value) !== null) return false
  return countCodePoints(value) <= maxCodePoints
}

function isSafeString(value: unknown, maxCodePoints?: number): value is string {
  if (typeof value !== 'string') return false
  if (findForbiddenUnicode(value) !== null) return false
  if (maxCodePoints !== undefined && countCodePoints(value) > maxCodePoints) {
    return false
  }
  return true
}

export function buildMobileCaptureDraftText(title: string, text: string): string {
  if (title.trim().length === 0) {
    return text
  }
  if (text.length === 0) {
    return title
  }
  return `${title}\n${text}`
}

export function mapNativeActionToIntentKind(kind: MobileCaptureNativeKind): CaptureIntentKind {
  return kind
}

export function mapNativeActionToOrigin(kind: MobileCaptureNativeKind): CaptureEntryOrigin {
  switch (kind) {
    case 'camera-append':
    case 'camera-retake':
      return 'camera'
    case 'album-pick':
      return 'album'
    case 'file-import':
      return 'file'
  }
}

export function isCaptureDraftUnpersisted(args: {
  readonly title: string
  readonly text: string
  readonly itemCount: number
  readonly saveState: SaveState
  readonly committedVersion: number
  readonly dirtySinceCommit: boolean
  readonly hasPendingNativeAction: boolean
}): boolean {
  if (args.hasPendingNativeAction) {
    return true
  }
  const hasQuickNoteDirty = hasUnpersistedQuickNoteContent(
    { title: args.title, text: args.text },
    args.saveState,
    {
      hasOtherContent: args.itemCount > 0,
      dirtySinceSaved: args.dirtySinceCommit,
    },
  )
  if (hasQuickNoteDirty) {
    return true
  }
  if (args.itemCount > 0) {
    if (args.committedVersion === 0 || args.dirtySinceCommit) return true
    if (args.saveState.state === 'unsaved') return true
    if (args.saveState.state === 'failed' && !args.saveState.localCopy) return true
  }
  return false
}

export function isMatchingCaptureBinding(
  pending: MobileCaptureNativeAction | null,
  binding: MobileCaptureActionBinding | null | undefined,
  liveScopeKey: string,
  liveEpoch: number,
  liveDraftId: string,
): boolean {
  if (!pending || !binding) return false
  if (typeof binding.requestId !== 'string' || binding.requestId !== pending.requestId) {
    return false
  }
  if (binding.intentId !== undefined && binding.intentId !== pending.intentId) {
    return false
  }
  if (binding.kind !== undefined && binding.kind !== pending.kind) {
    return false
  }
  if (binding.sessionScopeKey !== liveScopeKey || pending.sessionScopeKey !== liveScopeKey) {
    return false
  }
  if (binding.scopeEpoch !== undefined && binding.scopeEpoch !== liveEpoch) {
    return false
  }
  if (pending.scopeEpoch !== liveEpoch) {
    return false
  }
  if (binding.draftId !== liveDraftId || pending.draftId !== liveDraftId) {
    return false
  }
  if (binding.requestSeq !== pending.requestSeq) {
    return false
  }
  if (pending.kind === 'camera-retake') {
    if (binding.targetItemId !== undefined && binding.targetItemId !== pending.targetItemId) {
      return false
    }
  }
  return true
}

export function serializeExternalCaptureItems(
  items: readonly CaptureItem[],
): readonly SerializedExternalCaptureItem[] {
  const result: SerializedExternalCaptureItem[] = []
  for (const item of items) {
    if (item.kind !== 'external') continue
    if (result.length >= MAX_SERIALIZED_EXTERNAL_ITEMS) break
    result.push({
      id: item.id,
      locator: item.locator,
      ...(item.device !== undefined ? { device: item.device } : {}),
      ...(item.note !== undefined ? { note: item.note } : {}),
    })
  }
  return result
}

export function deserializeExternalCaptureItems(
  serialized: readonly SerializedExternalCaptureItem[],
): CaptureExternalItem[] {
  return serialized.map((entry) => ({
    kind: 'external',
    id: entry.id,
    locator: entry.locator,
    ...(entry.device !== undefined ? { device: entry.device } : {}),
    ...(entry.note !== undefined ? { note: entry.note } : {}),
  }))
}

export function mergeRestoredCaptureItems(
  fileItems: readonly CaptureItem[],
  externalItems: readonly CaptureExternalItem[],
  itemOrder?: readonly string[] | undefined,
): CaptureItem[] {
  const onlyFiles = fileItems.filter((item) => item.kind === 'file')
  if (!itemOrder || itemOrder.length === 0) {
    return [...onlyFiles, ...externalItems]
  }
  const byId = new Map<string, CaptureItem>()
  for (const item of onlyFiles) {
    byId.set(item.id, item)
  }
  for (const item of externalItems) {
    byId.set(item.id, item)
  }
  const ordered: CaptureItem[] = []
  const placed = new Set<string>()
  for (const id of itemOrder) {
    const found = byId.get(id)
    if (found && !placed.has(id)) {
      placed.add(id)
      ordered.push(found)
    }
  }
  for (const item of onlyFiles) {
    if (!placed.has(item.id)) {
      placed.add(item.id)
      ordered.push(item)
    }
  }
  for (const item of externalItems) {
    if (!placed.has(item.id)) {
      placed.add(item.id)
      ordered.push(item)
    }
  }
  return ordered
}

export function createMobileCaptureSnapshot(args: {
  readonly sessionScopeKey: string
  readonly draftId: string
  readonly title: string
  readonly text: string
  readonly activePanel: MobileCapturePanel
  readonly selectedItemId: string | null
  readonly items: readonly CaptureItem[]
  readonly loadedBaseVersion: number
  readonly committedVersion: number
  readonly dirtySinceCommit: boolean
  readonly saveState: SaveState
  readonly pendingNativeAction: MobileCaptureNativeAction | null
  readonly savedAt?: string | undefined
}): MobileCaptureSnapshot {
  const externalItems = serializeExternalCaptureItems(args.items)
  let totalExternalCount = 0
  const managedFileIds: string[] = []
  for (const item of args.items) {
    if (item.kind === 'external') {
      totalExternalCount += 1
    } else if (item.kind === 'file' && managedFileIds.length < MAX_SNAPSHOT_ITEM_ORDER_ENTRIES) {
      managedFileIds.push(item.id)
    }
  }
  const externalItemsTruncated = totalExternalCount > externalItems.length
  const itemOrder = args.items
    .slice(0, MAX_SNAPSHOT_ITEM_ORDER_ENTRIES)
    .map((item) => item.id)
  const selectedExists =
    args.selectedItemId !== null &&
    (args.items.some((item) => item.id === args.selectedItemId) ||
      externalItems.some((item) => item.id === args.selectedItemId))
  return {
    format: MOBILE_CAPTURE_SNAPSHOT_FORMAT,
    sessionScopeKey: args.sessionScopeKey,
    draftId: args.draftId,
    title: args.title,
    text: args.text,
    activePanel: args.activePanel,
    selectedItemId: selectedExists ? args.selectedItemId : null,
    externalItems,
    ...(managedFileIds.length > 0 ? { managedFileIds } : {}),
    ...(itemOrder.length > 0 ? { itemOrder } : {}),
    ...(externalItemsTruncated
      ? { externalItemsTruncated: true, totalExternalCount }
      : {}),
    loadedBaseVersion: args.loadedBaseVersion,
    committedVersion: args.committedVersion,
    dirtySinceCommit: args.dirtySinceCommit,
    saveState: { ...args.saveState },
    pendingNativeAction: args.pendingNativeAction ? { ...args.pendingNativeAction } : null,
    ...(args.savedAt !== undefined ? { savedAt: args.savedAt } : {}),
  }
}

const ALLOWED_SNAPSHOT_KEYS = new Set<string>([
  'format',
  'sessionScopeKey',
  'draftId',
  'title',
  'text',
  'activePanel',
  'selectedItemId',
  'externalItems',
  'managedFileIds',
  'itemOrder',
  'externalItemsTruncated',
  'totalExternalCount',
  'loadedBaseVersion',
  'committedVersion',
  'dirtySinceCommit',
  'saveState',
  'pendingNativeAction',
  'savedAt',
])

const ALLOWED_EXTERNAL_ITEM_KEYS = new Set<string>(['id', 'locator', 'device', 'note'])

const ALLOWED_NATIVE_ACTION_KEYS = new Set<string>([
  'kind',
  'actionId',
  'requestId',
  'intentId',
  'sessionScopeKey',
  'scopeEpoch',
  'draftId',
  'requestSeq',
  'targetItemId',
])

function parseNativeAction(
  raw: unknown,
  expectedSessionScopeKey: string,
  expectedDraftId: string,
): MobileCaptureNativeAction | null | 'invalid' {
  if (raw === null) return null
  if (!isPlainObject(raw) || !hasOnlyAllowedKeys(raw, ALLOWED_NATIVE_ACTION_KEYS)) {
    return 'invalid'
  }
  const kind = raw.kind
  if (typeof kind !== 'string' || !ALLOWED_NATIVE_KINDS.has(kind)) {
    return 'invalid'
  }
  if (
    !isSafeNonEmptyString(raw.actionId, 128) ||
    !isSafeNonEmptyString(raw.requestId, 128) ||
    !isSafeNonEmptyString(raw.intentId, 128) ||
    raw.sessionScopeKey !== expectedSessionScopeKey ||
    raw.draftId !== expectedDraftId ||
    typeof raw.scopeEpoch !== 'number' ||
    !Number.isSafeInteger(raw.scopeEpoch) ||
    raw.scopeEpoch < 1 ||
    typeof raw.requestSeq !== 'number' ||
    !Number.isSafeInteger(raw.requestSeq) ||
    raw.requestSeq < 1
  ) {
    return 'invalid'
  }

  if (kind === 'camera-retake') {
    if (!isSafeNonEmptyString(raw.targetItemId, 128)) {
      return 'invalid'
    }
    return {
      kind: 'camera-retake',
      actionId: raw.actionId,
      requestId: raw.requestId,
      intentId: raw.intentId,
      sessionScopeKey: raw.sessionScopeKey,
      scopeEpoch: raw.scopeEpoch,
      draftId: raw.draftId,
      targetItemId: raw.targetItemId,
      requestSeq: raw.requestSeq,
    }
  }

  if (raw.targetItemId !== undefined) {
    return 'invalid'
  }
  return {
    kind: kind as 'camera-append' | 'album-pick' | 'file-import',
    actionId: raw.actionId,
    requestId: raw.requestId,
    intentId: raw.intentId,
    sessionScopeKey: raw.sessionScopeKey,
    scopeEpoch: raw.scopeEpoch,
    draftId: raw.draftId,
    requestSeq: raw.requestSeq,
  }
}

export type ParseMobileCaptureSnapshotResult =
  | { readonly ok: true; readonly snapshot: MobileCaptureSnapshot }
  | {
      readonly ok: false
      readonly reason: 'invalid_format' | 'session_mismatch' | 'corrupted'
    }

export function parseMobileCaptureSnapshot(
  raw: unknown,
  expectedSessionScopeKey: string,
): ParseMobileCaptureSnapshotResult {
  if (!isPlainObject(raw) || !hasOnlyAllowedKeys(raw, ALLOWED_SNAPSHOT_KEYS)) {
    return { ok: false, reason: 'corrupted' }
  }
  if (raw.format !== MOBILE_CAPTURE_SNAPSHOT_FORMAT) {
    return { ok: false, reason: 'invalid_format' }
  }
  if (typeof raw.sessionScopeKey !== 'string' || raw.sessionScopeKey.length === 0) {
    return { ok: false, reason: 'corrupted' }
  }
  if (raw.sessionScopeKey !== expectedSessionScopeKey) {
    return { ok: false, reason: 'session_mismatch' }
  }
  if (!isValidDraftId(raw.draftId)) {
    return { ok: false, reason: 'corrupted' }
  }
  if (!isSafeString(raw.title, MAX_SNAPSHOT_TITLE_RECOVERY_LENGTH) || !isSafeString(raw.text)) {
    return { ok: false, reason: 'corrupted' }
  }
  if (typeof raw.activePanel !== 'string' || !ALLOWED_PANELS.has(raw.activePanel)) {
    return { ok: false, reason: 'corrupted' }
  }
  if (
    raw.selectedItemId !== null &&
    !isSafeNonEmptyString(raw.selectedItemId, 128)
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  if (
    typeof raw.loadedBaseVersion !== 'number' ||
    !Number.isSafeInteger(raw.loadedBaseVersion) ||
    raw.loadedBaseVersion < 0 ||
    typeof raw.committedVersion !== 'number' ||
    !Number.isSafeInteger(raw.committedVersion) ||
    raw.committedVersion < raw.loadedBaseVersion ||
    typeof raw.dirtySinceCommit !== 'boolean'
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  if (!isValidSaveState(raw.saveState)) {
    return { ok: false, reason: 'corrupted' }
  }
  if (raw.saveState.state === 'unsaved' && raw.committedVersion !== 0) {
    return { ok: false, reason: 'corrupted' }
  }
  if (
    (raw.saveState.state === 'local' ||
      raw.saveState.state === 'syncing' ||
      raw.saveState.state === 'partial' ||
      raw.saveState.state === 'synced') &&
    raw.committedVersion < 1
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  if (raw.savedAt !== undefined && !isSafeNonEmptyString(raw.savedAt, 64)) {
    return { ok: false, reason: 'corrupted' }
  }

  if (
    !Array.isArray(raw.externalItems) ||
    raw.externalItems.length > MAX_SERIALIZED_EXTERNAL_ITEMS
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  const externalItems: SerializedExternalCaptureItem[] = []
  const seenExternalIds = new Set<string>()
  for (const entry of raw.externalItems) {
    if (!isPlainObject(entry) || !hasOnlyAllowedKeys(entry, ALLOWED_EXTERNAL_ITEM_KEYS)) {
      return { ok: false, reason: 'corrupted' }
    }
    if (
      !isSafeNonEmptyString(entry.id, 128) ||
      seenExternalIds.has(entry.id) ||
      !isSafeNonEmptyString(entry.locator, MAX_EXTERNAL_LOCATOR_LENGTH)
    ) {
      return { ok: false, reason: 'corrupted' }
    }
    if (
      entry.device !== undefined &&
      !isSafeString(entry.device, MAX_DEVICE_LENGTH)
    ) {
      return { ok: false, reason: 'corrupted' }
    }
    if (
      entry.note !== undefined &&
      !isSafeString(entry.note, MAX_EXTERNAL_NOTE_LENGTH)
    ) {
      return { ok: false, reason: 'corrupted' }
    }
    seenExternalIds.add(entry.id)
    externalItems.push({
      id: entry.id,
      locator: entry.locator,
      ...(entry.device !== undefined ? { device: entry.device } : {}),
      ...(entry.note !== undefined ? { note: entry.note } : {}),
    })
  }

  let parsedManagedFileIds: string[] | undefined
  if (raw.managedFileIds !== undefined) {
    if (
      !Array.isArray(raw.managedFileIds) ||
      raw.managedFileIds.length > MAX_SNAPSHOT_ITEM_ORDER_ENTRIES
    ) {
      return { ok: false, reason: 'corrupted' }
    }
    const seenManagedIds = new Set<string>()
    parsedManagedFileIds = []
    for (const id of raw.managedFileIds) {
      if (
        !isSafeNonEmptyString(id, 128) ||
        seenManagedIds.has(id) ||
        seenExternalIds.has(id)
      ) {
        return { ok: false, reason: 'corrupted' }
      }
      seenManagedIds.add(id)
      parsedManagedFileIds.push(id)
    }
  }

  let parsedItemOrder: string[] | undefined
  if (raw.itemOrder !== undefined) {
    if (
      !Array.isArray(raw.itemOrder) ||
      raw.itemOrder.length > MAX_SNAPSHOT_ITEM_ORDER_ENTRIES
    ) {
      return { ok: false, reason: 'corrupted' }
    }
    const seenOrderIds = new Set<string>()
    parsedItemOrder = []
    for (const id of raw.itemOrder) {
      if (!isSafeNonEmptyString(id, 128) || seenOrderIds.has(id)) {
        return { ok: false, reason: 'corrupted' }
      }
      seenOrderIds.add(id)
      parsedItemOrder.push(id)
    }
  }

  if (
    raw.externalItemsTruncated !== undefined &&
    typeof raw.externalItemsTruncated !== 'boolean'
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  if (
    raw.totalExternalCount !== undefined &&
    (typeof raw.totalExternalCount !== 'number' ||
      !Number.isSafeInteger(raw.totalExternalCount) ||
      raw.totalExternalCount < externalItems.length ||
      (raw.externalItemsTruncated === true && raw.totalExternalCount <= externalItems.length))
  ) {
    return { ok: false, reason: 'corrupted' }
  }

  const parsedPending = parseNativeAction(
    raw.pendingNativeAction,
    expectedSessionScopeKey,
    raw.draftId,
  )
  if (parsedPending === 'invalid') {
    return { ok: false, reason: 'corrupted' }
  }

  return {
    ok: true,
    snapshot: {
      format: MOBILE_CAPTURE_SNAPSHOT_FORMAT,
      sessionScopeKey: raw.sessionScopeKey,
      draftId: raw.draftId,
      title: raw.title,
      text: raw.text,
      activePanel: raw.activePanel as MobileCapturePanel,
      selectedItemId: raw.selectedItemId,
      externalItems,
      ...(parsedManagedFileIds !== undefined ? { managedFileIds: parsedManagedFileIds } : {}),
      ...(parsedItemOrder !== undefined ? { itemOrder: parsedItemOrder } : {}),
      ...(raw.externalItemsTruncated === true ? { externalItemsTruncated: true } : {}),
      ...(typeof raw.totalExternalCount === 'number'
        ? { totalExternalCount: raw.totalExternalCount }
        : {}),
      loadedBaseVersion: raw.loadedBaseVersion,
      committedVersion: raw.committedVersion,
      dirtySinceCommit: raw.dirtySinceCommit,
      saveState: { ...raw.saveState },
      pendingNativeAction: parsedPending,
      ...(raw.savedAt !== undefined ? { savedAt: raw.savedAt } : {}),
    },
  }
}

export function mapMobileCaptureNativeError(code: string | undefined): {
  readonly message: string
  readonly sessionFatal: boolean
} {
  switch (code) {
    case 'CAMERA_DENIED':
    case 'PERMISSION_DENIED':
      return {
        message: '未授予相机或文件权限，已保留当前输入与已拍原件，可改用相册、文件导入或继续手写记录。',
        sessionFatal: false,
      }
    case 'CAMERA_UNAVAILABLE':
      return {
        message: '当前设备暂不可用原生相机，已保留当前输入与已拍原件，可改用相册或文件导入。',
        sessionFatal: false,
      }
    case 'STORAGE_FULL':
    case 'LOCAL_QUOTA':
      return {
        message: '设备本机空间不足，未能写入新拍摄原件；当前文字与已保存原件均已保留，请清理空间后重试。',
        sessionFatal: false,
      }
    case 'FILE_TOO_LARGE':
      return {
        message: '所选文件超过托管大小上限，已保留当前输入与已有原件，可改为仅登记外部位置。',
        sessionFatal: false,
      }
    case 'SESSION_EXPIRED':
    case 'STALE_SESSION':
      return {
        message: '当前账号会话已失效或已切换，已暂停采集与写入并保留本页输入，请重新验证原账号。',
        sessionFatal: true,
      }
    case 'CAPTURE_FAILED':
    case 'PICKER_FAILED':
    case 'IO_ERROR':
      return {
        message: '本次原生采集未能完成，已完整保留当前文字与已拍原件，可随时重试。',
        sessionFatal: false,
      }
    default: {
      const fallback = normalizeDraftError(code ?? 'UNKNOWN_FAILURE')
      return {
        message: fallback.message,
        sessionFatal: fallback.sessionFatal,
      }
    }
  }
}

export function freezeCaptureSnapshot<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const v of Object.values(value as Record<string, unknown>)) {
      freezeCaptureSnapshot(v)
    }
  }
  return value
}
