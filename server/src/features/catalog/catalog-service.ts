import { randomBytes } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { folder as folderSchema, folderCommand, type Folder, type FolderCommand } from '../../../../contracts/catalog.ts'
import { id as uuidSchema } from '../../../../contracts/identity.ts'
import { recordDetail as recordDetailSchema, type Execution, type RecordKind, type RecordView } from '../../../../contracts/records.ts'
import {
  isPinnedSource,
  isSourcePage,
  sourceKey,
  type SourceCatalogPort,
} from '../../../../contracts/source-catalog.ts'
import { buildLocalCalendarProjection } from './calendar-engine.ts'
import { createCriteriaFingerprint, createScopedCursorCodec } from './cursor.ts'
import {
  buildOccurredSortKey,
  countCodePoints,
  enumeratePlainIsoDateRange,
  hasForbiddenUnicode,
  invertFixedIsoKey,
  normalizeInstantSortKey,
  parsePlainIsoDate,
} from './date-utils.ts'
import {
  MAX_QUERY_CODE_POINTS,
  classifyRecordAvailability,
  collectDeduplicatedRecordSourceRefs,
  executeCatalogSearch,
  extractRecordDisplayCode,
  extractRecordSummary,
  extractRecordTitle,
  isCountedRunRecord,
  pinnedSourceKey,
  type SourceCatalogEntryLike,
} from './search-engine.ts'
import {
  CatalogFeatureError,
  type CatalogAvailability,
  type CatalogCalendarQuery,
  type CatalogErrorCode,
  type CatalogFolderListing,
  type CatalogFolderSummary,
  type CatalogRecordEntry,
  type CatalogRecordListQuery,
  type CatalogRecordListResponse,
  type CatalogSearchFilters,
  type CatalogSearchItemKind,
  type CatalogSearchMode,
  type CatalogSearchQuery,
  type CatalogSearchResponse,
  type CatalogService,
  type CatalogServiceDependencies,
  type CatalogSortOrder,
  type MoveRecordBetweenFoldersInput,
  type MoveRecordBetweenFoldersResult,
} from './types.ts'

const DEFAULT_PAGE_LIMIT = 30
const MAX_PAGE_LIMIT = 100
const DEFAULT_MAX_RECORDS_SCAN = 50_000
const DEFAULT_MAX_SOURCES_SCAN = 50_000
const DEFAULT_MAX_PINNED_HISTORY_READS = 50_000
const PORT_FETCH_BATCH = 100
const MAX_FOLDER_VERSION = 2_147_483_647

const VALID_FOLDER_KINDS = new Set<Folder['kind']>(['folder', 'project', 'tag', 'series'])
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
const VALID_SEARCH_ITEM_KINDS = new Set<CatalogSearchItemKind>([
  ...VALID_RECORD_KINDS,
  'source',
  'file',
  'unfiled_source',
])
const VALID_EXECUTIONS = new Set<Execution>([
  'draft',
  'planned',
  'running',
  'ended',
  'aborted',
  'cancelled',
])
const VALID_FILINGS = new Set<RecordView['filing']>(['unfiled', 'partial', 'archived'])
const VALID_AVAILABILITIES = new Set<CatalogAvailability>([
  'managed',
  'external',
  'missing',
  'untranscribed_image',
])
const VALID_SORTS = new Set<CatalogSortOrder>([
  'occurred_desc',
  'occurred_asc',
  'modified_desc',
  'id_asc',
])

const ALLOWED_MOVE_KEYS = new Set([
  'recordId',
  'fromFolderId',
  'fromBaseVersion',
  'toFolderId',
  'toBaseVersion',
])
const ALLOWED_LIST_KEYS = new Set([
  'folderId',
  'kind',
  'filing',
  'execution',
  'sort',
  'cursor',
  'limit',
])
const ALLOWED_CALENDAR_KEYS = new Set(['from', 'to', 'topicFolderId', 'topicLabel', 'includeUndated'])
const ALLOWED_SEARCH_KEYS = new Set(['query', 'mode', 'filters', 'cursor', 'limit'])
const ALLOWED_FILTER_KEYS = new Set([
  'folderId',
  'folderKinds',
  'kinds',
  'execution',
  'filing',
  'dateFrom',
  'dateTo',
  'unfiledOnly',
  'untranscribedImagesOnly',
  'availability',
  'tag',
])
const ALLOWED_SOURCE_KEY_KEYS = new Set(['sourceId', 'version'])

function assertNotAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted()
}

function isAbortLike(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  try {
    if (err instanceof DOMException && err.name === 'AbortError') return true
    if (err instanceof Error && err.name === 'AbortError') return true
    return (
      typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: unknown }).name === 'AbortError'
    )
  } catch {
    return false
  }
}

/**
 * Single-read closed-object snapshot helper: rejects null/arrays/non-objects, rejects unexpected keys
 * (such as client-supplied spaceId/userId), converts getter throws to 400 INVALID_INPUT, and reads
 * each allowed property strictly ONCE (eliminating TOCTOU traps).
 */
function snapshotClosedObject(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }
  const out: Record<string, unknown> = Object.create(null)
  let keys: string[]
  try {
    if (Object.getOwnPropertySymbols(raw).length > 0) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    keys = Object.keys(raw)
  } catch (err) {
    if (err instanceof CatalogFeatureError) throw err
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }
  for (const key of keys) {
    if (!allowedKeys.has(key)) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    try {
      out[key] = (raw as Record<string, unknown>)[key]
    } catch {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
  }
  return out
}

function validateLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_PAGE_LIMIT
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }
  return limit
}

function validateOptionalUuid(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !Check(uuidSchema, value)) {
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }
  return value
}

function validatePositiveVersion(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value >= MAX_FOLDER_VERSION
  ) {
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }
  return value
}

function validateEnumArray<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<T>,
): readonly T[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }
  const out: T[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !allowed.has(item as T)) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    out.push(item as T)
  }
  return out
}

function validateOptionalBool(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'boolean') {
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }
  return raw
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const setA = new Set(a)
  if (setA.size !== b.length) return false
  return b.every((item) => setA.has(item))
}

function buildRecordListSortKey(record: RecordView, sort: CatalogSortOrder): string {
  switch (sort) {
    case 'id_asc':
      return record.recordId
    case 'modified_desc':
      return `${invertFixedIsoKey(normalizeInstantSortKey(record.modifiedAt))}|${record.recordId}`
    case 'occurred_asc': {
      const occ = buildOccurredSortKey(record.occurred)
      return `${occ ? `0|${occ}` : `1|${normalizeInstantSortKey(record.createdAt)}`}|${record.recordId}`
    }
    case 'occurred_desc':
    default: {
      const occ = buildOccurredSortKey(record.occurred)
      return `${occ ? `0|${invertFixedIsoKey(occ)}` : `1|${invertFixedIsoKey(normalizeInstantSortKey(record.createdAt))}`}|${record.recordId}`
    }
  }
}

const TRUSTED_PORT_ERROR_STATUS: Readonly<Record<CatalogErrorCode, number>> = {
  INVALID_INPUT: 400,
  SESSION_EXPIRED: 401,
  STALE_SESSION: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  STALE_PREVIEW: 409,
  ATTACHMENT_MISSING: 409,
  TEMPORARY_FAILURE: 503,
}

function isTrustedCatalogErrorCode(value: unknown): value is CatalogErrorCode {
  return typeof value === 'string' && Object.hasOwn(TRUSTED_PORT_ERROR_STATUS, value)
}

const SAFE_CONFLICT_DETAIL_KEYS = new Set([
  'targetId',
  'baseVersion',
  'currentVersion',
  'base',
  'current',
  'actions',
])

function sanitizePlainErrorDetails(details: unknown): Record<string, unknown> | undefined {
  try {
    if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined
    const proto = Object.getPrototypeOf(details)
    if (proto !== Object.prototype && proto !== null) return undefined
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(details)) {
      if (!SAFE_CONFLICT_DETAIL_KEYS.has(key)) continue
      out[key] = (details as Record<string, unknown>)[key]
    }
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

/**
 * Extracts a trusted CatalogErrorCode and HTTP status from port errors, supporting BOTH
 * CatalogFeatureError (`{ status, code, details }`) AND real A05 `Failure` (`{ status, message, details }`)
 * strictly through the trusted code allowlist. Auth failures (401/403) NEVER expose details.
 */
function extractTrustedPortError(err: unknown): {
  readonly status: number
  readonly code: CatalogErrorCode
  readonly details?: Record<string, unknown> | undefined
} {
  try {
    if (err instanceof CatalogFeatureError) {
      if (
        err.code === 'SESSION_EXPIRED' ||
        err.code === 'STALE_SESSION' ||
        err.code === 'FORBIDDEN'
      ) {
        return {
          status: err.code === 'FORBIDDEN' ? 403 : 401,
          code: err.code,
        }
      }
      return {
        status: err.status,
        code: err.code,
        ...(err.code === 'VERSION_CONFLICT' || err.code === 'STALE_PREVIEW'
          ? { details: sanitizePlainErrorDetails(err.details) }
          : {}),
      }
    }

    if (err && typeof err === 'object') {
      const obj = err as { status?: unknown, code?: unknown, message?: unknown, details?: unknown }
      const rawStatus =
        typeof obj.status === 'number' && Number.isSafeInteger(obj.status) ? obj.status : undefined
      // Only fall back to obj.message when obj.code is absent (real A05 Failure has no .code property).
      const hasExplicitCode = obj.code !== undefined
      const rawCode: CatalogErrorCode | undefined = hasExplicitCode
        ? isTrustedCatalogErrorCode(obj.code)
          ? obj.code
          : undefined
        : isTrustedCatalogErrorCode(obj.message)
          ? obj.message
          : undefined

      // Auth status ALWAYS maps to auth failure with ZERO leaked details regardless of message/details.
      if (rawStatus === 401) {
        return {
          status: 401,
          code: rawCode === 'STALE_SESSION' ? 'STALE_SESSION' : 'SESSION_EXPIRED',
        }
      }
      if (rawStatus === 403) {
        return {
          status: 403,
          code: 'FORBIDDEN',
        }
      }

      if (rawCode !== undefined) {
        if (rawCode === 'SESSION_EXPIRED' || rawCode === 'STALE_SESSION') {
          return { status: 401, code: rawCode }
        }
        if (rawCode === 'FORBIDDEN') {
          return { status: 403, code: 'FORBIDDEN' }
        }
        const expectedStatus = TRUSTED_PORT_ERROR_STATUS[rawCode]
        if (rawStatus === undefined || rawStatus === expectedStatus) {
          return {
            status: expectedStatus,
            code: rawCode,
            ...(rawCode === 'VERSION_CONFLICT' || rawCode === 'STALE_PREVIEW'
              ? { details: sanitizePlainErrorDetails(obj.details) }
              : {}),
          }
        }
      }
    }
  } catch {
    // Throwing getters fall closed to 503 TEMPORARY_FAILURE.
  }

  return { status: 503, code: 'TEMPORARY_FAILURE' }
}

function validateScanCap(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }
  return value
}

