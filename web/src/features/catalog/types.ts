import type { RefObject } from 'react'
import type { Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type { SaveState } from '../../../../contracts/core.ts'
import type {
  CreateRecord,
  PatchRecord,
  RecordCommand,
  RecordDetail,
  RecordReceipt,
  SourceRef,
  Undo,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type { SubsequentRevisionSummary } from '../../../../modules/evidence/index.ts'
import type { PinnedViewItem } from '../../ui/index.ts'
import type {
  CalendarDayEntry,
  CalendarDaySummary,
  CalendarReturnState,
  UndatedItem,
} from '../../views/calendar/index.ts'
import type {
  DetailRevisionSummary,
  DomainClaimDispute,
  DomainClaimDisputeResolution,
  RestoreRecordPayload,
} from '../../views/detail/index.ts'
import type {
  FindFilterChip,
  FindResultItem,
  FindSearchRequest,
  FindViewReturnState,
} from '../../views/find/index.ts'
import type { LibraryReturnState, RecentLocationItem } from '../../views/library/index.ts'
import type {
  OrganizeRevisionAction,
  UndoImpactPreview,
} from '../../views/organize/index.ts'
import type {
  ActiveRevisionConflict,
  RevisionResolutionOutcome,
  SourcePagePreviewAsset,
} from '../revisions/index.ts'

export type CatalogWorkspaceTab = 'library' | 'calendar' | 'find' | 'organize' | 'detail'

export type CatalogDetailSubTab = 'detail' | 'evidence' | 'revisions'

export type CatalogRevisionRecord = DetailRevisionSummary & {
  readonly action: OrganizeRevisionAction
  readonly canUndo?: boolean | undefined
  readonly snapshot?: RecordDetail | undefined
  readonly baseVersion?: number | undefined
}

export type CatalogSearchPageResult = {
  readonly items: readonly FindResultItem[]
  readonly nextCursor: string | null
  readonly distinctRunCount: number
  readonly totalMatched?: number | undefined
  readonly asOf: string
  readonly scopeLabel?: string | undefined
  readonly parsedChips?: readonly FindFilterChip[] | undefined
}

export type CatalogCalendarPageResult = {
  readonly from: string
  readonly to: string
  readonly entriesByDate: Readonly<Record<string, readonly CalendarDayEntry[]>>
  readonly daySummaries: Readonly<Record<string, CalendarDaySummary>>
  readonly undatedItems: readonly UndatedItem[]
  readonly availableTopics?: readonly string[] | undefined
  readonly distinctRunCount: number
  readonly asOf: string
}

export type CatalogRecordListPageResult = {
  readonly items: readonly RecordDetail[]
  readonly nextCursor: string | null
  readonly distinctRunCount: number
  readonly asOf: string
}

export type CatalogFolderMoveInput = {
  readonly recordId: string
  readonly fromFolderId: string
  readonly fromBaseVersion: number
  readonly toFolderId: string
  readonly toBaseVersion: number
}

export type CatalogFolderMoveResult = {
  readonly fromFolder: Folder
  readonly toFolder: Folder
}

/**
 * Narrow host-injected port for A06 CatalogWorkspace.
 * Never exposes credentials, raw SQL/DB handles, storage paths, or direct fetch transport.
 */
export type CatalogWorkspacePort = {
  readonly listFolders: (signal?: AbortSignal) => Promise<readonly Folder[]>
  readonly mutateFolder: (command: FolderCommand, signal?: AbortSignal) => Promise<Folder>
  readonly moveRecordBetweenFolders?:
    | ((input: CatalogFolderMoveInput, signal?: AbortSignal) => Promise<CatalogFolderMoveResult>)
    | undefined
  readonly listRecords: (
    query: { readonly folderId?: string | undefined, readonly cursor?: string | undefined, readonly limit?: number | undefined },
    signal?: AbortSignal,
  ) => Promise<CatalogRecordListPageResult>
  readonly search: (
    request: FindSearchRequest,
    signal?: AbortSignal,
  ) => Promise<CatalogSearchPageResult>
  readonly getCalendar: (
    query: {
      readonly from: string
      readonly to: string
      readonly topicFolderId?: string | null | undefined
      readonly topicLabel?: string | null | undefined
    },
    signal?: AbortSignal,
  ) => Promise<CatalogCalendarPageResult>
  readonly readRecord: (recordId: string, signal?: AbortSignal) => Promise<RecordDetail>
  readonly listRecordRevisions?:
    | ((recordId: string, signal?: AbortSignal) => Promise<readonly CatalogRevisionRecord[]>)
    | undefined
  readonly patchRecord?:
    | ((
        recordId: string,
        patch: PatchRecord,
        signal?: AbortSignal,
      ) => Promise<RecordDetail | RecordReceipt>)
    | undefined
  readonly createRecord?:
    | ((payload: CreateRecord, signal?: AbortSignal) => Promise<RecordReceipt>)
    | undefined
  readonly executeRecordCommand?:
    | ((command: RecordCommand, signal?: AbortSignal) => Promise<{ readonly items: readonly RecordReceipt[] }>)
    | undefined
  readonly getUndoImpact?:
    | ((revisionId: string, signal?: AbortSignal) => Promise<UndoImpactPreview>)
    | undefined
  readonly undoRevision?:
    | ((
        revisionId: string,
        payload: Undo,
        signal?: AbortSignal,
      ) => Promise<{ readonly items: readonly RecordReceipt[] }>)
    | undefined
  readonly restoreRevision?:
    | ((
        revisionId: string,
        payload: RestoreRecordPayload,
        signal?: AbortSignal,
      ) => Promise<RecordDetail | RecordReceipt>)
    | undefined
  readonly listSources?:
    | ((signal?: AbortSignal) => Promise<readonly SourceDetail[]>)
    | undefined
  readonly readSourceVersion?:
    | ((
        sourceId: string,
        version: number,
        signal?: AbortSignal,
        purpose?: 'metadata',
      ) => Promise<SourceDetail | null>)
    | undefined
  readonly listSourceVersions?:
    | ((sourceId: string, signal?: AbortSignal) => Promise<readonly SourceDetail[]>)
    | undefined
  readonly getPagePreviewAssets?:
    | ((sourceId: string, version: number) => readonly SourcePagePreviewAsset[])
    | undefined
  readonly prepareOrganizePreview?:
    | ((
        sourceId: string,
        version: number,
        page: number,
        signal: AbortSignal,
      ) => Promise<SourcePagePreviewAsset | null>)
    | undefined
}

export type CatalogFindOriginSnapshot = {
  readonly query: string
  readonly mode: FindSearchRequest['mode']
  readonly filters: FindSearchRequest['filters']
  readonly items: readonly FindResultItem[]
  readonly nextCursor: string | null
  readonly distinctRunCount: number
  readonly asOf: string | null
  readonly scopeLabel: string | null
  readonly suppressedAutoChipIds: readonly string[]
  readonly mutationEpoch: number
}

export type CatalogOriginContext =
  | { readonly from: 'library', readonly state: LibraryReturnState }
  | { readonly from: 'calendar', readonly state: CalendarReturnState }
  | {
      readonly from: 'find'
      readonly state: FindViewReturnState
      readonly snapshot?: CatalogFindOriginSnapshot | undefined
    }
  | { readonly from: 'organize', readonly sourceId: string }

export type CatalogWorkspaceSnapshot = {
  readonly scopeIdentity: string
  readonly activeTab: CatalogWorkspaceTab
  readonly detailSubTab: CatalogDetailSubTab
  readonly selectedFolderId: string | null
  readonly folderCount: number
  readonly recordCount: number
  readonly distinctRunCount: number
  readonly searchQuery: string
  readonly searchResultCount: number
  readonly searchDistinctRunCount: number
  readonly calendarMonth: string
  readonly calendarDate: string
  readonly undatedCount: number
  readonly activeRecordId: string | null
  readonly activeRecordVersion: number | null
  readonly hasActiveConflict: boolean
  readonly organizeSourceId: string | null
  readonly loading: boolean
  readonly errorMessage: string | null
}

export type CatalogWorkspaceHandle = {
  readonly getState: () => CatalogWorkspaceSnapshot
  readonly canLeave: () => boolean
  readonly openTab: (tab: CatalogWorkspaceTab) => void
  readonly openRecord: (recordId: string, subTab?: CatalogDetailSubTab) => Promise<void>
  readonly openOrganize: (sourceId?: string) => void
  readonly runSearch: (query: string, mode?: 'smart' | 'literal') => Promise<void>
  readonly refresh: () => Promise<void>
}

export type CatalogWorkspaceProps = {
  readonly scopeKey: string | number
  readonly port: CatalogWorkspacePort | null
  readonly initialTab?: CatalogWorkspaceTab | undefined
  /** Explicit YYYY-MM-DD host date (never inferred from ambient browser timezone). */
  readonly todayDate?: string | undefined
  readonly pinnedViews?: readonly PinnedViewItem[] | undefined
  readonly disputesByRecordId?: Readonly<Record<string, readonly DomainClaimDispute[]>> | undefined
  readonly offline?: boolean | undefined
  readonly readOnly?: boolean | undefined
  readonly saveState?: SaveState | undefined
  readonly embedInShell?: boolean | undefined
  readonly eyebrow?: string | undefined
  readonly controllerRef?: RefObject<CatalogWorkspaceHandle | null> | undefined
  readonly onResolveDispute?:
    | ((recordId: string, resolution: DomainClaimDisputeResolution) => Promise<void> | void)
    | undefined
  readonly onConflictResolved?: ((outcome: RevisionResolutionOutcome) => void) | undefined
  readonly onOpenCapture?: (() => void) | undefined
  readonly onInspectSourceRef?: ((ref: SourceRef) => void) | undefined
  readonly onError?: ((code: string, message: string) => void) | undefined
}

export type CatalogLoadedDetail = {
  readonly record: RecordDetail
  readonly revisions: readonly CatalogRevisionRecord[]
  readonly subsequentRevisions: readonly SubsequentRevisionSummary[]
  readonly sourceVersions: readonly SourceDetail[]
  readonly pageAssets: readonly SourcePagePreviewAsset[]
  readonly activeConflict: ActiveRevisionConflict | null
}

export type CatalogRecentLocation = RecentLocationItem
