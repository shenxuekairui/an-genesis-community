import type { Folder } from '../../../../contracts/catalog.ts'
import type { RecordView } from '../../../../contracts/records.ts'
import {
  buildOccurredSortKey,
  enumeratePlainIsoDateRange,
  getExplicitOccurredDate,
  normalizeInstantSortKey,
} from './date-utils.ts'
import {
  classifyRecordAvailability,
  extractRecordDisplayCode,
  extractRecordSummary,
  extractRecordTitle,
  isCountedRunRecord,
  makeBoundedSnippet,
  pinnedSourceKey,
  type SourceCatalogEntryLike,
} from './search-engine.ts'
import {
  CatalogFeatureError,
  type CatalogCalendarDaySummary,
  type CatalogCalendarEntry,
  type CatalogCalendarEntryKind,
  type CatalogCalendarQuery,
  type CatalogCalendarResponse,
  type CatalogCalendarUndatedItem,
} from './types.ts'

export type BuildCalendarInput = {
  readonly records: readonly RecordView[]
  readonly folders: readonly Folder[]
  readonly sources: readonly SourceCatalogEntryLike[]
  readonly pinnedSources?: readonly SourceCatalogEntryLike[] | undefined
  readonly hasSourcePort?: boolean | undefined
  readonly query: CatalogCalendarQuery
  readonly asOf: string
  readonly resolveCode?: ((record: RecordView) => string | undefined) | undefined
}

const TOPIC_FOLDER_KINDS = new Set<Folder['kind']>(['project', 'folder', 'series'])

function mapAvailability(
  avail: ReturnType<typeof classifyRecordAvailability>['availability'],
): 'managed' | 'external' | 'missing' | undefined {
  if (avail === 'external' || avail === 'missing' || avail === 'managed') return avail
  if (avail === 'untranscribed_image') return 'managed'
  return undefined
}

