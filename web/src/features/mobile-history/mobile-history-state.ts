import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type {
  FindAvailability,
  FindFilingState,
  FindFilterChip,
  FindFilterChipKind,
  FindFilters,
  FindItemKind,
  FindMode,
  FindResultItem,
} from '../../views/find/index.ts'
import type { Execution } from '../../../../contracts/records.ts'
import {
  QUEUE_FILTER_OPTIONS,
  getItemSlotMetrics,
  isItemActuallyComplete,
  isItemStateInconsistent,
  isSessionErrorCode,
  type QueueFilter,
  type SyncQueueItem,
} from '../../views/queue/index.ts'
import {
  buildCatalogScopeIdentity,
  normalizeCatalogError,
  type FindResultItemWithServerLocators,
} from '../catalog/index.ts'
import { isRecordDetailReceipt } from '../revisions/index.ts'
import type {
  MobileHistoryDetailSubTab,
  MobileHistorySnapshot,
  MobileHistoryStateSnapshot,
  MobileHistorySurface,
  MobileQueueActionReceipt,
  MobileQueuePageResult,
  RecordQueueConsistencyReport,
} from './types.ts'

export const MOBILE_HISTORY_SNAPSHOT_FORMAT = 'eln-mobile-history/1' as const

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const VALID_SURFACES = new Set<MobileHistorySurface>(['history', 'queue', 'detail'])
const VALID_DETAIL_SUBTABS = new Set<MobileHistoryDetailSubTab>(['detail', 'evidence', 'revisions'])
const VALID_QUEUE_FILTERS = new Set<QueueFilter>(QUEUE_FILTER_OPTIONS.map((o) => o.id))
const VALID_QUEUE_KINDS = new Set(['draft', 'source', 'record_patch', 'link'])
const VALID_SAVE_STATES = new Set(['unsaved', 'local', 'syncing', 'synced', 'partial', 'failed', 'conflict'])
const VALID_FIND_MODES = new Set<FindMode>(['smart', 'literal'])

const VALID_FIND_FILTER_KEYS = new Set([
  'scopeId',
  'scopeLabel',
  'folderId',
  'folderLabel',
  'dateFrom',
  'dateTo',
  'kinds',
  'execution',
  'filing',
  'unfiledOnly',
  'untranscribedImagesOnly',
  'availability',
  'chips',
])
const VALID_CHIP_KINDS = new Set<FindFilterChipKind>([
  'auto_parsed',
  'scope',
  'folder',
  'date_range',
  'kind',
  'untranscribed_only',
  'unfiled_only',
  'execution',
  'filing',
  'availability',
  'tag',
])
const VALID_FIND_ITEM_KINDS = new Set<FindItemKind>([
  'experiment',
  'observation',
  'measurement',
  'discussion',
  'plan',
  'todo',
  'note',
  'reservation',
  'source',
  'file',
  'unfiled_source',
  'workflow',
])
const VALID_EXECUTIONS = new Set<Execution>([
  'draft',
  'planned',
  'running',
  'ended',
  'aborted',
  'cancelled',
])
const VALID_FILINGS = new Set<FindFilingState>(['unfiled', 'partial', 'archived'])
const VALID_AVAILABILITIES = new Set<FindAvailability>([
  'managed',
  'external',
  'missing',
  'untranscribed_image',
])
const MAX_SNAPSHOT_QUERY_LEN = 512

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasUnsafePrototypeKeys(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true
  }
  return false
}

export function buildMobileHistoryScopeKey(scopeKey: string | number): string {
  return buildCatalogScopeIdentity(scopeKey)
}

export function isValidUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value)
}

export function extractDirectRecordIdQuery(query: string): string | null {
  const trimmed = query.trim()
  if (UUID_V4_RE.test(trimmed)) return trimmed.toLowerCase()
  return null
}

export function isSessionExpiredError(err: unknown): boolean {
  try {
    if (typeof err === 'object' && err !== null) {
      const obj = err as { status?: unknown, code?: unknown, message?: unknown }
      if (obj.status === 403) return false
      if (obj.status === 401) return true
      if (typeof obj.code === 'string' && isSessionErrorCode(obj.code)) return true
      if (obj.code === undefined && typeof obj.message === 'string' && isSessionErrorCode(obj.message)) {
        return true
      }
    }
    const normalized = normalizeCatalogError(err)
    if (normalized.code === 'SESSION_EXPIRED' || normalized.code === 'STALE_SESSION') {
      return true
    }
    return isSessionErrorCode(normalized.code)
  } catch {
    return false
  }
}

export function isCrossRecordConflictError(error: unknown, expectedRecordId: string): boolean {
  try {
    if (typeof error !== 'object' || error === null) return false
    const errObj = error as {
      status?: unknown
      code?: unknown
      message?: unknown
      details?: unknown
    }
    if (errObj.status === 401 || errObj.status === 403) return false
    const errCode =
      errObj.code !== undefined
        ? typeof errObj.code === 'string'
          ? errObj.code
          : undefined
        : typeof errObj.message === 'string' && (errObj.status === undefined || errObj.status === 409)
          ? errObj.message
          : undefined
    if (errCode !== 'VERSION_CONFLICT') return false
    if (typeof errObj.details !== 'object' || errObj.details === null) return false
    const targetId = (errObj.details as { targetId?: unknown }).targetId
    return typeof targetId === 'string' && targetId !== expectedRecordId
  } catch {
    return false
  }
}

