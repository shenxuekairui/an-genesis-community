import { StructuredFolders } from '../../views/find/StructuredSlot.tsx'
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import type { Folder, FolderCommand } from '../../../../contracts/catalog.ts'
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
import { AppShell, Dialog, type NavId } from '../../ui/index.ts'
import {
  CalendarView,
  type CalendarDayEntry,
  type CalendarDaySummary,
  type CalendarReturnState,
  type UndatedItem,
} from '../../views/calendar/index.ts'
import {
  RecordDetailView,
  type RestoreRecordPayload,
  type VersionConflictResolution,
  type VersionConflictState,
} from '../../views/detail/index.ts'
import {
  FindView,
  type FindErrorInput,
  type FindFilterChip,
  type FindFilters,
  type FindMode,
  type FindResultItem,
  type FindSearchRequest,
  type FindViewReturnState,
} from '../../views/find/index.ts'
import {
  LibraryView,
  validateFolderMutationResult,
  type FolderMutationReceiptBaseline,
  type LibraryFolderItem,
  type LibraryReturnState,
  type RecentLocationItem,
} from '../../views/library/index.ts'
import {
  OrganizeView,
  type UndoImpactPreview,
} from '../../views/organize/index.ts'
import {
  RevisionEvidenceWorkspace,
  validateCreateMutationReceipt,
  validatePatchMutationReceipt,
  type ActiveRevisionConflict,
  type RevisionEvidencePort,
  type RevisionEvidenceWorkspaceHandle,
  type RevisionResolutionOutcome,
  type SourcePagePreviewAsset,
} from '../revisions/index.ts'
import {
  buildCatalogScopeIdentity,
  buildDateAssignmentOccurred,
  buildDetailSourceSummaries,
  buildOrganizeRevisions,
  buildOrganizeSourceInput,
  buildSubsequentRevisions,
  cancelDetailRead,
  canonicalCatalogSourceRefKey,
  catalogTabForNavigation,
  deduplicateRecordAndEventSourceRefs,
  extractDisplayCode,
  extractRecordTitle,
  extractWorkspaceConflict,
  isAbortError,
  isCrossRecordConflictError,
  isValidGregorianIsoDate,
  libraryFiltersChanged,
  monthRangeForYearMonth,
  nextTabIndex,
  normalizeCatalogError,
  recordDetailToLibraryItem,
  recordDetailToOrganizeTarget,
  recordDetailToRevisionSnapshot,
  truncateCodePoints,
  validateCatalogRecordDetail,
  validateRecordCommandReceipts,
  validateUndoCommandReceipts,
} from './catalog-controller.ts'
import {
  buildOrganizeLocatorStatusNotice,
  extractPageFromLocator,
  formatManagedOrganizeOptionLabel,
  resolveFindOrganizeTarget,
  resolveFindRecordInspectTarget,
  selectOrganizePagePreviewAsset,
  type FindResultItemWithServerLocators,
} from './multi-image-locator.ts'
import type {
  CatalogDetailSubTab,
  CatalogFindOriginSnapshot,
  CatalogOriginContext,
  CatalogRevisionRecord,
  CatalogWorkspacePort,
  CatalogWorkspaceProps,
  CatalogWorkspaceSnapshot,
  CatalogWorkspaceTab,
} from './types.ts'
import styles from './catalog.module.css'

const DEFAULT_TODAY = '2026-12-23'
const DEFAULT_MONTH = '2026-12'

function notifySafely(fn: () => void): void {
  try {
    fn()
  } catch {
    // Observer errors must never corrupt committed catalog state.
  }
}

function createAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

function createInvalidReceiptError(): Error & { code: 'INVALID_RECEIPT' } {
  return Object.assign(new Error('INVALID_RECEIPT'), { code: 'INVALID_RECEIPT' as const })
}

function makeSourceVersionKey(sourceId: string, version: number): string {
  return `${sourceId}@${version}`
}

function extractSourceIdFromSelectionKey(selectionKey: string | null): string | null {
  if (!selectionKey) return null
  const atIdx = selectionKey.lastIndexOf('@')
  return atIdx > 0 ? selectionKey.slice(0, atIdx) : selectionKey
}

