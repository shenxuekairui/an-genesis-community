import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import type {
  CreateRecord,
  PatchRecord,
  RecordDetail,
  RecordReceipt,
  SourceRef,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import { Dialog } from '../../ui/index.ts'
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
  QueueView,
  computeFilterCounts,
  computeQueueSummary,
  hasSessionErrorInItems,
  type QueueFileSlotStatus,
  type QueueFilter,
  type SyncQueueItem,
} from '../../views/queue/index.ts'
import {
  buildDetailSourceSummaries,
  buildSubsequentRevisions,
  extractDisplayCode,
  extractRecordTitle,
  extractWorkspaceConflict,
  isAbortError,
  recordDetailToRevisionSnapshot,
  resolveFindRecordInspectTarget,
  type CatalogRevisionRecord,
} from '../catalog/index.ts'
import {
  MobileNavigationShell,
  type BackHandlingEffect,
  type LifecycleEffect,
  type MobileNavigationHandle,
  type MobileRouteEntry,
} from '../mobile-navigation/index.ts'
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
  buildMobileHistoryDisplayMapping,
  buildMobileHistoryScopeKey,
  canonicalFindItemKey,
  canonicalSourceRefKey,
  createMobileHistorySnapshot,
  deduplicateRecordAllSourceRefs,
  evaluateRecordQueueConsistency,
  extractDirectRecordIdQuery,
  freezeMobileHistorySnapshot,
  isCrossRecordConflictError,
  isSessionExpiredError,
  isValidUuidV4,
  makePinnedSourceKey,
  mergeEffectiveDetailSources,
  normalizeMobileHistoryError,
  parseMobileHistorySnapshot,
  validateMobileRecordDetail,
  validateProgressedRecordDetail,
  validateQueueActionReceipt,
  validateQueuePageResult,
} from './mobile-history-state.ts'
import type {
  MobileHistoryDetailSubTab,
  MobileHistoryFindSnapshot,
  MobileHistoryOriginContext,
  MobileHistoryPageProps,
  MobileHistoryPort,
  MobileHistoryStateSnapshot,
  MobileHistorySurface,
  MobileQueuePageResult,
} from './types.ts'
import styles from './mobile-history.module.css'

const HISTORY_ROOT_ROUTE: MobileRouteEntry = Object.freeze({
  id: 'mobile-history-root',
  kind: 'library',
  label: '手机历史与同步',
})

const SURFACES: readonly { readonly id: MobileHistorySurface, readonly label: string }[] = [
  { id: 'history', label: '历史查找' },
  { id: 'queue', label: '待传与同步' },
  { id: 'detail', label: '记录详情' },
]

const DETAIL_SUBTABS: readonly {
  readonly id: MobileHistoryDetailSubTab
  readonly label: string
}[] = [
  { id: 'detail', label: '详情编辑' },
  { id: 'evidence', label: '原件与附件' },
  { id: 'revisions', label: '冲突与修订' },
]

function notifySafely(fn: () => void): void {
  try {
    fn()
  } catch {
    // Observer callbacks must never corrupt committed mobile history state.
  }
}

function createAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

function createInvalidReceiptError(): Error & { code: 'INVALID_RECEIPT' } {
  return Object.assign(new Error('INVALID_RECEIPT'), { code: 'INVALID_RECEIPT' as const })
}

type PendingInspectTicket = {
  readonly scopeIdentity: string
  readonly scopeGeneration: number
  readonly recordId: string
  readonly ref: SourceRef
}

type PendingDirtyAction =
  | {
      readonly kind: 'switch_record'
      readonly targetRecordId: string
      readonly targetLabel: string
      readonly triggerEl: HTMLElement | null
      readonly options?: {
        readonly subTab?: MobileHistoryDetailSubTab | undefined
        readonly origin?: MobileHistoryOriginContext | undefined
        readonly inspectRef?: SourceRef | undefined
        readonly inspectFindItem?: FindResultItem | undefined
      } | undefined
    }
  | {
      readonly kind: 'leave_detail'
      readonly targetLabel: string
      readonly triggerEl: HTMLElement | null
    }

type InternalMobileHistoryState = {
  readonly scopeIdentity: string
  readonly scopeGeneration: number
  readonly activeSurface: MobileHistorySurface
  readonly detailSubTab: MobileHistoryDetailSubTab
  readonly detailResetSeq: number
  readonly a12ResetSeq: number
  readonly idLocateInput: string
  readonly idLocateError: string | null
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
  readonly queueFilter: QueueFilter
  readonly queueItems: readonly SyncQueueItem[]
  readonly queueLastSyncedAt: string | null
  readonly queueLoading: boolean
  readonly queueError: string | null
  readonly queueFocusedItemId: string | null
  readonly sources: readonly SourceDetail[]
  readonly activeRecord: RecordDetail | null
  readonly activeRecordRevisions: readonly CatalogRevisionRecord[]
  readonly activeRecordSources: readonly SourceDetail[]
  readonly activeRecordPageAssets: readonly SourcePagePreviewAsset[]
  readonly activeConflictA12: ActiveRevisionConflict | null
  readonly activeConflictG05: VersionConflictState | null
  readonly detailLocatorNotice: string | null
  readonly detailLoading: boolean
  readonly originContext: MobileHistoryOriginContext | null
  readonly sessionExpiredLocal: boolean
  readonly errorMessage: string | null
  readonly statusNotice: string | null
  readonly pendingDirtyAction: PendingDirtyAction | null
}

function createInitialState(
  scopeIdentity: string,
  scopeGeneration: number,
  initialSurface: MobileHistorySurface,
  initialQueueFilter: QueueFilter,
): InternalMobileHistoryState {
  const safeSurface: MobileHistorySurface = initialSurface === 'detail' ? 'history' : initialSurface
  return {
    scopeIdentity,
    scopeGeneration,
    activeSurface: safeSurface,
    detailSubTab: 'detail',
    detailResetSeq: 0,
    a12ResetSeq: 0,
    idLocateInput: '',
    idLocateError: null,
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
    queueFilter: initialQueueFilter,
    queueItems: [],
    queueLastSyncedAt: null,
    queueLoading: false,
    queueError: null,
    queueFocusedItemId: null,
    sources: [],
    activeRecord: null,
    activeRecordRevisions: [],
    activeRecordSources: [],
    activeRecordPageAssets: [],
    activeConflictA12: null,
    activeConflictG05: null,
    detailLocatorNotice: null,
    detailLoading: false,
    originContext: null,
    sessionExpiredLocal: false,
    errorMessage: null,
    statusNotice: null,
    pendingDirtyAction: null,
  }
}