export function validateMobileRecordDetail(
  value: unknown,
  expectedRecordId: string,
  minVersion?: number | undefined,
): RecordDetail | null {
  if (!isRecordDetailReceipt(value)) return null
  if (value.recordId !== expectedRecordId) return null
  if (minVersion !== undefined && value.version < minVersion) return null
  return value
}

function deepCanonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepCanonicalEqual(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>
    const objB = b as Record<string, unknown>
    const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined)
    const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined)
    if (keysA.length !== keysB.length) return false
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(objB, k)) return false
      if (!deepCanonicalEqual(objA[k], objB[k])) return false
    }
    return true
  }
  return false
}

/**
 * Validates that a newly read/adopted RecordDetail genuinely progressed from `previousRecord`:
 * - Matches contract schema, expectedRecordId, and minVersion
 * - Never regresses below previousRecord.version; immutable kind & assigned runId cannot change
 * - Same version (=== previousRecord.version) MUST have identical revisionId and exact canonical content
 * - Higher version (> previousRecord.version) MUST have a new revisionId
 * - Event history is strictly append-only with unique event IDs: the entire prefix [0..prev.length-1]
 *   MUST match previousRecord.events in exact order, id, kind, recordedAt, occurred, body, and sourceRefs/locators
 */
export function validateProgressedRecordDetail(
  value: unknown,
  expectedRecordId: string,
  previousRecord: RecordDetail | null,
  minVersion?: number | undefined,
): RecordDetail | null {
  const detail = validateMobileRecordDetail(value, expectedRecordId, minVersion)
  if (!detail) return null
  // Reject duplicate event IDs unconditionally
  const seenEventIds = new Set<string>()
  for (const ev of detail.events) {
    if (seenEventIds.has(ev.id)) return null
    seenEventIds.add(ev.id)
  }
  if (previousRecord && previousRecord.recordId === expectedRecordId) {
    if (detail.version < previousRecord.version) {
      return null
    }
    if (detail.kind !== previousRecord.kind) {
      return null
    }
    if (previousRecord.runId !== undefined && detail.runId !== previousRecord.runId) {
      return null
    }
    if (detail.version === previousRecord.version) {
      if (detail.revisionId !== previousRecord.revisionId) {
        return null
      }
      if (!deepCanonicalEqual(detail, previousRecord)) {
        return null
      }
      return detail
    }
    // detail.version > previousRecord.version
    if (detail.revisionId === previousRecord.revisionId) {
      return null
    }
    if (detail.events.length < previousRecord.events.length) {
      return null
    }
    for (let i = 0; i < previousRecord.events.length; i += 1) {
      if (!deepCanonicalEqual(detail.events[i], previousRecord.events[i])) {
        return null
      }
    }
  }
  return detail
}

export function normalizeMobileHistoryError(err: unknown): {
  readonly code: string
  readonly message: string
  readonly sessionExpired: boolean
} {
  const base = normalizeCatalogError(err)
  const expired = isSessionExpiredError(err)
  if (expired) {
    return {
      code: base.code === 'STALE_SESSION' ? 'STALE_SESSION' : 'SESSION_EXPIRED',
      message:
        '当前登录会话已过期或被撤销，已暂停写入与队列同步；当前编辑区尚未持久化的输入暂留在界面内存中（未同步至云端），请重新登录或自行备份。',
      sessionExpired: true,
    }
  }
  if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'OFFLINE') {
    return {
      code: 'NETWORK_INTERRUPTED',
      message: '当前处于离线状态，已暂停联网提交与同步；本机草稿与已载入内容均已安全保留。',
      sessionExpired: false,
    }
  }
  return {
    code: base.code,
    message: base.message,
    sessionExpired: false,
  }
}

export function mergeEffectiveDetailSources(
  activeRecordSources: readonly SourceDetail[],
  sources: readonly SourceDetail[],
): readonly SourceDetail[] {
  const map = new Map<string, SourceDetail>()
  for (const s of activeRecordSources) {
    map.set(makePinnedSourceKey(s.sourceId, s.version), s)
  }
  for (const s of sources) {
    const k = makePinnedSourceKey(s.sourceId, s.version)
    if (!map.has(k)) map.set(k, s)
  }
  return Array.from(map.values())
}

export function makePinnedSourceKey(sourceId: string, version: number): string {
  return `${sourceId}@${version}`
}

export function canonicalSourceRefKey(ref: SourceRef): string {
  return `${ref.sourceId}@${ref.version}#${ref.locator ? JSON.stringify(ref.locator) : 'whole'}`
}

export function deduplicateRecordAllSourceRefs(record: RecordDetail): readonly SourceRef[] {
  const seen = new Set<string>()
  const out: SourceRef[] = []
  for (const ref of record.sourceRefs) {
    const k = canonicalSourceRefKey(ref)
    if (!seen.has(k)) {
      seen.add(k)
      out.push(ref)
    }
  }
  for (const ev of record.events) {
    if (!ev.sourceRefs) continue
    for (const ref of ev.sourceRefs) {
      const k = canonicalSourceRefKey(ref)
      if (!seen.has(k)) {
        seen.add(k)
        out.push(ref)
      }
    }
  }
  return out
}

