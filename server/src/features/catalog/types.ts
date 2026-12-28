import type { CatalogPort, Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type { Execution, Occurred, RecordKind, RecordView, SourceRef } from '../../../../contracts/records.ts'
import type { SourceCatalogPort } from '../../../../contracts/source-catalog.ts'

export type CatalogErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'SESSION_EXPIRED'
  | 'STALE_SESSION'
  | 'VERSION_CONFLICT'
  | 'STALE_PREVIEW'
  | 'ATTACHMENT_MISSING'
  | 'TEMPORARY_FAILURE'

export class CatalogFeatureError extends Error {
  readonly status: number
  readonly code: CatalogErrorCode
  readonly details?: unknown

  constructor(status: number, code: CatalogErrorCode, details?: unknown) {
    super(code)
    this.name = 'CatalogFeatureError'
    this.status = status
    this.code = code
    if (details !== undefined) {
      this.details = details
    }
  }
}

export type CatalogSortOrder = 'occurred_desc' | 'occurred_asc' | 'modified_desc' | 'id_asc'

export type CatalogAvailability = 'managed' | 'external' | 'missing' | 'untranscribed_image'

export type CatalogSearchMode = 'smart' | 'literal'

export type CatalogSearchItemKind = RecordKind | 'source' | 'file' | 'unfiled_source'

export type CatalogMatchKind =
  | 'exact_code'
  | 'filename'
  | 'title'
  | 'body'
  | 'source_text'
  | 'unfiled_raw'
  | 'thumbnail_visual'
  | 'tag_or_folder'
  | 'date'
  | 'related'

export type CatalogParsedChipKind =
  | 'auto_parsed'
  | 'date_range'
  | 'unfiled_only'
  | 'untranscribed_only'
  | 'tag'

export type CatalogParsedChip = {
  readonly id: string
  readonly kind: CatalogParsedChipKind
  readonly label: string
  readonly value: string
  readonly autoParsed: true
  readonly removable: true
}

export type CatalogFolderSummary = Folder & {
  readonly recordCount: number
  readonly distinctRunCount: number
}

export type CatalogFolderListing = {
  readonly items: readonly CatalogFolderSummary[]
  readonly grouped: Readonly<Record<Folder['kind'], readonly CatalogFolderSummary[]>>
  readonly asOf: string
}

export type MoveRecordBetweenFoldersInput = {
  readonly recordId: string
  readonly fromFolderId: string
  readonly fromBaseVersion: number
  readonly toFolderId: string
  readonly toBaseVersion: number
}

export type MoveRecordBetweenFoldersResult = {
  readonly recordId: string
  readonly fromFolder: Folder
  readonly toFolder: Folder
  readonly moved: true
}

export type CatalogRecordEntry = {
  readonly record: RecordView
  readonly code?: string | undefined
  readonly title: string
  readonly summary: string
  readonly folderIds: readonly string[]
  readonly folderLabels: readonly string[]
  readonly countsAsRun: boolean
  readonly hasUntranscribedImage: boolean
  readonly hasExternalOnly: boolean
}

export type CatalogRecordListQuery = {
  readonly folderId?: string | undefined
  readonly kind?: RecordKind | undefined
  readonly filing?: RecordView['filing'] | undefined
  readonly execution?: Execution | undefined
  readonly sort?: CatalogSortOrder | undefined
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
}

export type CatalogRecordListResponse = {
  readonly items: readonly CatalogRecordEntry[]
  readonly nextCursor: string | null
  readonly distinctRunCount: number
  readonly totalMatched: number
  readonly asOf: string
  readonly scope: {
    readonly folderId: string | null
    readonly kind: RecordKind | null
    readonly filing: RecordView['filing'] | null
    readonly execution: Execution | null
    readonly sort: CatalogSortOrder
  }
}

export type CatalogCalendarEntryKind = RecordKind | 'return_event' | 'file_append'

export type CatalogCalendarEntry = {
  readonly entryId: string
  readonly recordId: string
  readonly version: number
  readonly runId?: string | undefined
  readonly code?: string | undefined
  readonly title: string
  readonly summary: string
  readonly entryKind: CatalogCalendarEntryKind
  readonly topicLabel?: string | undefined
  readonly folderIds: readonly string[]
  readonly occurred: Occurred
  readonly recordedAt: string
  readonly originDate?: string | undefined
  readonly originRecordId?: string | undefined
  readonly originRecordCode?: string | undefined
  readonly isCrossDayEvent: boolean
  readonly countsAsRun: boolean
  readonly orderIndex: number
  readonly execution: Execution
  readonly availability?: 'managed' | 'external' | 'missing' | undefined
}

export type CatalogCalendarDaySummary = {
  readonly date: string
  readonly totalItems: number
  readonly distinctRunCount: number
  readonly todoCount: number
  readonly crossDayReturnCount: number
}

export type CatalogCalendarUndatedItem = {
  readonly entryId: string
  readonly recordId: string
  readonly version: number
  readonly runId?: string | undefined
  readonly code?: string | undefined
  readonly title: string
  readonly summary: string
  readonly entryKind: RecordKind
  readonly topicLabel?: string | undefined
  readonly folderIds: readonly string[]
  readonly occurred: Occurred
  readonly recordedAt: string
  readonly execution: Execution
  readonly availability?: 'managed' | 'external' | 'missing' | undefined
}

export type CatalogCalendarQuery = {
  readonly from: string
  readonly to: string
  readonly topicFolderId?: string | undefined
  readonly topicLabel?: string | undefined
  readonly includeUndated?: boolean | undefined
}

export type CatalogCalendarResponse = {
  readonly from: string
  readonly to: string
  readonly entriesByDate: Readonly<Record<string, readonly CatalogCalendarEntry[]>>
  readonly daySummaries: Readonly<Record<string, CatalogCalendarDaySummary>>
  readonly undatedItems: readonly CatalogCalendarUndatedItem[]
  readonly availableTopics: readonly string[]
  readonly distinctRunCount: number
  readonly asOf: string
  readonly scope: {
    readonly from: string
    readonly to: string
    readonly topicFolderId: string | null
    readonly topicLabel: string | null
  }
}

export type CatalogSearchFilters = {
  readonly folderId?: string | undefined
  readonly folderKinds?: readonly Folder['kind'][] | undefined
  readonly kinds?: readonly CatalogSearchItemKind[] | undefined
  readonly execution?: readonly Execution[] | undefined
  readonly filing?: readonly RecordView['filing'][] | undefined
  readonly dateFrom?: string | undefined
  readonly dateTo?: string | undefined
  readonly unfiledOnly?: boolean | undefined
  readonly untranscribedImagesOnly?: boolean | undefined
  readonly availability?: readonly CatalogAvailability[] | undefined
  readonly tag?: string | undefined
}

export type CatalogSearchQuery = {
  readonly query: string
  readonly mode?: CatalogSearchMode | undefined
  readonly filters?: CatalogSearchFilters | undefined
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
}

export type CatalogSearchHit = {
  readonly kind: CatalogSearchItemKind
  readonly id: string
  readonly version?: number | undefined
  readonly runId?: string | undefined
  readonly code?: string | undefined
  readonly label: string
  readonly matchKind: CatalogMatchKind
  readonly matchReason: string
  readonly snippet?: string | undefined
  readonly availability?: CatalogAvailability | undefined
  readonly occurred?: Occurred | undefined
  readonly filing?: RecordView['filing'] | undefined
  readonly execution?: Execution | undefined
  readonly filename?: string | undefined
  readonly unTranscribed?: boolean | undefined
  readonly sourceRefs?: readonly SourceRef[] | undefined
  readonly folderIds?: readonly string[] | undefined
  readonly folderLabels?: readonly string[] | undefined
  readonly updatedAt?: string | undefined
  readonly externalDevice?: string | undefined
  readonly externalLocator?: string | undefined
}

export type CatalogSearchResponse = {
  readonly items: readonly CatalogSearchHit[]
  readonly nextCursor: string | null
  readonly distinctRunCount: number
  readonly totalMatched: number
  readonly asOf: string
  readonly parsedChips: readonly CatalogParsedChip[]
  readonly scope: {
    readonly query: string
    readonly mode: CatalogSearchMode
    readonly folderId: string | null
    readonly dateFrom: string | null
    readonly dateTo: string | null
    readonly unfiledOnly: boolean
    readonly untranscribedImagesOnly: boolean
  }
}

export type CatalogServiceDependencies = {
  readonly catalog: CatalogPort
  readonly sources?: SourceCatalogPort | undefined
  /**
   * Opaque host-supplied scope binding (e.g. derived from authenticated space/session generation).
   * Never returned to callers; ensures cursors cannot cross accounts or sessions.
   */
  readonly scopeBinding?: string | undefined
  /**
   * Optional 32-byte HMAC key for signing query cursors.
   * Defaults to an ephemeral per-instance random key so cursors reset on restart and across instances.
   */
  readonly cursorSecret?: Uint8Array | undefined
  readonly now?: (() => Date) | undefined
  readonly resolveCode?: ((record: RecordView) => string | undefined) | undefined
  readonly maxRecordsScan?: number | undefined
  readonly maxSourcesScan?: number | undefined
  readonly maxPinnedReads?: number | undefined
}

export type CatalogService = {
  listFolders(signal?: AbortSignal): Promise<CatalogFolderListing>
  mutateFolder(input: FolderCommand, signal?: AbortSignal): Promise<Folder>
  moveRecordBetweenFolders(
    input: MoveRecordBetweenFoldersInput,
    signal?: AbortSignal,
  ): Promise<MoveRecordBetweenFoldersResult>
  listRecords(query: CatalogRecordListQuery, signal?: AbortSignal): Promise<CatalogRecordListResponse>
  getCalendar(query: CatalogCalendarQuery, signal?: AbortSignal): Promise<CatalogCalendarResponse>
  search(query: CatalogSearchQuery, signal?: AbortSignal): Promise<CatalogSearchResponse>
  readPinnedSource(
    key: { readonly sourceId: string, readonly version: number },
    signal?: AbortSignal,
  ): ReturnType<SourceCatalogPort['read']>
}
