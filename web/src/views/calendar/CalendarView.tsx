import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { CalendarIcon, Dialog, LibraryIcon, PlusIcon, SaveStatus } from '../../ui/index.ts'
import {
  MONDAY_FIRST_WEEKDAY_HEADERS,
  UNDATED_OCCURRED_LABEL,
  addDays,
  buildCalendarIdentity,
  buildMonthGrid,
  collectAvailableTopics,
  computeDaySummary,
  formatAvailabilityLabel,
  formatCalendarOccurred,
  formatDateHeadingChinese,
  formatEntryKindLabel,
  formatExecutionLabel,
  formatMonthHeadingChinese,
  formatRecordedAtLabel,
  isAssignableUndatedItem,
  isCrossDayCalendarEntry,
  mapCalendarError,
  mondayFirstColumn,
  normalizeDaySummaries,
  parseIsoDate,
  parseYearMonth,
  shiftDateByMonths,
  shiftMonth,
  sortDayEntries,
  sortUndatedEntries,
  validateLiveUndatedAssignTarget,
  yearMonthOf,
} from './calendar-state.ts'
import type {
  CalendarDayEntry,
  CalendarDaySummary,
  CalendarEntryKind,
  CalendarReturnState,
  CalendarTabId,
  CalendarViewProps,
  UndatedItem,
} from './types.ts'
import styles from './calendar.module.css'

const FALLBACK_ISO_DATE = '2026-12-23'
const FALLBACK_YEAR_MONTH = '2026-12'

function resolveInitialDate(
  selectedDate: string | undefined,
  returnState: CalendarReturnState | null | undefined,
  todayDate: string | undefined,
  selectedMonth: string | undefined,
  entriesByDate: Readonly<Record<string, readonly CalendarDayEntry[]>> | undefined,
): string {
  if (selectedDate && parseIsoDate(selectedDate)) return selectedDate
  if (returnState?.selectedDate && parseIsoDate(returnState.selectedDate)) {
    return returnState.selectedDate
  }
  if (todayDate && parseIsoDate(todayDate)) return todayDate
  if (selectedMonth && parseYearMonth(selectedMonth)) return `${selectedMonth}-01`
  if (entriesByDate) {
    const validKeys = Object.keys(entriesByDate)
      .filter((key) => parseIsoDate(key) !== null)
      .sort()
    const latest = validKeys[validKeys.length - 1]
    if (latest) return latest
  }
  return FALLBACK_ISO_DATE
}

function resolveInitialMonth(
  selectedMonth: string | undefined,
  returnState: CalendarReturnState | null | undefined,
  resolvedDate: string,
): string {
  if (selectedMonth && parseYearMonth(selectedMonth)) return selectedMonth
  if (returnState?.selectedMonth && parseYearMonth(returnState.selectedMonth)) {
    return returnState.selectedMonth
  }
  return yearMonthOf(resolvedDate) ?? FALLBACK_YEAR_MONTH
}

function buildReturnStateKey(returnState: CalendarReturnState | null | undefined): string | null {
  if (!returnState) return null
  const safeScrollTop =
    Number.isFinite(returnState.scrollTop) && returnState.scrollTop > 0 ? returnState.scrollTop : 0
  return JSON.stringify([
    returnState.activeTab,
    returnState.selectedMonth,
    returnState.selectedDate,
    returnState.topicFilter,
    returnState.selectedEntryId,
    safeScrollTop,
  ])
}

function resolveKindPillClass(kind: CalendarEntryKind): string {
  switch (kind) {
    case 'experiment':
      return styles.kindExperiment ?? ''
    case 'return_event':
    case 'file_append':
      return styles.kindReturn ?? ''
    case 'discussion':
      return styles.kindDiscussion ?? ''
    case 'observation':
    case 'measurement':
      return styles.kindObservation ?? ''
    case 'plan':
    case 'todo':
    case 'note':
    case 'reservation':
      return styles.kindNeutral ?? ''
  }
}

function buildDayCellAriaLabel(
  isoDate: string,
  summary: CalendarDaySummary | undefined,
  isToday: boolean,
): string {
  const heading = formatDateHeadingChinese(isoDate)
  const parts = [`${heading.fullDate} ${heading.weekdayLabel}`]
  if (isToday) parts.push('今天')
  if (!summary || summary.totalItems === 0) {
    parts.push('暂无记录')
  } else {
    parts.push(`${summary.totalItems} 条事项`)
    if (summary.distinctRunCount > 0) {
      parts.push(`${summary.distinctRunCount} 次独立运行`)
    }
    if (summary.crossDayReturnCount > 0) {
      parts.push(`${summary.crossDayReturnCount} 条跨日回传`)
    }
    if (summary.todoCount > 0) {
      parts.push(`${summary.todoCount} 项待办`)
    }
  }
  return parts.join('，')
}