export function extractFindItemVersion(item: FindResultItem): number | null {
  const ext = item as FindResultItemWithServerLocators
  if (typeof ext.version === 'number' && Number.isSafeInteger(ext.version) && ext.version >= 1) {
    return ext.version
  }
  if (ext.matchedSourceRef && ext.matchedSourceRef.sourceId === item.id) {
    return ext.matchedSourceRef.version
  }
  if (ext.matchedSourceRefs && ext.matchedSourceRefs.length > 0) {
    const versions = new Set(
      ext.matchedSourceRefs.filter((r) => r.sourceId === item.id).map((r) => r.version),
    )
    if (versions.size === 1) return Array.from(versions)[0]!
  }
  if (item.sourceRefs && item.sourceRefs.length > 0) {
    const versions = new Set(
      item.sourceRefs.filter((r) => r.sourceId === item.id).map((r) => r.version),
    )
    if (versions.size === 1) return Array.from(versions)[0]!
  }
  return null
}

export function canonicalFindItemKey(item: FindResultItem): string {
  const ext = item as FindResultItemWithServerLocators
  const ver = extractFindItemVersion(item)
  const refSigs = (
    ext.matchedSourceRefs ??
    (ext.matchedSourceRef ? [ext.matchedSourceRef] : undefined) ??
    item.sourceRefs ??
    []
  )
    .map(canonicalSourceRefKey)
    .join('|')
  return `${item.kind}:${item.id}@${ver ?? ''}#${refSigs}`
}

export function buildMobileHistoryDisplayMapping(items: readonly FindResultItem[]): {
  readonly displayItems: readonly FindResultItem[]
  readonly originalByDisplayId: ReadonlyMap<string, FindResultItem>
} {
  const idCounts = new Map<string, number>()
  for (const item of items) {
    idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1)
  }
  let hasDuplicate = false
  for (const count of idCounts.values()) {
    if (count > 1) {
      hasDuplicate = true
      break
    }
  }
  const originalByDisplayId = new Map<string, FindResultItem>()
  if (!hasDuplicate) {
    for (const item of items) {
      originalByDisplayId.set(item.id, item)
    }
    return { displayItems: items, originalByDisplayId }
  }
  const usedIds = new Set<string>()
  const displayItems = items.map((item, idx) => {
    if ((idCounts.get(item.id) ?? 0) <= 1 && !usedIds.has(item.id)) {
      usedIds.add(item.id)
      originalByDisplayId.set(item.id, item)
      return item
    }
    const ver = extractFindItemVersion(item)
    let displayId = ver !== null ? `${item.id}@v${ver}` : `${item.id}#${idx + 1}`
    if (usedIds.has(displayId)) {
      displayId = `${displayId}#${idx + 1}`
    }
    usedIds.add(displayId)
    originalByDisplayId.set(displayId, item)
    return { ...item, id: displayId }
  })
  return { displayItems, originalByDisplayId }
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
}

function isValidSaveStateObject(raw: unknown): boolean {
  if (!isPlainRecord(raw) || hasUnsafePrototypeKeys(raw)) return false
  if (typeof raw.state !== 'string' || !VALID_SAVE_STATES.has(raw.state)) return false
  if (raw.state === 'partial') {
    return isNonNegativeSafeInt(raw.pendingCount)
  }
  if (raw.state === 'failed') {
    return typeof raw.code === 'string' && raw.code.length > 0 && typeof raw.localCopy === 'boolean'
  }
  if (raw.state === 'conflict') {
    return isPositiveSafeInt(raw.baseVersion) && isPositiveSafeInt(raw.currentVersion)
  }
  return true
}

export function validateSyncQueueItem(raw: unknown): SyncQueueItem | null {
  if (!isPlainRecord(raw) || hasUnsafePrototypeKeys(raw)) return null
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0 || CONTROL_CHAR_RE.test(raw.id)) {
    return null
  }
  if (typeof raw.title !== 'string' || CONTROL_CHAR_RE.test(raw.title)) return null
  if (typeof raw.kind !== 'string' || !VALID_QUEUE_KINDS.has(raw.kind)) return null
  if (typeof raw.updatedAt !== 'string' || raw.updatedAt.trim().length === 0) return null
  if (!isValidSaveStateObject(raw.saveState)) return null
  if (
    !isNonNegativeSafeInt(raw.totalSlots) ||
    !isNonNegativeSafeInt(raw.verifiedSlots) ||
    !isNonNegativeSafeInt(raw.pendingSlots) ||
    !isNonNegativeSafeInt(raw.failedSlots) ||
    !isNonNegativeSafeInt(raw.externalSlots)
  ) {
    return null
  }
  if (raw.recordId !== undefined && typeof raw.recordId !== 'string') return null
  if (raw.draftId !== undefined && typeof raw.draftId !== 'string') return null
  if (raw.slots !== undefined) {
    if (!Array.isArray(raw.slots)) return null
    const seenSlots = new Set<string>()
    for (const s of raw.slots) {
      if (!isPlainRecord(s) || hasUnsafePrototypeKeys(s)) return null
      if (typeof s.localFileId !== 'string' || s.localFileId.length === 0 || seenSlots.has(s.localFileId)) {
        return null
      }
      seenSlots.add(s.localFileId)
      if (typeof s.name !== 'string' || !isNonNegativeSafeInt(s.bytes)) return null
      if (
        s.status !== 'verified' &&
        s.status !== 'uploading' &&
        s.status !== 'pending' &&
        s.status !== 'failed' &&
        s.status !== 'external_only'
      ) {
        return null
      }
    }
  }
  return structuredClone(raw as unknown as SyncQueueItem)
}