export function MobileHistoryPage({
  scopeKey,
  port,
  initialSurface = 'history',
  initialQueueFilter = 'all',
  offline = false,
  readOnly = false,
  sessionExpired = false,
  saveState,
  safeAreaInsets,
  disputesByRecordId,
  navSnapshotStore,
  historySnapshotStore,
  controllerRef,
  onResolveDispute,
  onConflictResolved,
  onInspectSourceRef,
  onOpenAccount,
  onOpenNewCapture,
  onExitRoot,
  onSessionExpired,
  onError,
}: MobileHistoryPageProps) {
  const baseId = useId()
  const scopeIdentity = buildMobileHistoryScopeKey(scopeKey)
  const [trackedPort, setTrackedPort] = useState<MobileHistoryPort | null>(port)
  const [trackedSessionExpiredProp, setTrackedSessionExpiredProp] = useState<boolean>(sessionExpired)
  const [state, setState] = useState<InternalMobileHistoryState>(() =>
    createInitialState(scopeIdentity, 1, initialSurface, initialQueueFilter),
  )

  // Synchronous StrictMode-pure reset on account/scope or port change (zero cross-account leak frame!)
  if (state.scopeIdentity !== scopeIdentity || trackedPort !== port) {
    if (trackedPort !== port) {
      setTrackedPort(port)
    }
    if (trackedSessionExpiredProp !== sessionExpired) {
      setTrackedSessionExpiredProp(sessionExpired)
    }
    setState(createInitialState(scopeIdentity, state.scopeGeneration + 1, initialSurface, initialQueueFilter))
  } else if (trackedSessionExpiredProp !== sessionExpired) {
    setTrackedSessionExpiredProp(sessionExpired)
    // Same-account re-login recovery: when host flips sessionExpired true -> false, unlock local 401 lockout
    if (trackedSessionExpiredProp && !sessionExpired && state.sessionExpiredLocal) {
      setState((prev) => ({
        ...prev,
        sessionExpiredLocal: false,
        errorMessage: null,
      }))
    }
  }

  const effectiveSessionExpired = sessionExpired || state.sessionExpiredLocal
  const effectiveReadOnly = readOnly || effectiveSessionExpired

  // Stable observer callback refs so inline handlers never re-trigger bootstrap
  const onErrorRef = useRef(onError)
  const onConflictResolvedRef = useRef(onConflictResolved)
  const onInspectSourceRefRef = useRef(onInspectSourceRef)
  const onOpenAccountRef = useRef(onOpenAccount)
  const onOpenNewCaptureRef = useRef(onOpenNewCapture)
  const onExitRootRef = useRef(onExitRoot)
  const onSessionExpiredRef = useRef(onSessionExpired)
  const onResolveDisputeRef = useRef(onResolveDispute)
  const historySnapshotStoreRef = useRef(historySnapshotStore)

  useLayoutEffect(() => {
    onErrorRef.current = onError
    onConflictResolvedRef.current = onConflictResolved
    onInspectSourceRefRef.current = onInspectSourceRef
    onOpenAccountRef.current = onOpenAccount
    onOpenNewCaptureRef.current = onOpenNewCapture
    onExitRootRef.current = onExitRoot
    onSessionExpiredRef.current = onSessionExpired
    onResolveDisputeRef.current = onResolveDispute
    historySnapshotStoreRef.current = historySnapshotStore
  }, [
    onError,
    onConflictResolved,
    onInspectSourceRef,
    onOpenAccount,
    onOpenNewCapture,
    onExitRoot,
    onSessionExpired,
    onResolveDispute,
    historySnapshotStore,
  ])

  const scopeEpochRef = useRef<number>(1)
  const lastScopeIdentityRef = useRef<string>(scopeIdentity)
  const liveStateRef = useRef<InternalMobileHistoryState>(state)
  const liveHandleRef = useRef<{ identity: string, generation: number, mounted: boolean }>({
    identity: state.scopeIdentity,
    generation: state.scopeGeneration,
    mounted: true,
  })
  const boundSnapshotsRef = useRef<Map<string, MobileHistoryStateSnapshot>>(new Map())

  const searchAbortRef = useRef<AbortController | null>(null)
  const queueAbortRef = useRef<AbortController | null>(null)
  const sourcesAbortRef = useRef<AbortController | null>(null)
  const detailAbortRef = useRef<AbortController | null>(null)
  const detailAncillaryAbortRef = useRef<AbortController | null>(null)
  const detailEditAbortRef = useRef<AbortController | null>(null)
  const detailEventAbortRef = useRef<AbortController | null>(null)
  const detailCreateAbortRef = useRef<AbortController | null>(null)
  const queueActionAbortRefs = useRef<Map<string, AbortController>>(new Map())

  const searchSeqRef = useRef<number>(0)
  const queueSeqRef = useRef<number>(0)
  const detailSeqRef = useRef<number>(0)
  const detailAncillarySeqRef = useRef<number>(0)
  const detailRecordSessionSeqRef = useRef<number>(0)
  const mutationEpochRef = useRef<number>(0)
  const inFlightWritesRef = useRef<number>(0)
  const activeDetailWriteControllersRef = useRef<Set<AbortController>>(new Set())
  const inFlightQueueOpsRef = useRef<Set<string>>(new Set())
  const handledBackEventsRef = useRef<Set<string>>(new Set())
  const handledLifecycleEventsRef = useRef<Set<string>>(new Set())
  const sessionExpiredRef = useRef<boolean>(effectiveSessionExpired)
  const readOnlyRef = useRef<boolean>(effectiveReadOnly)
  const latestSourcesRef = useRef<readonly SourceDetail[]>([])
  const lastQueueAsOfRef = useRef<string | null>(null)
  const prevScopeIdentityForStoreRef = useRef<string | null>(null)
  const suppressNextA12FocusRef = useRef<boolean>(false)
  const a12SessionSeqRef = useRef<number>(0)

  const navHandleRef = useRef<MobileNavigationHandle | null>(null)
  const revisionsHandleRef = useRef<RevisionEvidenceWorkspaceHandle | null>(null)
  const detailEditorPanelRef = useRef<HTMLDivElement | null>(null)
  const detailRevisionsPanelRef = useRef<HTMLDivElement | null>(null)
  const queuePanelRef = useRef<HTMLDivElement | null>(null)
  const dirtyStayBtnRef = useRef<HTMLButtonElement | null>(null)
  const surfaceTabRefs = useRef<Partial<Record<MobileHistorySurface, HTMLButtonElement | null>>>({})
  const detailSubTabRefs = useRef<Partial<Record<MobileHistoryDetailSubTab, HTMLButtonElement | null>>>({})
  const pendingInspectRef = useRef<PendingInspectTicket | null>(null)

  const captureActiveDetailDraftSignature = useCallback((): string => {
    const live = liveStateRef.current
    const rec = live.activeRecord
    const fieldValues: string[] = []
    for (const panel of [detailEditorPanelRef.current, detailRevisionsPanelRef.current]) {
      if (!panel) continue
      const inputs = panel.querySelectorAll<
        HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement
      >('textarea, input, select')
      for (const el of inputs) {
        if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
          fieldValues.push(`${el.id || el.name}:${el.checked ? '1' : '0'}`)
        } else {
          fieldValues.push(`${el.id || el.name}:${el.value}`)
        }
      }
    }
    const revState = revisionsHandleRef.current?.getState()
    return JSON.stringify([
      rec?.recordId ?? null,
      rec?.version ?? null,
      live.activeConflictA12?.currentVersion ?? null,
      live.activeConflictG05?.currentVersion ?? null,
      revState?.hasActiveConflict ?? false,
      revState?.submitting ?? false,
      activeDetailWriteControllersRef.current.size,
      fieldValues,
    ])
  }, [])

  const hasActiveDetailUnsavedWork = useCallback((): boolean => {
    const live = liveStateRef.current
    if (!live.activeRecord) return false
    if (live.activeConflictA12 !== null || live.activeConflictG05 !== null) return true
    if (activeDetailWriteControllersRef.current.size > 0) return true
    const revState = revisionsHandleRef.current?.getState()
    if (revState?.submitting || revState?.hasActiveConflict) return true
    const panel = detailEditorPanelRef.current
    if (!panel) return false
    // Strictly inspect RecordDetailView's editor header dirty badge & conflict panel — NEVER scan whole panel.textContent!
    if (panel.querySelector('[data-conflict-panel="version-conflict"]')) return true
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

  const abortDetailRecordMutations = useCallback(() => {
    detailRecordSessionSeqRef.current += 1
    a12SessionSeqRef.current = detailRecordSessionSeqRef.current
    detailEditAbortRef.current?.abort()
    detailEditAbortRef.current = null
    detailEventAbortRef.current?.abort()
    detailEventAbortRef.current = null
    detailCreateAbortRef.current?.abort()
    detailCreateAbortRef.current = null
    for (const ctrl of activeDetailWriteControllersRef.current) {
      ctrl.abort()
    }
    activeDetailWriteControllersRef.current.clear()
  }, [])

  const abortAllInFlight = useCallback(() => {
    pendingInspectRef.current = null
    searchAbortRef.current?.abort()
    searchAbortRef.current = null
    queueAbortRef.current?.abort()
    queueAbortRef.current = null
    sourcesAbortRef.current?.abort()
    sourcesAbortRef.current = null
    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    detailAncillaryAbortRef.current?.abort()
    detailAncillaryAbortRef.current = null
    abortDetailRecordMutations()
    for (const ctrl of queueActionAbortRefs.current.values()) {
      ctrl.abort()
    }
    queueActionAbortRefs.current.clear()
    inFlightQueueOpsRef.current.clear()
    inFlightWritesRef.current = 0
  }, [abortDetailRecordMutations])

  const triggerSessionExpired = useCallback(
    (reqEpoch: number, reqScope: string, message: string) => {
      if (scopeEpochRef.current !== reqEpoch || lastScopeIdentityRef.current !== reqScope) {
        return
      }
      sessionExpiredRef.current = true
      abortAllInFlight()
      setState((prev) =>
        prev.scopeIdentity === reqScope
          ? {
              ...prev,
              sessionExpiredLocal: true,
              searchLoading: false,
              searchLoadingMore: false,
              queueLoading: false,
              detailLoading: false,
              errorMessage: message,
            }
          : prev,
      )
      const fn = onSessionExpiredRef.current
      if (fn) notifySafely(() => fn())
    },
    [abortAllInFlight],
  )

  const reportError = useCallback(
    (err: unknown, reqEpoch: number, reqScope: string) => {
      const mapped = normalizeMobileHistoryError(err)
      if (mapped.sessionExpired) {
        triggerSessionExpired(reqEpoch, reqScope, mapped.message)
      }
      const handler = onErrorRef.current
      if (handler) notifySafely(() => handler(mapped.code, mapped.message))
      return mapped
    },
    [triggerSessionExpired],
  )

  const trackWrite = useCallback(
    async <T,>(
      controller: AbortController | null,
      reqEpoch: number,
      work: () => Promise<T>,
    ): Promise<T> => {
      if (scopeEpochRef.current === reqEpoch) {
        inFlightWritesRef.current += 1
        if (controller) activeDetailWriteControllersRef.current.add(controller)
      }
      try {
        return await work()
      } finally {
        if (controller) activeDetailWriteControllersRef.current.delete(controller)
        if (scopeEpochRef.current === reqEpoch) {
          inFlightWritesRef.current = Math.max(0, inFlightWritesRef.current - 1)
        }
      }
    },
    [],
  )

  // Derived view models
  const queueSummary = useMemo(() => computeQueueSummary(state.queueItems), [state.queueItems])
  const queueFilterCounts = useMemo(
    () => computeFilterCounts(state.queueItems),
    [state.queueItems],
  )

  const effectiveDetailSources = useMemo(
    () => mergeEffectiveDetailSources(state.activeRecordSources, state.sources),
    [state.activeRecordSources, state.sources],
  )

  const effectiveDetailPageAssets = useMemo(() => {
    const out: SourcePagePreviewAsset[] = [...state.activeRecordPageAssets]
    if (!port?.getPagePreviewAssets) return out
    const loadedKeys = new Set(
      state.activeRecordSources.map((s) => makePinnedSourceKey(s.sourceId, s.version)),
    )
    for (const s of state.sources) {
      const k = makePinnedSourceKey(s.sourceId, s.version)
      if (loadedKeys.has(k)) continue
      out.push(...port.getPagePreviewAssets(s.sourceId, s.version))
    }
    return out
  }, [state.activeRecordPageAssets, state.activeRecordSources, state.sources, port])

  const detailRecordForA12 = useMemo(() => {
    if (!state.activeRecord) return null
    const combinedRefs = deduplicateRecordAllSourceRefs(state.activeRecord)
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

  const consistencyReport = useMemo(
    () =>
      evaluateRecordQueueConsistency(
        state.activeRecord,
        effectiveDetailSources,
        state.queueItems,
      ),
    [state.activeRecord, effectiveDetailSources, state.queueItems],
  )

  const findDisplayMapping = useMemo(
    () => buildMobileHistoryDisplayMapping(state.searchItems),
    [state.searchItems],
  )

  const buildSnapshot = useCallback(
    (s: InternalMobileHistoryState): MobileHistoryStateSnapshot =>
      freezeMobileHistorySnapshot({
        scopeIdentity: s.scopeIdentity,
        activeSurface: s.activeSurface,
        detailSubTab: s.detailSubTab,
        searchQuery: s.searchQuery,
        searchMode: s.searchMode,
        searchResultCount: s.searchItems.length,
        searchNextCursor: s.searchNextCursor,
        queueFilter: s.queueFilter,
        queueItemCount: s.queueItems.length,
        queueSummary: computeQueueSummary(s.queueItems),
        activeRecordId: s.activeRecord?.recordId ?? null,
        activeRecordVersion: s.activeRecord?.version ?? null,
        hasActiveConflict: s.activeConflictA12 !== null || s.activeConflictG05 !== null,
        consistencyStatus: evaluateRecordQueueConsistency(
          s.activeRecord,
          mergeEffectiveDetailSources(s.activeRecordSources, s.sources),
          s.queueItems,
        ).status,
        hasUnsavedChanges: hasActiveDetailUnsavedWork(),
        offline,
        sessionExpired: sessionExpired || s.sessionExpiredLocal,
        loading: s.searchLoading || s.queueLoading || s.detailLoading,
        errorMessage: s.errorMessage,
        originFrom: s.originContext?.from ?? null,
      }),
    [hasActiveDetailUnsavedWork, offline, sessionExpired],
  )

  // Unmount-only lifetime tracker
  useLayoutEffect(() => {
    liveHandleRef.current = { ...liveHandleRef.current, mounted: true }
    return () => {
      liveHandleRef.current = { ...liveHandleRef.current, mounted: false }
      abortAllInFlight()
    }
  }, [abortAllInFlight])

  // Track live state & frozen per-(identity, generation) snapshots
  useLayoutEffect(() => {
    liveStateRef.current = state
    liveHandleRef.current = {
      identity: state.scopeIdentity,
      generation: state.scopeGeneration,
      mounted: true,
    }
    const key = `${state.scopeIdentity}#${state.scopeGeneration}`
    boundSnapshotsRef.current.set(key, buildSnapshot(state))
    if (boundSnapshotsRef.current.size > 16) {
      const oldest = boundSnapshotsRef.current.keys().next().value
      if (oldest !== undefined) boundSnapshotsRef.current.delete(oldest)
    }
  }, [state, buildSnapshot])

  // StrictMode-safe sync of sessionExpiredRef / readOnlyRef + abort in-flight work when prop/local flips expired
  useLayoutEffect(() => {
    readOnlyRef.current = effectiveReadOnly
    const prev = sessionExpiredRef.current
    sessionExpiredRef.current = effectiveSessionExpired
    if (!prev && effectiveSessionExpired) {
      abortAllInFlight()
    }
  }, [effectiveReadOnly, effectiveSessionExpired, abortAllInFlight])

  // Sync RevisionEvidenceWorkspace subpanel & pendingInspectRef strictly by (scope, gen, recordId)
  useLayoutEffect(() => {
    if (state.activeSurface !== 'detail' || !state.activeRecord || !revisionsHandleRef.current) {
      suppressNextA12FocusRef.current = false
      return
    }
    const keepOuterTabFocus = suppressNextA12FocusRef.current
    suppressNextA12FocusRef.current = false
    if (state.detailSubTab === 'evidence' || state.detailSubTab === 'revisions') {
      revisionsHandleRef.current.focusPanel(state.detailSubTab)
      if (keepOuterTabFocus) {
        detailSubTabRefs.current[state.detailSubTab]?.focus()
      }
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
    state.activeSurface,
    state.detailSubTab,
    state.activeRecord,
    state.scopeIdentity,
    state.scopeGeneration,
    state.a12ResetSeq,
  ])

  const loadRecordAncillary = useCallback(
    async (
      record: RecordDetail,
      signal: AbortSignal,
    ): Promise<{
      readonly revisions: readonly CatalogRevisionRecord[]
      readonly sources: readonly SourceDetail[]
      readonly pageAssets: readonly SourcePagePreviewAsset[]
    }> => {
      if (!port) return { revisions: [], sources: [], pageAssets: [] }
      const existingSameRecord =
        liveStateRef.current.activeRecord?.recordId === record.recordId
      let revisionsFailed = false
      const revisions = port.listRecordRevisions
        ? await port.listRecordRevisions(record.recordId, signal).catch((err) => {
            if (isAbortError(err) || isSessionExpiredError(err)) throw err
            revisionsFailed = true
            return existingSameRecord
              ? liveStateRef.current.activeRecordRevisions
              : ([] as readonly CatalogRevisionRecord[])
          })
        : []
      signal.throwIfAborted()

      const sourceIdSet = new Set<string>()
      const pinnedPairs: { sourceId: string, version: number }[] = []
      const seenPair = new Set<string>()
      for (const ref of deduplicateRecordAllSourceRefs(record)) {
        sourceIdSet.add(ref.sourceId)
        const k = makePinnedSourceKey(ref.sourceId, ref.version)
        if (!seenPair.has(k)) {
          seenPair.add(k)
          pinnedPairs.push({ sourceId: ref.sourceId, version: ref.version })
        }
      }

      const loadedSources: SourceDetail[] = []
      const seenLoaded = new Set<string>()
      let sourceFetchFailed = false
      if (port.listSourceVersions && sourceIdSet.size > 0) {
        for (const sid of sourceIdSet) {
          signal.throwIfAborted()
          const arr = await port.listSourceVersions(sid, signal).catch((err) => {
            if (isAbortError(err) || isSessionExpiredError(err)) throw err
            sourceFetchFailed = true
            return [] as readonly SourceDetail[]
          })
          for (const s of arr) {
            const k = makePinnedSourceKey(s.sourceId, s.version)
            if (!seenLoaded.has(k)) {
              seenLoaded.add(k)
              loadedSources.push(s)
            }
          }
        }
      }
      if (port.readSourceVersion && pinnedPairs.length > 0) {
        for (const p of pinnedPairs) {
          const k = makePinnedSourceKey(p.sourceId, p.version)
          if (seenLoaded.has(k)) continue
          signal.throwIfAborted()
          const s = await port.readSourceVersion(p.sourceId, p.version, signal).catch((err) => {
            if (isAbortError(err) || isSessionExpiredError(err)) throw err
            sourceFetchFailed = true
            return null
          })
          if (s && s.sourceId === p.sourceId && s.version === p.version && !seenLoaded.has(k)) {
            seenLoaded.add(k)
            loadedSources.push(s)
          }
        }
      }
      // Always read synchronous latestSourcesRef (never stale React batched state) for fallback sources
      for (const cached of latestSourcesRef.current) {
        const k = makePinnedSourceKey(cached.sourceId, cached.version)
        if (sourceIdSet.has(cached.sourceId) && !seenLoaded.has(k)) {
          seenLoaded.add(k)
          loadedSources.push(cached)
        }
      }
      // Preserve previously loaded pinned sources on transient fetch errors so UI does not falsely alert missing sources
      if (sourceFetchFailed && existingSameRecord) {
        for (const prevSrc of liveStateRef.current.activeRecordSources) {
          const k = makePinnedSourceKey(prevSrc.sourceId, prevSrc.version)
          if (sourceIdSet.has(prevSrc.sourceId) && !seenLoaded.has(k)) {
            seenLoaded.add(k)
            loadedSources.push(prevSrc)
          }
        }
      }

      signal.throwIfAborted()
      const pageAssets: SourcePagePreviewAsset[] = []
      if (port.getPagePreviewAssets) {
        for (const src of loadedSources) {
          pageAssets.push(...port.getPagePreviewAssets(src.sourceId, src.version))
        }
      }
      return {
        revisions: revisionsFailed && existingSameRecord ? liveStateRef.current.activeRecordRevisions : revisions,
        sources: loadedSources,
        pageAssets,
      }
    },
    [port],
  )

  const syncActiveRecordFromPort = useCallback(
    async (
      recordId: string,
      reqEpoch: number,
      reqScope: string,
      options?: {
        readonly bumpDetailReset?: boolean | undefined
        readonly minVersion?: number | undefined
      },
    ) => {
      if (!port || sessionExpiredRef.current) return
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
        const floor = Math.max(
          options?.minVersion ?? 1,
          liveStateRef.current.activeRecord?.recordId === recordId
            ? liveStateRef.current.activeRecord.version
            : 1,
        )
        const validated = validateProgressedRecordDetail(
          raw,
          recordId,
          liveStateRef.current.activeRecord,
          floor,
        )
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
          if (validated.version < prev.activeRecord.version) {
            return prev
          }
          const prevSig = deduplicateRecordAllSourceRefs(prev.activeRecord)
            .map(canonicalSourceRefKey)
            .join('|')
          const nextSig = deduplicateRecordAllSourceRefs(validated)
            .map(canonicalSourceRefKey)
            .join('|')
          const refreshA12 = prev.activeConflictA12 === null && prevSig !== nextSig
          return {
            ...prev,
            activeRecord: validated,
            activeRecordRevisions: ancillary.revisions,
            activeRecordSources: ancillary.sources,
            activeRecordPageAssets: ancillary.pageAssets,
            ...(options?.bumpDetailReset ? { detailResetSeq: prev.detailResetSeq + 1 } : {}),
            ...(refreshA12 ? { a12ResetSeq: prev.a12ResetSeq + 1 } : {}),
          }
        })
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return
        if (scopeEpochRef.current === reqEpoch && lastScopeIdentityRef.current === reqScope) {
          reportError(err, reqEpoch, reqScope)
        }
      }
    },
    [loadRecordAncillary, port, reportError],
  )

  const refreshQueue = useCallback(
    async (overrideEpoch?: number, overrideScope?: string): Promise<boolean> => {
      if (!port?.listQueueItems || sessionExpiredRef.current) return false
      const reqEpoch = overrideEpoch ?? scopeEpochRef.current
      const reqScope = overrideScope ?? lastScopeIdentityRef.current
      if (reqEpoch !== scopeEpochRef.current || reqScope !== lastScopeIdentityRef.current) return false

      const seq = queueSeqRef.current + 1
      queueSeqRef.current = seq
      queueAbortRef.current?.abort()
      const controller = new AbortController()
      queueAbortRef.current = controller

      setState((prev) =>
        prev.scopeIdentity === reqScope ? { ...prev, queueLoading: true, queueError: null } : prev,
      )

      try {
        const raw = await port.listQueueItems(controller.signal)
        if (
          controller.signal.aborted ||
          queueSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return false
        }
        const validated = validateQueuePageResult(raw)
        if (!validated) {
          const mapped = reportError(createInvalidReceiptError(), reqEpoch, reqScope)
          setState((prev) =>
            prev.scopeIdentity === reqScope
              ? { ...prev, queueLoading: false, queueError: mapped.code }
              : prev,
          )
          return false
        }
        if (lastQueueAsOfRef.current && validated.asOf < lastQueueAsOfRef.current) {
          setState((prev) =>
            prev.scopeIdentity === reqScope ? { ...prev, queueLoading: false } : prev,
          )
          return true
        }
        lastQueueAsOfRef.current = validated.asOf
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? {
                ...prev,
                queueItems: validated.items,
                queueLastSyncedAt:
                  validated.lastSyncedAt !== undefined
                    ? validated.lastSyncedAt
                    : prev.queueLastSyncedAt,
                queueLoading: false,
                queueError: null,
              }
            : prev,
        )
        if (hasSessionErrorInItems(validated.items)) {
          triggerSessionExpired(
            reqEpoch,
            reqScope,
            '当前登录会话已过期或被撤销，已暂停写入与队列同步；未保存编辑仍安全保留，请重新登录。',
          )
        }
        return true
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          queueSeqRef.current !== seq ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return false
        }
        const mapped = reportError(err, reqEpoch, reqScope)
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? { ...prev, queueLoading: false, queueError: mapped.code }
            : prev,
        )
        return false
      }
    },
    [port, reportError, triggerSessionExpired],
  )

  const refreshSources = useCallback(
    async (overrideEpoch?: number, overrideScope?: string): Promise<readonly SourceDetail[] | null> => {
      if (!port?.listSources || sessionExpiredRef.current) return null
      const reqEpoch = overrideEpoch ?? scopeEpochRef.current
      const reqScope = overrideScope ?? lastScopeIdentityRef.current
      if (reqEpoch !== scopeEpochRef.current || reqScope !== lastScopeIdentityRef.current) return null

      sourcesAbortRef.current?.abort()
      const controller = new AbortController()
      sourcesAbortRef.current = controller
      try {
        const list = await port.listSources(controller.signal)
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          return null
        }
        latestSourcesRef.current = list
        setState((prev) =>
          prev.scopeIdentity === reqScope ? { ...prev, sources: list } : prev,
        )
        return list
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return null
        if (scopeEpochRef.current === reqEpoch && lastScopeIdentityRef.current === reqScope) {
          reportError(err, reqEpoch, reqScope)
        }
        return null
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
      if (!port || sessionExpiredRef.current) return
      const reqEpoch = overrideEpoch ?? scopeEpochRef.current
      const reqScope = overrideScope ?? lastScopeIdentityRef.current
      if (reqEpoch !== scopeEpochRef.current || reqScope !== lastScopeIdentityRef.current) return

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

      setState((prev) =>
        prev.scopeIdentity === reqScope
          ? {
              ...prev,
              searchQuery: request.query,
              searchMode: request.mode,
              searchFilters: request.filters,
              suppressedAutoChipIds: effectiveSuppressed,
              searchLoading: !append,
              searchLoadingMore: append,
              searchError: null,
            }
          : prev,
      )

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
        const mapped = reportError(err, reqEpoch, reqScope)
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? {
                ...prev,
                searchLoading: false,
                searchLoadingMore: false,
                searchError: { code: mapped.code, message: mapped.message },
              }
            : prev,
        )
      }
    },
    [port, reportError],
  )

  const captureFindOriginSnapshot = useCallback((): MobileHistoryFindSnapshot => {
    const live = liveStateRef.current
    return {
      query: live.searchQuery,
      mode: live.searchMode,
      filters: structuredClone(live.searchFilters),
      items: live.searchItems,
      nextCursor: live.searchNextCursor,
      distinctRunCount: live.searchDistinctRunCount,
      asOf: live.searchAsOf,
      scopeLabel: live.searchScopeLabel,
      suppressedAutoChipIds: live.suppressedAutoChipIds,
      mutationEpoch: mutationEpochRef.current,
    }
  }, [])

  const openRecordDetail = useCallback(
    async (
      recordId: string,
      options?: {
        readonly subTab?: MobileHistoryDetailSubTab | undefined
        readonly origin?: MobileHistoryOriginContext | undefined
        readonly inspectRef?: SourceRef | undefined
        readonly inspectFindItem?: FindResultItem | undefined
        readonly forceDiscardDirty?: boolean | undefined
        readonly discardBaselineSignature?: string | undefined
      },
    ) => {
      if (!port || sessionExpiredRef.current) return
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqGen = liveStateRef.current.scopeGeneration
      const activeRec = liveStateRef.current.activeRecord
      const isSameRecord = activeRec?.recordId === recordId

      // Preserve unresolved 409 conflict when re-opening the SAME recordId!
      if (
        isSameRecord &&
        !options?.forceDiscardDirty &&
        (liveStateRef.current.activeConflictA12 !== null ||
          liveStateRef.current.activeConflictG05 !== null)
      ) {
        let sameRecLocatorNotice = liveStateRef.current.detailLocatorNotice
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
            pinnedSourceMap.set(makePinnedSourceKey(s.sourceId, s.version), s)
          }
          for (const s of liveStateRef.current.activeRecordSources) {
            pinnedSourceMap.set(makePinnedSourceKey(s.sourceId, s.version), s)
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
                activeSurface: 'detail',
                detailSubTab: options?.subTab ?? prev.detailSubTab,
                ...(options?.origin ? { originContext: options.origin } : {}),
                detailLocatorNotice: sameRecLocatorNotice,
                detailLoading: false,
              }
            : prev,
        )
        return
      }

      // Guard switching away from another record with unsaved edits or unresolved 409
      if (
        activeRec &&
        !isSameRecord &&
        !options?.forceDiscardDirty &&
        hasActiveDetailUnsavedWork()
      ) {
        const triggerEl =
          typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? {
                ...prev,
                pendingDirtyAction: {
                  kind: 'switch_record',
                  targetRecordId: recordId,
                  targetLabel: recordId.slice(0, 8),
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
      detailAbortRef.current?.abort()
      const controller = new AbortController()
      detailAbortRef.current = controller
      pendingInspectRef.current = null

      setState((prev) =>
        prev.scopeIdentity === reqScope
          ? {
              ...prev,
              ...(isSameRecord
                ? {
                    activeSurface: 'detail',
                    detailSubTab: options?.subTab ?? prev.detailSubTab,
                  }
                : {}),
              ...(isSameRecord && options?.origin ? { originContext: options.origin } : {}),
              detailLoading: true,
              idLocateError: null,
              errorMessage: null,
            }
          : prev,
      )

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
        const currentSameRecord =
          liveStateRef.current.activeRecord?.recordId === recordId
            ? liveStateRef.current.activeRecord
            : null
        const record = currentSameRecord
          ? validateProgressedRecordDetail(
              rawRecord,
              recordId,
              currentSameRecord,
              currentSameRecord.version,
            )
          : validateMobileRecordDetail(rawRecord, recordId)
        if (!record) {
          const mapped = reportError(createInvalidReceiptError(), reqEpoch, reqScope)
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

        // Re-check active record unsaved work AFTER slow readRecord/ancillary finishes (including post-discard edits!)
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
                  ...(draftChangedSinceDiscard
                    ? {
                        statusNotice:
                          '检测到当前记录有新的未保存编辑，已保留当前编辑并取消迟到切换。',
                      }
                    : {}),
                  pendingDirtyAction: {
                    kind: 'switch_record',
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

        // Cancel any older background ancillary sync so same-version stale sources never overwrite fresh openRecordDetail
        detailAncillaryAbortRef.current?.abort()
        detailAncillaryAbortRef.current = null
        detailAncillarySeqRef.current += 1

        if (latestActiveRec?.recordId !== recordId) {
          abortDetailRecordMutations()
        }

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
            pinnedSourceMap.set(makePinnedSourceKey(s.sourceId, s.version), s)
          }
          for (const s of ancillary.sources) {
            pinnedSourceMap.set(makePinnedSourceKey(s.sourceId, s.version), s)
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

        setState((prev) => {
          if (prev.scopeIdentity !== reqScope) return prev
          const switchingRecord = prev.activeRecord?.recordId !== record.recordId
          const hasUnresolvedConflictOnSameRecord =
            !switchingRecord &&
            (prev.activeConflictA12 !== null || prev.activeConflictG05 !== null)
          if (hasUnresolvedConflictOnSameRecord && !options?.forceDiscardDirty) {
            return {
              ...prev,
              activeSurface: 'detail',
              detailSubTab: options?.subTab ?? prev.detailSubTab,
              ...(options?.origin ? { originContext: options.origin } : {}),
              detailLocatorNotice: nextDetailLocatorNotice,
              detailLoading: false,
            }
          }
          const isStaleSameRecord =
            !switchingRecord &&
            prev.activeRecord !== null &&
            record.version < prev.activeRecord.version
          const effectiveRecord = isStaleSameRecord ? prev.activeRecord! : record
          return {
            ...prev,
            activeSurface: 'detail',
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
            pendingDirtyAction: null,
            ...(switchingRecord ? { activeConflictA12: null, activeConflictG05: null } : {}),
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
        const mapped = reportError(err, reqEpoch, reqScope)
        setState((prev) =>
          prev.scopeIdentity === reqScope
            ? { ...prev, detailLoading: false, errorMessage: mapped.message }
            : prev,
        )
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

  const leaveDetailToOrigin = useCallback(
    (forceDiscard = false) => {
      const live = liveStateRef.current
      if (!forceDiscard && hasActiveDetailUnsavedWork()) {
        const triggerEl =
          typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null
        const label =
          live.originContext?.from === 'queue' ? '待传与同步队列' : '历史查找列表'
        setState((prev) => ({
          ...prev,
          pendingDirtyAction: {
            kind: 'leave_detail',
            targetLabel: label,
            triggerEl,
          },
        }))
        return false
      }

      // Abort any in-flight slow record open so leaving detail is never hijacked later
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      detailSeqRef.current += 1

      if (forceDiscard && live.activeRecord) {
        abortDetailRecordMutations()
      }

      const origin = live.originContext
      if (origin?.from === 'queue') {
        setState((prev) => ({
          ...prev,
          activeSurface: 'queue',
          queueFilter: origin.filter,
          queueFocusedItemId: origin.focusedItemId,
          detailLoading: false,
          pendingDirtyAction: null,
          ...(forceDiscard
            ? {
                activeConflictA12: null,
                activeConflictG05: null,
                detailResetSeq: prev.detailResetSeq + 1,
                a12ResetSeq: prev.a12ResetSeq + 1,
              }
            : {}),
        }))
        if (queuePanelRef.current && origin.scrollTop > 0) {
          queuePanelRef.current.scrollTop = origin.scrollTop
        }
        return true
      }

      if (origin?.from === 'history') {
        // Abort any in-flight newer search so late query B NEVER clobbers restored query A!
        searchAbortRef.current?.abort()
        searchAbortRef.current = null
        searchSeqRef.current += 1
        const snap = origin.snapshot
        const canRestoreSnapshot =
          snap.mutationEpoch === mutationEpochRef.current && snap.items.length > 0

        setState((prev) => ({
          ...prev,
          activeSurface: 'history',
          detailLoading: false,
          searchReturnState: {
            ...origin.returnState,
            query: snap.query,
            mode: snap.mode,
            filters: snap.filters,
          },
          searchQuery: snap.query,
          searchMode: snap.mode,
          searchFilters: snap.filters,
          searchItems: snap.items,
          searchNextCursor: snap.nextCursor,
          searchDistinctRunCount: snap.distinctRunCount,
          searchAsOf: snap.asOf,
          searchScopeLabel: snap.scopeLabel,
          suppressedAutoChipIds: snap.suppressedAutoChipIds,
          searchLoading: false,
          searchLoadingMore: false,
          searchError: null,
          pendingDirtyAction: null,
          ...(forceDiscard
            ? {
                activeConflictA12: null,
                activeConflictG05: null,
                detailResetSeq: prev.detailResetSeq + 1,
                a12ResetSeq: prev.a12ResetSeq + 1,
              }
            : {}),
        }))
        if (!canRestoreSnapshot && port && !sessionExpiredRef.current && !offline) {
          void executeSearch(
            { query: snap.query, mode: snap.mode, filters: snap.filters },
            false,
            undefined,
            undefined,
            snap.suppressedAutoChipIds,
          )
        }
        return true
      }

      setState((prev) => ({
        ...prev,
        activeSurface: 'history',
        detailLoading: false,
        pendingDirtyAction: null,
        ...(forceDiscard
          ? {
              activeConflictA12: null,
              activeConflictG05: null,
              detailResetSeq: prev.detailResetSeq + 1,
              a12ResetSeq: prev.a12ResetSeq + 1,
            }
          : {}),
      }))
      return true
    },
    [abortDetailRecordMutations, executeSearch, hasActiveDetailUnsavedWork, offline, port],
  )

  const handleResetSearchFilters = useCallback(async () => {
    if (!port || sessionExpiredRef.current) return
    setState((prev) => ({
      ...prev,
      idLocateInput: '',
      idLocateError: null,
      searchReturnState: null,
      suppressedAutoChipIds: [],
      statusNotice: '已复位历史查找筛选条件。',
    }))
    await executeSearch({ query: '', mode: 'smart', filters: {} }, false, undefined, undefined, [])
  }, [executeSearch, port])

  const handleResetQueueFilter = useCallback(() => {
    setState((prev) => ({
      ...prev,
      queueFilter: 'all',
      queueFocusedItemId: null,
      statusNotice: '已复位待传队列筛选条件（显示全部）。',
    }))
  }, [])

  const handleRefreshAll = useCallback(async () => {
    if (!port || sessionExpiredRef.current) return
    const reqEpoch = scopeEpochRef.current
    const reqScope = lastScopeIdentityRef.current
    const searchSeqAtStart = searchSeqRef.current
    await refreshQueue(reqEpoch, reqScope)
    if (scopeEpochRef.current !== reqEpoch || lastScopeIdentityRef.current !== reqScope) return
    await refreshSources(reqEpoch, reqScope)
    if (scopeEpochRef.current !== reqEpoch || lastScopeIdentityRef.current !== reqScope) return
    const live = liveStateRef.current
    if (live.activeRecord) {
      await syncActiveRecordFromPort(live.activeRecord.recordId, reqEpoch, reqScope, {
        minVersion: live.activeRecord.version,
      })
    }
    if (
      scopeEpochRef.current !== reqEpoch ||
      lastScopeIdentityRef.current !== reqScope ||
      searchSeqRef.current !== searchSeqAtStart
    ) {
      return
    }
    const fresh = liveStateRef.current
    if (fresh.activeSurface === 'history' || fresh.searchQuery.trim().length > 0) {
      await executeSearch(
        { query: fresh.searchQuery, mode: fresh.searchMode, filters: fresh.searchFilters },
        false,
        reqEpoch,
        reqScope,
      )
    }
  }, [executeSearch, port, refreshQueue, refreshSources, syncActiveRecordFromPort])

  // Bootstrap & live queue subscription on scopeIdentity or port change
  useLayoutEffect(() => {
    const scopeChanged =
      prevScopeIdentityForStoreRef.current !== null &&
      prevScopeIdentityForStoreRef.current !== scopeIdentity
    prevScopeIdentityForStoreRef.current = scopeIdentity
    if (scopeChanged && historySnapshotStoreRef.current) {
      try {
        historySnapshotStoreRef.current.clear()
      } catch {
        // Never fail scope switch if snapshot storage clear throws
      }
    }

    lastScopeIdentityRef.current = scopeIdentity
    scopeEpochRef.current += 1
    searchSeqRef.current += 1
    queueSeqRef.current += 1
    detailSeqRef.current += 1
    detailAncillarySeqRef.current += 1
    detailRecordSessionSeqRef.current += 1
    a12SessionSeqRef.current = detailRecordSessionSeqRef.current
    mutationEpochRef.current = 0
    latestSourcesRef.current = []
    lastQueueAsOfRef.current = null
    handledBackEventsRef.current.clear()
    handledLifecycleEventsRef.current.clear()
    abortAllInFlight()

    const currentEpoch = scopeEpochRef.current
    if (!port) return

    // Attempt clean restore of same-session history snapshot if store provided
    let bootQuery = ''
    let bootMode: FindMode = 'smart'
    let bootFilters: FindFilters = {}
    let bootRecordId: string | null = null
    let bootDetailSubTab: MobileHistoryDetailSubTab = 'detail'
    if (historySnapshotStoreRef.current) {
      try {
        const raw = historySnapshotStoreRef.current.load()
        const parsed = parseMobileHistorySnapshot(raw, scopeIdentity)
        if (parsed.ok) {
          bootQuery = parsed.snapshot.searchQuery
          bootMode = parsed.snapshot.searchMode
          bootFilters = parsed.snapshot.searchFilters
          bootRecordId = parsed.snapshot.activeRecordId
          bootDetailSubTab = parsed.snapshot.detailSubTab
          setState((prev) =>
            prev.scopeIdentity === scopeIdentity
              ? {
                  ...prev,
                  activeSurface: parsed.snapshot.activeSurface,
                  queueFilter: parsed.snapshot.queueFilter,
                  searchQuery: bootQuery,
                  searchMode: bootMode,
                  searchFilters: bootFilters,
                  detailSubTab: bootDetailSubTab,
                }
              : prev,
          )
        }
      } catch {
        // Ignore broken snapshot store reads on mount
      }
    }

    let unsubscribe: (() => void) | undefined
    if (port.subscribeQueue) {
      unsubscribe = port.subscribeQueue((rawPage: MobileQueuePageResult) => {
        if (
          scopeEpochRef.current !== currentEpoch ||
          lastScopeIdentityRef.current !== scopeIdentity ||
          sessionExpiredRef.current
        ) {
          return
        }
        const validated = validateQueuePageResult(rawPage)
        if (!validated) return
        if (lastQueueAsOfRef.current && validated.asOf < lastQueueAsOfRef.current) {
          return
        }
        lastQueueAsOfRef.current = validated.asOf
        // Cancel any older in-flight refreshQueue so a slow poll cannot overwrite this newer live push
        queueSeqRef.current += 1
        queueAbortRef.current?.abort()
        queueAbortRef.current = null

        const prevItems = liveStateRef.current.queueItems
        const activeId = liveStateRef.current.activeRecord?.recordId ?? null
        const prevActiveQueueSig = activeId
          ? JSON.stringify(prevItems.filter((it) => it.recordId === activeId))
          : ''
        const nextActiveQueueSig = activeId
          ? JSON.stringify(validated.items.filter((it) => it.recordId === activeId))
          : ''

        setState((prev) =>
          prev.scopeIdentity === scopeIdentity
            ? {
                ...prev,
                queueItems: validated.items,
                queueLastSyncedAt:
                  validated.lastSyncedAt !== undefined
                    ? validated.lastSyncedAt
                    : prev.queueLastSyncedAt,
                queueLoading: false,
                queueError: null,
              }
            : prev,
        )

        if (hasSessionErrorInItems(validated.items)) {
          triggerSessionExpired(
            currentEpoch,
            scopeIdentity,
            '当前登录会话已过期或被撤销，已暂停写入与队列同步；未保存编辑仍安全保留，请重新登录。',
          )
          return
        }

        // Keep pinned SourceDetails & activeRecord consistent whenever live queue updates affect the active record
        if (activeId && nextActiveQueueSig !== prevActiveQueueSig) {
          void refreshSources(currentEpoch, scopeIdentity).then(() =>
            syncActiveRecordFromPort(activeId, currentEpoch, scopeIdentity),
          )
        }
      })
    }

    void refreshQueue(currentEpoch, scopeIdentity)
    void refreshSources(currentEpoch, scopeIdentity)
    void executeSearch(
      { query: bootQuery, mode: bootMode, filters: bootFilters },
      false,
      currentEpoch,
      scopeIdentity,
    )
    if (bootRecordId) {
      void openRecordDetail(bootRecordId, { subTab: bootDetailSubTab })
    }

    return () => {
      scopeEpochRef.current += 1
      unsubscribe?.()
      abortAllInFlight()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeIdentity, port])

  // Queue mutation actions (single-flight per-item/batch idempotent, readOnly, offline & sessionExpired aware)
  const runQueueAction = useCallback(
    async (
      opKey: string,
      expectedItemId: string | undefined,
      requiresNetwork: boolean,
      action: (signal: AbortSignal) => Promise<unknown>,
      successNotice: string,
    ) => {
      if (effectiveSessionExpired || sessionExpiredRef.current) {
        const msg =
          '当前登录会话已过期，已暂停队列操作；编辑区未持久化输入暂留在内存中，请重新登录。'
        setState((prev) => ({ ...prev, errorMessage: msg }))
        throw Object.assign(new Error('SESSION_EXPIRED'), { code: 'SESSION_EXPIRED' })
      }
      if (effectiveReadOnly || readOnlyRef.current) {
        const msg = '当前处于只读模式，已禁止修改或放弃待传队列条目。'
        setState((prev) => ({ ...prev, errorMessage: msg }))
        throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' })
      }
      if (requiresNetwork && offline) {
        const msg = '当前处于离线状态，暂无法执行远端同步重试；本地条目已保留。'
        setState((prev) => ({ ...prev, errorMessage: msg }))
        throw Object.assign(new Error('NETWORK_INTERRUPTED'), { code: 'NETWORK_INTERRUPTED' })
      }
      const itemLockKey = expectedItemId ? `item:${expectedItemId}` : 'batch:all'
      if (
        inFlightQueueOpsRef.current.has(opKey) ||
        inFlightQueueOpsRef.current.has(itemLockKey) ||
        inFlightQueueOpsRef.current.has('batch:all') ||
        (itemLockKey === 'batch:all' && inFlightQueueOpsRef.current.size > 0)
      ) {
        return
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const queueSeqAtStart = queueSeqRef.current
      const controller = new AbortController()
      inFlightQueueOpsRef.current.add(opKey)
      inFlightQueueOpsRef.current.add(itemLockKey)
      queueActionAbortRefs.current.set(opKey, controller)

      try {
        const rawReceipt = await trackWrite(null, reqEpoch, () => action(controller.signal))
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope
        ) {
          throw createAbortError()
        }
        const checked = validateQueueActionReceipt(rawReceipt, expectedItemId)
        if (!checked.ok) {
          const err = createInvalidReceiptError()
          const mapped = reportError(err, reqEpoch, reqScope)
          setState((prev) =>
            prev.scopeIdentity === reqScope ? { ...prev, errorMessage: mapped.message } : prev,
          )
          throw err
        }
        mutationEpochRef.current += 1
        const receipt = checked.receipt
        // Arbitrate delayed receipts (both updatedItems and itemId/saveState) against queueSeq and lastQueueAsOf
        const receiptAsOf = receipt?.asOf
        const currentAsOf = lastQueueAsOfRef.current
        const isOlderByAsOf = Boolean(receiptAsOf && currentAsOf && receiptAsOf < currentAsOf)
        const isSupersededWithoutNewerAsOf =
          queueSeqRef.current > queueSeqAtStart &&
          (!receiptAsOf || (currentAsOf !== null && receiptAsOf <= currentAsOf))
        const canApplyReceipt = !isOlderByAsOf && !isSupersededWithoutNewerAsOf

        if (canApplyReceipt && (receipt?.updatedItems || (receipt?.itemId && receipt.saveState))) {
          if (receiptAsOf && (!currentAsOf || receiptAsOf > currentAsOf)) {
            lastQueueAsOfRef.current = receiptAsOf
          }
          queueSeqRef.current += 1
          setState((prev) => {
            if (prev.scopeIdentity !== reqScope) return prev
            let nextItems = prev.queueItems
            if (receipt.updatedItems) {
              nextItems = receipt.updatedItems
            } else if (receipt.itemId && receipt.saveState) {
              nextItems = prev.queueItems.map((it) => {
                if (it.id !== receipt.itemId) return it
                if (
                  receipt.saveState!.state === 'synced' &&
                  (it.failedSlots > 0 || it.pendingSlots > 0)
                ) {
                  return it
                }
                return { ...it, saveState: receipt.saveState! }
              })
            }
            return {
              ...prev,
              queueItems: nextItems,
              ...(receipt.lastSyncedAt !== undefined
                ? { queueLastSyncedAt: receipt.lastSyncedAt }
                : {}),
              errorMessage: null,
            }
          })
        }
        const queueOk = port?.listQueueItems ? await refreshQueue(reqEpoch, reqScope) : true
        if (scopeEpochRef.current !== reqEpoch || lastScopeIdentityRef.current !== reqScope) return
        if (!offline) {
          await refreshSources(reqEpoch, reqScope)
          if (scopeEpochRef.current !== reqEpoch || lastScopeIdentityRef.current !== reqScope) {
            return
          }
          const activeId = liveStateRef.current.activeRecord?.recordId
          if (activeId) {
            await syncActiveRecordFromPort(activeId, reqEpoch, reqScope)
          }
        }
        if (
          queueOk &&
          scopeEpochRef.current === reqEpoch &&
          lastScopeIdentityRef.current === reqScope
        ) {
          setState((prev) =>
            prev.scopeIdentity === reqScope
              ? { ...prev, statusNotice: successNotice, errorMessage: null }
              : prev,
          )
        }
      } catch (err) {
        if (
          !isAbortError(err) &&
          !controller.signal.aborted &&
          scopeEpochRef.current === reqEpoch &&
          lastScopeIdentityRef.current === reqScope
        ) {
          const mapped = reportError(err, reqEpoch, reqScope)
          setState((prev) =>
            prev.scopeIdentity === reqScope ? { ...prev, errorMessage: mapped.message } : prev,
          )
        }
        throw err
      } finally {
        inFlightQueueOpsRef.current.delete(opKey)
        inFlightQueueOpsRef.current.delete(itemLockKey)
        if (queueActionAbortRefs.current.get(opKey) === controller) {
          queueActionAbortRefs.current.delete(opKey)
        }
      }
    },
    [
      effectiveReadOnly,
      effectiveSessionExpired,
      offline,
      port,
      refreshQueue,
      refreshSources,
      reportError,
      syncActiveRecordFromPort,
      trackWrite,
    ],
  )

  // Detail save / save-as-new / restore / reload / conflict handlers
  const handleDetailSaveRecord = useCallback(
    async (patch: PatchRecord): Promise<RecordDetail | RecordReceipt> => {
      const liveSnapshot = liveStateRef.current
      const activeRec = liveSnapshot.activeRecord
      if (effectiveSessionExpired) {
        throw Object.assign(new Error('SESSION_EXPIRED'), { code: 'SESSION_EXPIRED' })
      }
      if (offline) {
        throw Object.assign(new Error('NETWORK_INTERRUPTED'), { code: 'NETWORK_INTERRUPTED' })
      }
      if (!port?.patchRecord || !activeRec) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqRecordSessionSeq = detailRecordSessionSeqRef.current
      const expectedRecordId = activeRec.recordId
      const expectedNextVersion = patch.baseVersion + 1
      const isEventPatch = Boolean(patch.changes.event)

      const abortSlot = isEventPatch ? detailEventAbortRef : detailEditAbortRef
      const controller = new AbortController()
      abortSlot.current?.abort()
      abortSlot.current = controller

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
        occurred: patch.changes.occurred
          ? structuredClone(patch.changes.occurred)
          : baseSnap.occurred,
        execution: patch.changes.execution ?? baseSnap.execution,
        filing: patch.changes.filing ?? baseSnap.filing,
        sourceRefs: patch.changes.sourceRefs
          ? structuredClone(patch.changes.sourceRefs)
          : baseSnap.sourceRefs,
        relatedIds: patch.changes.relatedIds ? [...patch.changes.relatedIds] : baseSnap.relatedIds,
        ...(nextLocalEvents ? { events: nextLocalEvents } : {}),
      }

      try {
        const result = await trackWrite(controller, reqEpoch, () =>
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
          const mapped = reportError(err, reqEpoch, reqScope)
          setState((prev) =>
            prev.scopeIdentity === reqScope &&
            prev.activeRecord?.recordId === expectedRecordId &&
            detailRecordSessionSeqRef.current === reqRecordSessionSeq
              ? { ...prev, errorMessage: mapped.message }
              : prev,
          )
          throw err
        }
        mutationEpochRef.current += 1

        let nextRec: RecordDetail
        if (receiptCheck.detail) {
          const checkedDetail = validateProgressedRecordDetail(
            receiptCheck.detail,
            expectedRecordId,
            activeRec,
            expectedNextVersion,
          )
          if (!checkedDetail) {
            const err = createInvalidReceiptError()
            const mapped = reportError(err, reqEpoch, reqScope)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId &&
              detailRecordSessionSeqRef.current === reqRecordSessionSeq
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
            throw err
          }
          nextRec = checkedDetail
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
          const validated = validateProgressedRecordDetail(
            fetched,
            expectedRecordId,
            activeRec,
            expectedNextVersion,
          )
          if (!validated) {
            const err = createInvalidReceiptError()
            const mapped = reportError(err, reqEpoch, reqScope)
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

        const ancillary = await loadRecordAncillary(nextRec, controller.signal).catch((e) => {
          if (isAbortError(e) || isSessionExpiredError(e)) throw e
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

        detailAncillaryAbortRef.current?.abort()
        detailAncillaryAbortRef.current = null
        detailAncillarySeqRef.current += 1

        setState((prev) => {
          if (
            prev.scopeIdentity !== reqScope ||
            prev.activeRecord?.recordId !== expectedRecordId ||
            detailRecordSessionSeqRef.current !== reqRecordSessionSeq
          ) {
            return prev
          }
          // Monotonic non-regression: never downgrade activeRecord with a lagging v2 response!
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
        void refreshQueue(reqEpoch, reqScope)
        return nextRec
      } catch (err) {
        if (
          !isAbortError(err) &&
          !controller.signal.aborted &&
          scopeEpochRef.current === reqEpoch &&
          lastScopeIdentityRef.current === reqScope &&
          detailRecordSessionSeqRef.current === reqRecordSessionSeq
        ) {
          const mappedErr = normalizeMobileHistoryError(err)
          if (mappedErr.sessionExpired) {
            reportError(err, reqEpoch, reqScope)
            throw err
          }
          if (isCrossRecordConflictError(err, expectedRecordId)) {
            const forged = createInvalidReceiptError()
            const mapped = reportError(forged, reqEpoch, reqScope)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId &&
              detailRecordSessionSeqRef.current === reqRecordSessionSeq
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
            throw forged
          }

          let latestSubRevs = detailSubsequentRevisions
          let fetchedFreshRevs: readonly CatalogRevisionRecord[] | null = null
          let revisionsSessionExpiredErr: unknown = null
          if (port.listRecordRevisions) {
            try {
              const freshRevs = await port.listRecordRevisions(expectedRecordId, controller.signal)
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
            } catch (revErr) {
              if (
                isAbortError(revErr) ||
                controller.signal.aborted ||
                scopeEpochRef.current !== reqEpoch ||
                lastScopeIdentityRef.current !== reqScope ||
                detailRecordSessionSeqRef.current !== reqRecordSessionSeq
              ) {
                throw createAbortError()
              }
              if (isSessionExpiredError(revErr)) {
                revisionsSessionExpiredErr = revErr
              }
            }
          }

          const conflict = extractWorkspaceConflict(
            err,
            localSnapshot,
            expectedRecordId,
            latestSubRevs,
          )
          if (conflict) {
            const keepAfterSessionLock = revisionsSessionExpiredErr !== null
            setState((prev) => {
              if (
                prev.scopeIdentity !== reqScope ||
                prev.activeRecord?.recordId !== expectedRecordId ||
                (!keepAfterSessionLock && detailRecordSessionSeqRef.current !== reqRecordSessionSeq)
              ) {
                return prev
              }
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
                  '检测到两端并发修改（VERSION_CONFLICT），已保留双方内容并打开三方冲突面板，绝不静默覆盖。',
              }
            })
            if (revisionsSessionExpiredErr !== null) {
              // Lock session while keeping the original 409 conflict & local input preserved!
              reportError(revisionsSessionExpiredErr, reqEpoch, reqScope)
            }
          } else if (revisionsSessionExpiredErr !== null) {
            reportError(revisionsSessionExpiredErr, reqEpoch, reqScope)
          } else {
            const mapped = reportError(err, reqEpoch, reqScope)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId &&
              detailRecordSessionSeqRef.current === reqRecordSessionSeq
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
          }
        }
        throw err
      }
    },
    [
      detailSubsequentRevisions,
      effectiveSessionExpired,
      loadRecordAncillary,
      offline,
      port,
      refreshQueue,
      reportError,
      trackWrite,
    ],
  )

  const handleDetailSaveAsNew = useCallback(
    async (payload: CreateRecord): Promise<RecordReceipt> => {
      if (effectiveSessionExpired) {
        throw Object.assign(new Error('SESSION_EXPIRED'), { code: 'SESSION_EXPIRED' })
      }
      if (offline) {
        throw Object.assign(new Error('NETWORK_INTERRUPTED'), { code: 'NETWORK_INTERRUPTED' })
      }
      if (!port?.createRecord) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const activeRecId = liveStateRef.current.activeRecord?.recordId
      const controller = new AbortController()
      detailCreateAbortRef.current?.abort()
      detailCreateAbortRef.current = controller

      try {
        const rawReceipt = await trackWrite(controller, reqEpoch, () =>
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
          const mapped = reportError(err, reqEpoch, reqScope)
          setState((prev) =>
            prev.scopeIdentity === reqScope ? { ...prev, errorMessage: mapped.message } : prev,
          )
          throw err
        }
        mutationEpochRef.current += 1
        void refreshQueue(reqEpoch, reqScope)
        return check.receipt
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          reportError(err, reqEpoch, reqScope)
        }
        throw err
      }
    },
    [effectiveSessionExpired, offline, port, refreshQueue, reportError, trackWrite],
  )

  const handleDetailRestoreRevision = useCallback(
    async (
      revisionId: string,
      payload: RestoreRecordPayload,
    ): Promise<RecordDetail | RecordReceipt> => {
      const activeRec = liveStateRef.current.activeRecord
      if (effectiveSessionExpired) {
        throw Object.assign(new Error('SESSION_EXPIRED'), { code: 'SESSION_EXPIRED' })
      }
      if (offline) {
        throw Object.assign(new Error('NETWORK_INTERRUPTED'), { code: 'NETWORK_INTERRUPTED' })
      }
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

      try {
        const result = await trackWrite(controller, reqEpoch, () =>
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
          const mapped = reportError(err, reqEpoch, reqScope)
          setState((prev) =>
            prev.scopeIdentity === reqScope && prev.activeRecord?.recordId === expectedRecordId
              ? { ...prev, errorMessage: mapped.message }
              : prev,
          )
          throw err
        }
        mutationEpochRef.current += 1
        let nextRec: RecordDetail
        if (receiptCheck.detail) {
          const checkedDetail = validateProgressedRecordDetail(
            receiptCheck.detail,
            expectedRecordId,
            activeRec,
            expectedNextVersion,
          )
          if (!checkedDetail) {
            const err = createInvalidReceiptError()
            const mapped = reportError(err, reqEpoch, reqScope)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId &&
              detailRecordSessionSeqRef.current === reqRecordSessionSeq
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
            throw err
          }
          nextRec = checkedDetail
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
          const validated = validateProgressedRecordDetail(
            fetched,
            expectedRecordId,
            activeRec,
            expectedNextVersion,
          )
          if (!validated) {
            const err = createInvalidReceiptError()
            reportError(err, reqEpoch, reqScope)
            throw err
          }
          nextRec = validated
        }
        const ancillary = await loadRecordAncillary(nextRec, controller.signal).catch((e) => {
          if (isAbortError(e) || isSessionExpiredError(e)) throw e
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
        detailAncillaryAbortRef.current?.abort()
        detailAncillaryAbortRef.current = null
        detailAncillarySeqRef.current += 1
        setState((prev) => {
          if (
            prev.scopeIdentity !== reqScope ||
            prev.activeRecord?.recordId !== expectedRecordId ||
            detailRecordSessionSeqRef.current !== reqRecordSessionSeq
          ) {
            return prev
          }
          if (nextRec.version < prev.activeRecord.version) return prev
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
        void refreshQueue(reqEpoch, reqScope)
        return nextRec
      } catch (err) {
        if (
          !isAbortError(err) &&
          !controller.signal.aborted &&
          scopeEpochRef.current === reqEpoch &&
          lastScopeIdentityRef.current === reqScope &&
          detailRecordSessionSeqRef.current === reqRecordSessionSeq
        ) {
          const mappedErr = normalizeMobileHistoryError(err)
          if (mappedErr.sessionExpired) {
            reportError(err, reqEpoch, reqScope)
            throw err
          }
          if (isCrossRecordConflictError(err, expectedRecordId)) {
            const forged = createInvalidReceiptError()
            const mapped = reportError(forged, reqEpoch, reqScope)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
            throw forged
          }
          const targetRev = liveStateRef.current.activeRecordRevisions.find(
            (r) => r.revisionId === revisionId,
          )
          const localSnap = targetRev?.snapshot
            ? recordDetailToRevisionSnapshot(targetRev.snapshot)
            : recordDetailToRevisionSnapshot(activeRec)
          const conflict = extractWorkspaceConflict(
            err,
            localSnap,
            expectedRecordId,
            detailSubsequentRevisions,
          )
          if (conflict) {
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId &&
              detailRecordSessionSeqRef.current === reqRecordSessionSeq &&
              prev.activeRecord.version <= conflict.a12Conflict.currentVersion
                ? {
                    ...prev,
                    activeConflictA12: conflict.a12Conflict,
                    activeConflictG05: conflict.g05Conflict,
                    detailSubTab: 'revisions',
                    errorMessage:
                      '恢复历史版本时检测到更新版本（VERSION_CONFLICT），已保留双方差异并打开冲突面板。',
                  }
                : prev,
            )
          } else {
            const mapped = reportError(err, reqEpoch, reqScope)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
          }
        }
        throw err
      }
    },
    [
      detailSubsequentRevisions,
      effectiveSessionExpired,
      loadRecordAncillary,
      offline,
      port,
      refreshQueue,
      reportError,
      trackWrite,
    ],
  )

  const handleDetailReloadRecord = useCallback(async (): Promise<RecordDetail | undefined> => {
    const activeRec = liveStateRef.current.activeRecord
    if (!port || !activeRec || effectiveSessionExpired) return undefined
    const reqEpoch = scopeEpochRef.current
    const reqScope = lastScopeIdentityRef.current
    const reqRecordSessionSeq = detailRecordSessionSeqRef.current
    const expectedRecordId = activeRec.recordId
    const controller = new AbortController()
    detailAbortRef.current?.abort()
    detailAbortRef.current = controller

    try {
      const fetched = await port.readRecord(expectedRecordId, controller.signal)
      if (
        controller.signal.aborted ||
        scopeEpochRef.current !== reqEpoch ||
        lastScopeIdentityRef.current !== reqScope ||
        detailRecordSessionSeqRef.current !== reqRecordSessionSeq
      ) {
        throw createAbortError()
      }
      const validated = validateProgressedRecordDetail(
        fetched,
        expectedRecordId,
        activeRec,
        activeRec.version,
      )
      if (!validated) {
        const err = createInvalidReceiptError()
        reportError(err, reqEpoch, reqScope)
        throw err
      }
      const ancillary = await loadRecordAncillary(validated, controller.signal).catch((e) => {
        if (isAbortError(e) || isSessionExpiredError(e)) throw e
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
      detailAncillaryAbortRef.current?.abort()
      detailAncillaryAbortRef.current = null
      detailAncillarySeqRef.current += 1
      setState((prev) => {
        if (
          prev.scopeIdentity !== reqScope ||
          prev.activeRecord?.recordId !== expectedRecordId ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          return prev
        }
        if (validated.version < prev.activeRecord.version) return prev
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
    } catch (err) {
      if (!isAbortError(err) && !controller.signal.aborted) {
        reportError(err, reqEpoch, reqScope)
      }
      throw err
    }
  }, [effectiveSessionExpired, loadRecordAncillary, port, reportError])

  const handleDetailResolveG05Conflict = useCallback(
    async (resolution: VersionConflictResolution) => {
      const activeRec = liveStateRef.current.activeRecord
      if (!port || !activeRec || effectiveSessionExpired) return
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqRecordSessionSeq = detailRecordSessionSeqRef.current
      const expectedRecordId = activeRec.recordId

      if (resolution.strategy === 'adopt_server') {
        const controller = new AbortController()
        detailEditAbortRef.current?.abort()
        detailEditAbortRef.current = controller
        const minVersion = Math.max(activeRec.version, resolution.currentVersion)
        try {
          const rawLatest = await port.readRecord(expectedRecordId, controller.signal)
          if (
            controller.signal.aborted ||
            scopeEpochRef.current !== reqEpoch ||
            lastScopeIdentityRef.current !== reqScope ||
            detailRecordSessionSeqRef.current !== reqRecordSessionSeq
          ) {
            throw createAbortError()
          }
          const latest = validateProgressedRecordDetail(
            rawLatest,
            expectedRecordId,
            activeRec,
            minVersion,
          )
          if (!latest) {
            const err = createInvalidReceiptError()
            const mapped = reportError(err, reqEpoch, reqScope)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === expectedRecordId
                ? { ...prev, errorMessage: mapped.message }
                : prev,
            )
            throw err
          }
          const ancillary = await loadRecordAncillary(latest, controller.signal).catch((e) => {
            if (isAbortError(e) || isSessionExpiredError(e)) throw e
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
          detailAncillaryAbortRef.current?.abort()
          detailAncillaryAbortRef.current = null
          detailAncillarySeqRef.current += 1
          mutationEpochRef.current += 1
          setState((prev) => {
            if (
              prev.scopeIdentity !== reqScope ||
              prev.activeRecord?.recordId !== expectedRecordId ||
              detailRecordSessionSeqRef.current !== reqRecordSessionSeq
            ) {
              return prev
            }
            if (latest.version < Math.max(prev.activeRecord.version, resolution.currentVersion)) {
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
              a12ResetSeq: prev.a12ResetSeq + 1,
              statusNotice: `已采用服务器最新 v${latest.version}。`,
              errorMessage: null,
            }
          })
          void refreshQueue(reqEpoch, reqScope)
          return
        } catch (err) {
          if (
            !isAbortError(err) &&
            !controller.signal.aborted &&
            scopeEpochRef.current === reqEpoch &&
            lastScopeIdentityRef.current === reqScope
          ) {
            reportError(err, reqEpoch, reqScope)
          }
          throw err
        }
      }

      if (resolution.strategy === 'save_as_new') {
        mutationEpochRef.current += 1
        setState((prev) =>
          prev.scopeIdentity === reqScope && prev.activeRecord?.recordId === expectedRecordId
            ? {
                ...prev,
                statusNotice: '已另存为独立新记录，原冲突版本与双方差异完整保留。',
              }
            : prev,
        )
        void refreshQueue(reqEpoch, reqScope)
        return
      }

      setState((prev) =>
        prev.scopeIdentity === reqScope && prev.activeRecord?.recordId === expectedRecordId
          ? { ...prev, activeConflictA12: null, activeConflictG05: null, errorMessage: null }
          : prev,
      )
    },
    [effectiveSessionExpired, loadRecordAncillary, port, refreshQueue, reportError],
  )

  const handleAttachSourceRefToActiveRecord = useCallback(
    (newRef: SourceRef) => {
      const activeRec = liveStateRef.current.activeRecord
      if (!port?.patchRecord || !activeRec || effectiveReadOnly || offline) return
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqRecordSessionSeq = detailRecordSessionSeqRef.current
      const expectedRecordId = activeRec.recordId
      const existingKeys = new Set(activeRec.sourceRefs.map(canonicalSourceRefKey))
      if (existingKeys.has(canonicalSourceRefKey(newRef))) return
      void handleDetailSaveRecord({
        baseVersion: activeRec.version,
        reason: '添加固定来源片段定位',
        changes: { sourceRefs: [...activeRec.sourceRefs, newRef] },
      }).catch((err) => {
        if (
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqRecordSessionSeq
        ) {
          return
        }
        const mapped = isAbortError(err) ? null : reportError(err, reqEpoch, reqScope)
        setState((prev) =>
          prev.scopeIdentity === reqScope &&
          prev.activeRecord?.recordId === expectedRecordId &&
          detailRecordSessionSeqRef.current === reqRecordSessionSeq
            ? {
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
            : prev,
        )
      })
    },
    [effectiveReadOnly, handleDetailSaveRecord, offline, port, reportError],
  )

  const revisionEvidencePort: RevisionEvidencePort | null = useMemo(() => {
    if (!port) return null
    const wrapRead = async <T,>(fn: () => Promise<T>): Promise<T> => {
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      try {
        return await fn()
      } catch (err) {
        if (!isAbortError(err) && isSessionExpiredError(err)) {
          reportError(err, reqEpoch, reqScope)
        }
        throw err
      }
    }
    const wrapWrite = async <T,>(
      signal: AbortSignal | undefined,
      fn: (linkedSignal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqSessionSeq = detailRecordSessionSeqRef.current
      const controller = new AbortController()
      const onCallerAbort = () => controller.abort()
      if (signal) {
        if (signal.aborted) controller.abort()
        else signal.addEventListener('abort', onCallerAbort, { once: true })
      }
      try {
        const res = await trackWrite(controller, reqEpoch, () => fn(controller.signal))
        if (
          controller.signal.aborted ||
          scopeEpochRef.current !== reqEpoch ||
          lastScopeIdentityRef.current !== reqScope ||
          detailRecordSessionSeqRef.current !== reqSessionSeq
        ) {
          throw createAbortError()
        }
        return res
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted && isSessionExpiredError(err)) {
          reportError(err, reqEpoch, reqScope)
        }
        throw err
      } finally {
        signal?.removeEventListener('abort', onCallerAbort)
      }
    }
    return {
      ...(port.readSourceVersion
        ? {
            readSourceVersion: (sourceId, version, signal) =>
              wrapRead(async () => {
                const s = await port.readSourceVersion!(sourceId, version, signal)
                if (!s) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
                return s
              }),
          }
        : {}),
      ...(port.listSourceVersions
        ? {
            listSourceVersions: (sourceId, signal) =>
              wrapRead(() => port.listSourceVersions!(sourceId, signal)),
          }
        : {}),
      readRecord: (recordId, signal) => wrapRead(() => port.readRecord(recordId, signal)),
      ...(port.patchRecord
        ? {
            patchRecord: (id: string, patch: PatchRecord, signal?: AbortSignal) =>
              wrapWrite(signal, (sig) => port.patchRecord!(id, patch, sig)),
          }
        : {}),
      ...(port.createRecord
        ? {
            createRecord: (payload: CreateRecord, signal?: AbortSignal) =>
              wrapWrite(signal, (sig) => port.createRecord!(payload, sig)),
          }
        : {}),
    }
  }, [port, reportError, trackWrite])

  const handleA12ConflictResolved = useCallback(
    (outcome: RevisionResolutionOutcome) => {
      const reqEpoch = scopeEpochRef.current
      const reqScope = lastScopeIdentityRef.current
      const reqSessionSeq = detailRecordSessionSeqRef.current
      if (a12SessionSeqRef.current !== reqSessionSeq) return
      const activeRec = liveStateRef.current.activeRecord
      const activeId = activeRec?.recordId
      const outcomeTargetId =
        outcome.strategy === 'save_as_new' ? outcome.sourceRecordId : outcome.recordId
      if (!activeId || !activeRec || outcomeTargetId !== activeId) return

      if (outcome.strategy === 'save_as_new') {
        const handler = onConflictResolvedRef.current
        if (handler) notifySafely(() => handler(outcome))
        mutationEpochRef.current += 1
        setState((prev) =>
          prev.scopeIdentity === reqScope &&
          prev.activeRecord?.recordId === activeId &&
          detailRecordSessionSeqRef.current === reqSessionSeq
            ? {
                ...prev,
                statusNotice: `已将本机版本另存为独立新记录（${outcome.createdRecordId.slice(0, 8)}），原冲突状态已保留。`,
                errorMessage: null,
              }
            : prev,
        )
        void refreshQueue(reqEpoch, reqScope)
        return
      }

      if (!port) return
      const resolvedVersion =
        outcome.strategy === 'merge_selected' ? outcome.nextVersion : outcome.targetVersion
      const minVersion = Math.max(activeRec.version, resolvedVersion)
      const controller = new AbortController()
      detailEditAbortRef.current?.abort()
      detailEditAbortRef.current = controller

      // Never synthesize an optimistic confirmed RecordDetail with an old revisionId or dropped events/sources!
      // Always verify authoritative readRecord (version, distinct revisionId, preserved events) before confirming.
      void (async () => {
        try {
          const rawLatest = await trackWrite(controller, reqEpoch, () =>
            port.readRecord(activeId, controller.signal),
          )
          if (
            controller.signal.aborted ||
            scopeEpochRef.current !== reqEpoch ||
            lastScopeIdentityRef.current !== reqScope ||
            detailRecordSessionSeqRef.current !== reqSessionSeq
          ) {
            return
          }
          const validated = validateProgressedRecordDetail(
            rawLatest,
            activeId,
            activeRec,
            minVersion,
          )
          if (!validated) {
            const err = createInvalidReceiptError()
            const mapped = reportError(err, reqEpoch, reqScope)
            setState((prev) =>
              prev.scopeIdentity === reqScope &&
              prev.activeRecord?.recordId === activeId &&
              detailRecordSessionSeqRef.current === reqSessionSeq
                ? {
                    ...prev,
                    a12ResetSeq: prev.a12ResetSeq + 1,
                    errorMessage: mapped.message,
                  }
                : prev,
            )
            return
          }
          const ancillary = await loadRecordAncillary(validated, controller.signal).catch((e) => {
            if (isAbortError(e) || isSessionExpiredError(e)) throw e
            return null
          })
          if (
            controller.signal.aborted ||
            scopeEpochRef.current !== reqEpoch ||
            lastScopeIdentityRef.current !== reqScope ||
            detailRecordSessionSeqRef.current !== reqSessionSeq
          ) {
            return
          }
          detailAncillaryAbortRef.current?.abort()
          detailAncillaryAbortRef.current = null
          detailAncillarySeqRef.current += 1
          mutationEpochRef.current += 1

          const handler = onConflictResolvedRef.current
          if (handler) notifySafely(() => handler(outcome))

          setState((prev) => {
            if (
              prev.scopeIdentity !== reqScope ||
              prev.activeRecord?.recordId !== activeId ||
              detailRecordSessionSeqRef.current !== reqSessionSeq
            ) {
              return prev
            }
            if (validated.version < prev.activeRecord.version) return prev
            return {
              ...prev,
              activeSurface: 'detail',
              detailSubTab: 'detail',
              activeRecord: validated,
              ...(ancillary
                ? {
                    activeRecordRevisions: ancillary.revisions,
                    activeRecordSources: ancillary.sources,
                    activeRecordPageAssets: ancillary.pageAssets,
                  }
                : {}),
              detailResetSeq: prev.detailResetSeq + 1,
              a12ResetSeq: prev.a12ResetSeq + 1,
              activeConflictA12: null,
              activeConflictG05: null,
              statusNotice:
                outcome.strategy === 'merge_selected'
                  ? `已完成三方合并并保存为 v${validated.version}。`
                  : outcome.strategy === 'no_op'
                    ? `合并结果与服务器 v${validated.version} 一致，已同步最新状态。`
                    : `已采用服务器版本 v${validated.version}。`,
              errorMessage: null,
            }
          })
          void refreshQueue(reqEpoch, reqScope)
        } catch (err) {
          if (
            isAbortError(err) ||
            controller.signal.aborted ||
            scopeEpochRef.current !== reqEpoch ||
            lastScopeIdentityRef.current !== reqScope ||
            detailRecordSessionSeqRef.current !== reqSessionSeq
          ) {
            return
          }
          const mapped = reportError(err, reqEpoch, reqScope)
          // Preserve original activeRecord, sources, events, and unresolved 409 conflict on failed re-read!
          setState((prev) =>
            prev.scopeIdentity === reqScope &&
            prev.activeRecord?.recordId === activeId &&
            detailRecordSessionSeqRef.current === reqSessionSeq
              ? {
                  ...prev,
                  a12ResetSeq: prev.a12ResetSeq + 1,
                  errorMessage: mapped.message,
                }
              : prev,
          )
        }
      })()
    },
    [loadRecordAncillary, port, refreshQueue, reportError, trackWrite],
  )

  const handleDirectIdLocateSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const directId = extractDirectRecordIdQuery(state.idLocateInput)
    if (!directId) {
      setState((prev) => ({
        ...prev,
        idLocateError: '请输入完整的 36 位记录 ID（UUID v4）以精确定位同一记录。',
      }))
      return
    }
    const snapshot = captureFindOriginSnapshot()
    const rs: FindViewReturnState = state.searchReturnState ?? {
      query: state.searchQuery,
      mode: state.searchMode,
      filters: state.searchFilters,
      activeResultId: directId,
      scrollTop: 0,
    }
    void openRecordDetail(directId, {
      subTab: 'detail',
      origin: { from: 'history', returnState: rs, snapshot },
    })
  }

  // Imperative handle strictly bound to (scopeIdentity, scopeGeneration)
  const boundIdentity = state.scopeIdentity
  const boundGeneration = state.scopeGeneration
  const initialBoundSnapshot = buildSnapshot(state)

  const handleBackAction = useCallback(
    (eventId?: string): BackHandlingEffect => {
      if (eventId) {
        if (handledBackEventsRef.current.has(eventId)) {
          return { kind: 'ignored-duplicate', eventId }
        }
        handledBackEventsRef.current.add(eventId)
        if (handledBackEventsRef.current.size > 64) {
          const oldest = handledBackEventsRef.current.values().next().value
          if (oldest !== undefined) handledBackEventsRef.current.delete(oldest)
        }
      }
      const live = liveStateRef.current
      // Layer 0: let MobileNavigationShell dismiss soft keyboard or open shell overlays first (N08 order)
      const navState = navHandleRef.current?.getState()
      if (navState && (navState.keyboardOpen || navState.overlays.length > 0)) {
        return navHandleRef.current!.handleBack(eventId)
      }
      // Layer 1: close pending dirty-confirm dialog if open
      if (live.pendingDirtyAction !== null) {
        detailAbortRef.current?.abort()
        detailAbortRef.current = null
        detailSeqRef.current += 1
        setState((prev) => ({ ...prev, pendingDirtyAction: null, detailLoading: false }))
        return { kind: 'close-discard-prompt', routeId: 'mobile-history-detail' }
      }
      // Layer 2: if inside detail, return to exact origin (or open dirty discard prompt)
      if (live.activeSurface === 'detail') {
        if (hasActiveDetailUnsavedWork()) {
          leaveDetailToOrigin(false)
          return {
            kind: 'open-discard-prompt',
            routeId: live.activeRecord?.recordId ?? 'mobile-history-detail',
            routeLabel: '记录详情',
          }
        }
        const fromId = live.activeRecord?.recordId ?? 'mobile-history-detail'
        const targetOrigin = live.originContext?.from ?? 'history'
        leaveDetailToOrigin(false)
        return {
          kind: 'pop-route',
          popped: { id: fromId, kind: 'record-detail', label: '记录详情' },
          nextActive: {
            id: targetOrigin === 'queue' ? 'mobile-history-queue' : 'mobile-history-root',
            kind: targetOrigin === 'queue' ? 'inbox' : 'library',
            label: targetOrigin === 'queue' ? '待传与同步' : '历史查找',
          },
        }
      }
      // Layer 3: if inside queue, pop back to history root
      if (live.activeSurface === 'queue') {
        detailAbortRef.current?.abort()
        detailAbortRef.current = null
        detailSeqRef.current += 1
        setState((prev) => ({ ...prev, activeSurface: 'history', detailLoading: false }))
        return {
          kind: 'pop-route',
          popped: { id: 'mobile-history-queue', kind: 'inbox', label: '待传与同步' },
          nextActive: HISTORY_ROOT_ROUTE,
        }
      }
      // Layer 4: ordinary user Back protects in-flight mutations & hidden unpersisted/409 detail even after session expiry
      // (distinct from host forced sign-out where `canLeave()` returns true on expired session!)
      if (
        !sessionExpiredRef.current &&
        (inFlightWritesRef.current > 0 ||
          inFlightQueueOpsRef.current.size > 0 ||
          revisionsHandleRef.current?.getState()?.submitting)
      ) {
        return { kind: 'blocked-busy', layer: 'root' }
      }
      if (hasActiveDetailUnsavedWork()) {
        const triggerEl =
          typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null
        setState((prev) => ({
          ...prev,
          activeSurface: 'detail',
          pendingDirtyAction: {
            kind: 'leave_detail',
            targetLabel: '当前页面',
            triggerEl,
          },
        }))
        return {
          kind: 'open-discard-prompt',
          routeId: live.activeRecord?.recordId ?? 'mobile-history-detail',
          routeLabel: '记录详情',
        }
      }
      if (navHandleRef.current) {
        return navHandleRef.current.handleBack(eventId)
      }
      if (onExitRootRef.current) {
        const fn = onExitRootRef.current
        notifySafely(() => fn())
      }
      return { kind: 'exit-root', root: HISTORY_ROOT_ROUTE }
    },
    [hasActiveDetailUnsavedWork, leaveDetailToOrigin],
  )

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
          if (isCurrent()) return buildSnapshot(liveStateRef.current)
          return boundSnapshotsRef.current.get(boundKey) ?? initialBoundSnapshot
        },
        canLeave: () => {
          if (!isCurrent()) return true
          if (!port || sessionExpiredRef.current) return true
          if (inFlightWritesRef.current > 0 || inFlightQueueOpsRef.current.size > 0) return false
          const revState = revisionsHandleRef.current?.getState()
          if (revState?.submitting || revState?.hasActiveConflict) return false
          if (hasActiveDetailUnsavedWork()) return false
          return true
        },
        openSurface: (surface) => {
          if (!isCurrent()) return
          if (surface !== 'detail') {
            detailAbortRef.current?.abort()
            detailAbortRef.current = null
            detailSeqRef.current += 1
          }
          setState((prev) =>
            prev.scopeIdentity === boundIdentity && prev.scopeGeneration === boundGeneration
              ? {
                  ...prev,
                  activeSurface: surface,
                  ...(surface !== 'detail' ? { detailLoading: false } : {}),
                  errorMessage: null,
                }
              : prev,
          )
        },
        openRecordById: async (recordId, subTab) => {
          if (!isCurrent()) return
          await openRecordDetail(recordId, { subTab })
        },
        runSearch: async (query, mode = 'smart') => {
          if (!isCurrent()) return
          detailAbortRef.current?.abort()
          detailAbortRef.current = null
          detailSeqRef.current += 1
          setState((prev) =>
            prev.scopeIdentity === boundIdentity && prev.scopeGeneration === boundGeneration
              ? { ...prev, activeSurface: 'history', detailLoading: false }
              : prev,
          )
          await executeSearch({ query, mode, filters: {} }, false)
        },
        resetSearchFilters: async () => {
          if (!isCurrent()) return
          await handleResetSearchFilters()
        },
        setQueueFilter: (filter) => {
          if (!isCurrent()) return
          detailAbortRef.current?.abort()
          detailAbortRef.current = null
          detailSeqRef.current += 1
          setState((prev) =>
            prev.scopeIdentity === boundIdentity && prev.scopeGeneration === boundGeneration
              ? { ...prev, activeSurface: 'queue', queueFilter: filter, detailLoading: false }
              : prev,
          )
        },
        resetQueueFilter: () => {
          if (!isCurrent()) return
          handleResetQueueFilter()
        },
        refresh: async () => {
          if (!isCurrent()) return
          await handleRefreshAll()
        },
        handleBack: (eventId) => {
          if (!isCurrent()) return { kind: 'ignored-stale' }
          return handleBackAction(eventId)
        },
        pause: (eventId) => {
          if (!isCurrent()) return { kind: 'none' }
          if (eventId) {
            if (handledLifecycleEventsRef.current.has(`pause:${eventId}`)) {
              return { kind: 'ignored-duplicate', eventId }
            }
            handledLifecycleEventsRef.current.add(`pause:${eventId}`)
          }
          const live = liveStateRef.current
          if (historySnapshotStoreRef.current && !sessionExpiredRef.current) {
            try {
              historySnapshotStoreRef.current.save(
                createMobileHistorySnapshot({
                  sessionKey: boundIdentity,
                  activeSurface: live.activeSurface,
                  queueFilter: live.queueFilter,
                  searchQuery: live.searchQuery,
                  searchMode: live.searchMode,
                  searchFilters: live.searchFilters,
                  activeRecordId: live.activeRecord?.recordId ?? null,
                  detailSubTab: live.detailSubTab,
                }),
              )
            } catch {
              // Preserve live state in memory if snapshot storage quota fails
            }
          }
          return navHandleRef.current ? navHandleRef.current.pause(undefined, eventId) : { kind: 'none' }
        },
        resume: (eventId) => {
          if (!isCurrent()) return { kind: 'none' }
          if (eventId) {
            if (handledLifecycleEventsRef.current.has(`resume:${eventId}`)) {
              return { kind: 'ignored-duplicate', eventId }
            }
            handledLifecycleEventsRef.current.add(`resume:${eventId}`)
          }
          return navHandleRef.current ? navHandleRef.current.resume(eventId) : { kind: 'none' }
        },
        restoreSnapshot: (raw) => {
          if (!isCurrent()) return { kind: 'rejected-snapshot', reason: 'session_mismatch' }
          // Never clobber active unsaved edits, in-flight mutations, or unresolved 409 conflict during runtime restore
          if (
            hasActiveDetailUnsavedWork() ||
            inFlightWritesRef.current > 0 ||
            inFlightQueueOpsRef.current.size > 0 ||
            revisionsHandleRef.current?.getState()?.submitting
          ) {
            return { kind: 'rejected-snapshot', reason: 'active_state_protected' }
          }
          const parsed = parseMobileHistorySnapshot(raw, boundIdentity)
          if (!parsed.ok) {
            return { kind: 'rejected-snapshot', reason: parsed.reason }
          }
          const snap = parsed.snapshot
          setState((prev) =>
            prev.scopeIdentity === boundIdentity && prev.scopeGeneration === boundGeneration
              ? {
                  ...prev,
                  activeSurface: snap.activeSurface,
                  queueFilter: snap.queueFilter,
                  searchQuery: snap.searchQuery,
                  searchMode: snap.searchMode,
                  searchFilters: snap.searchFilters,
                  detailSubTab: snap.detailSubTab,
                  ...(snap.activeRecordId === null
                    ? {
                        activeRecord: null,
                        activeRecordRevisions: [],
                        activeRecordSources: [],
                        activeRecordPageAssets: [],
                        activeConflictA12: null,
                        activeConflictG05: null,
                        detailLocatorNotice: null,
                      }
                    : {}),
                }
              : prev,
          )
          if (port && !sessionExpiredRef.current && !offline) {
            void executeSearch(
              { query: snap.searchQuery, mode: snap.searchMode, filters: snap.searchFilters },
              false,
            )
          }
          if (snap.activeRecordId) {
            void openRecordDetail(snap.activeRecordId, { subTab: snap.detailSubTab })
          }
          return { kind: 'restored-snapshot', routeCount: snap.activeRecordId ? 2 : 1, restoredIntent: null }
        },
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      boundIdentity,
      boundGeneration,
      port,
      buildSnapshot,
      hasActiveDetailUnsavedWork,
      openRecordDetail,
      executeSearch,
      handleResetSearchFilters,
      handleResetQueueFilter,
      handleRefreshAll,
      handleBackAction,
    ],
  )

  const handleSurfaceTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    let nextIdx = -1
    if (event.key === 'ArrowRight') nextIdx = (currentIndex + 1) % SURFACES.length
    else if (event.key === 'ArrowLeft')
      nextIdx = (currentIndex - 1 + SURFACES.length) % SURFACES.length
    else if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = SURFACES.length - 1
    if (nextIdx >= 0) {
      event.preventDefault()
      const next = SURFACES[nextIdx]!.id
      if (next !== 'detail') {
        detailAbortRef.current?.abort()
        detailAbortRef.current = null
        detailSeqRef.current += 1
      }
      setState((prev) => ({
        ...prev,
        activeSurface: next,
        ...(next !== 'detail' ? { detailLoading: false } : {}),
      }))
      const btn = surfaceTabRefs.current[next]
      btn?.focus()
      btn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
  }

  const handleDetailSubTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    let nextIdx = -1
    if (event.key === 'ArrowRight') nextIdx = (currentIndex + 1) % DETAIL_SUBTABS.length
    else if (event.key === 'ArrowLeft')
      nextIdx = (currentIndex - 1 + DETAIL_SUBTABS.length) % DETAIL_SUBTABS.length
    else if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = DETAIL_SUBTABS.length - 1
    if (nextIdx >= 0) {
      event.preventDefault()
      const next = DETAIL_SUBTABS[nextIdx]!.id
      suppressNextA12FocusRef.current = true
      setState((prev) => ({ ...prev, detailSubTab: next }))
      detailSubTabRefs.current[next]?.focus()
    }
  }

  const activeRecordDisputes =
    state.activeRecord && disputesByRecordId
      ? disputesByRecordId[state.activeRecord.recordId]
      : undefined

  // computeQueueSummary().localUnsyncedCount already includes pending + partial + failed + conflict (zero double-counting!)
  const pendingBadgeCount = queueSummary.localUnsyncedCount

  const hasActiveSearchFilters =
    state.searchQuery.trim().length > 0 ||
    state.searchMode !== 'smart' ||
    Object.values(state.searchFilters).some((v) =>
      Array.isArray(v) ? v.length > 0 : v !== undefined && v !== false,
    )

  return (
    <MobileNavigationShell
      sessionKey={scopeIdentity}
      initialRoot={HISTORY_ROOT_ROUTE}
      showTopBar={false}
      busy={state.detailLoading || inFlightWritesRef.current > 0}
      safeAreaInsets={safeAreaInsets}
      snapshotStore={navSnapshotStore}
      controllerRef={navHandleRef}
      onRootExit={() => {
        const fn = onExitRootRef.current
        if (fn) notifySafely(() => fn())
      }}
    >
      {() => (
        <div
          className={styles.root}
          data-testid="mobile-history-page"
          data-scope={state.scopeIdentity}
          data-surface={state.activeSurface}
        >
          <header className={styles.headerBar}>
            <div className={styles.headerTop}>
              <h1 className={styles.pageTitle}>手机历史与同步反馈</h1>
              <div className={styles.headerActions}>
                <button
                  type="button"
                  className={styles.actionBtn}
                  data-testid="mobile-history-refresh-btn"
                  disabled={!port || effectiveSessionExpired || state.searchLoading || state.queueLoading}
                  onClick={() => void handleRefreshAll()}
                >
                  刷新同步
                </button>
                {onOpenNewCapture && (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    data-testid="mobile-history-new-capture-btn"
                    disabled={effectiveSessionExpired}
                    onClick={() => {
                      const fn = onOpenNewCaptureRef.current
                      if (fn) notifySafely(() => fn())
                    }}
                  >
                    新建快记
                  </button>
                )}
              </div>
            </div>

            <div
              className={styles.surfaceTabRow}
              role="tablist"
              aria-label="手机历史查询、待传队列与详情切换"
            >
              {SURFACES.map((tab, idx) => {
                const selected = state.activeSurface === tab.id
                return (
                  <button
                    key={tab.id}
                    ref={(el) => {
                      surfaceTabRefs.current[tab.id] = el
                    }}
                    type="button"
                    role="tab"
                    id={`${baseId}-tab-${tab.id}`}
                    aria-controls={`${baseId}-panel-${tab.id}`}
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    className={styles.surfaceTab}
                    data-testid={`mobile-history-tab-${tab.id}`}
                    onClick={() => {
                      if (tab.id !== 'detail') {
                        detailAbortRef.current?.abort()
                        detailAbortRef.current = null
                        detailSeqRef.current += 1
                      }
                      setState((prev) => ({
                        ...prev,
                        activeSurface: tab.id,
                        ...(tab.id !== 'detail' ? { detailLoading: false } : {}),
                      }))
                      surfaceTabRefs.current[tab.id]?.scrollIntoView?.({
                        block: 'nearest',
                        inline: 'nearest',
                      })
                    }}
                    onKeyDown={(e) => handleSurfaceTabKeyDown(e, idx)}
                  >
                    <span>{tab.label}</span>
                    {tab.id === 'queue' && pendingBadgeCount > 0 && (
                      <span
                        className={`${styles.badgeCount} ${
                          queueSummary.failedCount > 0 || queueSummary.conflictCount > 0
                            ? styles.badgeDanger
                            : styles.badgeWarn
                        }`}
                        data-testid="mobile-queue-pending-badge"
                      >
                        {pendingBadgeCount}
                      </span>
                    )}
                    {tab.id === 'detail' && state.activeConflictA12 !== null && (
                      <span className={`${styles.badgeCount} ${styles.badgeDanger}`}>冲突</span>
                    )}
                  </button>
                )
              })}
            </div>
          </header>

          {effectiveSessionExpired && (
            <div
              className={`${styles.banner} ${styles.bannerDanger}`}
              role="alert"
              data-testid="mobile-history-session-expired-banner"
            >
              <span>
                当前登录会话已过期或被撤销，已暂停写入与队列同步；编辑区尚未持久化的输入暂留在界面内存中（未同步至云端），请重新登录或自行备份。
              </span>
              {onOpenAccount && (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  data-testid="mobile-history-relogin-btn"
                  onClick={() => {
                    const fn = onOpenAccountRef.current
                    if (fn) notifySafely(() => fn())
                  }}
                >
                  重新登录
                </button>
              )}
            </div>
          )}

          {offline && !effectiveSessionExpired && (
            <div
              className={`${styles.banner} ${styles.bannerWarn}`}
              role="status"
              data-testid="mobile-history-offline-banner"
            >
              <span>当前处于离线状态：可继续浏览已载入记录与待传状态，远端保存与队列重试将在联网后可用。</span>
            </div>
          )}

          {state.errorMessage && !effectiveSessionExpired && (
            <div
              className={`${styles.banner} ${styles.bannerDanger}`}
              role="alert"
              data-testid="mobile-history-error-alert"
            >
              <span>{state.errorMessage}</span>
              <button
                type="button"
                className={styles.actionBtn}
                onClick={() => setState((prev) => ({ ...prev, errorMessage: null }))}
              >
                关闭提示
              </button>
            </div>
          )}

          {state.statusNotice && (
            <div
              className={`${styles.banner} ${styles.bannerSuccess}`}
              role="status"
              aria-live="polite"
              data-testid="mobile-history-status-notice"
            >
              <span>{state.statusNotice}</span>
            </div>
          )}

          {/* SURFACE 1: HISTORY SEARCH & SAME-ID LOCATING */}
          {state.activeSurface === 'history' && (
            <div
              id={`${baseId}-panel-history`}
              role="tabpanel"
              aria-labelledby={`${baseId}-tab-history`}
              className={styles.panelBody}
              data-testid="mobile-history-panel-history"
            >
              <div className={styles.summaryStrip} data-testid="mobile-history-queue-strip">
                <div className={styles.summaryStats}>
                  <button
                    type="button"
                    className={styles.chipBtn}
                    data-testid="jump-queue-pending-btn"
                    onClick={() => {
                      detailAbortRef.current?.abort()
                      detailAbortRef.current = null
                      detailSeqRef.current += 1
                      setState((prev) => ({
                        ...prev,
                        activeSurface: 'queue',
                        queueFilter: 'pending',
                        detailLoading: false,
                      }))
                    }}
                  >
                    待传：{queueFilterCounts.pending}
                  </button>
                  <button
                    type="button"
                    className={styles.chipBtn}
                    data-testid="jump-queue-failed-btn"
                    onClick={() => {
                      detailAbortRef.current?.abort()
                      detailAbortRef.current = null
                      detailSeqRef.current += 1
                      setState((prev) => ({
                        ...prev,
                        activeSurface: 'queue',
                        queueFilter: 'failed',
                        detailLoading: false,
                      }))
                    }}
                  >
                    失败：{queueFilterCounts.failed}
                  </button>
                  <button
                    type="button"
                    className={styles.chipBtn}
                    data-testid="jump-queue-conflict-btn"
                    onClick={() => {
                      detailAbortRef.current?.abort()
                      detailAbortRef.current = null
                      detailSeqRef.current += 1
                      setState((prev) => ({
                        ...prev,
                        activeSurface: 'queue',
                        queueFilter: 'conflict',
                        detailLoading: false,
                      }))
                    }}
                  >
                    冲突：{queueFilterCounts.conflict}
                  </button>
                </div>
                {hasActiveSearchFilters && (
                  <button
                    type="button"
                    className={styles.actionBtn}
                    data-testid="reset-history-filters-btn"
                    disabled={!port || effectiveSessionExpired}
                    onClick={() => void handleResetSearchFilters()}
                  >
                    重置查找筛选
                  </button>
                )}
              </div>

              <form
                className={styles.idLocateForm}
                onSubmit={handleDirectIdLocateSubmit}
                aria-label="按记录 ID 精确定位"
              >
                <label htmlFor={`${baseId}-id-locate`} className={styles.idLocateLabel}>
                  按记录 ID 直达：
                </label>
                <input
                  id={`${baseId}-id-locate`}
                  type="text"
                  className={styles.idLocateInput}
                  data-testid="mobile-history-id-input"
                  value={state.idLocateInput}
                  placeholder="粘贴完整记录 UUID（如 20000000-0000-4000-8000-000000000201）"
                  disabled={!port || effectiveSessionExpired}
                  onChange={(e) =>
                    setState((prev) => ({
                      ...prev,
                      idLocateInput: e.target.value,
                      idLocateError: null,
                    }))
                  }
                />
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  data-testid="mobile-history-id-locate-btn"
                  disabled={!port || effectiveSessionExpired || state.idLocateInput.trim().length === 0}
                >
                  定位记录
                </button>
              </form>
              {state.idLocateError && (
                <div
                  className={`${styles.banner} ${styles.bannerWarn}`}
                  role="alert"
                  data-testid="mobile-history-id-error"
                >
                  {state.idLocateError}
                </div>
              )}

              <FindView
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
                readOnly={effectiveReadOnly}
                onSearch={(req) => executeSearch(req, false)}
                onLoadMore={(cursor, req) => executeSearch({ ...req, cursor }, true)}
                onFilterChange={(nextFilters, nextMode) => {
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
                onSaveReturnState={(rs) =>
                  setState((prev) => ({ ...prev, searchReturnState: rs }))
                }
                onOpenItem={(displayItem, rs) => {
                  const item = findDisplayMapping.originalByDisplayId.get(displayItem.id) ?? displayItem
                  const snapshot = captureFindOriginSnapshot()
                  if (isValidUuidV4(item.id) && item.kind !== 'unfiled_source' && item.kind !== 'source' && item.kind !== 'file') {
                    void openRecordDetail(item.id, {
                      subTab: 'detail',
                      origin: { from: 'history', returnState: rs, snapshot },
                    })
                  } else if (item.sourceRefs?.[0] && onInspectSourceRefRef.current) {
                    const fn = onInspectSourceRefRef.current
                    notifySafely(() => fn(item.sourceRefs![0]!))
                  } else {
                    setState((prev) => ({
                      ...prev,
                      statusNotice: `条目「${item.label}」为未整理原件或附件，请在整理视图关联后再按记录编辑。`,
                    }))
                  }
                }}
                onInspectSource={(displayItem, rs) => {
                  const item = findDisplayMapping.originalByDisplayId.get(displayItem.id) ?? displayItem
                  const snapshot = captureFindOriginSnapshot()
                  if (isValidUuidV4(item.id) && item.kind !== 'unfiled_source' && item.kind !== 'source' && item.kind !== 'file') {
                    void openRecordDetail(item.id, {
                      subTab: 'evidence',
                      origin: { from: 'history', returnState: rs, snapshot },
                      inspectFindItem: item,
                    })
                  } else if (item.sourceRefs?.[0] && onInspectSourceRefRef.current) {
                    const fn = onInspectSourceRefRef.current
                    notifySafely(() => fn(item.sourceRefs![0]!))
                  } else {
                    setState((prev) => ({
                      ...prev,
                      statusNotice: `来源「${item.label}」尚未关联至记录，请前往整理视图查看原件。`,
                    }))
                  }
                }}
                onOpenNewRecord={
                  onOpenNewCapture
                    ? () => {
                        const fn = onOpenNewCaptureRef.current
                        if (fn) notifySafely(() => fn())
                      }
                    : undefined
                }
              />
            </div>
          )}

          {/* SURFACE 2: PENDING QUEUE FILTER & RETRY */}
          {state.activeSurface === 'queue' && (
            <div
              id={`${baseId}-panel-queue`}
              ref={queuePanelRef}
              role="tabpanel"
              aria-labelledby={`${baseId}-tab-queue`}
              className={styles.panelBody}
              data-testid="mobile-history-panel-queue"
            >
              <div className={styles.summaryStrip}>
                <span data-testid="mobile-queue-active-filter">
                  当前筛选：{state.queueFilter}（共 {state.queueItems.length} 项）
                </span>
                {state.queueFilter !== 'all' && (
                  <button
                    type="button"
                    className={styles.actionBtn}
                    data-testid="reset-queue-filter-btn"
                    onClick={handleResetQueueFilter}
                  >
                    复位待传筛选
                  </button>
                )}
              </div>

              <QueueView
                queueKey={`${state.scopeIdentity}:${state.scopeGeneration}`}
                items={state.queueItems}
                offline={offline}
                sessionExpired={effectiveSessionExpired}
                lastSyncedAt={state.queueLastSyncedAt}
                filter={state.queueFilter}
                loading={state.queueLoading}
                error={state.queueError}
                onFilterChange={(nextFilter) =>
                  setState((prev) => ({ ...prev, queueFilter: nextFilter }))
                }
                onRetryItem={
                  !effectiveReadOnly && port?.retryQueueItem
                    ? (item: SyncQueueItem, slot?: QueueFileSlotStatus) =>
                        runQueueAction(
                          `retry:${item.id}:${slot?.localFileId ?? 'all'}`,
                          item.id,
                          true,
                          (signal) => port.retryQueueItem!(item, slot, signal),
                          slot
                            ? `已提交附件「${slot.name}」重试，并已刷新来源状态。`
                            : `已提交「${item.title}」重试，并已刷新同步状态。`,
                        )
                    : undefined
                }
                onRetryAllFailed={
                  !effectiveReadOnly && port?.retryAllFailed
                    ? (items: readonly SyncQueueItem[]) =>
                        runQueueAction(
                          'retry-all-failed',
                          undefined,
                          true,
                          (signal) => port.retryAllFailed!(items, signal),
                          `已批量提交 ${items.length} 条失败项重试。`,
                        )
                    : undefined
                }
                onCancelItem={
                  !effectiveReadOnly && port?.cancelQueueItem
                    ? (item: SyncQueueItem) =>
                        runQueueAction(
                          `cancel:${item.id}`,
                          item.id,
                          false,
                          (signal) => port.cancelQueueItem!(item, signal),
                          `已取消「${item.title}」同步并保留本机内容。`,
                        )
                    : undefined
                }
                onSwitchToExternal={
                  !effectiveReadOnly && port?.switchToExternal
                    ? (item: SyncQueueItem, slot?: QueueFileSlotStatus) =>
                        runQueueAction(
                          `external:${item.id}:${slot?.localFileId ?? 'all'}`,
                          item.id,
                          false,
                          (signal) => port.switchToExternal!(item, slot, signal),
                          `已将「${item.title}」转为仅登记外部位置。`,
                        )
                    : undefined
                }
                onDiscardLocalItem={
                  !effectiveReadOnly && port?.discardLocalItem
                    ? (item: SyncQueueItem) =>
                        runQueueAction(
                          `discard:${item.id}`,
                          item.id,
                          false,
                          (signal) => port.discardLocalItem!(item, signal),
                          `已丢弃本地未传项「${item.title}」。`,
                        )
                    : undefined
                }
                onOpenItem={(item) => {
                  if (!item.recordId) {
                    setState((prev) => ({
                      ...prev,
                      statusNotice: `条目「${item.title}」尚未生成云端记录 ID，已留在队列视图。`,
                    }))
                    return
                  }
                  const scrollTop = queuePanelRef.current?.scrollTop ?? 0
                  void openRecordDetail(item.recordId, {
                    subTab: item.saveState.state === 'conflict' ? 'revisions' : 'detail',
                    origin: {
                      from: 'queue',
                      filter: state.queueFilter,
                      focusedItemId: item.id,
                      scrollTop,
                    },
                  })
                }}
                onInspectConflict={(item) => {
                  if (!item.recordId) return
                  const scrollTop = queuePanelRef.current?.scrollTop ?? 0
                  void openRecordDetail(item.recordId, {
                    subTab: 'revisions',
                    origin: {
                      from: 'queue',
                      filter: state.queueFilter,
                      focusedItemId: item.id,
                      scrollTop,
                    },
                  })
                }}
                onOpenAccount={
                  onOpenAccount
                    ? () => {
                        const fn = onOpenAccountRef.current
                        if (fn) notifySafely(() => fn())
                      }
                    : undefined
                }
                onRefresh={async () => {
                  const reqEpoch = scopeEpochRef.current
                  const reqScope = lastScopeIdentityRef.current
                  await refreshQueue(reqEpoch, reqScope)
                  if (scopeEpochRef.current !== reqEpoch || lastScopeIdentityRef.current !== reqScope) {
                    return
                  }
                  if (!offline) {
                    await refreshSources(reqEpoch, reqScope)
                    const activeId = liveStateRef.current.activeRecord?.recordId
                    if (activeId) {
                      await syncActiveRecordFromPort(activeId, reqEpoch, reqScope)
                    }
                  }
                }}
              />
            </div>
          )}

          {/* SURFACE 3: MOBILE DETAIL EDITING, EVIDENCE & 409 CONFLICT (kept mounted once loaded to preserve edits!) */}
          {(state.activeSurface === 'detail' || state.activeRecord !== null) && (
            <div
              id={`${baseId}-panel-detail`}
              role="tabpanel"
              aria-labelledby={`${baseId}-tab-detail`}
              className={styles.panelBody}
              data-testid="mobile-history-panel-detail"
              hidden={state.activeSurface !== 'detail'}
            >
              <div className={styles.detailBar}>
                <button
                  type="button"
                  className={styles.actionBtn}
                  data-testid="mobile-detail-back-origin-btn"
                  onClick={() => leaveDetailToOrigin(false)}
                >
                  {state.originContext?.from === 'queue' ? '返回待传队列' : '返回原位置'}
                </button>
                <h2 className={styles.detailTitle} data-testid="mobile-detail-heading">
                  {state.activeRecord
                    ? `${extractDisplayCode(state.activeRecord) ?? state.activeRecord.recordId.slice(0, 8)} · v${state.activeRecord.version}`
                    : '未选择记录'}
                </h2>
              </div>

              {state.activeRecord && (
                <div
                  className={`${styles.consistencyCard} ${
                    consistencyReport.status === 'inconsistent'
                      ? styles.bannerDanger
                      : consistencyReport.status === 'pending_local'
                        ? styles.bannerWarn
                        : styles.bannerSuccess
                  }`}
                  role={consistencyReport.status === 'inconsistent' ? 'alert' : 'status'}
                  data-testid="mobile-detail-consistency-card"
                  data-consistency-status={consistencyReport.status}
                >
                  <div>
                    <strong>来源与附件状态核验：</strong>
                    <span>{consistencyReport.summaryText}</span>
                  </div>
                  <div className={styles.monoCode} data-testid="mobile-detail-record-id">
                    记录 ID：{state.activeRecord.recordId}
                  </div>
                  {consistencyReport.mismatchReasons.length > 0 && (
                    <ul className={styles.consistencyList}>
                      {consistencyReport.mismatchReasons.map((reason, i) => (
                        <li key={i}>{reason}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {state.activeRecord && (
                <div
                  className={styles.surfaceTabRow}
                  role="tablist"
                  aria-label="记录编辑、原件附件与冲突历史切换"
                >
                  {DETAIL_SUBTABS.map((sub, idx) => {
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
                        aria-controls={
                          sub.id === 'detail'
                            ? `${baseId}-subpanel-detail`
                            : `${baseId}-subpanel-revisions`
                        }
                        aria-selected={selected}
                        tabIndex={selected ? 0 : -1}
                        className={styles.surfaceTab}
                        data-testid={`mobile-detail-subtab-${sub.id}`}
                        onClick={() => {
                          suppressNextA12FocusRef.current = true
                          setState((prev) => ({ ...prev, detailSubTab: sub.id }))
                        }}
                        onKeyDown={(e) => handleDetailSubTabKeyDown(e, idx)}
                      >
                        {sub.id === 'revisions' && state.activeConflictA12
                          ? '三方冲突（待处理）'
                          : sub.label}
                      </button>
                    )
                  })}
                </div>
              )}

              {state.detailLocatorNotice && (
                <div
                  className={`${styles.banner} ${styles.bannerWarn}`}
                  role="status"
                  data-testid="mobile-detail-locator-notice"
                >
                  <span>{state.detailLocatorNotice}</span>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    onClick={() => setState((prev) => ({ ...prev, detailLocatorNotice: null }))}
                  >
                    收起提示
                  </button>
                </div>
              )}

              {state.activeRecord && detailRecordForA12 ? (
                <>
                  <div
                    id={`${baseId}-subpanel-detail`}
                    ref={detailEditorPanelRef}
                    role="tabpanel"
                    aria-labelledby={`${baseId}-subtab-detail`}
                    data-testid="mobile-detail-subpanel-editor"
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
                      readOnly={effectiveReadOnly}
                      onSaveRecord={handleDetailSaveRecord}
                      onSaveAsNewRecord={handleDetailSaveAsNew}
                      onReloadRecord={handleDetailReloadRecord}
                      onResolveVersionConflict={handleDetailResolveG05Conflict}
                      onResolveDispute={
                        onResolveDispute && state.activeRecord
                          ? async (res) => {
                              if (effectiveSessionExpired) {
                                throw Object.assign(new Error('SESSION_EXPIRED'), {
                                  code: 'SESSION_EXPIRED',
                                })
                              }
                              if (offline) {
                                throw Object.assign(new Error('NETWORK_INTERRUPTED'), {
                                  code: 'NETWORK_INTERRUPTED',
                                })
                              }
                              const fn = onResolveDisputeRef.current
                              if (!fn) return undefined
                              const reqEpoch = scopeEpochRef.current
                              const reqScope = lastScopeIdentityRef.current
                              try {
                                return await trackWrite(null, reqEpoch, async () =>
                                  fn(state.activeRecord!.recordId, res),
                                )
                              } catch (err) {
                                if (!isAbortError(err)) {
                                  reportError(err, reqEpoch, reqScope)
                                }
                                throw err
                              }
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
                    id={`${baseId}-subpanel-revisions`}
                    ref={detailRevisionsPanelRef}
                    role="tabpanel"
                    aria-labelledby={`${baseId}-subtab-${state.detailSubTab === 'revisions' ? 'revisions' : 'evidence'}`}
                    data-testid="mobile-detail-subpanel-revisions"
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
                        effectiveReadOnly ||
                        ((offline || !port?.patchRecord) && state.detailSubTab === 'evidence')
                      }
                      offline={offline}
                      saveState={saveState}
                      controllerRef={revisionsHandleRef}
                      onSourceRefCreated={
                        port?.patchRecord && !effectiveReadOnly && !offline
                          ? handleAttachSourceRefToActiveRecord
                          : undefined
                      }
                      onInspectPinnedRef={(ref) => {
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
                <div className={styles.emptyCard} data-testid="mobile-detail-empty-state">
                  请先从「历史查找」或「待传与同步」选择一条记录，或输入完整记录 ID 直达。
                </div>
              )}
            </div>
          )}

          <Dialog
            open={state.pendingDirtyAction !== null}
            onClose={() => {
              detailAbortRef.current?.abort()
              detailAbortRef.current = null
              detailSeqRef.current += 1
              setState((prev) => ({
                ...prev,
                pendingDirtyAction: null,
                detailLoading: false,
              }))
            }}
            title="当前记录有未保存修改或未处理冲突"
            description={
              state.pendingDirtyAction?.kind === 'switch_record'
                ? `直接切换到记录「${state.pendingDirtyAction.targetLabel}」将丢弃当前未保存内容或冲突草稿。`
                : `返回「${state.pendingDirtyAction?.targetLabel ?? '上一处'}」将放弃当前未保存修改。`
            }
            initialFocusRef={dirtyStayBtnRef}
            returnFocusTo={state.pendingDirtyAction?.triggerEl}
            getFallbackFocusTarget={() =>
              surfaceTabRefs.current.detail ?? surfaceTabRefs.current.history ?? null
            }
          >
            <div className={styles.dialogBody} data-testid="mobile-history-dirty-dialog">
              <div className={styles.dialogActions}>
                <button
                  ref={dirtyStayBtnRef}
                  type="button"
                  className={styles.primaryBtn}
                  data-testid="mobile-history-stay-btn"
                  onClick={() => {
                    detailAbortRef.current?.abort()
                    detailAbortRef.current = null
                    detailSeqRef.current += 1
                    setState((prev) => ({
                      ...prev,
                      pendingDirtyAction: null,
                      detailLoading: false,
                      activeSurface: 'detail',
                    }))
                  }}
                >
                  继续编辑
                </button>
                <button
                  type="button"
                  className={styles.actionBtn}
                  data-testid="mobile-history-discard-btn"
                  onClick={() => {
                    const pending = liveStateRef.current.pendingDirtyAction
                    const discardBaselineSignature = captureActiveDetailDraftSignature()
                    setState((prev) => ({ ...prev, pendingDirtyAction: null }))
                    if (!pending) return
                    if (pending.kind === 'switch_record') {
                      void openRecordDetail(pending.targetRecordId, {
                        ...pending.options,
                        forceDiscardDirty: true,
                        discardBaselineSignature,
                      })
                    } else {
                      leaveDetailToOrigin(true)
                    }
                  }}
                >
                  放弃修改并继续
                </button>
              </div>
            </div>
          </Dialog>
        </div>
      )}
    </MobileNavigationShell>
  )
}
