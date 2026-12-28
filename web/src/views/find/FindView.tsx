import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { useFindConditions } from './FindConditions.tsx'
import {
  BackIcon,
  CloseIcon,
  Dialog,
  SaveStatus,
  SearchIcon,
} from '../../ui/index.ts'
import {
  areFindFiltersEqual,
  buildFindIdentity,
  classifyFindChipsForNewRecordPreview,
  clearAllFilters,
  cloneFindFilters,
  cloneFindSmartViewSaveCommand,
  createReturnStateSnapshot,
  deriveActiveFilterChips,
  findForbiddenUnicode,
  formatAvailabilityLabel,
  formatExcludedFromMeasuredReason,
  formatFindExecution,
  formatFindFiling,
  formatFindItemKind,
  formatFindOccurred,
  formatFindValueStatus,
  formatMatchKindLabel,
  hasActiveFilters,
  hasAutoParsedFilters,
  isExactOrFilenameMatch,
  isImeProtectedKeyEvent,
  isUntranscribedImageItem,
  mapFindError,
  normalizeScrollTop,
  partitionMeasuredFilterItems,
  removeAutoParsedFilters,
  removeFilterChip,
  resolveRestoredSelectionId,
  sortAndGroupFindItems,
  toggleQuickFilter,
  validateFindQuery,
  validateFindSmartViewReceipt,
  validateSafePreviewUrl,
  validateSmartViewLabel,
  type FindQueryValidationError,
} from './find-state.ts'
import type {
  FindFilterChip,
  FindFilters,
  FindMode,
  FindResultItem,
  FindSearchRequest,
  FindSmartViewSaveCommand,
  FindValueStatus,
  FindViewProps,
  FindViewReturnState,
} from './types.ts'
import { StructuredEntry } from './StructuredSlot.tsx'
import styles from './find.module.css'

const NARROW_VIEWPORT_QUERY = '(max-width: 767.98px)'

function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false
    }
    return window.matchMedia(NARROW_VIEWPORT_QUERY).matches
  })

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return
    }
    const mql = window.matchMedia(NARROW_VIEWPORT_QUERY)
    const update = () => {
      setNarrow(mql.matches)
    }
    update()
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', update)
      return () => mql.removeEventListener('change', update)
    }
    mql.addListener(update)
    return () => mql.removeListener(update)
  }, [])

  return narrow
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName.toLowerCase()
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
  if (target.isContentEditable) return true
  return false
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function getSafeMatchReason(matchReason: string | undefined): string | null {
  if (!matchReason) return null
  if (findForbiddenUnicode(matchReason) !== null) return null
  const trimmed = matchReason.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isElementFocusableAndVisible(
  el: HTMLElement | null | undefined,
): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') {
    return false
  }
  const hasComputedStyle =
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function'
  let cur: HTMLElement | null = el
  while (cur) {
    if (cur.hasAttribute('hidden')) return false
    if (hasComputedStyle) {
      const style = window.getComputedStyle(cur)
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false
      }
    }
    cur = cur.parentElement
  }
  return true
}

function matchBadgeClass(item: FindResultItem): string {
  if (isExactOrFilenameMatch(item.matchKind)) return styles.badgeExact ?? ''
  if (item.matchKind === 'thumbnail_visual' || item.matchKind === 'unfiled_raw') {
    return styles.badgeAmber ?? ''
  }
  if (item.matchKind === 'related') return styles.badgeInfo ?? ''
  return styles.badgePrimary ?? ''
}

function availabilityBadgeClass(item: FindResultItem): string {
  switch (item.availability) {
    case 'external':
      return styles.badgeInfo ?? ''
    case 'missing':
      return styles.badgeDanger ?? ''
    case 'untranscribed_image':
      return styles.badgeAmber ?? ''
    case 'managed':
      return styles.badgePrimary ?? ''
    case undefined:
      return styles.badgeMuted ?? ''
  }
}

function valueStatusBadgeClass(status: FindValueStatus): string {
  switch (status) {
    case 'confirmed':
      return styles.badgeConfirmed ?? styles.badgePrimary ?? ''
    case 'planned':
      return styles.badgeAmber ?? ''
    case 'disputed':
      return styles.badgeDanger ?? ''
    case 'pending':
      return styles.badgeInfo ?? ''
    case 'raw_text_only':
      return styles.badgeMuted ?? ''
  }
}