export function validateQueuePageResult(raw: unknown): MobileQueuePageResult | null {
  if (!isPlainRecord(raw) || hasUnsafePrototypeKeys(raw)) return null
  if (!Array.isArray(raw.items)) return null
  if (typeof raw.asOf !== 'string' || raw.asOf.trim().length === 0) return null
  if (
    raw.lastSyncedAt !== undefined &&
    raw.lastSyncedAt !== null &&
    typeof raw.lastSyncedAt !== 'string'
  ) {
    return null
  }
  const seenIds = new Set<string>()
  const items: SyncQueueItem[] = []
  for (const entry of raw.items) {
    const valid = validateSyncQueueItem(entry)
    if (!valid || seenIds.has(valid.id)) return null
    seenIds.add(valid.id)
    items.push(valid)
  }
  return {
    items,
    ...(raw.lastSyncedAt !== undefined ? { lastSyncedAt: raw.lastSyncedAt } : {}),
    asOf: raw.asOf,
  }
}

export function validateQueueActionReceipt(
  raw: unknown,
  expectedItemId?: string | undefined,
): { readonly ok: true, readonly receipt: MobileQueueActionReceipt | null } | { readonly ok: false } {
  if (raw === undefined || raw === null) {
    return { ok: true, receipt: null }
  }
  if (!isPlainRecord(raw) || hasUnsafePrototypeKeys(raw)) {
    return { ok: false }
  }
  if (raw.itemId !== undefined) {
    if (typeof raw.itemId !== 'string' || raw.itemId.length === 0) return { ok: false }
    if (expectedItemId && raw.itemId !== expectedItemId) return { ok: false }
  }
  if (raw.recordId !== undefined && typeof raw.recordId !== 'string') {
    return { ok: false }
  }
  if (raw.saveState !== undefined && !isValidSaveStateObject(raw.saveState)) {
    return { ok: false }
  }
  let validatedItems: readonly SyncQueueItem[] | undefined
  if (raw.updatedItems !== undefined) {
    if (!Array.isArray(raw.updatedItems)) return { ok: false }
    const seen = new Set<string>()
    const next: SyncQueueItem[] = []
    for (const entry of raw.updatedItems) {
      const valid = validateSyncQueueItem(entry)
      if (!valid || seen.has(valid.id)) return { ok: false }
      seen.add(valid.id)
      next.push(valid)
    }
    validatedItems = next
  }
  return {
    ok: true,
    receipt: {
      ...(typeof raw.itemId === 'string' ? { itemId: raw.itemId } : {}),
      ...(typeof raw.recordId === 'string' ? { recordId: raw.recordId } : {}),
      ...(raw.saveState !== undefined ? { saveState: structuredClone(raw.saveState as MobileQueueActionReceipt['saveState']) } : {}),
      ...(validatedItems !== undefined ? { updatedItems: validatedItems } : {}),
      ...(typeof raw.lastSyncedAt === 'string' || raw.lastSyncedAt === null
        ? { lastSyncedAt: raw.lastSyncedAt }
        : {}),
      ...(typeof raw.asOf === 'string' ? { asOf: raw.asOf } : {}),
    },
  }
}

/**
 * Verifies strict consistency between a loaded RecordDetail, its exact pinned SourceDetails,
 * and any SyncQueueItems referencing the same recordId (N09 pass criterion: 来源状态与附件一致).
 */
