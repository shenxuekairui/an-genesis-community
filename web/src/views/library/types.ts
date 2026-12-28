import type { Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type { SaveState } from '../../../../contracts/core.ts'
import type { Execution, Occurred, RecordKind, RecordView } from '../../../../contracts/records.ts'
import type { PinnedViewItem } from '../../ui/index.ts'
import type {
  CreateRecordFromSmartViewCommand,
  ExperimentTableColumnDef,
  LibraryRecordFieldCell,
  SmartViewDepartureNotice,
  SmartViewItem,
  SmartViewPresentation,
} from './smart-view-state.ts'

export type FolderKind = Folder['kind']
export type FilingState = RecordView['filing']
export type RecordKindFilter = RecordKind | 'all'
export type RecentLocationKind = 'record' | 'folder' | 'calendar' | 'find'

export type LibraryRecordItem = {
  id: string
  code?: string | undefined
  title: string
  summary?: string | undefined
  kind: RecordKind
  execution: Execution
  filing: FilingState
  occurred: Occurred
  folderIds: readonly string[]
  folderLabels: readonly string[]
  runId?: string | undefined
  updatedAt: string
  sourceCount: number
  hasUntranscribedImage?: boolean | undefined
  hasExternalOnly?: boolean | undefined
  fields?: readonly LibraryRecordFieldCell[] | undefined
}

export type LibraryFolderItem = Folder & {
  pinned?: boolean | undefined
}

export type RecentLocationItem = {
  id: string
  label: string
  subtitle: string
  kind: RecentLocationKind
  visitedAt: string
}

export type LibraryReturnState = {
  selectedFolderId: string | null
  kindFilter: RecordKindFilter
  searchText: string
  selectedRecordId: string | null
  scrollTop: number
  selectedSmartViewId?: string | null | undefined
  presentation?: SmartViewPresentation | undefined
  tableScrollLeft?: number | undefined
  showCommonColumns?: boolean | undefined
  visibleColumnKeys?: readonly string[] | undefined
}

export type LibraryMutationResult = Promise<Folder | void> | Folder | void
export type SmartViewMutationResult = Promise<SmartViewItem | void> | SmartViewItem | void

export type LibraryViewProps = {
  libraryKey?: string | number | null | undefined
  folders: readonly LibraryFolderItem[]
  records: readonly LibraryRecordItem[]
  recentLocations?: readonly RecentLocationItem[] | undefined
  pinnedViews?: readonly PinnedViewItem[] | undefined
  selectedFolderId?: string | null | undefined
  smartViews?: readonly SmartViewItem[] | undefined
  selectedSmartViewId?: string | null | undefined
  experimentColumns?: readonly ExperimentTableColumnDef[] | undefined
  enableExperimentTable?: boolean | undefined
  initialPresentation?: SmartViewPresentation | undefined
  departureNotice?: SmartViewDepartureNotice | null | undefined
  onDismissDepartureNotice?: (() => void) | undefined
  initialReturnState?: Partial<LibraryReturnState> | undefined
  onReturnStateChange?: ((state: LibraryReturnState) => void) | undefined
  saveState?: SaveState | undefined
  saveDetail?: string | undefined
  onRetrySync?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
  loading?: boolean | undefined
  hasMore?: boolean | undefined
  loadingMore?: boolean | undefined
  disabled?: boolean | undefined
  heading?: string | undefined
  showRemovedFolders?: boolean | undefined
  onSelectFolder?: ((folderId: string | null, returnState: LibraryReturnState) => void) | undefined
  onSelectSmartView?:
    | ((viewId: string | null, returnState: LibraryReturnState) => void)
    | undefined
  onTogglePinSmartView?:
    | ((viewId: string, nextPinned: boolean, baseVersion: number) => SmartViewMutationResult)
    | undefined
  onRemoveSmartViewCondition?:
    | ((viewId: string, conditionId: string, baseVersion: number) => SmartViewMutationResult)
    | undefined
  onUpdateSmartViewColumns?:
    | ((
        viewId: string,
        visibleColumnKeys: readonly string[],
        showCommonColumns: boolean,
        baseVersion: number,
      ) => SmartViewMutationResult)
    | undefined
  onCreateRecordFromSmartView?:
    | ((cmd: CreateRecordFromSmartViewCommand) => Promise<void> | void)
    | undefined
  onOpenSmartViewInFind?: ((view: SmartViewItem, mode: 'smart' | 'literal') => void) | undefined
  onOpenRecord?:
    | ((recordId: string, returnState: LibraryReturnState, trigger?: HTMLButtonElement) => void)
    | undefined
  onOpenRecentLocation?:
    | ((
        item: RecentLocationItem,
        returnState: LibraryReturnState,
        trigger?: HTMLButtonElement,
      ) => void)
    | undefined
  onOpenPinnedView?:
    | ((viewId: string, returnState: LibraryReturnState, trigger?: HTMLButtonElement) => void)
    | undefined
  onTogglePinFolder?:
    | ((folderId: string, nextPinned: boolean) => Promise<void> | void)
    | undefined
  onCreateFolder?: ((cmd: FolderCommand) => LibraryMutationResult) | undefined
  onLinkRecords?: ((cmd: FolderCommand) => LibraryMutationResult) | undefined
  onUnlinkRecord?: ((cmd: FolderCommand) => LibraryMutationResult) | undefined
  onRemoveFolder?: ((cmd: FolderCommand) => LibraryMutationResult) | undefined
  onLoadMore?: (() => Promise<void> | void) | undefined
}