function extractFindItemVersion(item: FindResultItem): number | null {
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

function canonicalFindItemKey(item: FindResultItem): string {
  const ext = item as FindResultItemWithServerLocators
  const ver = extractFindItemVersion(item)
  const refSigs = (
    ext.matchedSourceRefs ??
    (ext.matchedSourceRef ? [ext.matchedSourceRef] : undefined) ??
    item.sourceRefs ??
    []
  )
    .map(canonicalCatalogSourceRefKey)
    .join('|')
  return `${item.kind}:${item.id}@${ver ?? ''}#${refSigs}`
}

type PendingOrganizeSwitch =
  | {
      readonly kind: 'select'
      readonly nextSourceKey: string
      readonly targetLabel: string
      readonly triggerEl: HTMLElement | null
    }
  | {
      readonly kind: 'find_jump'
      readonly item: FindResultItem
      readonly returnState: FindViewReturnState
      readonly originSnapshot: CatalogFindOriginSnapshot
      readonly invokeInspect: boolean
      readonly targetLabel: string
      readonly triggerEl: HTMLElement | null
    }
  | {
      readonly kind: 'imperative'
      readonly sourceId: string
      readonly targetLabel: string
      readonly triggerEl: HTMLElement | null
    }
  | {
      readonly kind: 'origin_back'
      readonly sourceKey: string
      readonly targetLabel: string
      readonly triggerEl: HTMLElement | null
    }

type MoveBaseline = {
  readonly recordId: string
  readonly fromFolderId: string
  readonly fromVersion: number
  readonly fromLabel: string
  readonly toFolderId: string
  readonly toVersion: number
  readonly toLabel: string
}

type PendingInspectTicket = {
  readonly scopeIdentity: string
  readonly scopeGeneration: number
  readonly recordId: string
  readonly ref: SourceRef
}

type InternalCatalogState = {
  readonly scopeIdentity: string
  readonly scopeGeneration: number
  readonly activeTab: CatalogWorkspaceTab
  readonly detailSubTab: CatalogDetailSubTab
  readonly detailResetSeq: number
  readonly a12ResetSeq: number
  readonly hasVisitedOrganize: boolean
  readonly folders: readonly Folder[]
  readonly records: readonly RecordDetail[]
  readonly recordsNextCursor: string | null
  readonly recordsDistinctRunCount: number
  readonly selectedFolderId: string | null
  readonly sources: readonly SourceDetail[]
  readonly recentLocations: readonly RecentLocationItem[]
  readonly libraryReturnState: LibraryReturnState | null
  readonly calendarMonth: string
  readonly calendarDate: string
  readonly calendarActiveTab: 'daily' | 'undated'
  readonly calendarTopicFilter: string | null
  readonly calendarEntriesByDate: Readonly<Record<string, readonly CalendarDayEntry[]>>
  readonly calendarDaySummaries: Readonly<Record<string, CalendarDaySummary>>
  readonly calendarUndatedItems: readonly UndatedItem[]
  readonly calendarTopics: readonly string[]
  readonly calendarReturnState: CalendarReturnState | null
  readonly searchQuery: string
  readonly searchMode: FindMode
  readonly searchFilters: FindFilters
  readonly suppressedAutoChipIds: readonly string[]
  readonly searchItems: readonly FindResultItem[]
  readonly searchNextCursor: string | null
  readonly searchDistinctRunCount: number
  readonly searchAsOf: string | null
  readonly searchScopeLabel: string | null
  readonly searchReturnState: FindViewReturnState | null
  readonly searchLoading: boolean
  readonly searchLoadingMore: boolean
  readonly searchError: FindErrorInput
  readonly organizeSourceKey: string | null
  readonly organizeActivePage: number | null
  readonly organizePreviewAmbiguous: boolean
  readonly organizePreparedPreview: SourcePagePreviewAsset | null
  readonly organizePinnedSource: SourceDetail | null
  readonly organizeSourcePinned: boolean
  readonly organizeRevisions: readonly CatalogRevisionRecord[]
  readonly organizeUndoImpact: UndoImpactPreview | null
  readonly organizeLocatorNotice: string | null
  readonly detailLocatorNotice: string | null
  readonly activeRecord: RecordDetail | null
  readonly activeRecordRevisions: readonly CatalogRevisionRecord[]
  readonly activeRecordSources: readonly SourceDetail[]
  readonly activeRecordPageAssets: readonly SourcePagePreviewAsset[]
  readonly activeConflictA12: ActiveRevisionConflict | null
  readonly activeConflictG05: VersionConflictState | null
  readonly originContext: CatalogOriginContext | null
  readonly catalogLoading: boolean
  readonly detailLoading: boolean
  readonly loadingMoreRecords: boolean
  readonly errorMessage: string | null
  readonly statusNotice: string | null
  readonly moveDialogOpen: boolean
  readonly moveTriggerEl: HTMLElement | null
  readonly moveRecordId: string
  readonly moveFromFolderId: string
  readonly moveToFolderId: string
  readonly moveBaseline: MoveBaseline | null
  readonly moveSubmitting: boolean
  readonly moveError: string | null
  readonly pendingRecordSwitch: {
    readonly targetRecordId: string
    readonly targetLabel: string
    readonly triggerEl: HTMLElement | null
    readonly options?: {
      readonly subTab?: CatalogDetailSubTab | undefined
      readonly origin?: CatalogOriginContext | undefined
      readonly inspectRef?: SourceRef | undefined
      readonly inspectFindItem?: FindResultItem | undefined
    } | undefined
  } | null
  readonly pendingOrganizeSwitch: PendingOrganizeSwitch | null
}

function createInitialState(
  scopeIdentity: string,
  scopeGeneration: number,
  initialTab: CatalogWorkspaceTab,
  todayDate: string,
): InternalCatalogState {
  const validToday = isValidGregorianIsoDate(todayDate)
  const safeDate = validToday ? todayDate : DEFAULT_TODAY
  const safeMonth = validToday ? todayDate.slice(0, 7) : DEFAULT_MONTH
  return {
    scopeIdentity,
    scopeGeneration,
    activeTab: initialTab,
    detailSubTab: 'detail',
    detailResetSeq: 0,
    a12ResetSeq: 0,
    hasVisitedOrganize: initialTab === 'organize',
    folders: [],
    records: [],
    recordsNextCursor: null,
    recordsDistinctRunCount: 0,
    selectedFolderId: null,
    sources: [],
    recentLocations: [],
    libraryReturnState: null,
    calendarMonth: safeMonth,
    calendarDate: safeDate,
    calendarActiveTab: 'daily',
    calendarTopicFilter: null,
    calendarEntriesByDate: {},
    calendarDaySummaries: {},
    calendarUndatedItems: [],
    calendarTopics: [],
    calendarReturnState: null,
    searchQuery: '',
    searchMode: 'smart',
    searchFilters: {},
    suppressedAutoChipIds: [],
    searchItems: [],
    searchNextCursor: null,
    searchDistinctRunCount: 0,
    searchAsOf: null,
    searchScopeLabel: null,
    searchReturnState: null,
    searchLoading: false,
    searchLoadingMore: false,
    searchError: null,
    organizeSourceKey: null,
    organizeActivePage: null,
    organizePreviewAmbiguous: false,
    organizePreparedPreview: null,
    organizePinnedSource: null,
    organizeSourcePinned: false,
    organizeRevisions: [],
    organizeUndoImpact: null,
    organizeLocatorNotice: null,
    detailLocatorNotice: null,
    activeRecord: null,
    activeRecordRevisions: [],
    activeRecordSources: [],
    activeRecordPageAssets: [],
    activeConflictA12: null,
    activeConflictG05: null,
    originContext: null,
    catalogLoading: false,
    detailLoading: false,
    loadingMoreRecords: false,
    errorMessage: null,
    statusNotice: null,
    moveDialogOpen: false,
    moveTriggerEl: null,
    moveRecordId: '',
    moveFromFolderId: '',
    moveToFolderId: '',
    moveBaseline: null,
    moveSubmitting: false,
    moveError: null,
    pendingRecordSwitch: null,
    pendingOrganizeSwitch: null,
  }
}

function buildSnapshotFromState(s: InternalCatalogState): CatalogWorkspaceSnapshot {
  return Object.freeze({
    scopeIdentity: s.scopeIdentity,
    activeTab: s.activeTab,
    detailSubTab: s.detailSubTab,
    selectedFolderId: s.selectedFolderId,
    folderCount: s.folders.filter((f) => !f.removed).length,
    recordCount: s.records.length,
    distinctRunCount: s.recordsDistinctRunCount,
    searchQuery: s.searchQuery,
    searchResultCount: s.searchItems.length,
    searchDistinctRunCount: s.searchDistinctRunCount,
    calendarMonth: s.calendarMonth,
    calendarDate: s.calendarDate,
    undatedCount: s.calendarUndatedItems.length,
    activeRecordId: s.activeRecord?.recordId ?? null,
    activeRecordVersion: s.activeRecord?.version ?? null,
    hasActiveConflict: s.activeConflictA12 !== null || s.activeConflictG05 !== null,
    organizeSourceId: extractSourceIdFromSelectionKey(s.organizeSourceKey),
    loading: s.catalogLoading || s.detailLoading || s.searchLoading,
    errorMessage: s.errorMessage,
  })
}

function makeMoveBaseline(
  folders: readonly Folder[],
  recordId: string,
  fromFolderId: string,
  toFolderId: string,
): MoveBaseline | null {
  const from = folders.find((f) => !f.removed && f.id === fromFolderId)
  const to = folders.find((f) => !f.removed && f.id === toFolderId)
  if (!recordId || !from || !to || from.id === to.id) return null
  return {
    recordId,
    fromFolderId: from.id,
    fromVersion: from.version,
    fromLabel: from.label,
    toFolderId: to.id,
    toVersion: to.version,
    toLabel: to.label,
  }
}

const SVG_DATA_URL_RE = /^\s*data:image\/svg\+xml/i

function isValidPreparedOrganizePreviewAsset(
  raw: unknown,
  expectedSourceId: string,
  expectedVersion: number,
  expectedPage: number,
): raw is SourcePagePreviewAsset {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  if (obj.sourceId !== expectedSourceId) return false
  if (obj.version !== expectedVersion) return false
  if (obj.page !== expectedPage) return false
  if (typeof obj.imageUrl !== 'string') return false
  const trimmedUrl = obj.imageUrl.trim()
  if (trimmedUrl.length === 0 || SVG_DATA_URL_RE.test(trimmedUrl)) return false
  if (typeof obj.rawWidth !== 'number' || !Number.isFinite(obj.rawWidth) || obj.rawWidth <= 0) {
    return false
  }
  if (typeof obj.rawHeight !== 'number' || !Number.isFinite(obj.rawHeight) || obj.rawHeight <= 0) {
    return false
  }
  if (obj.orientation !== 1) return false
  return true
}

const WORKSPACE_TABS: readonly { readonly id: CatalogWorkspaceTab, readonly label: string }[] = [
  { id: 'library', label: '实验库与目录' },
  { id: 'calendar', label: '每日记录' },
  { id: 'find', label: '全局查找' },
  { id: 'organize', label: '待整理与拆合' },
  { id: 'detail', label: '详情与证据' },
]

const DETAIL_SUBTABS: readonly CatalogDetailSubTab[] = ['detail', 'evidence', 'revisions']

export function CatalogWorkspace({
  scopeKey,
  port,
  initialTab = 'library',
  todayDate = DEFAULT_TODAY,
  pinnedViews = [],
  disputesByRecordId,
  offline = false,
  readOnly = false,
  saveState,
  embedInShell = true,
  eyebrow = '个人空间 · 目录与查询',
  controllerRef,
  onResolveDispute,
  onConflictResolved,
  onOpenCapture,
  onInspectSourceRef,
  onError,
}: CatalogWorkspaceProps) {
  const baseId = useId()
  const scopeIdentity = buildCatalogScopeIdentity(scopeKey)
  const [trackedPort, setTrackedPort] = useState<CatalogWorkspacePort | null>(port)
  const [state, setState] = useState<InternalCatalogState>(() =>
    createInitialState(scopeIdentity, 1, initialTab, todayDate),
  )

  // Synchronous StrictMode-pure reset on account/scope or port switch (zero cross-account leak frame!)
  if (state.scopeIdentity !== scopeIdentity || trackedPort !== port) {
    if (trackedPort !== port) {
      setTrackedPort(port)
    }
    setState(createInitialState(scopeIdentity, state.scopeGeneration + 1, initialTab, todayDate))
  }

  // Stable observer callback refs so inline callbacks NEVER re-trigger bootstrap or reset folder selection
  const onErrorRef = useRef(onError)
  const onConflictResolvedRef = useRef(onConflictResolved)
  const onInspectSourceRefRef = useRef(onInspectSourceRef)
  const onOpenCaptureRef = useRef(onOpenCapture)
  const onResolveDisputeRef = useRef(onResolveDispute)

  useLayoutEffect(() => {
    onErrorRef.current = onError
    onConflictResolvedRef.current = onConflictResolved
    onInspectSourceRefRef.current = onInspectSourceRef
    onOpenCaptureRef.current = onOpenCapture
    onResolveDisputeRef.current = onResolveDispute
  }, [onError, onConflictResolved, onInspectSourceRef, onOpenCapture, onResolveDispute])

  const scopeEpochRef = useRef<number>(1)
  const lastScopeIdentityRef = useRef<string>(scopeIdentity)
  const liveStateRef = useRef<InternalCatalogState>(state)
  const liveHandleRef = useRef<{ identity: string, generation: number, mounted: boolean }>({
    identity: state.scopeIdentity,
    generation: state.scopeGeneration,
    mounted: true,
  })
  const boundSnapshotsRef = useRef<Map<string, CatalogWorkspaceSnapshot>>(new Map())

  const bootstrapAbortRef = useRef<AbortController | null>(null)
  const loadMoreAbortRef = useRef<AbortController | null>(null)
  const searchAbortRef = useRef<AbortController | null>(null)
  const calendarAbortRef = useRef<AbortController | null>(null)
  const detailAbortRef = useRef<AbortController | null>(null)
  const detailReloadAbortRef = useRef<AbortController | null>(null)
  const detailAncillaryAbortRef = useRef<AbortController | null>(null)
  // Separate abort slots so concurrent Detail edit save vs event append vs save-as-new NEVER kill each other!
  const detailEditAbortRef = useRef<AbortController | null>(null)
  const detailEventAbortRef = useRef<AbortController | null>(null)
  const detailCreateAbortRef = useRef<AbortController | null>(null)
  const mutationAbortRef = useRef<AbortController | null>(null)
  const moveAbortRef = useRef<AbortController | null>(null)
  const organizeRevAbortRef = useRef<AbortController | null>(null)
  const organizePinnedAbortRef = useRef<AbortController | null>(null)
  const organizePreviewAbortRef = useRef<AbortController | null>(null)
  const undoImpactAbortRef = useRef<AbortController | null>(null)

  const bootstrapSeqRef = useRef<number>(0)
  const searchSeqRef = useRef<number>(0)
  const calendarSeqRef = useRef<number>(0)
  const detailSeqRef = useRef<number>(0)
  const detailAncillarySeqRef = useRef<number>(0)
  const detailRecordSessionSeqRef = useRef<number>(0)
  const catalogMutationEpochRef = useRef<number>(0)
  const organizeRevSeqRef = useRef<number>(0)
  const organizePinnedSeqRef = useRef<number>(0)
  const organizePreviewSeqRef = useRef<number>(0)
  const undoImpactSeqRef = useRef<number>(0)
  const loadingMoreRef = useRef<boolean>(false)
  const moveSubmittingRef = useRef<boolean>(false)
  const inFlightWritesRef = useRef<number>(0)
  const activeDetailWriteControllersRef = useRef<Set<AbortController>>(new Set())
  const sessionInvalidatedRef = useRef<boolean>(false)
  const lastCalendarInFlightRef = useRef<{ month: string, topic: string | null, epoch: number } | null>(null)

  const revisionsHandleRef = useRef<RevisionEvidenceWorkspaceHandle | null>(null)
  const detailEditorPanelRef = useRef<HTMLDivElement | null>(null)
  const organizePanelRef = useRef<HTMLDivElement | null>(null)
  const dirtySwitchStayBtnRef = useRef<HTMLButtonElement | null>(null)
  const organizeDirtySwitchStayBtnRef = useRef<HTMLButtonElement | null>(null)
  const tabButtonRefs = useRef<Partial<Record<CatalogWorkspaceTab, HTMLButtonElement | null>>>({})
  const detailSubTabRefs = useRef<Partial<Record<CatalogDetailSubTab, HTMLButtonElement | null>>>({})
  const pendingInspectRef = useRef<PendingInspectTicket | null>(null)

  const trackInFlightWrite = useCallback(
    async <T,>(reqEpoch: number, work: () => Promise<T>): Promise<T> => {
      if (scopeEpochRef.current === reqEpoch) {
        inFlightWritesRef.current += 1
      }
      try {
        return await work()
      } catch (err) {
        if (scopeEpochRef.current === reqEpoch && !isAbortError(err)) {
          const code = normalizeCatalogError(err).code
          if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') {
            sessionInvalidatedRef.current = true
          }
        }
        throw err
      } finally {
        if (scopeEpochRef.current === reqEpoch) {
          inFlightWritesRef.current = Math.max(0, inFlightWritesRef.current - 1)
        }
      }
    },
    [],
  )

  const trackDetailWrite = useCallback(
    async <T,>(
      controller: AbortController,
      reqEpoch: number,
      work: () => Promise<T>,
    ): Promise<T> => {
      if (scopeEpochRef.current === reqEpoch) {
        activeDetailWriteControllersRef.current.add(controller)
      }
      try {
        return await trackInFlightWrite(reqEpoch, work)
      } finally {
        activeDetailWriteControllersRef.current.delete(controller)
      }
    },
    [trackInFlightWrite],
  )

  const captureActiveDetailDraftSignature = useCallback((): string => {
    const live = liveStateRef.current
    const rec = live.activeRecord
    const panel = detailEditorPanelRef.current
    const fieldValues: string[] = []
    if (panel) {
      const inputs = panel.querySelectorAll<
        HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement
      >('textarea, input, select')
      for (const el of inputs) {
        if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
          fieldValues.push(`${el.id}:${el.checked ? '1' : '0'}`)
        } else {
          fieldValues.push(`${el.id}:${el.value}`)
        }
      }
    }
    return JSON.stringify([
      rec?.recordId ?? null,
      rec?.version ?? null,
      live.activeConflictA12?.currentVersion ?? null,
      live.activeConflictG05?.currentVersion ?? null,
      activeDetailWriteControllersRef.current.size,
      fieldValues,
    ])
  }, [])

  const hasActiveDetailUnsavedWork = useCallback((): boolean => {
    const live = liveStateRef.current
    if (!live.activeRecord) return false
    if (live.activeConflictA12 !== null || live.activeConflictG05 !== null) return true
    if (activeDetailWriteControllersRef.current.size > 0) return true
    const panel = detailEditorPanelRef.current
    if (!panel) return false
    // Strictly inspect RecordDetailView's editor header dirty badge — NEVER scan whole panel.textContent
    // (a saved record body containing the literal phrase "有未保存修改" MUST NOT trigger false dirty blocks!).
    const saveBtn = panel.querySelector<HTMLButtonElement>('[data-testid="save-record-btn"]')
    const editorForm = saveBtn?.closest('form') ?? panel.querySelector('form[aria-labelledby]')
    const dirtyBadge = editorForm?.firstElementChild?.querySelector(':scope > span')
    if (dirtyBadge?.textContent?.trim() === '有未保存修改') return true
    const eventArea = panel.querySelector<HTMLTextAreaElement>('[id$="-event-body"]')
    if (eventArea && eventArea.value.trim().length > 0) return true
    const restoreArea = panel.querySelector<HTMLTextAreaElement>('[id$="-restore-reason"]')
    if (restoreArea && restoreArea.value.trim().length > 0) return true
    return false
  }, [])

  const hasActiveOrganizeUnsavedWork = useCallback((): boolean => {
    const panel = organizePanelRef.current
    if (!panel) return false
    const textareas = panel.querySelectorAll<HTMLTextAreaElement>('textarea')
    for (const ta of textareas) {
      if (ta.value.trim().length > 0) return true
    }
    const reasonInputs = panel.querySelectorAll<HTMLInputElement>(
      'input[id$="-split-reason"], input[id$="-ref-reason"], input[id$="-archive-reason"], input[id$="-undo-reason"]',
    )
    for (const inp of reasonInputs) {
      if (inp.value.trim().length > 0) return true
    }
    if (panel.querySelector('[data-testid="split-part-1"]') !== null) return true
    if (
      panel.querySelector(
        'input[type="checkbox"][id*="-merge-target-"]:checked, input[type="checkbox"][id*="-ref-target-"]:checked, input[type="checkbox"][id*="-ref-seg-"]:checked, input[type="checkbox"][id*="-archive-target-"]:checked',
      ) !== null
    ) {
      return true
    }
    return false
  }, [])

  // Navigation may follow openRecord in the same turn, before detailLoading renders.
  // A conflict reload in the mounted editor is independent of the pending navigation.
  const cancelPendingOpen = useCallback(() => {
    if (!detailAbortRef.current) return
    cancelDetailRead(detailAbortRef, detailSeqRef)
    setState(prev => prev.detailLoading ? { ...prev, detailLoading: false } : prev)
  }, [])

  const abortDetailRecordMutations = useCallback(() => {
    detailRecordSessionSeqRef.current += 1
    detailEditAbortRef.current?.abort()
    detailEditAbortRef.current = null
    detailEventAbortRef.current?.abort()
    detailEventAbortRef.current = null
    detailCreateAbortRef.current?.abort()
    detailCreateAbortRef.current = null
    activeDetailWriteControllersRef.current.clear()
  }, [])

  const abortAllInFlight = useCallback(() => {
    pendingInspectRef.current = null
    bootstrapAbortRef.current?.abort()
    bootstrapAbortRef.current = null
    loadMoreAbortRef.current?.abort()
    loadMoreAbortRef.current = null
    searchAbortRef.current?.abort()
    searchAbortRef.current = null
    calendarAbortRef.current?.abort()
    calendarAbortRef.current = null
    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    detailReloadAbortRef.current?.abort()
    detailReloadAbortRef.current = null
    detailAncillaryAbortRef.current?.abort()
    detailAncillaryAbortRef.current = null
    abortDetailRecordMutations()
    mutationAbortRef.current?.abort()
    mutationAbortRef.current = null
    moveAbortRef.current?.abort()
    moveAbortRef.current = null
    organizeRevAbortRef.current?.abort()
    organizeRevAbortRef.current = null
    organizePinnedAbortRef.current?.abort()
    organizePinnedAbortRef.current = null
    organizePreviewAbortRef.current?.abort()
    organizePreviewAbortRef.current = null
    undoImpactAbortRef.current?.abort()
    undoImpactAbortRef.current = null
    loadingMoreRef.current = false
    moveSubmittingRef.current = false
    inFlightWritesRef.current = 0
    sessionInvalidatedRef.current = false
    lastCalendarInFlightRef.current = null
  }, [abortDetailRecordMutations])

  // Unmount-only lifetime tracker so scope switches never brick the new handle
  useLayoutEffect(() => {
    liveHandleRef.current = { ...liveHandleRef.current, mounted: true }
    return () => {
      liveHandleRef.current = { ...liveHandleRef.current, mounted: false }
      abortAllInFlight()
    }
  }, [abortAllInFlight])

  // Record per-(scopeIdentity, scopeGeneration) snapshot so stale handles NEVER read another scope's live state
  useLayoutEffect(() => {
    liveStateRef.current = state
    liveHandleRef.current = {
      identity: state.scopeIdentity,
      generation: state.scopeGeneration,
      mounted: true,
    }
    const key = `${state.scopeIdentity}#${state.scopeGeneration}`
    boundSnapshotsRef.current.set(key, buildSnapshotFromState(state))
    if (boundSnapshotsRef.current.size > 16) {
      const oldest = boundSnapshotsRef.current.keys().next().value
      if (oldest !== undefined) boundSnapshotsRef.current.delete(oldest)
    }
  }, [state])

  // Keep RevisionEvidenceWorkspace panel synchronized & strictly scope/record-check pendingInspectRef (F1-1!)
  useLayoutEffect(() => {
    if (state.activeTab !== 'detail' || !state.activeRecord || !revisionsHandleRef.current) {
      return
    }
    if (state.detailSubTab === 'evidence' || state.detailSubTab === 'revisions') {
      revisionsHandleRef.current.focusPanel(state.detailSubTab)
    }
    if (state.detailSubTab === 'evidence' && pendingInspectRef.current) {
      const ticket = pendingInspectRef.current
      pendingInspectRef.current = null
      if (
        ticket.scopeIdentity === state.scopeIdentity &&
        ticket.scopeGeneration === state.scopeGeneration &&
        ticket.recordId === state.activeRecord.recordId
      ) {
        revisionsHandleRef.current.inspectSourceRef(ticket.ref)
      }
    }
  }, [
    state.activeTab,
    state.detailSubTab,
    state.activeRecord,
    state.scopeIdentity,
    state.scopeGeneration,
    state.a12ResetSeq,
  ])

  const reportError = useCallback((err: unknown) => {
    const mapped = normalizeCatalogError(err)
    if (mapped.code === 'SESSION_EXPIRED' || mapped.code === 'STALE_SESSION') {
      sessionInvalidatedRef.current = true
    }
    const handler = onErrorRef.current
    if (handler) notifySafely(() => handler(mapped.code, mapped.message))
    return mapped
  }, [])

  /**
   * Loads full ancillary metadata (revisions, pinned+all source versions, page preview assets)
   * for a given RecordDetail, covering BOTH record.sourceRefs and record.events[].sourceRefs (F3-2 / F3-3).
   */
  const loadRecordAncillary = useCallback(
    async (
      record: RecordDetail,
      signal: AbortSignal,
    ): Promise<{
      readonly revisions: readonly CatalogRevisionRecord[]
      readonly sources: readonly SourceDetail[]
      readonly pageAssets: readonly SourcePagePreviewAsset[]
    }> => {
      if (!port) {
        return { revisions: [], sources: [], pageAssets: [] }
      }
      const revisions = port.listRecordRevisions
        ? await port.listRecordRevisions(record.recordId, signal).catch((err) => {
            if (isAbortError(err)) throw err
            return [] as readonly CatalogRevisionRecord[]
          })
        : []

      signal.throwIfAborted()

      const sourceIdSet = new Set<string>()
      const pinnedPairs: { sourceId: string, version: number }[] = []
      const seenPair = new Set<string>()
      const allRefs = deduplicateRecordAndEventSourceRefs(record)
      for (const ref of allRefs) {
        sourceIdSet.add(ref.sourceId)
        const k = makeSourceVersionKey(ref.sourceId, ref.version)
        if (!seenPair.has(k)) {
          seenPair.add(k)
          pinnedPairs.push({ sourceId: ref.sourceId, version: ref.version })
        }
      }

      const loadedSources: SourceDetail[] = []
      const seenLoaded = new Set<string>()
      if (port.listSourceVersions && sourceIdSet.size > 0) {
        const lists = await Promise.all(
          Array.from(sourceIdSet).map((sid) =>
            port.listSourceVersions!(sid, signal).catch((err) => {
              if (isAbortError(err)) throw err
              return [] as readonly SourceDetail[]
            }),
          ),
        )
        for (const arr of lists) {
          for (const s of arr) {
            const k = makeSourceVersionKey(s.sourceId, s.version)
            if (!seenLoaded.has(k)) {
              seenLoaded.add(k)
              loadedSources.push(s)
            }
          }
        }
      }
      if (port.readSourceVersion && pinnedPairs.length > 0) {
        const singles = await Promise.all(
          pinnedPairs
            .filter((p) => !seenLoaded.has(makeSourceVersionKey(p.sourceId, p.version)))
            .map((p) =>
              port
                .readSourceVersion!(p.sourceId, p.version, signal)
                .catch((err) => {
                  if (isAbortError(err)) throw err
                  return null
                }),
            ),
        )
        for (const s of singles) {
          if (!s) continue
          const k = makeSourceVersionKey(s.sourceId, s.version)
          if (!seenLoaded.has(k)) {
            seenLoaded.add(k)
            loadedSources.push(s)
          }
        }
      }
      // Also include any matching exact-version sources cached in state
      for (const cached of liveStateRef.current.sources) {
        const k = makeSourceVersionKey(cached.sourceId, cached.version)
        if (sourceIdSet.has(cached.sourceId) && !seenLoaded.has(k)) {
          seenLoaded.add(k)
          loadedSources.push(cached)
        }
      }

      signal.throwIfAborted()

      const pageAssets: SourcePagePreviewAsset[] = []
      if (port.getPagePreviewAssets) {
        for (const src of loadedSources) {
          pageAssets.push(...port.getPagePreviewAssets(src.sourceId, src.version))
        }
      }

      return { revisions, sources: loadedSources, pageAssets }
    },
    [port],
  )

  const syncActiveRecordFromPort = useCallback(
    async (
      recordId: string,
      reqEpoch: number,
      reqScope: string,
      options?: { readonly bumpDetailReset?: boolean | undefined, readonly minVersion?: number | undefined },
    ) => {
      if (!port) return
      if (reqEpoch !== scopeEpochRef.current || reqScope !== lastScopeIdentityRef.current) return
      const reqRecordSessionSeq = detailRecordSessionSeqRef.current
      const seq = detailAncillarySeqRef.current + 1
      detailAncillarySeqRef.current = seq
      detailAncillaryAbortRef.current?.abort()
      const controller = new AbortController()
      detailAncillaryAbortRef.current = controller

      try {
        const raw = await port.readRecord(recordId, controller.signal)
        if (
          controller.signal.aborted ||
          detailAncillarySeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          return
        }
        const effectiveMinVersion = Math.max(
          options?.minVersion ?? 1,
          liveStateRef.current.activeRecord?.recordId === recordId
            ? liveStateRef.current.activeRecord.version
            : 1,
        )
        const validated = validateCatalogRecordDetail(raw, recordId, effectiveMinVersion)
        if (!validated) return
        const ancillary = await loadRecordAncillary(validated, controller.signal)
        if (
          controller.signal.aborted ||
          detailAncillarySeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          return
        }
        setState((prev) => {
          if (
            prev.scopeIdentity !== reqScope ||
            prev.activeRecord?.recordId !== recordId ||
            detailRecordSessionSeqRef.current !== reqRecordSessionSeq
          ) {
            return prev
          }
          // R2-REG-1: strictly enforce monotonic version floor — never downgrade activeRecord!
          if (validated.version < prev.activeRecord.version) {
            return prev
          }
          const prevCombinedSig = deduplicateRecordAndEventSourceRefs(prev.activeRecord)
            .map(canonicalCatalogSourceRefKey)
            .join('|')
          const nextCombinedSig = deduplicateRecordAndEventSourceRefs(validated)
            .map(canonicalCatalogSourceRefKey)
            .join('|')
          const shouldRefreshA12 =
            prev.activeConflictA12 === null && prevCombinedSig !== nextCombinedSig
          return {
            ...prev,
            activeRecord: validated,
            activeRecordRevisions: ancillary.revisions,
            activeRecordSources: ancillary.sources,
            activeRecordPageAssets: ancillary.pageAssets,
            ...(options?.bumpDetailReset ? { detailResetSeq: prev.detailResetSeq + 1 } : {}),
            ...(shouldRefreshA12 ? { a12ResetSeq: prev.a12ResetSeq + 1 } : {}),
          }
        })
      } catch (err) {
        if (isAbortError(err)) return
        // Non-blocking background sync of activeRecord ancillary data
      }
    },
    [loadRecordAncillary, port],
  )

  const loadCalendarFor = useCallback(
    async (
      yearMonth: string,
      topicLabel: string | null,
      overrideEpoch?: number,
      overrideScope?: string,
      force = false,
    ) => {
      if (!port) return
      const reqEpoch = overrideEpoch ?? scopeEpochRef.current
      const reqScope = overrideScope ?? lastScopeIdentityRef.current
      if (reqEpoch !== scopeEpochRef.current || reqScope !== lastScopeIdentityRef.current) {
        return
      }
      if (
        !force &&
        lastCalendarInFlightRef.current &&
        calendarAbortRef.current &&
        !calendarAbortRef.current.signal.aborted &&
        lastCalendarInFlightRef.current.month === yearMonth &&
        lastCalendarInFlightRef.current.topic === topicLabel &&
        lastCalendarInFlightRef.current.epoch === reqEpoch
      ) {
        return
      }

      const seq = calendarSeqRef.current + 1
      calendarSeqRef.current = seq
      calendarAbortRef.current?.abort()
      const controller = new AbortController()
      calendarAbortRef.current = controller
      lastCalendarInFlightRef.current = { month: yearMonth, topic: topicLabel, epoch: reqEpoch }

      const range = monthRangeForYearMonth(yearMonth)
      try {
        const res = await port.getCalendar(
          {
            from: range.from,
            to: range.to,
            ...(topicLabel ? { topicLabel } : {}),
          },
          controller.signal,
        )
        if (
          controller.signal.aborted ||
          calendarSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        lastCalendarInFlightRef.current = null
        setState((prev) => {
          if (prev.scopeIdentity !== reqScope) return prev
          return {
            ...prev,
            calendarEntriesByDate: res.entriesByDate,
            calendarDaySummaries: res.daySummaries,
            calendarUndatedItems: res.undatedItems,
            calendarTopics: res.availableTopics ? [...res.availableTopics] : prev.calendarTopics,
          }
        })
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          calendarSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        lastCalendarInFlightRef.current = null
        const mapped = reportError(err)
        setState((prev) =>
          prev.scopeIdentity === reqScope ? { ...prev, errorMessage: mapped.message } : prev,
        )
      }
    },
    [port, reportError],
  )

  const executeSearch = useCallback(
    async (
      request: FindSearchRequest,
      append: boolean,
      overrideEpoch?: number,
      overrideScope?: string,
      suppressedChipIdsOverride?: readonly string[],
    ) => {
      if (!port) return
      const reqEpoch = overrideEpoch ?? scopeEpochRef.current
      const reqScope = overrideScope ?? lastScopeIdentityRef.current
      if (reqEpoch !== scopeEpochRef.current || reqScope !== lastScopeIdentityRef.current) {
        return
      }
      const seq = searchSeqRef.current + 1
      searchSeqRef.current = seq
      searchAbortRef.current?.abort()
      const controller = new AbortController()
      searchAbortRef.current = controller

      const queryChanged = request.query !== liveStateRef.current.searchQuery
      const effectiveSuppressed =
        suppressedChipIdsOverride !== undefined
          ? suppressedChipIdsOverride
          : queryChanged
            ? []
            : liveStateRef.current.suppressedAutoChipIds

      setState((prev) => {
        if (prev.scopeIdentity !== reqScope) return prev
        return {
          ...prev,
          searchQuery: request.query,
          searchMode: request.mode,
          searchFilters: request.filters,
          suppressedAutoChipIds: effectiveSuppressed,
          searchLoading: !append,
          searchLoadingMore: append,
          searchError: null,
        }
      })

      try {
        const res = await port.search(request, controller.signal)
        if (
          controller.signal.aborted ||
          searchSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        setState((prev) => {
          if (prev.scopeIdentity !== reqScope) return prev
          const suppressedSet = new Set(effectiveSuppressed)
          const filteredParsedChips = (res.parsedChips ?? []).filter(
            (chip) => !suppressedSet.has(chip.id),
          )
          const mergedChips: readonly FindFilterChip[] | undefined =
            filteredParsedChips.length > 0
              ? [
                  ...(request.filters.chips ?? []).filter((c) => !c.autoParsed),
                  ...filteredParsedChips,
                ]
              : request.filters.chips
          const existingKeys = new Set(prev.searchItems.map(canonicalFindItemKey))
          const nextItems = append
            ? [
                ...prev.searchItems,
                ...res.items.filter((candidate) => !existingKeys.has(canonicalFindItemKey(candidate))),
              ]
            : res.items
          return {
            ...prev,
            searchFilters: mergedChips
              ? { ...request.filters, chips: mergedChips }
              : request.filters,
            searchItems: nextItems,
            searchNextCursor: res.nextCursor,
            searchDistinctRunCount: res.distinctRunCount,
            searchAsOf: res.asOf,
            searchScopeLabel: res.scopeLabel ?? null,
            searchLoading: false,
            searchLoadingMore: false,
            searchError: null,
          }
        })
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          searchSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        const mapped = reportError(err)
        setState((prev) => {
          if (prev.scopeIdentity !== reqScope) return prev
          return {
            ...prev,
            searchLoading: false,
            searchLoadingMore: false,
            searchError: { code: mapped.code, message: mapped.message },
          }
        })
      }
    },
    [port, reportError],
  )

  const refreshCatalogData = useCallback(
    async (
      folderIdOverride?: string | null,
      overrideEpoch?: number,
      overrideScope?: string,
    ) => {
      if (!port) return
      const reqEpoch = overrideEpoch ?? scopeEpochRef.current
      const reqScope = overrideScope ?? lastScopeIdentityRef.current
      if (reqEpoch !== scopeEpochRef.current || reqScope !== lastScopeIdentityRef.current) {
        return
      }
      const seq = bootstrapSeqRef.current + 1
      bootstrapSeqRef.current = seq
      const searchSeqAtStart = searchSeqRef.current
      bootstrapAbortRef.current?.abort()
      loadMoreAbortRef.current?.abort()
      loadMoreAbortRef.current = null
      loadingMoreRef.current = false
      const controller = new AbortController()
      bootstrapAbortRef.current = controller

      const folderFilter =
        folderIdOverride !== undefined
          ? folderIdOverride
          : liveStateRef.current.selectedFolderId

      setState((prev) =>
        prev.scopeIdentity === reqScope
          ? { ...prev, catalogLoading: true, loadingMoreRecords: false, errorMessage: null }
          : prev,
      )

      try {
        const [folders, recordPage, sources] = await Promise.all([
          port.listFolders(controller.signal),
          port.listRecords(
            {
              ...(folderFilter ? { folderId: folderFilter } : {}),
              limit: 50,
            },
            controller.signal,
          ),
          port.listSources ? port.listSources(controller.signal) : Promise.resolve([]),
        ])
        if (
          controller.signal.aborted ||
          bootstrapSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }

        let updatedActiveRec: RecordDetail | null = null
        setState((prev) => {
          if (prev.scopeIdentity !== reqScope) return prev
          const validFolder =
            folderFilter && folders.some((f) => !f.removed && f.id === folderFilter)
              ? folderFilter
              : null
          const prevKey = prev.organizeSourceKey
          const matchedSource = prevKey
            ? sources.find(
                (s) =>
                  makeSourceVersionKey(s.sourceId, s.version) === prevKey ||
                  (!prevKey.includes('@') && s.sourceId === prevKey),
              )
            : undefined
          const prevOrganizeDetail = prevKey
            ? prev.organizePinnedSource &&
              makeSourceVersionKey(
                prev.organizePinnedSource.sourceId,
                prev.organizePinnedSource.version,
              ) === prevKey
              ? prev.organizePinnedSource
              : prev.sources.find(
                  (s) =>
                    makeSourceVersionKey(s.sourceId, s.version) === prevKey ||
                    (!prevKey.includes('@') && s.sourceId === prevKey),
                )
            : undefined
          // Data-safety ②: if another peer advanced A@1 -> A@2 while user has an unsaved Organize draft on A@1,
          // retain A@1's SourceDetail in organizePinnedSource so OrganizeView NEVER unmounts or snaps to A@2!
          const preserveDraftSource =
            !matchedSource &&
            Boolean(prevKey && prevOrganizeDetail && hasActiveOrganizeUnsavedWork())
          const nextOrgSourceKey = matchedSource
            ? makeSourceVersionKey(matchedSource.sourceId, matchedSource.version)
            : preserveDraftSource && prevOrganizeDetail
              ? makeSourceVersionKey(prevOrganizeDetail.sourceId, prevOrganizeDetail.version)
              : prev.organizeSourcePinned
                ? prevKey
                : sources[0]
                  ? makeSourceVersionKey(sources[0].sourceId, sources[0].version)
                  : null
          const nextPinnedSource = preserveDraftSource
            ? prevOrganizeDetail!
            : prev.organizePinnedSource

          // F2-3 + R2-REG-1: sync activeRecord strictly monotonically (NEVER downgrade to a lagging listRecords version!)
          let nextActiveRecord = prev.activeRecord
          if (prev.activeRecord) {
            const freshMatch = recordPage.items.find(
              (r) => r.recordId === prev.activeRecord!.recordId,
            )
            if (
              freshMatch &&
              (freshMatch.version > prev.activeRecord.version ||
                (freshMatch.version === prev.activeRecord.version &&
                  freshMatch.revisionId !== prev.activeRecord.revisionId))
            ) {
              nextActiveRecord = freshMatch
              updatedActiveRec = freshMatch
            }
          }

          const monotonicRecords = prev.activeRecord
            ? recordPage.items.map((r) =>
                r.recordId === prev.activeRecord!.recordId &&
                r.version < prev.activeRecord!.version
                  ? prev.activeRecord!
                  : r,
              )
            : recordPage.items

          return {
            ...prev,
            folders,
            records: monotonicRecords,
            recordsNextCursor: recordPage.nextCursor,
            recordsDistinctRunCount: recordPage.distinctRunCount,
            selectedFolderId: validFolder,
            sources,
            organizeSourceKey: nextOrgSourceKey,
            organizePinnedSource: nextPinnedSource,
            activeRecord: nextActiveRecord,
            catalogLoading: false,
            errorMessage: null,
          }
        })

        // F3-3 + R2-REG-1: if activeRecord advanced during catalog refresh, reload its ancillary sources/assets/revisions with monotonic floor!
        if (updatedActiveRec) {
          const advanced = updatedActiveRec as RecordDetail
          void syncActiveRecordFromPort(advanced.recordId, reqEpoch, reqScope, {
            minVersion: advanced.version,
          })
        }

        if (
          controller.signal.aborted ||
          bootstrapSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        const liveBeforeCal = liveStateRef.current
        await loadCalendarFor(
          liveBeforeCal.calendarMonth,
          liveBeforeCal.calendarTopicFilter,
          reqEpoch,
          reqScope,
          true,
        )
        if (
          controller.signal.aborted ||
          bootstrapSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        // Data-safety ③: if a newer search started/completed while refreshCatalogData / loadCalendarFor was awaiting,
        // NEVER replay stale pre-await query A over newer query B!
        if (searchSeqRef.current !== searchSeqAtStart) {
          return
        }
        const freshLive = liveStateRef.current
        if (freshLive.activeTab === 'find' || freshLive.searchQuery.trim().length > 0) {
          await executeSearch(
            {
              query: freshLive.searchQuery,
              mode: freshLive.searchMode,
              filters: freshLive.searchFilters,
            },
            false,
            reqEpoch,
            reqScope,
          )
        }
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          bootstrapSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        const mapped = reportError(err)
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? { ...prev, catalogLoading: false, errorMessage: mapped.message }
            : prev,
        )
      }
    },
    [
      executeSearch,
      hasActiveOrganizeUnsavedWork,
      loadCalendarFor,
      port,
      reportError,
      syncActiveRecordFromPort,
    ],
  )

  const refreshOrganizeRevisions = useCallback(
    async (
      sourceKeyOrId: string | null,
      extraRecordIds?: readonly string[],
      overrideEpoch?: number,
      overrideScope?: string,
    ) => {
      const sourceId = extractSourceIdFromSelectionKey(sourceKeyOrId)
      if (!port?.listRecordRevisions || !sourceId) return
      const reqEpoch = overrideEpoch ?? scopeEpochRef.current
      const reqScope = overrideScope ?? lastScopeIdentityRef.current
      if (reqEpoch !== scopeEpochRef.current || reqScope !== lastScopeIdentityRef.current) {
        return
      }
      const seq = organizeRevSeqRef.current + 1
      organizeRevSeqRef.current = seq
      organizeRevAbortRef.current?.abort()
      const controller = new AbortController()
      organizeRevAbortRef.current = controller

      const targetIds = new Set<string>(extraRecordIds ?? [])
      for (const rec of liveStateRef.current.records) {
        const directRef = rec.sourceRefs.some((ref) => ref.sourceId === sourceId)
        const eventRef = rec.events.some(
          (ev) => ev.sourceRefs?.some((ref) => ref.sourceId === sourceId) ?? false,
        )
        if (directRef || eventRef) {
          targetIds.add(rec.recordId)
        }
      }

      if (targetIds.size === 0) {
        setState((prev) =>
          prev.scopeIdentity === reqScope ? { ...prev, organizeRevisions: [] } : prev,
        )
        return
      }

      try {
        const perRecordLists = await Promise.all(
          Array.from(targetIds).map((rid) =>
            port.listRecordRevisions!(rid, controller.signal).catch((err) => {
              if (isAbortError(err)) throw err
              return [] as readonly CatalogRevisionRecord[]
            }),
          ),
        )
        if (
          controller.signal.aborted ||
          organizeRevSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        const deduped = new Map<string, CatalogRevisionRecord>()
        for (const list of perRecordLists) {
          for (const rev of list) {
            if (!deduped.has(rev.revisionId)) {
              deduped.set(rev.revisionId, rev)
            }
          }
        }
        const sorted = Array.from(deduped.values()).sort((a, b) => {
          if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1
          if (a.version !== b.version) return b.version - a.version
          return a.revisionId.localeCompare(b.revisionId)
        })
        setState((prev) =>
          prev.scopeIdentity === reqScope ? { ...prev, organizeRevisions: sorted } : prev,
        )
      } catch (err) {
        if (isAbortError(err)) return
        // Non-blocking revision history refresh
      }
    },
    [port],
  )

  /**
   * Transactional record open (F1-1 / F2-2 / F3-3):
   * Never clears the previously open record's 409 conflict or aborts its mutations until the
   * target record loads & validates cleanly; binds pendingInspectRef strictly to (scope, gen, recordId).
   */
  const openRecordDetail = useCallback(
    async (
      recordId: string,
      options?: {
        readonly subTab?: CatalogDetailSubTab | undefined
        readonly origin?: CatalogOriginContext | undefined
        readonly inspectRef?: SourceRef | undefined
        readonly inspectFindItem?: FindResultItem | undefined
        readonly preserveConflict?: boolean | undefined
        readonly bumpDetailReset?: boolean | undefined
        readonly forceDiscardDirty?: boolean | undefined
        readonly discardBaselineSignature?: string | undefined
      },
    ) => {
      if (!port) return
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqGen = liveStateRef.current.scopeGeneration
      const activeRec = liveStateRef.current.activeRecord
      const isSameRecord = activeRec?.recordId === recordId

      // Data-safety ④: re-opening the SAME record while it has an unresolved 409 conflict
      // MUST NEVER implicitly clear the conflict or overwrite activeRecord!
      if (
        isSameRecord &&
        !options?.forceDiscardDirty &&
        (liveStateRef.current.activeConflictA12 !== null ||
          liveStateRef.current.activeConflictG05 !== null)
      ) {
        let sameRecLocatorNotice: string | null = liveStateRef.current.detailLocatorNotice
        if (options?.inspectRef) {
          pendingInspectRef.current = {
            scopeIdentity: reqScope,
            scopeGeneration: reqGen,
            recordId,
            ref: options.inspectRef,
          }
          sameRecLocatorNotice = null
        } else if (options?.inspectFindItem) {
          const pinnedSourceMap = new Map<string, SourceDetail>()
          for (const s of liveStateRef.current.sources) {
            pinnedSourceMap.set(makeSourceVersionKey(s.sourceId, s.version), s)
          }
          for (const s of liveStateRef.current.activeRecordSources) {
            pinnedSourceMap.set(makeSourceVersionKey(s.sourceId, s.version), s)
          }
          const resolvedInspect = resolveFindRecordInspectTarget(
            options.inspectFindItem,
            pinnedSourceMap,
          )
          if (resolvedInspect.status === 'resolved') {
            pendingInspectRef.current = {
              scopeIdentity: reqScope,
              scopeGeneration: reqGen,
              recordId,
              ref: resolvedInspect.ref,
            }
            sameRecLocatorNotice = null
          } else if (resolvedInspect.status === 'ambiguous') {
            sameRecLocatorNotice = resolvedInspect.notice
          }
        }
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? {
                ...prev,
                activeTab: 'detail',
                detailSubTab: options?.subTab ?? prev.detailSubTab,
                ...(options?.origin ? { originContext: options.origin } : {}),
                detailLocatorNotice: sameRecLocatorNotice,
                detailLoading: false,
              }
            : prev,
        )
        return
      }

      // R2-RES-1: never silently discard unsaved edits or an active 409 conflict when switching to a different record!
      if (
        activeRec &&
        !isSameRecord &&
        !options?.forceDiscardDirty &&
        hasActiveDetailUnsavedWork()
      ) {
        const targetRec = liveStateRef.current.records.find((r) => r.recordId === recordId)
        const targetCode = targetRec ? extractDisplayCode(targetRec) : undefined
        const targetTitle = targetRec
          ? extractRecordTitle(targetRec, targetCode)
          : recordId.slice(0, 8)
        const triggerEl =
          typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? {
                ...prev,
                pendingRecordSwitch: {
                  targetRecordId: recordId,
                  targetLabel: targetCode ? `${targetCode} · ${targetTitle}` : targetTitle,
                  triggerEl,
                  options: {
                    subTab: options?.subTab,
                    origin: options?.origin,
                    inspectRef: options?.inspectRef,
                    inspectFindItem: options?.inspectFindItem,
                  },
                },
              }
            : prev,
        )
        return
      }

      const seq = detailSeqRef.current + 1
      detailSeqRef.current = seq
      detailReloadAbortRef.current?.abort()
      detailReloadAbortRef.current = null
      detailAbortRef.current?.abort()
      const controller = new AbortController()
      detailAbortRef.current = controller

      pendingInspectRef.current = null

      setState((prev) => {
        if (prev.scopeIdentity !== reqScope) return prev
        return {
          ...prev,
          ...(isSameRecord ? { activeTab: 'detail', detailSubTab: options?.subTab ?? prev.detailSubTab } : {}),
          ...(isSameRecord && options?.origin ? { originContext: options.origin } : {}),
          detailLoading: true,
          errorMessage: null,
        }
      })

      try {
        const rawRecord = await port.readRecord(recordId, controller.signal)
        if (
          controller.signal.aborted ||
          detailSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        const record = validateCatalogRecordDetail(rawRecord, recordId)
        if (!record) {
          const mapped = reportError(createInvalidReceiptError())
          setState((prev) =>
            prev.scopeIdentity === reqScope
              ? { ...prev, detailLoading: false, errorMessage: mapped.message }
              : prev,
          )
          return
        }

        const ancillary = await loadRecordAncillary(record, controller.signal)
        if (
          controller.signal.aborted ||
          detailSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }

        // Data-safety ①a & post-discard ①: re-check active record unsaved work AFTER slow readRecord/ancillary finishes!
        // Even after clicking "放弃未保存修改并切换", if user returned to A while B was loading and made NEW edits
        // (draft signature diverged from discardBaselineSignature), keep A intact and re-open confirmation dialog!
        const latestActiveRec = liveStateRef.current.activeRecord
        const stillDirtyAfterLoad =
          latestActiveRec !== null &&
          latestActiveRec.recordId !== record.recordId &&
          hasActiveDetailUnsavedWork()
        const draftChangedSinceDiscard =
          options?.forceDiscardDirty === true &&
          options.discardBaselineSignature !== undefined &&
          captureActiveDetailDraftSignature() !== options.discardBaselineSignature
        if (stillDirtyAfterLoad && (!options?.forceDiscardDirty || draftChangedSinceDiscard)) {
          const targetCode = extractDisplayCode(record)
          const targetTitle = extractRecordTitle(record, targetCode)
          setState((prev) =>
            prev.scopeIdentity === reqScope
              ? {
                  ...prev,
                  detailLoading: false,
                  pendingRecordSwitch: {
                    targetRecordId: record.recordId,
                    targetLabel: targetCode ? `${targetCode} · ${targetTitle}` : targetTitle,
                    triggerEl: null,
                    options: {
                      subTab: options?.subTab,
                      origin: options?.origin,
                      inspectRef: options?.inspectRef,
                      inspectFindItem: options?.inspectFindItem,
                    },
                  },
                }
              : prev,
          )
          return
        }

        // Only now that target record loaded cleanly and switch is confirmed: abort previous record's mutations if record changed
        if (latestActiveRec?.recordId !== recordId) {
          abortDetailRecordMutations()
        }

        // Bind pendingInspectRef strictly AFTER target record succeeded & scoped to (scope, gen, recordId)!
        let nextDetailLocatorNotice: string | null = null
        if (options?.inspectRef) {
          pendingInspectRef.current = {
            scopeIdentity: reqScope,
            scopeGeneration: reqGen,
            recordId: record.recordId,
            ref: options.inspectRef,
          }
        } else if (options?.inspectFindItem) {
          const pinnedSourceMap = new Map<string, SourceDetail>()
          for (const s of liveStateRef.current.sources) {
            pinnedSourceMap.set(makeSourceVersionKey(s.sourceId, s.version), s)
          }
          for (const s of ancillary.sources) {
            pinnedSourceMap.set(makeSourceVersionKey(s.sourceId, s.version), s)
          }
          const resolvedInspect = resolveFindRecordInspectTarget(
            options.inspectFindItem,
            pinnedSourceMap,
          )
          if (resolvedInspect.status === 'resolved') {
            pendingInspectRef.current = {
              scopeIdentity: reqScope,
              scopeGeneration: reqGen,
              recordId: record.recordId,
              ref: resolvedInspect.ref,
            }
          } else if (resolvedInspect.status === 'ambiguous') {
            nextDetailLocatorNotice = resolvedInspect.notice
          }
        }

        const code = extractDisplayCode(record)
        const title = extractRecordTitle(record, code)
        const recentEntry: RecentLocationItem = {
          id: record.recordId,
          label: code ? `${code} · ${title}` : title,
          subtitle: `v${record.version}`,
          kind: 'record',
          visitedAt: record.modifiedAt,
        }

        setState((prev) => {
          if (prev.scopeIdentity !== reqScope) return prev
          const switchingRecord = prev.activeRecord?.recordId !== record.recordId
          // Data-safety ④: never implicitly clear an unresolved 409 conflict when re-opening the same recordId!
          const hasUnresolvedConflictOnSameRecord =
            !switchingRecord &&
            (prev.activeConflictA12 !== null || prev.activeConflictG05 !== null)
          if (hasUnresolvedConflictOnSameRecord && !options?.forceDiscardDirty) {
            return {
              ...prev,
              activeTab: 'detail',
              detailSubTab: options?.subTab ?? prev.detailSubTab,
              ...(options?.origin ? { originContext: options.origin } : {}),
              detailLocatorNotice: nextDetailLocatorNotice,
              detailLoading: false,
            }
          }
          const shouldClearConflict = switchingRecord
          const isStaleSameRecord =
            !switchingRecord && prev.activeRecord !== null && record.version < prev.activeRecord.version
          const effectiveRecord = isStaleSameRecord ? prev.activeRecord! : record
          const dedupedRecent = [
            recentEntry,
            ...prev.recentLocations.filter((r) => r.id !== recentEntry.id),
          ].slice(0, 8)
          return {
            ...prev,
            activeTab: 'detail',
            detailSubTab: options?.subTab ?? 'detail',
            ...(options?.origin ? { originContext: options.origin } : {}),
            activeRecord: effectiveRecord,
            ...(isStaleSameRecord
              ? {}
              : {
                  activeRecordRevisions: ancillary.revisions,
                  activeRecordSources: ancillary.sources,
                  activeRecordPageAssets: ancillary.pageAssets,
                }),
            detailLocatorNotice: nextDetailLocatorNotice,
            pendingRecordSwitch: null,
            ...(shouldClearConflict ? { activeConflictA12: null, activeConflictG05: null } : {}),
            ...(options?.bumpDetailReset && !isStaleSameRecord
              ? { detailResetSeq: prev.detailResetSeq + 1 }
              : {}),
            recentLocations: dedupedRecent,
            detailLoading: false,
            errorMessage: null,
          }
        })
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          detailSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        pendingInspectRef.current = null
        const mapped = reportError(err)
        // F2-2: keep previously open record & its active 409 conflict intact on load failure!
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? { ...prev, detailLoading: false, errorMessage: mapped.message }
            : prev,
        )
      } finally {
        if (detailAbortRef.current === controller) detailAbortRef.current = null
      }
    },
    [
      abortDetailRecordMutations,
      captureActiveDetailDraftSignature,
      hasActiveDetailUnsavedWork,
      loadRecordAncillary,
      port,
      reportError,
    ],
  )

  // Synchronously abort old requests & bootstrap on scopeIdentity or port change
  useLayoutEffect(() => {
    lastScopeIdentityRef.current = scopeIdentity
    scopeEpochRef.current += 1
    bootstrapSeqRef.current += 1
    searchSeqRef.current += 1
    calendarSeqRef.current += 1
    detailSeqRef.current += 1
    detailAncillarySeqRef.current += 1
    detailRecordSessionSeqRef.current += 1
    catalogMutationEpochRef.current = 0
    organizeRevSeqRef.current += 1
    organizePinnedSeqRef.current += 1
    organizePreviewSeqRef.current += 1
    undoImpactSeqRef.current += 1
    abortAllInFlight()

    const currentEpoch = scopeEpochRef.current
    if (port) {
      void refreshCatalogData(null, currentEpoch, scopeIdentity)
    }

    return () => {
      scopeEpochRef.current += 1
      abortAllInFlight()
    }
  }, [scopeIdentity, port, abortAllInFlight, refreshCatalogData])

  // Auto-load organize revisions on initial mount (initialTab="organize"), clicks, keyboard nav, or source/record changes
  const activeOrganizeSourceId = extractSourceIdFromSelectionKey(state.organizeSourceKey)
  const organizeLinkedKey = useMemo(() => {
    if (!activeOrganizeSourceId) return ''
    return state.records
      .filter(
        (r) =>
          r.sourceRefs.some((ref) => ref.sourceId === activeOrganizeSourceId) ||
          r.events.some(
            (ev) => ev.sourceRefs?.some((ref) => ref.sourceId === activeOrganizeSourceId) ?? false,
          ),
      )
      .map((r) => `${r.recordId}@${r.version}`)
      .join(',')
  }, [activeOrganizeSourceId, state.records])

  useLayoutEffect(() => {
    if (state.activeTab !== 'organize' || !state.organizeSourceKey || !port?.listRecordRevisions) {
      return
    }
    void refreshOrganizeRevisions(state.organizeSourceKey)
  }, [state.activeTab, state.organizeSourceKey, organizeLinkedKey, port, refreshOrganizeRevisions])

  // Imperative handle strictly bound to (scopeIdentity, scopeGeneration) — stale handles NEVER leak live Beta state!
  const boundIdentity = state.scopeIdentity
  const boundGeneration = state.scopeGeneration
  const initialBoundSnapshot = buildSnapshotFromState(state)

  const selectWorkspaceTab = useCallback((tab: CatalogWorkspaceTab, clearError = false) => {
    if (tab !== 'detail') cancelPendingOpen()
    setState((prev) =>
      prev.scopeIdentity === boundIdentity && prev.scopeGeneration === boundGeneration
        ? {
            ...prev,
            activeTab: tab,
            hasVisitedOrganize: prev.hasVisitedOrganize || tab === 'organize',
            errorMessage: clearError ? null : prev.errorMessage,
          }
        : prev,
    )
  }, [boundIdentity, boundGeneration, cancelPendingOpen])

  useImperativeHandle(
    controllerRef,
    () => {
      const boundKey = `${boundIdentity}#${boundGeneration}`
      const isCurrent = (): boolean => {
        const live = liveHandleRef.current
        return live.mounted && live.identity === boundIdentity && live.generation === boundGeneration
      }
      return {
        getState: () => {
          if (isCurrent()) {
            return buildSnapshotFromState(liveStateRef.current)
          }
          return boundSnapshotsRef.current.get(boundKey) ?? initialBoundSnapshot
        },
        canLeave: () => {
          // Stale handle, unmounted component, signed-out (port === null), or explicitly invalidated session:
          // never block host forced unmount, cross-tab logout, or beforeunload.
          if (!isCurrent()) return true
          if (!port || sessionInvalidatedRef.current) return true
          if (inFlightWritesRef.current > 0 || moveSubmittingRef.current) return false
          const revState = revisionsHandleRef.current?.getState()
          if (revState?.submitting || revState?.hasActiveConflict) return false
          if (hasActiveDetailUnsavedWork()) return false
          if (hasActiveOrganizeUnsavedWork()) return false
          return true
        },
        openTab: (tab) => {
          if (!isCurrent()) return
          selectWorkspaceTab(tab, true)
        },
        openRecord: async (recordId, subTab) => {
          if (!isCurrent()) return
          await openRecordDetail(recordId, { subTab })
        },
        openOrganize: (sourceId) => {
          if (!isCurrent()) return
          cancelPendingOpen()
          const live = liveStateRef.current
          const matched = sourceId
            ? live.sources.find(
                (s) =>
                  makeSourceVersionKey(s.sourceId, s.version) === sourceId ||
                  (!sourceId.includes('@') && s.sourceId === sourceId),
              )
            : undefined
          const nextKey = matched
            ? makeSourceVersionKey(matched.sourceId, matched.version)
            : sourceId ?? live.organizeSourceKey
          const curDetail = activeOrganizeSourceDetailRef.current
          const curKey = curDetail
            ? makeSourceVersionKey(curDetail.sourceId, curDetail.version)
            : live.organizeSourceKey
          const changedSource = Boolean(sourceId && nextKey !== curKey)
          if (changedSource && hasActiveOrganizeUnsavedWork()) {
            const label = matched
              ? matched.source.kind === 'managed'
                ? formatManagedOrganizeOptionLabel(matched)
                : matched.source.kind === 'text'
                  ? `文本 v${matched.version}`
                  : `外链 v${matched.version}`
              : sourceId!.slice(0, 8)
            setState((prev) =>
              prev.scopeIdentity === boundIdentity && prev.scopeGeneration === boundGeneration
                ? {
                    ...prev,
                    pendingOrganizeSwitch: {
                      kind: 'imperative',
                      sourceId: sourceId!,
                      targetLabel: label,
                      triggerEl: null,
                    },
                  }
                : prev,
            )
            return
          }
          organizePinnedAbortRef.current?.abort()
          organizePinnedAbortRef.current = null
          organizePinnedSeqRef.current += 1
          setState((prev) => {
            if (prev.scopeIdentity !== boundIdentity || prev.scopeGeneration !== boundGeneration) {
              return prev
            }
            const nextMatched = sourceId
              ? prev.sources.find(
                  (s) =>
                    makeSourceVersionKey(s.sourceId, s.version) === sourceId ||
                    (!sourceId.includes('@') && s.sourceId === sourceId),
                )
              : undefined
            const resolvedNextKey = nextMatched
              ? makeSourceVersionKey(nextMatched.sourceId, nextMatched.version)
              : sourceId ?? prev.organizeSourceKey
            const didChange = resolvedNextKey !== prev.organizeSourceKey
            const keepPinned =
              prev.organizePinnedSource &&
              makeSourceVersionKey(
                prev.organizePinnedSource.sourceId,
                prev.organizePinnedSource.version,
              ) === resolvedNextKey
                ? prev.organizePinnedSource
                : null
            return {
              ...prev,
              activeTab: 'organize',
              hasVisitedOrganize: true,
              organizeSourceKey: resolvedNextKey,
              organizeSourcePinned: false,
              organizePreviewAmbiguous: false,
              ...(didChange
                ? {
                    organizePinnedSource: keepPinned,
                    organizeActivePage: null,
                    organizePreparedPreview: null,
                  }
                : {}),
              organizeUndoImpact: null,
              organizeLocatorNotice: null,
              pendingOrganizeSwitch: null,
            }
          })
          if (sourceId) void refreshOrganizeRevisions(sourceId)
        },
        runSearch: async (query, mode = 'smart') => {
          if (!isCurrent()) return
          selectWorkspaceTab('find')
          await executeSearch({ query, mode, filters: {} }, false)
        },
        refresh: async () => {
          if (!isCurrent()) return
          await refreshCatalogData()
        },
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      boundIdentity,
      boundGeneration,
      selectWorkspaceTab,
      cancelPendingOpen,
      port,
      hasActiveDetailUnsavedWork,
      hasActiveOrganizeUnsavedWork,
      openRecordDetail,
      refreshOrganizeRevisions,
      executeSearch,
      refreshCatalogData,
    ],
  )

  // Derived view models — strictly keyed by exact (sourceId, version)!
  const sourceByKey = useMemo(() => {
    const map = new Map<string, SourceDetail>()
    for (const s of state.sources) {
      map.set(makeSourceVersionKey(s.sourceId, s.version), s)
    }
    return map
  }, [state.sources])

  const activeFolders = useMemo(
    () => state.folders.filter((f) => !f.removed),
    [state.folders],
  )

  const movableRecords = useMemo(
    () =>
      state.records.filter(
        (r) =>
          activeFolders.some((f) => f.recordIds.includes(r.recordId)) &&
          activeFolders.some((f) => !f.recordIds.includes(r.recordId)),
      ),
    [state.records, activeFolders],
  )

  const libraryFolders: readonly LibraryFolderItem[] = useMemo(
    () => activeFolders.map((f) => ({ ...f })),
    [activeFolders],
  )

  const libraryRecords = useMemo(
    () => state.records.map((r) => recordDetailToLibraryItem(r, activeFolders, sourceByKey)),
    [state.records, activeFolders, sourceByKey],
  )

  const organizeTargetRecords = useMemo(
    () => state.records.map((r) => recordDetailToOrganizeTarget(r, activeFolders)),
    [state.records, activeFolders],
  )

  const organizeSourceOptions = useMemo(() => {
    const pinned = state.organizePinnedSource
    if (!pinned) return state.sources
    const pinnedKey = makeSourceVersionKey(pinned.sourceId, pinned.version)
    if (state.sources.some((s) => makeSourceVersionKey(s.sourceId, s.version) === pinnedKey)) {
      return state.sources
    }
    return [pinned, ...state.sources]
  }, [state.sources, state.organizePinnedSource])

  const activeOrganizeSourceDetail = useMemo(() => {
    if (state.organizeSourceKey) {
      const exact = organizeSourceOptions.find(
        (s) => makeSourceVersionKey(s.sourceId, s.version) === state.organizeSourceKey,
      )
      if (exact) return exact
      if (!state.organizeSourceKey.includes('@')) {
        const byId = organizeSourceOptions.find((s) => s.sourceId === state.organizeSourceKey)
        if (byId) return byId
      }
      if (state.organizeSourcePinned) return null
    } else if (state.organizeSourcePinned) {
      return null
    }
    return state.sources[0] ?? null
  }, [organizeSourceOptions, state.sources, state.organizeSourceKey, state.organizeSourcePinned])

  const organizeEffectiveTargetPage = useMemo(() => {
    if (
      !activeOrganizeSourceDetail ||
      activeOrganizeSourceDetail.source.kind !== 'managed' ||
      state.organizePreviewAmbiguous
    ) {
      return null
    }
    if (state.organizeActivePage !== null) return state.organizeActivePage
    return activeOrganizeSourceDetail.source.files.length > 0 ? 1 : null
  }, [activeOrganizeSourceDetail, state.organizeActivePage, state.organizePreviewAmbiguous])

  const activeOrganizeSourceDetailRef = useRef<SourceDetail | null>(activeOrganizeSourceDetail)
  activeOrganizeSourceDetailRef.current = activeOrganizeSourceDetail

  const organizePreviewSourceId = activeOrganizeSourceDetail?.sourceId ?? null
  const organizePreviewSourceVersion = activeOrganizeSourceDetail?.version ?? null
  const organizePreviewSourceKind = activeOrganizeSourceDetail?.source.kind ?? null
  const organizePreviewPageCount =
    activeOrganizeSourceDetail?.source.kind === 'managed'
      ? activeOrganizeSourceDetail.source.files.length
      : 0

  // Async upright preview preparation strictly for Organize preview (never alters EvidenceLocatorPanel assets!).
  useEffect(() => {
    organizePreviewAbortRef.current?.abort()
    organizePreviewAbortRef.current = null
    const seq = organizePreviewSeqRef.current + 1
    organizePreviewSeqRef.current = seq

    const sourceDetail = activeOrganizeSourceDetailRef.current
    if (
      !port?.prepareOrganizePreview ||
      state.activeTab !== 'organize' ||
      state.organizePreviewAmbiguous ||
      !sourceDetail ||
      sourceDetail.source.kind !== 'managed' ||
      organizeEffectiveTargetPage === null ||
      organizeEffectiveTargetPage < 1 ||
      organizeEffectiveTargetPage > sourceDetail.source.files.length
    ) {
      return
    }

    const targetSourceId = sourceDetail.sourceId
    const targetVersion = sourceDetail.version
    const targetPage = organizeEffectiveTargetPage

    const prepared = liveStateRef.current.organizePreparedPreview
    if (
      prepared &&
      prepared.sourceId === targetSourceId &&
      prepared.version === targetVersion &&
      prepared.page === targetPage &&
      prepared.orientation === 1
    ) {
      return
    }

    const syncAssets = port.getPagePreviewAssets
      ? port.getPagePreviewAssets(targetSourceId, targetVersion)
      : []
    const syncRes = selectOrganizePagePreviewAsset(sourceDetail, syncAssets, targetPage)
    const needsPrepare =
      syncRes.status === 'missing' ||
      (syncRes.status === 'ready' && syncRes.asset.orientation !== 1)
    if (!needsPrepare) {
      return
    }

    const reqEpoch = scopeEpochRef.current
    const reqScope = lastScopeIdentityRef.current
    const controller = new AbortController()
    organizePreviewAbortRef.current = controller

    void port
      .prepareOrganizePreview(targetSourceId, targetVersion, targetPage, controller.signal)
      .then((rawAsset) => {
        if (
          controller.signal.aborted ||
          organizePreviewSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        if (
          !isValidPreparedOrganizePreviewAsset(rawAsset, targetSourceId, targetVersion, targetPage)
        ) {
          return
        }
        setState((prev) => {
          if (
            prev.scopeIdentity !== reqScope ||
            prev.activeTab !== 'organize' ||
            prev.organizePreviewAmbiguous
          ) {
            return prev
          }
          const expectedKey = makeSourceVersionKey(targetSourceId, targetVersion)
          const curKey = prev.organizeSourceKey
          const matchesSource =
            curKey === expectedKey ||
            (!curKey?.includes('@') && curKey === targetSourceId) ||
            (!curKey &&
              !prev.organizeSourcePinned &&
              prev.sources[0] &&
              makeSourceVersionKey(prev.sources[0].sourceId, prev.sources[0].version) ===
                expectedKey)
          if (!matchesSource) return prev
          const curPage = prev.organizeActivePage ?? 1
          if (curPage !== targetPage) return prev
          const updatedNotice =
            prev.organizeLocatorNotice &&
            prev.organizeLocatorNotice.includes('当前页面暂无可用预览图')
              ? prev.organizeLocatorNotice.replace(
                  '，当前页面暂无可用预览图（未回退显示第 1 页）',
                  '',
                )
              : prev.organizeLocatorNotice
          return {
            ...prev,
            organizePreparedPreview: rawAsset,
            organizeLocatorNotice: updatedNotice,
          }
        })
      })
      .catch(() => {
        // Ignore aborted/failed optional preview fetches without disrupting Organize drafts
      })

    return () => {
      controller.abort()
      if (organizePreviewAbortRef.current === controller) {
        organizePreviewAbortRef.current = null
      }
      organizePreviewSeqRef.current += 1
    }
  }, [
    port,
    state.activeTab,
    state.scopeIdentity,
    state.scopeGeneration,
    state.organizePreviewAmbiguous,
    organizePreviewSourceId,
    organizePreviewSourceVersion,
    organizePreviewSourceKind,
    organizePreviewPageCount,
    organizeEffectiveTargetPage,
  ])

  const organizeSourceInput = useMemo(() => {
    if (!activeOrganizeSourceDetail) return null
    const syncAssets = port?.getPagePreviewAssets
      ? port.getPagePreviewAssets(
          activeOrganizeSourceDetail.sourceId,
          activeOrganizeSourceDetail.version,
        )
      : []
    const prepared = state.organizePreparedPreview
    const effectiveAssets =
      prepared &&
      !state.organizePreviewAmbiguous &&
      organizeEffectiveTargetPage !== null &&
      prepared.sourceId === activeOrganizeSourceDetail.sourceId &&
      prepared.version === activeOrganizeSourceDetail.version &&
      prepared.page === organizeEffectiveTargetPage &&
      prepared.orientation === 1
        ? [
            ...syncAssets.filter(
              (a) =>
                !(
                  a.sourceId === prepared.sourceId &&
                  a.version === prepared.version &&
                  a.page === prepared.page
                ),
            ),
            prepared,
          ]
        : syncAssets
    return buildOrganizeSourceInput(
      activeOrganizeSourceDetail,
      effectiveAssets,
      state.organizePreviewAmbiguous ? 'ambiguous' : (state.organizeActivePage ?? undefined),
    )
  }, [
    activeOrganizeSourceDetail,
    port,
    state.organizeActivePage,
    state.organizePreviewAmbiguous,
    state.organizePreparedPreview,
    organizeEffectiveTargetPage,
  ])

  // F3-1: merge activeRecordSources + authorized space sources so records with sourceRefs: [] can still pick sources!
  const effectiveDetailSources = useMemo(() => {
    const map = new Map<string, SourceDetail>()
    for (const s of state.activeRecordSources) {
      map.set(makeSourceVersionKey(s.sourceId, s.version), s)
    }
    for (const s of state.sources) {
      const k = makeSourceVersionKey(s.sourceId, s.version)
      if (!map.has(k)) map.set(k, s)
    }
    return Array.from(map.values())
  }, [state.activeRecordSources, state.sources])

  const effectiveDetailPageAssets = useMemo(() => {
    const out: SourcePagePreviewAsset[] = [...state.activeRecordPageAssets]
    if (!port?.getPagePreviewAssets) return out
    const loadedSourceKeys = new Set(
      state.activeRecordSources.map((s) => makeSourceVersionKey(s.sourceId, s.version)),
    )
    for (const s of state.sources) {
      const k = makeSourceVersionKey(s.sourceId, s.version)
      if (loadedSourceKeys.has(k)) continue
      out.push(...port.getPagePreviewAssets(s.sourceId, s.version))
    }
    return out
  }, [state.activeRecordPageAssets, state.activeRecordSources, state.sources, port])

  // F3-2: enrich view model passed to A12 so event-level sourceRefs are visible in EvidenceLocatorPanel!
  const detailRecordForA12 = useMemo(() => {
    if (!state.activeRecord) return null
    const combinedRefs = deduplicateRecordAndEventSourceRefs(state.activeRecord)
    if (combinedRefs.length === state.activeRecord.sourceRefs.length) {
      return state.activeRecord
    }
    return {
      ...state.activeRecord,
      sourceRefs: [...combinedRefs],
    }
  }, [state.activeRecord])

  const detailSourceSummaries = useMemo(
    () =>
      state.activeRecord
        ? buildDetailSourceSummaries(state.activeRecord, effectiveDetailSources)
        : [],
    [state.activeRecord, effectiveDetailSources],
  )

  const detailSubsequentRevisions = useMemo(
    () => buildSubsequentRevisions(state.activeRecordRevisions),
    [state.activeRecordRevisions],
  )

  // Data-safety ④: disambiguate duplicate FindResultItem ids (e.g. same sourceId at multiple versions)
  // so FindView keys, selection, keyboard navigation, and lightbox never collide across versions.
  const findDisplayMapping = useMemo(() => {
    const idCounts = new Map<string, number>()
    for (const item of state.searchItems) {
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
      for (const item of state.searchItems) {
        originalByDisplayId.set(item.id, item)
      }
      return { displayItems: state.searchItems, originalByDisplayId }
    }
    const usedIds = new Set<string>()
    const displayItems = state.searchItems.map((item, idx) => {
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
      return {
        ...item,
        id: displayId,
      }
    })
    return { displayItems, originalByDisplayId }
  }, [state.searchItems])

  const captureFindOriginSnapshot = useCallback((): CatalogFindOriginSnapshot => {
    const live = liveStateRef.current
    return {
      query: live.searchQuery,
      mode: live.searchMode,
      filters: live.searchFilters,
      items: live.searchItems,
      nextCursor: live.searchNextCursor,
      distinctRunCount: live.searchDistinctRunCount,
      asOf: live.searchAsOf,
      scopeLabel: live.searchScopeLabel,
      suppressedAutoChipIds: live.suppressedAutoChipIds,
      mutationEpoch: catalogMutationEpochRef.current,
    }
  }, [])

  const applyOrganizeSourceSelection = useCallback((nextKey: string) => {
    undoImpactAbortRef.current?.abort()
    undoImpactAbortRef.current = null
    organizePinnedAbortRef.current?.abort()
    organizePinnedAbortRef.current = null
    organizePinnedSeqRef.current += 1
    organizePreviewAbortRef.current?.abort()
    organizePreviewAbortRef.current = null
    setState((prev) => ({
      ...prev,
      activeTab: 'organize',
      hasVisitedOrganize: true,
      organizeSourceKey: nextKey,
      organizeSourcePinned: false,
      organizePinnedSource:
        prev.organizePinnedSource &&
        makeSourceVersionKey(
          prev.organizePinnedSource.sourceId,
          prev.organizePinnedSource.version,
        ) === nextKey
          ? prev.organizePinnedSource
          : null,
      organizeActivePage: null,
      organizePreviewAmbiguous: false,
      organizePreparedPreview: null,
      organizeUndoImpact: null,
      organizeLocatorNotice: null,
      pendingOrganizeSwitch: null,
    }))
  }, [])

  // Folder mutation handler shared by LibraryView create/link/unlink/remove (with strict receipt validation!)
  const handleFolderMutation = useCallback(
    async (cmd: FolderCommand): Promise<Folder> => {
      if (!port) throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const controller = new AbortController()
      mutationAbortRef.current?.abort()
      mutationAbortRef.current = controller

      const snapshotFolders = liveStateRef.current.folders
      const existingFolder =
        cmd.action === 'create' ? undefined : snapshotFolders.find((f) => f.id === cmd.id)
      const baseline: FolderMutationReceiptBaseline =
        cmd.action === 'create'
          ? { existingFolderIds: snapshotFolders.map((f) => f.id) }
          : {
              kind: existingFolder?.kind,
              label: existingFolder?.label,
              recordIds: existingFolder?.recordIds,
            }

      const rawUpdated = await trackInFlightWrite(reqEpoch, () =>
        port.mutateFolder(cmd, controller.signal),
      )
      if (
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope
      ) {
        throw createAbortError()
      }

      const validation = validateFolderMutationResult(cmd, rawUpdated, baseline)
      if (!validation.ok || !validation.folder) {
        const err = createInvalidReceiptError()
        const mapped = reportError(err)
        setState((prev) =>
          prev.scopeIdentity === reqScope ? { ...prev, errorMessage: mapped.message } : prev,
        )
        throw err
      }
      const updated = validation.folder
      catalogMutationEpochRef.current += 1

      setState((prev) => {
        if (prev.scopeIdentity !== reqScope) return prev
        const exists = prev.folders.some((f) => f.id === updated.id)
        const nextFolders = exists
          ? prev.folders.map((f) => (f.id === updated.id ? updated : f))
          : [...prev.folders, updated]
        return {
          ...prev,
          folders: nextFolders,
          selectedFolderId:
            updated.removed && prev.selectedFolderId === updated.id
              ? null
              : prev.selectedFolderId,
          statusNotice:
            cmd.action === 'create'
              ? `已创建目录「${updated.label}」。`
              : cmd.action === 'remove'
                ? `已删除目录「${updated.label}」，所有记录均已保留。`
                : `已更新目录「${updated.label}」（v${updated.version}）。`,
          errorMessage: null,
        }
      })
      const nextFolderFilter =
        updated.removed && liveStateRef.current.selectedFolderId === updated.id
          ? null
          : undefined
      void refreshCatalogData(nextFolderFilter, reqEpoch, reqScope)
      return updated
    },
    [port, refreshCatalogData, reportError, trackInFlightWrite],
  )

  // Cross-folder move dialog handlers with frozen baseline & drift check
  const openMoveDialog = (triggerEl: HTMLElement | null) => {
    const movableRecord = movableRecords[0]
    const firstFrom = movableRecord
      ? activeFolders.find((f) => f.recordIds.includes(movableRecord.recordId))
      : undefined
    const firstTo =
      movableRecord && firstFrom
        ? activeFolders.find(
            (f) => f.id !== firstFrom.id && !f.recordIds.includes(movableRecord.recordId),
          )
        : undefined
    const baseline =
      movableRecord && firstFrom && firstTo
        ? makeMoveBaseline(activeFolders, movableRecord.recordId, firstFrom.id, firstTo.id)
        : null
    setState((prev) => ({
      ...prev,
      moveDialogOpen: true,
      moveTriggerEl: triggerEl,
      moveRecordId: movableRecord?.recordId ?? '',
      moveFromFolderId: firstFrom?.id ?? '',
      moveToFolderId: firstTo?.id ?? '',
      moveBaseline: baseline,
      moveSubmitting: false,
      moveError: null,
    }))
  }

  const handleConfirmMoveRecord = async () => {
    if (!port || moveSubmittingRef.current) return
    const { moveRecordId, moveFromFolderId, moveToFolderId, moveBaseline } = state
    const liveFrom = activeFolders.find((f) => f.id === moveFromFolderId)
    const liveTo = activeFolders.find((f) => f.id === moveToFolderId)
    if (!moveRecordId || !liveFrom || !liveTo || liveFrom.id === liveTo.id) {
      setState((prev) => ({ ...prev, moveError: '请选择有效的记录、原目录和目标目录。' }))
      return
    }
    if (
      !moveBaseline ||
      moveBaseline.recordId !== moveRecordId ||
      moveBaseline.fromFolderId !== liveFrom.id ||
      moveBaseline.toFolderId !== liveTo.id ||
      moveBaseline.fromVersion !== liveFrom.version ||
      moveBaseline.toVersion !== liveTo.version ||
      !liveFrom.recordIds.includes(moveRecordId) ||
      liveTo.recordIds.includes(moveRecordId)
    ) {
      setState((prev) => ({
        ...prev,
        moveBaseline: makeMoveBaseline(activeFolders, moveRecordId, liveFrom.id, liveTo.id),
        moveError: '目录成员或版本在打开窗口后已变化，已中止提交并刷新最新基线，请重新核对后再确认移动。',
      }))
      return
    }

    const reqEpoch = scopeEpochRef.current
    const reqScope = lastScopeIdentityRef.current
    moveSubmittingRef.current = true
    moveAbortRef.current?.abort()
    const controller = new AbortController()
    moveAbortRef.current = controller

    setState((prev) => ({ ...prev, moveSubmitting: true, moveError: null }))
    let linkedTargetDone = false

    const linkCmd: FolderCommand = {
      action: 'link',
      id: liveTo.id,
      baseVersion: moveBaseline.toVersion,
      recordIds: [moveRecordId],
    }
    const unlinkCmd: FolderCommand = {
      action: 'unlink',
      id: liveFrom.id,
      baseVersion: moveBaseline.fromVersion,
      recordIds: [moveRecordId],
    }

    try {
      if (port.moveRecordBetweenFolders) {
        const res = await port.moveRecordBetweenFolders(
          {
            recordId: moveRecordId,
            fromFolderId: liveFrom.id,
            fromBaseVersion: moveBaseline.fromVersion,
            toFolderId: liveTo.id,
            toBaseVersion: moveBaseline.toVersion,
          },
          controller.signal,
        )
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        const toCheck = validateFolderMutationResult(linkCmd, res.toFolder, {
          kind: liveTo.kind,
          label: liveTo.label,
          recordIds: liveTo.recordIds,
        })
        const fromCheck = validateFolderMutationResult(unlinkCmd, res.fromFolder, {
          kind: liveFrom.kind,
          label: liveFrom.label,
          recordIds: liveFrom.recordIds,
        })
        if (!toCheck.ok || !toCheck.folder || !fromCheck.ok || !fromCheck.folder) {
          throw createInvalidReceiptError()
        }
      } else {
        const rawLinked = await port.mutateFolder(linkCmd, controller.signal)
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        const toCheck = validateFolderMutationResult(linkCmd, rawLinked, {
          kind: liveTo.kind,
          label: liveTo.label,
          recordIds: liveTo.recordIds,
        })
        if (!toCheck.ok || !toCheck.folder) {
          throw createInvalidReceiptError()
        }
        linkedTargetDone = true

        const rawUnlinked = await port.mutateFolder(unlinkCmd, controller.signal)
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return
        }
        const fromCheck = validateFolderMutationResult(unlinkCmd, rawUnlinked, {
          kind: liveFrom.kind,
          label: liveFrom.label,
          recordIds: liveFrom.recordIds,
        })
        if (!fromCheck.ok || !fromCheck.folder) {
          throw createInvalidReceiptError()
        }
      }

      moveSubmittingRef.current = false
      catalogMutationEpochRef.current += 1
      setState((prev) =>
        prev.scopeIdentity === reqScope
          ? {
              ...prev,
              moveDialogOpen: false,
              moveSubmitting: false,
              moveError: null,
              moveBaseline: null,
              statusNotice: `已将记录从「${moveBaseline.fromLabel}」移至「${moveBaseline.toLabel}」，原记录与历史完整保留。`,
            }
          : prev,
      )
      await refreshCatalogData(undefined, reqEpoch, reqScope)
    } catch (err) {
      if (moveAbortRef.current === controller) {
        moveSubmittingRef.current = false
      }
      if (
        isAbortError(err) ||
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope
      ) {
        return
      }
      const mapped = reportError(err)
      const detailHint = linkedTargetDone
        ? `已加入目标目录「${moveBaseline.toLabel}」，但移出原目录「${moveBaseline.fromLabel}」失败：${mapped.message}（记录未丢失，当前同时存在于两个目录，请刷新目录后核对归属。）`
        : `${mapped.message}（记录未丢失，请刷新目录后核对归属。）`
      setState((prev) =>
        prev.scopeIdentity === reqScope
          ? {
              ...prev,
              moveSubmitting: false,
              moveError: detailHint,
            }
          : prev,
      )
      void refreshCatalogData(undefined, reqEpoch, reqScope)
    }
  }

  // Library loadMore pagination with double-submit lock, AbortController, and folder/bootstrap-seq guards
  const handleLoadMoreRecords = useCallback(async () => {
    const live = liveStateRef.current
    if (!port || !live.recordsNextCursor || loadingMoreRef.current) return
    const reqEpoch = scopeEpochRef.current
    const reqScope = lastScopeIdentityRef.current
    const reqFolderId = live.selectedFolderId
    const reqBootstrapSeq = bootstrapSeqRef.current
    const reqCursor = live.recordsNextCursor

    loadingMoreRef.current = true
    loadMoreAbortRef.current?.abort()
    const controller = new AbortController()
    loadMoreAbortRef.current = controller

    setState((prev) =>
      prev.scopeIdentity === reqScope ? { ...prev, loadingMoreRecords: true } : prev,
    )
    try {
      const page = await port.listRecords(
        {
          ...(reqFolderId ? { folderId: reqFolderId } : {}),
          cursor: reqCursor,
          limit: 50,
        },
        controller.signal,
      )
      if (
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope ||
        bootstrapSeqRef.current !== reqBootstrapSeq ||
        liveStateRef.current.selectedFolderId !== reqFolderId
      ) {
        return
      }
      loadingMoreRef.current = false
      setState((prev) => {
        if (prev.scopeIdentity !== reqScope || prev.selectedFolderId !== reqFolderId) return prev
        const merged = [
          ...prev.records,
          ...page.items.filter((r) => !prev.records.some((e) => e.recordId === r.recordId)),
        ]
        return {
          ...prev,
          records: merged,
          recordsNextCursor: page.nextCursor,
          recordsDistinctRunCount: page.distinctRunCount,
          loadingMoreRecords: false,
        }
      })
    } catch (err) {
      if (loadMoreAbortRef.current === controller) {
        loadingMoreRef.current = false
      }
      if (
        isAbortError(err) ||
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope ||
        bootstrapSeqRef.current !== reqBootstrapSeq
      ) {
        return
      }
      const mapped = reportError(err)
      setState((prev) =>
        prev.scopeIdentity === reqScope
          ? { ...prev, loadingMoreRecords: false, errorMessage: mapped.message }
          : prev,
      )
    }
  }, [port, reportError])

  // Calendar undated assignment -> real PATCH with baseVersion + strict receipt validation + reject on abort!
  const handleAssignUndatedDate = useCallback(
    async (item: UndatedItem, isoDate: string) => {
      if (!port?.patchRecord) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      if (!isValidGregorianIsoDate(isoDate)) {
        throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const liveRec = liveStateRef.current.records.find((r) => r.recordId === item.recordId)
      const baseVersion = item.version ?? liveRec?.version
      if (!baseVersion) {
        throw Object.assign(new Error('VERSION_CONFLICT'), { code: 'VERSION_CONFLICT' })
      }
      const controller = new AbortController()
      mutationAbortRef.current?.abort()
      mutationAbortRef.current = controller

      const rawResult = await trackInFlightWrite(reqEpoch, () =>
        port.patchRecord!(
          item.recordId,
          {
            baseVersion,
            reason: `补记发生日期为 ${isoDate}`,
            changes: {
              occurred: buildDateAssignmentOccurred(isoDate, item.occurred),
            },
          },
          controller.signal,
        ),
      )
      if (
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope
      ) {
        throw createAbortError()
      }
      const check = validatePatchMutationReceipt(rawResult, item.recordId, baseVersion + 1, {
        existingRunId: liveRec?.runId,
        expectedKind: liveRec?.kind,
      })
      if (!check.ok) {
        const err = createInvalidReceiptError()
        reportError(err)
        throw err
      }
      catalogMutationEpochRef.current += 1
      setState((prev) =>
        prev.scopeIdentity === reqScope
          ? {
              ...prev,
              calendarDate: isoDate,
              calendarMonth: isoDate.slice(0, 7),
              statusNotice: `已为「${item.title}」补记发生日期 ${isoDate}。`,
            }
          : prev,
      )
      await refreshCatalogData(undefined, reqEpoch, reqScope)
      if (liveStateRef.current.activeRecord?.recordId === item.recordId) {
        await syncActiveRecordFromPort(item.recordId, reqEpoch, reqScope)
      }
    },
    [port, refreshCatalogData, reportError, syncActiveRecordFromPort, trackInFlightWrite],
  )

  // Organize command & undo handlers (F2-3 + F2-4: strict receipt validation, abort rejection, 409 refresh, activeRecord sync!)
  const handleExecuteOrganizeCommand = useCallback(
    async (cmd: RecordCommand) => {
      if (!port?.executeRecordCommand) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const controller = new AbortController()
      mutationAbortRef.current?.abort()
      mutationAbortRef.current = controller

      try {
        const rawRes = await trackInFlightWrite(reqEpoch, () =>
          port.executeRecordCommand!(cmd, controller.signal),
        )
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          throw createAbortError()
        }
        const validated = validateRecordCommandReceipts(cmd, rawRes)
        if (!validated.ok) {
          const err = createInvalidReceiptError()
          const mapped = reportError(err)
          setState((prev) =>
            prev.scopeIdentity === reqScope ? { ...prev, errorMessage: mapped.message } : prev,
          )
          throw err
        }

        const affectedIds = Array.from(
          new Set([
            ...cmd.targets.map((t) => t.id),
            ...validated.items.map((item) => item.recordId),
          ]),
        )
        catalogMutationEpochRef.current += 1
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? {
                ...prev,
                organizeUndoImpact: null,
                organizeLocatorNotice: null,
                statusNotice: `已完成整理操作（${cmd.action}），生成 ${validated.items.length} 条回执；目录、日历与查找已同步刷新。`,
                errorMessage: null,
              }
            : prev,
        )
        await refreshCatalogData(undefined, reqEpoch, reqScope)
        await refreshOrganizeRevisions(
          liveStateRef.current.organizeSourceKey,
          affectedIds,
          reqEpoch,
          reqScope,
        )
        // F2-3: ensure currently open activeRecord in Detail syncs even if not on current filtered folder page!
        const activeId = liveStateRef.current.activeRecord?.recordId
        if (activeId && affectedIds.includes(activeId)) {
          await syncActiveRecordFromPort(activeId, reqEpoch, reqScope)
        }
      } catch (err) {
        if (
          !isAbortError(err) &&
          !controller.signal.aborted &&
          scopeEpochRef.current === reqEpoch &&
          lastScopeIdentityRef.current === reqScope
        ) {
          const code = normalizeCatalogError(err).code
          // F2-3: on 409 VERSION_CONFLICT / STALE_PREVIEW, refresh target record versions immediately to prevent baseVersion deadlock!
          if (code === 'VERSION_CONFLICT' || code === 'STALE_PREVIEW') {
            void refreshCatalogData(undefined, reqEpoch, reqScope)
            void refreshOrganizeRevisions(
              liveStateRef.current.organizeSourceKey,
              cmd.targets.map((t) => t.id),
              reqEpoch,
              reqScope,
            )
          }
        }
        throw err
      }
    },
    [port, refreshCatalogData, refreshOrganizeRevisions, reportError, syncActiveRecordFromPort],
  )

  const handleRequestUndoImpact = useCallback(
    async (revisionId: string): Promise<UndoImpactPreview> => {
      if (!port?.getUndoImpact) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const seq = undoImpactSeqRef.current + 1
      undoImpactSeqRef.current = seq
      undoImpactAbortRef.current?.abort()
      const controller = new AbortController()
      undoImpactAbortRef.current = controller

      const preview = await port.getUndoImpact(revisionId, controller.signal)
      if (
        controller.signal.aborted ||
        undoImpactSeqRef.current !== seq ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope
      ) {
        throw createAbortError()
      }
      setState((prev) =>
        prev.scopeIdentity === reqScope ? { ...prev, organizeUndoImpact: preview } : prev,
      )
      return preview
    },
    [port],
  )

  const handleConfirmUndo = useCallback(
    async (revisionId: string, payload: Undo) => {
      if (!port?.undoRevision) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const seq = undoImpactSeqRef.current + 1
      undoImpactSeqRef.current = seq
      undoImpactAbortRef.current?.abort()
      const controller = new AbortController()
      undoImpactAbortRef.current = controller
      const impactSnapshot =
        liveStateRef.current.organizeUndoImpact?.revisionId === revisionId
          ? liveStateRef.current.organizeUndoImpact
          : null

      try {
        const rawRes = await trackInFlightWrite(reqEpoch, () =>
          port.undoRevision!(revisionId, payload, controller.signal),
        )
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          throw createAbortError()
        }
        const validated = validateUndoCommandReceipts(rawRes, impactSnapshot)
        if (!validated.ok) {
          const err = createInvalidReceiptError()
          const mapped = reportError(err)
          setState((prev) =>
            prev.scopeIdentity === reqScope ? { ...prev, errorMessage: mapped.message } : prev,
          )
          throw err
        }

        catalogMutationEpochRef.current += 1
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? {
                ...prev,
                organizeUndoImpact: null,
                statusNotice: '已撤销该次整理修订，后续编辑与独立历史均完整保留。',
                errorMessage: null,
              }
            : prev,
        )
        const affectedIds = validated.items.map((item) => item.recordId)
        await refreshCatalogData(undefined, reqEpoch, reqScope)
        await refreshOrganizeRevisions(
          liveStateRef.current.organizeSourceKey,
          affectedIds,
          reqEpoch,
          reqScope,
        )
        const activeId = liveStateRef.current.activeRecord?.recordId
        if (activeId && affectedIds.includes(activeId)) {
          await syncActiveRecordFromPort(activeId, reqEpoch, reqScope)
        }
      } catch (err) {
        if (
          !isAbortError(err) &&
          !controller.signal.aborted &&
          scopeEpochRef.current === reqEpoch &&
          lastScopeIdentityRef.current === reqScope
        ) {
          const code = normalizeCatalogError(err).code
          if (code === 'STALE_PREVIEW' || code === 'VERSION_CONFLICT') {
            if (port.getUndoImpact) {
              const latest = await port
                .getUndoImpact(revisionId, controller.signal)
                .catch(() => null)
              if (
                !controller.signal.aborted &&
                undoImpactSeqRef.current === seq &&
                scopeEpochRef.current === reqEpoch &&
                lastScopeIdentityRef.current === reqScope
              ) {
                setState((prev) =>
                  prev.scopeIdentity === reqScope
                    ? { ...prev, organizeUndoImpact: latest }
                    : prev,
                )
              }
            } else {
              setState((prev) =>
                prev.scopeIdentity === reqScope ? { ...prev, organizeUndoImpact: null } : prev,
              )
            }
          }
        }
        throw err
      }
    },
    [port, refreshCatalogData, refreshOrganizeRevisions, reportError, syncActiveRecordFromPort],
  )

  // Detail save / save-as-new / restore / conflict / reload / sourceRef-attach handlers
  const handleDetailSaveRecord = useCallback(
    async (patch: PatchRecord): Promise<RecordDetail | RecordReceipt> => {
      const liveSnapshot = liveStateRef.current
      const activeRec = liveSnapshot.activeRecord
      if (!port?.patchRecord || !activeRec) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqRecordSessionSeq = detailRecordSessionSeqRef.current
      const expectedRecordId = activeRec.recordId
      const expectedNextVersion = patch.baseVersion + 1
      const isEventPatch = Boolean(patch.changes.event)

      // F2-4: use independent AbortController slots for main edit save vs event append so concurrent clicks NEVER kill each other!
      const abortSlot = isEventPatch ? detailEventAbortRef : detailEditAbortRef
      const controller = new AbortController()
      abortSlot.current?.abort()
      abortSlot.current = controller

      // F2-4: when submitting a 2nd-round conflict merge (baseVersion === activeConflict.currentVersion),
      // build localSnapshot on top of the active conflict's server `current` baseline rather than stale v1!
      const matchingConflictBase =
        liveSnapshot.activeConflictA12?.recordId === expectedRecordId &&
        liveSnapshot.activeConflictA12.currentVersion === patch.baseVersion
          ? liveSnapshot.activeConflictA12.current
          : liveSnapshot.activeConflictG05?.targetId === expectedRecordId &&
              liveSnapshot.activeConflictG05.currentVersion === patch.baseVersion
            ? liveSnapshot.activeConflictG05.current
            : null

      const baseSnap = matchingConflictBase
        ? {
            body: matchingConflictBase.body,
            sections: { ...(matchingConflictBase.sections ?? activeRec.sections) },
            occurred: structuredClone(matchingConflictBase.occurred ?? activeRec.occurred),
            execution: matchingConflictBase.execution ?? activeRec.execution,
            filing: matchingConflictBase.filing ?? activeRec.filing,
            sourceRefs: [...structuredClone(matchingConflictBase.sourceRefs ?? activeRec.sourceRefs)],
            relatedIds: [...(matchingConflictBase.relatedIds ?? activeRec.relatedIds)],
            ...(activeRec.runId ? { runId: activeRec.runId } : {}),
            events: structuredClone(
              'events' in matchingConflictBase && Array.isArray(matchingConflictBase.events)
                ? matchingConflictBase.events
                : activeRec.events,
            ),
          }
        : recordDetailToRevisionSnapshot(activeRec)

      const nextLocalEvents = patch.changes.event
        ? [
            ...(baseSnap.events ?? []),
            {
              id: '00000000-0000-4000-8000-000000000000',
              ...structuredClone(patch.changes.event),
              recordedAt: new Date().toISOString(),
            },
          ]
        : baseSnap.events

      const localSnapshot = {
        ...baseSnap,
        body: patch.changes.body ?? baseSnap.body,
        sections: { ...baseSnap.sections, ...(patch.changes.sections ?? {}) },
        occurred: patch.changes.occurred ? structuredClone(patch.changes.occurred) : baseSnap.occurred,
        execution: patch.changes.execution ?? baseSnap.execution,
        filing: patch.changes.filing ?? baseSnap.filing,
        sourceRefs: patch.changes.sourceRefs
          ? structuredClone(patch.changes.sourceRefs)
          : baseSnap.sourceRefs,
        relatedIds: patch.changes.relatedIds ? [...patch.changes.relatedIds] : baseSnap.relatedIds,
        ...(nextLocalEvents ? { events: nextLocalEvents } : {}),
      }

      try {
        const result = await trackDetailWrite(controller, reqEpoch, () =>
          port.patchRecord!(expectedRecordId, patch, controller.signal),
        )
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          throw createAbortError()
        }
        const receiptCheck = validatePatchMutationReceipt(
          result,
          expectedRecordId,
          expectedNextVersion,
          {
            existingRunId: activeRec.runId,
            expectedKind: activeRec.kind,
            expectedPreservedEvents: activeRec.events,
          },
        )
        if (!receiptCheck.ok) {
          const err = createInvalidReceiptError()
          const mapped = reportError(err)
          setState((prev) =>
            prev.scopeIdentity === reqScope &&
            prev.activeRecord?.recordId === expectedRecordId &&
            detailRecordSessionSeqRef.current === reqRecordSessionSeq
              ? { ...prev, errorMessage: mapped.message }
              : prev,
          )
          throw err
        }
        catalogMutationEpochRef.current += 1

        let nextRec: RecordDetail
        if (receiptCheck.detail) {
          nextRec = receiptCheck.detail
        } else {
          const fetched = await port.readRecord(expectedRecordId, controller.signal)
          if (
            controller.signal.aborted ||
            scopeEpochRef.current !== reqEpoch ||
            lastScopeIdentityRef.current !== reqScope ||
            detailRecordSessionSeqRef.current !== reqRecordSessionSeq
          ) {
            throw createAbortError()
          }
          const validated = validateCatalogRecordDetail(
            fetched,
            expectedRecordId,
            expectedNextVersion,
          )
          if (!validated) {
            const err = createInvalidReceiptError()
            const mapped = reportError(err)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId &&
              detailRecordSessionSeqRef.current === reqRecordSessionSeq
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
            throw err
          }
          nextRec = validated
        }

        // F3-3: reload ancillary sources, pageAssets, and revisions for updated record!
        const ancillary = await loadRecordAncillary(nextRec, controller.signal).catch((e) => {
          if (isAbortError(e)) throw e
          return null
        })

        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          throw createAbortError()
        }

        setState((prev) => {
          if (
            prev.scopeIdentity !== reqScope ||
            prev.activeRecord?.recordId !== expectedRecordId ||
            detailRecordSessionSeqRef.current !== reqRecordSessionSeq
          ) {
            return prev
          }
          // Data-safety ②b: NEVER allow a late v2 save+ancillary response to downgrade local v3!
          if (nextRec.version < prev.activeRecord.version) {
            return prev
          }
          return {
            ...prev,
            activeRecord: nextRec,
            ...(ancillary
              ? {
                  activeRecordRevisions: ancillary.revisions,
                  activeRecordSources: ancillary.sources,
                  activeRecordPageAssets: ancillary.pageAssets,
                }
              : {}),
            activeConflictA12: null,
            activeConflictG05: null,
            statusNotice: `已保存修订 v${nextRec.version}。`,
            errorMessage: null,
          }
        })
        void refreshCatalogData(undefined, reqEpoch, reqScope)
        return nextRec
      } catch (err) {
        if (
          !isAbortError(err) &&
          !controller.signal.aborted &&
          scopeEpochRef.current === reqEpoch &&
          lastScopeIdentityRef.current === reqScope &&
          detailRecordSessionSeqRef.current === reqRecordSessionSeq
        ) {
          if (isCrossRecordConflictError(err, expectedRecordId)) {
            const forged = createInvalidReceiptError()
            const mapped = reportError(forged)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId &&
              detailRecordSessionSeqRef.current === reqRecordSessionSeq
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
            throw forged
          }

          // F3-3: fetch latest revisions on 409 so A12 displays newly committed remote revisions!
          let latestSubRevs = detailSubsequentRevisions
          let fetchedFreshRevs: readonly CatalogRevisionRecord[] | null = null
          if (port.listRecordRevisions) {
            const freshRevs = await port
              .listRecordRevisions(expectedRecordId, controller.signal)
              .catch(() => null)
            // Data-safety ②a: strictly re-check abort/epoch/scope/recordSessionSeq AFTER await listRecordRevisions!
            // Prevents A -> B -> A late 409 from visit #1 leaking into visit #2.
            if (
              controller.signal.aborted ||
              scopeEpochRef.current !== reqEpoch ||
              lastScopeIdentityRef.current !== reqScope ||
              detailRecordSessionSeqRef.current !== reqRecordSessionSeq
            ) {
              throw createAbortError()
            }
            if (freshRevs) {
              fetchedFreshRevs = freshRevs
              latestSubRevs = buildSubsequentRevisions(freshRevs)
            }
          }

          const conflict = extractWorkspaceConflict(
            err,
            localSnapshot,
            expectedRecordId,
            latestSubRevs,
          )
          if (conflict) {
            setState((prev) => {
              if (
                prev.scopeIdentity !== reqScope ||
                prev.activeRecord?.recordId !== expectedRecordId ||
                detailRecordSessionSeqRef.current !== reqRecordSessionSeq
              ) {
                return prev
              }
              // Never inject a stale 409 whose server version is already behind our local activeRecord!
              if (prev.activeRecord.version > conflict.a12Conflict.currentVersion) {
                return prev
              }
              return {
                ...prev,
                ...(fetchedFreshRevs ? { activeRecordRevisions: fetchedFreshRevs } : {}),
                activeConflictA12: conflict.a12Conflict,
                activeConflictG05: conflict.g05Conflict,
                detailSubTab: isEventPatch ? prev.detailSubTab : 'revisions',
                errorMessage:
                  '检测到版本冲突（VERSION_CONFLICT），已保留您的修改并打开三方差异面板，绝不静默覆盖。',
              }
            })
          }
        }
        throw err
      }
    },
    [
      detailSubsequentRevisions,
      loadRecordAncillary,
      port,
      refreshCatalogData,
      reportError,
      trackDetailWrite,
    ],
  )

  // F3-1 + R2-RES-2: real persistence for A12 EvidenceLocatorPanel onSourceRefCreated; rolls back optimistic A12 state on any failure!
  const handleAttachSourceRefToActiveRecord = useCallback(
    (newRef: SourceRef) => {
      const activeRec = liveStateRef.current.activeRecord
      if (!port?.patchRecord || !activeRec || readOnly || offline) return
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqRecordSessionSeq = detailRecordSessionSeqRef.current
      const expectedRecordId = activeRec.recordId
      const existingKeys = new Set(activeRec.sourceRefs.map(canonicalCatalogSourceRefKey))
      const newKey = canonicalCatalogSourceRefKey(newRef)
      if (existingKeys.has(newKey)) return
      const nextSourceRefs = [...activeRec.sourceRefs, newRef]
      void handleDetailSaveRecord({
        baseVersion: activeRec.version,
        reason: '添加固定来源片段定位',
        changes: {
          sourceRefs: nextSourceRefs,
        },
      }).catch((err) => {
        if (
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          return
        }
        const abortLike = isAbortError(err)
        const mapped = abortLike ? null : reportError(err)
        // Always reset A12 internal optimistic createdSourceRefs & builder success notice on failure/abort!
        setState((prev) => {
          if (
            prev.scopeIdentity !== reqScope ||
            prev.activeRecord?.recordId !== expectedRecordId ||
            detailRecordSessionSeqRef.current !== reqRecordSessionSeq
          ) {
            return prev
          }
          return {
            ...prev,
            a12ResetSeq: prev.a12ResetSeq + 1,
            ...(mapped
              ? {
                  errorMessage:
                    prev.activeConflictA12 !== null && prev.errorMessage
                      ? prev.errorMessage
                      : mapped.message,
                }
              : {}),
          }
        })
      })
    },
    [handleDetailSaveRecord, offline, port, readOnly, reportError],
  )

  const handleDetailSaveAsNew = useCallback(
    async (payload: CreateRecord): Promise<RecordReceipt> => {
      if (!port?.createRecord) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const activeRecId = liveStateRef.current.activeRecord?.recordId
      const controller = new AbortController()
      detailCreateAbortRef.current?.abort()
      detailCreateAbortRef.current = controller

      const rawReceipt = await trackInFlightWrite(reqEpoch, () =>
        port.createRecord!(payload, controller.signal),
      )
      if (
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope
      ) {
        throw createAbortError()
      }
      const check = validateCreateMutationReceipt(rawReceipt, {
        ...(activeRecId ? { forbiddenRecordIds: [activeRecId] } : {}),
      })
      if (!check.ok) {
        const err = createInvalidReceiptError()
        const mapped = reportError(err)
        setState((prev) =>
          prev.scopeIdentity === reqScope ? { ...prev, errorMessage: mapped.message } : prev,
        )
        throw err
      }
      catalogMutationEpochRef.current += 1
      void refreshCatalogData(undefined, reqEpoch, reqScope)
      return check.receipt
    },
    [port, refreshCatalogData, reportError, trackInFlightWrite],
  )

  const handleDetailRestoreRevision = useCallback(
    async (revisionId: string, payload: RestoreRecordPayload): Promise<RecordDetail | RecordReceipt> => {
      const activeRec = liveStateRef.current.activeRecord
      if (!port?.restoreRevision || !activeRec) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqRecordSessionSeq = detailRecordSessionSeqRef.current
      const expectedRecordId = activeRec.recordId
      const expectedNextVersion = payload.baseVersion + 1
      const controller = new AbortController()
      detailEditAbortRef.current?.abort()
      detailEditAbortRef.current = controller

      const result = await trackDetailWrite(controller, reqEpoch, () =>
        port.restoreRevision!(revisionId, payload, controller.signal),
      )
      if (
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope ||
        detailRecordSessionSeqRef.current !== reqRecordSessionSeq
      ) {
        throw createAbortError()
      }
      const receiptCheck = validatePatchMutationReceipt(
        result,
        expectedRecordId,
        expectedNextVersion,
        {
          existingRunId: activeRec.runId,
          expectedKind: activeRec.kind,
          expectedPreservedEvents: activeRec.events,
        },
      )
      if (!receiptCheck.ok) {
        const err = createInvalidReceiptError()
        const mapped = reportError(err)
        setState((prev) =>
          prev.scopeIdentity === reqScope &&
          prev.activeRecord?.recordId === expectedRecordId &&
          detailRecordSessionSeqRef.current === reqRecordSessionSeq
            ? { ...prev, errorMessage: mapped.message }
            : prev,
        )
        throw err
      }
      catalogMutationEpochRef.current += 1

      let nextRec: RecordDetail
      if (receiptCheck.detail) {
        nextRec = receiptCheck.detail
      } else {
        const fetched = await port.readRecord(expectedRecordId, controller.signal)
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          throw createAbortError()
        }
        const validated = validateCatalogRecordDetail(
          fetched,
          expectedRecordId,
          expectedNextVersion,
        )
        if (!validated) {
          const err = createInvalidReceiptError()
          const mapped = reportError(err)
          setState((prev) =>
            prev.scopeIdentity === reqScope &&
            prev.activeRecord?.recordId === expectedRecordId &&
            detailRecordSessionSeqRef.current === reqRecordSessionSeq
              ? { ...prev, errorMessage: mapped.message }
              : prev,
          )
          throw err
        }
        nextRec = validated
      }

      // F3-3: reload ancillary sources/pageAssets/revisions for restored record!
      const ancillary = await loadRecordAncillary(nextRec, controller.signal).catch((e) => {
        if (isAbortError(e)) throw e
        return null
      })
      if (
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope ||
        detailRecordSessionSeqRef.current !== reqRecordSessionSeq
      ) {
        throw createAbortError()
      }

      setState((prev) => {
        if (
          prev.scopeIdentity !== reqScope ||
          prev.activeRecord?.recordId !== expectedRecordId ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          return prev
        }
        // Data-safety ②b: NEVER allow a late v2 restore+ancillary response to downgrade local v3!
        if (nextRec.version < prev.activeRecord.version) {
          return prev
        }
        return {
          ...prev,
          activeRecord: nextRec,
          ...(ancillary
            ? {
                activeRecordRevisions: ancillary.revisions,
                activeRecordSources: ancillary.sources,
                activeRecordPageAssets: ancillary.pageAssets,
              }
            : {}),
          activeConflictA12: null,
          activeConflictG05: null,
          statusNotice: `已从历史修订生成新版本 v${nextRec.version}。`,
          errorMessage: null,
        }
      })
      void refreshCatalogData(undefined, reqEpoch, reqScope)
      return nextRec
    },
    [loadRecordAncillary, port, refreshCatalogData, reportError, trackDetailWrite],
  )

  const handleDetailReloadRecord = useCallback(async (): Promise<RecordDetail | undefined> => {
    const activeRec = liveStateRef.current.activeRecord
    if (!port || !activeRec) return undefined
    const reqEpoch = scopeEpochRef.current
    const reqScope = lastScopeIdentityRef.current
    const reqRecordSessionSeq = detailRecordSessionSeqRef.current
    const expectedRecordId = activeRec.recordId
    const controller = new AbortController()
    cancelPendingOpen()
    detailReloadAbortRef.current?.abort()
    detailReloadAbortRef.current = controller

    const fetched = await port.readRecord(expectedRecordId, controller.signal)
    if (
      controller.signal.aborted ||
      scopeEpochRef.current !== reqEpoch ||
      lastScopeIdentityRef.current !== reqScope ||
      detailRecordSessionSeqRef.current !== reqRecordSessionSeq
    ) {
      throw createAbortError()
    }
    const validated = validateCatalogRecordDetail(fetched, expectedRecordId, activeRec.version)
    if (!validated) {
      const err = createInvalidReceiptError()
      const mapped = reportError(err)
      setState((prev) =>
        prev.scopeIdentity === reqScope &&
        prev.activeRecord?.recordId === expectedRecordId &&
        detailRecordSessionSeqRef.current === reqRecordSessionSeq
          ? { ...prev, errorMessage: mapped.message }
          : prev,
      )
      throw err
    }

    // F3-3: reload ancillary sources/pageAssets/revisions after reload!
    const ancillary = await loadRecordAncillary(validated, controller.signal).catch((e) => {
      if (isAbortError(e)) throw e
      return null
    })
    if (
      controller.signal.aborted ||
      scopeEpochRef.current !== reqEpoch ||
      lastScopeIdentityRef.current !== reqScope ||
      detailRecordSessionSeqRef.current !== reqRecordSessionSeq
    ) {
      throw createAbortError()
    }

    setState((prev) => {
      if (
        prev.scopeIdentity !== reqScope ||
        prev.activeRecord?.recordId !== expectedRecordId ||
        detailRecordSessionSeqRef.current !== reqRecordSessionSeq
      ) {
        return prev
      }
      if (validated.version < prev.activeRecord.version) {
        return prev
      }
      return {
        ...prev,
        activeRecord: validated,
        ...(ancillary
          ? {
              activeRecordRevisions: ancillary.revisions,
              activeRecordSources: ancillary.sources,
              activeRecordPageAssets: ancillary.pageAssets,
            }
          : {}),
      }
    })
    return validated
  }, [cancelPendingOpen, loadRecordAncillary, port, reportError])

  // RecordDetailView ALREADY invokes onSaveRecord/onSaveAsNewRecord BEFORE calling onResolveVersionConflict!
  const handleDetailResolveG05Conflict = useCallback(
    async (resolution: VersionConflictResolution) => {
      const activeRec = liveStateRef.current.activeRecord
      if (!port || !activeRec) return
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqRecordSessionSeq = detailRecordSessionSeqRef.current
      const expectedRecordId = activeRec.recordId

      if (resolution.strategy === 'adopt_server') {
        const controller = new AbortController()
        detailEditAbortRef.current?.abort()
        detailEditAbortRef.current = controller
        const rawLatest = await port.readRecord(expectedRecordId, controller.signal)
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          throw createAbortError()
        }
        const latest = validateCatalogRecordDetail(rawLatest, expectedRecordId)
        if (!latest) {
          const err = createInvalidReceiptError()
          reportError(err)
          throw err
        }
        // F3-3: reload ancillary sources, pageAssets, and revisions so newly attached SourceRefs resolve!
        const ancillary = await loadRecordAncillary(latest, controller.signal).catch((e) => {
          if (isAbortError(e)) throw e
          return null
        })
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          throw createAbortError()
        }
        catalogMutationEpochRef.current += 1
        setState((prev) => {
          if (
            prev.scopeIdentity !== reqScope ||
            prev.activeRecord?.recordId !== expectedRecordId ||
            detailRecordSessionSeqRef.current !== reqRecordSessionSeq
          ) {
            return prev
          }
          // Data-safety ②b: NEVER allow a late adopt_server v2 response to downgrade local v3!
          if (latest.version < prev.activeRecord.version) {
            return prev
          }
          return {
            ...prev,
            activeRecord: latest,
            ...(ancillary
              ? {
                  activeRecordRevisions: ancillary.revisions,
                  activeRecordSources: ancillary.sources,
                  activeRecordPageAssets: ancillary.pageAssets,
                }
              : {}),
            activeConflictA12: null,
            activeConflictG05: null,
            statusNotice: `已采用服务器最新 v${latest.version}。`,
            errorMessage: null,
          }
        })
        void refreshCatalogData(undefined, reqEpoch, reqScope)
        return
      }

      if (resolution.strategy === 'save_as_new') {
        catalogMutationEpochRef.current += 1
        setState((prev) =>
          prev.scopeIdentity === reqScope && prev.activeRecord?.recordId === expectedRecordId
            ? {
                ...prev,
                statusNotice: '已另存为独立新记录，原冲突版本与差异状态均完整保留。',
              }
            : prev,
        )
        void refreshCatalogData(undefined, reqEpoch, reqScope)
        return
      }

      setState((prev) =>
        prev.scopeIdentity === reqScope && prev.activeRecord?.recordId === expectedRecordId
          ? {
              ...prev,
              activeConflictA12: null,
              activeConflictG05: null,
              errorMessage: null,
            }
          : prev,
      )
    },
    [loadRecordAncillary, port, refreshCatalogData, reportError],
  )

  // Bound RevisionEvidencePort for A12 RevisionEvidenceWorkspace
  const revisionEvidencePort: RevisionEvidencePort | null = useMemo(() => {
    if (!port) return null
    return {
      ...(port.readSourceVersion
        ? {
            readSourceVersion: async (sourceId, version, signal) => {
              const s = await port.readSourceVersion!(sourceId, version, signal)
              if (!s) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
              return s
            },
          }
        : {}),
      ...(port.listSourceVersions ? { listSourceVersions: port.listSourceVersions } : {}),
      readRecord: port.readRecord,
      ...(port.patchRecord
        ? {
            patchRecord: (id: string, patch: PatchRecord, signal?: AbortSignal) =>
              trackInFlightWrite(scopeEpochRef.current, () => port.patchRecord!(id, patch, signal)),
          }
        : {}),
      ...(port.createRecord
        ? {
            createRecord: (payload: CreateRecord, signal?: AbortSignal) =>
              trackInFlightWrite(scopeEpochRef.current, () => port.createRecord!(payload, signal)),
          }
        : {}),
    }
  }, [port, trackInFlightWrite])

  // F2-1 (P0) + F3-3: bump detailResetSeq & immediately sync activeRecord to resolved v2/v3 so RecordDetailView resets cleanly!
  const handleA12ConflictResolved = useCallback(
    (outcome: RevisionResolutionOutcome) => {
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const activeRec = liveStateRef.current.activeRecord
      const activeId = activeRec?.recordId
      const outcomeTargetId =
        outcome.strategy === 'save_as_new' ? outcome.sourceRecordId : outcome.recordId
      if (!activeId || !activeRec || outcomeTargetId !== activeId) {
        return
      }

      const handler = onConflictResolvedRef.current
      if (handler) notifySafely(() => handler(outcome))

      if (outcome.strategy === 'save_as_new') {
        catalogMutationEpochRef.current += 1
        setState((prev) =>
          prev.scopeIdentity === reqScope && prev.activeRecord?.recordId === activeId
            ? {
                ...prev,
                statusNotice: `已将本机版本另存为独立新记录（${outcome.createdRecordId.slice(0, 8)}），原记录冲突状态已保留。`,
                errorMessage: null,
              }
            : prev,
        )
        void refreshCatalogData(undefined, reqEpoch, reqScope)
        return
      }

      const resolvedVersion =
        outcome.strategy === 'merge_selected' ? outcome.nextVersion : outcome.targetVersion
      const snap = outcome.resolvedSnapshot
      const optimisticResolved: RecordDetail = {
        ...activeRec,
        version: resolvedVersion,
        body: snap.body,
        sections: { ...snap.sections },
        occurred: structuredClone(snap.occurred),
        execution: snap.execution,
        filing: snap.filing,
        sourceRefs: [...structuredClone(snap.sourceRefs)],
        relatedIds: [...snap.relatedIds],
        ...(snap.runId ? { runId: snap.runId } : {}),
        ...(snap.events ? { events: [...structuredClone(snap.events)] } : {}),
      }
      catalogMutationEpochRef.current += 1

      setState((prev) => {
        if (prev.scopeIdentity !== reqScope || prev.activeRecord?.recordId !== activeId) {
          return prev
        }
        // Data-safety ②b: never downgrade activeRecord if a newer version already landed!
        if (resolvedVersion < prev.activeRecord.version) {
          return prev
        }
        return {
          ...prev,
          detailSubTab: 'detail',
          activeRecord: optimisticResolved,
          detailResetSeq: prev.detailResetSeq + 1,
          // R2-RES-3: re-seed A12 committedRecord from detailRecordForA12 so events[].sourceRefs stay visible!
          a12ResetSeq: prev.a12ResetSeq + 1,
          activeConflictA12: null,
          activeConflictG05: null,
          statusNotice:
            outcome.strategy === 'merge_selected'
              ? `已完成三方合并并写入服务器 v${outcome.nextVersion}。`
              : outcome.strategy === 'no_op'
                ? `合并结果与服务器 v${outcome.targetVersion} 一致，已同步最新状态。`
                : `已采用服务器版本 v${outcome.targetVersion}。`,
          errorMessage: null,
        }
      })
      void syncActiveRecordFromPort(activeId, reqEpoch, reqScope, {
        minVersion: resolvedVersion,
      })
      void refreshCatalogData(undefined, reqEpoch, reqScope)
    },
    [refreshCatalogData, syncActiveRecordFromPort],
  )

  // Return to previous origin view restoring exact Find/Calendar/Library/Organize state & syncing data if drifted
  const handleBackToOrigin = () => {
    cancelPendingOpen()
    const origin = state.originContext
    if (!origin) {
      setState((prev) => ({ ...prev, activeTab: 'library' }))
      return
    }
    if (origin.from === 'library') {
      const needsReload = origin.state.selectedFolderId !== state.selectedFolderId
      setState((prev) => ({
        ...prev,
        activeTab: 'library',
        libraryReturnState: origin.state,
        selectedFolderId: origin.state.selectedFolderId,
      }))
      if (needsReload) {
        void refreshCatalogData(origin.state.selectedFolderId)
      }
    } else if (origin.from === 'calendar') {
      const needsReload =
        origin.state.selectedMonth !== state.calendarMonth ||
        origin.state.topicFilter !== state.calendarTopicFilter
      setState((prev) => ({
        ...prev,
        activeTab: 'calendar',
        calendarReturnState: origin.state,
        calendarMonth: origin.state.selectedMonth,
        calendarDate: origin.state.selectedDate,
        calendarActiveTab: origin.state.activeTab,
        calendarTopicFilter: origin.state.topicFilter,
      }))
      if (needsReload) {
        void loadCalendarFor(origin.state.selectedMonth, origin.state.topicFilter, undefined, undefined, true)
      }
    } else if (origin.from === 'find') {
      // Data-safety ③: abort any in-flight newer search B so it can never clobber Query A,
      // and restore A's exact result set & nextCursor (or re-query A if snapshot is missing or data mutated).
      searchAbortRef.current?.abort()
      searchAbortRef.current = null
      searchSeqRef.current += 1

      const snap = origin.snapshot
      const targetQuery = snap ? snap.query : origin.state.query
      const targetMode = snap ? snap.mode : (origin.state.mode ?? liveStateRef.current.searchMode)
      const targetFilters = snap ? snap.filters : origin.state.filters
      const targetReturnState: FindViewReturnState = {
        ...origin.state,
        query: targetQuery,
        mode: targetMode,
        filters: targetFilters,
      }
      const canRestoreSnapshot =
        snap !== undefined &&
        snap.mutationEpoch === catalogMutationEpochRef.current &&
        snap.items.length > 0

      setState((prev) => ({
        ...prev,
        activeTab: 'find',
        searchReturnState: targetReturnState,
        searchQuery: targetQuery,
        searchMode: targetMode,
        searchFilters: targetFilters,
        searchLoading: false,
        searchLoadingMore: false,
        searchError: null,
        ...(snap
          ? {
              searchItems: snap.items,
              searchNextCursor: snap.nextCursor,
              searchDistinctRunCount: snap.distinctRunCount,
              searchAsOf: snap.asOf,
              searchScopeLabel: snap.scopeLabel,
              suppressedAutoChipIds: snap.suppressedAutoChipIds,
            }
          : {}),
      }))
      if (!canRestoreSnapshot) {
        void executeSearch(
          {
            query: targetQuery,
            mode: targetMode,
            filters: targetFilters,
          },
          false,
          undefined,
          undefined,
          snap?.suppressedAutoChipIds ?? [],
        )
      }
    } else {
      const curDetail = activeOrganizeSourceDetailRef.current
      const curKey = curDetail
        ? makeSourceVersionKey(curDetail.sourceId, curDetail.version)
        : liveStateRef.current.organizeSourceKey
      if (origin.sourceId && origin.sourceId !== curKey && hasActiveOrganizeUnsavedWork()) {
        setState((prev) => ({
          ...prev,
          pendingOrganizeSwitch: {
            kind: 'origin_back',
            sourceKey: origin.sourceId,
            targetLabel: origin.sourceId.slice(0, 8),
            triggerEl: null,
          },
        }))
        return
      }
      setState((prev) => ({
        ...prev,
        activeTab: 'organize',
        hasVisitedOrganize: true,
        organizeSourceKey: origin.sourceId,
      }))
    }
  }

  const handleWorkspaceTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    const nextIdx = nextTabIndex(event.key, currentIndex, WORKSPACE_TABS.length)
    if (nextIdx >= 0) {
      event.preventDefault()
      const nextTab = WORKSPACE_TABS[nextIdx]!.id
      selectWorkspaceTab(nextTab)
      tabButtonRefs.current[nextTab]?.focus()
    }
  }

  const handleDetailSubTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    const nextIdx = nextTabIndex(event.key, currentIndex, DETAIL_SUBTABS.length)
    if (nextIdx >= 0) {
      event.preventDefault()
      const nextSub = DETAIL_SUBTABS[nextIdx]!
      setState((prev) => ({ ...prev, detailSubTab: nextSub }))
      detailSubTabRefs.current[nextSub]?.focus()
    }
  }

  const activeNav: NavId =
    state.activeTab === 'calendar'
      ? 'daily'
      : state.activeTab === 'organize'
        ? 'inbox'
        : 'library'

  const handleJumpFindToOrganize = useCallback(
    (
      item: FindResultItem,
      rs: FindViewReturnState,
      invokeInspect: boolean,
      options?: {
        readonly forceDiscardDirty?: boolean | undefined
        readonly originSnapshot?: CatalogFindOriginSnapshot | undefined
      },
    ) => {
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      cancelPendingOpen()
      const originSnapshot = options?.originSnapshot ?? captureFindOriginSnapshot()

      const candidateSources = liveStateRef.current.organizePinnedSource
        ? [liveStateRef.current.organizePinnedSource, ...liveStateRef.current.sources]
        : liveStateRef.current.sources
      const resolution = resolveFindOrganizeTarget(item, candidateSources)

      // Data-safety ①b: protect unsaved Organize drafts when jumping from Find to a DIFFERENT source!
      // Jumping to the SAME source keeps OrganizeView mounted and preserves the in-progress draft.
      const curOrgDetail = activeOrganizeSourceDetailRef.current
      const curOrgKey = curOrgDetail
        ? makeSourceVersionKey(curOrgDetail.sourceId, curOrgDetail.version)
        : liveStateRef.current.organizeSourceKey
      const targetSourceKey =
        resolution.status === 'missing' ? null : resolution.sourceKey
      const isDifferentSource = curOrgKey !== null && targetSourceKey !== curOrgKey
      if (!options?.forceDiscardDirty && isDifferentSource && hasActiveOrganizeUnsavedWork()) {
        const triggerEl =
          typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? {
                ...prev,
                pendingOrganizeSwitch: {
                  kind: 'find_jump',
                  item,
                  returnState: rs,
                  originSnapshot,
                  invokeInspect,
                  targetLabel: item.filename ?? item.label ?? item.id.slice(0, 8),
                  triggerEl,
                },
              }
            : prev,
        )
        return
      }

      organizePinnedAbortRef.current?.abort()
      organizePinnedAbortRef.current = null
      const seq = organizePinnedSeqRef.current + 1
      organizePinnedSeqRef.current = seq

      const loadPinnedVersion = (
        sourceId: string,
        version: number,
        alreadyEmittedInspect: boolean,
        allowPageResolution: boolean,
      ) => {
        if (!port?.readSourceVersion) return
        const controller = new AbortController()
        organizePinnedAbortRef.current = controller
        void port
          .readSourceVersion(sourceId, version, controller.signal, 'metadata')
          .then((loaded) => {
            if (
              controller.signal.aborted ||
              organizePinnedSeqRef.current !== seq ||
              scopeEpochRef.current !== reqEpoch ||
              lastScopeIdentityRef.current !== reqScope
            ) {
              return
            }
            if (!loaded || loaded.sourceId !== sourceId || loaded.version !== version) {
              setState((prev) =>
                prev.scopeIdentity === reqScope
                  ? {
                      ...prev,
                      organizePinnedSource: null,
                      organizeLocatorNotice: `未能加载目标原件 ${sourceId.slice(0, 8)}@v${version}，已避免错误回退到其他无关来源。`,
                    }
                  : prev,
              )
              return
            }
            const reResolved = resolveFindOrganizeTarget(item, [loaded])
            if (reResolved.status === 'ambiguous') {
              setState((prev) =>
                prev.scopeIdentity === reqScope
                  ? {
                      ...prev,
                      organizePinnedSource: loaded,
                      organizeActivePage: null,
                      organizePreviewAmbiguous: true,
                      organizePreparedPreview: null,
                      organizeLocatorNotice: reResolved.notice,
                    }
                  : prev,
              )
              return
            }
            const resolvedPage = allowPageResolution && reResolved.status === 'resolved'
              ? reResolved.activePage
              : null
            const assets = port.getPagePreviewAssets
              ? port.getPagePreviewAssets(loaded.sourceId, loaded.version)
              : []
            const previewRes =
              loaded.source.kind === 'managed' && resolvedPage !== null
                ? selectOrganizePagePreviewAsset(loaded, assets, resolvedPage)
                : null
            const notice =
              reResolved.status === 'resolved' && reResolved.inspectRef
                ? buildOrganizeLocatorStatusNotice(reResolved.inspectRef, loaded, previewRes)
                : reResolved.notice
            setState((prev) =>
              prev.scopeIdentity === reqScope
                ? {
                    ...prev,
                    organizePinnedSource: loaded,
                    organizeActivePage: resolvedPage,
                    organizePreviewAmbiguous: !allowPageResolution,
                    organizePreparedPreview: null,
                    organizeLocatorNotice: notice,
                  }
                : prev,
            )
            if (
              invokeInspect &&
              !alreadyEmittedInspect &&
              reResolved.status === 'resolved' &&
              reResolved.inspectRef &&
              onInspectSourceRefRef.current
            ) {
              const fn = onInspectSourceRefRef.current
              notifySafely(() => fn(reResolved.inspectRef!))
            }
          })
          .catch((err) => {
            if (
              isAbortError(err) ||
              controller.signal.aborted ||
              organizePinnedSeqRef.current !== seq ||
              scopeEpochRef.current !== reqEpoch ||
              lastScopeIdentityRef.current !== reqScope
            ) {
              return
            }
            setState((prev) =>
              prev.scopeIdentity === reqScope
                ? {
                    ...prev,
                    organizePinnedSource: null,
                    organizeLocatorNotice: `加载目标原件 ${sourceId.slice(0, 8)}@v${version} 失败，已避免错误回退到其他无关来源。`,
                  }
                : prev,
            )
          })
      }

      if (resolution.status === 'resolved') {
        const matchedDetail = candidateSources.find(
          (s) => makeSourceVersionKey(s.sourceId, s.version) === resolution.sourceKey,
        )
        const assets =
          matchedDetail && port?.getPagePreviewAssets
            ? port.getPagePreviewAssets(matchedDetail.sourceId, matchedDetail.version)
            : []
        const previewRes =
          matchedDetail?.source.kind === 'managed' && resolution.activePage !== null
            ? selectOrganizePagePreviewAsset(matchedDetail, assets, resolution.activePage)
            : null
        const notice = resolution.exactLoaded
          ? resolution.inspectRef
            ? buildOrganizeLocatorStatusNotice(resolution.inspectRef, matchedDetail, previewRes)
            : resolution.notice
          : port?.readSourceVersion
            ? `正在加载目标原件 ${resolution.sourceId.slice(0, 8)}@v${resolution.version}…`
            : `未在当前空间找到目标原件 ${resolution.sourceId.slice(0, 8)}@v${resolution.version}，已避免错误回退到其他无关来源。`

        // Never emit onInspectSourceRef before an unloaded historical source version is confirmed to exist!
        const shouldEmitInspectNow =
          invokeInspect &&
          Boolean(resolution.inspectRef) &&
          resolution.exactLoaded

        if (shouldEmitInspectNow && resolution.inspectRef && onInspectSourceRefRef.current) {
          const fn = onInspectSourceRefRef.current
          notifySafely(() => fn(resolution.inspectRef!))
        }

        setState((prev) => ({
          ...prev,
          activeTab: 'organize',
          hasVisitedOrganize: true,
          organizeSourceKey: resolution.sourceKey,
          organizeSourcePinned: true,
          organizePinnedSource: resolution.exactLoaded ? prev.organizePinnedSource : null,
          organizeActivePage: resolution.activePage,
          organizePreviewAmbiguous: false,
          organizePreparedPreview: null,
          organizeUndoImpact: null,
          organizeLocatorNotice: notice,
          pendingOrganizeSwitch: null,
          searchReturnState: rs,
          originContext: { from: 'find', state: rs, snapshot: originSnapshot },
        }))

        if (!resolution.exactLoaded) {
          loadPinnedVersion(resolution.sourceId, resolution.version, shouldEmitInspectNow, true)
        }
        return
      }

      if (resolution.status === 'ambiguous') {
        const hasLoadedSource =
          resolution.sourceKey !== null &&
          candidateSources.some(
            (s) => makeSourceVersionKey(s.sourceId, s.version) === resolution.sourceKey,
          )
        setState((prev) => ({
          ...prev,
          activeTab: 'organize',
          hasVisitedOrganize: true,
          organizeSourceKey: resolution.sourceKey,
          organizeSourcePinned: true,
          organizePinnedSource: hasLoadedSource ? prev.organizePinnedSource : null,
          organizeActivePage: null,
          organizePreviewAmbiguous: true,
          organizePreparedPreview: null,
          organizeUndoImpact: null,
          organizeLocatorNotice: resolution.notice,
          pendingOrganizeSwitch: null,
          searchReturnState: rs,
          originContext: { from: 'find', state: rs, snapshot: originSnapshot },
        }))
        if (!hasLoadedSource && resolution.sourceId && resolution.version !== null) {
          loadPinnedVersion(resolution.sourceId, resolution.version, true, false)
        }
        return
      }

      // resolution.status === 'missing': never silently fall back to unrelated sources[0]!
      setState((prev) => ({
        ...prev,
        activeTab: 'organize',
        hasVisitedOrganize: true,
        organizeSourceKey: null,
        organizeSourcePinned: true,
        organizePinnedSource: null,
        organizeActivePage: null,
        organizePreviewAmbiguous: false,
        organizePreparedPreview: null,
        organizeUndoImpact: null,
        organizeLocatorNotice: resolution.notice,
        pendingOrganizeSwitch: null,
        searchReturnState: rs,
        originContext: { from: 'find', state: rs, snapshot: originSnapshot },
      }))
    },
    [cancelPendingOpen, captureFindOriginSnapshot, hasActiveOrganizeUnsavedWork, port],
  )

  const handleShellNavigate = (nav: NavId) => {
    const tab = catalogTabForNavigation(nav)
    if (tab) selectWorkspaceTab(tab)
  }

  const activeRecordDisputes =
    state.activeRecord && disputesByRecordId
      ? disputesByRecordId[state.activeRecord.recordId]
      : undefined

  const moveSourceFolders = activeFolders.filter((f) => f.recordIds.includes(state.moveRecordId))
  const moveTargetFolders = activeFolders.filter(
    (f) => f.id !== state.moveFromFolderId && !f.recordIds.includes(state.moveRecordId),
  )

  const activeOrganizeValue = activeOrganizeSourceDetail
    ? makeSourceVersionKey(activeOrganizeSourceDetail.sourceId, activeOrganizeSourceDetail.version)
    : ''

  const catalogContent = (
    <div className={styles.workspaceRoot} data-testid="catalog-workspace" data-scope={state.scopeIdentity}>
      <div className={styles.workspaceBar}>
        <div
          className={styles.tabRow}
          role="tablist"
          aria-label="目录、日历、查找、整理与详情切换"
        >
          {WORKSPACE_TABS.map((tab, idx) => {
            const selected = state.activeTab === tab.id
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabButtonRefs.current[tab.id] = el
                }}
                type="button"
                role="tab"
                id={`${baseId}-tab-${tab.id}`}
                aria-controls={`${baseId}-panel-${tab.id}`}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className={styles.tabButton}
                data-testid={`catalog-tab-${tab.id}`}
                onClick={() => selectWorkspaceTab(tab.id)}
                onKeyDown={(e) => handleWorkspaceTabKeyDown(e, idx)}
              >
                {tab.label}
              </button>
            )
          })}
        </div>

        <div className={styles.metaCluster}>
          <span className={styles.statPill} data-testid="catalog-run-count">
            独立运行：{state.recordsDistinctRunCount}
          </span>
          <span className={styles.statPill} data-testid="catalog-folder-count">
            目录：{activeFolders.length}
          </span>
          {state.activeTab === 'library' && movableRecords.length > 0 && (
            <button
              type="button"
              className={styles.actionButton}
              data-testid="open-cross-folder-move-btn"
              disabled={readOnly || offline}
              onClick={(e) => openMoveDialog(e.currentTarget)}
            >
              跨目录移动
            </button>
          )}
        </div>
      </div>

      {state.errorMessage && (
        <div
          className={`${styles.noticeBanner} ${
            state.activeConflictA12 ? styles.conflictBanner : styles.errorBanner
          }`}
          role="alert"
          data-testid="catalog-error-alert"
        >
          <span>{state.errorMessage}</span>
          <button
            type="button"
            className={styles.actionButton}
            onClick={() => setState((prev) => ({ ...prev, errorMessage: null }))}
          >
            关闭提示
          </button>
        </div>
      )}

      {state.statusNotice && (
        <div
          className={styles.noticeBanner}
          role="status"
          aria-live="polite"
          data-testid="catalog-status-notice"
        >
          <span>{state.statusNotice}</span>
        </div>
      )}

      {state.activeTab === 'library' && (
        <div
          role="tabpanel"
          id={`${baseId}-panel-library`}
          aria-labelledby={`${baseId}-tab-library`}
        >
          <LibraryView
            libraryKey={`${state.scopeIdentity}:${state.scopeGeneration}`}
            folders={libraryFolders}
            records={libraryRecords}
            recentLocations={state.recentLocations}
            pinnedViews={pinnedViews}
            selectedFolderId={state.selectedFolderId}
            initialReturnState={state.libraryReturnState ?? undefined}
            saveState={saveState}
            loading={state.catalogLoading}
            hasMore={state.recordsNextCursor !== null}
            loadingMore={state.loadingMoreRecords}
            disabled={readOnly || offline}
            onReturnStateChange={(rs) => {
              if (libraryFiltersChanged(state.libraryReturnState, rs)) cancelPendingOpen()
              setState((prev) => ({ ...prev, libraryReturnState: rs }))
            }}
            onSelectFolder={(folderId, rs) => {
              if (folderId !== state.selectedFolderId) cancelPendingOpen()
              setState((prev) => ({
                ...prev,
                selectedFolderId: folderId,
                libraryReturnState: rs,
              }))
              void refreshCatalogData(folderId)
            }}
            onOpenRecord={(recordId, rs) => {
              void openRecordDetail(recordId, {
                subTab: 'detail',
                origin: { from: 'library', state: rs },
              })
            }}
            onOpenRecentLocation={(item, rs) => {
              if (item.kind === 'record') {
                void openRecordDetail(item.id, {
                  subTab: 'detail',
                  origin: { from: 'library', state: rs },
                })
              } else if (item.kind === 'folder') {
                if (item.id !== state.selectedFolderId) cancelPendingOpen()
                setState((prev) => ({ ...prev, selectedFolderId: item.id }))
                void refreshCatalogData(item.id)
              }
            }}
            onCreateFolder={handleFolderMutation}
            onLinkRecords={handleFolderMutation}
            onUnlinkRecord={handleFolderMutation}
            onRemoveFolder={handleFolderMutation}
            onLoadMore={handleLoadMoreRecords}
          />
        </div>
      )}

      {state.activeTab === 'calendar' && (
        <div
          role="tabpanel"
          id={`${baseId}-panel-calendar`}
          aria-labelledby={`${baseId}-tab-calendar`}
        >
          <CalendarView
            calendarKey={`${state.scopeIdentity}:${state.scopeGeneration}`}
            selectedMonth={state.calendarMonth}
            selectedDate={state.calendarDate}
            todayDate={todayDate}
            entriesByDate={state.calendarEntriesByDate}
            undatedItems={state.calendarUndatedItems}
            daySummaries={state.calendarDaySummaries}
            activeTab={state.calendarActiveTab}
            topicFilter={state.calendarTopicFilter}
            availableTopics={state.calendarTopics}
            loading={state.catalogLoading}
            offline={offline}
            saveState={saveState}
            returnState={state.calendarReturnState}
            onSelectDate={(isoDate, nextMonth) => {
              const monthChanged = nextMonth !== state.calendarMonth
              if (monthChanged || isoDate !== state.calendarDate) cancelPendingOpen()
              setState((prev) => ({
                ...prev,
                calendarDate: isoDate,
                calendarMonth: nextMonth,
              }))
              if (monthChanged) {
                void loadCalendarFor(nextMonth, state.calendarTopicFilter)
              }
            }}
            onChangeMonth={(yearMonth) => {
              if (yearMonth !== state.calendarMonth) cancelPendingOpen()
              setState((prev) => ({ ...prev, calendarMonth: yearMonth }))
              void loadCalendarFor(yearMonth, state.calendarTopicFilter)
            }}
            onTabChange={(nextTab) => {
              if (nextTab !== state.calendarActiveTab) cancelPendingOpen()
              setState((prev) => ({ ...prev, calendarActiveTab: nextTab }))
            }}
            onTopicFilterChange={(topic) => {
              if (topic !== state.calendarTopicFilter) cancelPendingOpen()
              setState((prev) => ({ ...prev, calendarTopicFilter: topic }))
              void loadCalendarFor(state.calendarMonth, topic)
            }}
            onOpenEntry={(entry, rs) => {
              void openRecordDetail(entry.recordId, {
                subTab: 'detail',
                origin: { from: 'calendar', state: rs },
              })
            }}
            onOpenOriginRecord={(originRecordId, _originDate, rs) => {
              void openRecordDetail(originRecordId, {
                subTab: 'detail',
                origin: { from: 'calendar', state: rs },
              })
            }}
            onAssignDate={readOnly || offline ? undefined : handleAssignUndatedDate}
            onSwitchToLibrary={(ctx) => {
              cancelPendingOpen()
              const matchedFolder = ctx.topicFilter
                ? activeFolders.find((f) => f.label === ctx.topicFilter)
                : undefined
              setState((prev) => ({
                ...prev,
                activeTab: 'library',
                selectedFolderId: matchedFolder?.id ?? null,
              }))
              void refreshCatalogData(matchedFolder?.id ?? null)
            }}
            onRetry={() =>
              void loadCalendarFor(state.calendarMonth, state.calendarTopicFilter, undefined, undefined, true)
            }
          />
        </div>
      )}

      {state.activeTab === 'find' && (
        <div
          role="tabpanel"
          id={`${baseId}-panel-find`}
          aria-labelledby={`${baseId}-tab-find`}
        >
          <FindView
            showFindConditions
            findKey={`${state.scopeIdentity}:${state.scopeGeneration}`}
            query={state.searchQuery}
            mode={state.searchMode}
            filters={state.searchFilters}
            items={findDisplayMapping.displayItems}
            distinctRunCount={state.searchDistinctRunCount}
            asOf={state.searchAsOf}
            scopeLabel={state.searchScopeLabel}
            nextCursor={state.searchNextCursor}
            loading={state.searchLoading}
            loadingMore={state.searchLoadingMore}
            offline={offline}
            error={state.searchError}
            returnState={state.searchReturnState}
            saveState={saveState}
            readOnly={readOnly}
            onSearch={(req) => {
              cancelPendingOpen()
              return executeSearch(req, false)
            }}
            onLoadMore={(cursor, req) => {
              cancelPendingOpen()
              return executeSearch({ ...req, cursor }, true)
            }}
            onFilterChange={(nextFilters, nextMode) => {
              cancelPendingOpen()
              const prevAutoIds = (state.searchFilters.chips ?? [])
                .filter((c) => c.autoParsed)
                .map((c) => c.id)
              const nextChipIds = new Set((nextFilters.chips ?? []).map((c) => c.id))
              const newlySuppressed = prevAutoIds.filter((id) => !nextChipIds.has(id))
              const nextSuppressed = Array.from(
                new Set([...state.suppressedAutoChipIds, ...newlySuppressed]),
              )
              return executeSearch(
                {
                  query: state.searchQuery,
                  mode: nextMode ?? state.searchMode,
                  filters: nextFilters,
                },
                false,
                undefined,
                undefined,
                nextSuppressed,
              )
            }}
            onSaveReturnState={(rs) => setState((prev) => ({ ...prev, searchReturnState: rs }))}
            onOpenItem={(displayItem, rs) => {
              const item = findDisplayMapping.originalByDisplayId.get(displayItem.id) ?? displayItem
              const snapshot = captureFindOriginSnapshot()
              if (item.kind === 'unfiled_source' || item.kind === 'source' || item.kind === 'file') {
                handleJumpFindToOrganize(item, rs, false, { originSnapshot: snapshot })
                return
              }
              void openRecordDetail(item.id, {
                subTab: 'detail',
                origin: { from: 'find', state: rs, snapshot },
              })
            }}
            onInspectSource={(displayItem, rs) => {
              const item = findDisplayMapping.originalByDisplayId.get(displayItem.id) ?? displayItem
              const snapshot = captureFindOriginSnapshot()
              if (item.kind === 'unfiled_source' || item.kind === 'source' || item.kind === 'file') {
                handleJumpFindToOrganize(item, rs, true, { originSnapshot: snapshot })
                return
              }
              // F1-1 + BPNG-3: resolve server exact locator (never guess among duplicate filenames) strictly once after record & pinned sources load!
              void openRecordDetail(item.id, {
                subTab: 'evidence',
                origin: { from: 'find', state: rs, snapshot },
                inspectFindItem: item,
              })
            }}
            onOpenNewRecord={
              onOpenCapture
                ? () => {
                    const fn = onOpenCaptureRef.current
                    if (fn) notifySafely(() => fn())
                  }
                : undefined
            }
          />
        </div>
      )}

      {/* F2-2: keep Detail mounted once a record is loaded (hidden when on another tab) so unsaved edits & A12 custom merge texts survive top-level tab switches! */}
      {(state.activeTab === 'detail' || state.activeRecord !== null) && (
        <div
          role="tabpanel"
          id={`${baseId}-panel-detail`}
          aria-labelledby={`${baseId}-tab-detail`}
          className={styles.detailLayout}
          hidden={state.activeTab !== 'detail'}
        >
          <div className={styles.detailHeader}>
            <div className={styles.metaCluster}>
              <button
                type="button"
                className={styles.actionButton}
                data-testid="detail-back-origin-btn"
                onClick={handleBackToOrigin}
              >
                返回上一处
              </button>
              <h2 className={styles.sectionHeading}>
                {state.activeRecord
                  ? `${extractDisplayCode(state.activeRecord) ?? state.activeRecord.recordId.slice(0, 8)} · v${state.activeRecord.version}`
                  : '未选择记录'}
              </h2>
            </div>
            {state.activeRecord && (
              <div className={styles.tabRow} role="tablist" aria-label="记录详情与证据冲突面板">
                {(
                  [
                    { id: 'detail', label: '记录编辑与争议', panelId: `${baseId}-subpanel-detail` },
                    { id: 'evidence', label: '原件片段定位', panelId: `${baseId}-subpanel-workspace` },
                    {
                      id: 'revisions',
                      label: state.activeConflictA12 ? '三方冲突（待处理）' : '修订历史',
                      panelId: `${baseId}-subpanel-workspace`,
                    },
                  ] as const
                ).map((sub, idx) => {
                  const selected = state.detailSubTab === sub.id
                  return (
                    <button
                      key={sub.id}
                      ref={(el) => {
                        detailSubTabRefs.current[sub.id] = el
                      }}
                      type="button"
                      role="tab"
                      id={`${baseId}-subtab-${sub.id}`}
                      aria-controls={sub.panelId}
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      className={styles.tabButton}
                      data-testid={`detail-subtab-${sub.id}`}
                      onClick={() => setState((prev) => ({ ...prev, detailSubTab: sub.id }))}
                      onKeyDown={(e) => handleDetailSubTabKeyDown(e, idx)}
                    >
                      {sub.label}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {state.detailLocatorNotice && (
            <div
              className={styles.noticeBanner}
              role="status"
              aria-live="polite"
              data-testid="detail-locator-notice"
            >
              <span>{state.detailLocatorNotice}</span>
              <button
                type="button"
                className={styles.actionButton}
                onClick={() => setState((prev) => ({ ...prev, detailLocatorNotice: null }))}
              >
                收起定位提示
              </button>
            </div>
          )}

          {state.activeRecord && detailRecordForA12 ? (
            <>
              <div
                ref={detailEditorPanelRef}
                role="tabpanel"
                id={`${baseId}-subpanel-detail`}
                aria-labelledby={`${baseId}-subtab-detail`}
                hidden={state.detailSubTab !== 'detail'}
              >
                <RecordDetailView
                  recordKey={`${state.scopeIdentity}:${state.scopeGeneration}:${state.activeRecord.recordId}:${state.detailResetSeq}`}
                  record={state.activeRecord}
                  displayCode={extractDisplayCode(state.activeRecord)}
                  title={extractRecordTitle(
                    state.activeRecord,
                    extractDisplayCode(state.activeRecord),
                  )}
                  sources={detailSourceSummaries}
                  revisions={state.activeRecordRevisions}
                  disputes={activeRecordDisputes}
                  versionConflict={state.activeConflictG05}
                  saveState={saveState}
                  offline={offline}
                  readOnly={readOnly}
                  onSaveRecord={handleDetailSaveRecord}
                  onSaveAsNewRecord={handleDetailSaveAsNew}
                  onReloadRecord={handleDetailReloadRecord}
                  onResolveVersionConflict={handleDetailResolveG05Conflict}
                  onResolveDispute={
                    onResolveDispute && state.activeRecord
                      ? (res) => {
                          const fn = onResolveDisputeRef.current
                          return fn ? fn(state.activeRecord!.recordId, res) : undefined
                        }
                      : undefined
                  }
                  onRestoreRevision={handleDetailRestoreRevision}
                  onInspectSource={(ref) => {
                    pendingInspectRef.current = {
                      scopeIdentity: state.scopeIdentity,
                      scopeGeneration: state.scopeGeneration,
                      recordId: state.activeRecord!.recordId,
                      ref,
                    }
                    setState((prev) => ({
                      ...prev,
                      detailSubTab: 'evidence',
                      detailLocatorNotice: null,
                    }))
                  }}
                />
              </div>

              <div
                role="tabpanel"
                id={`${baseId}-subpanel-workspace`}
                aria-labelledby={`${baseId}-subtab-${state.detailSubTab === 'revisions' ? 'revisions' : 'evidence'}`}
                hidden={state.detailSubTab === 'detail'}
                onClick={(e) => {
                  const tabEl = (e.target as HTMLElement | null)?.closest?.('[data-workspace-tab]')
                  const nextSub = tabEl?.getAttribute('data-workspace-tab')
                  if (
                    (nextSub === 'evidence' || nextSub === 'revisions') &&
                    nextSub !== liveStateRef.current.detailSubTab
                  ) {
                    setState((prev) => ({ ...prev, detailSubTab: nextSub }))
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
                  const tabEl = (e.target as HTMLElement | null)?.closest?.('[data-workspace-tab]')
                  const curSub = tabEl?.getAttribute('data-workspace-tab')
                  if (curSub === 'evidence' || curSub === 'revisions') {
                    const nextSub: CatalogDetailSubTab =
                      curSub === 'evidence' ? 'revisions' : 'evidence'
                    setState((prev) => ({ ...prev, detailSubTab: nextSub }))
                  }
                }}
              >
                <RevisionEvidenceWorkspace
                  scopeKey={`${state.scopeIdentity}:${state.scopeGeneration}:${state.activeRecord.recordId}:${state.a12ResetSeq}`}
                  record={detailRecordForA12}
                  displayCode={extractDisplayCode(state.activeRecord)}
                  title={extractRecordTitle(
                    state.activeRecord,
                    extractDisplayCode(state.activeRecord),
                  )}
                  sourceVersions={effectiveDetailSources}
                  pageAssets={effectiveDetailPageAssets}
                  revisions={detailSubsequentRevisions}
                  activeConflict={state.activeConflictA12}
                  port={revisionEvidencePort}
                  initialTab={state.detailSubTab === 'revisions' ? 'revisions' : 'evidence'}
                  readOnly={
                    readOnly || ((offline || !port?.patchRecord) && state.detailSubTab === 'evidence')
                  }
                  offline={offline}
                  saveState={saveState}
                  controllerRef={revisionsHandleRef}
                  onSourceRefCreated={
                    port?.patchRecord && !readOnly && !offline
                      ? handleAttachSourceRefToActiveRecord
                      : undefined
                  }
                  onInspectPinnedRef={(ref) => {
                    if (liveStateRef.current.detailLocatorNotice) {
                      setState((prev) => ({ ...prev, detailLocatorNotice: null }))
                    }
                    if (onInspectSourceRefRef.current) {
                      const fn = onInspectSourceRefRef.current
                      notifySafely(() => fn(ref))
                    }
                  }}
                  onConflictResolved={handleA12ConflictResolved}
                />
              </div>
            </>
          ) : (
            <div className={styles.emptyCard} data-testid="detail-empty-state">
              请先从实验库、每日记录或全局查找中选择一条记录。
            </div>
          )}
        </div>
      )}

      {/* F2-2: keep Organize mounted once visited (hidden on other tabs) so unsaved split/merge drafts survive tab switches! */}
      {state.hasVisitedOrganize && (
        <div
          ref={organizePanelRef}
          role="tabpanel"
          id={`${baseId}-panel-organize`}
          aria-labelledby={`${baseId}-tab-organize`}
          hidden={state.activeTab !== 'organize'}
        >
          <div className={styles.toolbarPanel}>
            <div className={styles.inlineField}>
              {state.originContext?.from === 'find' && (
                <button
                  type="button"
                  className={styles.actionButton}
                  data-testid="organize-back-find-btn"
                  onClick={handleBackToOrigin}
                >
                  返回查找结果
                </button>
              )}
              <label htmlFor={`${baseId}-org-source`} className={styles.fieldLabel}>
                当前整理来源：
              </label>
              <select
                id={`${baseId}-org-source`}
                className={styles.selectInput}
                data-testid="organize-source-select"
                value={activeOrganizeValue}
                onChange={(e) => {
                  const nextKey = e.target.value
                  if (nextKey === activeOrganizeValue) return
                  cancelPendingOpen()
                  if (hasActiveOrganizeUnsavedWork()) {
                    const matched = organizeSourceOptions.find(
                      (s) => makeSourceVersionKey(s.sourceId, s.version) === nextKey,
                    )
                    const label = matched
                      ? matched.source.kind === 'text'
                        ? `文本 v${matched.version} · ${truncateCodePoints(matched.source.text, 24)}`
                        : matched.source.kind === 'managed'
                          ? formatManagedOrganizeOptionLabel(matched)
                          : `外链 v${matched.version} · ${truncateCodePoints(matched.source.locator, 32)}`
                      : nextKey
                    setState((prev) => ({
                      ...prev,
                      pendingOrganizeSwitch: {
                        kind: 'select',
                        nextSourceKey: nextKey,
                        targetLabel: label,
                        triggerEl: e.currentTarget,
                      },
                    }))
                    return
                  }
                  applyOrganizeSourceSelection(nextKey)
                }}
              >
                {state.organizeSourcePinned && !activeOrganizeSourceDetail && (
                  <option value="" disabled>
                    未定位到目标来源（请手动选择）
                  </option>
                )}
                {organizeSourceOptions.map((src) => {
                  const optKey = makeSourceVersionKey(src.sourceId, src.version)
                  const label =
                    src.source.kind === 'text'
                      ? `文本 v${src.version} · ${truncateCodePoints(src.source.text, 24)}`
                      : src.source.kind === 'managed'
                        ? formatManagedOrganizeOptionLabel(src)
                        : `外链 v${src.version} · ${truncateCodePoints(src.source.locator, 32)}`
                  return (
                    <option key={optKey} value={optKey}>
                      {label}
                    </option>
                  )
                })}
              </select>
            </div>
            <div className={styles.metaCluster}>
              <button
                type="button"
                className={styles.actionButton}
                data-testid="organize-refresh-btn"
                disabled={state.catalogLoading}
                onClick={() => {
                  void refreshCatalogData()
                  void refreshOrganizeRevisions(state.organizeSourceKey)
                }}
              >
                刷新版本
              </button>
              <span className={styles.statPill}>空间记录：{state.records.length} 条</span>
            </div>
          </div>

          {state.organizeLocatorNotice && (
            <div className={styles.noticeBanner} role="status" data-testid="organize-locator-notice">
              <span>{state.organizeLocatorNotice}</span>
              <button
                type="button"
                className={styles.actionButton}
                onClick={() => setState((prev) => ({ ...prev, organizeLocatorNotice: null }))}
              >
                收起定位提示
              </button>
            </div>
          )}

          {organizeSourceInput ? (
            <OrganizeView
              organizeKey={`${state.scopeIdentity}:${state.scopeGeneration}:${activeOrganizeValue || 'none'}`}
              source={organizeSourceInput}
              targetRecords={organizeTargetRecords}
              revisions={buildOrganizeRevisions(state.organizeRevisions)}
              undoImpact={state.organizeUndoImpact}
              saveState={saveState}
              offline={offline}
              readOnly={readOnly}
              onExecuteCommand={handleExecuteOrganizeCommand}
              onRequestUndoImpact={handleRequestUndoImpact}
              onConfirmUndo={handleConfirmUndo}
              onInspectLocator={(ref) => {
                if (onInspectSourceRefRef.current) {
                  const fn = onInspectSourceRefRef.current
                  notifySafely(() => fn(ref))
                }
                const nextPage = extractPageFromLocator(ref.locator)
                const assets =
                  activeOrganizeSourceDetail && port?.getPagePreviewAssets
                    ? port.getPagePreviewAssets(
                        activeOrganizeSourceDetail.sourceId,
                        activeOrganizeSourceDetail.version,
                      )
                    : []
                const previewRes =
                  activeOrganizeSourceDetail?.source.kind === 'managed' && nextPage !== null
                    ? selectOrganizePagePreviewAsset(activeOrganizeSourceDetail, assets, nextPage)
                    : null
                const notice = buildOrganizeLocatorStatusNotice(
                  ref,
                  activeOrganizeSourceDetail,
                  previewRes,
                )
                setState((prev) => ({
                  ...prev,
                  ...(nextPage !== null
                    ? {
                        organizeActivePage: nextPage,
                        organizePreviewAmbiguous: false,
                        organizePreparedPreview:
                          prev.organizePreparedPreview &&
                          activeOrganizeSourceDetail &&
                          prev.organizePreparedPreview.sourceId ===
                            activeOrganizeSourceDetail.sourceId &&
                          prev.organizePreparedPreview.version ===
                            activeOrganizeSourceDetail.version &&
                          prev.organizePreparedPreview.page === nextPage
                            ? prev.organizePreparedPreview
                            : null,
                      }
                    : {}),
                  organizeLocatorNotice: notice,
                }))
              }}
            />
          ) : (
            <div className={styles.emptyCard} data-testid="organize-empty-state">
              {state.organizeSourcePinned && state.sources.length > 0
                ? '未自动切换到其他无关来源；请在上方「当前整理来源」下拉框中手动选择要整理的来源。'
                : '当前空间暂无待整理来源。请先在快记或录入入口保存文字、照片或外部位置。'}
            </div>
          )}
        </div>
      )}

      <Dialog
        open={state.moveDialogOpen}
        onClose={() => {
          if (!state.moveSubmitting) {
            setState((prev) => ({
              ...prev,
              moveDialogOpen: false,
              moveError: null,
              moveBaseline: null,
            }))
          }
        }}
        title="跨目录移动记录"
        description="安全移动会先关联目标目录、再移出原目录，原记录与独立运行历史绝不丢失。"
        returnFocusTo={state.moveTriggerEl}
        getFallbackFocusTarget={() => tabButtonRefs.current.library ?? null}
        dismissible={!state.moveSubmitting}
      >
        <div className={styles.dialogBody}>
          <div className={styles.dialogField}>
            <label htmlFor={`${baseId}-move-rec`} className={styles.fieldLabel}>
              选择记录
            </label>
            <select
              id={`${baseId}-move-rec`}
              className={styles.selectInput}
              data-testid="move-record-select"
              value={state.moveRecordId}
              disabled={state.moveSubmitting}
              onChange={(e) => {
                const nextRecId = e.target.value
                const fromF = activeFolders.find((f) => f.recordIds.includes(nextRecId))
                const toF = activeFolders.find(
                  (f) => f.id !== fromF?.id && !f.recordIds.includes(nextRecId),
                )
                setState((prev) => ({
                  ...prev,
                  moveRecordId: nextRecId,
                  moveFromFolderId: fromF?.id ?? '',
                  moveToFolderId: toF?.id ?? '',
                  moveBaseline: makeMoveBaseline(
                    activeFolders,
                    nextRecId,
                    fromF?.id ?? '',
                    toF?.id ?? '',
                  ),
                  moveError: null,
                }))
              }}
            >
              {movableRecords.map((r) => {
                const code = extractDisplayCode(r)
                const title = extractRecordTitle(r, code)
                return (
                  <option key={r.recordId} value={r.recordId}>
                    {code ? `${code} · ${title}` : title}
                  </option>
                )
              })}
            </select>
          </div>

          <div className={styles.dialogField}>
            <label htmlFor={`${baseId}-move-from`} className={styles.fieldLabel}>
              移出原目录
            </label>
            <select
              id={`${baseId}-move-from`}
              className={styles.selectInput}
              data-testid="move-from-folder-select"
              value={state.moveFromFolderId}
              disabled={state.moveSubmitting}
              onChange={(e) => {
                const nextFrom = e.target.value
                const nextTo =
                  state.moveToFolderId !== nextFrom &&
                  moveTargetFolders.some((f) => f.id === state.moveToFolderId)
                    ? state.moveToFolderId
                    : (activeFolders.find(
                        (f) => f.id !== nextFrom && !f.recordIds.includes(state.moveRecordId),
                      )?.id ?? '')
                setState((prev) => ({
                  ...prev,
                  moveFromFolderId: nextFrom,
                  moveToFolderId: nextTo,
                  moveBaseline: makeMoveBaseline(
                    activeFolders,
                    prev.moveRecordId,
                    nextFrom,
                    nextTo,
                  ),
                  moveError: null,
                }))
              }}
            >
              {moveSourceFolders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}（v{f.version}）
                </option>
              ))}
            </select>
          </div>

          <div className={styles.dialogField}>
            <label htmlFor={`${baseId}-move-to`} className={styles.fieldLabel}>
              移入目标目录
            </label>
            <select
              id={`${baseId}-move-to`}
              className={styles.selectInput}
              data-testid="move-to-folder-select"
              value={state.moveToFolderId}
              disabled={state.moveSubmitting}
              onChange={(e) => {
                const nextTo = e.target.value
                setState((prev) => ({
                  ...prev,
                  moveToFolderId: nextTo,
                  moveBaseline: makeMoveBaseline(
                    activeFolders,
                    prev.moveRecordId,
                    prev.moveFromFolderId,
                    nextTo,
                  ),
                  moveError: null,
                }))
              }}
            >
              {moveTargetFolders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}（v{f.version}）
                </option>
              ))}
            </select>
          </div>

          {state.moveError && (
            <div
              className={`${styles.noticeBanner} ${styles.errorBanner}`}
              role="alert"
              data-testid="move-error-alert"
            >
              {state.moveError}
            </div>
          )}

          <div className={styles.dialogActions}>
            <button
              type="button"
              className={styles.actionButton}
              disabled={state.moveSubmitting}
              onClick={() =>
                setState((prev) => ({
                  ...prev,
                  moveDialogOpen: false,
                  moveError: null,
                  moveBaseline: null,
                }))
              }
            >
              取消
            </button>
            <button
              type="button"
              className={`${styles.actionButton} ${styles.primaryButton}`}
              data-testid="confirm-cross-folder-move-btn"
              disabled={
                state.moveSubmitting ||
                !state.moveRecordId ||
                !state.moveFromFolderId ||
                !state.moveToFolderId
              }
              onClick={() => void handleConfirmMoveRecord()}
            >
              {state.moveSubmitting ? '正在移动…' : '确认移动'}
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={state.pendingRecordSwitch !== null}
        onClose={() => {
          cancelDetailRead(detailAbortRef, detailSeqRef)
          setState((prev) => ({ ...prev, pendingRecordSwitch: null, detailLoading: false }))
        }}
        title="当前记录有未保存的修改"
        description={
          state.activeRecord && state.pendingRecordSwitch
            ? `记录「${extractDisplayCode(state.activeRecord) ?? state.activeRecord.recordId.slice(0, 8)}」存在未保存的编辑内容或未完成的冲突裁决。直接切换到「${state.pendingRecordSwitch.targetLabel}」将丢弃这些未保存内容。`
            : '当前记录存在未保存内容，切换记录将丢弃未保存修改。'
        }
        initialFocusRef={dirtySwitchStayBtnRef}
        returnFocusTo={state.pendingRecordSwitch?.triggerEl}
        getFallbackFocusTarget={() => tabButtonRefs.current.detail ?? tabButtonRefs.current.library ?? null}
      >
        <div className={styles.dialogBody} data-testid="detail-dirty-switch-dialog">
          <div className={styles.dialogActions}>
            <button
              ref={dirtySwitchStayBtnRef}
              type="button"
              className={`${styles.actionButton} ${styles.primaryButton}`}
              data-testid="stay-on-dirty-record-btn"
              onClick={() => {
                cancelDetailRead(detailAbortRef, detailSeqRef)
                setState((prev) => ({
                  ...prev,
                  pendingRecordSwitch: null,
                  detailLoading: false,
                  activeTab: 'detail',
                }))
              }}
            >
              继续留在当前记录
            </button>
            <button
              type="button"
              className={styles.actionButton}
              data-testid="discard-and-switch-record-btn"
              onClick={() => {
                const pending = liveStateRef.current.pendingRecordSwitch
                const discardBaselineSignature = captureActiveDetailDraftSignature()
                setState((prev) => ({ ...prev, pendingRecordSwitch: null }))
                if (pending) {
                  void openRecordDetail(pending.targetRecordId, {
                    ...pending.options,
                    forceDiscardDirty: true,
                    discardBaselineSignature,
                  })
                }
              }}
            >
              放弃未保存修改并切换
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={state.pendingOrganizeSwitch !== null}
        onClose={() => setState((prev) => ({ ...prev, pendingOrganizeSwitch: null }))}
        title="当前整理草稿尚未提交"
        description={
          state.pendingOrganizeSwitch
            ? `当前待整理来源存在未提交的拆分、合并或引用草稿。直接切换到「${state.pendingOrganizeSwitch.targetLabel}」将丢弃这些整理草稿。`
            : '当前待整理来源存在未提交草稿，切换来源将丢弃未保存内容。'
        }
        initialFocusRef={organizeDirtySwitchStayBtnRef}
        returnFocusTo={state.pendingOrganizeSwitch?.triggerEl}
        getFallbackFocusTarget={() => tabButtonRefs.current.organize ?? tabButtonRefs.current.find ?? null}
      >
        <div className={styles.dialogBody} data-testid="organize-dirty-switch-dialog">
          <div className={styles.dialogActions}>
            <button
              ref={organizeDirtySwitchStayBtnRef}
              type="button"
              className={`${styles.actionButton} ${styles.primaryButton}`}
              data-testid="stay-on-dirty-organize-btn"
              onClick={() =>
                setState((prev) => ({
                  ...prev,
                  pendingOrganizeSwitch: null,
                  activeTab: 'organize',
                  hasVisitedOrganize: true,
                }))
              }
            >
              继续保留整理草稿
            </button>
            <button
              type="button"
              className={styles.actionButton}
              data-testid="discard-and-switch-organize-btn"
              onClick={() => {
                const pending = liveStateRef.current.pendingOrganizeSwitch
                setState((prev) => ({ ...prev, pendingOrganizeSwitch: null }))
                if (!pending) return
                cancelPendingOpen()
                if (pending.kind === 'select') {
                  applyOrganizeSourceSelection(pending.nextSourceKey)
                } else if (pending.kind === 'find_jump') {
                  handleJumpFindToOrganize(
                    pending.item,
                    pending.returnState,
                    pending.invokeInspect,
                    {
                      forceDiscardDirty: true,
                      originSnapshot: pending.originSnapshot,
                    },
                  )
                } else if (pending.kind === 'imperative') {
                  const matched = liveStateRef.current.sources.find(
                    (s) =>
                      makeSourceVersionKey(s.sourceId, s.version) === pending.sourceId ||
                      (!pending.sourceId.includes('@') && s.sourceId === pending.sourceId),
                  )
                  const nextKey = matched
                    ? makeSourceVersionKey(matched.sourceId, matched.version)
                    : pending.sourceId
                  applyOrganizeSourceSelection(nextKey)
                  void refreshOrganizeRevisions(pending.sourceId)
                } else if (pending.kind === 'origin_back') {
                  applyOrganizeSourceSelection(pending.sourceKey)
                }
              }}
            >
              放弃整理草稿并切换
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  )

  const workspaceContent = <StructuredFolders.Provider value={activeFolders}>
    {catalogContent}
  </StructuredFolders.Provider>

  if (!embedInShell) {
    return workspaceContent
  }

  return (
    <AppShell
      activeNav={activeNav}
      onNavigate={handleShellNavigate}
      onMobileTabAction={(tab) => {
        if (tab === 'find' || tab === 'library') {
          selectWorkspaceTab(tab)
        } else if (tab === 'add' && onOpenCaptureRef.current) {
          const fn = onOpenCaptureRef.current
          notifySafely(() => fn())
        }
      }}
      pinnedViews={pinnedViews}
      eyebrow={eyebrow}
      pageTitle="实验目录、日历与整理工作区"
      searchQuery={state.searchQuery}
      onSearchChange={(q) => setState((prev) => ({ ...prev, searchQuery: q }))}
      onSearchSubmit={(q) => {
        selectWorkspaceTab('find')
        void executeSearch({ query: q, mode: state.searchMode, filters: state.searchFilters }, false)
      }}
      primaryActionLabel="新建记录"
      onPrimaryAction={
        onOpenCapture
          ? () => {
              const fn = onOpenCaptureRef.current
              if (fn) notifySafely(() => fn())
            }
          : undefined
      }
      showBack={
        (state.activeTab === 'detail' && state.originContext !== null) ||
        (state.activeTab === 'organize' && state.originContext?.from === 'find')
      }
      onBack={handleBackToOrigin}
    >
      {workspaceContent}
    </AppShell>
  )
}
