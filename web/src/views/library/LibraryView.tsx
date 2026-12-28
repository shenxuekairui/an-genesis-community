import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { StructuredEntry } from '../find/StructuredSlot.tsx'
import type { RecordKind } from '../../../../contracts/records.ts'
import {
  CalendarIcon,
  Dialog,
  FilesIcon,
  LibraryIcon,
  PlusIcon,
  SaveStatus,
  SearchIcon,
} from '../../ui/index.ts'
import { ExperimentTable } from './ExperimentTable.tsx'
import {
  EXECUTION_LABELS,
  FILING_LABELS,
  FOLDER_KIND_LABELS,
  FOLDER_KIND_ORDER,
  LIBRARY_ERROR_MESSAGES,
  RECORD_KIND_LABELS,
  RECORD_KIND_OPTIONS,
  RECENT_LOCATION_KIND_LABELS,
  buildCreateFolderCommand,
  buildLibraryIdentity,
  buildLinkCommand,
  buildRemoveFolderCommand,
  buildUnlinkCommand,
  cloneFolderCommand,
  countDistinctRunsInScope,
  deduplicateRecordsById,
  filterLibraryRecords,
  formatOccurredSummary,
  formatUnlinkImpactMessage,
  getAvailableLinkTargetFolders,
  getRecordActiveFolders,
  getRemainingFoldersAfterUnlink,
  groupActiveFoldersByKind,
  haveSameStringSet,
  isImeProtectedKeyEvent,
  isSameRemainingFoldersSnapshot,
  mapLibraryError,
  validateFolderMutationResult,
  type ResolvedRecordFolder,
} from './library-state.ts'
import {
  SMART_VIEW_CONDITION_ROLE_LABELS,
  SMART_VIEW_ERROR_MESSAGES,
  buildCreateRecordFromSmartViewCommand,
  buildNewRecordAttributionPreview,
  classifyExperimentColumns,
  cloneSmartView,
  cloneSmartViewConditions,
  explainSmartViewConditionMismatch,
  filterRecordsBySmartView,
  getEffectiveConditionRole,
  mapSmartViewError,
  resolveRecordCellDisplayForColumn,
  validateSmartViewMutationReceipt,
  type FieldBadgeTone,
  type SmartViewCondition,
  type SmartViewDepartureNotice,
  type SmartViewItem,
  type SmartViewPresentation,
} from './smart-view-state.ts'
import type {
  FolderKind,
  LibraryFolderItem,
  LibraryRecordItem,
  LibraryReturnState,
  LibraryViewProps,
  RecentLocationKind,
  RecordKindFilter,
} from './types.ts'
import styles from './library.module.css'

const STALE_LINK_SELECT_VALUE = '__stale_link_target__'

function isNarrowViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  try {
    return window.matchMedia('(max-width: 679.98px)').matches
  } catch {
    return false
  }
}

function resolveInitialPresentation(params: {
  returnPresentation?: SmartViewPresentation | undefined
  initialPresentation?: SmartViewPresentation | undefined
  smartViewDefault?: SmartViewPresentation | undefined
  hasTableContext: boolean
}): SmartViewPresentation {
  if (params.returnPresentation) return params.returnPresentation
  if (params.initialPresentation) return params.initialPresentation
  if (params.smartViewDefault) return params.smartViewDefault
  if (!params.hasTableContext) return 'cards'
  return isNarrowViewport() ? 'cards' : 'table'
}

function cardFieldStatusBadgeClass(tone: FieldBadgeTone): string {
  switch (tone) {
    case 'danger':
      return styles.badgeDanger ?? ''
    case 'warning':
      return styles.badgeWarning ?? ''
    case 'info':
      return styles.badgeInfo ?? ''
    case 'muted':
      return styles.badgeMuted ?? ''
    case 'confirmed':
      return styles.badgeSuccess ?? ''
    default:
      return ''
  }
}

type LinkTargetSelection = {
  folderId: string
  folderLabel: string
  folderKind: FolderKind
  folderVersion: number
  folderRecordIds: readonly string[]
}

type SuggestedFolderBaseline = {
  id: string
  version: number
  label: string
  kind: FolderKind
}

type NewRecordDialogBaseline = {
  viewId: string
  viewVersion: number
  viewLabel: string
  suggestedFolders: readonly SuggestedFolderBaseline[]
  suggestedRecordKind: RecordKind | null
}

function isValidSmartViewTarget(view: SmartViewItem | null | undefined): view is SmartViewItem {
  return Boolean(
    view &&
      !view.removed &&
      typeof view.id === 'string' &&
      view.id.trim().length > 0 &&
      typeof view.version === 'number' &&
      Number.isSafeInteger(view.version) &&
      view.version >= 1,
  )
}

type ActiveDialogState =
  | {
      kind: 'unlink'
      folderId: string
      folderLabel: string
      folderKind: FolderKind
      folderVersion: number
      folderRecordIds: readonly string[]
      recordId: string
      recordLabel: string
      recordCode?: string | undefined
      remainingFolders: readonly ResolvedRecordFolder[]
    }
  | {
      kind: 'remove'
      folderId: string
      folderLabel: string
      folderKind: FolderKind
      folderVersion: number
      folderRecordIds: readonly string[]
      initialOtherFolderIds: ReadonlyMap<string, readonly string[]>
    }
  | {
      kind: 'link'
      recordId: string
      recordLabel: string
      recordCode?: string | undefined
    }
  | null

function isFocusableVisible(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.hasAttribute('disabled')) return false
  const hasComputedStyle =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
  let cur: HTMLElement | null = el
  while (cur) {
    if (
      cur.hasAttribute('hidden') ||
      cur.hasAttribute('inert') ||
      cur.getAttribute('aria-hidden') === 'true'
    ) {
      return false
    }
    if (hasComputedStyle) {
      const style = window.getComputedStyle(cur)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    }
    cur = cur.parentElement
  }
  return true
}

function recentLocationIcon(kind: RecentLocationKind) {
  switch (kind) {
    case 'record':
      return <LibraryIcon size={16} />
    case 'folder':
      return <FilesIcon size={16} />
    case 'calendar':
      return <CalendarIcon size={16} />
    case 'find':
      return <SearchIcon size={16} />
  }
}

function formatRecordDisplayName(record: Pick<LibraryRecordItem, 'code' | 'title'>): string {
  return record.code ? `${record.code} · ${record.title}` : record.title
}

function executionBadgeClass(execution: LibraryRecordItem['execution']): string {
  switch (execution) {
    case 'running':
      return styles.badgeInfo ?? ''
    case 'ended':
      return styles.badgeSuccess ?? ''
    case 'aborted':
    case 'cancelled':
      return styles.badgeWarning ?? ''
    default:
      return ''
  }
}