export function evaluateRecordQueueConsistency(
  record: RecordDetail | null,
  sources: readonly SourceDetail[],
  queueItems: readonly SyncQueueItem[],
): RecordQueueConsistencyReport {
  if (!record) {
    return {
      status: 'no_queue_item',
      consistent: true,
      matchedQueueItemIds: [],
      verifiedFileCount: 0,
      pendingFileCount: 0,
      failedFileCount: 0,
      expectedManagedFileCount: 0,
      externalSourceCount: 0,
      missingPinnedSourceCount: 0,
      mismatchReasons: [],
      summaryText: '未选择记录',
    }
  }

  const sourceByPinnedKey = new Map<string, SourceDetail>()
  for (const s of sources) {
    sourceByPinnedKey.set(makePinnedSourceKey(s.sourceId, s.version), s)
  }

  const allRefs = deduplicateRecordAllSourceRefs(record)
  const seenSourceKeys = new Set<string>()
  type CanonicalManagedFile = {
    readonly identityKey: string
    readonly localFileIds: Set<string>
    readonly bytes: number
    readonly sha256: string
    bytesConflict: boolean
    sha256Conflict: boolean
    verified: boolean
  }
  const canonicalManagedFiles = new Map<string, CanonicalManagedFile>()
  const bySourceLocalKey = new Map<
    string,
    { readonly identityKey: string, readonly bytes: number, readonly sha256: string }
  >()
  const expectedByLocalFileId = new Map<
    string,
    { readonly identityKey: string, readonly bytes: number, verified: boolean }
  >()
  let externalSourceCount = 0
  let missingPinnedSourceCount = 0
  const mismatchReasons: string[] = []

  for (const ref of allRefs) {
    const key = makePinnedSourceKey(ref.sourceId, ref.version)
    if (seenSourceKeys.has(key)) continue
    seenSourceKeys.add(key)
    const detail = sourceByPinnedKey.get(key)
    if (!detail) {
      missingPinnedSourceCount += 1
      continue
    }
    if (detail.source.kind === 'managed') {
      for (const fileMeta of detail.source.files) {
        const receipt = detail.files.find((f) => f.localFileId === fileMeta.localFileId)
        const identityKey = receipt?.fileId
          ? `file:${receipt.fileId}`
          : `local:${detail.sourceId}:${fileMeta.localFileId}`
        const normalizedSha256 = fileMeta.sha256.toLowerCase()
        const verifiedHere = receipt?.state === 'verified'

        // Cross-check same (sourceId, localFileId) across versions for fileId/bytes/sha256 identity contradiction
        const sourceLocalKey = `${detail.sourceId}:${fileMeta.localFileId}`
        const prevSlotMeta = bySourceLocalKey.get(sourceLocalKey)
        if (prevSlotMeta) {
          if (
            prevSlotMeta.identityKey !== identityKey ||
            prevSlotMeta.bytes !== fileMeta.bytes ||
            prevSlotMeta.sha256 !== normalizedSha256
          ) {
            mismatchReasons.push(
              `同一来源槽位（${fileMeta.localFileId.slice(0, 8)}）在不同固定版本中的文件身份或摘要声明不一致。`,
            )
          }
        } else {
          bySourceLocalKey.set(sourceLocalKey, {
            identityKey,
            bytes: fileMeta.bytes,
            sha256: normalizedSha256,
          })
        }

        const existing = canonicalManagedFiles.get(identityKey)
        if (existing) {
          existing.localFileIds.add(fileMeta.localFileId)
          if (existing.bytes !== fileMeta.bytes) {
            existing.bytesConflict = true
          }
          if (existing.sha256 !== normalizedSha256) {
            existing.sha256Conflict = true
          }
          existing.verified = existing.verified && verifiedHere
        } else {
          canonicalManagedFiles.set(identityKey, {
            identityKey,
            localFileIds: new Set([fileMeta.localFileId]),
            bytes: fileMeta.bytes,
            sha256: normalizedSha256,
            bytesConflict: false,
            sha256Conflict: false,
            verified: verifiedHere,
          })
        }
      }
    } else if (detail.source.kind === 'external') {
      externalSourceCount += 1
    }
  }

  let expectedManagedFileCount = 0
  let verifiedFileCount = 0
  let pendingFileCount = 0
  for (const entry of canonicalManagedFiles.values()) {
    expectedManagedFileCount += 1
    if (entry.verified) verifiedFileCount += 1
    else pendingFileCount += 1
    if (entry.bytesConflict) {
      mismatchReasons.push(`同一托管文件（${entry.identityKey}）在不同固定版本中的字节长度声明不一致。`)
    }
    if (entry.sha256Conflict) {
      mismatchReasons.push(`同一托管文件（${entry.identityKey}）在不同固定版本中的 SHA-256 摘要声明不一致。`)
    }
    for (const lid of entry.localFileIds) {
      expectedByLocalFileId.set(lid, {
        identityKey: entry.identityKey,
        bytes: entry.bytes,
        verified: entry.verified,
      })
    }
  }

  const matched = queueItems.filter((item) => item.recordId === record.recordId)
  let failedFileCount = 0

  if (matched.length === 0) {
    if (mismatchReasons.length > 0) {
      return {
        status: 'inconsistent',
        consistent: false,
        matchedQueueItemIds: [],
        verifiedFileCount,
        pendingFileCount,
        failedFileCount: 0,
        expectedManagedFileCount,
        externalSourceCount,
        missingPinnedSourceCount,
        mismatchReasons,
        summaryText: `来源状态与附件回执存在差异（${mismatchReasons.length} 项），已阻止误报已同步，请刷新或核对队列。`,
      }
    }
    if (pendingFileCount > 0 || missingPinnedSourceCount > 0) {
      return {
        status: 'pending_local',
        consistent: true,
        matchedQueueItemIds: [],
        verifiedFileCount,
        pendingFileCount,
        failedFileCount: 0,
        expectedManagedFileCount,
        externalSourceCount,
        missingPinnedSourceCount,
        mismatchReasons: [],
        summaryText:
          missingPinnedSourceCount > 0
            ? `关联来源中有 ${missingPinnedSourceCount} 个固定版本尚未载入（已核验附件 ${verifiedFileCount}/${expectedManagedFileCount}）。`
            : `托管附件仍有 ${pendingFileCount} 份待核验（已核验 ${verifiedFileCount}/${expectedManagedFileCount}）。`,
      }
    }
    return {
      status: 'no_queue_item',
      consistent: true,
      matchedQueueItemIds: [],
      verifiedFileCount,
      pendingFileCount,
      failedFileCount: 0,
      expectedManagedFileCount,
      externalSourceCount,
      missingPinnedSourceCount: 0,
      mismatchReasons: [],
      summaryText:
        expectedManagedFileCount > 0 || externalSourceCount > 0
          ? `全部固定来源与附件一致（已核验托管文件 ${verifiedFileCount}/${expectedManagedFileCount}，外链 ${externalSourceCount} 份）。`
          : '当前记录无待传队列项。',
    }
  }

  let hasActiveUnsyncedQueue = false
  let unsyncedQueueCount = 0
  let hasUnsyncedK3Queue = false
  const syncedSourceItems: SyncQueueItem[] = []
  const coveredCanonicalIdentities = new Set<string>()
  let anonymousSyncedSourceVerifiedSlots = 0
  let hasAnySourceSlotMismatch = false

  for (const item of matched) {
    failedFileCount += item.failedSlots
    const slotMetrics = getItemSlotMetrics(item)
    if (slotMetrics.hasInvalidCount) {
      mismatchReasons.push(`队列项「${item.title}」的附件槽位总数与分项计数自相矛盾。`)
    }
    if (isItemStateInconsistent(item)) {
      mismatchReasons.push(`队列项「${item.title}」的同步状态与槽位统计自相矛盾。`)
    }
    const claimsSynced = item.saveState.state === 'synced'
    const actuallyComplete = isItemActuallyComplete(item)
    if (claimsSynced && !actuallyComplete) {
      mismatchReasons.push(`队列项「${item.title}」标注已同步但仍有未完成或失败附件槽位。`)
    }
    if (claimsSynced && pendingFileCount > 0) {
      mismatchReasons.push(
        `队列项「${item.title}」标注已同步，但固定来源仍有 ${pendingFileCount} 份托管文件处于待核验状态。`,
      )
    }
    if (claimsSynced && missingPinnedSourceCount > 0) {
      mismatchReasons.push(
        `队列项「${item.title}」标注已同步，但有 ${missingPinnedSourceCount} 个固定来源版本未能核验。`,
      )
    }

    // Per-slot real byte length, identity, and status check against pinned SourceDetails
    if (item.slots && item.slots.length > 0) {
      for (const s of item.slots) {
        const expected = expectedByLocalFileId.get(s.localFileId)
        if (expected) {
          if (s.bytes !== expected.bytes) {
            hasAnySourceSlotMismatch = true
            mismatchReasons.push(
              `队列项「${item.title}」附件槽位「${s.name}」字节数（${s.bytes}）与固定来源清单（${expected.bytes}）不一致。`,
            )
          }
          if (claimsSynced && s.status !== 'verified') {
            hasAnySourceSlotMismatch = true
            mismatchReasons.push(
              `队列项「${item.title}」标注已同步，但附件槽位「${s.name}」状态为 ${s.status}。`,
            )
          } else if (s.status === 'verified' && !expected.verified) {
            hasAnySourceSlotMismatch = true
            mismatchReasons.push(
              `队列项「${item.title}」附件槽位「${s.name}」标注已核验，但固定来源仍为待核验状态。`,
            )
          } else if (claimsSynced && s.status === 'verified' && s.bytes === expected.bytes) {
            coveredCanonicalIdentities.add(expected.identityKey)
          }
        } else if (claimsSynced && item.kind === 'source' && expectedManagedFileCount > 0 && s.status === 'verified') {
          hasAnySourceSlotMismatch = true
          mismatchReasons.push(
            `队列项「${item.title}」附件槽位「${s.name}」无法匹配记录固定来源中的任何托管文件。`,
          )
        }
      }
    }

    if (claimsSynced && (item.kind === 'source' || item.totalSlots > 0)) {
      syncedSourceItems.push(item)
      if (!item.slots || item.slots.length === 0) {
        anonymousSyncedSourceVerifiedSlots += item.verifiedSlots
      }
    }

    if (!claimsSynced || !actuallyComplete) {
      hasActiveUnsyncedQueue = true
      unsyncedQueueCount += 1
      if (item.kind === 'record_patch' || item.kind === 'link' || item.kind === 'draft') {
        hasUnsyncedK3Queue = true
      }
    }
  }

  // Aggregate check across all matched source/slot-bearing items so partial multi-queue items partition cleanly
  // while still blocking forged totalSlots:0, externalSlots spoofing managed files, or missing verified files.
  const allSourceItems = matched.filter((it) => it.kind === 'source' || it.totalSlots > 0)
  if (
    expectedManagedFileCount > 0 &&
    !hasAnySourceSlotMismatch &&
    allSourceItems.length > 0 &&
    allSourceItems.every((it) => it.saveState.state === 'synced')
  ) {
    const totalCovered = coveredCanonicalIdentities.size + anonymousSyncedSourceVerifiedSlots
    if (totalCovered < expectedManagedFileCount) {
      mismatchReasons.push(
        `已同步来源队列合计核验托管附件（${totalCovered}）少于记录固定来源去重托管文件数（${expectedManagedFileCount}）。`,
      )
    }
  }

  if (mismatchReasons.length > 0) {
    return {
      status: 'inconsistent',
      consistent: false,
      matchedQueueItemIds: matched.map((m) => m.id),
      verifiedFileCount,
      pendingFileCount,
      failedFileCount,
      expectedManagedFileCount,
      externalSourceCount,
      missingPinnedSourceCount,
      mismatchReasons,
      summaryText: `来源状态与附件回执存在差异（${mismatchReasons.length} 项），已阻止误报已同步，请刷新或核对队列。`,
    }
  }

  if (hasActiveUnsyncedQueue || pendingFileCount > 0) {
    const k2DoneK3Pending =
      expectedManagedFileCount > 0 &&
      pendingFileCount === 0 &&
      missingPinnedSourceCount === 0 &&
      hasActiveUnsyncedQueue
    return {
      status: 'pending_local',
      consistent: true,
      matchedQueueItemIds: matched.map((m) => m.id),
      verifiedFileCount,
      pendingFileCount,
      failedFileCount,
      expectedManagedFileCount,
      externalSourceCount,
      missingPinnedSourceCount,
      mismatchReasons: [],
      summaryText: k2DoneK3Pending
        ? hasUnsyncedK3Queue
          ? `K2 托管附件已全部核验（${verifiedFileCount}/${expectedManagedFileCount}），但 K3 记录/关联回执尚未确认（仍有 ${unsyncedQueueCount} 条队列项待同步），不可视为已同步。`
          : `K2 托管附件已核验（${verifiedFileCount}/${expectedManagedFileCount}），但关联同步队列回执尚未确认完成（待确认 ${unsyncedQueueCount} 项），不可视为已同步。`
        : `关联 ${matched.length} 条队列项正在等待同步或重试（已核验附件 ${verifiedFileCount}/${expectedManagedFileCount}，失败槽位 ${failedFileCount}）。`,
    }
  }

  return {
    status: 'aligned',
    consistent: true,
    matchedQueueItemIds: matched.map((m) => m.id),
    verifiedFileCount,
    pendingFileCount,
    failedFileCount,
    expectedManagedFileCount,
    externalSourceCount,
    missingPinnedSourceCount,
    mismatchReasons: [],
    summaryText: `记录、固定来源与队列回执完全一致（已核验托管文件 ${verifiedFileCount}/${expectedManagedFileCount}，外链 ${externalSourceCount} 份）。`,
  }
}

