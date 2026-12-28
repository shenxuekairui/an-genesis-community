import type { RefObject } from 'react'
import type { SaveState } from '../../../../contracts/core.ts'
import type {
  CreateRecord,
  PatchRecord,
  RecordDetail,
  RecordReceipt,
  SourceRef,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type {
  DetailRevisionSummary,
  DomainClaimDispute,
  DomainClaimDisputeResolution,
  RestoreRecordPayload,
} from '../../views/detail/index.ts'
import type {
  FindFilters,
  FindMode,
  FindResultItem,
  FindSearchRequest,
  FindViewReturnState,
} from '../../views/find/index.ts'
import type {
  QueueFileSlotStatus,
  QueueFilter,
  QueueScopeSummary,
  SyncQueueItem,
} from '../../views/queue/index.ts'
import type {
  CatalogRevisionRecord,
  CatalogSearchPageResult,
} from '../catalog/index.ts'
import type {
  BackHandlingEffect,
  LifecycleEffect,
  NavigationSnapshotStore,
  SafeAreaInsets,
} from '../mobile-navigation/index.ts'
import type {
  RevisionResolutionOutcome,
  SourcePagePreviewAsset,
} from '../revisions/index.ts'

export type MobileHistorySurface = 'history' | 'queue' | 'detail'

export type MobileHistoryDetailSubTab = 'detail' | 'evidence' | 'revisions'

export type MobileQueuePageResult = {
  readonly items: readonly SyncQueueItem[]
  readonly lastSyncedAt?: string | null | undefined
  readonly asOf: string
}

export type MobileQueueActionReceipt = {
  readonly itemId?: string | undefined
  readonly recordId?: string | undefined
  readonly saveState?: SaveState | undefined
  readonly updatedItems?: readonly SyncQueueItem[] | undefined
  readonly lastSyncedAt?: string | null | undefined
  readonly asOf?: string | undefined
}

/**
 * Narrow host-injected port for N09 MobileHistoryPage.
 * Structurally compatible with A06 CatalogWorkspacePort read/edit/revisions methods plus mobile queue actions.
 * Never exposes credentials, raw SQL/DB handles, storage paths, Capacitor plugins, or direct fetch transport.
 */
export type MobileHistoryPort = {
  readonly search: (
    request: FindSearchRequest,
    signal?: AbortSignal,
  ) => Promise<CatalogSearchPageResult>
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
  readonly listQueueItems?:
    | ((signal?: AbortSignal) => Promise<MobileQueuePageResult>)
    | undefined
  readonly subscribeQueue?:
    | ((listener: (snapshot: MobileQueuePageResult) => void) => () => void)
    | undefined
  readonly retryQueueItem?:
    | ((
        item: SyncQueueItem,
        slot?: QueueFileSlotStatus | undefined,
        signal?: AbortSignal,
      ) => Promise<MobileQueueActionReceipt | void>)
    | undefined
  readonly retryAllFailed?:
    | ((
        items: readonly SyncQueueItem[],
        signal?: AbortSignal,
      ) => Promise<MobileQueueActionReceipt | void>)
    | undefined
  readonly cancelQueueItem?:
    | ((
        item: SyncQueueItem,
        signal?: AbortSignal,
      ) => Promise<MobileQueueActionReceipt | void>)
    | undefined
  readonly switchToExternal?:
    | ((
        item: SyncQueueItem,
        slot?: QueueFileSlotStatus | undefined,
        signal?: AbortSignal,
      ) => Promise<MobileQueueActionReceipt | void>)
    | undefined
  readonly discardLocalItem?:
    | ((
        item: SyncQueueItem,
        signal?: AbortSignal,
      ) => Promise<MobileQueueActionReceipt | void>)
    | undefined
}

export type MobileHistoryFindSnapshot = {
  readonly query: string
  readonly mode: FindMode
  readonly filters: FindFilters
  readonly items: readonly FindResultItem[]
  readonly nextCursor: string | null
  readonly distinctRunCount: number
  readonly asOf: string | null
  readonly scopeLabel: string | null
  readonly suppressedAutoChipIds: readonly string[]
  readonly mutationEpoch: number
}

export type MobileHistoryOriginContext =
  | {
      readonly from: 'history'
      readonly returnState: FindViewReturnState
      readonly snapshot: MobileHistoryFindSnapshot
    }
  | {
      readonly from: 'queue'
      readonly filter: QueueFilter
      readonly focusedItemId: string | null
      readonly scrollTop: number
    }

export type RecordQueueConsistencyStatus =
  | 'no_queue_item'
  | 'aligned'
  | 'pending_local'
  | 'inconsistent'

export type RecordQueueConsistencyReport = {
  readonly status: RecordQueueConsistencyStatus
  readonly consistent: boolean
  readonly matchedQueueItemIds: readonly string[]
  readonly verifiedFileCount: number
  readonly pendingFileCount: number
  readonly failedFileCount: number
  readonly expectedManagedFileCount: number
  readonly externalSourceCount: number
  readonly missingPinnedSourceCount: number
  readonly mismatchReasons: readonly string[]
  readonly summaryText: string
}

export type MobileHistorySnapshot = {
  readonly format: 'eln-mobile-history/1'
  readonly sessionKey: string
  readonly activeSurface: MobileHistorySurface
  readonly queueFilter: QueueFilter
  readonly searchQuery: string
  readonly searchMode: FindMode
  readonly searchFilters: FindFilters
  readonly activeRecordId: string | null
  readonly detailSubTab: MobileHistoryDetailSubTab
  readonly pausedAt?: string | undefined
}

export type MobileHistorySnapshotStore = {
  save: (snapshot: MobileHistorySnapshot) => void
  load: () => unknown
  clear: () => void
}

export type MobileHistoryStateSnapshot = {
  readonly scopeIdentity: string
  readonly activeSurface: MobileHistorySurface
  readonly detailSubTab: MobileHistoryDetailSubTab
  readonly searchQuery: string
  readonly searchMode: FindMode
  readonly searchResultCount: number
  readonly searchNextCursor: string | null
  readonly queueFilter: QueueFilter
  readonly queueItemCount: number
  readonly queueSummary: QueueScopeSummary
  readonly activeRecordId: string | null
  readonly activeRecordVersion: number | null
  readonly hasActiveConflict: boolean
  readonly consistencyStatus: RecordQueueConsistencyStatus
  readonly hasUnsavedChanges: boolean
  readonly offline: boolean
  readonly sessionExpired: boolean
  readonly loading: boolean
  readonly errorMessage: string | null
  readonly originFrom: MobileHistoryOriginContext['from'] | null
}

export type MobileHistoryHandle = {
  readonly getState: () => MobileHistoryStateSnapshot
  readonly canLeave: () => boolean
  readonly openSurface: (surface: MobileHistorySurface) => void
  readonly openRecordById: (
    recordId: string,
    subTab?: MobileHistoryDetailSubTab,
  ) => Promise<void>
  readonly runSearch: (query: string, mode?: FindMode) => Promise<void>
  readonly resetSearchFilters: () => Promise<void>
  readonly setQueueFilter: (filter: QueueFilter) => void
  readonly resetQueueFilter: () => void
  readonly refresh: () => Promise<void>
  readonly handleBack: (eventId?: string) => BackHandlingEffect
  readonly pause: (eventId?: string) => LifecycleEffect
  readonly resume: (eventId?: string) => LifecycleEffect
  readonly restoreSnapshot: (raw: unknown) => LifecycleEffect
}

export type MobileHistoryPageProps = {
  readonly scopeKey: string | number
  readonly port: MobileHistoryPort | null
  readonly initialSurface?: MobileHistorySurface | undefined
  readonly initialQueueFilter?: QueueFilter | undefined
  readonly offline?: boolean | undefined
  readonly readOnly?: boolean | undefined
  readonly sessionExpired?: boolean | undefined
  readonly saveState?: SaveState | undefined
  readonly safeAreaInsets?: Partial<SafeAreaInsets> | undefined
  readonly disputesByRecordId?: Readonly<Record<string, readonly DomainClaimDispute[]>> | undefined
  readonly navSnapshotStore?: NavigationSnapshotStore | undefined
  readonly historySnapshotStore?: MobileHistorySnapshotStore | undefined
  readonly controllerRef?: RefObject<MobileHistoryHandle | null> | undefined
  readonly onResolveDispute?:
    | ((recordId: string, resolution: DomainClaimDisputeResolution) => Promise<void> | void)
    | undefined
  readonly onConflictResolved?: ((outcome: RevisionResolutionOutcome) => void) | undefined
  readonly onInspectSourceRef?: ((ref: SourceRef) => void) | undefined
  readonly onOpenAccount?: (() => void) | undefined
  readonly onOpenNewCapture?: (() => void) | undefined
  readonly onExitRoot?: (() => void) | undefined
  readonly onSessionExpired?: (() => void) | undefined
  readonly onError?: ((code: string, message: string) => void) | undefined
}

export type MobileHistoryRevisionSummary = DetailRevisionSummary