export function createCatalogService(deps: CatalogServiceDependencies): CatalogService {
  const { catalog, sources, resolveCode } = deps
  const nowFn = deps.now ?? (() => new Date())
  const maxRecordsScan = validateScanCap(deps.maxRecordsScan, DEFAULT_MAX_RECORDS_SCAN)
  const maxSourcesScan = validateScanCap(deps.maxSourcesScan, DEFAULT_MAX_SOURCES_SCAN)
  const maxPinnedReads = validateScanCap(deps.maxPinnedReads, DEFAULT_MAX_PINNED_HISTORY_READS)

  const secret =
    deps.cursorSecret && deps.cursorSecret.byteLength >= 16
      ? Buffer.from(deps.cursorSecret)
      : randomBytes(32)
  const scopeBinding =
    typeof deps.scopeBinding === 'string' && deps.scopeBinding.trim().length > 0
      ? deps.scopeBinding
      : randomBytes(16).toString('hex')
  const cursorCodec = createScopedCursorCodec(scopeBinding, secret)

  async function readValidatedFolders(signal?: AbortSignal): Promise<readonly Folder[]> {
    assertNotAborted(signal)
    const raw = await catalog.folders()
    assertNotAborted(signal)
    if (!Array.isArray(raw)) {
      throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
    }
    const seenIds = new Set<string>()
    const out: Folder[] = []
    for (const entry of raw) {
      if (!Check(folderSchema, entry) || seenIds.has(entry.id)) {
        throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
      }
      seenIds.add(entry.id)
      out.push(entry)
    }
    return out
  }

  async function readAllRecordsWithMeta(
    folderId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly records: readonly RecordView[], readonly undoneSplitIds: ReadonlySet<string> }> {
    assertNotAborted(signal)
    const collected: RecordView[] = []
    const undoneSplitIds = new Set<string>()
    const seenIds = new Set<string>()
    const seenCursors = new Set<string>()
    let after: string | undefined

    for (;;) {
      assertNotAborted(signal)
      const page = await catalog.list({
        limit: PORT_FETCH_BATCH,
        ...(after !== undefined ? { after } : {}),
        ...(folderId !== undefined ? { folderId } : {}),
      })
      assertNotAborted(signal)

      if (!page || !Array.isArray(page.items)) {
        throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
      }
      const pageRecordById = new Map<string, RecordView>()
      for (const item of page.items) {
        if (!Check(recordDetailSchema, item) || seenIds.has(item.recordId)) {
          throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
        }
        seenIds.add(item.recordId)
        pageRecordById.set(item.recordId, item)
        collected.push(item)
        if (collected.length > maxRecordsScan) {
          throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
        }
      }
      const rawUndone = (page as { readonly undoneSplitIds?: unknown }).undoneSplitIds
      if (rawUndone !== undefined) {
        if (!Array.isArray(rawUndone)) {
          throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
        }
        for (const uid of rawUndone) {
          if (
            typeof uid !== 'string' ||
            !Check(uuidSchema, uid) ||
            undoneSplitIds.has(uid)
          ) {
            throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
          }
          const pageItem = pageRecordById.get(uid)
          if (!pageItem || pageItem.filing !== 'archived') {
            throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
          }
          undoneSplitIds.add(uid)
        }
      }

      if (page.nextCursor === null) break
      if (
        typeof page.nextCursor !== 'string' ||
        page.nextCursor.length === 0 ||
        seenCursors.has(page.nextCursor) ||
        page.items.length === 0
      ) {
        throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
      }
      seenCursors.add(page.nextCursor)
      after = page.nextCursor
    }
    return { records: collected, undoneSplitIds }
  }

  async function readAllRecords(
    folderId: string | undefined,
    signal?: AbortSignal,
  ): Promise<readonly RecordView[]> {
    const { records } = await readAllRecordsWithMeta(folderId, signal)
    return records
  }

  async function readAllSources(signal?: AbortSignal): Promise<readonly SourceCatalogEntryLike[]> {
    if (!sources) return []
    assertNotAborted(signal)
    const collected: SourceCatalogEntryLike[] = []
    const seenIds = new Set<string>()
    const seenCursors = new Set<string>()
    let after: string | undefined

    for (;;) {
      assertNotAborted(signal)
      const query = {
        limit: PORT_FETCH_BATCH,
        ...(after !== undefined ? { after } : {}),
      }
      const page = await sources.list(query, signal)
      assertNotAborted(signal)

      if (!isSourcePage(page, query)) {
        throw new CatalogFeatureError(409, 'ATTACHMENT_MISSING')
      }
      for (const row of page.items) {
        if (seenIds.has(row.sourceId)) {
          throw new CatalogFeatureError(409, 'ATTACHMENT_MISSING')
        }
        seenIds.add(row.sourceId)
        collected.push(row)
        if (collected.length > maxSourcesScan) {
          throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
        }
      }
      if (page.nextCursor === null) break
      if (seenCursors.has(page.nextCursor)) {
        throw new CatalogFeatureError(409, 'ATTACHMENT_MISSING')
      }
      seenCursors.add(page.nextCursor)
      after = page.nextCursor
    }
    return collected
  }

  /**
   * Resolves EVERY exact historical (sourceId, version) pair referenced by records/events that is
   * absent from latest-only sources.list(), strictly sequentially via SourceCatalogPort.read()
   * (avoiding pg@8 single-client parallel query queueing warnings and late abort callbacks).
   * NEVER silently truncates or treats unread sources as missing: fails closed with 500 TEMPORARY_FAILURE
   * if the configured cap is exceeded or any port read fails.
   */
  async function resolveMissingPinnedSources(
    records: readonly RecordView[],
    latestSources: readonly SourceCatalogEntryLike[],
    signal?: AbortSignal,
  ): Promise<readonly SourceCatalogEntryLike[]> {
    if (!sources) return []
    const haveKeys = new Set<string>()
    for (const s of latestSources) {
      haveKeys.add(pinnedSourceKey(s.sourceId, s.version))
    }
    const missingPairs: { readonly sourceId: string, readonly version: number }[] = []
    const queued = new Set<string>()
    for (const rec of records) {
      for (const ref of collectDeduplicatedRecordSourceRefs(rec)) {
        const k = pinnedSourceKey(ref.sourceId, ref.version)
        if (haveKeys.has(k) || queued.has(k)) continue
        queued.add(k)
        missingPairs.push({ sourceId: ref.sourceId, version: ref.version })
        if (missingPairs.length > maxPinnedReads) {
          throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
        }
      }
    }
    if (missingPairs.length === 0) return []

    const resolved: SourceCatalogEntryLike[] = []
    for (const pair of missingPairs) {
      assertNotAborted(signal)
      const detail = await sources.read(
        { sourceId: pair.sourceId, version: pair.version },
        signal,
      )
      assertNotAborted(signal)
      if (detail === null) continue
      if (!isPinnedSource(detail, pair)) {
        throw new CatalogFeatureError(409, 'ATTACHMENT_MISSING')
      }
      const { parentVersion: _pv, duplicates: _dup, ...entry } = detail
      resolved.push(entry)
    }
    return resolved
  }

  async function listFolders(signal?: AbortSignal): Promise<CatalogFolderListing> {
    assertNotAborted(signal)
    const rawFolders = await readValidatedFolders(signal)
    const allRecords = await readAllRecords(undefined, signal)
    assertNotAborted(signal)

    const recordById = new Map<string, RecordView>()
    for (const r of allRecords) recordById.set(r.recordId, r)

    const activeFolders = rawFolders.filter((f) => !f.removed)
    const summaries: CatalogFolderSummary[] = activeFolders.map((folder) => {
      const runIds = new Set<string>()
      const validIds: string[] = []
      const seenMember = new Set<string>()
      for (const rid of folder.recordIds) {
        if (seenMember.has(rid)) continue
        const rec = recordById.get(rid)
        if (!rec) continue
        seenMember.add(rid)
        validIds.push(rid)
        if (isCountedRunRecord(rec) && rec.runId) {
          runIds.add(rec.runId)
        }
      }
      validIds.sort()
      return {
        ...folder,
        recordIds: validIds,
        recordCount: validIds.length,
        distinctRunCount: runIds.size,
      }
    })

    summaries.sort((a, b) => {
      const byLabel = a.label.localeCompare(b.label, 'zh-CN')
      return byLabel !== 0 ? byLabel : a.id.localeCompare(b.id)
    })

    const grouped: Record<Folder['kind'], CatalogFolderSummary[]> = {
      project: [],
      folder: [],
      series: [],
      tag: [],
    }
    for (const summary of summaries) {
      grouped[summary.kind].push(summary)
    }

    return {
      items: summaries,
      grouped,
      asOf: nowFn().toISOString(),
    }
  }

  function snapshotFolderCommand(rawInput: unknown): FolderCommand {
    if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    let action: unknown
    try {
      if (Object.getOwnPropertySymbols(rawInput).length > 0) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      action = (rawInput as Record<string, unknown>).action
    } catch (err) {
      if (err instanceof CatalogFeatureError) throw err
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }

    if (action === 'create') {
      const snap = snapshotClosedObject(rawInput, new Set(['action', 'kind', 'label']))
      const cmd: FolderCommand = {
        action: 'create',
        kind: snap.kind as Folder['kind'],
        label: snap.label as string,
      }
      if (!Check(folderCommand, cmd)) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      if (
        hasForbiddenUnicode(cmd.label) ||
        cmd.label.trim().length === 0 ||
        countCodePoints(cmd.label) > 255
      ) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      return Object.freeze(cmd)
    }

    if (action === 'link' || action === 'unlink' || action === 'remove') {
      const snap = snapshotClosedObject(rawInput, new Set(['action', 'id', 'baseVersion', 'recordIds']))
      if (!Array.isArray(snap.recordIds)) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      const recordIdsCopy = snap.recordIds.map((x) => {
        if (typeof x !== 'string') throw new CatalogFeatureError(400, 'INVALID_INPUT')
        return x
      })
      const baseVersion = validatePositiveVersion(snap.baseVersion)
      const cmd: FolderCommand = {
        action,
        id: snap.id as string,
        baseVersion,
        recordIds: recordIdsCopy,
      }
      if (!Check(folderCommand, cmd)) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      if (action !== 'remove' && cmd.recordIds.length === 0) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      return Object.freeze(cmd)
    }

    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }

  async function mutateFolder(rawInput: FolderCommand, signal?: AbortSignal): Promise<Folder> {
    assertNotAborted(signal)
    const cmd = snapshotFolderCommand(rawInput)

    let knownCreateIds: Set<string> | null = null
    if (cmd.action === 'create') {
      const existing = await readValidatedFolders(signal)
      knownCreateIds = new Set(existing.map((f) => f.id.toLowerCase()))
    }

    const updated = await catalog.mutate(cmd)
    assertNotAborted(signal)

    if (!Check(folderSchema, updated)) {
      throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
    }

    if (cmd.action === 'create') {
      if (
        updated.version !== 1 ||
        updated.removed ||
        updated.recordIds.length !== 0 ||
        updated.kind !== cmd.kind ||
        updated.label !== cmd.label ||
        knownCreateIds?.has(updated.id.toLowerCase())
      ) {
        throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
      }
    } else {
      if (updated.id !== cmd.id || updated.version !== cmd.baseVersion + 1) {
        throw new CatalogFeatureError(409, 'STALE_PREVIEW')
      }
      if (cmd.action === 'remove') {
        if (!updated.removed || updated.recordIds.length !== 0) {
          throw new CatalogFeatureError(409, 'STALE_PREVIEW')
        }
      } else if (cmd.action === 'link') {
        if (updated.removed || !cmd.recordIds.every((rid) => updated.recordIds.includes(rid))) {
          throw new CatalogFeatureError(409, 'STALE_PREVIEW')
        }
      } else if (cmd.action === 'unlink') {
        if (updated.removed || cmd.recordIds.some((rid) => updated.recordIds.includes(rid))) {
          throw new CatalogFeatureError(409, 'STALE_PREVIEW')
        }
      }
    }
    return updated
  }

  async function moveRecordBetweenFolders(
    rawInput: MoveRecordBetweenFoldersInput,
    signal?: AbortSignal,
  ): Promise<MoveRecordBetweenFoldersResult> {
    assertNotAborted(signal)
    const snap = snapshotClosedObject(rawInput, ALLOWED_MOVE_KEYS)
    const recordId = validateOptionalUuid(snap.recordId)
    const fromFolderId = validateOptionalUuid(snap.fromFolderId)
    const toFolderId = validateOptionalUuid(snap.toFolderId)
    const fromBaseVersion = validatePositiveVersion(snap.fromBaseVersion)
    const toBaseVersion = validatePositiveVersion(snap.toBaseVersion)
    if (!recordId || !fromFolderId || !toFolderId || fromFolderId === toFolderId) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }

    const folders = await readValidatedFolders(signal)
    const allRecords = await readAllRecords(undefined, signal)
    assertNotAborted(signal)

    if (!allRecords.some((r) => r.recordId === recordId)) {
      throw new CatalogFeatureError(404, 'NOT_FOUND')
    }

    const fromFolder = folders.find((f) => f.id === fromFolderId && !f.removed)
    const toFolder = folders.find((f) => f.id === toFolderId && !f.removed)
    if (!fromFolder || !toFolder) {
      throw new CatalogFeatureError(404, 'NOT_FOUND')
    }
    if (fromFolder.version !== fromBaseVersion) {
      throw new CatalogFeatureError(409, 'VERSION_CONFLICT', {
        targetId: fromFolder.id,
        baseVersion: fromBaseVersion,
        currentVersion: fromFolder.version,
        base: null,
        current: fromFolder,
        actions: ['reload'],
        stage: 'preflight_source',
      })
    }
    if (toFolder.version !== toBaseVersion) {
      throw new CatalogFeatureError(409, 'VERSION_CONFLICT', {
        targetId: toFolder.id,
        baseVersion: toBaseVersion,
        currentVersion: toFolder.version,
        base: null,
        current: toFolder,
        actions: ['reload'],
        stage: 'preflight_target',
      })
    }
    if (!fromFolder.recordIds.includes(recordId)) {
      throw new CatalogFeatureError(409, 'STALE_PREVIEW', { stage: 'preflight_source' })
    }
    if (toFolder.recordIds.includes(recordId)) {
      throw new CatalogFeatureError(409, 'STALE_PREVIEW', { stage: 'preflight_target' })
    }

    const expectedToIds = [...toFolder.recordIds, recordId]
    const expectedFromIds = fromFolder.recordIds.filter((rid) => rid !== recordId)

    // Step 1: link target folder first (record stays safely referenced even if step 2 fails)
    const linkedTarget = await mutateFolder(
      {
        action: 'link',
        id: toFolderId,
        baseVersion: toBaseVersion,
        recordIds: [recordId],
      },
      signal,
    )
    if (linkedTarget.removed || !sameStringSet(linkedTarget.recordIds, expectedToIds)) {
      throw new CatalogFeatureError(409, 'STALE_PREVIEW', { stage: 'link_target' })
    }

    // Step 2: unlink source folder
    try {
      const unlinkedSource = await mutateFolder(
        {
          action: 'unlink',
          id: fromFolderId,
          baseVersion: fromBaseVersion,
          recordIds: [recordId],
        },
        signal,
      )
      if (unlinkedSource.removed || !sameStringSet(unlinkedSource.recordIds, expectedFromIds)) {
        throw new CatalogFeatureError(409, 'STALE_PREVIEW', {
          stage: 'unlink_source',
          linkedTargetFolder: linkedTarget,
          recordId,
        })
      }
      return {
        recordId,
        fromFolder: unlinkedSource,
        toFolder: linkedTarget,
        moved: true,
      }
    } catch (err) {
      if (isAbortLike(err, signal)) throw err
      const info = extractTrustedPortError(err)
      // Auth failures MUST NOT expose linkedTargetFolder, recordId, stage, or any upstream details!
      if (
        info.code === 'SESSION_EXPIRED' ||
        info.code === 'STALE_SESSION' ||
        info.code === 'FORBIDDEN'
      ) {
        throw new CatalogFeatureError(info.status, info.code)
      }
      if (info.code === 'VERSION_CONFLICT') {
        throw new CatalogFeatureError(409, 'VERSION_CONFLICT', {
          ...(info.details ?? {}),
          stage: 'unlink_source',
          linkedTargetFolder: linkedTarget,
          recordId,
        })
      }
      if (info.code === 'STALE_PREVIEW') {
        throw new CatalogFeatureError(409, 'STALE_PREVIEW', {
          ...(info.details ?? {}),
          stage: 'unlink_source',
          linkedTargetFolder: linkedTarget,
          recordId,
        })
      }
      if (info.code === 'NOT_FOUND') {
        throw new CatalogFeatureError(404, 'NOT_FOUND', {
          stage: 'unlink_source',
          linkedTargetFolder: linkedTarget,
          recordId,
        })
      }
      if (info.code === 'INVALID_INPUT') {
        throw new CatalogFeatureError(400, 'INVALID_INPUT', {
          stage: 'unlink_source',
          linkedTargetFolder: linkedTarget,
          recordId,
        })
      }
      throw new CatalogFeatureError(503, 'TEMPORARY_FAILURE', {
        stage: 'unlink_source',
        linkedTargetFolder: linkedTarget,
        recordId,
      })
    }
  }

  async function listRecords(
    rawQuery: CatalogRecordListQuery,
    signal?: AbortSignal,
  ): Promise<CatalogRecordListResponse> {
    assertNotAborted(signal)
    const snap = snapshotClosedObject(rawQuery, ALLOWED_LIST_KEYS)
    const folderId = validateOptionalUuid(snap.folderId)
    const limit = validateLimit(snap.limit)
    const sort: CatalogSortOrder = (snap.sort as CatalogSortOrder | undefined) ?? 'occurred_desc'
    if (typeof sort !== 'string' || !VALID_SORTS.has(sort)) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const kind = snap.kind as RecordKind | undefined
    if (kind !== undefined && (typeof kind !== 'string' || !VALID_RECORD_KINDS.has(kind))) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const execution = snap.execution as Execution | undefined
    if (execution !== undefined && (typeof execution !== 'string' || !VALID_EXECUTIONS.has(execution))) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const filing = snap.filing as RecordView['filing'] | undefined
    if (filing !== undefined && (typeof filing !== 'string' || !VALID_FILINGS.has(filing))) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const cursor = snap.cursor
    if (cursor !== undefined && typeof cursor !== 'string') {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }

    const criteria = {
      folderId: folderId ?? null,
      kind: kind ?? null,
      filing: filing ?? null,
      execution: execution ?? null,
      sort,
    }
    const fingerprint = createCriteriaFingerprint(secret, scopeBinding, 'records', criteria)
    const decodedCursor =
      cursor !== undefined ? cursorCodec.decode(cursor, 'records', fingerprint) : null

    const rawFolders = await readValidatedFolders(signal)
    const activeFolders = rawFolders.filter((f) => !f.removed)
    const targetFolder = folderId ? activeFolders.find((f) => f.id === folderId) : undefined
    if (folderId && !targetFolder) {
      throw new CatalogFeatureError(404, 'NOT_FOUND')
    }
    const rawRecords = await readAllRecords(folderId, signal)
    const latestSources = await readAllSources(signal)
    assertNotAborted(signal)
    const targetMemberSet = targetFolder ? new Set(targetFolder.recordIds) : null

    const pinnedHistorical = await resolveMissingPinnedSources(rawRecords, latestSources, signal)
    assertNotAborted(signal)

    const sourceByPinnedKey = new Map<string, SourceCatalogEntryLike>()
    for (const s of latestSources) sourceByPinnedKey.set(pinnedSourceKey(s.sourceId, s.version), s)
    for (const s of pinnedHistorical) sourceByPinnedKey.set(pinnedSourceKey(s.sourceId, s.version), s)

    const foldersByRecordId = new Map<string, Folder[]>()
    for (const folder of activeFolders) {
      for (const rid of folder.recordIds) {
        const list = foldersByRecordId.get(rid)
        if (list) list.push(folder)
        else foldersByRecordId.set(rid, [folder])
      }
    }

    const matched: { readonly entry: CatalogRecordEntry, readonly sortKey: string }[] = []
    const runIds = new Set<string>()

    for (const record of rawRecords) {
      if (targetMemberSet && !targetMemberSet.has(record.recordId)) continue
      if (kind && record.kind !== kind) continue
      if (execution && record.execution !== execution) continue
      if (filing && record.filing !== filing) continue

      const recFolders = foldersByRecordId.get(record.recordId) ?? []
      const code = extractRecordDisplayCode(record, resolveCode)
      const availInfo = classifyRecordAvailability(record, sourceByPinnedKey, Boolean(sources))
      const countsAsRun = isCountedRunRecord(record)
      if (countsAsRun && record.runId) runIds.add(record.runId)

      matched.push({
        entry: {
          record,
          ...(code ? { code } : {}),
          title: extractRecordTitle(record, code),
          summary: extractRecordSummary(record),
          folderIds: recFolders.map((f) => f.id),
          folderLabels: recFolders.map((f) => f.label),
          countsAsRun,
          hasUntranscribedImage: availInfo.hasUntranscribedImage,
          hasExternalOnly: availInfo.hasExternalOnly,
        },
        sortKey: buildRecordListSortKey(record, sort),
      })
    }

    matched.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))

    const remaining = decodedCursor
      ? matched.filter((item) => item.sortKey > decodedCursor.sortKey)
      : matched

    const pageSlice = remaining.slice(0, limit)
    const hasMore = remaining.length > limit
    const lastItem = pageSlice[pageSlice.length - 1]
    const nextCursor =
      hasMore && lastItem
        ? cursorCodec.encode('records', fingerprint, lastItem.sortKey, lastItem.entry.record.recordId)
        : null

    return {
      items: pageSlice.map((p) => p.entry),
      nextCursor,
      distinctRunCount: runIds.size,
      totalMatched: matched.length,
      asOf: nowFn().toISOString(),
      scope: criteria,
    }
  }

  async function getCalendar(
    rawQuery: CatalogCalendarQuery,
    signal?: AbortSignal,
  ) {
    assertNotAborted(signal)
    const snap = snapshotClosedObject(rawQuery, ALLOWED_CALENDAR_KEYS)
    const from = snap.from
    const to = snap.to
    if (typeof from !== 'string' || typeof to !== 'string' || !enumeratePlainIsoDateRange(from, to)) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const topicFolderId = validateOptionalUuid(snap.topicFolderId)
    const topicLabel = snap.topicLabel
    if (topicLabel !== undefined) {
      if (
        typeof topicLabel !== 'string' ||
        topicLabel.trim().length === 0 ||
        hasForbiddenUnicode(topicLabel)
      ) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
    }
    const includeUndated = validateOptionalBool(snap.includeUndated)

    const rawFolders = await readValidatedFolders(signal)
    if (topicFolderId && !rawFolders.some((f) => f.id === topicFolderId && !f.removed)) {
      throw new CatalogFeatureError(404, 'NOT_FOUND')
    }
    const rawRecords = await readAllRecords(topicFolderId, signal)
    const latestSources = await readAllSources(signal)
    assertNotAborted(signal)

    const pinnedHistorical = await resolveMissingPinnedSources(rawRecords, latestSources, signal)
    assertNotAborted(signal)

    return buildLocalCalendarProjection({
      records: rawRecords,
      folders: rawFolders,
      sources: latestSources,
      pinnedSources: pinnedHistorical,
      hasSourcePort: Boolean(sources),
      query: {
        from,
        to,
        ...(topicFolderId ? { topicFolderId } : {}),
        ...(topicLabel ? { topicLabel } : {}),
        ...(includeUndated !== undefined ? { includeUndated } : {}),
      },
      asOf: nowFn().toISOString(),
      resolveCode,
    })
  }

  async function search(
    rawQuery: CatalogSearchQuery,
    signal?: AbortSignal,
  ): Promise<CatalogSearchResponse> {
    assertNotAborted(signal)
    const snap = snapshotClosedObject(rawQuery, ALLOWED_SEARCH_KEYS)
    const queryStr = snap.query
    if (
      typeof queryStr !== 'string' ||
      hasForbiddenUnicode(queryStr) ||
      countCodePoints(queryStr) > MAX_QUERY_CODE_POINTS
    ) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const normalizedQuery = queryStr.trim()
    const mode: CatalogSearchMode = (snap.mode as CatalogSearchMode | undefined) ?? 'smart'
    if (mode !== 'smart' && mode !== 'literal') {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const limit = validateLimit(snap.limit)
    const cursor = snap.cursor
    if (cursor !== undefined && typeof cursor !== 'string') {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }

    const filtersSnap =
      snap.filters === undefined ? Object.create(null) : snapshotClosedObject(snap.filters, ALLOWED_FILTER_KEYS)
    const folderId = validateOptionalUuid(filtersSnap.folderId)
    const folderKinds = validateEnumArray(filtersSnap.folderKinds, VALID_FOLDER_KINDS)
    const kinds = validateEnumArray(filtersSnap.kinds, VALID_SEARCH_ITEM_KINDS)
    const execution = validateEnumArray(filtersSnap.execution, VALID_EXECUTIONS)
    const filing = validateEnumArray(filtersSnap.filing, VALID_FILINGS)
    const availability = validateEnumArray(filtersSnap.availability, VALID_AVAILABILITIES)
    const unfiledOnly = validateOptionalBool(filtersSnap.unfiledOnly)
    const untranscribedImagesOnly = validateOptionalBool(filtersSnap.untranscribedImagesOnly)

    const dateFrom = filtersSnap.dateFrom
    if (dateFrom !== undefined && (typeof dateFrom !== 'string' || !parsePlainIsoDate(dateFrom))) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const dateTo = filtersSnap.dateTo
    if (dateTo !== undefined && (typeof dateTo !== 'string' || !parsePlainIsoDate(dateTo))) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    if (typeof dateFrom === 'string' && typeof dateTo === 'string' && dateFrom > dateTo) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const tag = filtersSnap.tag
    let normalizedTag: string | undefined
    if (tag !== undefined) {
      if (typeof tag !== 'string' || tag.trim().length === 0 || hasForbiddenUnicode(tag)) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      normalizedTag = tag.trim()
    }

    const cleanFilters: CatalogSearchFilters = Object.freeze({
      ...(folderId ? { folderId } : {}),
      ...(folderKinds ? { folderKinds } : {}),
      ...(kinds ? { kinds } : {}),
      ...(execution ? { execution } : {}),
      ...(filing ? { filing } : {}),
      ...(typeof dateFrom === 'string' ? { dateFrom } : {}),
      ...(typeof dateTo === 'string' ? { dateTo } : {}),
      ...(unfiledOnly !== undefined ? { unfiledOnly } : {}),
      ...(untranscribedImagesOnly !== undefined ? { untranscribedImagesOnly } : {}),
      ...(availability ? { availability } : {}),
      ...(normalizedTag !== undefined ? { tag: normalizedTag } : {}),
    })

    const normalizedCriteria = {
      query: normalizedQuery,
      mode,
      filters: {
        folderId: cleanFilters.folderId ?? null,
        folderKinds: cleanFilters.folderKinds ? [...cleanFilters.folderKinds].sort() : null,
        kinds: cleanFilters.kinds ? [...cleanFilters.kinds].sort() : null,
        execution: cleanFilters.execution ? [...cleanFilters.execution].sort() : null,
        filing: cleanFilters.filing ? [...cleanFilters.filing].sort() : null,
        dateFrom: cleanFilters.dateFrom ?? null,
        dateTo: cleanFilters.dateTo ?? null,
        unfiledOnly: Boolean(cleanFilters.unfiledOnly),
        untranscribedImagesOnly: Boolean(cleanFilters.untranscribedImagesOnly),
        availability: cleanFilters.availability ? [...cleanFilters.availability].sort() : null,
        tag: cleanFilters.tag ?? null,
      },
    }
    const fingerprint = createCriteriaFingerprint(secret, scopeBinding, 'search', normalizedCriteria)
    const decodedCursor =
      cursor !== undefined ? cursorCodec.decode(cursor, 'search', fingerprint) : null

    const rawFolders = await readValidatedFolders(signal)
    if (cleanFilters.folderId && !rawFolders.some((f) => f.id === cleanFilters.folderId && !f.removed)) {
      throw new CatalogFeatureError(404, 'NOT_FOUND')
    }
    const { records: rawRecords, undoneSplitIds } = await readAllRecordsWithMeta(undefined, signal)
    const latestSources = await readAllSources(signal)
    assertNotAborted(signal)

    const pinnedHistorical = await resolveMissingPinnedSources(rawRecords, latestSources, signal)
    assertNotAborted(signal)

    const result = executeCatalogSearch({
      records: rawRecords,
      folders: rawFolders,
      sources: latestSources,
      pinnedSources: pinnedHistorical,
      ...(undoneSplitIds.size > 0 ? { undoneSplitIds } : {}),
      hasSourcePort: Boolean(sources),
      query: normalizedQuery,
      mode,
      filters: cleanFilters,
      resolveCode,
    })

    const remaining = decodedCursor
      ? result.candidates.filter((c) => c.sortKey > decodedCursor.sortKey)
      : result.candidates

    const pageSlice = remaining.slice(0, limit)
    const hasMore = remaining.length > limit
    const lastCandidate = pageSlice[pageSlice.length - 1]
    const nextCursor =
      hasMore && lastCandidate
        ? cursorCodec.encode('search', fingerprint, lastCandidate.sortKey, lastCandidate.hit.id)
        : null

    return {
      items: pageSlice.map((c) => c.hit),
      nextCursor,
      distinctRunCount: result.distinctRunCount,
      totalMatched: result.candidates.length,
      asOf: nowFn().toISOString(),
      parsedChips: result.parsedChips,
      scope: {
        query: normalizedQuery,
        mode,
        folderId: cleanFilters.folderId ?? null,
        dateFrom: result.effectiveDateFrom,
        dateTo: result.effectiveDateTo,
        unfiledOnly: result.effectiveUnfiledOnly,
        untranscribedImagesOnly: result.effectiveUntranscribedOnly,
      },
    }
  }

  async function readPinnedSource(
    rawKey: { readonly sourceId: string, readonly version: number },
    signal?: AbortSignal,
  ): ReturnType<SourceCatalogPort['read']> {
    assertNotAborted(signal)
    const snap = snapshotClosedObject(rawKey, ALLOWED_SOURCE_KEY_KEYS)
    const key = {
      sourceId: snap.sourceId as string,
      version: snap.version as number,
    }
    if (!Check(sourceKey, key)) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    if (!sources) return null
    const detail = await sources.read(key, signal)
    assertNotAborted(signal)
    if (detail === null) return null
    if (!isPinnedSource(detail, key)) {
      throw new CatalogFeatureError(409, 'ATTACHMENT_MISSING')
    }
    return detail
  }

  return {
    listFolders,
    mutateFolder,
    moveRecordBetweenFolders,
    listRecords,
    getCalendar,
    search,
    readPinnedSource,
  }
}