export function LibraryView({
  libraryKey,
  folders,
  records,
  recentLocations = [],
  pinnedViews = [],
  selectedFolderId: controlledSelectedFolderId,
  smartViews = [],
  selectedSmartViewId: controlledSelectedSmartViewId,
  experimentColumns,
  enableExperimentTable = false,
  initialPresentation,
  departureNotice,
  onDismissDepartureNotice,
  initialReturnState,
  onReturnStateChange,
  saveState,
  saveDetail,
  onRetrySync,
  onInspectConflict,
  loading = false,
  hasMore = false,
  loadingMore = false,
  disabled = false,
  heading = '实验库与多目录整理',
  showRemovedFolders = false,
  onSelectFolder,
  onSelectSmartView,
  onTogglePinSmartView,
  onRemoveSmartViewCondition,
  onUpdateSmartViewColumns,
  onCreateRecordFromSmartView,
  onOpenSmartViewInFind,
  onOpenRecord,
  onOpenRecentLocation,
  onOpenPinnedView,
  onTogglePinFolder,
  onCreateFolder,
  onLinkRecords,
  onUnlinkRecord,
  onRemoveFolder,
  onLoadMore,
}: LibraryViewProps) {
  const libraryIdentity = buildLibraryIdentity(libraryKey)

  const initialRequestedSmartViewId =
    controlledSelectedSmartViewId !== undefined
      ? controlledSelectedSmartViewId
      : (initialReturnState?.selectedSmartViewId ?? null)
  const initialActiveSmartView =
    initialRequestedSmartViewId !== null
      ? smartViews.find((v) => !v.removed && v.id === initialRequestedSmartViewId) ?? null
      : null
  const initialHasTableContext =
    enableExperimentTable === true ||
    initialActiveSmartView !== null ||
    Boolean(experimentColumns && experimentColumns.length > 0)

  const initialRequestedFolderId =
    controlledSelectedFolderId !== undefined
      ? controlledSelectedFolderId
      : (initialReturnState?.selectedFolderId ?? null)
  const initialRequestedScopeKey =
    initialRequestedSmartViewId !== null
      ? `sv:${initialRequestedSmartViewId}`
      : initialRequestedFolderId !== null
        ? `folder:${initialRequestedFolderId}`
        : 'all'

  const [trackedIdentity, setTrackedIdentity] = useState(libraryIdentity)
  const [trackedRequestedScopeKey, setTrackedRequestedScopeKey] = useState<string>(
    () => initialRequestedScopeKey,
  )
  const [trackedResolvedSmartViewId, setTrackedResolvedSmartViewId] = useState<string | null>(
    () => initialActiveSmartView?.id ?? null,
  )
  const [trackedControlledFolderId, setTrackedControlledFolderId] = useState<
    string | null | undefined
  >(controlledSelectedFolderId)
  const [trackedControlledSmartViewId, setTrackedControlledSmartViewId] = useState<
    string | null | undefined
  >(controlledSelectedSmartViewId)
  const [internalSelectedFolderId, setInternalSelectedFolderId] = useState<string | null>(
    () => initialReturnState?.selectedFolderId ?? null,
  )
  const [internalSelectedSmartViewId, setInternalSelectedSmartViewId] = useState<string | null>(
    () => initialReturnState?.selectedSmartViewId ?? null,
  )
  const [userToggledPresentation, setUserToggledPresentation] = useState<boolean>(
    () => initialReturnState?.presentation !== undefined || initialPresentation !== undefined,
  )
  const [presentation, setPresentation] = useState<SmartViewPresentation>(() =>
    resolveInitialPresentation({
      returnPresentation: initialReturnState?.presentation,
      initialPresentation,
      smartViewDefault: initialActiveSmartView?.defaultPresentation,
      hasTableContext: initialHasTableContext,
    }),
  )
  const [showCommonColumns, setShowCommonColumns] = useState<boolean>(
    () => initialReturnState?.showCommonColumns ?? initialActiveSmartView?.showCommonColumns ?? false,
  )
  const [visibleColumnKeys, setVisibleColumnKeys] = useState<readonly string[] | null>(
    () =>
      initialReturnState?.visibleColumnKeys ?? initialActiveSmartView?.visibleColumnKeys ?? null,
  )
  const [tableRestoreEpoch, setTableRestoreEpoch] = useState(0)
  const [restoredTableScrollLeft, setRestoredTableScrollLeft] = useState<number>(() =>
    typeof initialReturnState?.tableScrollLeft === 'number' &&
    Number.isFinite(initialReturnState.tableScrollLeft) &&
    initialReturnState.tableScrollLeft > 0
      ? initialReturnState.tableScrollLeft
      : 0,
  )
  const [restoredTableScrollTop, setRestoredTableScrollTop] = useState<number>(() =>
    typeof initialReturnState?.scrollTop === 'number' &&
    Number.isFinite(initialReturnState.scrollTop) &&
    initialReturnState.scrollTop > 0
      ? initialReturnState.scrollTop
      : 0,
  )
  const [autoDepartureNotice, setAutoDepartureNotice] = useState<SmartViewDepartureNotice | null>(
    null,
  )
  const [dismissedDepartureKey, setDismissedDepartureKey] = useState<string | null>(null)
  const [newRecordDialogOpen, setNewRecordDialogOpen] = useState(false)
  const [newRecordDialogBaseline, setNewRecordDialogBaseline] =
    useState<NewRecordDialogBaseline | null>(null)
  const [selectedAttributionFolderIds, setSelectedAttributionFolderIds] = useState<
    readonly string[]
  >([])
  const [includeSuggestedRecordKind, setIncludeSuggestedRecordKind] = useState(true)
  const [newRecordDialogReturnFocusEl, setNewRecordDialogReturnFocusEl] =
    useState<HTMLElement | null>(null)
  const [newRecordDialogError, setNewRecordDialogError] = useState<string | null>(null)
  const [smartViewBusy, setSmartViewBusy] = useState(false)
  const [pinBusySmartViewId, setPinBusySmartViewId] = useState<string | null>(null)
  const [smartViewError, setSmartViewError] = useState<string | null>(null)
  const [conditionFocusSeq, setConditionFocusSeq] = useState(0)
  const [recordFocusSeq, setRecordFocusSeq] = useState(0)
  const [kindFilter, setKindFilter] = useState<RecordKindFilter>(
    () => initialReturnState?.kindFilter ?? 'all',
  )
  const [searchText, setSearchText] = useState<string>(
    () => initialReturnState?.searchText ?? '',
  )
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(
    () => initialReturnState?.selectedRecordId ?? null,
  )

  // Inline create-folder form state
  const [createFormOpen, setCreateFormOpen] = useState(false)
  const [createKind, setCreateKind] = useState<FolderKind>('folder')
  const [createLabel, setCreateLabel] = useState('')
  const [createLabelError, setCreateLabelError] = useState<string | null>(null)

  // Modal dialog state
  const [activeDialog, setActiveDialog] = useState<ActiveDialogState>(null)
  const [linkTargetSelection, setLinkTargetSelection] = useState<LinkTargetSelection | null>(null)
  const [dialogErrorState, setDialogErrorState] = useState<{
    message: string
    capturedStaleReason: string | null
  } | null>(null)
  const [dialogReturnFocusEl, setDialogReturnFocusEl] = useState<HTMLElement | null>(null)
  const [pendingCreateFocus, setPendingCreateFocus] = useState<'toggle' | 'input' | null>(null)

  // Async busy & feedback state
  const [submitting, setSubmitting] = useState(false)
  const [pinBusyFolderId, setPinBusyFolderId] = useState<string | null>(null)
  const [pendingLoadMore, setPendingLoadMore] = useState(false)
  const [inlineError, setInlineError] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState<{ text: string; seq: number }>({
    text: '',
    seq: 0,
  })

  type ActiveSmartViewMutationOp = {
    token: number
    kind: 'remove_condition' | 'update_columns' | 'create_record'
    viewId: string
    viewVersion: number
    scopeEpoch: number
    viewSelectionEpoch: number
    identity: string
  }

  type ActiveSmartViewPinOp = {
    token: number
    viewId: string
    scopeEpoch: number
    viewSelectionEpoch: number
    identity: string
  }

  // Refs — strictly updated in useLayoutEffect / event handlers, never during render.
  const activeIdentityRef = useRef(libraryIdentity)
  const scopeEpochRef = useRef(0)
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)
  const pinBusyRef = useRef(false)
  const smartViewOpTokenRef = useRef(0)
  const activeViewMutationOpRef = useRef<ActiveSmartViewMutationOp | null>(null)
  const activePinOpRef = useRef<ActiveSmartViewPinOp | null>(null)
  const pendingLoadMoreRef = useRef(false)
  const latestDialogStaleReasonRef = useRef<string | null>(null)
  const latestFoldersRef = useRef<readonly LibraryFolderItem[]>(folders)
  const latestRecordsRef = useRef<readonly LibraryRecordItem[]>(records)
  const imeComposingRef = useRef(false)
  const lastCompositionEndAtRef = useRef<number | null>(null)
  const scrollTopRef = useRef<number>(initialReturnState?.scrollTop ?? 0)
  const tableScrollLeftRef = useRef<number>(initialReturnState?.tableScrollLeft ?? 0)
  const prevSyncedRequestedScopeKeyRef = useRef<string>(initialRequestedScopeKey)
  const prevSyncedResolvedSmartViewIdRef = useRef<string | null>(initialActiveSmartView?.id ?? null)
  const smartViewSelectionEpochRef = useRef(0)
  const activeSmartViewIdRef = useRef<string | null>(initialActiveSmartView?.id ?? null)
  const activeSmartViewVersionRef = useRef<number | null>(initialActiveSmartView?.version ?? null)
  const latestSelectedFolderIdRef = useRef<string | null>(
    initialActiveSmartView === null ? initialRequestedFolderId : null,
  )
  const latestSelectedSmartViewIdRef = useRef<string | null>(initialActiveSmartView?.id ?? null)
  const latestKindFilterRef = useRef<RecordKindFilter>(initialReturnState?.kindFilter ?? 'all')
  const latestSearchTextRef = useRef<string>(initialReturnState?.searchText ?? '')
  const latestSelectedRecordIdRef = useRef<string | null>(
    initialReturnState?.selectedRecordId ?? null,
  )
  const latestPresentationRef = useRef<SmartViewPresentation>(presentation)
  const latestShowCommonColumnsRef = useRef<boolean>(showCommonColumns)
  const latestVisibleColumnKeysRef = useRef<readonly string[] | null>(visibleColumnKeys)
  const latestHasSmartViewFeatureRef = useRef<boolean>(false)
  const latestHasExperimentTableFeatureRef = useRef<boolean>(false)
  const conditionBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const pendingConditionFocusIdsRef = useRef<readonly string[] | null>(null)
  const pendingRecordFocusIdRef = useRef<string | null>(null)
  const pendingSemiControlledTargetRef = useRef<{
    kind: 'folder' | 'smart_view'
    id: string | null
    identity: string
  } | null>(null)
  const pendingDepartureViewAllRef = useRef<{
    recordId: string
    displayName: string
    candidateDepartureKey: string | null
    identity: string
  } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const prevSmartViewSnapshotRef = useRef<{
    identity: string
    viewId: string | null
    viewVersion: number | null
    memberIds: ReadonlySet<string>
  }>({
    identity: libraryIdentity,
    viewId: null,
    viewVersion: null,
    memberIds: new Set(),
  })
  const pendingScrollRestoreRef = useRef<number | null>(
    typeof initialReturnState?.scrollTop === 'number' &&
      Number.isFinite(initialReturnState.scrollTop) &&
      initialReturnState.scrollTop > 0
      ? initialReturnState.scrollTop
      : null,
  )

  const allRecordsBtnRef = useRef<HTMLButtonElement>(null)
  const createToggleBtnRef = useRef<HTMLButtonElement>(null)
  const createLabelInputRef = useRef<HTMLInputElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const mainHeadingRef = useRef<HTMLHeadingElement>(null)
  const listContainerRef = useRef<HTMLDivElement>(null)
  const unlinkCancelBtnRef = useRef<HTMLButtonElement>(null)
  const removeCancelBtnRef = useRef<HTMLButtonElement>(null)
  const linkCancelBtnRef = useRef<HTMLButtonElement>(null)
  const newRecordCancelBtnRef = useRef<HTMLButtonElement>(null)

  const rootHeadingId = useId()
  const mainHeadingId = useId()
  const createFormId = useId()
  const createKindId = useId()
  const createLabelId = useId()
  const createHintId = useId()
  const createErrorId = useId()
  const searchFieldId = useId()
  const kindFilterId = useId()
  const linkSelectId = useId()
  const linkAlertId = useId()

  // Synchronous render-phase reset when libraryKey / identity switches (StrictMode-pure).
  if (!Object.is(trackedIdentity, libraryIdentity)) {
    setTrackedIdentity(libraryIdentity)
    setTrackedRequestedScopeKey(initialRequestedScopeKey)
    setTrackedResolvedSmartViewId(initialActiveSmartView?.id ?? null)
    setTrackedControlledFolderId(controlledSelectedFolderId)
    setTrackedControlledSmartViewId(controlledSelectedSmartViewId)
    setInternalSelectedFolderId(initialReturnState?.selectedFolderId ?? null)
    setInternalSelectedSmartViewId(initialReturnState?.selectedSmartViewId ?? null)
    setUserToggledPresentation(
      initialReturnState?.presentation !== undefined || initialPresentation !== undefined,
    )
    setPresentation(
      resolveInitialPresentation({
        returnPresentation: initialReturnState?.presentation,
        initialPresentation,
        smartViewDefault: initialActiveSmartView?.defaultPresentation,
        hasTableContext: initialHasTableContext,
      }),
    )
    setShowCommonColumns(
      initialReturnState?.showCommonColumns ?? initialActiveSmartView?.showCommonColumns ?? false,
    )
    setVisibleColumnKeys(
      initialReturnState?.visibleColumnKeys ?? initialActiveSmartView?.visibleColumnKeys ?? null,
    )
    setTableRestoreEpoch((prev) => prev + 1)
    setRestoredTableScrollLeft(
      typeof initialReturnState?.tableScrollLeft === 'number' &&
        Number.isFinite(initialReturnState.tableScrollLeft) &&
        initialReturnState.tableScrollLeft > 0
        ? initialReturnState.tableScrollLeft
        : 0,
    )
    setRestoredTableScrollTop(
      typeof initialReturnState?.scrollTop === 'number' &&
        Number.isFinite(initialReturnState.scrollTop) &&
        initialReturnState.scrollTop > 0
        ? initialReturnState.scrollTop
        : 0,
    )
    setAutoDepartureNotice(null)
    setDismissedDepartureKey(null)
    setNewRecordDialogOpen(false)
    setNewRecordDialogBaseline(null)
    setSelectedAttributionFolderIds([])
    setIncludeSuggestedRecordKind(true)
    setNewRecordDialogReturnFocusEl(null)
    setNewRecordDialogError(null)
    setSmartViewBusy(false)
    setPinBusySmartViewId(null)
    setSmartViewError(null)
    setKindFilter(initialReturnState?.kindFilter ?? 'all')
    setSearchText(initialReturnState?.searchText ?? '')
    setSelectedRecordId(initialReturnState?.selectedRecordId ?? null)
    setCreateFormOpen(false)
    setCreateKind('folder')
    setCreateLabel('')
    setCreateLabelError(null)
    setActiveDialog(null)
    setLinkTargetSelection(null)
    setDialogErrorState(null)
    setDialogReturnFocusEl(null)
    setPendingCreateFocus(null)
    setSubmitting(false)
    setPinBusyFolderId(null)
    setPendingLoadMore(false)
    setInlineError(null)
    setAnnouncement({ text: '', seq: 0 })
  }

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scopeEpochRef.current += 1
      submittingRef.current = false
      pinBusyRef.current = false
      activeViewMutationOpRef.current = null
      activePinOpRef.current = null
      pendingLoadMoreRef.current = false
      pendingSemiControlledTargetRef.current = null
      pendingDepartureViewAllRef.current = null
    }
  }, [])

  const dedupedRecords = useMemo(() => deduplicateRecordsById(records), [records])
  const recordsById = useMemo(() => {
    const map = new Map<string, LibraryRecordItem>()
    for (const record of dedupedRecords) {
      map.set(record.id, record)
    }
    return map
  }, [dedupedRecords])

  const activeFolders = useMemo(
    () => folders.filter((entry) => !entry.removed),
    [folders],
  )
  const removedFolders = useMemo(
    () => folders.filter((entry) => entry.removed),
    [folders],
  )
  const groupedFolders = useMemo(
    () => groupActiveFoldersByKind(activeFolders),
    [activeFolders],
  )
  const pinnedFolders = useMemo(
    () => activeFolders.filter((entry) => entry.pinned === true),
    [activeFolders],
  )

  const activeSmartViews = useMemo(
    () => smartViews.filter((view) => !view.removed),
    [smartViews],
  )
  const pinnedSmartViews = useMemo(
    () => activeSmartViews.filter((view) => view.pinned === true),
    [activeSmartViews],
  )
  const pinnedSmartViewIds = useMemo(
    () => new Set(pinnedSmartViews.map((view) => view.id)),
    [pinnedSmartViews],
  )
  const unmatchedPinnedViews = useMemo(
    () => pinnedViews.filter((view) => !pinnedSmartViewIds.has(view.id)),
    [pinnedViews, pinnedSmartViewIds],
  )

  // Synchronous render-phase reconciliation when a semi-controlled host later accepts a scope
  // switch (e.g. selectedFolderId: null -> folder while SmartView is uncontrolled, or vice versa).
  let resolvedInternalFolderId = internalSelectedFolderId
  let resolvedInternalSmartViewId = internalSelectedSmartViewId
  if (Object.is(trackedIdentity, libraryIdentity)) {
    const controlledFolderPropChanged = !Object.is(
      trackedControlledFolderId,
      controlledSelectedFolderId,
    )
    const controlledSmartViewPropChanged = !Object.is(
      trackedControlledSmartViewId,
      controlledSelectedSmartViewId,
    )
    if (controlledFolderPropChanged) {
      setTrackedControlledFolderId(controlledSelectedFolderId)
      if (
        controlledSelectedFolderId !== undefined &&
        controlledSelectedFolderId !== null &&
        controlledSelectedSmartViewId === undefined &&
        internalSelectedSmartViewId !== null
      ) {
        setInternalSelectedSmartViewId(null)
        resolvedInternalSmartViewId = null
      } else if (
        controlledSelectedFolderId === null &&
        controlledSelectedSmartViewId === undefined
      ) {
        const pending = pendingSemiControlledTargetRef.current
        if (
          pending !== null &&
          pending.kind === 'smart_view' &&
          Object.is(pending.identity, libraryIdentity)
        ) {
          setInternalSelectedSmartViewId(pending.id)
          resolvedInternalSmartViewId = pending.id
        }
      }
    }
    if (controlledSmartViewPropChanged) {
      setTrackedControlledSmartViewId(controlledSelectedSmartViewId)
      if (
        controlledSelectedSmartViewId !== undefined &&
        controlledSelectedSmartViewId !== null &&
        controlledSelectedFolderId === undefined &&
        internalSelectedFolderId !== null
      ) {
        setInternalSelectedFolderId(null)
        resolvedInternalFolderId = null
      } else if (
        controlledSelectedSmartViewId === null &&
        controlledSelectedFolderId === undefined
      ) {
        const pending = pendingSemiControlledTargetRef.current
        if (
          pending !== null &&
          pending.kind === 'folder' &&
          Object.is(pending.identity, libraryIdentity)
        ) {
          setInternalSelectedFolderId(pending.id)
          resolvedInternalFolderId = pending.id
        }
      }
    }
  }

  const requestedSmartViewId =
    controlledSelectedSmartViewId !== undefined
      ? controlledSelectedSmartViewId
      : resolvedInternalSmartViewId

  const activeSmartView: SmartViewItem | null = useMemo(() => {
    if (requestedSmartViewId === null) return null
    return activeSmartViews.find((view) => view.id === requestedSmartViewId) ?? null
  }, [activeSmartViews, requestedSmartViewId])

  const effectiveSelectedSmartViewId = activeSmartView?.id ?? null

  const requestedFolderId =
    controlledSelectedFolderId !== undefined
      ? controlledSelectedFolderId
      : resolvedInternalFolderId

  const activeSelectedFolder: LibraryFolderItem | null = useMemo(() => {
    if (activeSmartView !== null) return null
    if (requestedFolderId === null) return null
    return activeFolders.find((entry) => entry.id === requestedFolderId) ?? null
  }, [activeFolders, requestedFolderId, activeSmartView])

  const effectiveSelectedFolderId = activeSelectedFolder?.id ?? null
  const requestedScopeKey =
    requestedSmartViewId !== null
      ? `sv:${requestedSmartViewId}`
      : requestedFolderId !== null
        ? `folder:${requestedFolderId}`
        : 'all'

  // Synchronous render-phase sync when requested scope switches (controlled or uncontrolled)
  // or when a previously active Smart View is removed. Preserves pending scroll restoration
  // across initial loading: true -> false transitions where requestedScopeKey is unchanged.
  if (Object.is(trackedIdentity, libraryIdentity)) {
    const requestedScopeChanged = !Object.is(trackedRequestedScopeKey, requestedScopeKey)
    const activeSmartViewRemoved =
      trackedResolvedSmartViewId !== null &&
      effectiveSelectedSmartViewId === null &&
      !requestedScopeChanged
    if (requestedScopeChanged || activeSmartViewRemoved) {
      const smartViewChanged = !Object.is(trackedResolvedSmartViewId, effectiveSelectedSmartViewId)
      setTrackedRequestedScopeKey(requestedScopeKey)
      setTrackedResolvedSmartViewId(effectiveSelectedSmartViewId)
      if (smartViewChanged || activeSmartViewRemoved) {
        setNewRecordDialogOpen(false)
        setNewRecordDialogBaseline(null)
        setNewRecordDialogError(null)
        setSelectedAttributionFolderIds([])
        setIncludeSuggestedRecordKind(true)
        setAutoDepartureNotice(null)
        setSmartViewError(null)
        setSmartViewBusy(false)
      }
      if (activeSmartView) {
        setShowCommonColumns(activeSmartView.showCommonColumns ?? false)
        setVisibleColumnKeys(activeSmartView.visibleColumnKeys ?? null)
        if (activeSmartView.defaultPresentation) {
          setPresentation(activeSmartView.defaultPresentation)
        } else if (!userToggledPresentation) {
          setPresentation(isNarrowViewport() ? 'cards' : 'table')
        }
      } else {
        setShowCommonColumns(false)
        setVisibleColumnKeys(null)
      }
      setRestoredTableScrollLeft(0)
      setRestoredTableScrollTop(0)
      setTableRestoreEpoch((prev) => prev + 1)
    } else if (!Object.is(trackedResolvedSmartViewId, effectiveSelectedSmartViewId)) {
      setTrackedResolvedSmartViewId(effectiveSelectedSmartViewId)
    }
  }

  const smartViewMatchedRecords = useMemo(() => {
    if (!activeSmartView) return null
    return filterRecordsBySmartView(dedupedRecords, activeSmartView, activeFolders)
  }, [dedupedRecords, activeSmartView, activeFolders])

  const smartViewMatchCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const view of activeSmartViews) {
      map.set(view.id, filterRecordsBySmartView(dedupedRecords, view, activeFolders).length)
    }
    return map
  }, [activeSmartViews, dedupedRecords, activeFolders])

  const filteredRecords = useMemo(() => {
    if (smartViewMatchedRecords !== null) {
      return filterLibraryRecords(smartViewMatchedRecords, activeFolders, {
        selectedFolderId: null,
        kindFilter,
        searchText,
      })
    }
    return filterLibraryRecords(dedupedRecords, activeFolders, {
      selectedFolderId: effectiveSelectedFolderId,
      kindFilter,
      searchText,
    })
  }, [
    smartViewMatchedRecords,
    dedupedRecords,
    activeFolders,
    effectiveSelectedFolderId,
    kindFilter,
    searchText,
  ])

  const hasSmartViewFeature =
    activeSmartViews.length > 0 ||
    controlledSelectedSmartViewId !== undefined ||
    initialReturnState?.selectedSmartViewId !== undefined

  const showPresentationControls =
    enableExperimentTable === true ||
    activeSmartView !== null ||
    Boolean(experimentColumns && experimentColumns.length > 0) ||
    dedupedRecords.some((record) => Boolean(record.fields && record.fields.length > 0))

  const hasExperimentTableFeature =
    showPresentationControls ||
    initialReturnState?.presentation !== undefined ||
    initialReturnState?.tableScrollLeft !== undefined ||
    initialReturnState?.showCommonColumns !== undefined ||
    initialReturnState?.visibleColumnKeys !== undefined

  const classifiedColumnsForScope = useMemo(
    () =>
      showPresentationControls
        ? classifyExperimentColumns(filteredRecords, experimentColumns)
        : null,
    [showPresentationControls, filteredRecords, experimentColumns],
  )

  const newRecordPreview = useMemo(
    () =>
      activeSmartView ? buildNewRecordAttributionPreview(activeSmartView, activeFolders) : null,
    [activeSmartView, activeFolders],
  )

  const newRecordStaleReason: string | null = (() => {
    if (!newRecordDialogOpen || !newRecordDialogBaseline) return null
    if (!activeSmartView || activeSmartView.id !== newRecordDialogBaseline.viewId) {
      return `智能视图「${newRecordDialogBaseline.viewLabel}」已切换或不再可用，原新建归属预览已失效，已阻断新建；请关闭弹窗后重新核对。`
    }
    if (!isValidSmartViewTarget(activeSmartView)) {
      return `智能视图「${newRecordDialogBaseline.viewLabel}」标识或版本基线无效，已阻断新建；请关闭弹窗并刷新视图。`
    }
    if (
      activeSmartView.version !== newRecordDialogBaseline.viewVersion ||
      activeSmartView.label !== newRecordDialogBaseline.viewLabel
    ) {
      return `智能视图「${newRecordDialogBaseline.viewLabel}」版本或名称已更新（原基线 v${newRecordDialogBaseline.viewVersion}，当前「${activeSmartView.label}」v${activeSmartView.version}），已阻断新建；请关闭弹窗后重新确认归属条件。`
    }
    if (!newRecordPreview) {
      return '当前无法生成智能视图归属预览，已阻断新建；请关闭弹窗重试。'
    }
    const liveSuggestedKind =
      newRecordPreview.suggestedAttributions.find(
        (item): item is Extract<typeof item, { kind: 'record_kind' }> =>
          item.kind === 'record_kind',
      )?.recordKind ?? null
    if (liveSuggestedKind !== newRecordDialogBaseline.suggestedRecordKind) {
      return '智能视图建议的记录类型归属已变化，原确认基线已失效，已阻断新建；请关闭弹窗重新核对。'
    }
    const liveSuggestedFolders = newRecordPreview.suggestedAttributions.filter(
      (item): item is Extract<typeof item, { kind: 'folder' }> => item.kind === 'folder',
    )
    if (liveSuggestedFolders.length !== newRecordDialogBaseline.suggestedFolders.length) {
      return '智能视图建议带入的目录归属列表已变化，原确认基线已失效，已阻断新建；请关闭弹窗重新核对。'
    }
    const liveSuggestedIds = new Set(liveSuggestedFolders.map((item) => item.folderId))
    for (const baseFolder of newRecordDialogBaseline.suggestedFolders) {
      if (!liveSuggestedIds.has(baseFolder.id)) {
        return `建议归属目录「${baseFolder.label}」已不再匹配当前视图条件，已阻断新建；请关闭弹窗重新核对。`
      }
      const matches = activeFolders.filter((entry) => entry.id === baseFolder.id)
      if (matches.length !== 1) {
        return `建议归属目录「${baseFolder.label}」已被删除或存在重复标识，已阻断新建；请关闭弹窗刷新目录列表。`
      }
      const liveFolder = matches[0]!
      if (
        liveFolder.version !== baseFolder.version ||
        liveFolder.label !== baseFolder.label ||
        liveFolder.kind !== baseFolder.kind
      ) {
        return `建议归属目录「${baseFolder.label}」版本、类型或名称已变化（原基线 v${baseFolder.version}，当前「${liveFolder.label}」v${liveFolder.version}），已阻断新建；请关闭弹窗重新确认。`
      }
    }
    return null
  })()

  const activeSmartViewBusy =
    smartViewBusy || (activeSmartView !== null && pinBusySmartViewId === activeSmartView.id)

  const activeNewRecordAlert = !activeSmartViewBusy && newRecordStaleReason !== null
    ? newRecordStaleReason
    : newRecordDialogError

  const smartViewMatchedIdSet = useMemo(
    () => new Set((smartViewMatchedRecords ?? []).map((record) => record.id)),
    [smartViewMatchedRecords],
  )

  const candidateDepartureNotice = departureNotice ?? autoDepartureNotice
  const candidateDepartureKey = candidateDepartureNotice
    ? JSON.stringify([
        candidateDepartureNotice.recordId,
        candidateDepartureNotice.viewId,
        candidateDepartureNotice.seq ?? 0,
        candidateDepartureNotice.unmetConditionLabels,
      ])
    : null
  // Strictly gate departure notice on active Smart View scope and non-membership.
  const effectiveDepartureNotice =
    activeSmartView !== null &&
    candidateDepartureNotice !== null &&
    candidateDepartureNotice.viewId === activeSmartView.id &&
    !smartViewMatchedIdSet.has(candidateDepartureNotice.recordId) &&
    candidateDepartureKey !== dismissedDepartureKey
      ? candidateDepartureNotice
      : null

  const hasVisibleRecords = filteredRecords.length > 0

  useLayoutEffect(() => {
    const initialScroll =
      typeof initialReturnState?.scrollTop === 'number' &&
      Number.isFinite(initialReturnState.scrollTop) &&
      initialReturnState.scrollTop > 0
        ? initialReturnState.scrollTop
        : 0
    const initialTableScroll =
      typeof initialReturnState?.tableScrollLeft === 'number' &&
      Number.isFinite(initialReturnState.tableScrollLeft) &&
      initialReturnState.tableScrollLeft > 0
        ? initialReturnState.tableScrollLeft
        : 0

    if (!Object.is(activeIdentityRef.current, libraryIdentity)) {
      activeIdentityRef.current = libraryIdentity
      scopeEpochRef.current += 1
      smartViewSelectionEpochRef.current += 1
      activeSmartViewIdRef.current = effectiveSelectedSmartViewId
      activeSmartViewVersionRef.current = activeSmartView?.version ?? null
      submittingRef.current = false
      pinBusyRef.current = false
      activeViewMutationOpRef.current = null
      activePinOpRef.current = null
      pendingLoadMoreRef.current = false
      imeComposingRef.current = false
      lastCompositionEndAtRef.current = null
      scrollTopRef.current = initialScroll
      tableScrollLeftRef.current = initialTableScroll
      prevSyncedRequestedScopeKeyRef.current = requestedScopeKey
      prevSyncedResolvedSmartViewIdRef.current = effectiveSelectedSmartViewId
      pendingConditionFocusIdsRef.current = null
      pendingRecordFocusIdRef.current = null
      pendingDepartureViewAllRef.current = null
      prevSmartViewSnapshotRef.current = {
        identity: libraryIdentity,
        viewId: null,
        viewVersion: null,
        memberIds: new Set(),
      }
      pendingScrollRestoreRef.current = initialScroll
    } else {
      const requestedScopeChanged = !Object.is(
        prevSyncedRequestedScopeKeyRef.current,
        requestedScopeKey,
      )
      const activeSmartViewRemoved =
        prevSyncedResolvedSmartViewIdRef.current !== null &&
        effectiveSelectedSmartViewId === null &&
        !requestedScopeChanged
      if (requestedScopeChanged || activeSmartViewRemoved) {
        const smartViewChanged = !Object.is(
          prevSyncedResolvedSmartViewIdRef.current,
          effectiveSelectedSmartViewId,
        )
        prevSyncedRequestedScopeKeyRef.current = requestedScopeKey
        prevSyncedResolvedSmartViewIdRef.current = effectiveSelectedSmartViewId
        if (smartViewChanged || activeSmartViewRemoved) {
          smartViewSelectionEpochRef.current += 1
          activeViewMutationOpRef.current = null
        }
        activeSmartViewIdRef.current = effectiveSelectedSmartViewId
        activeSmartViewVersionRef.current = activeSmartView?.version ?? null
        tableScrollLeftRef.current = 0
        scrollTopRef.current = 0
        pendingScrollRestoreRef.current = null
        if (listContainerRef.current) {
          listContainerRef.current.scrollTop = 0
        }
      } else {
        prevSyncedResolvedSmartViewIdRef.current = effectiveSelectedSmartViewId
        activeSmartViewIdRef.current = effectiveSelectedSmartViewId
        activeSmartViewVersionRef.current = activeSmartView?.version ?? null
      }
    }

    if (
      !loading &&
      hasVisibleRecords &&
      pendingScrollRestoreRef.current !== null
    ) {
      if (listContainerRef.current) {
        listContainerRef.current.scrollTop = pendingScrollRestoreRef.current
        scrollTopRef.current = pendingScrollRestoreRef.current
        pendingScrollRestoreRef.current = null
      } else if (showPresentationControls && presentation === 'table') {
        scrollTopRef.current = pendingScrollRestoreRef.current
        pendingScrollRestoreRef.current = null
      }
    }
  }, [
    libraryIdentity,
    requestedScopeKey,
    effectiveSelectedSmartViewId,
    activeSmartView?.version,
    initialReturnState?.scrollTop,
    initialReturnState?.tableScrollLeft,
    loading,
    hasVisibleRecords,
    presentation,
    showPresentationControls,
  ])

  // Auto-detect when an edited record leaves the active Smart View while still remaining in library.
  // Always invalidate stale auto-departure notices even when viewVersion changes (e.g. condition removed).
  useLayoutEffect(() => {
    const currentMemberIds = new Set(
      (smartViewMatchedRecords ?? []).map((record) => record.id),
    )
    const prev = prevSmartViewSnapshotRef.current

    let detectedNewNotice = false
    if (
      activeSmartView !== null &&
      prev.identity === libraryIdentity &&
      prev.viewId === activeSmartView.id &&
      prev.viewVersion === activeSmartView.version
    ) {
      const departedIds: string[] = []
      for (const prevId of prev.memberIds) {
        if (!currentMemberIds.has(prevId) && recordsById.has(prevId)) {
          departedIds.push(prevId)
        }
      }
      if (departedIds.length > 0) {
        const chosenId =
          selectedRecordId !== null && departedIds.includes(selectedRecordId)
            ? selectedRecordId
            : departedIds[0]!
        const departedRecord = recordsById.get(chosenId)
        if (departedRecord) {
          const explained = explainSmartViewConditionMismatch(
            departedRecord,
            activeSmartView,
            activeFolders,
          )
          if (explained) {
            detectedNewNotice = true
            setAutoDepartureNotice((existing) => ({
              recordId: departedRecord.id,
              recordCode: departedRecord.code,
              recordTitle: departedRecord.title,
              viewId: activeSmartView.id,
              viewLabel: activeSmartView.label,
              unmetConditionLabels: explained.unmetConditionLabels,
              reason: explained.reason,
              seq: (existing?.seq ?? 0) + 1,
            }))
            setDismissedDepartureKey(null)
          }
        }
      }
    }

    if (
      !detectedNewNotice &&
      autoDepartureNotice !== null &&
      (activeSmartView === null ||
        autoDepartureNotice.viewId !== activeSmartView.id ||
        currentMemberIds.has(autoDepartureNotice.recordId) ||
        !recordsById.has(autoDepartureNotice.recordId))
    ) {
      setAutoDepartureNotice(null)
    }

    prevSmartViewSnapshotRef.current = {
      identity: libraryIdentity,
      viewId: activeSmartView?.id ?? null,
      viewVersion: activeSmartView?.version ?? null,
      memberIds: currentMemberIds,
    }
  }, [
    libraryIdentity,
    activeSmartView,
    smartViewMatchedRecords,
    recordsById,
    activeFolders,
    selectedRecordId,
    autoDepartureNotice,
  ])

  // Complete deferred "view in All Records" transition once a controlled host accepts clearing scope.
  useLayoutEffect(() => {
    const pending = pendingDepartureViewAllRef.current
    if (!pending) return
    if (!Object.is(pending.identity, libraryIdentity)) {
      pendingDepartureViewAllRef.current = null
      return
    }
    if (requestedScopeKey !== 'all') return
    pendingDepartureViewAllRef.current = null
    setSearchText('')
    latestSearchTextRef.current = ''
    setKindFilter('all')
    latestKindFilterRef.current = 'all'
    setSelectedRecordId(pending.recordId)
    latestSelectedRecordIdRef.current = pending.recordId
    setAutoDepartureNotice(null)
    if (pending.candidateDepartureKey) {
      setDismissedDepartureKey(pending.candidateDepartureKey)
    }
    onDismissDepartureNotice?.()
    announce(`已切换到全部记录并定位「${pending.displayName}」。`)
    pendingRecordFocusIdRef.current = pending.recordId
    setRecordFocusSeq((seq) => seq + 1)
  }, [libraryIdentity, requestedScopeKey])

  // Restore focus cleanly after navigating to All Records from a departure notice.
  useLayoutEffect(() => {
    const targetRecordId = pendingRecordFocusIdRef.current
    if (!targetRecordId) return
    pendingRecordFocusIdRef.current = null
    const rootEl = rootRef.current
    if (rootEl) {
      const escapedId =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(targetRecordId)
          : targetRecordId.replace(/["\\]/g, '\\$&')
      const recordRow = rootEl.querySelector(`[data-record-id="${escapedId}"]`)
      const openBtn = recordRow?.querySelector<HTMLButtonElement>('button')
      if (isFocusableVisible(openBtn)) {
        openBtn.focus()
        return
      }
    }
    if (isFocusableVisible(mainHeadingRef.current)) {
      mainHeadingRef.current.focus()
    } else {
      getFallbackFocusTarget()?.focus()
    }
  }, [recordFocusSeq])

  // Restore focus cleanly after removing a Smart View condition chip.
  useLayoutEffect(() => {
    const candidates = pendingConditionFocusIdsRef.current
    if (!candidates) return
    pendingConditionFocusIdsRef.current = null
    for (const condId of candidates) {
      const btn = conditionBtnRefs.current.get(condId)
      if (isFocusableVisible(btn)) {
        btn.focus()
        return
      }
    }
    if (isFocusableVisible(mainHeadingRef.current)) {
      mainHeadingRef.current.focus()
    } else {
      getFallbackFocusTarget()?.focus()
    }
  }, [conditionFocusSeq, activeSmartView?.conditions])

  const scopeRecordsForRunCount = useMemo(() => {
    if (smartViewMatchedRecords !== null) {
      return smartViewMatchedRecords
    }
    return filterLibraryRecords(dedupedRecords, activeFolders, {
      selectedFolderId: effectiveSelectedFolderId,
      kindFilter: 'all',
      searchText: '',
    })
  }, [smartViewMatchedRecords, dedupedRecords, activeFolders, effectiveSelectedFolderId])

  const totalDistinctRuns = useMemo(
    () => countDistinctRunsInScope(dedupedRecords),
    [dedupedRecords],
  )
  const scopeDistinctRuns = useMemo(
    () => countDistinctRunsInScope(scopeRecordsForRunCount),
    [scopeRecordsForRunCount],
  )

  const canCreateFolder = Boolean(onCreateFolder) && !disabled
  const canLinkRecords = Boolean(onLinkRecords) && !disabled
  const canUnlinkRecord = Boolean(onUnlinkRecord) && !disabled
  const canRemoveFolder = Boolean(onRemoveFolder) && !disabled
  const canTogglePin = Boolean(onTogglePinFolder) && !disabled

  const missingMutationLabels: string[] = []
  if (!onCreateFolder) missingMutationLabels.push('新建目录')
  if (!onLinkRecords) missingMutationLabels.push('添加到目录')
  if (!onUnlinkRecord) missingMutationLabels.push('移出目录')
  if (!onRemoveFolder) missingMutationLabels.push('删除目录')

  // Resolve live targets & validate confirmation baselines for active dialogs.
  const unlinkFolderMatches =
    activeDialog?.kind === 'unlink'
      ? activeFolders.filter((entry) => entry.id === activeDialog.folderId)
      : []
  const unlinkFolder = unlinkFolderMatches.length === 1 ? unlinkFolderMatches[0]! : null
  const unlinkRecord =
    activeDialog?.kind === 'unlink'
      ? recordsById.get(activeDialog.recordId) ?? null
      : null
  const unlinkRemainingFolders =
    unlinkFolder && unlinkRecord
      ? getRemainingFoldersAfterUnlink(unlinkRecord.id, unlinkFolder.id, activeFolders)
      : []

  const unlinkStaleReason: string | null = (() => {
    if (activeDialog?.kind !== 'unlink') return null
    if (unlinkFolderMatches.length > 1) {
      return `目录「${activeDialog.folderLabel}」存在重复标识，无法唯一确认目标，已阻断移出；请关闭弹窗并刷新目录列表。`
    }
    if (!unlinkFolder) {
      return `目录「${activeDialog.folderLabel}」已被删除或不再可用，原确认基线已失效，已阻断移出；请关闭弹窗并刷新目录列表。`
    }
    if (!unlinkRecord) {
      return `记录「${activeDialog.recordLabel}」已不在当前列表中，原确认基线已失效，已阻断移出；请关闭弹窗并刷新列表。`
    }
    if (!unlinkFolder.recordIds.includes(unlinkRecord.id)) {
      return `记录「${formatRecordDisplayName(unlinkRecord)}」已不在目录「${unlinkFolder.label}」中（原确认基线 v${activeDialog.folderVersion}，当前 v${unlinkFolder.version}），已阻断移出；请关闭弹窗并重新核对。`
    }
    if (
      unlinkFolder.version !== activeDialog.folderVersion ||
      unlinkFolder.label !== activeDialog.folderLabel ||
      unlinkFolder.kind !== activeDialog.folderKind ||
      !haveSameStringSet(unlinkFolder.recordIds, activeDialog.folderRecordIds)
    ) {
      return `目录「${activeDialog.folderLabel}」版本或成员基线已变化（原基线 v${activeDialog.folderVersion}，当前「${unlinkFolder.label}」v${unlinkFolder.version}），已阻断移出；请关闭弹窗后重新选择。`
    }
    if (!isSameRemainingFoldersSnapshot(activeDialog.remainingFolders, unlinkRemainingFolders)) {
      return `记录「${formatRecordDisplayName(unlinkRecord)}」在其他目录中的归属已变化，原移出影响说明已过期，已阻断移出；请关闭弹窗后重新核对。`
    }
    return null
  })()

  const removeFolderMatches =
    activeDialog?.kind === 'remove'
      ? activeFolders.filter((entry) => entry.id === activeDialog.folderId)
      : []
  const removeFolder = removeFolderMatches.length === 1 ? removeFolderMatches[0]! : null
  const removeAffectedEntries = useMemo(() => {
    if (!removeFolder) return []
    return removeFolder.recordIds.map((rid) => {
      const found = recordsById.get(rid)
      const otherFolders = getRemainingFoldersAfterUnlink(rid, removeFolder.id, activeFolders)
      return {
        id: rid,
        label: found
          ? formatRecordDisplayName(found)
          : '已关联记录（当前页未展开，仍安全保留在实验库中）',
        otherFolderCount: otherFolders.length,
        otherFolderIds: otherFolders.map((entry) => entry.id),
      }
    })
  }, [removeFolder, recordsById, activeFolders])

  const removeStaleReason: string | null = (() => {
    if (activeDialog?.kind !== 'remove') return null
    if (removeFolderMatches.length > 1) {
      return `目录「${activeDialog.folderLabel}」存在重复标识，无法唯一确认删除目标，已阻断删除；请关闭弹窗并刷新目录列表。`
    }
    if (!removeFolder) {
      return `目录「${activeDialog.folderLabel}」已被删除或不再可用，原确认基线已失效，已阻断删除；请关闭弹窗并刷新目录列表。`
    }
    if (
      removeFolder.version !== activeDialog.folderVersion ||
      removeFolder.label !== activeDialog.folderLabel ||
      removeFolder.kind !== activeDialog.folderKind ||
      !haveSameStringSet(removeFolder.recordIds, activeDialog.folderRecordIds)
    ) {
      return `目录「${activeDialog.folderLabel}」版本或成员列表已变化（原基线 v${activeDialog.folderVersion}、${activeDialog.folderRecordIds.length} 条，当前「${removeFolder.label}」v${removeFolder.version}、${removeFolder.recordIds.length} 条），已阻断删除；请关闭弹窗重新核对受影响成员。`
    }
    return null
  })()

  const removeOtherFoldersChanged =
    activeDialog?.kind === 'remove' &&
    removeStaleReason === null &&
    removeAffectedEntries.some((entry) => {
      const initialIds = activeDialog.initialOtherFolderIds.get(entry.id)
      return initialIds !== undefined && !haveSameStringSet(initialIds, entry.otherFolderIds)
    })

  const linkRecord =
    activeDialog?.kind === 'link'
      ? recordsById.get(activeDialog.recordId) ?? null
      : null
  const linkTargetOptions = useMemo(
    () => (linkRecord ? getAvailableLinkTargetFolders(linkRecord.id, activeFolders) : []),
    [linkRecord, activeFolders],
  )

  const linkValidation: {
    validTarget: LibraryFolderItem | null
    staleReason: string | null
  } = (() => {
    if (activeDialog?.kind !== 'link') {
      return { validTarget: null, staleReason: null }
    }
    if (!linkRecord) {
      return {
        validTarget: null,
        staleReason: `记录「${activeDialog.recordLabel}」已不在当前列表中，原确认基线已失效，已阻断添加；请关闭弹窗并刷新列表。`,
      }
    }
    if (!linkTargetSelection) {
      return {
        validTarget: null,
        staleReason: '请先选择一个有效的目标目录后再确认添加。',
      }
    }
    const matches = activeFolders.filter((entry) => entry.id === linkTargetSelection.folderId)
    if (matches.length > 1) {
      return {
        validTarget: null,
        staleReason: `目标目录「${linkTargetSelection.folderLabel}」存在重复标识，已阻断提交；请重新选择其他目标目录或刷新。`,
      }
    }
    const liveTarget = matches[0] ?? null
    if (!liveTarget) {
      return {
        validTarget: null,
        staleReason: `原选目标目录「${linkTargetSelection.folderLabel}」已被删除或不再可用，已阻断提交；请重新选择目标目录或取消。`,
      }
    }
    if (liveTarget.recordIds.includes(linkRecord.id)) {
      return {
        validTarget: null,
        staleReason: `记录「${formatRecordDisplayName(linkRecord)}」已归属原选目录「${liveTarget.label}」，无需重复添加；请重新选择其他目标目录或取消。`,
      }
    }
    if (
      liveTarget.version !== linkTargetSelection.folderVersion ||
      liveTarget.label !== linkTargetSelection.folderLabel ||
      liveTarget.kind !== linkTargetSelection.folderKind ||
      !haveSameStringSet(liveTarget.recordIds, linkTargetSelection.folderRecordIds)
    ) {
      return {
        validTarget: null,
        staleReason: `原选目标目录「${linkTargetSelection.folderLabel}」状态或版本已更新（原基线 v${linkTargetSelection.folderVersion}，当前「${liveTarget.label}」v${liveTarget.version}），已阻断提交；请重新选择目标目录确认最新状态。`,
      }
    }
    return { validTarget: liveTarget, staleReason: null }
  })()

  const validLinkTarget = linkValidation.validTarget
  const linkStaleReason = linkValidation.staleReason
  const currentDialogStaleReason =
    activeDialog?.kind === 'unlink'
      ? unlinkStaleReason
      : activeDialog?.kind === 'remove'
        ? removeStaleReason
        : activeDialog?.kind === 'link'
          ? linkStaleReason
          : null

  useLayoutEffect(() => {
    latestDialogStaleReasonRef.current = currentDialogStaleReason
    latestFoldersRef.current = folders
    latestRecordsRef.current = records
    latestSelectedFolderIdRef.current = effectiveSelectedFolderId
    latestSelectedSmartViewIdRef.current = effectiveSelectedSmartViewId
    latestKindFilterRef.current = kindFilter
    latestSearchTextRef.current = searchText
    latestSelectedRecordIdRef.current = selectedRecordId
    latestPresentationRef.current = presentation
    latestShowCommonColumnsRef.current = showCommonColumns
    latestVisibleColumnKeysRef.current = visibleColumnKeys
    latestHasSmartViewFeatureRef.current = hasSmartViewFeature
    latestHasExperimentTableFeatureRef.current = hasExperimentTableFeature
  }, [
    currentDialogStaleReason,
    folders,
    records,
    effectiveSelectedFolderId,
    effectiveSelectedSmartViewId,
    kindFilter,
    searchText,
    selectedRecordId,
    presentation,
    showCommonColumns,
    visibleColumnKeys,
    hasSmartViewFeature,
    hasExperimentTableFeature,
  ])

  useLayoutEffect(() => {
    if (submitting || !pendingCreateFocus) return
    const target =
      pendingCreateFocus === 'toggle'
        ? createToggleBtnRef.current
        : createLabelInputRef.current
    setPendingCreateFocus(null)
    if (isFocusableVisible(target)) {
      target.focus()
    } else {
      getFallbackFocusTarget()?.focus()
    }
  }, [submitting, pendingCreateFocus])

  function resolveActiveDialogAlert(staleReason: string | null): string | null {
    if (!submitting && staleReason !== null) {
      if (dialogErrorState && dialogErrorState.capturedStaleReason === staleReason) {
        return dialogErrorState.message
      }
      return staleReason
    }
    return dialogErrorState?.message ?? null
  }

  function setDialogError(message: string | null) {
    if (message === null) {
      setDialogErrorState(null)
      return
    }
    setDialogErrorState({
      message,
      capturedStaleReason: latestDialogStaleReasonRef.current,
    })
  }

  const activeUnlinkAlert = resolveActiveDialogAlert(unlinkStaleReason)
  const activeRemoveAlert = resolveActiveDialogAlert(removeStaleReason)
  const activeLinkAlert = resolveActiveDialogAlert(linkStaleReason)

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function buildReturnState(
    overrides?: Omit<Partial<LibraryReturnState>, 'visibleColumnKeys'> & {
      visibleColumnKeys?: readonly string[] | null | undefined
    },
  ): LibraryReturnState {
    const currentScroll =
      overrides?.scrollTop !== undefined
        ? overrides.scrollTop
        : (listContainerRef.current?.scrollTop ?? scrollTopRef.current)
    const base: LibraryReturnState = {
      selectedFolderId:
        overrides?.selectedFolderId !== undefined
          ? overrides.selectedFolderId
          : latestSelectedFolderIdRef.current,
      kindFilter: overrides?.kindFilter ?? latestKindFilterRef.current,
      searchText: overrides?.searchText ?? latestSearchTextRef.current,
      selectedRecordId:
        overrides?.selectedRecordId !== undefined
          ? overrides.selectedRecordId
          : latestSelectedRecordIdRef.current,
      scrollTop: currentScroll,
    }

    if (latestHasSmartViewFeatureRef.current || overrides?.selectedSmartViewId !== undefined) {
      base.selectedSmartViewId =
        overrides?.selectedSmartViewId !== undefined
          ? overrides.selectedSmartViewId
          : latestSelectedSmartViewIdRef.current
    }

    if (
      latestHasExperimentTableFeatureRef.current ||
      overrides?.presentation !== undefined ||
      overrides?.tableScrollLeft !== undefined ||
      overrides?.showCommonColumns !== undefined ||
      overrides?.visibleColumnKeys !== undefined
    ) {
      base.presentation = overrides?.presentation ?? latestPresentationRef.current
      base.tableScrollLeft = overrides?.tableScrollLeft ?? tableScrollLeftRef.current
      base.showCommonColumns = overrides?.showCommonColumns ?? latestShowCommonColumnsRef.current
      const effectiveCols =
        overrides !== undefined && Object.prototype.hasOwnProperty.call(overrides, 'visibleColumnKeys')
          ? overrides.visibleColumnKeys === null
            ? undefined
            : overrides.visibleColumnKeys
          : (latestVisibleColumnKeysRef.current ?? undefined)
      if (effectiveCols !== undefined) {
        base.visibleColumnKeys = effectiveCols
      }
    }

    return base
  }

  function getFallbackFocusTarget(): HTMLElement | null {
    const candidates: (HTMLElement | null)[] = [
      allRecordsBtnRef.current,
      searchInputRef.current,
      mainHeadingRef.current,
    ]
    for (const el of candidates) {
      if (isFocusableVisible(el)) {
        return el
      }
    }
    return null
  }

  function isSameActiveScope(epoch: number, identity: string): boolean {
    return (
      mountedRef.current &&
      scopeEpochRef.current === epoch &&
      Object.is(activeIdentityRef.current, identity)
    )
  }

  function handleSelectFolder(folderId: string | null) {
    pendingSemiControlledTargetRef.current = null
    pendingDepartureViewAllRef.current = null
    const hadSmartView = effectiveSelectedSmartViewId !== null
    const scopeChanged = hadSmartView || !Object.is(effectiveSelectedFolderId, folderId)
    const nextScopeKey = folderId !== null ? `folder:${folderId}` : 'all'
    const folderChangeNeedsHost =
      controlledSelectedFolderId !== undefined &&
      !Object.is(controlledSelectedFolderId, folderId)
    const smartViewClearNeedsHost =
      hadSmartView && controlledSelectedSmartViewId !== undefined
    const canApplyLocalScope = !folderChangeNeedsHost && !smartViewClearNeedsHost

    if (
      !canApplyLocalScope &&
      controlledSelectedFolderId === undefined &&
      smartViewClearNeedsHost &&
      !folderChangeNeedsHost
    ) {
      const token = { kind: 'folder' as const, id: folderId, identity: libraryIdentity }
      pendingSemiControlledTargetRef.current = token
      queueMicrotask(() => {
        if (pendingSemiControlledTargetRef.current === token) {
          pendingSemiControlledTargetRef.current = null
        }
      })
    }

    if (canApplyLocalScope) {
      if (controlledSelectedFolderId === undefined) {
        setInternalSelectedFolderId(folderId)
        latestSelectedFolderIdRef.current = folderId
      }
      if (controlledSelectedSmartViewId === undefined) {
        setInternalSelectedSmartViewId(null)
        latestSelectedSmartViewIdRef.current = null
        if (hadSmartView) {
          prevSyncedResolvedSmartViewIdRef.current = null
          smartViewSelectionEpochRef.current += 1
          activeViewMutationOpRef.current = null
          activeSmartViewIdRef.current = null
          activeSmartViewVersionRef.current = null
          setSmartViewBusy(false)
          setNewRecordDialogOpen(false)
          setNewRecordDialogBaseline(null)
          setNewRecordDialogError(null)
        }
      }
      if (scopeChanged) {
        prevSyncedRequestedScopeKeyRef.current = nextScopeKey
        scrollTopRef.current = 0
        tableScrollLeftRef.current = 0
        pendingScrollRestoreRef.current = null
        if (listContainerRef.current) {
          listContainerRef.current.scrollTop = 0
        }
        setRestoredTableScrollLeft(0)
        setRestoredTableScrollTop(0)
        setTableRestoreEpoch((prev) => prev + 1)
        if (hasExperimentTableFeature) {
          setShowCommonColumns(false)
          setVisibleColumnKeys(null)
          latestShowCommonColumnsRef.current = false
          latestVisibleColumnKeysRef.current = null
        }
      }
      setAutoDepartureNotice(null)
      setInlineError(null)
      setSmartViewError(null)
    }
    const nextState = buildReturnState({
      selectedFolderId: folderId,
      ...(scopeChanged ? { scrollTop: 0 } : {}),
      ...(hasSmartViewFeature ? { selectedSmartViewId: null } : {}),
      ...(scopeChanged && hasExperimentTableFeature
        ? {
            tableScrollLeft: 0,
            showCommonColumns: false,
            visibleColumnKeys: null,
          }
        : {}),
    })
    if (hadSmartView) {
      onSelectSmartView?.(null, nextState)
    }
    onSelectFolder?.(folderId, nextState)
    if (canApplyLocalScope) {
      onReturnStateChange?.(nextState)
    }
  }

  function handleSelectSmartView(viewId: string | null) {
    pendingSemiControlledTargetRef.current = null
    pendingDepartureViewAllRef.current = null
    const targetView =
      viewId !== null ? activeSmartViews.find((v) => v.id === viewId) ?? null : null
    const nextViewId = targetView ? targetView.id : null
    const hadFolder = effectiveSelectedFolderId !== null
    const scopeChanged =
      !Object.is(effectiveSelectedSmartViewId, nextViewId) ||
      (targetView !== null && hadFolder)
    const smartViewChangeNeedsHost =
      controlledSelectedSmartViewId !== undefined &&
      !Object.is(controlledSelectedSmartViewId, nextViewId)
    const folderClearNeedsHost =
      targetView !== null &&
      hadFolder &&
      controlledSelectedFolderId !== undefined &&
      controlledSelectedFolderId !== null
    const canApplyLocalScope = !smartViewChangeNeedsHost && !folderClearNeedsHost

    if (
      !canApplyLocalScope &&
      controlledSelectedSmartViewId === undefined &&
      folderClearNeedsHost &&
      !smartViewChangeNeedsHost
    ) {
      const token = { kind: 'smart_view' as const, id: nextViewId, identity: libraryIdentity }
      pendingSemiControlledTargetRef.current = token
      queueMicrotask(() => {
        if (pendingSemiControlledTargetRef.current === token) {
          pendingSemiControlledTargetRef.current = null
        }
      })
    }

    if (canApplyLocalScope) {
      if (controlledSelectedSmartViewId === undefined) {
        setInternalSelectedSmartViewId(nextViewId)
        latestSelectedSmartViewIdRef.current = nextViewId
        if (!Object.is(effectiveSelectedSmartViewId, nextViewId)) {
          prevSyncedResolvedSmartViewIdRef.current = nextViewId
          smartViewSelectionEpochRef.current += 1
          activeViewMutationOpRef.current = null
          activeSmartViewIdRef.current = nextViewId
          activeSmartViewVersionRef.current = targetView?.version ?? null
          setSmartViewBusy(false)
          setNewRecordDialogOpen(false)
          setNewRecordDialogBaseline(null)
          setNewRecordDialogError(null)
        }
      }
      if (controlledSelectedFolderId === undefined && targetView !== null) {
        setInternalSelectedFolderId(null)
        latestSelectedFolderIdRef.current = null
      }
      if (scopeChanged) {
        const nextScopeKey =
          nextViewId !== null
            ? `sv:${nextViewId}`
            : effectiveSelectedFolderId !== null
              ? `folder:${effectiveSelectedFolderId}`
              : 'all'
        prevSyncedRequestedScopeKeyRef.current = nextScopeKey
      }
      setAutoDepartureNotice(null)
      setInlineError(null)
      setSmartViewError(null)
    }

    let nextPresentation = presentation
    let nextShowCommon = showCommonColumns
    let nextVisibleCols: readonly string[] | null = visibleColumnKeys
    if (scopeChanged) {
      if (targetView) {
        nextShowCommon = targetView.showCommonColumns ?? false
        nextVisibleCols = targetView.visibleColumnKeys ?? null
        if (targetView.defaultPresentation) {
          nextPresentation = targetView.defaultPresentation
        } else if (!userToggledPresentation) {
          nextPresentation = isNarrowViewport() ? 'cards' : 'table'
        }
      } else {
        nextShowCommon = false
        nextVisibleCols = null
      }
      if (canApplyLocalScope) {
        if (nextPresentation !== presentation) {
          setPresentation(nextPresentation)
          latestPresentationRef.current = nextPresentation
        }
        setShowCommonColumns(nextShowCommon)
        setVisibleColumnKeys(nextVisibleCols)
        latestShowCommonColumnsRef.current = nextShowCommon
        latestVisibleColumnKeysRef.current = nextVisibleCols
        tableScrollLeftRef.current = 0
        scrollTopRef.current = 0
        pendingScrollRestoreRef.current = null
        if (listContainerRef.current) {
          listContainerRef.current.scrollTop = 0
        }
        setRestoredTableScrollLeft(0)
        setRestoredTableScrollTop(0)
        setTableRestoreEpoch((prev) => prev + 1)
      }
    }

    const nextState = buildReturnState({
      selectedFolderId: targetView ? null : effectiveSelectedFolderId,
      selectedSmartViewId: nextViewId,
      ...(scopeChanged ? { scrollTop: 0 } : {}),
      ...(scopeChanged && (showPresentationControls || hasExperimentTableFeature || targetView !== null)
        ? {
            presentation: nextPresentation,
            tableScrollLeft: 0,
            showCommonColumns: nextShowCommon,
            visibleColumnKeys: nextVisibleCols,
          }
        : {}),
    })
    if (hadFolder && targetView !== null) {
      onSelectFolder?.(null, nextState)
    }
    onSelectSmartView?.(nextViewId, nextState)
    if (canApplyLocalScope) {
      onReturnStateChange?.(nextState)
    }
  }

  async function handleTogglePinSmartView(view: SmartViewItem) {
    if (
      !onTogglePinSmartView ||
      disabled ||
      activePinOpRef.current !== null ||
      activeViewMutationOpRef.current?.viewId === view.id
    ) {
      return
    }
    if (!isValidSmartViewTarget(view)) {
      setSmartViewError(SMART_VIEW_ERROR_MESSAGES.INVALID_INPUT)
      return
    }
    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    const viewSelectionEpoch = smartViewSelectionEpochRef.current
    const opToken = ++smartViewOpTokenRef.current
    const nextPinned = !view.pinned
    const baselineConditions = cloneSmartViewConditions(view.conditions)
    const baselineConditionIds = baselineConditions.map((c) => c.id)
    const baselineVisibleCols =
      view.visibleColumnKeys !== undefined ? [...view.visibleColumnKeys] : undefined
    const baselineShowCommon = Boolean(view.showCommonColumns)

    // Pin owns ONLY activePinOpRef / pinBusySmartViewId — it NEVER writes or clears activeViewMutationOpRef / smartViewBusy.
    activePinOpRef.current = {
      token: opToken,
      viewId: view.id,
      scopeEpoch: epoch,
      viewSelectionEpoch,
      identity,
    }
    setPinBusySmartViewId(view.id)
    setSmartViewError(null)
    setInlineError(null)

    const isCurrentPinOp = () =>
      isSameActiveScope(epoch, identity) && activePinOpRef.current?.token === opToken
    const isSameViewSelection = () =>
      smartViewSelectionEpochRef.current === viewSelectionEpoch

    try {
      const result = await onTogglePinSmartView(view.id, nextPinned, view.version)
      if (!isCurrentPinOp()) return
      const receipt = validateSmartViewMutationReceipt(
        {
          action: 'pin',
          id: view.id,
          baseVersion: view.version,
          pinned: nextPinned,
        },
        result,
        {
          label: view.label,
          conditionIds: baselineConditionIds,
          conditions: baselineConditions,
          visibleColumnKeys: baselineVisibleCols,
          showCommonColumns: baselineShowCommon,
        },
      )
      if (!receipt.ok) {
        if (isSameViewSelection()) {
          setSmartViewError(receipt.message)
        }
        return
      }
      if (isSameViewSelection()) {
        announce(
          nextPinned
            ? `已将智能视图「${view.label}」固定到首页入口。`
            : `已取消固定智能视图「${view.label}」。`,
        )
      }
    } catch (error) {
      if (!isCurrentPinOp()) return
      if (isSameViewSelection()) {
        setSmartViewError(mapSmartViewError(error).message)
      }
    } finally {
      if (isCurrentPinOp()) {
        activePinOpRef.current = null
        setPinBusySmartViewId(null)
      }
    }
  }

  async function handleRemoveSmartViewCondition(
    view: SmartViewItem,
    condition: SmartViewCondition,
  ) {
    if (
      !onRemoveSmartViewCondition ||
      disabled ||
      activeViewMutationOpRef.current !== null ||
      activePinOpRef.current?.viewId === view.id
    ) {
      return
    }
    if (!isValidSmartViewTarget(view)) {
      setSmartViewError(SMART_VIEW_ERROR_MESSAGES.INVALID_INPUT)
      return
    }
    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    const viewSelectionEpoch = smartViewSelectionEpochRef.current
    const opToken = ++smartViewOpTokenRef.current
    const targetViewId = view.id
    const targetViewVersion = view.version
    const baselineConditions = cloneSmartViewConditions(view.conditions)
    const baselineConditionIds = baselineConditions.map((c) => c.id)
    const baselinePinned = Boolean(view.pinned)
    const baselineVisibleCols =
      view.visibleColumnKeys !== undefined ? [...view.visibleColumnKeys] : undefined
    const baselineShowCommon = Boolean(view.showCommonColumns)
    const removableIds = view.conditions
      .filter((c) => c.removable !== false)
      .map((c) => c.id)
    const removedIdx = removableIds.indexOf(condition.id)
    const nextFocusCandidates: string[] = []
    if (removedIdx >= 0) {
      for (let i = removedIdx + 1; i < removableIds.length; i += 1) {
        nextFocusCandidates.push(removableIds[i]!)
      }
      for (let i = removedIdx - 1; i >= 0; i -= 1) {
        nextFocusCandidates.push(removableIds[i]!)
      }
    }

    activeViewMutationOpRef.current = {
      token: opToken,
      kind: 'remove_condition',
      viewId: targetViewId,
      viewVersion: targetViewVersion,
      scopeEpoch: epoch,
      viewSelectionEpoch,
      identity,
    }
    setSmartViewBusy(true)
    setSmartViewError(null)
    setInlineError(null)

    const isCurrentMutationOp = () =>
      isSameActiveScope(epoch, identity) &&
      activeViewMutationOpRef.current?.token === opToken &&
      smartViewSelectionEpochRef.current === viewSelectionEpoch &&
      activeSmartViewIdRef.current === targetViewId

    try {
      const result = await onRemoveSmartViewCondition(view.id, condition.id, view.version)
      const currentVer = activeSmartViewVersionRef.current
      if (
        !isCurrentMutationOp() ||
        (currentVer !== targetViewVersion && currentVer !== targetViewVersion + 1)
      ) {
        return
      }
      const receipt = validateSmartViewMutationReceipt(
        {
          action: 'remove_condition',
          id: view.id,
          baseVersion: view.version,
          conditionId: condition.id,
        },
        result,
        {
          label: view.label,
          conditionIds: baselineConditionIds,
          conditions: baselineConditions,
          pinned: baselinePinned,
          visibleColumnKeys: baselineVisibleCols,
          showCommonColumns: baselineShowCommon,
        },
      )
      if (!receipt.ok) {
        setSmartViewError(receipt.message)
        return
      }
      pendingConditionFocusIdsRef.current = nextFocusCandidates
      setConditionFocusSeq((seq) => seq + 1)
      announce(`已从智能视图「${view.label}」移除条件「${condition.label}」。`)
    } catch (error) {
      if (!isCurrentMutationOp()) return
      setSmartViewError(mapSmartViewError(error).message)
    } finally {
      if (isSameActiveScope(epoch, identity) && activeViewMutationOpRef.current?.token === opToken) {
        activeViewMutationOpRef.current = null
        setSmartViewBusy(false)
      }
    }
  }

  async function applyColumnSelection(
    nextVisibleKeys: readonly string[] | null,
    nextShowCommon: boolean,
    explicitCommandKeys?: readonly string[],
  ) {
    if (activeSmartView && onUpdateSmartViewColumns) {
      if (
        disabled ||
        activeViewMutationOpRef.current !== null ||
        activePinOpRef.current?.viewId === activeSmartView.id
      ) {
        return
      }
      if (!isValidSmartViewTarget(activeSmartView)) {
        setSmartViewError(SMART_VIEW_ERROR_MESSAGES.INVALID_INPUT)
        return
      }
      const epoch = scopeEpochRef.current
      const identity = activeIdentityRef.current
      const viewSelectionEpoch = smartViewSelectionEpochRef.current
      const opToken = ++smartViewOpTokenRef.current
      const targetViewId = activeSmartView.id
      const targetViewVersion = activeSmartView.version
      const cmdKeys =
        explicitCommandKeys ??
        nextVisibleKeys ??
        (classifiedColumnsForScope
          ? [
              ...classifiedColumnsForScope.differenceColumns.map((c) => c.key),
              ...(nextShowCommon
                ? classifiedColumnsForScope.commonColumns.map((c) => c.key)
                : classifiedColumnsForScope.commonColumns
                    .filter((c) => c.alwaysVisible === true)
                    .map((c) => c.key)),
            ]
          : [])
      // Snapshot immutable copy so in-place callback mutation cannot bypass receipt validation or corrupt UI state.
      const expectedKeys = [...cmdKeys]
      const baselineConditions = cloneSmartViewConditions(activeSmartView.conditions)
      const baselineConditionIds = baselineConditions.map((c) => c.id)
      const baselinePinned = Boolean(activeSmartView.pinned)
      activeViewMutationOpRef.current = {
        token: opToken,
        kind: 'update_columns',
        viewId: targetViewId,
        viewVersion: targetViewVersion,
        scopeEpoch: epoch,
        viewSelectionEpoch,
        identity,
      }
      setSmartViewBusy(true)
      setSmartViewError(null)

      const isCurrentColumnOp = () =>
        isSameActiveScope(epoch, identity) &&
        activeViewMutationOpRef.current?.token === opToken &&
        smartViewSelectionEpochRef.current === viewSelectionEpoch &&
        activeSmartViewIdRef.current === targetViewId

      try {
        const result = await onUpdateSmartViewColumns(
          activeSmartView.id,
          [...expectedKeys],
          nextShowCommon,
          activeSmartView.version,
        )
        const currentVer = activeSmartViewVersionRef.current
        if (
          !isCurrentColumnOp() ||
          (currentVer !== targetViewVersion && currentVer !== targetViewVersion + 1)
        ) {
          return
        }
        const receipt = validateSmartViewMutationReceipt(
          {
            action: 'update_columns',
            id: activeSmartView.id,
            baseVersion: activeSmartView.version,
            visibleColumnKeys: expectedKeys,
            showCommonColumns: nextShowCommon,
          },
          result,
          {
            label: activeSmartView.label,
            conditionIds: baselineConditionIds,
            conditions: baselineConditions,
            pinned: baselinePinned,
          },
        )
        if (!receipt.ok) {
          setSmartViewError(receipt.message)
          return
        }
        const nextStateKeys = nextVisibleKeys === null ? null : [...expectedKeys]
        setVisibleColumnKeys(nextStateKeys)
        setShowCommonColumns(nextShowCommon)
        latestVisibleColumnKeysRef.current = nextStateKeys
        latestShowCommonColumnsRef.current = nextShowCommon
        onReturnStateChange?.(
          buildReturnState({
            showCommonColumns: nextShowCommon,
            visibleColumnKeys: nextStateKeys,
          }),
        )
      } catch (error) {
        if (!isCurrentColumnOp()) return
        setSmartViewError(mapSmartViewError(error).message)
      } finally {
        if (
          isSameActiveScope(epoch, identity) &&
          activeViewMutationOpRef.current?.token === opToken
        ) {
          activeViewMutationOpRef.current = null
          setSmartViewBusy(false)
        }
      }
      return
    }

    const clonedKeys = nextVisibleKeys === null ? null : [...nextVisibleKeys]
    setVisibleColumnKeys(clonedKeys)
    setShowCommonColumns(nextShowCommon)
    latestVisibleColumnKeysRef.current = clonedKeys
    latestShowCommonColumnsRef.current = nextShowCommon
    onReturnStateChange?.(
      buildReturnState({
        showCommonColumns: nextShowCommon,
        visibleColumnKeys: clonedKeys,
      }),
    )
  }

  function handleToggleShowCommonColumns(
    nextShowCommon: boolean,
    nextVisibleKeys: readonly string[],
  ) {
    const nextStateKeys = visibleColumnKeys === null ? null : [...nextVisibleKeys]
    void applyColumnSelection(nextStateKeys, nextShowCommon, [...nextVisibleKeys])
  }

  function handleChangeVisibleColumns(
    nextVisibleKeys: readonly string[] | null,
    nextShowCommon: boolean,
  ) {
    void applyColumnSelection(nextVisibleKeys === null ? null : [...nextVisibleKeys], nextShowCommon)
  }

  function handleSetPresentation(nextPresentation: SmartViewPresentation) {
    setUserToggledPresentation(true)
    if (nextPresentation === 'table') {
      setRestoredTableScrollLeft(tableScrollLeftRef.current)
      setRestoredTableScrollTop(scrollTopRef.current)
      setTableRestoreEpoch((prev) => prev + 1)
    } else if (nextPresentation === 'cards') {
      pendingScrollRestoreRef.current = scrollTopRef.current
    }
    setPresentation(nextPresentation)
    latestPresentationRef.current = nextPresentation
    const nextState = buildReturnState({ presentation: nextPresentation })
    onReturnStateChange?.(nextState)
  }

  function handleTableScrollLeftChange(nextLeft: number) {
    tableScrollLeftRef.current = nextLeft
  }

  function handleTableScrollTopChange(nextTop: number) {
    scrollTopRef.current = nextTop
  }

  function handleOpenNewRecordFromSmartView(trigger: HTMLButtonElement) {
    if (
      !activeSmartView ||
      !onCreateRecordFromSmartView ||
      disabled ||
      activeViewMutationOpRef.current !== null ||
      activePinOpRef.current?.viewId === activeSmartView.id
    ) {
      return
    }
    if (!isValidSmartViewTarget(activeSmartView)) {
      setSmartViewError(SMART_VIEW_ERROR_MESSAGES.INVALID_INPUT)
      return
    }
    const preview = buildNewRecordAttributionPreview(activeSmartView, activeFolders)
    const suggestedFolderItems = preview.suggestedAttributions.filter(
      (item): item is Extract<typeof item, { kind: 'folder' }> => item.kind === 'folder',
    )
    const suggestedFoldersBaseline: SuggestedFolderBaseline[] = []
    for (const item of suggestedFolderItems) {
      const liveFolder = activeFolders.find((entry) => entry.id === item.folderId)
      if (liveFolder) {
        suggestedFoldersBaseline.push({
          id: liveFolder.id,
          version: liveFolder.version,
          label: liveFolder.label,
          kind: liveFolder.kind,
        })
      }
    }
    const suggestedKindItem = preview.suggestedAttributions.find(
      (item): item is Extract<typeof item, { kind: 'record_kind' }> => item.kind === 'record_kind',
    )

    setNewRecordDialogBaseline({
      viewId: activeSmartView.id,
      viewVersion: activeSmartView.version,
      viewLabel: activeSmartView.label,
      suggestedFolders: suggestedFoldersBaseline,
      suggestedRecordKind: suggestedKindItem?.recordKind ?? null,
    })
    setSelectedAttributionFolderIds(suggestedFoldersBaseline.map((entry) => entry.id))
    setIncludeSuggestedRecordKind(true)
    setNewRecordDialogError(null)
    setNewRecordDialogReturnFocusEl(trigger)
    setNewRecordDialogOpen(true)
  }

  function handleCloseNewRecordFromSmartView() {
    if (activeViewMutationOpRef.current !== null) return
    setNewRecordDialogOpen(false)
    setNewRecordDialogBaseline(null)
    setNewRecordDialogError(null)
  }

  async function handleConfirmCreateFromSmartView() {
    if (
      !activeSmartView ||
      !onCreateRecordFromSmartView ||
      disabled ||
      activeViewMutationOpRef.current !== null ||
      activePinOpRef.current?.viewId === activeSmartView.id
    ) {
      return
    }
    if (newRecordStaleReason !== null || !newRecordDialogBaseline) {
      setNewRecordDialogError(
        newRecordStaleReason ?? '智能视图确认基线已失效，已阻断新建；请关闭弹窗后重新核对。',
      )
      return
    }
    if (!isValidSmartViewTarget(activeSmartView)) {
      setNewRecordDialogError(SMART_VIEW_ERROR_MESSAGES.INVALID_INPUT)
      return
    }
    const preview = buildNewRecordAttributionPreview(activeSmartView, activeFolders)
    const allowedSuggestedFolderIds = new Set(
      preview.suggestedAttributions
        .filter((item): item is Extract<typeof item, { kind: 'folder' }> => item.kind === 'folder')
        .map((item) => item.folderId),
    )
    const intersectedFolderIds = selectedAttributionFolderIds.filter((id) =>
      allowedSuggestedFolderIds.has(id),
    )
    const suggestedKindItem = preview.suggestedAttributions.find(
      (item): item is Extract<typeof item, { kind: 'record_kind' }> => item.kind === 'record_kind',
    )
    const command = buildCreateRecordFromSmartViewCommand(
      activeSmartView,
      intersectedFolderIds,
      activeFolders,
      includeSuggestedRecordKind && suggestedKindItem ? suggestedKindItem.recordKind : undefined,
    )

    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    const viewSelectionEpoch = smartViewSelectionEpochRef.current
    const opToken = ++smartViewOpTokenRef.current
    const targetViewId = activeSmartView.id
    const targetViewVersion = activeSmartView.version
    const targetViewLabel = activeSmartView.label

    activeViewMutationOpRef.current = {
      token: opToken,
      kind: 'create_record',
      viewId: targetViewId,
      viewVersion: targetViewVersion,
      scopeEpoch: epoch,
      viewSelectionEpoch,
      identity,
    }
    setSmartViewBusy(true)
    setNewRecordDialogError(null)

    const isCurrentCreateOp = () =>
      isSameActiveScope(epoch, identity) &&
      activeViewMutationOpRef.current?.token === opToken &&
      smartViewSelectionEpochRef.current === viewSelectionEpoch &&
      activeSmartViewIdRef.current === targetViewId

    try {
      await onCreateRecordFromSmartView(command)
      if (!isCurrentCreateOp()) return
      setNewRecordDialogOpen(false)
      setNewRecordDialogBaseline(null)
      setNewRecordDialogError(null)
      announce(
        `已基于智能视图「${targetViewLabel}」发起新建记录（仅带入已勾选归属，未继承任何结果阈值）。`,
      )
    } catch (error) {
      if (!isCurrentCreateOp()) return
      setNewRecordDialogError(mapSmartViewError(error).message)
    } finally {
      if (isSameActiveScope(epoch, identity) && activeViewMutationOpRef.current?.token === opToken) {
        activeViewMutationOpRef.current = null
        setSmartViewBusy(false)
      }
    }
  }

  function handleDepartureOpenRecord(
    notice: SmartViewDepartureNotice,
    trigger: HTMLButtonElement,
  ) {
    pendingDepartureViewAllRef.current = null
    setSelectedRecordId(notice.recordId)
    latestSelectedRecordIdRef.current = notice.recordId
    const nextState = buildReturnState({ selectedRecordId: notice.recordId })
    onReturnStateChange?.(nextState)
    onOpenRecord?.(notice.recordId, nextState, trigger)
  }

  function handleDepartureViewAll(notice: SmartViewDepartureNotice) {
    pendingSemiControlledTargetRef.current = null
    pendingDepartureViewAllRef.current = null
    const smartViewClearNeedsHost =
      controlledSelectedSmartViewId !== undefined &&
      controlledSelectedSmartViewId !== null
    const folderClearNeedsHost =
      controlledSelectedFolderId !== undefined &&
      controlledSelectedFolderId !== null
    const canApplyLocalScope = !smartViewClearNeedsHost && !folderClearNeedsHost
    const displayName = notice.recordCode
      ? `${notice.recordCode} · ${notice.recordTitle}`
      : notice.recordTitle

    if (!canApplyLocalScope) {
      pendingDepartureViewAllRef.current = {
        recordId: notice.recordId,
        displayName,
        candidateDepartureKey,
        identity: libraryIdentity,
      }
      if (controlledSelectedFolderId === undefined && smartViewClearNeedsHost) {
        const token = { kind: 'folder' as const, id: null, identity: libraryIdentity }
        pendingSemiControlledTargetRef.current = token
        queueMicrotask(() => {
          if (pendingSemiControlledTargetRef.current === token) {
            pendingSemiControlledTargetRef.current = null
          }
        })
      } else if (controlledSelectedSmartViewId === undefined && folderClearNeedsHost) {
        const token = { kind: 'smart_view' as const, id: null, identity: libraryIdentity }
        pendingSemiControlledTargetRef.current = token
        queueMicrotask(() => {
          if (pendingSemiControlledTargetRef.current === token) {
            pendingSemiControlledTargetRef.current = null
          }
        })
      }
    }

    if (canApplyLocalScope) {
      if (controlledSelectedSmartViewId === undefined) {
        setInternalSelectedSmartViewId(null)
        latestSelectedSmartViewIdRef.current = null
        prevSyncedResolvedSmartViewIdRef.current = null
        prevSyncedRequestedScopeKeyRef.current = 'all'
        smartViewSelectionEpochRef.current += 1
        activeViewMutationOpRef.current = null
        activeSmartViewIdRef.current = null
        activeSmartViewVersionRef.current = null
        setSmartViewBusy(false)
        setNewRecordDialogOpen(false)
        setNewRecordDialogBaseline(null)
        setNewRecordDialogError(null)
      }
      if (controlledSelectedFolderId === undefined) {
        setInternalSelectedFolderId(null)
        latestSelectedFolderIdRef.current = null
        prevSyncedRequestedScopeKeyRef.current = 'all'
      }
      setSearchText('')
      latestSearchTextRef.current = ''
      setKindFilter('all')
      latestKindFilterRef.current = 'all'
      setSelectedRecordId(notice.recordId)
      latestSelectedRecordIdRef.current = notice.recordId
      setAutoDepartureNotice(null)
      scrollTopRef.current = 0
      tableScrollLeftRef.current = 0
      pendingScrollRestoreRef.current = null
      if (listContainerRef.current) {
        listContainerRef.current.scrollTop = 0
      }
      setRestoredTableScrollLeft(0)
      setRestoredTableScrollTop(0)
      setTableRestoreEpoch((prev) => prev + 1)
      setShowCommonColumns(false)
      setVisibleColumnKeys(null)
      latestShowCommonColumnsRef.current = false
      latestVisibleColumnKeysRef.current = null
      if (candidateDepartureKey) {
        setDismissedDepartureKey(candidateDepartureKey)
      }
      onDismissDepartureNotice?.()
    }

    const nextState = buildReturnState({
      selectedFolderId: null,
      selectedSmartViewId: null,
      searchText: '',
      kindFilter: 'all',
      selectedRecordId: notice.recordId,
      scrollTop: 0,
      ...(hasExperimentTableFeature
        ? {
            tableScrollLeft: 0,
            showCommonColumns: false,
            visibleColumnKeys: null,
          }
        : {}),
    })
    onSelectSmartView?.(null, nextState)
    onSelectFolder?.(null, nextState)
    if (canApplyLocalScope) {
      onReturnStateChange?.(nextState)
      announce(`已切换到全部记录并定位「${displayName}」。`)
      pendingRecordFocusIdRef.current = notice.recordId
      setRecordFocusSeq((seq) => seq + 1)
    }
  }

  function handleDismissDeparture() {
    pendingDepartureViewAllRef.current = null
    if (candidateDepartureKey) {
      setDismissedDepartureKey(candidateDepartureKey)
    }
    setAutoDepartureNotice(null)
    onDismissDepartureNotice?.()
    if (isFocusableVisible(mainHeadingRef.current)) {
      mainHeadingRef.current.focus()
    } else {
      getFallbackFocusTarget()?.focus()
    }
  }

  function handleSearchChange(nextSearch: string) {
    setSearchText(nextSearch)
    latestSearchTextRef.current = nextSearch
    const nextState = buildReturnState({ searchText: nextSearch })
    onReturnStateChange?.(nextState)
  }

  function handleKindFilterChange(nextKind: RecordKindFilter) {
    setKindFilter(nextKind)
    latestKindFilterRef.current = nextKind
    const nextState = buildReturnState({ kindFilter: nextKind })
    onReturnStateChange?.(nextState)
  }

  function handleResetFilters() {
    setSearchText('')
    latestSearchTextRef.current = ''
    setKindFilter('all')
    latestKindFilterRef.current = 'all'
    const nextState = buildReturnState({ searchText: '', kindFilter: 'all' })
    onReturnStateChange?.(nextState)
  }

  function handleOpenRecord(record: LibraryRecordItem, trigger: HTMLButtonElement) {
    setSelectedRecordId(record.id)
    latestSelectedRecordIdRef.current = record.id
    const nextState = buildReturnState({ selectedRecordId: record.id })
    onReturnStateChange?.(nextState)
    onOpenRecord?.(record.id, nextState, trigger)
  }

  function handleOpenCreateForm() {
    if (!canCreateFolder) return
    setCreateFormOpen((prev) => {
      const next = !prev
      if (!next) {
        setCreateLabel('')
        setCreateLabelError(null)
      }
      return next
    })
  }

  function handleCancelCreateForm() {
    if (submittingRef.current) return
    setCreateFormOpen(false)
    setCreateLabel('')
    setCreateLabelError(null)
    if (isFocusableVisible(createToggleBtnRef.current)) {
      createToggleBtnRef.current.focus()
    } else {
      getFallbackFocusTarget()?.focus()
    }
  }

  function handleCreateCompositionStart(_event: CompositionEvent<HTMLInputElement>) {
    imeComposingRef.current = true
  }

  function handleCreateCompositionEnd(event: CompositionEvent<HTMLInputElement>) {
    imeComposingRef.current = false
    lastCompositionEndAtRef.current = event.timeStamp
  }

  function handleCreateKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      if (!submittingRef.current) {
        event.preventDefault()
        handleCancelCreateForm()
      }
      return
    }
    if (
      event.key === 'Enter' &&
      (imeComposingRef.current ||
        isImeProtectedKeyEvent(
          {
            key: event.key,
            isComposing: event.nativeEvent.isComposing,
            keyCode: event.keyCode,
            timeStamp: event.timeStamp,
          },
          lastCompositionEndAtRef.current,
        ))
    ) {
      event.preventDefault()
    }
  }

  async function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canCreateFolder || !onCreateFolder || submittingRef.current) return

    const built = buildCreateFolderCommand(createKind, createLabel)
    if (!built.ok) {
      setCreateLabelError(built.message)
      createLabelInputRef.current?.focus()
      return
    }

    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    const existingFolderIdsSnapshot = new Set<string>([
      ...folders.map((entry) => entry.id),
      ...records.flatMap((record) => record.folderIds),
      ...recentLocations
        .filter((item) => item.kind === 'folder')
        .map((item) => item.id),
      ...(typeof controlledSelectedFolderId === 'string' ? [controlledSelectedFolderId] : []),
    ])
    const expectedCommand = cloneFolderCommand(built.command)
    const callbackCommand = cloneFolderCommand(built.command)
    submittingRef.current = true
    setSubmitting(true)
    setCreateLabelError(null)
    setInlineError(null)

    try {
      const result = await onCreateFolder(callbackCommand)
      if (!isSameActiveScope(epoch, identity)) return
      const receiptCheck = validateFolderMutationResult(expectedCommand, result, {
        existingFolderIds: existingFolderIdsSnapshot,
      })
      if (!receiptCheck.ok) {
        setCreateLabelError(receiptCheck.message)
        setPendingCreateFocus('input')
        return
      }
      if (receiptCheck.folder !== null) {
        const createdFolder = receiptCheck.folder
        const createdIdLower = createdFolder.id.toLowerCase()
        const referencedByLiveRecord = latestRecordsRef.current.some((rec) =>
          rec.folderIds.some((fid) => fid.toLowerCase() === createdIdLower),
        )
        const liveMatches = latestFoldersRef.current.filter(
          (entry) => entry.id.toLowerCase() === createdIdLower,
        )
        const liveContradicts =
          referencedByLiveRecord ||
          liveMatches.length > 1 ||
          (liveMatches.length === 1 &&
            (liveMatches[0]!.kind !== createdFolder.kind ||
              liveMatches[0]!.label !== createdFolder.label ||
              liveMatches[0]!.version !== 1 ||
              liveMatches[0]!.removed !== false ||
              liveMatches[0]!.recordIds.length !== 0))
        if (liveContradicts) {
          setCreateLabelError(LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT)
          setPendingCreateFocus('input')
          return
        }
      }
      const createdLabel = expectedCommand.action === 'create' ? expectedCommand.label : ''
      const createdKind = expectedCommand.action === 'create' ? expectedCommand.kind : createKind
      setCreateLabel('')
      setCreateLabelError(null)
      setCreateFormOpen(false)
      announce(`已创建${FOLDER_KIND_LABELS[createdKind]}「${createdLabel}」。`)
      setPendingCreateFocus('toggle')
    } catch (error) {
      if (!isSameActiveScope(epoch, identity)) return
      const mapped = mapLibraryError(error)
      setCreateLabelError(mapped.message)
      setPendingCreateFocus('input')
    } finally {
      if (isSameActiveScope(epoch, identity)) {
        submittingRef.current = false
        setSubmitting(false)
      }
    }
  }

  function handleOpenUnlinkDialog(
    folder: LibraryFolderItem,
    record: LibraryRecordItem,
    trigger: HTMLButtonElement,
  ) {
    if (!canUnlinkRecord || submittingRef.current) return
    if (folder.removed || !folder.recordIds.includes(record.id)) return
    const remainingFolders = getRemainingFoldersAfterUnlink(
      record.id,
      folder.id,
      activeFolders,
    ).map((entry) => ({
      id: entry.id,
      label: entry.label,
      kind: entry.kind,
    }))
    setDialogReturnFocusEl(trigger)
    setDialogError(null)
    setActiveDialog({
      kind: 'unlink',
      folderId: folder.id,
      folderLabel: folder.label,
      folderKind: folder.kind,
      folderVersion: folder.version,
      folderRecordIds: [...folder.recordIds],
      recordId: record.id,
      recordLabel: formatRecordDisplayName(record),
      recordCode: record.code,
      remainingFolders,
    })
  }

  function handleOpenRemoveDialog(folder: LibraryFolderItem, trigger: HTMLButtonElement) {
    if (!canRemoveFolder || submittingRef.current) return
    if (folder.removed) return
    const initialOtherFolderIds = new Map<string, readonly string[]>()
    for (const rid of folder.recordIds) {
      initialOtherFolderIds.set(
        rid,
        getRemainingFoldersAfterUnlink(rid, folder.id, activeFolders).map((entry) => entry.id),
      )
    }
    setDialogReturnFocusEl(trigger)
    setDialogError(null)
    setActiveDialog({
      kind: 'remove',
      folderId: folder.id,
      folderLabel: folder.label,
      folderKind: folder.kind,
      folderVersion: folder.version,
      folderRecordIds: [...folder.recordIds],
      initialOtherFolderIds,
    })
  }

  function handleOpenLinkDialog(record: LibraryRecordItem, trigger: HTMLButtonElement) {
    if (!canLinkRecords || submittingRef.current) return
    const targets = getAvailableLinkTargetFolders(record.id, activeFolders)
    const initialTarget = targets[0] ?? null
    setDialogReturnFocusEl(trigger)
    setDialogError(null)
    setLinkTargetSelection(
      initialTarget
        ? {
            folderId: initialTarget.id,
            folderLabel: initialTarget.label,
            folderKind: initialTarget.kind,
            folderVersion: initialTarget.version,
            folderRecordIds: [...initialTarget.recordIds],
          }
        : null,
    )
    setActiveDialog({
      kind: 'link',
      recordId: record.id,
      recordLabel: formatRecordDisplayName(record),
      recordCode: record.code,
    })
  }

  function handleDialogClose() {
    if (submittingRef.current) return
    setActiveDialog(null)
    setLinkTargetSelection(null)
    setDialogError(null)
  }

  async function handleConfirmUnlink() {
    if (!canUnlinkRecord || !onUnlinkRecord || submittingRef.current) {
      return
    }
    if (unlinkStaleReason !== null || !unlinkFolder || !unlinkRecord) {
      setDialogError(
        unlinkStaleReason ?? '目录或记录基线已失效，已阻断移出，请关闭后重新核对。',
      )
      return
    }

    const built = buildUnlinkCommand(unlinkFolder, [unlinkRecord.id])
    if (!built.ok) {
      setDialogError(built.message)
      return
    }

    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    const expectedCommand = cloneFolderCommand(built.command)
    const callbackCommand = cloneFolderCommand(built.command)
    const folderLabelSnapshot = unlinkFolder.label
    const folderKindSnapshot = unlinkFolder.kind
    const folderRecordIdsSnapshot = [...unlinkFolder.recordIds]
    const recordLabelSnapshot = formatRecordDisplayName(unlinkRecord)
    submittingRef.current = true
    setSubmitting(true)
    setDialogError(null)
    setInlineError(null)

    try {
      const result = await onUnlinkRecord(callbackCommand)
      if (!isSameActiveScope(epoch, identity)) return
      const receiptCheck = validateFolderMutationResult(expectedCommand, result, {
        kind: folderKindSnapshot,
        label: folderLabelSnapshot,
        recordIds: folderRecordIdsSnapshot,
      })
      if (!receiptCheck.ok) {
        setDialogError(receiptCheck.message)
        return
      }
      setActiveDialog(null)
      setDialogError(null)
      announce(
        `已将「${recordLabelSnapshot}」移出「${folderLabelSnapshot}」，原始记录仍保留在实验库中。`,
      )
    } catch (error) {
      if (!isSameActiveScope(epoch, identity)) return
      const mapped = mapLibraryError(error)
      setDialogError(mapped.message)
    } finally {
      if (isSameActiveScope(epoch, identity)) {
        submittingRef.current = false
        setSubmitting(false)
      }
    }
  }

  async function handleConfirmRemove() {
    if (!canRemoveFolder || !onRemoveFolder || submittingRef.current) {
      return
    }
    if (removeStaleReason !== null || !removeFolder) {
      setDialogError(
        removeStaleReason ?? '目录基线已失效，已阻断删除，请关闭后重新核对。',
      )
      return
    }

    const built = buildRemoveFolderCommand(removeFolder)
    if (!built.ok) {
      setDialogError(built.message)
      return
    }

    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    const expectedCommand = cloneFolderCommand(built.command)
    const callbackCommand = cloneFolderCommand(built.command)
    const removedLabel = removeFolder.label
    const removedKind = removeFolder.kind
    const removedRecordIds = [...removeFolder.recordIds]
    const removedId = removeFolder.id
    submittingRef.current = true
    setSubmitting(true)
    setDialogError(null)
    setInlineError(null)

    try {
      const result = await onRemoveFolder(callbackCommand)
      if (!isSameActiveScope(epoch, identity)) return
      const receiptCheck = validateFolderMutationResult(expectedCommand, result, {
        kind: removedKind,
        label: removedLabel,
        recordIds: removedRecordIds,
      })
      if (!receiptCheck.ok) {
        setDialogError(receiptCheck.message)
        return
      }
      setActiveDialog(null)
      setDialogError(null)
      if (
        controlledSelectedFolderId === undefined &&
        effectiveSelectedFolderId === removedId
      ) {
        setInternalSelectedFolderId(null)
        latestSelectedFolderIdRef.current = null
        prevSyncedRequestedScopeKeyRef.current = 'all'
        scrollTopRef.current = 0
        tableScrollLeftRef.current = 0
        pendingScrollRestoreRef.current = null
        if (listContainerRef.current) {
          listContainerRef.current.scrollTop = 0
        }
        setRestoredTableScrollLeft(0)
        setRestoredTableScrollTop(0)
        setTableRestoreEpoch((prev) => prev + 1)
        if (hasExperimentTableFeature) {
          setShowCommonColumns(false)
          setVisibleColumnKeys(null)
          latestShowCommonColumnsRef.current = false
          latestVisibleColumnKeysRef.current = null
        }
        const nextState = buildReturnState({
          selectedFolderId: null,
          scrollTop: 0,
          ...(hasExperimentTableFeature
            ? {
                tableScrollLeft: 0,
                showCommonColumns: false,
                visibleColumnKeys: null,
              }
            : {}),
        })
        onSelectFolder?.(null, nextState)
        onReturnStateChange?.(nextState)
      }
      announce(`已删除目录「${removedLabel}」，全部成员记录仍安全保留在「全部记录」中。`)
    } catch (error) {
      if (!isSameActiveScope(epoch, identity)) return
      const mapped = mapLibraryError(error)
      setDialogError(mapped.message)
    } finally {
      if (isSameActiveScope(epoch, identity)) {
        submittingRef.current = false
        setSubmitting(false)
      }
    }
  }

  async function handleConfirmLink() {
    if (!canLinkRecords || !onLinkRecords || submittingRef.current) {
      return
    }
    if (linkStaleReason !== null || !linkRecord || !validLinkTarget) {
      setDialogError(linkStaleReason ?? '请先重新选择一个有效的目标目录。')
      return
    }

    const built = buildLinkCommand(validLinkTarget, [linkRecord.id])
    if (!built.ok) {
      setDialogError(built.message)
      return
    }

    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    const expectedCommand = cloneFolderCommand(built.command)
    const callbackCommand = cloneFolderCommand(built.command)
    const targetLabel = validLinkTarget.label
    const targetKind = validLinkTarget.kind
    const targetRecordIds = [...validLinkTarget.recordIds]
    const recordLabel = formatRecordDisplayName(linkRecord)
    submittingRef.current = true
    setSubmitting(true)
    setDialogError(null)
    setInlineError(null)

    try {
      const result = await onLinkRecords(callbackCommand)
      if (!isSameActiveScope(epoch, identity)) return
      const receiptCheck = validateFolderMutationResult(expectedCommand, result, {
        kind: targetKind,
        label: targetLabel,
        recordIds: targetRecordIds,
      })
      if (!receiptCheck.ok) {
        setDialogError(receiptCheck.message)
        return
      }
      setActiveDialog(null)
      setLinkTargetSelection(null)
      setDialogError(null)
      announce(`已将「${recordLabel}」关联到目录「${targetLabel}」（不重复计数运行）。`)
    } catch (error) {
      if (!isSameActiveScope(epoch, identity)) return
      const mapped = mapLibraryError(error)
      setDialogError(mapped.message)
    } finally {
      if (isSameActiveScope(epoch, identity)) {
        submittingRef.current = false
        setSubmitting(false)
      }
    }
  }

  async function handleTogglePin(folder: LibraryFolderItem) {
    if (!canTogglePin || !onTogglePinFolder || pinBusyRef.current) return
    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    const nextPinned = !folder.pinned
    pinBusyRef.current = true
    setPinBusyFolderId(folder.id)
    setInlineError(null)

    try {
      await onTogglePinFolder(folder.id, nextPinned)
      if (!isSameActiveScope(epoch, identity)) return
      announce(nextPinned ? `已固定目录「${folder.label}」。` : `已取消固定目录「${folder.label}」。`)
    } catch (error) {
      if (!isSameActiveScope(epoch, identity)) return
      setInlineError(mapLibraryError(error).message)
    } finally {
      if (isSameActiveScope(epoch, identity)) {
        pinBusyRef.current = false
        setPinBusyFolderId(null)
      }
    }
  }

  async function handleLoadMore() {
    if (!onLoadMore || disabled || loadingMore || pendingLoadMoreRef.current) return
    const epoch = scopeEpochRef.current
    const identity = activeIdentityRef.current
    pendingLoadMoreRef.current = true
    setPendingLoadMore(true)
    setInlineError(null)
    try {
      await onLoadMore()
    } catch (error) {
      if (!isSameActiveScope(epoch, identity)) return
      setInlineError(mapLibraryError(error).message)
    } finally {
      if (isSameActiveScope(epoch, identity)) {
        pendingLoadMoreRef.current = false
        setPendingLoadMore(false)
      }
    }
  }

  const hasActiveFilter = searchText.trim().length > 0 || kindFilter !== 'all'

  return (
    <div ref={rootRef} className={styles.root} data-library-identity={libraryIdentity} lang="zh-CN">
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.headerHeadingGroup}>
            <h1 id={rootHeadingId} className={styles.heading}>
              {heading}
            </h1>
            <p className={styles.subtitle}>
              一条记录可同时归属多个课题、系列、文件夹或标签；移出或删除目录仅解除引用，不会删除原始记录。
            </p>
          </div>

          <div className={styles.metricsRow} aria-label="实验库统计概览">
            <span className={styles.metricPill}>全部记录 {dedupedRecords.length} 条</span>
            <span className={`${styles.metricPill} ${styles.metricPillPrimary}`}>
              独立运行 {totalDistinctRuns} 次
            </span>
            <span className={styles.metricPill}>目录 {activeFolders.length} 个</span>
          </div>
        </div>

        {saveState ? (
          <SaveStatus
            value={saveState}
            detail={saveDetail}
            onRetry={onRetrySync}
            onInspectConflict={onInspectConflict}
          />
        ) : null}
      </header>

      <StructuredEntry tab="library" />
      <div className={styles.workspace}>
        <aside className={styles.sidebar} aria-label="目录、固定入口与最近位置">
          <div className={styles.card}>
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}>目录分类</h2>
              <button
                ref={createToggleBtnRef}
                type="button"
                className={styles.primaryBtn}
                aria-expanded={createFormOpen}
                aria-controls={createFormId}
                disabled={!canCreateFolder || submitting}
                onClick={handleOpenCreateForm}
              >
                <PlusIcon size={16} />
                <span>新建目录</span>
              </button>
            </div>

            {createFormOpen ? (
              <form
                id={createFormId}
                className={styles.createForm}
                noValidate
                onSubmit={handleCreateSubmit}
              >
                <div className={styles.field}>
                  <label htmlFor={createKindId} className={styles.fieldLabel}>
                    目录类型
                  </label>
                  <select
                    id={createKindId}
                    className={styles.select}
                    value={createKind}
                    disabled={submitting || !canCreateFolder}
                    onChange={(event) => {
                      setCreateKind(event.target.value as FolderKind)
                      if (createLabelError) setCreateLabelError(null)
                    }}
                  >
                    {FOLDER_KIND_ORDER.map((kind) => (
                      <option key={kind} value={kind}>
                        {FOLDER_KIND_LABELS[kind]}
                      </option>
                    ))}
                  </select>
                </div>

                <div className={styles.field}>
                  <label htmlFor={createLabelId} className={styles.fieldLabel}>
                    目录名称
                  </label>
                  <p id={createHintId} className={styles.fieldHint}>
                    1–255 个字符，支持中英文、数字与科学符号，不可仅为空白。
                  </p>
                  <input
                    ref={createLabelInputRef}
                    id={createLabelId}
                    type="text"
                    className={styles.input}
                    value={createLabel}
                    placeholder="例如：苹果酸筛选、本周复核"
                    disabled={submitting || !canCreateFolder}
                    aria-invalid={createLabelError ? 'true' : 'false'}
                    aria-describedby={
                      createLabelError ? `${createHintId} ${createErrorId}` : createHintId
                    }
                    onCompositionStart={handleCreateCompositionStart}
                    onCompositionEnd={handleCreateCompositionEnd}
                    onBlur={() => {
                      imeComposingRef.current = false
                    }}
                    onKeyDown={handleCreateKeyDown}
                    onChange={(event) => {
                      setCreateLabel(event.target.value)
                      if (createLabelError) setCreateLabelError(null)
                    }}
                  />
                  {createLabelError ? (
                    <p id={createErrorId} className={styles.fieldError} role="alert">
                      {createLabelError}
                    </p>
                  ) : null}
                </div>

                <div className={styles.formActions}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={submitting}
                    onClick={handleCancelCreateForm}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className={styles.primaryBtn}
                    disabled={submitting || !canCreateFolder}
                  >
                    {submitting ? '正在创建…' : '创建目录'}
                  </button>
                </div>
              </form>
            ) : null}

            <nav aria-label="实验库目录树">
              <ul className={styles.navList} role="list">
                <li>
                  <button
                    ref={allRecordsBtnRef}
                    type="button"
                    className={`${styles.folderBtn} ${
                      activeSelectedFolder === null && activeSmartView === null
                        ? styles.folderBtnActive
                        : ''
                    }`}
                    aria-current={
                      activeSelectedFolder === null && activeSmartView === null ? 'true' : undefined
                    }
                    onClick={() => handleSelectFolder(null)}
                  >
                    <span className={styles.folderBtnLabel}>全部记录</span>
                    <span className={styles.countChip}>{dedupedRecords.length}</span>
                  </button>
                </li>
              </ul>

              {FOLDER_KIND_ORDER.map((kind) => {
                const items = groupedFolders.get(kind) ?? []
                if (items.length === 0) return null
                return (
                  <div key={kind}>
                    <p className={styles.groupLabel}>{FOLDER_KIND_LABELS[kind]}</p>
                    <ul className={styles.navList} role="list">
                      {items.map((folder) => {
                        const isSelected = activeSelectedFolder?.id === folder.id
                        return (
                          <li key={folder.id} className={styles.folderRow}>
                            <button
                              type="button"
                              className={`${styles.folderBtn} ${
                                isSelected ? styles.folderBtnActive : ''
                              }`}
                              aria-current={isSelected ? 'true' : undefined}
                              onClick={() => handleSelectFolder(folder.id)}
                            >
                              <span className={styles.folderBtnLabel}>{folder.label}</span>
                              <span className={styles.countChip}>{folder.recordIds.length}</span>
                            </button>
                            {onTogglePinFolder ? (
                              <button
                                type="button"
                                className={`${styles.pinToggleBtn} ${
                                  folder.pinned ? styles.pinToggleBtnPinned : ''
                                }`}
                                aria-pressed={Boolean(folder.pinned)}
                                aria-label={
                                  folder.pinned
                                    ? `已固定：${folder.label}（点击取消固定）`
                                    : `固定：${folder.label}`
                                }
                                disabled={!canTogglePin || pinBusyFolderId !== null}
                                onClick={() => void handleTogglePin(folder)}
                              >
                                {folder.pinned ? '已固定' : '固定'}
                              </button>
                            ) : null}
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )
              })}
            </nav>

            {showRemovedFolders && removedFolders.length > 0 ? (
              <div>
                <p className={styles.groupLabel}>已删除目录（仅记录历史，成员仍在库中）</p>
                <ul className={styles.removedList} role="list">
                  {removedFolders.map((entry) => (
                    <li key={entry.id} className={styles.removedItem}>
                      {FOLDER_KIND_LABELS[entry.kind]} · {entry.label}（已删除）
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {missingMutationLabels.length > 0 || disabled ? (
              <p className={styles.readOnlyNote} data-testid="library-readonly-note">
                {disabled
                  ? '当前实验库处于只读停用状态，目录变更操作已暂停。'
                  : `未连接以下目录写入能力：${missingMutationLabels.join('、')}。对应按钮已停用，不会伪造变更结果。`}
              </p>
            ) : null}
          </div>

          {activeSmartViews.length > 0 ? (
            <div className={styles.card} data-testid="smart-views-sidebar-card">
              <div className={styles.sectionHeader}>
                <h2 className={styles.sectionTitle}>智能视图</h2>
                <span className={styles.countChip}>{activeSmartViews.length}</span>
              </div>
              <nav aria-label="智能视图列表">
                <ul className={styles.navList} role="list">
                  {activeSmartViews.map((view) => {
                    const isSelected = activeSmartView?.id === view.id
                    const matchedCount = smartViewMatchCounts.get(view.id) ?? 0
                    return (
                      <li key={view.id} className={styles.folderRow}>
                        <button
                          type="button"
                          className={`${styles.folderBtn} ${
                            isSelected ? styles.folderBtnActive : ''
                          }`}
                          aria-current={isSelected ? 'true' : undefined}
                          onClick={() => handleSelectSmartView(view.id)}
                        >
                          <span className={styles.folderBtnLabel}>{view.label}</span>
                          <span className={styles.countChip}>{matchedCount}</span>
                        </button>
                        {onTogglePinSmartView ? (
                          <button
                            type="button"
                            className={`${styles.pinToggleBtn} ${
                              view.pinned ? styles.pinToggleBtnPinned : ''
                            }`}
                            aria-pressed={Boolean(view.pinned)}
                            aria-label={
                              view.pinned
                                ? `已固定智能视图：${view.label}（点击取消固定）`
                                : `固定智能视图：${view.label}`
                            }
                            disabled={
                              disabled ||
                              pinBusySmartViewId !== null ||
                              (smartViewBusy && activeSmartView?.id === view.id)
                            }
                            onClick={() => void handleTogglePinSmartView(view)}
                          >
                            {view.pinned ? '已固定' : '固定'}
                          </button>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              </nav>
            </div>
          ) : null}

          <div className={styles.card}>
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}>固定入口</h2>
              <span className={styles.countChip}>
                {unmatchedPinnedViews.length + pinnedSmartViews.length + pinnedFolders.length}
              </span>
            </div>
            {unmatchedPinnedViews.length === 0 &&
            pinnedSmartViews.length === 0 &&
            pinnedFolders.length === 0 ? (
              <p className={styles.emptyNote}>暂无固定入口，可在常用目录右侧点击“固定”。</p>
            ) : (
              <ul className={styles.navList} role="list">
                {unmatchedPinnedViews.map((view) => (
                  <li key={`view-${view.id}`}>
                    <button
                      type="button"
                      className={styles.quickEntryBtn}
                      disabled={!onOpenPinnedView || disabled}
                      onClick={(event) =>
                        onOpenPinnedView?.(view.id, buildReturnState(), event.currentTarget)
                      }
                    >
                      <span className={styles.quickEntryHead}>
                        <span className={`${styles.badge} ${styles.badgePrimary}`}>视图</span>
                        <span>{view.label}</span>
                      </span>
                    </button>
                  </li>
                ))}
                {pinnedSmartViews.map((view) => (
                  <li key={`pin-smart-view-${view.id}`}>
                    <button
                      type="button"
                      className={styles.quickEntryBtn}
                      onClick={() => handleSelectSmartView(view.id)}
                    >
                      <span className={styles.quickEntryHead}>
                        <span className={`${styles.badge} ${styles.badgePrimary}`}>智能视图</span>
                        <span>{view.label}</span>
                      </span>
                      <span className={styles.quickEntryMeta}>
                        {smartViewMatchCounts.get(view.id) ?? 0} 条匹配 · v{view.version}
                      </span>
                    </button>
                  </li>
                ))}
                {pinnedFolders.map((folder) => (
                  <li key={`pin-folder-${folder.id}`}>
                    <button
                      type="button"
                      className={styles.quickEntryBtn}
                      onClick={() => handleSelectFolder(folder.id)}
                    >
                      <span className={styles.quickEntryHead}>
                        <span className={styles.badge}>{FOLDER_KIND_LABELS[folder.kind]}</span>
                        <span>{folder.label}</span>
                      </span>
                      <span className={styles.quickEntryMeta}>
                        {folder.recordIds.length} 条记录
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className={styles.card}>
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}>最近位置</h2>
              <span className={styles.countChip}>{recentLocations.length}</span>
            </div>
            {recentLocations.length === 0 ? (
              <p className={styles.emptyNote}>暂无最近访问位置。</p>
            ) : (
              <ul className={styles.navList} role="list">
                {recentLocations.map((item) => (
                  <li key={`${item.kind}-${item.id}`}>
                    <button
                      type="button"
                      className={styles.quickEntryBtn}
                      disabled={!onOpenRecentLocation || disabled}
                      onClick={(event) =>
                        onOpenRecentLocation?.(item, buildReturnState(), event.currentTarget)
                      }
                    >
                      <span className={styles.quickEntryHead}>
                        {recentLocationIcon(item.kind)}
                        <span className={styles.badge}>
                          {RECENT_LOCATION_KIND_LABELS[item.kind]}
                        </span>
                        <span>{item.label}</span>
                      </span>
                      <span className={styles.quickEntryMeta}>
                        {item.subtitle} · {item.visitedAt}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>

        <section className={styles.mainPanel} aria-labelledby={mainHeadingId}>
          <div className={styles.scopeBar}>
            <div className={styles.scopeHeaderRow}>
              <div className={styles.scopeTitleBlock}>
                <h2 ref={mainHeadingRef} id={mainHeadingId} className={styles.scopeTitle} tabIndex={-1}>
                  {activeSmartView
                    ? `智能视图：${activeSmartView.label}`
                    : activeSelectedFolder
                      ? `${FOLDER_KIND_LABELS[activeSelectedFolder.kind]}：${activeSelectedFolder.label}`
                      : '全部记录'}
                </h2>
                <div className={styles.metricsRow}>
                  <span className={styles.badge}>
                    当前显示 {filteredRecords.length} / {scopeRecordsForRunCount.length} 条
                  </span>
                  <span className={`${styles.badge} ${styles.badgePrimary}`}>
                    当前范围独立运行 {scopeDistinctRuns} 次
                  </span>
                  {activeSmartView ? (
                    <span className={styles.badge}>v{activeSmartView.version}</span>
                  ) : activeSelectedFolder ? (
                    <span className={styles.badge}>v{activeSelectedFolder.version}</span>
                  ) : null}
                </div>
              </div>

              {activeSmartView ? (
                <div className={styles.scopeActions}>
                  {onCreateRecordFromSmartView ? (
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={disabled || activeSmartViewBusy || submitting}
                      onClick={(event) => handleOpenNewRecordFromSmartView(event.currentTarget)}
                    >
                      <PlusIcon size={16} />
                      <span>基于此视图新建记录</span>
                    </button>
                  ) : null}
                  {onOpenSmartViewInFind ? (
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={disabled}
                      onClick={() => onOpenSmartViewInFind(cloneSmartView(activeSmartView), 'literal')}
                    >
                      按原文查找
                    </button>
                  ) : null}
                  {onTogglePinSmartView ? (
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      aria-pressed={Boolean(activeSmartView.pinned)}
                      disabled={disabled || activeSmartViewBusy || pinBusySmartViewId !== null}
                      onClick={() => void handleTogglePinSmartView(activeSmartView)}
                    >
                      {activeSmartView.pinned ? '已固定首页' : '固定到首页'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={() => handleSelectFolder(null)}
                  >
                    查看全部记录
                  </button>
                </div>
              ) : activeSelectedFolder ? (
                <div className={styles.scopeActions}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={() => handleSelectFolder(null)}
                  >
                    查看全部记录
                  </button>
                  <button
                    type="button"
                    className={styles.dangerBtn}
                    aria-label={`删除目录：${activeSelectedFolder.label}`}
                    disabled={!canRemoveFolder || submitting}
                    onClick={(event) =>
                      handleOpenRemoveDialog(activeSelectedFolder, event.currentTarget)
                    }
                  >
                    删除目录
                  </button>
                </div>
              ) : null}
            </div>

            {activeSmartView ? (
              <ul
                className={styles.smartViewConditions}
                data-testid="smart-view-conditions"
                role="list"
                aria-label="智能视图筛选条件"
              >
                {activeSmartView.conditions.map((cond) => {
                  const effectiveRole = getEffectiveConditionRole(cond)
                  const chipToneClass =
                    effectiveRole === 'result_threshold'
                      ? styles.conditionChipThreshold
                      : effectiveRole === 'attribution'
                        ? styles.conditionChipAttribution
                        : ''
                  const badgeToneClass =
                    effectiveRole === 'result_threshold'
                      ? styles.badgeWarning
                      : effectiveRole === 'attribution'
                        ? styles.badgePrimary
                        : styles.badgeInfo
                  const canRemoveCond = cond.removable !== false && Boolean(onRemoveSmartViewCondition)
                  return (
                    <li
                      key={cond.id}
                      className={`${styles.conditionChip} ${chipToneClass}`}
                      data-condition-id={cond.id}
                      data-condition-role={effectiveRole}
                    >
                      <span className={styles.conditionChipMain}>
                        <span>{cond.label}</span>
                        <span className={`${styles.badge} ${badgeToneClass}`}>
                          {SMART_VIEW_CONDITION_ROLE_LABELS[effectiveRole]}
                        </span>
                        {cond.explanation ? (
                          <span className={styles.conditionChipExplanation}>
                            {cond.explanation}
                          </span>
                        ) : null}
                      </span>
                      {canRemoveCond ? (
                        <button
                          ref={(node) => {
                            if (node) {
                              conditionBtnRefs.current.set(cond.id, node)
                            } else {
                              conditionBtnRefs.current.delete(cond.id)
                            }
                          }}
                          type="button"
                          className={styles.conditionRemoveBtn}
                          aria-label={`移除条件：${cond.label}`}
                          disabled={disabled || activeSmartViewBusy}
                          onClick={() =>
                            void handleRemoveSmartViewCondition(activeSmartView, cond)
                          }
                        >
                          移除
                        </button>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            ) : null}

            <p className={styles.scopeHint}>
              {activeSmartView
                ? `智能视图按条件实时筛选，不移动或删除原始记录；从「${activeSmartView.label}」新建记录仅建议明确归属，绝不自动带入实验结果阈值。`
                : activeSelectedFolder
                  ? `独立运行按运行 ID 去重；在「${activeSelectedFolder.label}」中移出或删除目录不会删除任何实验记录或原件。`
                  : '同一条记录可被多个目录同时引用；统计按独立运行 ID 去重，跨目录引用绝不重复计数。'}
            </p>

            {showPresentationControls ? (
              <div className={styles.presentationBar}>
                <div
                  className={styles.presentationSwitcher}
                  role="group"
                  aria-label="展示方式切换"
                  data-testid="presentation-switcher"
                >
                  <button
                    type="button"
                    className={`${styles.presentationBtn} ${
                      presentation === 'table' ? styles.presentationBtnActive : ''
                    }`}
                    aria-pressed={presentation === 'table'}
                    onClick={() => handleSetPresentation('table')}
                  >
                    实验表
                  </button>
                  <button
                    type="button"
                    className={`${styles.presentationBtn} ${
                      presentation === 'cards' ? styles.presentationBtnActive : ''
                    }`}
                    aria-pressed={presentation === 'cards'}
                    onClick={() => handleSetPresentation('cards')}
                  >
                    逐条卡片
                  </button>
                </div>
                <span className={styles.scopeHint}>
                  {presentation === 'table'
                    ? '差异列置前，共同列默认收起并保留摘要'
                    : '窄屏与逐条浏览模式，保留关键字段与状态徽章'}
                </span>
              </div>
            ) : null}

            <div className={styles.filterRow}>
              <div className={styles.field}>
                <label htmlFor={searchFieldId} className={styles.fieldLabel}>
                  目录内筛选
                </label>
                <input
                  ref={searchInputRef}
                  id={searchFieldId}
                  type="search"
                  className={styles.input}
                  value={searchText}
                  placeholder="按编号、标题、摘要、日期或目录名筛选…"
                  onChange={(event) => handleSearchChange(event.target.value)}
                />
              </div>

              <div className={styles.field}>
                <label htmlFor={kindFilterId} className={styles.fieldLabel}>
                  记录类型
                </label>
                <select
                  id={kindFilterId}
                  className={styles.select}
                  value={kindFilter}
                  onChange={(event) =>
                    handleKindFilterChange(event.target.value as RecordKindFilter)
                  }
                >
                  {RECORD_KIND_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              {hasActiveFilter ? (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={handleResetFilters}
                >
                  重置筛选
                </button>
              ) : null}
            </div>
          </div>

          {effectiveDepartureNotice ? (
            <div
              className={styles.departureBanner}
              role="status"
              aria-live="polite"
              data-testid="smart-view-departure-banner"
            >
              <div className={styles.departureHeader}>
                <span className={`${styles.badge} ${styles.badgeWarning}`}>离开视图提示</span>
                <p className={styles.departureTitle}>
                  「
                  {effectiveDepartureNotice.recordCode
                    ? `${effectiveDepartureNotice.recordCode} · ${effectiveDepartureNotice.recordTitle}`
                    : effectiveDepartureNotice.recordTitle}
                  」已离开智能视图「{effectiveDepartureNotice.viewLabel}」（记录未被删除）
                </p>
              </div>
              <p className={styles.departureBody}>{effectiveDepartureNotice.reason}</p>
              {effectiveDepartureNotice.unmetConditionLabels.length > 0 ? (
                <div className={styles.departureUnmetList} aria-label="不再满足的视图条件">
                  <span className={styles.membershipLabel}>不再满足条件：</span>
                  {effectiveDepartureNotice.unmetConditionLabels.map((label) => (
                    <span key={label} className={`${styles.badge} ${styles.badgeDanger}`}>
                      {label}
                    </span>
                  ))}
                </div>
              ) : null}
              <div className={styles.departureActions}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  data-testid="departure-open-record-btn"
                  disabled={!onOpenRecord || disabled}
                  onClick={(event) =>
                    handleDepartureOpenRecord(effectiveDepartureNotice, event.currentTarget)
                  }
                >
                  回到原记录
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  data-testid="departure-view-all-btn"
                  onClick={() => handleDepartureViewAll(effectiveDepartureNotice)}
                >
                  在全部记录中查看
                </button>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  data-testid="departure-dismiss-btn"
                  onClick={handleDismissDeparture}
                >
                  关闭提示
                </button>
              </div>
            </div>
          ) : null}

          {smartViewError ? (
            <div className={styles.alertBox} role="alert" data-testid="smart-view-error">
              {smartViewError}
            </div>
          ) : null}

          {inlineError ? (
            <div className={styles.alertBox} role="alert">
              {inlineError}
            </div>
          ) : null}

          <div
            role="status"
            aria-live="polite"
            className={announcement.text ? styles.statusBox : 'eln-visually-hidden'}
            data-announcement-seq={announcement.seq}
          >
            {announcement.text}
          </div>

          {loading ? (
            <div className={styles.emptyCard} role="status" aria-live="polite">
              <p className={styles.emptyTitle}>正在载入实验库记录与目录…</p>
            </div>
          ) : filteredRecords.length === 0 ? (
            <div className={styles.emptyCard}>
              <p className={styles.emptyTitle}>
                {hasActiveFilter
                  ? '当前筛选条件下没有匹配的记录'
                  : activeSmartView
                    ? `智能视图「${activeSmartView.label}」当前没有匹配的记录`
                    : activeSelectedFolder
                      ? `目录「${activeSelectedFolder.label}」暂时没有成员记录`
                      : '实验库中暂时还没有记录'}
              </p>
              <p className={styles.emptyNote}>
                {hasActiveFilter
                  ? '可清除关键词或切换记录类型重新查找。'
                  : activeSmartView
                    ? '可移除部分筛选条件、按原文查找，或返回「全部记录」查看库中全部实验。'
                    : activeSelectedFolder
                      ? '你可以返回「全部记录」，通过“添加到目录”把现有记录关联进来。'
                      : '可从工作台拍照、粘贴文字或新建实验记录。'}
              </p>
              {hasActiveFilter ? (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={handleResetFilters}
                >
                  清除筛选条件
                </button>
              ) : activeSmartView || activeSelectedFolder ? (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => handleSelectFolder(null)}
                >
                  返回全部记录
                </button>
              ) : null}
            </div>
          ) : showPresentationControls && presentation === 'table' ? (
            <div className={styles.tableHost}>
              <ExperimentTable
                key={`${libraryIdentity}:${effectiveSelectedSmartViewId ?? effectiveSelectedFolderId ?? 'all'}`}
                records={filteredRecords}
                columnDefs={experimentColumns}
                caption={
                  activeSmartView
                    ? `智能视图「${activeSmartView.label}」实验表对照`
                    : activeSelectedFolder
                      ? `目录「${activeSelectedFolder.label}」实验表对照`
                      : '全部记录实验表对照'
                }
                selectedRecordId={selectedRecordId}
                showCommonColumns={showCommonColumns}
                visibleColumnKeys={visibleColumnKeys}
                initialTableScrollLeft={restoredTableScrollLeft}
                initialTableScrollTop={restoredTableScrollTop}
                restoreEpoch={tableRestoreEpoch}
                disabled={disabled}
                columnsBusy={activeSmartViewBusy}
                onToggleShowCommonColumns={handleToggleShowCommonColumns}
                onChangeVisibleColumns={handleChangeVisibleColumns}
                onOpenRecord={onOpenRecord ? handleOpenRecord : undefined}
                onTableScrollLeftChange={handleTableScrollLeftChange}
                onTableScrollTopChange={handleTableScrollTopChange}
              />
              {hasMore ? (
                <div className={styles.loadMoreRow}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={!onLoadMore || disabled || loadingMore || pendingLoadMore}
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore || pendingLoadMore ? '正在加载更多…' : '加载更多记录'}
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <div
              ref={listContainerRef}
              className={styles.recordListContainer}
              data-testid="library-record-scroll"
              onScroll={(event) => {
                scrollTopRef.current = event.currentTarget.scrollTop
              }}
            >
              <ul className={styles.recordList} role="list">
                {filteredRecords.map((record) => {
                  const memberFolders = getRecordActiveFolders(record, activeFolders)
                  const availableLinkTargets = getAvailableLinkTargetFolders(
                    record.id,
                    activeFolders,
                  )
                  const isSelected = selectedRecordId === record.id
                  const displayName = formatRecordDisplayName(record)

                  return (
                    <li
                      key={record.id}
                      className={`${styles.recordCard} ${
                        isSelected ? styles.recordCardSelected : ''
                      }`}
                      data-record-id={record.id}
                      data-selected={isSelected ? 'true' : 'false'}
                    >
                      <div className={styles.recordMetaRow}>
                        {record.code ? (
                          <span className={`${styles.badge} ${styles.badgeCode}`}>
                            {record.code}
                          </span>
                        ) : null}
                        <span className={`${styles.badge} ${styles.badgePrimary}`}>
                          {RECORD_KIND_LABELS[record.kind]}
                        </span>
                        <span className={`${styles.badge} ${executionBadgeClass(record.execution)}`}>
                          {EXECUTION_LABELS[record.execution]}
                        </span>
                        <span className={styles.badge}>{FILING_LABELS[record.filing]}</span>
                        <span className={styles.badge}>
                          发生：{formatOccurredSummary(record.occurred)}
                        </span>
                        {record.sourceCount > 0 ? (
                          <span className={styles.badge}>{record.sourceCount} 份原件</span>
                        ) : null}
                        {record.hasUntranscribedImage ? (
                          <span className={`${styles.badge} ${styles.badgeWarning}`}>
                            含未转写原图
                          </span>
                        ) : null}
                        {record.hasExternalOnly ? (
                          <span className={`${styles.badge} ${styles.badgeInfo}`}>
                            含仅登记位置文件
                          </span>
                        ) : null}
                      </div>

                      <h3 className={styles.recordTitle}>{record.title}</h3>

                      {record.summary ? (
                        <p className={styles.recordSummary}>{record.summary}</p>
                      ) : null}

                      {showPresentationControls && record.fields && record.fields.length > 0 ? (
                        <ul
                          className={styles.cardFieldsGrid}
                          data-testid="record-card-fields"
                          role="list"
                          aria-label="实验关键字段"
                        >
                          {(() => {
                            const diffKeys = new Set(
                              classifiedColumnsForScope?.differenceColumns.map((c) => c.key) ?? [],
                            )
                            const uniqueFields: { key: string; label: string }[] = []
                            const seenKeys = new Set<string>()
                            for (const cell of record.fields) {
                              if (seenKeys.has(cell.key)) continue
                              seenKeys.add(cell.key)
                              uniqueFields.push({ key: cell.key, label: cell.label })
                            }
                            const orderedFields = uniqueFields.sort((a, b) => {
                              const aDiff = diffKeys.has(a.key) ? 0 : 1
                              const bDiff = diffKeys.has(b.key) ? 0 : 1
                              return aDiff - bDiff
                            })
                            return orderedFields.map((entry) => {
                              const formatted = resolveRecordCellDisplayForColumn(record, entry.key)
                              const isDiff = diffKeys.has(entry.key)
                              const valueDiffersFromStatus =
                                formatted.text !== formatted.statusLabel
                              return (
                                <li
                                  key={entry.key}
                                  className={`${styles.cardFieldPill} ${
                                    isDiff ? styles.cardFieldPillDiff : ''
                                  }`}
                                  data-field-key={entry.key}
                                  data-field-status={formatted.status}
                                  data-explicit-zero={formatted.isExplicitZero ? 'true' : undefined}
                                  data-duplicate-key-ambiguous={
                                    formatted.isDuplicateKeyAmbiguous ? 'true' : undefined
                                  }
                                >
                                  <span className={styles.cardFieldLabel}>{entry.label}</span>
                                  {formatted.showStatusBadge ? (
                                    valueDiffersFromStatus ? (
                                      <>
                                        <span className={styles.cardFieldValue}>
                                          {formatted.text}
                                        </span>
                                        <span
                                          className={`${styles.badge} ${cardFieldStatusBadgeClass(
                                            formatted.badgeTone,
                                          )}`}
                                        >
                                          {formatted.statusLabel}
                                        </span>
                                      </>
                                    ) : (
                                      <span
                                        className={`${styles.badge} ${cardFieldStatusBadgeClass(
                                          formatted.badgeTone,
                                        )}`}
                                      >
                                        {formatted.statusLabel}
                                      </span>
                                    )
                                  ) : (
                                    <span className={styles.cardFieldValue}>{formatted.text}</span>
                                  )}
                                </li>
                              )
                            })
                          })()}
                        </ul>
                      ) : null}

                      <div className={styles.membershipRow} aria-label="所属目录列表">
                        <span className={styles.membershipLabel}>所属目录：</span>
                        {memberFolders.length === 0 ? (
                          <span className={styles.emptyNote}>未归属任何目录（仍在全部记录库中）</span>
                        ) : (
                          <>
                            {memberFolders.map((dir) => (
                              <span key={dir.id} className={`${styles.badge} ${styles.badgeInfo}`}>
                                {FOLDER_KIND_LABELS[dir.kind]} · {dir.label}
                              </span>
                            ))}
                            {memberFolders.length >= 2 ? (
                              <span className={`${styles.badge} ${styles.badgePrimary}`}>
                                多目录引用 ×{memberFolders.length}
                              </span>
                            ) : null}
                          </>
                        )}
                      </div>

                      <div className={styles.recordFooter}>
                        <span className={styles.recordDateMeta}>
                          最近更新：{record.updatedAt}
                        </span>

                        <div className={styles.recordActions}>
                          <button
                            type="button"
                            className={styles.primaryBtn}
                            aria-label={`打开详情：${displayName}`}
                            disabled={!onOpenRecord || disabled}
                            onClick={(event) => handleOpenRecord(record, event.currentTarget)}
                          >
                            打开详情
                          </button>

                          <button
                            type="button"
                            className={styles.secondaryBtn}
                            aria-label={
                              availableLinkTargets.length > 0
                                ? `添加到目录：${displayName}`
                                : `已在全部目录中：${displayName}`
                            }
                            disabled={
                              !canLinkRecords || submitting || availableLinkTargets.length === 0
                            }
                            onClick={(event) => handleOpenLinkDialog(record, event.currentTarget)}
                          >
                            {availableLinkTargets.length > 0 ? '添加到目录' : '已在全部目录中'}
                          </button>

                          {activeSelectedFolder ? (
                            <button
                              type="button"
                              className={styles.secondaryBtn}
                              aria-label={`移出目录：${displayName}（${activeSelectedFolder.label}）`}
                              disabled={!canUnlinkRecord || submitting}
                              onClick={(event) =>
                                handleOpenUnlinkDialog(
                                  activeSelectedFolder,
                                  record,
                                  event.currentTarget,
                                )
                              }
                            >
                              移出目录
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>

              {hasMore ? (
                <div className={styles.loadMoreRow}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={!onLoadMore || disabled || loadingMore || pendingLoadMore}
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore || pendingLoadMore ? '正在加载更多…' : '加载更多记录'}
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>

      {/* Unlink Record from Folder Confirmation Dialog */}
      <Dialog
        open={activeDialog?.kind === 'unlink'}
        title="确认移出目录（不会删除记录）"
        description="此操作仅移除目录引用，不会删除原始记录或实验原件。"
        dismissible={!submitting}
        onClose={handleDialogClose}
        initialFocusRef={unlinkCancelBtnRef}
        returnFocusTo={dialogReturnFocusEl}
        getFallbackFocusTarget={getFallbackFocusTarget}
        footer={
          <>
            <button
              ref={unlinkCancelBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={submitting}
              onClick={handleDialogClose}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={submitting || !canUnlinkRecord || unlinkStaleReason !== null}
              onClick={() => void handleConfirmUnlink()}
            >
              {submitting ? '正在移出…' : '确认移出目录'}
            </button>
          </>
        }
      >
        {activeDialog?.kind === 'unlink' ? (
          <div className={styles.dialogStack}>
            <p className={styles.dialogParagraph}>
              即将把记录{' '}
              <strong>
                {unlinkRecord ? formatRecordDisplayName(unlinkRecord) : activeDialog.recordLabel}
              </strong>{' '}
              从{FOLDER_KIND_LABELS[unlinkFolder?.kind ?? activeDialog.folderKind]}「
              <strong>{unlinkFolder?.label ?? activeDialog.folderLabel}</strong>」（确认基线 v
              {activeDialog.folderVersion}）中移出。
            </p>

            {unlinkFolder && unlinkRecord && unlinkStaleReason === null ? (
              <>
                <div className={styles.infoBox}>
                  <p className={styles.dialogParagraph}>
                    {formatUnlinkImpactMessage(unlinkFolder.label, unlinkRemainingFolders)}
                  </p>
                </div>

                {unlinkRemainingFolders.length > 0 ? (
                  <div>
                    <p className={styles.fieldLabel}>仍保留引用的目录（保持不变）：</p>
                    <ul className={styles.affectedList} role="list">
                      {unlinkRemainingFolders.map((dir) => (
                        <li key={dir.id} className={styles.affectedItem}>
                          <span className={`${styles.badge} ${styles.badgeInfo}`}>
                            {FOLDER_KIND_LABELS[dir.kind]}
                          </span>
                          <span>{dir.label}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            ) : (
              <div className={styles.infoBox}>
                <p className={styles.dialogParagraph}>
                  当前视图中的目录、版本或成员关系已发生变化，请关闭后刷新目录列表重新核对；现有原始记录不会被删除。
                </p>
              </div>
            )}

            <p className={styles.fieldHint}>
              此操作仅移除目录引用，不会删除原始记录或实验原件。
            </p>

            {activeUnlinkAlert ? (
              <div className={styles.alertBox} role="alert">
                {activeUnlinkAlert}
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      {/* Remove Folder Confirmation Dialog */}
      <Dialog
        open={activeDialog?.kind === 'remove'}
        title="确认删除目录（记录仍保留在库中）"
        description="删除目录不会删除任何实验记录或原件，全部成员记录仍保留在「全部记录」中。"
        dismissible={!submitting}
        onClose={handleDialogClose}
        initialFocusRef={removeCancelBtnRef}
        returnFocusTo={dialogReturnFocusEl}
        getFallbackFocusTarget={getFallbackFocusTarget}
        footer={
          <>
            <button
              ref={removeCancelBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={submitting}
              onClick={handleDialogClose}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={submitting || !canRemoveFolder || removeStaleReason !== null}
              onClick={() => void handleConfirmRemove()}
            >
              {submitting ? '正在删除目录…' : '确认删除目录'}
            </button>
          </>
        }
      >
        {activeDialog?.kind === 'remove' ? (
          <div className={styles.dialogStack}>
            <p className={styles.dialogParagraph}>
              即将删除{FOLDER_KIND_LABELS[removeFolder?.kind ?? activeDialog.folderKind]}「
              <strong>{removeFolder?.label ?? activeDialog.folderLabel}</strong>」（确认基线 v
              {activeDialog.folderVersion}）。
            </p>

            <div className={styles.infoBox}>
              <p className={styles.dialogParagraph}>
                删除目录不会删除任何实验记录或原件，全部成员记录仍保留在「全部记录」中。
              </p>
            </div>

            {removeFolder && removeStaleReason === null ? (
              <div>
                {removeOtherFoldersChanged ? (
                  <p
                    className={styles.fieldHint}
                    data-testid="remove-other-folders-updated-note"
                  >
                    其他目录的成员归属已实时更新，下方受影响记录的余留归属已按最新状态展示；删除本目录仍不会删除任何实验记录或原件。
                  </p>
                ) : null}
                <p className={styles.fieldLabel}>
                  受影响的成员记录（共 {removeAffectedEntries.length} 条，将解除本目录引用）：
                </p>
                {removeAffectedEntries.length === 0 ? (
                  <p className={styles.emptyNote}>
                    该目录当前没有成员记录（0 条受影响），删除不会影响任何实验记录。
                  </p>
                ) : (
                  <ul className={styles.affectedList} role="list">
                    {removeAffectedEntries.map((entry) => (
                      <li key={entry.id} className={styles.affectedItem}>
                        <span>{entry.label}</span>
                        {entry.otherFolderCount > 0 ? (
                          <span className={`${styles.badge} ${styles.badgeInfo}`}>
                            仍在其他 {entry.otherFolderCount} 个目录中
                          </span>
                        ) : (
                          <span className={styles.badge}>保留在全部记录</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <p className={styles.emptyNote}>
                该目录已从当前目录列表中移除或版本与成员已变化，请关闭后刷新目录列表重新核对；原有成员记录仍保留在「全部记录」中。
              </p>
            )}

            {activeRemoveAlert ? (
              <div className={styles.alertBox} role="alert">
                {activeRemoveAlert}
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      {/* Link Record to Another Directory Dialog */}
      <Dialog
        open={activeDialog?.kind === 'link'}
        title="添加到其他目录"
        description="将记录引用到其他目录，不会复制记录，也不会增加运行计数。"
        dismissible={!submitting}
        onClose={handleDialogClose}
        initialFocusRef={linkCancelBtnRef}
        returnFocusTo={dialogReturnFocusEl}
        getFallbackFocusTarget={getFallbackFocusTarget}
        footer={
          <>
            <button
              ref={linkCancelBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={submitting}
              onClick={handleDialogClose}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={submitting || !canLinkRecords || validLinkTarget === null}
              onClick={() => void handleConfirmLink()}
            >
              {submitting ? '正在添加…' : '确认添加到目录'}
            </button>
          </>
        }
      >
        {activeDialog?.kind === 'link' ? (
          <div className={styles.dialogStack}>
            <p className={styles.dialogParagraph}>
              记录：
              <strong>
                {linkRecord ? formatRecordDisplayName(linkRecord) : activeDialog.recordLabel}
              </strong>
            </p>

            {!linkRecord ? (
              <p className={styles.emptyNote}>
                该记录已从当前列表中移除或更新，请关闭后刷新列表确认最新状态。
              </p>
            ) : linkTargetOptions.length === 0 ? (
              <p className={styles.emptyNote}>
                当前没有其他可添加的目标目录，可关闭后在左侧新建目录再试。
              </p>
            ) : (
              <div className={styles.field}>
                <label htmlFor={linkSelectId} className={styles.fieldLabel}>
                  选择目标目录
                </label>
                <select
                  id={linkSelectId}
                  className={styles.select}
                  value={validLinkTarget ? validLinkTarget.id : STALE_LINK_SELECT_VALUE}
                  disabled={submitting || !canLinkRecords}
                  aria-invalid={activeLinkAlert ? 'true' : undefined}
                  aria-describedby={activeLinkAlert ? linkAlertId : undefined}
                  onChange={(event) => {
                    const chosen = linkTargetOptions.find(
                      (entry) => entry.id === event.target.value,
                    )
                    if (chosen) {
                      setLinkTargetSelection({
                        folderId: chosen.id,
                        folderLabel: chosen.label,
                        folderKind: chosen.kind,
                        folderVersion: chosen.version,
                        folderRecordIds: [...chosen.recordIds],
                      })
                      if (dialogErrorState) setDialogError(null)
                    }
                  }}
                >
                  {validLinkTarget === null ? (
                    <option value={STALE_LINK_SELECT_VALUE} disabled>
                      {linkTargetSelection
                        ? `原选目录「${linkTargetSelection.folderLabel}」已失效或变更，请重新选择…`
                        : '请选择目标目录…'}
                    </option>
                  ) : null}
                  {linkTargetOptions.map((target) => (
                    <option key={target.id} value={target.id}>
                      {FOLDER_KIND_LABELS[target.kind]} · {target.label}（v{target.version}，当前{' '}
                      {target.recordIds.length} 条）
                    </option>
                  ))}
                </select>
              </div>
            )}

            {activeLinkAlert ? (
              <div id={linkAlertId} className={styles.alertBox} role="alert">
                {activeLinkAlert}
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      {/* Safe Create-Record-From-Smart-View Dialog (mounted only when Smart Views exist) */}
      {activeSmartViews.length > 0 ? (
        <Dialog
          open={newRecordDialogOpen && activeSmartView !== null}
          title="基于智能视图新建记录（仅带入明确归属）"
          description="只建议无歧义的目录归属与记录类型，绝不自动带入任何实验结果阈值、数值、单位或检出状态。"
          dismissible={!activeSmartViewBusy}
          onClose={handleCloseNewRecordFromSmartView}
          initialFocusRef={newRecordCancelBtnRef}
          returnFocusTo={newRecordDialogReturnFocusEl}
          getFallbackFocusTarget={getFallbackFocusTarget}
          footer={
            <>
              <button
                ref={newRecordCancelBtnRef}
                type="button"
                className={styles.secondaryBtn}
                disabled={activeSmartViewBusy}
                onClick={handleCloseNewRecordFromSmartView}
              >
                取消
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={
                  activeSmartViewBusy ||
                  !onCreateRecordFromSmartView ||
                  disabled ||
                  newRecordStaleReason !== null
                }
                onClick={() => void handleConfirmCreateFromSmartView()}
              >
                {activeSmartViewBusy ? '正在新建…' : '确认新建记录'}
              </button>
            </>
          }
        >
          {activeSmartView && newRecordPreview ? (
            <div className={styles.dialogStack} data-testid="smart-view-new-record-dialog">
              <p className={styles.dialogParagraph}>
                当前智能视图：<strong>{activeSmartView.label}</strong>（确认基线 v
                {newRecordDialogBaseline?.viewVersion ?? activeSmartView.version}）
              </p>

              <div>
                <p className={styles.fieldLabel}>建议带入的新建归属（可按需取消勾选）：</p>
                {newRecordPreview.suggestedAttributions.length === 0 ? (
                  <p className={styles.emptyNote}>
                    此视图暂无可直接带入的唯一目录归属，将新建一条未预设目录归属的空白记录。
                  </p>
                ) : (
                  <ul className={styles.attributionList} role="list">
                    {newRecordPreview.suggestedAttributions.map((item) => {
                      if (item.kind === 'folder') {
                        const checked = selectedAttributionFolderIds.includes(item.folderId)
                        return (
                          <li key={`attr-folder-${item.folderId}`}>
                            <label className={styles.attributionCheckboxLabel}>
                              <input
                                type="checkbox"
                                className={styles.columnCheckboxInput}
                                checked={checked}
                                disabled={activeSmartViewBusy}
                                onChange={() => {
                                  setSelectedAttributionFolderIds((prev) =>
                                    prev.includes(item.folderId)
                                      ? prev.filter((id) => id !== item.folderId)
                                      : [...prev, item.folderId],
                                  )
                                }}
                              />
                              <span>
                                {FOLDER_KIND_LABELS[item.folderKind]} · {item.label}
                              </span>
                            </label>
                          </li>
                        )
                      }
                      return (
                        <li key={`attr-kind-${item.recordKind}`}>
                          <label className={styles.attributionCheckboxLabel}>
                            <input
                              type="checkbox"
                              className={styles.columnCheckboxInput}
                              checked={includeSuggestedRecordKind}
                              disabled={activeSmartViewBusy}
                              onChange={(event) =>
                                setIncludeSuggestedRecordKind(event.target.checked)
                              }
                            />
                            <span>记录类型 · {item.label}</span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>

              {newRecordPreview.ambiguousSkipped.length > 0 ? (
                <div className={styles.infoBox} data-testid="ambiguous-attributions-notice">
                  <p className={styles.fieldLabel}>已跳过的冲突或非唯一条件（不会自动带入）：</p>
                  <ul className={styles.removedList} role="list">
                    {newRecordPreview.ambiguousSkipped.map((item, idx) => (
                      <li key={`ambig-${idx}`}>{item.reason}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {newRecordPreview.excludedResultThresholds.length > 0 ? (
                <div
                  className={styles.excludedThresholdsBox}
                  data-testid="excluded-thresholds-notice"
                >
                  <p className={styles.fieldLabel}>以下结果阈值不会继承到新建记录：</p>
                  <ul className={styles.excludedThresholdList} role="list">
                    {newRecordPreview.excludedResultThresholds.map((cond) => (
                      <li key={cond.id} className={`${styles.badge} ${styles.badgeWarning}`}>
                        {cond.label}
                      </li>
                    ))}
                  </ul>
                  <p className={styles.fieldHint}>
                    实验测定值、范围阈值、单位与检出状态仅用于筛选已有记录，绝不会作为默认值自动填入新建记录。
                  </p>
                </div>
              ) : null}

              {newRecordPreview.nonAttributionScopeConditions.length > 0 ? (
                <div>
                  <p className={styles.fieldHint}>
                    以下范围筛选条件不会带入新建记录：
                    {newRecordPreview.nonAttributionScopeConditions
                      .map((c) => c.label)
                      .join('、')}
                    。
                  </p>
                </div>
              ) : null}

              {activeNewRecordAlert ? (
                <div className={styles.alertBox} role="alert">
                  {activeNewRecordAlert}
                </div>
              ) : null}
            </div>
          ) : null}
        </Dialog>
      ) : null}
    </div>
  )
}