export function FindView({
  findKey,
  query,
  mode = 'smart',
  filters,
  items,
  distinctRunCount,
  asOf,
  scope,
  scopeLabel,
  nextCursor,
  loading = false,
  loadingMore = false,
  offline = false,
  error,
  selectedId,
  returnState,
  saveState,
  saveDetail,
  readOnly = false,
  heading = '全局查找',
  showMeasuredOnlyFilter = false,
  showFindConditions = false,
  showSmartViewActions = false,
  existingSmartViewIds,
  onSearch,
  onLoadMore,
  onOpenItem,
  onInspectSource,
  onFilterChange,
  onSaveReturnState,
  onSaveSmartView,
  onOpenNewRecord,
  onSelectItem,
  onRetrySync,
  onInspectConflict,
}: FindViewProps) {
  const findIdentity = buildFindIdentity(findKey)
  const isNarrow = useIsNarrowViewport()

  const [trackedIdentity, setTrackedIdentity] = useState(findIdentity)
  const [trackedQueryProp, setTrackedQueryProp] = useState(query)
  const [trackedModeProp, setTrackedModeProp] = useState<FindMode>(mode)
  const [trackedReturnState, setTrackedReturnState] = useState<
    FindViewReturnState | null | undefined
  >(returnState)

  const [draftQuery, setDraftQuery] = useState<string>(
    () => returnState?.query ?? query,
  )
  const [activeMode, setActiveMode] = useState<FindMode>(
    () => returnState?.mode ?? mode,
  )
  const [queryValidationError, setQueryValidationError] =
    useState<FindQueryValidationError | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [pendingSearch, setPendingSearch] = useState(false)
  const [pendingLoadMore, setPendingLoadMore] = useState(false)
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(() =>
    resolveRestoredSelectionId(selectedId, returnState),
  )
  const [mobilePane, setMobilePane] = useState<'list' | 'detail'>('list')
  const [lightboxItemId, setLightboxItemId] = useState<string | null>(null)
  const [lightboxReturnFocusEl, setLightboxReturnFocusEl] =
    useState<HTMLElement | null>(null)
  const [listReturnSeq, setListReturnSeq] = useState(0)
  const [restoreScrollSeq, setRestoreScrollSeq] = useState(() =>
    returnState ? 1 : 0,
  )
  const [pendingChipFocus, setPendingChipFocus] = useState<{
    nextChipId: string | null
    seq: number
  } | null>(null)
  const [announcement, setAnnouncement] = useState<{ text: string, seq: number }>({
    text: '',
    seq: 0,
  })
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [saveDialogBaseline, setSaveDialogBaseline] = useState<{
    query: string
    mode: FindMode
    filters: FindFilters
  } | null>(null)
  const [smartViewLabel, setSmartViewLabel] = useState('')
  const [smartViewPinToHome, setSmartViewPinToHome] = useState(false)
  const [smartViewFieldError, setSmartViewFieldError] = useState<string | null>(
    null,
  )
  const [smartViewSubmitError, setSmartViewSubmitError] = useState<string | null>(
    null,
  )
  const [smartViewSubmitting, setSmartViewSubmitting] = useState(false)
  const [savedSmartViewNotice, setSavedSmartViewNotice] = useState<string | null>(
    null,
  )

  // Strictly mirrored inside effects / event handlers — zero render-phase ref writes.
  const activeIdentityRef = useRef(findIdentity)
  const scopeEpochRef = useRef(0)
  const searchOpSeqRef = useRef(0)
  const loadMoreOpSeqRef = useRef(0)
  const saveSmartViewOpSeqRef = useRef(0)
  const pendingSearchRef = useRef(false)
  const pendingLoadMoreRef = useRef(false)
  const saveSmartViewSubmittingRef = useRef(false)
  const mountedRef = useRef(true)
  const imeComposingRef = useRef(false)
  const lastCompositionEndAtRef = useRef<number | null>(null)
  const saveDialogImeComposingRef = useRef(false)
  const saveDialogLastCompositionEndAtRef = useRef<number | null>(null)
  const savedScrollTopRef = useRef<number>(
    normalizeScrollTop(returnState?.scrollTop),
  )
  const appliedRestoreSeqRef = useRef(0)
  const appliedListReturnSeqRef = useRef(0)

  const searchInputRef = useRef<HTMLInputElement>(null)
  const resultsScrollRef = useRef<HTMLDivElement>(null)
  const detailHeadingRef = useRef<HTMLHeadingElement>(null)
  const clearFiltersBtnRef = useRef<HTMLButtonElement>(null)
  const lightboxCloseBtnRef = useRef<HTMLButtonElement>(null)
  const saveSmartViewTriggerRef = useRef<HTMLButtonElement>(null)
  const smartViewLabelInputRef = useRef<HTMLInputElement>(null)
  const resultBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const chipBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const headingId = useId()
  const searchInputId = useId()
  const searchHintId = useId()
  const searchErrorId = useId()
  const saveSmartViewHintId = useId()
  const smartViewLabelId = useId()
  const smartViewLabelHintId = useId()
  const smartViewLabelErrorId = useId()
  const smartViewPinId = useId()

  // Synchronous render-phase reset on findKey switch (StrictMode-pure: state updates only).
  if (trackedIdentity !== findIdentity) {
    setTrackedIdentity(findIdentity)
    setTrackedQueryProp(query)
    setTrackedModeProp(mode)
    setTrackedReturnState(returnState)
    setDraftQuery(returnState?.query ?? query)
    setActiveMode(returnState?.mode ?? mode)
    setQueryValidationError(null)
    setLocalError(null)
    setPendingSearch(false)
    setPendingLoadMore(false)
    setInternalSelectedId(resolveRestoredSelectionId(selectedId, returnState))
    setMobilePane('list')
    setLightboxItemId(null)
    setLightboxReturnFocusEl(null)
    setListReturnSeq(0)
    setPendingChipFocus(null)
    setAnnouncement({ text: '', seq: 0 })
    setRestoreScrollSeq(returnState ? 1 : 0)
    setSaveDialogOpen(false)
    setSaveDialogBaseline(null)
    setSmartViewLabel('')
    setSmartViewPinToHome(false)
    setSmartViewFieldError(null)
    setSmartViewSubmitError(null)
    setSmartViewSubmitting(false)
    setSavedSmartViewNotice(null)
  } else {
    if (trackedQueryProp !== query) {
      setTrackedQueryProp(query)
      setDraftQuery(query)
      setQueryValidationError(null)
    }
    if (trackedModeProp !== mode) {
      setTrackedModeProp(mode)
      setActiveMode(mode)
    }
    if (trackedReturnState !== returnState) {
      setTrackedReturnState(returnState)
      if (returnState) {
        setDraftQuery(returnState.query)
        setQueryValidationError(null)
        if (returnState.mode !== undefined) {
          setActiveMode(returnState.mode)
        }
        if (selectedId === undefined) {
          setInternalSelectedId(
            returnState.activeResultId ?? returnState.selectedId ?? null,
          )
        }
        setRestoreScrollSeq((prev) => prev + 1)
      }
    }
  }

  const effectiveFilters: FindFilters = useMemo(
    () => filters ?? returnState?.filters ?? {},
    [filters, returnState],
  )

  const activeChips = useMemo(
    () => deriveActiveFilterChips(effectiveFilters),
    [effectiveFilters],
  )

  const explainedChips = useMemo(
    () =>
      activeChips.filter((chip) => {
        if (typeof chip.explanation !== 'string') return false
        if (findForbiddenUnicode(chip.explanation) !== null) return false
        return chip.explanation.trim().length > 0
      }),
    [activeChips],
  )

  const saveDialogChips = useMemo(
    () =>
      saveDialogBaseline
        ? deriveActiveFilterChips(saveDialogBaseline.filters)
        : activeChips,
    [saveDialogBaseline, activeChips],
  )

  const smartViewChipClassification = useMemo(
    () =>
      classifyFindChipsForNewRecordPreview(
        saveDialogBaseline ? saveDialogBaseline.filters : effectiveFilters,
      ),
    [saveDialogBaseline, effectiveFilters],
  )

  const saveDialogStaleReason = useMemo(() => {
    if (!saveDialogOpen || !saveDialogBaseline) return null
    const changedParts: string[] = []
    if (saveDialogBaseline.query !== draftQuery) {
      changedParts.push('搜索词')
    }
    if (saveDialogBaseline.mode !== activeMode) {
      changedParts.push('检索模式')
    }
    if (!areFindFiltersEqual(saveDialogBaseline.filters, effectiveFilters)) {
      changedParts.push('筛选条件')
    }
    if (changedParts.length === 0) return null
    return `当前${changedParts.join('、')}在打开保存对话框后已发生变化，为避免保存过期条件，请关闭并重新打开对话框确认最新条件后再保存。`
  }, [saveDialogOpen, saveDialogBaseline, draftQuery, activeMode, effectiveFilters])

  const { visible: visibleItems, excludedNonMeasured } = useMemo(
    () => partitionMeasuredFilterItems(items, effectiveFilters.measuredOnly),
    [items, effectiveFilters.measuredOnly],
  )

  const { sorted: sortedItems, groups } = useMemo(
    () => sortAndGroupFindItems(visibleItems),
    [visibleItems],
  )

  const effectiveSelectedId =
    selectedId !== undefined ? selectedId : internalSelectedId

  const selectedItem = useMemo(() => {
    if (!effectiveSelectedId) return null
    return sortedItems.find((item) => item.id === effectiveSelectedId) ?? null
  }, [effectiveSelectedId, sortedItems])

  const lightboxItem = useMemo(() => {
    if (!lightboxItemId) return null
    return sortedItems.find((item) => item.id === lightboxItemId) ?? null
  }, [lightboxItemId, sortedItems])

  // Clear stale lightbox when item disappears from current result set.
  if (lightboxItemId !== null && lightboxItem === null) {
    setLightboxItemId(null)
  }

  // Synchronize refs on findKey identity switch.
  useLayoutEffect(() => {
    if (activeIdentityRef.current !== findIdentity) {
      activeIdentityRef.current = findIdentity
      scopeEpochRef.current += 1
      searchOpSeqRef.current += 1
      loadMoreOpSeqRef.current += 1
      saveSmartViewOpSeqRef.current += 1
      pendingSearchRef.current = false
      pendingLoadMoreRef.current = false
      saveSmartViewSubmittingRef.current = false
      imeComposingRef.current = false
      lastCompositionEndAtRef.current = null
      saveDialogImeComposingRef.current = false
      saveDialogLastCompositionEndAtRef.current = null
      savedScrollTopRef.current = normalizeScrollTop(returnState?.scrollTop)
      appliedRestoreSeqRef.current = 0
      appliedListReturnSeqRef.current = 0
      if (resultsScrollRef.current) {
        resultsScrollRef.current.scrollTop = savedScrollTopRef.current
      }
    }
  }, [findIdentity, returnState])

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scopeEpochRef.current += 1
      searchOpSeqRef.current += 1
      loadMoreOpSeqRef.current += 1
      saveSmartViewOpSeqRef.current += 1
      pendingSearchRef.current = false
      pendingLoadMoreRef.current = false
      saveSmartViewSubmittingRef.current = false
    }
  }, [])

  // Restore scroll position & selection focus once per returnState restoration.
  useLayoutEffect(() => {
    if (
      restoreScrollSeq === 0 ||
      !returnState ||
      appliedRestoreSeqRef.current === restoreScrollSeq
    ) {
      return
    }
    const targetScroll = normalizeScrollTop(returnState.scrollTop)
    savedScrollTopRef.current = targetScroll
    if (!resultsScrollRef.current) {
      return
    }
    resultsScrollRef.current.scrollTop = targetScroll
    const targetId = returnState.activeResultId ?? returnState.selectedId ?? null
    if (targetId && sortedItems.length === 0) {
      return
    }
    appliedRestoreSeqRef.current = restoreScrollSeq
    if (targetId) {
      const btn = resultBtnRefs.current.get(targetId)
      const activeEl =
        typeof document !== 'undefined' ? document.activeElement : null
      if (
        btn &&
        btn.isConnected &&
        (activeEl === null ||
          activeEl === document.body ||
          resultsScrollRef.current.contains(activeEl))
      ) {
        btn.focus()
      }
    }
  }, [restoreScrollSeq, returnState, sortedItems, loading])

  // Restore scroll position & focus back to the selected result when returning from detail preview.
  useLayoutEffect(() => {
    if (
      listReturnSeq === 0 ||
      mobilePane !== 'list' ||
      appliedListReturnSeqRef.current === listReturnSeq
    ) {
      return
    }
    appliedListReturnSeqRef.current = listReturnSeq
    if (resultsScrollRef.current) {
      resultsScrollRef.current.scrollTop = savedScrollTopRef.current
    }
    const targetBtn = effectiveSelectedId
      ? resultBtnRefs.current.get(effectiveSelectedId)
      : null
    if (targetBtn && targetBtn.isConnected) {
      targetBtn.focus()
    } else if (sortedItems.length > 0) {
      const firstItem = sortedItems[0]
      const firstBtn = firstItem ? resultBtnRefs.current.get(firstItem.id) : null
      if (firstBtn && firstBtn.isConnected) {
        firstBtn.focus()
      } else {
        searchInputRef.current?.focus()
      }
    } else {
      searchInputRef.current?.focus()
    }
  }, [listReturnSeq, mobilePane, effectiveSelectedId, sortedItems])

  // Move focus to preview heading when entering mobile detail pane.
  useLayoutEffect(() => {
    if (isNarrow && mobilePane === 'detail' && selectedItem) {
      detailHeadingRef.current?.focus()
    }
  }, [isNarrow, mobilePane, selectedItem])

  // Restore focus cleanly after removing a filter chip (wait until async busy lock clears so focusable buttons are enabled).
  const isBusyForChipFocus = loading || pendingSearch
  useLayoutEffect(() => {
    if (!pendingChipFocus || isBusyForChipFocus) return
    const nextBtn = pendingChipFocus.nextChipId
      ? chipBtnRefs.current.get(pendingChipFocus.nextChipId)
      : null
    if (isElementFocusableAndVisible(nextBtn)) {
      nextBtn.focus()
    } else if (isElementFocusableAndVisible(clearFiltersBtnRef.current)) {
      clearFiltersBtnRef.current.focus()
    } else if (isElementFocusableAndVisible(searchInputRef.current)) {
      searchInputRef.current.focus()
    }
    setPendingChipFocus(null)
  }, [pendingChipFocus, activeChips, isBusyForChipFocus])

  // Global `/` shortcut to focus the search input when not typing in another field.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.key !== '/' ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      ) {
        return
      }
      if (
        isEditableElement(event.target) ||
        isEditableElement(document.activeElement)
      ) {
        return
      }
      if (document.querySelector('dialog[open]')) {
        return
      }
      const input = searchInputRef.current
      if (!input || !input.isConnected || input.disabled) return
      event.preventDefault()
      input.focus()
    }
    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown)
    }
  }, [])

  const mappedPropError = useMemo(() => {
    if (error === null || error === undefined) return null
    return mapFindError(error).message
  }, [error])

  const activeErrorMessage = localError ?? mappedPropError
  const hasSearchPort = typeof onSearch === 'function' && !readOnly
  const conditions = useFindConditions(showFindConditions && hasSearchPort, findIdentity, effectiveFilters, activeMode)
  const hasFilterPort =
    (typeof onFilterChange === 'function' || typeof onSearch === 'function') &&
    !readOnly && !conditions.dirty
  const hasLoadMorePort = typeof onLoadMore === 'function' && !readOnly
  const showMeasuredOnlyToggle =
    showMeasuredOnlyFilter === true || effectiveFilters.measuredOnly !== undefined
  const showSaveSmartViewControl =
    Boolean(onSaveSmartView) || showSmartViewActions === true
  const canSaveSmartView = typeof onSaveSmartView === 'function' && !readOnly && !conditions.dirty
  const showDistinctRuns =
    typeof distinctRunCount === 'number' &&
    Number.isSafeInteger(distinctRunCount) &&
    distinctRunCount >= 0
  const hasAutoChips = hasAutoParsedFilters(effectiveFilters)
  const anyFiltersActive = hasActiveFilters(effectiveFilters)
  const effectiveScopeText =
    (scopeLabel && scopeLabel.trim().length > 0
      ? scopeLabel.trim()
      : scope && scope.trim().length > 0
        ? scope.trim()
        : null) ?? '当前私有空间'

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function getCurrentScrollTop(): number {
    if (resultsScrollRef.current) {
      return normalizeScrollTop(resultsScrollRef.current.scrollTop)
    }
    return savedScrollTopRef.current
  }

  function captureReturnState(activeId: string | null): FindViewReturnState {
    const scrollTop = getCurrentScrollTop()
    savedScrollTopRef.current = scrollTop
    return createReturnStateSnapshot({
      query: draftQuery,
      mode: activeMode,
      filters: effectiveFilters,
      activeResultId: activeId,
      scrollTop,
    })
  }

  function executeSearch(
    nextQuery: string,
    nextFilters: FindFilters,
    nextMode: FindMode,
    successAnnouncement = '已完成查找更新',
  ): Promise<void> | void {
    const validation = validateFindQuery(nextQuery)
    if (!validation.ok) {
      setQueryValidationError(validation.error)
      setLocalError(null)
      searchInputRef.current?.focus()
      return
    }

    setQueryValidationError(null)
    if (!hasSearchPort || !onSearch) return

    const epochAtStart = scopeEpochRef.current
    const identityAtStart = activeIdentityRef.current
    const opSeq = ++searchOpSeqRef.current
    appliedRestoreSeqRef.current = restoreScrollSeq
    // Cancel any in-flight pagination from a previous search query.
    loadMoreOpSeqRef.current += 1
    pendingLoadMoreRef.current = false
    setPendingLoadMore(false)
    setLocalError(null)

    const request: FindSearchRequest = {
      query: validation.query,
      filters: nextFilters,
      mode: nextMode,
    }

    let result: Promise<void> | void
    try {
      result = onSearch(request)
    } catch (caught) {
      if (
        mountedRef.current &&
        activeIdentityRef.current === identityAtStart &&
        scopeEpochRef.current === epochAtStart &&
        searchOpSeqRef.current === opSeq
      ) {
        pendingSearchRef.current = false
        setPendingSearch(false)
        setLocalError(mapFindError(caught).message)
      }
      return
    }

    if (!isPromiseLike(result)) {
      if (
        mountedRef.current &&
        activeIdentityRef.current === identityAtStart &&
        scopeEpochRef.current === epochAtStart &&
        searchOpSeqRef.current === opSeq
      ) {
        pendingSearchRef.current = false
        setPendingSearch(false)
        announce(successAnnouncement)
      }
      return
    }

    pendingSearchRef.current = true
    setPendingSearch(true)

    return Promise.resolve(result)
      .then(() => {
        if (
          !mountedRef.current ||
          activeIdentityRef.current !== identityAtStart ||
          scopeEpochRef.current !== epochAtStart ||
          searchOpSeqRef.current !== opSeq
        ) {
          return
        }
        announce(successAnnouncement)
      })
      .catch((caught: unknown) => {
        if (
          !mountedRef.current ||
          activeIdentityRef.current !== identityAtStart ||
          scopeEpochRef.current !== epochAtStart ||
          searchOpSeqRef.current !== opSeq
        ) {
          return
        }
        setLocalError(mapFindError(caught).message)
      })
      .finally(() => {
        if (
          mountedRef.current &&
          activeIdentityRef.current === identityAtStart &&
          scopeEpochRef.current === epochAtStart &&
          searchOpSeqRef.current === opSeq
        ) {
          pendingSearchRef.current = false
          setPendingSearch(false)
        }
      })
  }

  function applyFilterUpdate(
    nextFilters: FindFilters,
    nextMode: FindMode,
    announceText: string,
    forceSearch?: boolean,
  ): Promise<void> | void {
    if (!hasFilterPort) return
    setActiveMode(nextMode)
    setLocalError(null)

    if (onFilterChange) {
      const epochAtStart = scopeEpochRef.current
      const identityAtStart = activeIdentityRef.current
      const opSeq = ++searchOpSeqRef.current
      appliedRestoreSeqRef.current = restoreScrollSeq
      loadMoreOpSeqRef.current += 1
      pendingLoadMoreRef.current = false
      setPendingLoadMore(false)

      let result: Promise<void> | void
      try {
        result = onFilterChange(nextFilters, nextMode)
      } catch (caught) {
        if (
          mountedRef.current &&
          activeIdentityRef.current === identityAtStart &&
          scopeEpochRef.current === epochAtStart &&
          searchOpSeqRef.current === opSeq
        ) {
          pendingSearchRef.current = false
          setPendingSearch(false)
          setLocalError(mapFindError(caught).message)
        }
        return
      }

      if (!isPromiseLike(result)) {
        if (
          mountedRef.current &&
          activeIdentityRef.current === identityAtStart &&
          scopeEpochRef.current === epochAtStart &&
          searchOpSeqRef.current === opSeq
        ) {
          pendingSearchRef.current = false
          setPendingSearch(false)
          if (forceSearch && onSearch) {
            return executeSearch(draftQuery, nextFilters, nextMode, announceText)
          }
          announce(announceText)
        }
        return
      }

      pendingSearchRef.current = true
      setPendingSearch(true)

      return Promise.resolve(result)
        .then(() => {
          if (
            !mountedRef.current ||
            activeIdentityRef.current !== identityAtStart ||
            scopeEpochRef.current !== epochAtStart ||
            searchOpSeqRef.current !== opSeq
          ) {
            return
          }
          pendingSearchRef.current = false
          setPendingSearch(false)
          if (forceSearch && onSearch) {
            return executeSearch(draftQuery, nextFilters, nextMode, announceText)
          }
          announce(announceText)
        })
        .catch((caught: unknown) => {
          if (
            !mountedRef.current ||
            activeIdentityRef.current !== identityAtStart ||
            scopeEpochRef.current !== epochAtStart ||
            searchOpSeqRef.current !== opSeq
          ) {
            return
          }
          pendingSearchRef.current = false
          setPendingSearch(false)
          setLocalError(mapFindError(caught).message)
        })
    }

    if (onSearch) {
      return executeSearch(draftQuery, nextFilters, nextMode, announceText)
    }
  }

  function handleLoadMoreClick(): Promise<void> | void {
    if (
      !nextCursor ||
      !hasLoadMorePort ||
      !onLoadMore ||
      loadingMore ||
      pendingLoadMoreRef.current ||
      pendingSearchRef.current
    ) {
      return
    }

    const epochAtStart = scopeEpochRef.current
    const identityAtStart = activeIdentityRef.current
    const searchSeqAtStart = searchOpSeqRef.current
    const loadSeq = ++loadMoreOpSeqRef.current

    setLocalError(null)

    const request: FindSearchRequest = {
      query,
      filters: effectiveFilters,
      mode: activeMode,
      cursor: nextCursor,
    }

    let result: Promise<void> | void
    try {
      result = onLoadMore(nextCursor, request)
    } catch (caught) {
      if (
        mountedRef.current &&
        activeIdentityRef.current === identityAtStart &&
        scopeEpochRef.current === epochAtStart &&
        searchOpSeqRef.current === searchSeqAtStart &&
        loadMoreOpSeqRef.current === loadSeq
      ) {
        setLocalError(mapFindError(caught).message)
      }
      return
    }

    if (!isPromiseLike(result)) {
      if (
        mountedRef.current &&
        activeIdentityRef.current === identityAtStart &&
        scopeEpochRef.current === epochAtStart &&
        searchOpSeqRef.current === searchSeqAtStart &&
        loadMoreOpSeqRef.current === loadSeq
      ) {
        announce('已加载更多查找结果')
      }
      return
    }

    pendingLoadMoreRef.current = true
    setPendingLoadMore(true)

    return Promise.resolve(result)
      .then(() => {
        if (
          !mountedRef.current ||
          activeIdentityRef.current !== identityAtStart ||
          scopeEpochRef.current !== epochAtStart ||
          searchOpSeqRef.current !== searchSeqAtStart ||
          loadMoreOpSeqRef.current !== loadSeq
        ) {
          return
        }
        announce('已加载更多查找结果')
      })
      .catch((caught: unknown) => {
        if (
          !mountedRef.current ||
          activeIdentityRef.current !== identityAtStart ||
          scopeEpochRef.current !== epochAtStart ||
          searchOpSeqRef.current !== searchSeqAtStart ||
          loadMoreOpSeqRef.current !== loadSeq
        ) {
          return
        }
        setLocalError(mapFindError(caught).message)
      })
      .finally(() => {
        if (
          mountedRef.current &&
          activeIdentityRef.current === identityAtStart &&
          scopeEpochRef.current === epochAtStart &&
          searchOpSeqRef.current === searchSeqAtStart &&
          loadMoreOpSeqRef.current === loadSeq
        ) {
          pendingLoadMoreRef.current = false
          setPendingLoadMore(false)
        }
      })
  }

  function handleCompositionStart() {
    imeComposingRef.current = true
  }

  function handleCompositionEnd(event: CompositionEvent<HTMLInputElement>) {
    imeComposingRef.current = false
    lastCompositionEndAtRef.current = event.nativeEvent.timeStamp
  }

  function handleSearchInputBlur() {
    imeComposingRef.current = false
  }

  function handleSearchInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return
    event.preventDefault()
    const native = event.nativeEvent
    if (
      isImeProtectedKeyEvent(
        {
          key: event.key,
          isComposing: Boolean(native.isComposing || imeComposingRef.current),
          keyCode: native.keyCode,
          timeStamp: native.timeStamp,
        },
        lastCompositionEndAtRef.current,
      )
    ) {
      return
    }
    submitCriteria()
  }

  function handleSearchFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    submitCriteria()
  }

  function submitCriteria() {
    if (conditions.problem) return
    void executeSearch(draftQuery, conditions.filters, conditions.mode)
  }

  function handleClearQuery() {
    if (loading || pendingSearchRef.current) return
    setDraftQuery('')
    setQueryValidationError(null)
    setLocalError(null)
    searchInputRef.current?.focus()
    if (query.length > 0 && hasSearchPort && !conditions.dirty) {
      void executeSearch('', effectiveFilters, activeMode)
    }
  }

  function handleRemoveChip(chip: FindFilterChip, index: number) {
    if (!hasFilterPort) return
    const nextFilters = removeFilterChip(effectiveFilters, chip.id)
    const remainingChips = deriveActiveFilterChips(nextFilters)
    const nextChip =
      remainingChips[index] ?? remainingChips[index - 1] ?? null
    setPendingChipFocus({
      nextChipId: nextChip ? nextChip.id : null,
      seq: index + 1,
    })
    void applyFilterUpdate(
      nextFilters,
      activeMode,
      `已移除筛选条件：${chip.label}`,
    )
  }

  function handleSwitchToLiteral() {
    if (!hasFilterPort) return
    const nextFilters = removeAutoParsedFilters(effectiveFilters)
    void applyFilterUpdate(
      nextFilters,
      'literal',
      '已切换为按原话检索',
      true,
    )
  }

  function handleRestoreSmartMode() {
    if (!hasFilterPort) return
    void applyFilterUpdate(
      effectiveFilters,
      'smart',
      '已恢复智能识别模式',
      true,
    )
  }

  function handleClearAllFilters() {
    if (!hasFilterPort) return
    const nextFilters = clearAllFilters()
    searchInputRef.current?.focus()
    void applyFilterUpdate(nextFilters, activeMode, '已清除全部筛选条件')
  }

  function handleToggleQuickFilter(
    key: 'unfiledOnly' | 'untranscribedImagesOnly' | 'measuredOnly',
  ) {
    if (!hasFilterPort) return
    const nextFilters = toggleQuickFilter(effectiveFilters, key)
    const enabled = Boolean(nextFilters[key])
    const label =
      key === 'unfiledOnly'
        ? '未整理原件'
        : key === 'untranscribedImagesOnly'
          ? '无转写图片'
          : '仅已确认实测'
    void applyFilterUpdate(
      nextFilters,
      activeMode,
      enabled ? `已启用筛选：${label}` : `已取消筛选：${label}`,
    )
  }

  function handleViewAllLiteralHits() {
    if (!hasFilterPort) return
    const withoutAuto = removeAutoParsedFilters(effectiveFilters)
    const nextFilters = removeFilterChip(withoutAuto, 'filter:measured_only')
    if (nextFilters.chips) {
      const remaining = nextFilters.chips.filter(
        (chip) => chip.kind !== 'measured_only',
      )
      if (remaining.length > 0) {
        nextFilters.chips = remaining
      } else {
        delete nextFilters.chips
      }
    }
    void applyFilterUpdate(
      nextFilters,
      'literal',
      '已切换为按原文查看全部命中',
      true,
    )
  }

  function handleOpenSaveSmartViewDialog() {
    if (!canSaveSmartView) return
    setSaveDialogBaseline({
      query: draftQuery,
      mode: activeMode,
      filters: cloneFindFilters(effectiveFilters),
    })
    setSmartViewLabel('')
    setSmartViewPinToHome(false)
    setSmartViewFieldError(null)
    setSmartViewSubmitError(null)
    setSavedSmartViewNotice(null)
    saveDialogImeComposingRef.current = false
    saveDialogLastCompositionEndAtRef.current = null
    setSaveDialogOpen(true)
  }

  function handleCloseSaveSmartViewDialog() {
    if (saveSmartViewSubmittingRef.current) return
    saveDialogImeComposingRef.current = false
    saveDialogLastCompositionEndAtRef.current = null
    setSaveDialogOpen(false)
    setSaveDialogBaseline(null)
    setSmartViewFieldError(null)
    setSmartViewSubmitError(null)
  }

  function handleSmartViewCompositionStart() {
    saveDialogImeComposingRef.current = true
  }

  function handleSmartViewCompositionEnd(
    event: CompositionEvent<HTMLInputElement>,
  ) {
    saveDialogImeComposingRef.current = false
    saveDialogLastCompositionEndAtRef.current = event.nativeEvent.timeStamp
  }

  function handleSmartViewLabelBlur() {
    saveDialogImeComposingRef.current = false
  }

  function handleSmartViewLabelKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return
    event.preventDefault()
    const native = event.nativeEvent
    if (
      isImeProtectedKeyEvent(
        {
          key: event.key,
          isComposing: Boolean(
            native.isComposing || saveDialogImeComposingRef.current,
          ),
          keyCode: native.keyCode,
          timeStamp: native.timeStamp,
        },
        saveDialogLastCompositionEndAtRef.current,
      )
    ) {
      return
    }
    void submitSaveSmartView()
  }

  function handleSaveSmartViewSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submitSaveSmartView()
  }

  function submitSaveSmartView(): Promise<void> | void {
    if (!canSaveSmartView || !onSaveSmartView || saveSmartViewSubmittingRef.current) {
      return
    }

    if (saveDialogStaleReason !== null) {
      setSmartViewSubmitError(saveDialogStaleReason)
      return
    }

    const baselineQuery = saveDialogBaseline ? saveDialogBaseline.query : draftQuery
    const baselineMode = saveDialogBaseline ? saveDialogBaseline.mode : activeMode
    const baselineFilters = saveDialogBaseline
      ? saveDialogBaseline.filters
      : effectiveFilters

    const labelValidation = validateSmartViewLabel(smartViewLabel)
    if (!labelValidation.ok) {
      setSmartViewFieldError(labelValidation.message)
      setSmartViewSubmitError(null)
      smartViewLabelInputRef.current?.focus()
      return
    }

    const queryValidation = validateFindQuery(baselineQuery)
    if (!queryValidation.ok) {
      setSmartViewFieldError(null)
      setSmartViewSubmitError(queryValidation.error.message)
      return
    }

    setSmartViewFieldError(null)
    setSmartViewSubmitError(null)

    const expectedCmd: FindSmartViewSaveCommand = {
      label: labelValidation.label,
      query: queryValidation.query,
      mode: baselineMode,
      filters: cloneFindFilters(baselineFilters),
      pinToHome: smartViewPinToHome,
    }
    const existingIdsSnapshot = existingSmartViewIds
      ? [...existingSmartViewIds]
      : undefined

    const epochAtStart = scopeEpochRef.current
    const identityAtStart = activeIdentityRef.current
    const opSeq = ++saveSmartViewOpSeqRef.current

    saveSmartViewSubmittingRef.current = true
    setSmartViewSubmitting(true)

    let settled = false
    const handleSettledSuccess = (rawResult: unknown) => {
      if (settled) return
      settled = true
      if (
        !mountedRef.current ||
        activeIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        saveSmartViewOpSeqRef.current !== opSeq
      ) {
        return
      }
      saveSmartViewSubmittingRef.current = false
      setSmartViewSubmitting(false)

      const receiptCheck = validateFindSmartViewReceipt(
        expectedCmd,
        rawResult,
        existingIdsSnapshot,
      )
      if (!receiptCheck.ok) {
        setSmartViewSubmitError(receiptCheck.message)
        return
      }

      const pinned =
        receiptCheck.receipt !== null
          ? receiptCheck.receipt.pinned === true
          : expectedCmd.pinToHome === true
      const noticeText = `已保存智能视图“${expectedCmd.label}”${pinned ? '并已固定到首页' : ''}`
      setSaveDialogOpen(false)
      setSaveDialogBaseline(null)
      setSmartViewLabel('')
      setSmartViewPinToHome(false)
      setSmartViewFieldError(null)
      setSmartViewSubmitError(null)
      setSavedSmartViewNotice(noticeText)
      announce(noticeText)
    }

    const handleSettledError = (caught: unknown) => {
      if (settled) return
      settled = true
      if (
        !mountedRef.current ||
        activeIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        saveSmartViewOpSeqRef.current !== opSeq
      ) {
        return
      }
      saveSmartViewSubmittingRef.current = false
      setSmartViewSubmitting(false)
      setSmartViewSubmitError(mapFindError(caught).message)
    }

    type ThenMethod = (
      onFulfilled: (value: unknown) => void,
      onRejected: (reason: unknown) => void,
    ) => unknown
    let result: unknown
    let thenFn: ThenMethod | null = null
    try {
      result = onSaveSmartView(cloneFindSmartViewSaveCommand(expectedCmd))
      if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
        const candidateThen = (result as { then?: unknown }).then
        if (typeof candidateThen === 'function') {
          thenFn = candidateThen as ThenMethod
        }
      }
    } catch (caught) {
      handleSettledError(caught)
      return
    }

    if (!thenFn) {
      handleSettledSuccess(result)
      return
    }

    try {
      thenFn.call(result, handleSettledSuccess, handleSettledError)
    } catch (caught) {
      handleSettledError(caught)
    }
    return
  }

  function handleOpenResultItem(item: FindResultItem) {
    const snapshot = captureReturnState(item.id)
    if (selectedId === undefined) {
      setInternalSelectedId(item.id)
    }
    onSelectItem?.(item.id)
    onSaveReturnState?.(snapshot)
    if (isNarrow) {
      setMobilePane('detail')
    }
    onOpenItem?.(item, snapshot)
  }

  function handleInspectResultSource(
    item: FindResultItem,
    trigger: HTMLButtonElement | null,
  ) {
    const snapshot = captureReturnState(item.id)
    if (selectedId === undefined) {
      setInternalSelectedId(item.id)
    }
    onSelectItem?.(item.id)
    onSaveReturnState?.(snapshot)
    if (onInspectSource) {
      onInspectSource(item, snapshot)
      return
    }
    setLightboxReturnFocusEl(trigger)
    setLightboxItemId(item.id)
  }

  function handleReturnToList() {
    setMobilePane('list')
    setListReturnSeq((prev) => prev + 1)
  }

  function handleResultKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    itemIndex: number,
  ) {
    if (sortedItems.length === 0) return
    let targetIndex: number | null = null
    if (event.key === 'ArrowDown') {
      targetIndex = Math.min(sortedItems.length - 1, itemIndex + 1)
    } else if (event.key === 'ArrowUp') {
      targetIndex = Math.max(0, itemIndex - 1)
    } else if (event.key === 'Home') {
      targetIndex = 0
    } else if (event.key === 'End') {
      targetIndex = sortedItems.length - 1
    }

    if (targetIndex === null || targetIndex === itemIndex) return
    event.preventDefault()
    const targetItem = sortedItems[targetIndex]
    if (!targetItem) return
    const targetBtn = resultBtnRefs.current.get(targetItem.id)
    targetBtn?.focus()
  }

  const queryDescribedBy = [
    searchHintId,
    queryValidationError ? searchErrorId : null,
  ]
    .filter((id): id is string => id !== null)
    .join(' ')

  const isBusySearching = loading || pendingSearch
  const isBusyLoadingMore = loadingMore || pendingLoadMore
  const showDetailOnlyOnMobile = isNarrow && mobilePane === 'detail' && selectedItem !== null

  const liveSummaryText = useMemo(() => {
    if (isBusySearching || activeErrorMessage) return ''
    const countText =
      sortedItems.length === 0
        ? '未找到匹配记录'
        : showDistinctRuns
          ? `找到 ${sortedItems.length} 项匹配结果，覆盖 ${distinctRunCount} 次独立运行`
          : `找到 ${sortedItems.length} 项匹配结果`
    if (announcement.text) {
      return `${announcement.text}，${countText}`
    }
    return countText
  }, [
    announcement.text,
    isBusySearching,
    activeErrorMessage,
    sortedItems.length,
    showDistinctRuns,
    distinctRunCount,
  ])

  let flatResultCursor = 0

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      data-testid="find-view"
      data-find-mode={activeMode}
    >
      <header className={styles.headerCard}>
        <div className={styles.headerTop}>
          <div className={styles.titleGroup}>
            <h1 id={headingId} className={styles.heading}>
              {heading}
            </h1>
            <p className={styles.shortcutHint}>
              按 <kbd className={styles.kbd}>/</kbd>{' '}
              可快速聚焦搜索框，支持编号、文件名、正文、未整理原件与无转写图片查找。
            </p>
          </div>
          {onOpenNewRecord || showSaveSmartViewControl ? (
            <div className={styles.headerActions}>
              {showSaveSmartViewControl ? (
                <button
                  ref={saveSmartViewTriggerRef}
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={!canSaveSmartView || isBusySearching}
                  aria-describedby={
                    !canSaveSmartView ? saveSmartViewHintId : undefined
                  }
                  data-testid="find-save-smart-view-btn"
                  onClick={handleOpenSaveSmartViewDialog}
                >
                  保存为智能视图
                </button>
              ) : null}
              {onOpenNewRecord ? (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={onOpenNewRecord}
                >
                  新建记录
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {showSaveSmartViewControl && !canSaveSmartView ? (
          <p
            id={saveSmartViewHintId}
            className={styles.fieldHint}
            data-testid="find-save-smart-view-disabled-hint"
          >
            {conditions.dirty ? '请先查找或撤回条件修改。' : readOnly
              ? '当前为只读模式，未连接智能视图保存能力，不会伪造保存结果。'
              : '未连接智能视图保存能力，不会伪造保存结果'}
          </p>
        ) : null}

        {savedSmartViewNotice ? (
          <div
            className={styles.savedNoticeBanner}
            role="status"
            data-testid="find-smart-view-saved-banner"
          >
            {savedSmartViewNotice}
          </div>
        ) : null}

        {saveState ? (
          <SaveStatus
            value={saveState}
            detail={saveDetail}
            onRetry={onRetrySync}
            onInspectConflict={onInspectConflict}
          />
        ) : null}

        <div
          role="search"
          className={styles.searchLandmark}
          aria-label="全局查找"
        >
          <form
            className={styles.searchForm}
            onSubmit={handleSearchFormSubmit}
            noValidate
          >
            <label htmlFor={searchInputId} className={styles.searchLabel}>
              关键词、实验编号或文件名
            </label>
            <div className={styles.searchInputRow}>
              <div className={styles.searchInputWrap}>
                <span className={styles.searchInputIcon} aria-hidden="true">
                  <SearchIcon size={18} />
                </span>
                <input
                  ref={searchInputRef}
                  id={searchInputId}
                  name="q"
                  type="search"
                  className={styles.searchInput}
                  value={draftQuery}
                  placeholder="例如：E-018、苹果酸 pH 2.5、page34-gel.png"
                  enterKeyHint="search"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={readOnly}
                  aria-invalid={queryValidationError ? 'true' : 'false'}
                  aria-describedby={queryDescribedBy}
                  onChange={(event) => {
                    setDraftQuery(event.target.value)
                    if (queryValidationError) {
                      setQueryValidationError(null)
                    }
                  }}
                  onCompositionStart={handleCompositionStart}
                  onCompositionEnd={handleCompositionEnd}
                  onBlur={handleSearchInputBlur}
                  onKeyDown={handleSearchInputKeyDown}
                />
              </div>

              <div className={styles.searchActions}>
                {draftQuery.length > 0 && !readOnly ? (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    aria-label="清空搜索词"
                    disabled={isBusySearching}
                    onClick={handleClearQuery}
                  >
                    <CloseIcon size={16} />
                    <span>清空</span>
                  </button>
                ) : null}
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={!hasSearchPort || isBusySearching || !!conditions.problem}
                >
                  {isBusySearching ? '查找中…' : '查找'}
                </button>
              </div>
            </div>

            {conditions.controls(isBusySearching)}
            <p id={searchHintId} className={styles.fieldHint}>
              {hasSearchPort
                ? '编号与文件名精确命中会优先展示；未转写图片也可按文件名、日期或缩略图找回。'
                : '当前为只读展示视图，未接入检索提交接口。'}
            </p>

            {queryValidationError ? (
              <p
                id={searchErrorId}
                role="alert"
                className={styles.fieldError}
                data-testid="find-query-error"
              >
                {queryValidationError.message}
              </p>
            ) : null}
          </form>

          <div className={styles.quickFilterRow} role="group" aria-label="快捷范围筛选">
            <span className={styles.quickFilterLabel}>快捷筛选：</span>
            <button
              type="button"
              className={styles.quickFilterBtn}
              aria-pressed={Boolean(effectiveFilters.unfiledOnly)}
              disabled={!hasFilterPort || isBusySearching}
              onClick={() => handleToggleQuickFilter('unfiledOnly')}
            >
              未整理原件
            </button>
            <button
              type="button"
              className={styles.quickFilterBtn}
              aria-pressed={Boolean(effectiveFilters.untranscribedImagesOnly)}
              disabled={!hasFilterPort || isBusySearching}
              onClick={() => handleToggleQuickFilter('untranscribedImagesOnly')}
            >
              无转写图片
            </button>
            {showMeasuredOnlyToggle ? (
              <button
                type="button"
                className={styles.quickFilterBtn}
                aria-pressed={Boolean(effectiveFilters.measuredOnly)}
                disabled={!hasFilterPort || isBusySearching}
                data-testid="find-measured-only-toggle"
                onClick={() => handleToggleQuickFilter('measuredOnly')}
              >
                仅看已确认实测
              </button>
            ) : null}
          </div>

          {activeChips.length > 0 || activeMode === 'literal' ? (
            <div
              className={styles.chipsRegion}
              aria-label="当前生效的筛选条件"
              data-testid="find-active-chips"
            >
              <span className={styles.chipsLabel}>筛选条件：</span>
              {activeMode === 'literal' ? (
                <span className={styles.literalModeBadge}>当前按原话检索</span>
              ) : null}

              {activeChips.length > 0 ? (
                <ul role="list" className={styles.chipList}>
                  {activeChips.map((chip, index) => (
                    <li key={chip.id} className={styles.chipItem}>
                      {chip.removable !== false && hasFilterPort ? (
                        <button
                          ref={(node) => {
                            if (node) {
                              chipBtnRefs.current.set(chip.id, node)
                            } else {
                              chipBtnRefs.current.delete(chip.id)
                            }
                          }}
                          type="button"
                          className={`${styles.chipRemoveBtn} ${chip.autoParsed ? (styles.chipAutoParsed ?? '') : ''}`}
                          aria-label={`移除筛选条件：${chip.label}`}
                          disabled={isBusySearching}
                          onClick={() => handleRemoveChip(chip, index)}
                        >
                          {chip.autoParsed ? (
                            <span className={styles.chipAutoTag}>自动识别</span>
                          ) : null}
                          <span className={styles.chipText}>{chip.label}</span>
                          <CloseIcon size={15} />
                        </button>
                      ) : (
                        <span className={styles.chipStaticBadge}>
                          {chip.label}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : null}

              {hasAutoChips || (activeMode === 'smart' && draftQuery.trim().length > 0) ? (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  disabled={!hasFilterPort || isBusySearching}
                  onClick={handleSwitchToLiteral}
                >
                  改为搜索原话
                </button>
              ) : null}

              {activeMode === 'literal' ? (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  disabled={!hasFilterPort || isBusySearching}
                  onClick={handleRestoreSmartMode}
                >
                  恢复智能解析
                </button>
              ) : null}

              {anyFiltersActive ? (
                <button
                  ref={clearFiltersBtnRef}
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={!hasFilterPort || isBusySearching}
                  onClick={handleClearAllFilters}
                >
                  清除筛选
                </button>
              ) : null}
            </div>
          ) : null}

          {explainedChips.length > 0 ? (
            <div
              className={styles.explanationsBox}
              aria-label="筛选说明"
              data-testid="find-filter-explanations"
            >
              <span className={styles.explanationsTitle}>筛选说明</span>
              <ul role="list" className={styles.explanationsList}>
                {explainedChips.map((chip) => (
                  <li key={chip.id} className={styles.explanationItem}>
                    <strong className={styles.explanationLabel}>
                      {chip.label}
                    </strong>
                    <span>：{chip.explanation?.trim()}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        {offline ? (
          <div className={styles.offlineBanner} role="status">
            当前处于离线状态，仅展示本机已缓存范围内的匹配结果；未缓存或远端原件需联网后检索。
          </div>
        ) : null}

        {activeErrorMessage ? (
          <div
            className={styles.errorBanner}
            role="alert"
            data-testid="find-error-banner"
          >
            <p className={styles.errorText}>{activeErrorMessage}</p>
            {hasSearchPort ? (
              <button
                type="button"
                className={styles.dangerOutlineBtn}
                disabled={isBusySearching}
                onClick={() =>
                  void executeSearch(draftQuery, effectiveFilters, activeMode)
                }
              >
                重试检索
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      <StructuredEntry tab="find" query={query} mode={mode} />

      <div className={styles.summaryBar} data-testid="find-summary-bar">
        <div className={styles.summaryMetaGroup}>
          <span className={styles.summaryStat}>
            命中 {sortedItems.length} 项结果
          </span>
          {showDistinctRuns ? (
            <span
              className={styles.runCountBadge}
              data-testid="find-distinct-run-count"
            >
              独立运行 {distinctRunCount} 次
            </span>
          ) : null}
        </div>
        <div className={styles.summaryMetaGroup}>
          <span className={styles.summaryMuted}>
            检索范围：{effectiveScopeText}
          </span>
          {asOf && asOf.trim().length > 0 ? (
            <span className={styles.summaryMuted}>统计截止：{asOf.trim()}</span>
          ) : null}
        </div>
      </div>

      {/* Polite status live region for result counts & filter updates (no noisy loading spam). */}
      <div
        className="eln-visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="find-live-region"
      >
        {liveSummaryText}
      </div>

      <div className={styles.workspaceGrid}>
        <div
          className={`${styles.resultsColumn} ${showDetailOnlyOnMobile ? (styles.mobileHidden ?? '') : ''}`}
          hidden={showDetailOnlyOnMobile}
          aria-busy={isBusySearching ? 'true' : 'false'}
          data-testid="find-results-column"
        >
          {!isBusySearching &&
          effectiveFilters.measuredOnly === true &&
          excludedNonMeasured.length > 0 ? (
            <div
              className={styles.excludedNoticeBox}
              role="status"
              data-testid="find-measured-excluded-notice"
            >
              <div className={styles.excludedNoticeHeader}>
                <p className={styles.excludedNoticeTitle}>
                  已从“仅已确认实测”视图隔离 {excludedNonMeasured.length}{' '}
                  项计划值、争议值或仅原文命中记录，未混入实测结果：
                </p>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={!hasFilterPort || isBusySearching}
                  data-testid="find-view-all-literal-btn"
                  onClick={handleViewAllLiteralHits}
                >
                  按原文查看全部命中
                </button>
              </div>
              <ul role="list" className={styles.excludedReasonList}>
                {excludedNonMeasured.map((excludedItem) => (
                  <li
                    key={excludedItem.id}
                    className={styles.excludedReasonItem}
                  >
                    <span className={styles.excludedItemName}>
                      {excludedItem.code ? `${excludedItem.code} · ` : ''}
                      {excludedItem.label}
                    </span>
                    {excludedItem.valueStatus ? (
                      <span
                        className={`${styles.badge} ${valueStatusBadgeClass(excludedItem.valueStatus)}`}
                      >
                        {formatFindValueStatus(excludedItem.valueStatus)}
                      </span>
                    ) : null}
                    <span className={styles.excludedReasonText}>
                      {formatExcludedFromMeasuredReason(excludedItem)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {isBusySearching && sortedItems.length === 0 ? (
            <div className={styles.loadingBox} data-testid="find-loading-state">
              <p className={styles.emptyTitle}>正在检索当前空间内的记录与原件…</p>
              <p className={styles.emptyBody}>
                优先匹配精确编号与文件名，同时检查未整理原文与无转写图片。
              </p>
            </div>
          ) : sortedItems.length === 0 ? (
            <div className={styles.emptyBox} data-testid="find-empty-state">
              <p className={styles.emptyTitle}>未找到匹配记录</p>
              <p className={styles.emptyBody}>
                未找到匹配记录，可移除筛选条件或改用文件名/原话重试。
              </p>
              <div className={styles.emptyActions}>
                {anyFiltersActive && hasFilterPort ? (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={handleClearAllFilters}
                  >
                    清除全部筛选
                  </button>
                ) : null}
                {activeMode !== 'literal' &&
                draftQuery.trim().length > 0 &&
                hasFilterPort ? (
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    onClick={handleSwitchToLiteral}
                  >
                    改为搜索原话
                  </button>
                ) : null}
                {onOpenNewRecord ? (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    onClick={onOpenNewRecord}
                  >
                    新建实验或快记
                  </button>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              <div
                ref={resultsScrollRef}
                className={styles.resultsScrollArea}
                data-testid="find-results-scroll"
                onScroll={(event) => {
                  savedScrollTopRef.current = normalizeScrollTop(
                    event.currentTarget.scrollTop,
                  )
                }}
              >
                {groups.map((group) => (
                  <section
                    key={group.id}
                    className={styles.groupSection}
                    aria-label={group.title}
                  >
                    <div className={styles.groupHeadingRow}>
                      <h2 className={styles.groupHeading}>{group.title}</h2>
                      <span className={styles.groupCount}>
                        {group.items.length} 项
                      </span>
                    </div>

                    <ul role="list" className={styles.resultList}>
                      {group.items.map((item) => {
                        const itemIndex = flatResultCursor
                        flatResultCursor += 1

                        const isSelected = effectiveSelectedId === item.id
                        const isImageResult = isUntranscribedImageItem(item)
                        const safeThumbUrl = validateSafePreviewUrl(
                          item.thumbnailUrl,
                        )
                        const showThumbSlot =
                          isImageResult || item.thumbnailUrl !== undefined
                        const availabilityText = formatAvailabilityLabel(
                          item.availability,
                        )
                        const safeMatchReason = getSafeMatchReason(
                          item.matchReason,
                        )
                        const occurredLabel = formatFindOccurred(item.occurred)

                        return (
                          <li key={item.id} className={styles.resultListItem}>
                            <article
                              className={styles.resultCard}
                              data-result-id={item.id}
                              data-match-kind={item.matchKind}
                              data-value-status={item.valueStatus}
                              data-selected={isSelected ? 'true' : 'false'}
                            >
                              <button
                                ref={(node) => {
                                  if (node) {
                                    resultBtnRefs.current.set(item.id, node)
                                  } else {
                                    resultBtnRefs.current.delete(item.id)
                                  }
                                }}
                                type="button"
                                className={styles.cardMainBtn}
                                aria-current={isSelected ? 'true' : undefined}
                                onKeyDown={(event) =>
                                  handleResultKeyDown(event, itemIndex)
                                }
                                onClick={() => handleOpenResultItem(item)}
                              >
                                {showThumbSlot ? (
                                  <span className={styles.thumbSlot}>
                                    {safeThumbUrl ? (
                                      <img
                                        src={safeThumbUrl}
                                        alt={
                                          item.thumbnailAlt ??
                                          `${item.filename ?? item.label} 缩略图`
                                        }
                                        className={styles.thumbImg}
                                        loading="lazy"
                                      />
                                    ) : (
                                      <span className={styles.thumbFallback}>
                                        无安全缩略图
                                      </span>
                                    )}
                                  </span>
                                ) : null}

                                <span className={styles.cardContent}>
                                  <span className={styles.badgeRow}>
                                    <span
                                      className={`${styles.badge} ${matchBadgeClass(item)}`}
                                    >
                                      {formatMatchKindLabel(item.matchKind)}
                                    </span>
                                    <span
                                      className={`${styles.badge} ${styles.badgeMuted}`}
                                    >
                                      {formatFindItemKind(item.kind)}
                                    </span>
                                    {item.valueStatus ? (
                                      <span
                                        className={`${styles.badge} ${valueStatusBadgeClass(item.valueStatus)}`}
                                        data-testid={`find-value-status-${item.id}`}
                                      >
                                        {formatFindValueStatus(item.valueStatus)}
                                      </span>
                                    ) : null}
                                    {item.filing ? (
                                      <span
                                        className={`${styles.badge} ${item.filing === 'unfiled' ? (styles.badgeAmber ?? '') : (styles.badgeMuted ?? '')}`}
                                      >
                                        {formatFindFiling(item.filing)}
                                      </span>
                                    ) : null}
                                    {item.execution ? (
                                      <span
                                        className={`${styles.badge} ${styles.badgeMuted}`}
                                      >
                                        {formatFindExecution(item.execution)}
                                      </span>
                                    ) : null}
                                    {availabilityText ? (
                                      <span
                                        className={`${styles.badge} ${availabilityBadgeClass(item)}`}
                                      >
                                        {availabilityText}
                                      </span>
                                    ) : isImageResult ? (
                                      <span
                                        className={`${styles.badge} ${styles.badgeAmber}`}
                                      >
                                        未转写图片 · 按文件名/缩略图命中
                                      </span>
                                    ) : null}
                                  </span>

                                  <span className={styles.cardTitleRow}>
                                    {item.code ? (
                                      <code className={styles.codePill}>
                                        {item.code}
                                      </code>
                                    ) : null}
                                    <span className={styles.cardTitle}>
                                      {item.label}
                                    </span>
                                  </span>

                                  {safeMatchReason ? (
                                    <span className={styles.matchReasonLine}>
                                      命中依据：{safeMatchReason}
                                    </span>
                                  ) : null}

                                  {item.snippet ? (
                                    <span className={styles.snippetBox}>
                                      {item.snippet}
                                    </span>
                                  ) : null}

                                  {item.availability === 'external' ? (
                                    <span className={styles.externalNotice}>
                                      仅外部位置引用（需在原设备打开）
                                      {item.externalDevice
                                        ? ` · 设备：${item.externalDevice}`
                                        : ''}
                                      {item.externalLocator
                                        ? ` · 位置：${item.externalLocator}`
                                        : ''}
                                    </span>
                                  ) : null}

                                  {item.statusNotice ? (
                                    <span className={styles.statusNotice}>
                                      {item.statusNotice}
                                    </span>
                                  ) : null}

                                  <span className={styles.metaRow}>
                                    <span>日期：{occurredLabel}</span>
                                    {item.filename ? (
                                      <span className={styles.metaMono}>
                                        文件：{item.filename}
                                      </span>
                                    ) : null}
                                    {item.folderLabels &&
                                    item.folderLabels.length > 0 ? (
                                      <span>
                                        目录：{item.folderLabels.join(' / ')}
                                      </span>
                                    ) : null}
                                    {item.sourceRefs &&
                                    item.sourceRefs.length > 0 ? (
                                      <span>
                                        关联原件 {item.sourceRefs.length} 份
                                      </span>
                                    ) : null}
                                  </span>
                                </span>
                              </button>

                              {isImageResult ||
                              item.availability === 'external' ||
                              onInspectSource ? (
                                <div className={styles.cardActionBar}>
                                  {isImageResult ? (
                                    <button
                                      type="button"
                                      className={styles.secondaryBtn}
                                      aria-label={`查看原图：${item.filename ?? item.label}`}
                                      onClick={(event) =>
                                        handleInspectResultSource(
                                          item,
                                          event.currentTarget,
                                        )
                                      }
                                    >
                                      查看原图
                                    </button>
                                  ) : item.availability === 'external' ? (
                                    <button
                                      type="button"
                                      className={styles.secondaryBtn}
                                      aria-label={`查看外部位置说明：${item.filename ?? item.label}`}
                                      onClick={(event) =>
                                        handleInspectResultSource(
                                          item,
                                          event.currentTarget,
                                        )
                                      }
                                    >
                                      查看位置说明
                                    </button>
                                  ) : onInspectSource ? (
                                    <button
                                      type="button"
                                      className={styles.secondaryBtn}
                                      aria-label={`查看原件：${item.label}`}
                                      onClick={(event) =>
                                        handleInspectResultSource(
                                          item,
                                          event.currentTarget,
                                        )
                                      }
                                    >
                                      查看原件
                                    </button>
                                  ) : null}
                                </div>
                              ) : null}
                            </article>
                          </li>
                        )
                      })}
                    </ul>
                  </section>
                ))}
              </div>

              {nextCursor ? (
                <div className={styles.loadMoreRow}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={!hasLoadMorePort || isBusyLoadingMore || isBusySearching}
                    onClick={() => void handleLoadMoreClick()}
                    data-testid="find-load-more-btn"
                  >
                    {isBusyLoadingMore ? '正在加载更多…' : '加载更多结果'}
                  </button>
                  {!hasLoadMorePort ? (
                    <p className={styles.fieldHint}>
                      当前为只读展示，未接入翻页接口。
                    </p>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>

        <aside
          className={`${styles.detailPane} ${!showDetailOnlyOnMobile ? (styles.mobileHidden ?? '') : ''}`}
          hidden={isNarrow && !showDetailOnlyOnMobile}
          aria-label="命中条目预览"
          data-testid="find-detail-preview"
        >
          {selectedItem ? (
            <>
              <div className={styles.detailHeader}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={handleReturnToList}
                  data-testid="find-return-to-list-btn"
                >
                  <BackIcon size={16} />
                  <span>返回查找结果</span>
                </button>
                <span
                  className={`${styles.badge} ${matchBadgeClass(selectedItem)}`}
                >
                  {formatMatchKindLabel(selectedItem.matchKind)}
                </span>
              </div>

              <h2
                ref={detailHeadingRef}
                tabIndex={-1}
                className={styles.detailHeading}
              >
                {selectedItem.code ? `${selectedItem.code} · ` : ''}
                {selectedItem.label}
              </h2>

              {(() => {
                const safeDetailMatchReason = getSafeMatchReason(
                  selectedItem.matchReason,
                )
                return safeDetailMatchReason ? (
                  <p className={styles.matchReasonLine}>
                    命中依据：{safeDetailMatchReason}
                  </p>
                ) : null
              })()}

              {(() => {
                const detailThumb = validateSafePreviewUrl(
                  selectedItem.thumbnailUrl,
                )
                if (detailThumb) {
                  return (
                    <div className={styles.detailImageWrap}>
                      <img
                        src={detailThumb}
                        alt={
                          selectedItem.thumbnailAlt ??
                          `${selectedItem.filename ?? selectedItem.label} 预览图`
                        }
                        className={styles.detailPreviewImg}
                      />
                    </div>
                  )
                }
                if (isUntranscribedImageItem(selectedItem)) {
                  return (
                    <p className={styles.statusNotice}>
                      该无转写图片当前暂无可用安全缩略图，请点击“查看原图”或按文件名核对。
                    </p>
                  )
                }
                return null
              })()}

              {selectedItem.snippet ? (
                <p className={styles.snippetBox}>{selectedItem.snippet}</p>
              ) : null}

              {selectedItem.availability === 'external' ? (
                <p className={styles.externalNotice}>
                  此文件仅登记了外部位置，未托管原始字节，需在原设备打开。
                </p>
              ) : null}

              {selectedItem.statusNotice ? (
                <p className={styles.statusNotice}>
                  {selectedItem.statusNotice}
                </p>
              ) : null}

              <dl className={styles.detailMetaList}>
                <dt>条目类型</dt>
                <dd>{formatFindItemKind(selectedItem.kind)}</dd>
                <dt>发生/拍摄日期</dt>
                <dd>{formatFindOccurred(selectedItem.occurred)}</dd>
                {selectedItem.filename ? (
                  <>
                    <dt>原始文件名</dt>
                    <dd className={styles.metaMono}>{selectedItem.filename}</dd>
                  </>
                ) : null}
                {selectedItem.filing ? (
                  <>
                    <dt>整理状态</dt>
                    <dd>{formatFindFiling(selectedItem.filing)}</dd>
                  </>
                ) : null}
                {selectedItem.execution ? (
                  <>
                    <dt>执行状态</dt>
                    <dd>{formatFindExecution(selectedItem.execution)}</dd>
                  </>
                ) : null}
                {selectedItem.valueStatus ? (
                  <>
                    <dt>数值状态</dt>
                    <dd>{formatFindValueStatus(selectedItem.valueStatus)}</dd>
                  </>
                ) : null}
                {selectedItem.availability ? (
                  <>
                    <dt>原件可用性</dt>
                    <dd>{formatAvailabilityLabel(selectedItem.availability)}</dd>
                  </>
                ) : null}
                {selectedItem.externalDevice ? (
                  <>
                    <dt>登记设备</dt>
                    <dd>{selectedItem.externalDevice}</dd>
                  </>
                ) : null}
                {selectedItem.externalLocator ? (
                  <>
                    <dt>登记位置</dt>
                    <dd className={styles.metaMono}>
                      {selectedItem.externalLocator}
                    </dd>
                  </>
                ) : null}
                {selectedItem.folderLabels &&
                selectedItem.folderLabels.length > 0 ? (
                  <>
                    <dt>所属目录</dt>
                    <dd>{selectedItem.folderLabels.join('、')}</dd>
                  </>
                ) : null}
                {selectedItem.updatedAt ? (
                  <>
                    <dt>最近更新</dt>
                    <dd>{selectedItem.updatedAt}</dd>
                  </>
                ) : null}
              </dl>

              <div className={styles.detailActions}>
                {onOpenItem ? (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    onClick={() => handleOpenResultItem(selectedItem)}
                  >
                    打开条目详情
                  </button>
                ) : null}
                {isUntranscribedImageItem(selectedItem) ||
                selectedItem.availability === 'external' ||
                onInspectSource ? (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={(event) =>
                      handleInspectResultSource(
                        selectedItem,
                        event.currentTarget,
                      )
                    }
                  >
                    {isUntranscribedImageItem(selectedItem)
                      ? '查看原图'
                      : '查看来源'}
                  </button>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <h2 className={styles.detailHeading}>命中预览</h2>
              <p className={styles.detailEmptyHint}>
                在左侧选择任意命中结果，可查看命中依据、原件状态与安全缩略图；返回结果列表时会保留当前筛选与滚动位置。
              </p>
            </>
          )}
        </aside>
      </div>

      <Dialog
        open={lightboxItem !== null}
        title={
          lightboxItem
            ? isUntranscribedImageItem(lightboxItem)
              ? `无转写原图预览：${lightboxItem.filename ?? lightboxItem.label}`
              : `来源说明：${lightboxItem.filename ?? lightboxItem.label}`
            : '原件预览'
        }
        description={
          lightboxItem?.availability === 'external'
            ? '仅记录外部位置引用，系统未托管原始文件字节，需在原设备打开。'
            : lightboxItem && isUntranscribedImageItem(lightboxItem)
              ? '该图片尚未完成文字转写，可直接按文件名、日期与缩略图核对原件。'
              : undefined
        }
        onClose={() => setLightboxItemId(null)}
        initialFocusRef={lightboxCloseBtnRef}
        returnFocusTo={lightboxReturnFocusEl}
        getFallbackFocusTarget={() => {
          const selectedResultBtn = effectiveSelectedId
            ? (resultBtnRefs.current.get(effectiveSelectedId) ?? null)
            : null
          const candidates: Array<HTMLElement | null> = [
            showDetailOnlyOnMobile ? detailHeadingRef.current : null,
            selectedResultBtn,
            searchInputRef.current,
          ]
          for (const candidate of candidates) {
            if (isElementFocusableAndVisible(candidate)) {
              return candidate
            }
          }
          return null
        }}
        footer={
          <div className={styles.dialogFooter}>
            <button
              ref={lightboxCloseBtnRef}
              type="button"
              className={styles.secondaryBtn}
              onClick={() => setLightboxItemId(null)}
            >
              关闭预览
            </button>
          </div>
        }
      >
        {lightboxItem ? (
          <div className={styles.dialogBody}>
            {(() => {
              const safeUrl = validateSafePreviewUrl(lightboxItem.thumbnailUrl)
              if (safeUrl) {
                return (
                  <img
                    src={safeUrl}
                    alt={
                      lightboxItem.thumbnailAlt ??
                      `${lightboxItem.filename ?? lightboxItem.label} 原图预览`
                    }
                    className={styles.dialogPreviewImg}
                  />
                )
              }
              return (
                <p className={styles.statusNotice}>
                  当前无安全可展示的预览图像（可能为外部文件或受限链接）。
                </p>
              )
            })()}
            <p className={styles.dialogMeta}>
              日期：{formatFindOccurred(lightboxItem.occurred)}
              {lightboxItem.filename ? ` · 文件名：${lightboxItem.filename}` : ''}
              {lightboxItem.externalDevice
                ? ` · 设备：${lightboxItem.externalDevice}`
                : ''}
              {lightboxItem.externalLocator
                ? ` · 位置：${lightboxItem.externalLocator}`
                : ''}
            </p>
          </div>
        ) : null}
      </Dialog>

      {showSaveSmartViewControl ? (
        <Dialog
          open={saveDialogOpen}
          title="保存为智能视图"
          description="保存当前检索词、模式与结构化筛选条件，便于后续复用或固定到首页。"
          dismissible={!smartViewSubmitting}
          onClose={() => {
            if (!saveSmartViewSubmittingRef.current) {
              handleCloseSaveSmartViewDialog()
            }
          }}
          initialFocusRef={smartViewLabelInputRef}
          returnFocusTo={saveSmartViewTriggerRef.current}
          getFallbackFocusTarget={() => {
            const candidates: Array<HTMLElement | null> = [
              saveSmartViewTriggerRef.current,
              searchInputRef.current,
            ]
            for (const candidate of candidates) {
              if (isElementFocusableAndVisible(candidate)) {
                return candidate
              }
            }
            return null
          }}
        >
          {saveDialogOpen ? (
            <form
              className={styles.saveDialogForm}
              data-testid="find-save-smart-view-dialog"
              onSubmit={handleSaveSmartViewSubmit}
              noValidate
            >
              <div className={styles.dialogFieldGroup}>
                <label
                  htmlFor={smartViewLabelId}
                  className={styles.dialogFieldLabel}
                >
                  智能视图名称 <span aria-hidden="true">*</span>
                </label>
                <input
                  ref={smartViewLabelInputRef}
                  id={smartViewLabelId}
                  name="smartViewLabel"
                  type="text"
                  className={styles.dialogInput}
                  value={smartViewLabel}
                  placeholder="例如：苹果酸 pH 2.5 实测筛选"
                  required
                  enterKeyHint="done"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={smartViewSubmitting}
                  aria-invalid={smartViewFieldError ? 'true' : 'false'}
                  aria-describedby={
                    smartViewFieldError
                      ? `${smartViewLabelHintId} ${smartViewLabelErrorId}`
                      : smartViewLabelHintId
                  }
                  onChange={(event) => {
                    setSmartViewLabel(event.target.value)
                    if (smartViewFieldError) {
                      setSmartViewFieldError(null)
                    }
                    if (smartViewSubmitError) {
                      setSmartViewSubmitError(null)
                    }
                  }}
                  onCompositionStart={handleSmartViewCompositionStart}
                  onCompositionEnd={handleSmartViewCompositionEnd}
                  onBlur={handleSmartViewLabelBlur}
                  onKeyDown={handleSmartViewLabelKeyDown}
                />
                <p id={smartViewLabelHintId} className={styles.fieldHint}>
                  1–255 个字符；不包含空字符或孤立代理码元。
                </p>
                {smartViewFieldError ? (
                  <p
                    id={smartViewLabelErrorId}
                    role="alert"
                    className={styles.fieldError}
                    data-testid="find-smart-view-label-error"
                  >
                    {smartViewFieldError}
                  </p>
                ) : null}
              </div>

              <label htmlFor={smartViewPinId} className={styles.checkboxLabel}>
                <input
                  id={smartViewPinId}
                  name="pinToHome"
                  type="checkbox"
                  className={styles.checkboxInput}
                  checked={smartViewPinToHome}
                  disabled={smartViewSubmitting}
                  onChange={(event) =>
                    setSmartViewPinToHome(event.target.checked)
                  }
                />
                <span>保存并固定到首页</span>
              </label>

              <div
                className={styles.dialogSummaryBox}
                data-testid="find-smart-view-summary"
              >
                <h3 className={styles.dialogSectionHeading}>待保存条件摘要</h3>
                <dl className={styles.dialogSummaryList}>
                  <dt>搜索词</dt>
                  <dd>
                    {(saveDialogBaseline ? saveDialogBaseline.query : draftQuery)
                      .trim()
                      .length > 0
                      ? saveDialogBaseline
                        ? saveDialogBaseline.query
                        : draftQuery
                      : '（空关键词，按筛选条件匹配）'}
                  </dd>
                  <dt>检索模式</dt>
                  <dd>
                    {(saveDialogBaseline ? saveDialogBaseline.mode : activeMode) ===
                    'literal'
                      ? '按原话检索'
                      : '智能解析'}
                  </dd>
                  <dt>生效筛选</dt>
                  <dd>
                    {saveDialogChips.length > 0
                      ? saveDialogChips.map((chip) => chip.label).join('、')
                      : '无附加筛选条件'}
                  </dd>
                </dl>

                <div
                  className={styles.dialogAttributionBox}
                  data-testid="find-smart-view-attribution"
                >
                  <p className={styles.dialogRuleTitle}>
                    基于此视图新建记录时的归属预填：
                  </p>
                  {smartViewChipClassification.ambiguousAttributions.length > 0 ? (
                    <div data-testid="find-smart-view-ambiguous-attribution">
                      <p className={styles.fieldError}>
                        检测到多个目录归属条件（存在歧义），基于此视图新建记录时不会自动继承任何目录归属，需手动选择：
                      </p>
                      <ul role="list" className={styles.dialogRuleList}>
                        {smartViewChipClassification.ambiguousAttributions.map(
                          (chip) => (
                            <li key={chip.id}>{chip.label}</li>
                          ),
                        )}
                      </ul>
                    </div>
                  ) : smartViewChipClassification.inheritedAttribution.length >
                    0 ? (
                    <ul role="list" className={styles.dialogRuleList}>
                      {smartViewChipClassification.inheritedAttribution.map(
                        (item) => (
                          <li key={item.id}>{item.label}</li>
                        ),
                      )}
                    </ul>
                  ) : (
                    <p className={styles.fieldHint}>
                      当前未限定单一目录归属，新建记录时不会自动套用归属，需手动选择。
                    </p>
                  )}
                </div>

                {smartViewChipClassification.excludedResultThresholds.length >
                0 ? (
                  <div
                    className={styles.dialogThresholdWarning}
                    data-testid="find-smart-view-excluded-thresholds"
                  >
                    <p className={styles.dialogRuleTitle}>
                      以下条件属于结果/筛选阈值，后续基于此视图新建记录时不会自动继承：
                    </p>
                    <ul role="list" className={styles.dialogRuleList}>
                      {smartViewChipClassification.excludedResultThresholds.map(
                        (chip) => (
                          <li key={chip.id}>{chip.label}</li>
                        ),
                      )}
                    </ul>
                  </div>
                ) : null}
              </div>

              {saveDialogStaleReason ? (
                <div
                  className={styles.errorBanner}
                  role="alert"
                  data-testid="find-smart-view-stale-notice"
                >
                  <p className={styles.errorText}>{saveDialogStaleReason}</p>
                </div>
              ) : null}

              {smartViewSubmitError &&
              smartViewSubmitError !== saveDialogStaleReason ? (
                <div
                  className={styles.errorBanner}
                  role="alert"
                  data-testid="find-smart-view-error"
                >
                  <p className={styles.errorText}>{smartViewSubmitError}</p>
                </div>
              ) : null}

              <div className={styles.dialogFooter}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={smartViewSubmitting}
                  onClick={handleCloseSaveSmartViewDialog}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={
                    smartViewSubmitting ||
                    !canSaveSmartView ||
                    saveDialogStaleReason !== null
                  }
                  data-testid="find-smart-view-confirm-btn"
                >
                  {smartViewSubmitting ? '保存中…' : '确认保存'}
                </button>
              </div>
            </form>
          ) : null}
        </Dialog>
      ) : null}
    </section>
  )
}