export function createMobileHistorySnapshot(input: {
  readonly sessionKey: string
  readonly activeSurface: MobileHistorySurface
  readonly queueFilter: QueueFilter
  readonly searchQuery: string
  readonly searchMode: FindMode
  readonly searchFilters: FindFilters
  readonly activeRecordId: string | null
  readonly detailSubTab: MobileHistoryDetailSubTab
}): MobileHistorySnapshot {
  return {
    format: MOBILE_HISTORY_SNAPSHOT_FORMAT,
    sessionKey: input.sessionKey,
    activeSurface: input.activeSurface,
    queueFilter: input.queueFilter,
    searchQuery: input.searchQuery.slice(0, MAX_SNAPSHOT_QUERY_LEN),
    searchMode: input.searchMode,
    searchFilters: structuredClone(input.searchFilters),
    activeRecordId: input.activeRecordId,
    detailSubTab: input.detailSubTab,
    pausedAt: new Date().toISOString(),
  }
}

function validateFindFilters(raw: unknown): FindFilters | null {
  if (!isPlainRecord(raw) || hasUnsafePrototypeKeys(raw)) return null
  for (const key of Object.keys(raw)) {
    if (!VALID_FIND_FILTER_KEYS.has(key)) return null
  }
  const out: FindFilters = {}
  const strKeys = ['scopeId', 'scopeLabel', 'folderId', 'folderLabel', 'dateFrom', 'dateTo'] as const
  for (const k of strKeys) {
    const val = raw[k]
    if (val !== undefined) {
      if (typeof val !== 'string' || CONTROL_CHAR_RE.test(val)) return null
      out[k] = val
    }
  }
  if (raw.unfiledOnly !== undefined) {
    if (typeof raw.unfiledOnly !== 'boolean') return null
    out.unfiledOnly = raw.unfiledOnly
  }
  if (raw.untranscribedImagesOnly !== undefined) {
    if (typeof raw.untranscribedImagesOnly !== 'boolean') return null
    out.untranscribedImagesOnly = raw.untranscribedImagesOnly
  }
  if (raw.kinds !== undefined) {
    if (!Array.isArray(raw.kinds)) return null
    const kinds: FindItemKind[] = []
    for (const k of raw.kinds) {
      if (typeof k !== 'string' || !VALID_FIND_ITEM_KINDS.has(k as FindItemKind)) return null
      kinds.push(k as FindItemKind)
    }
    out.kinds = kinds
  }
  if (raw.execution !== undefined) {
    if (!Array.isArray(raw.execution)) return null
    const execs: Execution[] = []
    for (const e of raw.execution) {
      if (typeof e !== 'string' || !VALID_EXECUTIONS.has(e as Execution)) return null
      execs.push(e as Execution)
    }
    out.execution = execs
  }
  if (raw.filing !== undefined) {
    if (!Array.isArray(raw.filing)) return null
    const filings: FindFilingState[] = []
    for (const f of raw.filing) {
      if (typeof f !== 'string' || !VALID_FILINGS.has(f as FindFilingState)) return null
      filings.push(f as FindFilingState)
    }
    out.filing = filings
  }
  if (raw.availability !== undefined) {
    if (!Array.isArray(raw.availability)) return null
    const avails: FindAvailability[] = []
    for (const a of raw.availability) {
      if (typeof a !== 'string' || !VALID_AVAILABILITIES.has(a as FindAvailability)) return null
      avails.push(a as FindAvailability)
    }
    out.availability = avails
  }
  if (raw.chips !== undefined) {
    if (!Array.isArray(raw.chips)) return null
    const chips: FindFilterChip[] = []
    for (const c of raw.chips) {
      if (!isPlainRecord(c) || hasUnsafePrototypeKeys(c)) return null
      if (
        typeof c.id !== 'string' ||
        typeof c.label !== 'string' ||
        typeof c.value !== 'string' ||
        typeof c.kind !== 'string' ||
        !VALID_CHIP_KINDS.has(c.kind as FindFilterChipKind) ||
        CONTROL_CHAR_RE.test(c.id) ||
        CONTROL_CHAR_RE.test(c.label) ||
        CONTROL_CHAR_RE.test(c.value)
      ) {
        return null
      }
      if (c.autoParsed !== undefined && typeof c.autoParsed !== 'boolean') return null
      if (c.removable !== undefined && typeof c.removable !== 'boolean') return null
      chips.push({
        id: c.id,
        label: c.label,
        value: c.value,
        kind: c.kind as FindFilterChipKind,
        ...(c.autoParsed !== undefined ? { autoParsed: c.autoParsed } : {}),
        ...(c.removable !== undefined ? { removable: c.removable } : {}),
      })
    }
    out.chips = chips
  }
  return out
}