export function buildLocalCalendarProjection(input: BuildCalendarInput): CatalogCalendarResponse {
  const { query } = input
  const dates = enumeratePlainIsoDateRange(query.from, query.to)
  if (!dates) {
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }

  const activeFolders = input.folders
    .filter((f) => !f.removed)
    .sort((a, b) => {
      const byLabel = a.label.localeCompare(b.label, 'zh-CN')
      return byLabel !== 0 ? byLabel : a.id.localeCompare(b.id)
    })

  const foldersByRecordId = new Map<string, Folder[]>()
  for (const folder of activeFolders) {
    for (const rid of folder.recordIds) {
      const list = foldersByRecordId.get(rid)
      if (list) list.push(folder)
      else foldersByRecordId.set(rid, [folder])
    }
  }

  // Key strictly by exact (sourceId, version) — NEVER silently fall back to latest!
  const sourceByPinnedKey = new Map<string, SourceCatalogEntryLike>()
  for (const src of input.sources) {
    sourceByPinnedKey.set(pinnedSourceKey(src.sourceId, src.version), src)
  }
  for (const src of input.pinnedSources ?? []) {
    sourceByPinnedKey.set(pinnedSourceKey(src.sourceId, src.version), src)
  }
  const hasSourcePort =
    input.hasSourcePort ?? (input.sources.length > 0 || (input.pinnedSources?.length ?? 0) > 0)

  const topicLabelsSet = new Set<string>()
  for (const folder of activeFolders) {
    if (TOPIC_FOLDER_KINDS.has(folder.kind)) {
      topicLabelsSet.add(folder.label)
    }
  }

  const entriesByDateMutable: Record<string, CatalogCalendarEntry[]> = {}
  const undatedItems: CatalogCalendarUndatedItem[] = []
  const rangeRunIds = new Set<string>()

  for (const record of input.records) {
    const recFolders = foldersByRecordId.get(record.recordId) ?? []
    const recFolderIds = recFolders.map((f) => f.id)
    const topicFolders = recFolders.filter((f) => TOPIC_FOLDER_KINDS.has(f.kind))

    if (query.topicFolderId && !recFolderIds.includes(query.topicFolderId)) continue
    if (query.topicLabel && !topicFolders.some((f) => f.label === query.topicLabel)) continue

    // Deterministic primaryTopic preferring the actively filtered folder/label
    const filteredFolder = query.topicFolderId
      ? recFolders.find((f) => f.id === query.topicFolderId)
      : query.topicLabel
        ? topicFolders.find((f) => f.label === query.topicLabel)
        : undefined
    const primaryTopic =
      filteredFolder?.label ??
      topicFolders.find((f) => f.kind === 'project')?.label ??
      topicFolders.find((f) => f.kind === 'folder')?.label ??
      topicFolders.find((f) => f.kind === 'series')?.label ??
      recFolders[0]?.label

    const code = extractRecordDisplayCode(record, input.resolveCode)
    const title = extractRecordTitle(record, code)
    const summary = extractRecordSummary(record)
    const availInfo = classifyRecordAvailability(record, sourceByPinnedKey, hasSourcePort)
    const availability = mapAvailability(availInfo.availability)
    const countsAsRun = isCountedRunRecord(record)
    const explicitDate = getExplicitOccurredDate(record.occurred)

    if (explicitDate === null) {
      if (query.includeUndated !== false) {
        undatedItems.push({
          entryId: `undated:${record.recordId}`,
          recordId: record.recordId,
          version: record.version,
          ...(record.runId ? { runId: record.runId } : {}),
          ...(code ? { code } : {}),
          title,
          summary,
          entryKind: record.kind,
          ...(primaryTopic ? { topicLabel: primaryTopic } : {}),
          folderIds: recFolderIds,
          occurred: record.occurred,
          recordedAt: record.createdAt,
          execution: record.execution,
          ...(availability ? { availability } : {}),
        })
      }
    } else if (explicitDate >= query.from && explicitDate <= query.to) {
      const bucket = (entriesByDateMutable[explicitDate] ??= [])
      bucket.push({
        entryId: `rec:${record.recordId}:${explicitDate}`,
        recordId: record.recordId,
        version: record.version,
        ...(record.runId ? { runId: record.runId } : {}),
        ...(code ? { code } : {}),
        title,
        summary,
        entryKind: record.kind,
        ...(primaryTopic ? { topicLabel: primaryTopic } : {}),
        folderIds: recFolderIds,
        occurred: record.occurred,
        recordedAt: record.createdAt,
        isCrossDayEvent: false,
        countsAsRun,
        orderIndex: 0,
        execution: record.execution,
        ...(availability ? { availability } : {}),
      })
      if (countsAsRun && record.runId) {
        rangeRunIds.add(record.runId)
      }
    }

    for (const ev of record.events) {
      const evDate = getExplicitOccurredDate(ev.occurred)
      if (!evDate) continue
      if (evDate < query.from || evDate > query.to) continue
      if (explicitDate !== null && evDate === explicitDate) continue

      const entryKind: CatalogCalendarEntryKind =
        ev.kind === 'return'
          ? 'return_event'
          : ev.kind === 'measurement'
            ? 'measurement'
            : ev.kind === 'observation'
              ? 'observation'
              : ev.sourceRefs && ev.sourceRefs.length > 0
                ? 'file_append'
                : 'note'

      const fallbackSuffix =
        entryKind === 'return_event'
          ? '跨日回传'
          : entryKind === 'file_append'
            ? '跨日补充附件'
            : entryKind === 'measurement'
              ? '跨日测量'
              : entryKind === 'observation'
                ? '跨日观察'
                : '跨日补记'

      const bucket = (entriesByDateMutable[evDate] ??= [])
      bucket.push({
        entryId: `ev:${record.recordId}:${ev.id}`,
        recordId: record.recordId,
        version: record.version,
        ...(record.runId ? { runId: record.runId } : {}),
        ...(code ? { code } : {}),
        title: makeBoundedSnippet(ev.body, undefined, 72) || `${title}（${fallbackSuffix}）`,
        summary: makeBoundedSnippet(ev.body, undefined, 120),
        entryKind,
        ...(primaryTopic ? { topicLabel: primaryTopic } : {}),
        folderIds: recFolderIds,
        occurred: ev.occurred,
        recordedAt: ev.recordedAt,
        ...(explicitDate ? { originDate: explicitDate } : {}),
        originRecordId: record.recordId,
        ...(code ? { originRecordCode: code } : {}),
        isCrossDayEvent: true,
        countsAsRun: false,
        orderIndex: 0,
        execution: record.execution,
        ...(availability ? { availability } : {}),
      })
    }
  }

  const entriesByDate: Record<string, readonly CatalogCalendarEntry[]> = {}
  const daySummaries: Record<string, CatalogCalendarDaySummary> = {}

  for (const date of Object.keys(entriesByDateMutable).sort()) {
    const rawList = entriesByDateMutable[date]!
    rawList.sort((a, b) => {
      const ka = buildOccurredSortKey(a.occurred)
      const kb = buildOccurredSortKey(b.occurred)
      if (ka !== kb) return ka < kb ? -1 : 1
      if (a.isCrossDayEvent !== b.isCrossDayEvent) return a.isCrossDayEvent ? 1 : -1
      const ra = normalizeInstantSortKey(a.recordedAt)
      const rb = normalizeInstantSortKey(b.recordedAt)
      if (ra !== rb) return ra < rb ? -1 : 1
      return a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0
    })

    const indexed = rawList.map((entry, idx) => ({ ...entry, orderIndex: idx }))
    entriesByDate[date] = indexed

    const dayRunIds = new Set<string>()
    let todoCount = 0
    let crossDayReturnCount = 0
    for (const entry of indexed) {
      if (entry.countsAsRun && entry.runId) dayRunIds.add(entry.runId)
      if (entry.entryKind === 'todo') todoCount += 1
      if (entry.entryKind === 'return_event') crossDayReturnCount += 1
    }
    daySummaries[date] = {
      date,
      totalItems: indexed.length,
      distinctRunCount: dayRunIds.size,
      todoCount,
      crossDayReturnCount,
    }
  }

  undatedItems.sort((a, b) => {
    const ra = normalizeInstantSortKey(a.recordedAt)
    const rb = normalizeInstantSortKey(b.recordedAt)
    if (ra !== rb) return ra > rb ? -1 : 1
    return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0
  })

  return {
    from: query.from,
    to: query.to,
    entriesByDate,
    daySummaries,
    undatedItems,
    availableTopics: Array.from(topicLabelsSet).sort((a, b) => a.localeCompare(b, 'zh-CN')),
    distinctRunCount: rangeRunIds.size,
    asOf: input.asOf,
    scope: {
      from: query.from,
      to: query.to,
      topicFolderId: query.topicFolderId ?? null,
      topicLabel: query.topicLabel ?? null,
    },
  }
}