export function CalendarView({
  calendarKey,
  selectedMonth,
  selectedDate,
  todayDate,
  entriesByDate,
  undatedItems,
  daySummaries,
  activeTab,
  topicFilter,
  availableTopics,
  loading = false,
  offline = false,
  error,
  saveState,
  saveDetail,
  returnState,
  onSelectDate,
  onChangeMonth,
  onTabChange,
  onTopicFilterChange,
  onOpenEntry,
  onOpenOriginRecord,
  onAssignDate,
  onCreateForDate,
  onSwitchToLibrary,
  onRetry,
}: CalendarViewProps) {
  const calendarIdentity = buildCalendarIdentity(calendarKey)
  const validTodayDate = todayDate && parseIsoDate(todayDate) ? todayDate : null

  const isTabControlled = activeTab !== undefined
  const isMonthControlled = selectedMonth !== undefined && parseYearMonth(selectedMonth) !== null
  const isDateControlled = selectedDate !== undefined && parseIsoDate(selectedDate) !== null
  const isTopicControlled = topicFilter !== undefined
  const controlledDateValue = isDateControlled ? selectedDate : null
  const returnStateKey = buildReturnStateKey(returnState)

  const initialDate = resolveInitialDate(
    selectedDate,
    returnState,
    todayDate,
    selectedMonth,
    entriesByDate,
  )
  const initialMonth = resolveInitialMonth(selectedMonth, returnState, initialDate)
  const initialTab: CalendarTabId =
    activeTab ??
    (returnState?.activeTab === 'daily' || returnState?.activeTab === 'undated'
      ? returnState.activeTab
      : 'daily')
  const initialTopic: string | null =
    topicFilter !== undefined ? topicFilter : (returnState?.topicFilter ?? null)

  const [trackedIdentity, setTrackedIdentity] = useState(calendarIdentity)
  const [trackedReturnStateKey, setTrackedReturnStateKey] = useState<string | null>(returnStateKey)
  const [trackedControlledDate, setTrackedControlledDate] = useState<string | null>(
    controlledDateValue,
  )
  const [internalTab, setInternalTab] = useState<CalendarTabId>(initialTab)
  const [internalMonth, setInternalMonth] = useState<string>(initialMonth)
  const [internalDate, setInternalDate] = useState<string>(initialDate)
  const [internalTopicFilter, setInternalTopicFilter] = useState<string | null>(initialTopic)
  const [focusedGridDate, setFocusedGridDate] = useState<string>(initialDate)
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(
    returnState?.selectedEntryId ?? null,
  )
  const [assignTarget, setAssignTarget] = useState<UndatedItem | null>(null)
  const [assignTriggerEl, setAssignTriggerEl] = useState<HTMLElement | null>(null)
  const [assignDateInput, setAssignDateInput] = useState('')
  const [assignValidationError, setAssignValidationError] = useState<string | null>(null)
  const [assignSubmitErrorState, setAssignSubmitErrorState] = useState<{
    message: string
    capturedStaleReason: string | null
  } | null>(null)
  const [assignSubmitting, setAssignSubmitting] = useState(false)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState<{ text: string, seq: number }>({
    text: '',
    seq: 0,
  })

  // Render-phase synchronous state reset on calendarKey identity switch and prop resync (StrictMode-pure: zero ref writes).
  if (trackedIdentity !== calendarIdentity) {
    setTrackedIdentity(calendarIdentity)
    setTrackedReturnStateKey(returnStateKey)
    setTrackedControlledDate(controlledDateValue)
    setInternalTab(initialTab)
    setInternalMonth(initialMonth)
    setInternalDate(initialDate)
    setInternalTopicFilter(initialTopic)
    setFocusedGridDate(initialDate)
    setSelectedEntryId(returnState?.selectedEntryId ?? null)
    setAssignTarget(null)
    setAssignTriggerEl(null)
    setAssignDateInput('')
    setAssignValidationError(null)
    setAssignSubmitErrorState(null)
    setAssignSubmitting(false)
    setActionNotice(null)
    setAnnouncement({ text: '', seq: 0 })
  } else {
    if (trackedReturnStateKey !== returnStateKey) {
      setTrackedReturnStateKey(returnStateKey)
      if (returnState) {
        if (
          !isTabControlled &&
          (returnState.activeTab === 'daily' || returnState.activeTab === 'undated')
        ) {
          setInternalTab(returnState.activeTab)
        }
        const hasValidReturnDate = parseIsoDate(returnState.selectedDate) !== null
        const hasValidReturnMonth = parseYearMonth(returnState.selectedMonth) !== null
        if (!isDateControlled && hasValidReturnDate) {
          setInternalDate(returnState.selectedDate)
          setFocusedGridDate(returnState.selectedDate)
        }
        if (!isMonthControlled) {
          if (hasValidReturnMonth) {
            setInternalMonth(returnState.selectedMonth)
          } else if (hasValidReturnDate) {
            const derivedMonth = yearMonthOf(returnState.selectedDate)
            if (derivedMonth) setInternalMonth(derivedMonth)
          }
        }
        if (!isTopicControlled) {
          setInternalTopicFilter(returnState.topicFilter ?? null)
        }
        setSelectedEntryId(returnState.selectedEntryId ?? null)
      }
    }

    if (trackedControlledDate !== controlledDateValue) {
      setTrackedControlledDate(controlledDateValue)
      if (controlledDateValue !== null) {
        setFocusedGridDate(controlledDateValue)
        if (!isMonthControlled) {
          const nextDateMonth = yearMonthOf(controlledDateValue)
          if (nextDateMonth && nextDateMonth !== internalMonth) {
            setInternalMonth(nextDateMonth)
          }
        }
      }
    }

    if (assignTarget !== null && !onAssignDate && !assignSubmitting) {
      setAssignTarget(null)
      setAssignTriggerEl(null)
      setAssignDateInput('')
      setAssignValidationError(null)
      setAssignSubmitErrorState(null)
    }
  }

  // Refs updated strictly inside layout effects and event handlers.
  const activeIdentityRef = useRef(calendarIdentity)
  const scopeEpochRef = useRef(0)
  const mountedRef = useRef(true)
  const assignSubmittingRef = useRef(false)
  const latestAssignStaleReasonRef = useRef<string | null>(null)
  const pendingGridFocusDateRef = useRef<string | null>(null)
  const restoredReturnKeyRef = useRef<string | null>(null)

  const headingRef = useRef<HTMLHeadingElement>(null)
  const dailyTabRef = useRef<HTMLButtonElement>(null)
  const undatedTabRef = useRef<HTMLButtonElement>(null)
  const timelineContainerRef = useRef<HTMLDivElement>(null)
  const undatedContainerRef = useRef<HTMLDivElement>(null)
  const assignCancelBtnRef = useRef<HTMLButtonElement>(null)
  const assignDateInputRef = useRef<HTMLInputElement>(null)
  const dayButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const entryButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const headingId = useId()
  const dailyTabId = useId()
  const undatedTabId = useId()
  const dailyPanelId = useId()
  const undatedPanelId = useId()
  const topicFilterId = useId()
  const assignInputId = useId()
  const assignHintId = useId()
  const assignErrorId = useId()

  useLayoutEffect(() => {
    if (activeIdentityRef.current !== calendarIdentity) {
      activeIdentityRef.current = calendarIdentity
      scopeEpochRef.current += 1
      assignSubmittingRef.current = false
      pendingGridFocusDateRef.current = null
      restoredReturnKeyRef.current = null
    }
  }, [calendarIdentity])

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scopeEpochRef.current += 1
      assignSubmittingRef.current = false
    }
  }, [])

  const currentTab: CalendarTabId = isTabControlled ? activeTab : internalTab
  const currentDate: string = isDateControlled ? selectedDate : internalDate
  const currentMonth: string = isMonthControlled ? selectedMonth : internalMonth
  const currentTopicFilter: string | null = isTopicControlled ? topicFilter : internalTopicFilter

  const canNavigateMonth = !isMonthControlled || Boolean(onChangeMonth)
  const prevMonthTarget = shiftMonth(currentMonth, -1)
  const nextMonthTarget = shiftMonth(currentMonth, 1)
  const canGoPrevMonth = canNavigateMonth && prevMonthTarget !== currentMonth
  const canGoNextMonth = canNavigateMonth && nextMonthTarget !== currentMonth

  const parsedMonth = parseYearMonth(currentMonth) ?? { year: 2026, month: 12 }
  const monthGridCells = useMemo(
    () => buildMonthGrid(parsedMonth.year, parsedMonth.month),
    [parsedMonth.year, parsedMonth.month],
  )

  const monthGridRows = useMemo(() => {
    const rows: (typeof monthGridCells)[] = []
    for (let i = 0; i < monthGridCells.length; i += 7) {
      rows.push(monthGridCells.slice(i, i + 7))
    }
    return rows
  }, [monthGridCells])

  const summaryMap = useMemo(
    () => normalizeDaySummaries(daySummaries, entriesByDate),
    [daySummaries, entriesByDate],
  )

  const allTopics = useMemo(
    () => collectAvailableTopics(entriesByDate, undatedItems, availableTopics),
    [entriesByDate, undatedItems, availableTopics],
  )

  const rawDayEntries = useMemo(
    () => entriesByDate?.[currentDate] ?? [],
    [entriesByDate, currentDate],
  )

  const filteredDayEntries = useMemo(() => {
    if (!currentTopicFilter) return rawDayEntries
    return rawDayEntries.filter((entry) => entry.topicLabel === currentTopicFilter)
  }, [rawDayEntries, currentTopicFilter])

  const sortedDayEntries = useMemo(
    () => sortDayEntries(filteredDayEntries),
    [filteredDayEntries],
  )

  const selectedDayFullSummary = useMemo(() => {
    if (entriesByDate && Object.prototype.hasOwnProperty.call(entriesByDate, currentDate)) {
      return computeDaySummary(currentDate, rawDayEntries)
    }
    return summaryMap.get(currentDate) ?? computeDaySummary(currentDate, rawDayEntries)
  }, [entriesByDate, currentDate, rawDayEntries, summaryMap])

  const activeDaySummary = useMemo(() => {
    if (!currentTopicFilter) return selectedDayFullSummary
    return computeDaySummary(currentDate, filteredDayEntries)
  }, [currentTopicFilter, selectedDayFullSummary, currentDate, filteredDayEntries])

  const allUndatedSorted = useMemo(
    () => sortUndatedEntries(undatedItems ?? []),
    [undatedItems],
  )

  const visibleUndatedItems = useMemo(() => {
    if (!currentTopicFilter) return allUndatedSorted
    return allUndatedSorted.filter((item) => item.topicLabel === currentTopicFilter)
  }, [allUndatedSorted, currentTopicFilter])

  const effectiveFocusedGridDate = useMemo(() => {
    if (monthGridCells.some((cell) => cell.isoDate === focusedGridDate)) {
      return focusedGridDate
    }
    if (monthGridCells.some((cell) => cell.isoDate === currentDate)) {
      return currentDate
    }
    return `${currentMonth}-01`
  }, [monthGridCells, focusedGridDate, currentDate, currentMonth])

  // Apply deferred keyboard focus inside the calendar grid after month change / render.
  useLayoutEffect(() => {
    const targetIso = pendingGridFocusDateRef.current
    if (!targetIso) return
    const targetBtn = dayButtonRefs.current.get(targetIso)
    if (targetBtn && targetBtn.isConnected) {
      pendingGridFocusDateRef.current = null
      targetBtn.focus()
    } else if (!canNavigateMonth) {
      pendingGridFocusDateRef.current = null
    }
  }, [monthGridCells, focusedGridDate, currentTab, canNavigateMonth])

  // Restore scrollTop & returned entry focus when returning from detail view (gated on !loading).
  const returnRestoreKey = returnStateKey ? `${calendarIdentity}|${returnStateKey}` : null

  useLayoutEffect(() => {
    if (!returnState || !returnRestoreKey) {
      restoredReturnKeyRef.current = null
      return
    }
    if (loading) return
    if (restoredReturnKeyRef.current === returnRestoreKey) return

    const targetContainer =
      currentTab === 'undated' ? undatedContainerRef.current : timelineContainerRef.current
    if (targetContainer && Number.isFinite(returnState.scrollTop)) {
      targetContainer.scrollTop = Math.max(0, returnState.scrollTop)
    }
    if (returnState.selectedEntryId) {
      const targetBtn = entryButtonRefs.current.get(
        `${currentTab}:${returnState.selectedEntryId}`,
      )
      if (targetBtn && targetBtn.isConnected) {
        targetBtn.focus()
      }
    }
    restoredReturnKeyRef.current = returnRestoreKey
  }, [loading, returnState, returnRestoreKey, currentTab, sortedDayEntries, visibleUndatedItems])

  const dateHeading = formatDateHeadingChinese(currentDate)
  const monthHeading = formatMonthHeadingChinese(currentMonth)
  const safeErrorMessage = error !== undefined && error !== null ? mapCalendarError(error) : null

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function buildCurrentReturnState(overrideEntryId?: string | null): CalendarReturnState {
    const activeContainer =
      currentTab === 'undated' ? undatedContainerRef.current : timelineContainerRef.current
    const rawScrollTop = activeContainer?.scrollTop ?? 0
    return {
      activeTab: currentTab,
      selectedMonth: currentMonth,
      selectedDate: currentDate,
      topicFilter: currentTopicFilter,
      selectedEntryId: overrideEntryId !== undefined ? overrideEntryId : selectedEntryId,
      scrollTop: Number.isFinite(rawScrollTop) && rawScrollTop > 0 ? rawScrollTop : 0,
    }
  }

  function handleTabSelect(nextTab: CalendarTabId, shouldFocus = false) {
    if (!isTabControlled) {
      setInternalTab(nextTab)
    }
    if (nextTab !== currentTab) {
      onTabChange?.(nextTab)
    }
    if (shouldFocus) {
      const ref = nextTab === 'daily' ? dailyTabRef.current : undatedTabRef.current
      ref?.focus()
    }
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowLeft' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    event.preventDefault()
    if (event.key === 'Home') {
      handleTabSelect('daily', true)
      return
    }
    if (event.key === 'End') {
      handleTabSelect('undated', true)
      return
    }
    const nextTab: CalendarTabId = currentTab === 'daily' ? 'undated' : 'daily'
    handleTabSelect(nextTab, true)
  }

  function handleChangeMonth(nextYearMonth: string): boolean {
    if (!parseYearMonth(nextYearMonth)) return false
    if (!canNavigateMonth) return false
    if (nextYearMonth === currentMonth) return false
    if (!isMonthControlled) {
      setInternalMonth(nextYearMonth)
    }
    onChangeMonth?.(nextYearMonth)
    announce(`已切换至 ${formatMonthHeadingChinese(nextYearMonth)}`)
    return true
  }

  function handleSelectDate(isoDate: string) {
    const nextMonth = yearMonthOf(isoDate)
    if (!nextMonth) return
    const inCurrentGrid = monthGridCells.some((cell) => cell.isoDate === isoDate)
    if (inCurrentGrid || nextMonth === currentMonth || canNavigateMonth) {
      setFocusedGridDate(isoDate)
    }
    if (!isDateControlled) {
      setInternalDate(isoDate)
    }
    if (!isMonthControlled && nextMonth !== currentMonth) {
      setInternalMonth(nextMonth)
    }
    onSelectDate?.(isoDate, nextMonth)
    if (nextMonth !== currentMonth && canNavigateMonth) {
      onChangeMonth?.(nextMonth)
    }
    if (!isDateControlled || onSelectDate) {
      const heading = formatDateHeadingChinese(isoDate)
      announce(`已选择 ${heading.fullDate} ${heading.weekdayLabel}`)
    }
  }

  function handleJumpToToday() {
    if (!validTodayDate) return
    const todayMonth = yearMonthOf(validTodayDate)
    const todayInCurrentGrid = monthGridCells.some((cell) => cell.isoDate === validTodayDate)
    if (
      todayInCurrentGrid ||
      (todayMonth && (todayMonth === currentMonth || canNavigateMonth))
    ) {
      pendingGridFocusDateRef.current = validTodayDate
    }
    handleSelectDate(validTodayDate)
  }

  function handleGridCellKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    isoDate: string,
    weekday: number,
  ) {
    let targetDate: string | null = null
    switch (event.key) {
      case 'ArrowLeft':
        targetDate = addDays(isoDate, -1)
        break
      case 'ArrowRight':
        targetDate = addDays(isoDate, 1)
        break
      case 'ArrowUp':
        targetDate = addDays(isoDate, -7)
        break
      case 'ArrowDown':
        targetDate = addDays(isoDate, 7)
        break
      case 'Home':
        targetDate = addDays(isoDate, -mondayFirstColumn(weekday))
        break
      case 'End':
        targetDate = addDays(isoDate, 6 - mondayFirstColumn(weekday))
        break
      case 'PageUp':
        targetDate = shiftDateByMonths(isoDate, -1)
        break
      case 'PageDown':
        targetDate = shiftDateByMonths(isoDate, 1)
        break
      default:
        return
    }

    event.preventDefault()
    if (targetDate === isoDate) return

    const inCurrentGrid = monthGridCells.some((cell) => cell.isoDate === targetDate)
    if (inCurrentGrid) {
      setFocusedGridDate(targetDate)
      pendingGridFocusDateRef.current = targetDate
      return
    }

    const targetMonth = yearMonthOf(targetDate)
    if (!targetMonth || targetMonth === currentMonth || !canNavigateMonth) {
      return
    }
    if (handleChangeMonth(targetMonth)) {
      setFocusedGridDate(targetDate)
      pendingGridFocusDateRef.current = targetDate
    }
  }

  function handleTopicFilterChange(nextTopic: string | null) {
    if (!isTopicControlled) {
      setInternalTopicFilter(nextTopic)
    }
    onTopicFilterChange?.(nextTopic)
  }

  function handleOpenEntryClick(entry: CalendarDayEntry | UndatedItem) {
    setSelectedEntryId(entry.entryId)
    onOpenEntry?.(entry, buildCurrentReturnState(entry.entryId))
  }

  function handleOpenOriginClick(entry: CalendarDayEntry) {
    if (!entry.originRecordId) return
    setSelectedEntryId(entry.entryId)
    onOpenOriginRecord?.(
      entry.originRecordId,
      entry.originDate,
      buildCurrentReturnState(entry.entryId),
    )
  }

  const assignTargetValidation = useMemo(
    () =>
      assignTarget !== null
        ? validateLiveUndatedAssignTarget(assignTarget, undatedItems)
        : null,
    [assignTarget, undatedItems],
  )
  const assignStaleReason =
    assignTargetValidation && !assignTargetValidation.ok
      ? assignTargetValidation.message
      : null

  useLayoutEffect(() => {
    latestAssignStaleReasonRef.current = assignStaleReason
  }, [assignStaleReason])

  const activeAssignAlert = (() => {
    if (!assignSubmitting && assignStaleReason !== null) {
      if (
        assignSubmitErrorState &&
        assignSubmitErrorState.capturedStaleReason === assignStaleReason
      ) {
        return assignSubmitErrorState.message
      }
      return assignStaleReason
    }
    return assignSubmitErrorState?.message ?? assignValidationError
  })()

  function setAssignSubmitError(message: string | null) {
    if (message === null) {
      setAssignSubmitErrorState(null)
      return
    }
    setAssignSubmitErrorState({
      message,
      capturedStaleReason: latestAssignStaleReasonRef.current,
    })
  }

  function handleOpenAssignDialog(item: UndatedItem, triggerButton: HTMLElement | null) {
    if (!onAssignDate || !isAssignableUndatedItem(item)) return
    setAssignTarget({
      ...item,
      occurred: { ...item.occurred },
    })
    setAssignTriggerEl(triggerButton)
    // NEVER pre-fill or auto-guess occurred date from recordedAt.
    setAssignDateInput('')
    setAssignValidationError(null)
    setAssignSubmitError(null)
    setActionNotice(null)
  }

  function handleCloseAssignDialog() {
    if (assignSubmittingRef.current) return
    setAssignTarget(null)
    setAssignDateInput('')
    setAssignValidationError(null)
    setAssignSubmitError(null)
  }

  async function submitAssignDate() {
    if (!assignTarget || !onAssignDate || assignSubmittingRef.current) return

    const liveCheck = validateLiveUndatedAssignTarget(assignTarget, undatedItems)
    if (!liveCheck.ok) {
      setAssignValidationError(null)
      setAssignSubmitError(liveCheck.message)
      return
    }

    const trimmed = assignDateInput.trim()
    if (!parseIsoDate(trimmed)) {
      setAssignValidationError('请输入有效的公历日期（格式 YYYY-MM-DD），系统不会自动推断发生日期。')
      setAssignSubmitError(null)
      assignDateInputRef.current?.focus()
      return
    }

    const identityAtStart = activeIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const targetSnapshot = liveCheck.liveItem

    assignSubmittingRef.current = true
    setAssignSubmitting(true)
    setAssignValidationError(null)
    setAssignSubmitError(null)

    try {
      await onAssignDate(targetSnapshot, trimmed)
      if (
        !mountedRef.current ||
        activeIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart
      ) {
        return
      }
      assignSubmittingRef.current = false
      setAssignSubmitting(false)
      setAssignTarget(null)
      setAssignDateInput('')
      setActionNotice(`已提交将「${targetSnapshot.title}」的发生日期补录为 ${trimmed}，请以最新同步结果为准。`)
      announce(`已提交补录发生日期 ${trimmed}`)
    } catch (submitErr) {
      if (
        !mountedRef.current ||
        activeIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart
      ) {
        return
      }
      assignSubmittingRef.current = false
      setAssignSubmitting(false)
      setAssignSubmitError(mapCalendarError(submitErr))
    }
  }

  function handleAssignDateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submitAssignDate()
  }

  const isChoresOnlyDay =
    activeDaySummary.totalItems > 0 && activeDaySummary.distinctRunCount === 0

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      data-testid="calendar-view"
      data-calendar-date={currentDate}
      data-calendar-month={currentMonth}
    >
      <header className={styles.topBar}>
        <div className={styles.headingBlock}>
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className={styles.pageTitle}>
            每日记录 / {dateHeading.shortDate}
          </h2>
          <p className={styles.pageSubtitle}>
            按实际发生日期归档，未记具体时刻时保留原始顺序；同日可跨课题，只有文件或杂事的一天也可独立留存。
          </p>
        </div>

        <div className={styles.topActions}>
          {saveState && (
            <SaveStatus value={saveState} detail={saveDetail} onRetry={onRetry} />
          )}
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={!onCreateForDate}
            aria-label={`为 ${dateHeading.fullDate} 补记一条`}
            onClick={() => onCreateForDate?.(currentDate, currentTopicFilter)}
          >
            <PlusIcon size={18} />
            <span>补记一条</span>
          </button>
        </div>
      </header>

      {offline && (
        <div className={styles.offlineBanner} role="status">
          当前处于离线状态，仅展示本机已缓存的每日记录；未同步更改将在恢复连接后核对。
        </div>
      )}

      {safeErrorMessage && (
        <div className={styles.errorBanner} role="alert" data-testid="calendar-error-banner">
          <span>{safeErrorMessage}</span>
          {onRetry && (
            <button type="button" className={styles.secondaryBtn} onClick={onRetry}>
              重试加载
            </button>
          )}
        </div>
      )}

      {actionNotice && (
        <div className={styles.noticeBanner} role="status">
          {actionNotice}
        </div>
      )}

      <div className={styles.tablistWrap}>
        <div
          role="tablist"
          aria-label="每日浏览与日期待补视图"
          className={styles.tablist}
        >
          <button
            ref={dailyTabRef}
            id={dailyTabId}
            type="button"
            role="tab"
            aria-selected={currentTab === 'daily'}
            aria-controls={dailyPanelId}
            tabIndex={currentTab === 'daily' ? 0 : -1}
            className={styles.tabBtn}
            onClick={() => handleTabSelect('daily')}
            onKeyDown={handleTabKeyDown}
          >
            <CalendarIcon size={18} />
            <span>按日浏览</span>
          </button>

          <button
            ref={undatedTabRef}
            id={undatedTabId}
            type="button"
            role="tab"
            aria-selected={currentTab === 'undated'}
            aria-controls={undatedPanelId}
            tabIndex={currentTab === 'undated' ? 0 : -1}
            className={styles.tabBtn}
            onClick={() => handleTabSelect('undated')}
            onKeyDown={handleTabKeyDown}
          >
            <span>日期待补</span>
            <span
              className={`${styles.tabBadge} ${allUndatedSorted.length === 0 ? styles.tabBadgeZero : ''}`}
              data-testid="undated-count-badge"
            >
              {allUndatedSorted.length}
            </span>
          </button>
        </div>

        <div className={styles.filterRow}>
          <label htmlFor={topicFilterId} className={styles.filterLabel}>
            课题筛选
          </label>
          <select
            id={topicFilterId}
            className={styles.topicSelect}
            value={currentTopicFilter ?? ''}
            onChange={(event) => {
              const next = event.target.value
              handleTopicFilterChange(next.length > 0 ? next : null)
            }}
          >
            <option value="">全部课题</option>
            {allTopics.map((topic) => (
              <option key={topic} value={topic}>
                {topic}
              </option>
            ))}
          </select>
          {currentTopicFilter && (
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => handleTopicFilterChange(null)}
            >
              清除筛选
            </button>
          )}
        </div>
      </div>

      {/* Tab Panel 1: 按日浏览 */}
      <div
        id={dailyPanelId}
        role="tabpanel"
        aria-labelledby={dailyTabId}
        hidden={currentTab !== 'daily'}
        className={styles.tabPanel}
      >
        <div className={styles.dailyLayout}>
          <aside className={styles.calendarCard} aria-label="月份日历导航">
            <div className={styles.monthHeader}>
              <button
                type="button"
                className={styles.navIconBtn}
                aria-label="上个月"
                disabled={!canGoPrevMonth}
                onClick={() => handleChangeMonth(prevMonthTarget)}
              >
                ‹
              </button>
              <h3 className={styles.monthTitle} data-testid="calendar-month-heading">
                {monthHeading}
              </h3>
              <button
                type="button"
                className={styles.navIconBtn}
                aria-label="下个月"
                disabled={!canGoNextMonth}
                onClick={() => handleChangeMonth(nextMonthTarget)}
              >
                ›
              </button>
            </div>

            <div className={styles.monthTools}>
              <button
                type="button"
                className={styles.todayBtn}
                disabled={!validTodayDate}
                onClick={handleJumpToToday}
              >
                {validTodayDate ? `回到今天 (${validTodayDate.slice(5)})` : '未指定今天日期'}
              </button>

              <div className={styles.legendRow} aria-hidden="true">
                <span className={styles.legendItem}>
                  <span className={styles.legendDotRun} />
                  运行
                </span>
                <span className={styles.legendItem}>
                  <span className={styles.legendDotReturn} />
                  回传
                </span>
                <span className={styles.legendItem}>
                  <span className={styles.legendDotItem} />
                  事项
                </span>
              </div>
            </div>

            <div
              role="grid"
              aria-label={`${monthHeading}日历`}
              className={styles.calendarGrid}
            >
              <div role="row" className={styles.weekdayRow}>
                {MONDAY_FIRST_WEEKDAY_HEADERS.map((col) => (
                  <div
                    key={col.short}
                    role="columnheader"
                    aria-label={col.full}
                    className={styles.weekdayCell}
                  >
                    {col.short}
                  </div>
                ))}
              </div>

              {monthGridRows.map((week, rowIndex) => (
                <div key={`week-${rowIndex}`} role="row" className={styles.weekRow}>
                  {week.map((cell) => {
                    const summary = summaryMap.get(cell.isoDate)
                    const isSelected = cell.isoDate === currentDate
                    const isToday = validTodayDate !== null && cell.isoDate === validTodayDate
                    const isRovingTabStop = cell.isoDate === effectiveFocusedGridDate
                    const hasItems = Boolean(summary && summary.totalItems > 0)
                    const hasRuns = Boolean(summary && summary.distinctRunCount > 0)
                    const hasReturns = Boolean(summary && summary.crossDayReturnCount > 0)

                    const classNames = [
                      styles.dayBtn,
                      !cell.inCurrentMonth ? styles.dayBtnOutside : '',
                      isToday ? styles.dayBtnToday : '',
                      isSelected ? styles.dayBtnSelected : '',
                    ]
                      .filter(Boolean)
                      .join(' ')

                    return (
                      <div key={cell.isoDate} role="gridcell" className={styles.gridCell}>
                        <button
                          ref={(node) => {
                            if (node) {
                              dayButtonRefs.current.set(cell.isoDate, node)
                            } else {
                              dayButtonRefs.current.delete(cell.isoDate)
                            }
                          }}
                          type="button"
                          className={classNames}
                          tabIndex={isRovingTabStop ? 0 : -1}
                          aria-pressed={isSelected}
                          aria-current={isToday ? 'date' : undefined}
                          aria-label={buildDayCellAriaLabel(cell.isoDate, summary, isToday)}
                          data-date={cell.isoDate}
                          onClick={() => handleSelectDate(cell.isoDate)}
                          onFocus={() => setFocusedGridDate(cell.isoDate)}
                          onKeyDown={(event) =>
                            handleGridCellKeyDown(event, cell.isoDate, cell.weekday)
                          }
                        >
                          <span className={styles.dayNumber}>{cell.day}</span>
                          <span className={styles.dayIndicators} aria-hidden="true">
                            {hasRuns && <span className={styles.dayDotRun} />}
                            {hasReturns && <span className={styles.dayDotReturn} />}
                            {hasItems && !hasRuns && !hasReturns && (
                              <span className={styles.dayDotItem} />
                            )}
                            {summary && summary.totalItems > 0 && (
                              <span className={styles.dayCountHint}>{summary.totalItems}</span>
                            )}
                          </span>
                        </button>
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          </aside>

          <div
            ref={timelineContainerRef}
            className={styles.timelineColumn}
            data-testid="daily-timeline-panel"
          >
            <div className={styles.dayHeader}>
              <div className={styles.dayHeaderInfo}>
                <h3 className={styles.dayTitle} data-testid="selected-day-heading">
                  {dateHeading.shortDate} · {dateHeading.weekdayLabel}
                </h3>
                <p className={styles.daySummaryText} data-testid="selected-day-summary">
                  {activeDaySummary.totalItems} 条事项 / {activeDaySummary.distinctRunCount} 次新实验 /{' '}
                  {activeDaySummary.todoCount} 项待办
                  {activeDaySummary.crossDayReturnCount > 0
                    ? ` / ${activeDaySummary.crossDayReturnCount} 条跨日回传`
                    : ''}
                </p>
              </div>

              <div className={styles.dayHeaderActions}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={!onSwitchToLibrary}
                  onClick={() =>
                    onSwitchToLibrary?.({
                      selectedDate: currentDate,
                      topicFilter: currentTopicFilter,
                    })
                  }
                >
                  <LibraryIcon size={17} />
                  <span>按课题浏览</span>
                </button>
              </div>
            </div>

            <div className={styles.runCountBanner} data-testid="distinct-run-banner">
              <p className={styles.runCountTitle}>
                独立运行计数（按运行 ID 去重）：当日 {activeDaySummary.distinctRunCount} 次
              </p>
              <p className={styles.runCountNote}>
                同一运行多次引用、跨日回传、文件追加、讨论与预约均不增加运行次数。
              </p>
            </div>

            {isChoresOnlyDay && (
              <p className={styles.choresOnlyNote} data-testid="chores-only-banner">
                当日无新增实验运行（仅保留文件追加、讨论、待办或日常事务记录）。
              </p>
            )}

            {loading ? (
              <div className={styles.loadingBox} role="progressbar" aria-label="正在加载当日记录">
                正在加载 {dateHeading.fullDate} 的记录…
              </div>
            ) : sortedDayEntries.length === 0 ? (
              <div className={styles.emptyState} data-testid="daily-empty-state">
                <h4 className={styles.emptyTitle}>
                  {currentTopicFilter
                    ? `课题「${currentTopicFilter}」在 ${dateHeading.shortDate} 暂无记录`
                    : `${dateHeading.shortDate} 暂无记录`}
                </h4>
                <p className={styles.emptyDesc}>
                  {currentTopicFilter
                    ? '你可以清除课题筛选查看当日全部事项，或直接为该课题补记一条记录。'
                    : '这一天还没有记录实验、观察、文件或待办。你可以随时补记一条，或切换到其他日期查看。'}
                </p>
                <div className={styles.entryActions}>
                  {currentTopicFilter && (
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={() => handleTopicFilterChange(null)}
                    >
                      清除课题筛选
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.subtleBtn}
                    disabled={!onCreateForDate}
                    onClick={() => onCreateForDate?.(currentDate, currentTopicFilter)}
                  >
                    <PlusIcon size={16} />
                    <span>补记一条</span>
                  </button>
                </div>
              </div>
            ) : (
              <ol className={styles.timelineList} data-testid="daily-entry-list">
                {sortedDayEntries.map((entry) => {
                  const isCrossDay = isCrossDayCalendarEntry(entry)
                  const isSelectedEntry = selectedEntryId === entry.entryId
                  const originLabel =
                    entry.originRecordCode ?? entry.originRecordId ?? '原实验'
                  const cardClasses = [
                    styles.entryCard,
                    isCrossDay ? styles.entryCardCrossDay : '',
                    isSelectedEntry ? styles.entryCardSelected : '',
                  ]
                    .filter(Boolean)
                    .join(' ')

                  const openActionLabel =
                    entry.entryKind === 'discussion' ? '查看依据' : '查看记录'

                  return (
                    <li
                      key={entry.entryId}
                      className={cardClasses}
                      data-testid={`calendar-entry-${entry.entryId}`}
                      data-cross-day={isCrossDay ? 'true' : 'false'}
                      data-selected={isSelectedEntry ? 'true' : 'false'}
                    >
                      <div className={styles.entryTopRow}>
                        <div className={styles.entryMetaPills}>
                          <span
                            className={`${styles.kindPill} ${resolveKindPillClass(entry.entryKind)}`}
                          >
                            {formatEntryKindLabel(entry.entryKind)}
                          </span>
                          {entry.code && <span className={styles.codePill}>{entry.code}</span>}
                          {entry.execution && (
                            <span className={styles.statusPill}>
                              {formatExecutionLabel(entry.execution)}
                            </span>
                          )}
                          {entry.availability && (
                            <span
                              className={`${styles.statusPill} ${
                                entry.availability === 'external'
                                  ? styles.availabilityExternal
                                  : entry.availability === 'missing'
                                    ? styles.availabilityMissing
                                    : ''
                              }`}
                            >
                              {formatAvailabilityLabel(entry.availability)}
                            </span>
                          )}
                        </div>

                        {entry.topicLabel && (
                          <span className={styles.topicTag}>{entry.topicLabel}</span>
                        )}
                      </div>

                      <h4 className={styles.entryTitle}>{entry.title}</h4>

                      {entry.summary && <p className={styles.entrySummary}>{entry.summary}</p>}

                      {isCrossDay && (
                        <p
                          className={styles.crossDayCallout}
                          data-testid={`cross-day-note-${entry.entryId}`}
                        >
                          关联 {originLabel}，原实验日期仍为 {entry.originDate ?? '原发生日'}（不增加运行次数）
                        </p>
                      )}

                      <div className={styles.entryFooter}>
                        <div className={styles.timeMetaGroup}>
                          <span className={styles.timeBadge}>
                            {formatCalendarOccurred(entry.occurred)}
                          </span>
                          <span>录入时间：{formatRecordedAtLabel(entry.recordedAt)}</span>
                        </div>

                        <div className={styles.entryActions}>
                          {isCrossDay && entry.originRecordId && (
                            <button
                              type="button"
                              className={styles.originBtn}
                              disabled={!onOpenOriginRecord}
                              aria-label={`打开原实验 ${originLabel}`}
                              onClick={() => handleOpenOriginClick(entry)}
                            >
                              打开原实验
                            </button>
                          )}

                          <button
                            ref={(node) => {
                              const refKey = `daily:${entry.entryId}`
                              if (node) {
                                entryButtonRefs.current.set(refKey, node)
                              } else {
                                entryButtonRefs.current.delete(refKey)
                              }
                            }}
                            type="button"
                            className={styles.secondaryBtn}
                            disabled={!onOpenEntry}
                            aria-label={`${openActionLabel} ${entry.title}`}
                            onClick={() => handleOpenEntryClick(entry)}
                          >
                            {openActionLabel}
                          </button>
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ol>
            )}

            <p className={styles.principleNote}>
              一次跨天实验沿用原编号。今天的回传可从昨天的实验进入，也可从今天的记录回到昨天。按运行编号去重计数。
            </p>
          </div>
        </div>
      </div>

      {/* Tab Panel 2: 日期待补 */}
      <div
        id={undatedPanelId}
        role="tabpanel"
        aria-labelledby={undatedTabId}
        hidden={currentTab !== 'undated'}
        className={styles.tabPanel}
      >
        <div
          ref={undatedContainerRef}
          className={styles.undatedPanelInner}
          data-testid="undated-panel"
        >
          <div className={styles.undatedBanner}>
            <h3 className={styles.undatedBannerTitle}>
              发生日期未知（系统未根据录入或上传时间推断发生日）
            </h3>
            <p className={styles.undatedBannerDesc}>
              共 {allUndatedSorted.length} 条待补日期记录，当前按录入时间倒序展示。您可以直接打开查阅，或在核实后手动补充发生日期。
            </p>
          </div>

          {loading ? (
            <div className={styles.loadingBox} role="progressbar" aria-label="正在加载日期待补列表">
              正在加载日期待补记录…
            </div>
          ) : visibleUndatedItems.length === 0 ? (
            <div className={styles.emptyState} data-testid="undated-empty-state">
              <h4 className={styles.emptyTitle}>
                {currentTopicFilter
                  ? `课题「${currentTopicFilter}」下暂无日期待补记录`
                  : '当前没有日期待补的记录'}
              </h4>
              <p className={styles.emptyDesc}>
                {currentTopicFilter
                  ? '可清除课题筛选查看全部待补日期条目。'
                  : '若您后续录入未确定发生日期的历史笔记或扫描件，它们会保留在此处并按录入时间可查。'}
              </p>
              {currentTopicFilter && (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => handleTopicFilterChange(null)}
                >
                  清除课题筛选
                </button>
              )}
            </div>
          ) : (
            <ol className={styles.undatedList} data-testid="undated-entry-list">
              {visibleUndatedItems.map((item) => {
                const isSelectedEntry = selectedEntryId === item.entryId
                const cardClasses = [
                  styles.entryCard,
                  isSelectedEntry ? styles.entryCardSelected : '',
                ]
                  .filter(Boolean)
                  .join(' ')

                return (
                  <li
                    key={item.entryId}
                    className={cardClasses}
                    data-testid={`undated-entry-${item.entryId}`}
                    data-selected={isSelectedEntry ? 'true' : 'false'}
                  >
                    <div className={styles.entryTopRow}>
                      <div className={styles.entryMetaPills}>
                        <span
                          className={`${styles.kindPill} ${resolveKindPillClass(item.entryKind)}`}
                        >
                          {formatEntryKindLabel(item.entryKind)}
                        </span>
                        {item.code && <span className={styles.codePill}>{item.code}</span>}
                        <span className={styles.undatedOccurredBadge}>
                          {UNDATED_OCCURRED_LABEL}
                        </span>
                        {item.availability && (
                          <span
                            className={`${styles.statusPill} ${
                              item.availability === 'external'
                                ? styles.availabilityExternal
                                : item.availability === 'missing'
                                  ? styles.availabilityMissing
                                  : ''
                            }`}
                          >
                            {formatAvailabilityLabel(item.availability)}
                          </span>
                        )}
                      </div>

                      {item.topicLabel && (
                        <span className={styles.topicTag}>{item.topicLabel}</span>
                      )}
                    </div>

                    <h4 className={styles.entryTitle}>{item.title}</h4>

                    {item.summary && <p className={styles.entrySummary}>{item.summary}</p>}

                    <div className={styles.entryFooter}>
                      <div className={styles.timeMetaGroup}>
                        <span className={styles.timeBadge}>
                          {formatCalendarOccurred(item.occurred)}
                        </span>
                        <span>录入时间：{formatRecordedAtLabel(item.recordedAt)}</span>
                      </div>

                      <div className={styles.entryActions}>
                        <button
                          type="button"
                          className={styles.subtleBtn}
                          disabled={!onAssignDate || !isAssignableUndatedItem(item)}
                          aria-label={`补充发生日期 ${item.title}`}
                          onClick={(event) =>
                            handleOpenAssignDialog(item, event.currentTarget)
                          }
                        >
                          补充发生日期
                        </button>

                        <button
                          ref={(node) => {
                            const refKey = `undated:${item.entryId}`
                            if (node) {
                              entryButtonRefs.current.set(refKey, node)
                            } else {
                              entryButtonRefs.current.delete(refKey)
                            }
                          }}
                          type="button"
                          className={styles.secondaryBtn}
                          disabled={!onOpenEntry}
                          aria-label={`打开记录 ${item.title}`}
                          onClick={() => handleOpenEntryClick(item)}
                        >
                          打开记录
                        </button>
                      </div>
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
        </div>
      </div>

      <Dialog
        open={assignTarget !== null}
        title={assignTarget ? `补充发生日期：${assignTarget.title}` : '补充发生日期'}
        description="请手动输入核实后的实际发生日期（精确到日）。系统不会根据录入时间自动猜测或填充日期。"
        dismissible={!assignSubmitting}
        onClose={handleCloseAssignDialog}
        initialFocusRef={assignCancelBtnRef}
        returnFocusTo={assignTriggerEl}
        getFallbackFocusTarget={() =>
          undatedTabRef.current ?? dailyTabRef.current ?? headingRef.current
        }
        footer={
          <div className={styles.dialogFooter}>
            <button
              ref={assignCancelBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={assignSubmitting}
              onClick={handleCloseAssignDialog}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={assignSubmitting || !onAssignDate || assignStaleReason !== null}
              onClick={() => void submitAssignDate()}
            >
              {assignSubmitting ? '提交中…' : '确认补录日期'}
            </button>
          </div>
        }
      >
        <form
          id={`${assignInputId}-form`}
          className={styles.dialogForm}
          onSubmit={handleAssignDateSubmit}
          noValidate
        >
          {assignTarget && (
            <p className={styles.dialogHint}>
              原录入时间：{formatRecordedAtLabel(assignTarget.recordedAt)}（仅供参考，不作为默认发生日）
            </p>
          )}
          <div className={styles.dialogField}>
            <label htmlFor={assignInputId} className={styles.dialogLabel}>
              实际发生日期（YYYY-MM-DD）
            </label>
            <p id={assignHintId} className={styles.dialogHint}>
              仅精确到日，不自动补造具体时刻（不会写入 00:00）。
            </p>
            <input
              ref={assignDateInputRef}
              id={assignInputId}
              type="date"
              className={styles.dateInput}
              value={assignDateInput}
              disabled={assignSubmitting}
              aria-describedby={
                activeAssignAlert
                  ? `${assignHintId} ${assignErrorId}`
                  : assignHintId
              }
              aria-invalid={Boolean(activeAssignAlert) || undefined}
              onChange={(event) => {
                setAssignDateInput(event.target.value)
                setAssignValidationError(null)
                setAssignSubmitError(null)
              }}
            />
          </div>

          {activeAssignAlert && (
            <p id={assignErrorId} role="alert" className={styles.dialogError}>
              {activeAssignAlert}
            </p>
          )}
        </form>
      </Dialog>

      <div className="eln-visually-hidden" aria-live="polite" aria-atomic="true">
        {announcement.seq > 0 ? announcement.text : ''}
      </div>
    </section>
  )
}