export function parseMobileHistorySnapshot(
  raw: unknown,
  expectedSessionKey: string,
):
  | { readonly ok: true, readonly snapshot: MobileHistorySnapshot }
  | { readonly ok: false, readonly reason: 'invalid_format' | 'session_mismatch' | 'corrupted' } {
  if (!isPlainRecord(raw) || hasUnsafePrototypeKeys(raw)) {
    return { ok: false, reason: 'invalid_format' }
  }
  if (raw.format !== MOBILE_HISTORY_SNAPSHOT_FORMAT) {
    return { ok: false, reason: 'invalid_format' }
  }
  if (typeof raw.sessionKey !== 'string' || raw.sessionKey.length === 0) {
    return { ok: false, reason: 'corrupted' }
  }
  if (raw.sessionKey !== expectedSessionKey) {
    return { ok: false, reason: 'session_mismatch' }
  }
  if (
    typeof raw.activeSurface !== 'string' ||
    !VALID_SURFACES.has(raw.activeSurface as MobileHistorySurface)
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  if (
    typeof raw.queueFilter !== 'string' ||
    !VALID_QUEUE_FILTERS.has(raw.queueFilter as QueueFilter)
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  if (
    typeof raw.searchQuery !== 'string' ||
    raw.searchQuery.length > MAX_SNAPSHOT_QUERY_LEN ||
    CONTROL_CHAR_RE.test(raw.searchQuery)
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  if (typeof raw.searchMode !== 'string' || !VALID_FIND_MODES.has(raw.searchMode as FindMode)) {
    return { ok: false, reason: 'corrupted' }
  }
  const validatedFilters = validateFindFilters(raw.searchFilters)
  if (!validatedFilters) {
    return { ok: false, reason: 'corrupted' }
  }
  if (raw.activeRecordId !== null && !isValidUuidV4(raw.activeRecordId)) {
    return { ok: false, reason: 'corrupted' }
  }
  if (
    typeof raw.detailSubTab !== 'string' ||
    !VALID_DETAIL_SUBTABS.has(raw.detailSubTab as MobileHistoryDetailSubTab)
  ) {
    return { ok: false, reason: 'corrupted' }
  }
  const activeSurface =
    raw.activeSurface === 'detail' && raw.activeRecordId === null
      ? 'history'
      : (raw.activeSurface as MobileHistorySurface)

  return {
    ok: true,
    snapshot: {
      format: MOBILE_HISTORY_SNAPSHOT_FORMAT,
      sessionKey: raw.sessionKey,
      activeSurface,
      queueFilter: raw.queueFilter as QueueFilter,
      searchQuery: raw.searchQuery,
      searchMode: raw.searchMode as FindMode,
      searchFilters: validatedFilters,
      activeRecordId: raw.activeRecordId,
      detailSubTab: raw.detailSubTab as MobileHistoryDetailSubTab,
      ...(typeof raw.pausedAt === 'string' ? { pausedAt: raw.pausedAt } : {}),
    },
  }
}

export function freezeMobileHistorySnapshot(
  snapshot: MobileHistoryStateSnapshot,
): MobileHistoryStateSnapshot {
  const cloned: MobileHistoryStateSnapshot = {
    ...snapshot,
    queueSummary: Object.freeze({ ...snapshot.queueSummary }),
  }
  return Object.freeze(cloned)
}
