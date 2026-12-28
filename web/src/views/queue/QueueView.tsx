import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Dialog,
  FailedAlertIcon,
  LocalDeviceIcon,
  SaveStatus,
  SyncedCheckIcon,
  type DialogCloseReason,
} from '../../ui/index.ts'
import {
  QUEUE_FILTER_OPTIONS,
  SESSION_PAUSED_BANNER_MESSAGE,
  STATE_INCONSISTENCY_WARNING,
  buildDisplaySaveStatus,
  buildQueueDiscardBindingSignature,
  buildQueueIdentity,
  canOfferSwitchToExternal,
  canShowDiscardLocal,
  computeFilterCounts,
  computeItemLocalPendingBytes,
  computeQueueSummary,
  extractAllowlistedQueueErrorCode,
  filterQueueItems,
  formatQueueBytes,
  formatQueueItemKind,
  formatQueueTimestamp,
  formatSlotStatusLabel,
  getItemEffectiveErrorCode,
  getItemSlotMetrics,
  hasSessionErrorInItems,
  isExternalFallbackErrorCode,
  isItemActuallyComplete,
  isItemRetryable,
  isItemStateInconsistent,
  isSessionErrorCode,
  mapQueueError,
} from './queue-state.ts'
import type {
  QueueFileSlotState,
  QueueFileSlotStatus,
  QueueFilter,
  SyncQueueItem,
} from './types.ts'
import styles from './queue.module.css'

export type QueueViewProps = {
  queueKey?: string | number | null | undefined
  items: readonly SyncQueueItem[]
  offline?: boolean | undefined
  sessionExpired?: boolean | undefined
  lastSyncedAt?: string | null | undefined
  filter?: QueueFilter | undefined
  loading?: boolean | undefined
  error?: unknown | undefined
  onFilterChange?: ((next: QueueFilter) => void) | undefined
  onRetryItem?:
    | ((item: SyncQueueItem, slot?: QueueFileSlotStatus | undefined) => Promise<void> | void)
    | undefined
  onRetryAllFailed?: ((items: readonly SyncQueueItem[]) => Promise<void> | void) | undefined
  onCancelItem?: ((item: SyncQueueItem) => Promise<void> | void) | undefined
  onInspectConflict?: ((item: SyncQueueItem) => void) | undefined
  onOpenItem?:
    | ((item: SyncQueueItem, trigger?: HTMLButtonElement | undefined) => void)
    | undefined
  onSwitchToExternal?:
    | ((item: SyncQueueItem, slot?: QueueFileSlotStatus | undefined) => Promise<void> | void)
    | undefined
  onDiscardLocalItem?: ((item: SyncQueueItem) => Promise<void> | void) | undefined
  onOpenAccount?: (() => void) | undefined
  onRefresh?: (() => Promise<void> | void) | undefined
}

type DiscardConfirmState = {
  item: SyncQueueItem
  targetSignature: string
  trigger: HTMLButtonElement | null
}

function slotBadgeClass(status: QueueFileSlotState): string {
  switch (status) {
    case 'verified':
      return styles.badgeSuccess ?? ''
    case 'uploading':
      return styles.badgeInfo ?? ''
    case 'pending':
      return styles.badgeWarning ?? ''
    case 'failed':
      return styles.badgeDanger ?? ''
    case 'external_only':
      return styles.badgeInfo ?? ''
    default:
      return styles.badgeDanger ?? ''
  }
}

function progressToneForItem(
  item: SyncQueueItem,
  actuallyComplete: boolean,
  inconsistent: boolean,
  failedSlots: number,
  pendingSlots: number,
): 'success' | 'danger' | 'amber' | 'info' {
  if (inconsistent || failedSlots > 0 || item.saveState.state === 'failed') return 'danger'
  if (actuallyComplete) return 'success'
  if (item.saveState.state === 'syncing') return 'info'
  if (pendingSlots > 0) return 'amber'
  return 'info'
}

export function QueueView({
  queueKey,
  items,
  offline = false,
  sessionExpired = false,
  lastSyncedAt = null,
  filter,
  loading = false,
  error,
  onFilterChange,
  onRetryItem,
  onRetryAllFailed,
  onCancelItem,
  onInspectConflict,
  onOpenItem,
  onSwitchToExternal,
  onDiscardLocalItem,
  onOpenAccount,
  onRefresh,
}: QueueViewProps) {
  const queueIdentity = buildQueueIdentity(queueKey)

  const [trackedIdentity, setTrackedIdentity] = useState(queueIdentity)
  const [scopeEpoch, setScopeEpoch] = useState(1)
  const [internalFilter, setInternalFilter] = useState<QueueFilter>('all')
  const [busyItemIds, setBusyItemIds] = useState<readonly string[]>([])
  const [busyBatch, setBusyBatch] = useState(false)
  const [busyRefresh, setBusyRefresh] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [itemErrors, setItemErrors] = useState<Readonly<Record<string, string>>>({})
  const [sessionLockedByAction, setSessionLockedByAction] = useState(false)
  const [discardConfirm, setDiscardConfirm] = useState<DiscardConfirmState | null>(null)
  const [discardBusy, setDiscardBusy] = useState(false)
  const [discardError, setDiscardError] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState<{ text: string, seq: number }>({
    text: '',
    seq: 0,
  })

  const liveDiscardTarget =
    discardConfirm !== null
      ? (items.find((entry) => entry.id === discardConfirm.item.id) ?? null)
      : null
  const discardTargetMatches =
    discardConfirm !== null &&
    liveDiscardTarget !== null &&
    buildQueueDiscardBindingSignature(liveDiscardTarget) === discardConfirm.targetSignature

  // Render-phase synchronous hard reset on queueKey identity switch.
  // 100% StrictMode-pure: zero ref reads or writes during render.
  if (!Object.is(trackedIdentity, queueIdentity)) {
    setTrackedIdentity(queueIdentity)
    setScopeEpoch((prev) => prev + 1)
    setInternalFilter('all')
    setBusyItemIds([])
    setBusyBatch(false)
    setBusyRefresh(false)
    setActionError(null)
    setItemErrors({})
    setSessionLockedByAction(false)
    setDiscardConfirm(null)
    setDiscardBusy(false)
    setDiscardError(null)
    setAnnouncement({ text: '', seq: 0 })
  } else if (
    discardConfirm !== null &&
    !discardBusy &&
    (!liveDiscardTarget ||
      !discardTargetMatches ||
      !canShowDiscardLocal(liveDiscardTarget) ||
      busyBatch ||
      busyItemIds.includes(liveDiscardTarget.id))
  ) {
    setDiscardConfirm(null)
    setDiscardError(null)
  }

  const mountedRef = useRef(false)
  const scopeEpochRef = useRef(scopeEpoch)
  const latestItemsRef = useRef(items)
  const inFlightItemsRef = useRef<Set<string>>(new Set())
  const inFlightBatchRef = useRef(false)
  const inFlightRefreshRef = useRef(false)
  const inFlightDiscardRef = useRef(false)

  const headingRef = useRef<HTMLHeadingElement>(null)
  const cancelDiscardBtnRef = useRef<HTMLButtonElement>(null)
  const discardDialogBodyRef = useRef<HTMLDivElement>(null)
  const filterBtnRefs = useRef<Map<QueueFilter, HTMLButtonElement>>(new Map())

  const headingId = useId()
  const progressIdPrefix = useId()

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    latestItemsRef.current = items
  }, [items])

  useLayoutEffect(() => {
    scopeEpochRef.current = scopeEpoch
    inFlightItemsRef.current.clear()
    inFlightBatchRef.current = false
    inFlightRefreshRef.current = false
    inFlightDiscardRef.current = false
  }, [scopeEpoch])

  // Prevent repeated native Escape close-watcher bypasses while destructive discard is submitting.
  useLayoutEffect(() => {
    if (!discardBusy) return
    const dialogEl = discardDialogBodyRef.current?.closest('dialog')
    if (!dialogEl) return
    dialogEl.setAttribute('closedby', 'none')
    const handleNativeClose = () => {
      if (!mountedRef.current || !inFlightDiscardRef.current || !dialogEl.isConnected) return
      if (!dialogEl.open) {
        if (typeof dialogEl.showModal === 'function') {
          dialogEl.showModal()
        } else {
          dialogEl.setAttribute('open', '')
        }
      }
    }
    dialogEl.addEventListener('close', handleNativeClose)
    return () => {
      dialogEl.removeEventListener('close', handleNativeClose)
      if (dialogEl.isConnected) {
        dialogEl.setAttribute('closedby', 'any')
      }
    }
  }, [discardBusy])

  useLayoutEffect(() => {
    if (!discardBusy) return
    const dialogEl = discardDialogBodyRef.current?.closest('dialog')
    if (dialogEl && dialogEl.getAttribute('closedby') !== 'none') {
      dialogEl.setAttribute('closedby', 'none')
    }
  })

  const activeFilter: QueueFilter = filter ?? internalFilter
  const summary = useMemo(() => computeQueueSummary(items), [items])
  const filterCounts = useMemo(() => computeFilterCounts(items), [items])
  const filteredItems = useMemo(
    () => filterQueueItems(items, activeFilter),
    [items, activeFilter],
  )
  const retryableItems = useMemo(() => items.filter(isItemRetryable), [items])

  const isSessionLocked =
    Boolean(sessionExpired) ||
    hasSessionErrorInItems(items) ||
    isSessionErrorCode(extractAllowlistedQueueErrorCode(error)) ||
    sessionLockedByAction
  const hasExternalErrorProp =
    error !== undefined && error !== null && error !== '' && error !== false
  const mappedPropError = hasExternalErrorProp ? mapQueueError(error).message : null
  const topErrorMessage = actionError ?? mappedPropError

  const pendingOnlyCount = filterCounts.pending
  const hasAnyBusyItem = busyItemIds.length > 0
  const batchRetryDisabled =
    offline ||
    isSessionLocked ||
    !onRetryAllFailed ||
    retryableItems.length === 0 ||
    busyBatch ||
    hasAnyBusyItem ||
    loading

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function handleSelectFilter(nextFilter: QueueFilter) {
    if (filter === undefined) {
      setInternalFilter(nextFilter)
    }
    onFilterChange?.(nextFilter)
  }

  function clearItemError(itemId: string) {
    setItemErrors((prev) => {
      if (!Object.hasOwn(prev, itemId)) return prev
      const next = { ...prev }
      delete next[itemId]
      return next
    })
  }

  function setSingleItemError(itemId: string, message: string) {
    setItemErrors((prev) => ({ ...prev, [itemId]: message }))
  }

  async function handleRetryItem(item: SyncQueueItem, slot?: QueueFileSlotStatus) {
    if (
      !onRetryItem ||
      offline ||
      isSessionLocked ||
      loading ||
      !isItemRetryable(item) ||
      inFlightBatchRef.current ||
      inFlightDiscardRef.current ||
      inFlightItemsRef.current.has(item.id)
    ) {
      return
    }

    const epochAtStart = scopeEpochRef.current
    inFlightItemsRef.current.add(item.id)
    setBusyItemIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]))
    clearItemError(item.id)
    setActionError(null)

    try {
      await onRetryItem(item, slot)
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      announce(
        slot
          ? `已发起附件「${slot.name}」的重新上传核验，等待服务器确认。`
          : `已发起「${item.title}」的同步重试，等待服务器确认。`,
      )
    } catch (err) {
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      const mapped = mapQueueError(err)
      if (mapped.requiresRelogin) {
        setSessionLockedByAction(true)
      }
      setSingleItemError(item.id, mapped.message)
    } finally {
      if (scopeEpochRef.current === epochAtStart) {
        inFlightItemsRef.current.delete(item.id)
        if (mountedRef.current) {
          setBusyItemIds((prev) => prev.filter((id) => id !== item.id))
        }
      }
    }
  }

  async function handleRetryAllFailed() {
    if (
      !onRetryAllFailed ||
      offline ||
      isSessionLocked ||
      loading ||
      retryableItems.length === 0 ||
      inFlightBatchRef.current ||
      inFlightDiscardRef.current ||
      inFlightItemsRef.current.size > 0
    ) {
      return
    }

    const epochAtStart = scopeEpochRef.current
    const targets = [...retryableItems]
    inFlightBatchRef.current = true
    setBusyBatch(true)
    setActionError(null)

    try {
      await onRetryAllFailed(targets)
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      announce(`已为 ${targets.length} 项待传或失败项发起批量重试，等待服务器核验。`)
    } catch (err) {
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      const mapped = mapQueueError(err)
      if (mapped.requiresRelogin) {
        setSessionLockedByAction(true)
      }
      setActionError(mapped.message)
    } finally {
      if (scopeEpochRef.current === epochAtStart) {
        inFlightBatchRef.current = false
        if (mountedRef.current) {
          setBusyBatch(false)
        }
      }
    }
  }

  async function handleCancelItem(item: SyncQueueItem) {
    if (
      !onCancelItem ||
      loading ||
      item.saveState.state !== 'syncing' ||
      !item.canCancel ||
      inFlightBatchRef.current ||
      inFlightDiscardRef.current ||
      inFlightItemsRef.current.has(item.id)
    ) {
      return
    }

    const epochAtStart = scopeEpochRef.current
    inFlightItemsRef.current.add(item.id)
    setBusyItemIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]))
    clearItemError(item.id)
    setActionError(null)

    try {
      await onCancelItem(item)
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      announce(`已停止「${item.title}」的本次发送，本机草稿与原件已保留。`)
    } catch (err) {
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      const mapped = mapQueueError(err)
      if (mapped.requiresRelogin) {
        setSessionLockedByAction(true)
      }
      setSingleItemError(item.id, mapped.message)
    } finally {
      if (scopeEpochRef.current === epochAtStart) {
        inFlightItemsRef.current.delete(item.id)
        if (mountedRef.current) {
          setBusyItemIds((prev) => prev.filter((id) => id !== item.id))
        }
      }
    }
  }

  async function handleSwitchToExternal(item: SyncQueueItem, slot?: QueueFileSlotStatus) {
    if (
      !onSwitchToExternal ||
      isSessionLocked ||
      loading ||
      !canOfferSwitchToExternal(item) ||
      inFlightBatchRef.current ||
      inFlightDiscardRef.current ||
      inFlightItemsRef.current.has(item.id)
    ) {
      return
    }

    const epochAtStart = scopeEpochRef.current
    inFlightItemsRef.current.add(item.id)
    setBusyItemIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]))
    clearItemError(item.id)
    setActionError(null)

    try {
      await onSwitchToExternal(item, slot)
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      announce(
        slot
          ? `已请求将「${slot.name}」改为仅登记位置（不上传文件字节），本机原件信息已保留。`
          : `已请求将「${item.title}」改为仅登记位置（不上传文件字节），本机原件信息已保留。`,
      )
    } catch (err) {
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      const mapped = mapQueueError(err)
      if (mapped.requiresRelogin) {
        setSessionLockedByAction(true)
      }
      setSingleItemError(item.id, mapped.message)
    } finally {
      if (scopeEpochRef.current === epochAtStart) {
        inFlightItemsRef.current.delete(item.id)
        if (mountedRef.current) {
          setBusyItemIds((prev) => prev.filter((id) => id !== item.id))
        }
      }
    }
  }

  async function handleRefresh() {
    if (!onRefresh || loading || inFlightRefreshRef.current) return

    const epochAtStart = scopeEpochRef.current
    inFlightRefreshRef.current = true
    setBusyRefresh(true)
    setActionError(null)

    try {
      await onRefresh()
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      setSessionLockedByAction(false)
      announce('已刷新同步队列状态。')
    } catch (err) {
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      const mapped = mapQueueError(err)
      if (mapped.requiresRelogin) {
        setSessionLockedByAction(true)
      }
      setActionError(mapped.message)
    } finally {
      if (scopeEpochRef.current === epochAtStart) {
        inFlightRefreshRef.current = false
        if (mountedRef.current) {
          setBusyRefresh(false)
        }
      }
    }
  }

  function handleOpenDiscardDialog(item: SyncQueueItem, trigger: HTMLButtonElement) {
    if (
      !onDiscardLocalItem ||
      busyBatch ||
      loading ||
      discardBusy ||
      inFlightBatchRef.current ||
      inFlightDiscardRef.current ||
      inFlightItemsRef.current.has(item.id) ||
      !canShowDiscardLocal(item)
    ) {
      return
    }
    setDiscardError(null)
    setDiscardConfirm({
      item,
      targetSignature: buildQueueDiscardBindingSignature(item),
      trigger,
    })
  }

  function handleCloseDiscardDialog(_reason: DialogCloseReason) {
    if (discardBusy || inFlightDiscardRef.current) return
    setDiscardConfirm(null)
    setDiscardError(null)
  }

  async function handleConfirmDiscard() {
    if (
      !discardConfirm ||
      !onDiscardLocalItem ||
      discardBusy ||
      loading ||
      inFlightDiscardRef.current ||
      inFlightBatchRef.current
    ) {
      return
    }

    const currentTarget = items.find((entry) => entry.id === discardConfirm.item.id) ?? null
    if (
      !currentTarget ||
      !canShowDiscardLocal(currentTarget) ||
      buildQueueDiscardBindingSignature(currentTarget) !== discardConfirm.targetSignature ||
      inFlightItemsRef.current.has(currentTarget.id)
    ) {
      setDiscardConfirm(null)
      setDiscardError(null)
      return
    }

    const epochAtStart = scopeEpochRef.current
    const boundSignature = discardConfirm.targetSignature
    inFlightDiscardRef.current = true
    setDiscardBusy(true)
    setDiscardError(null)

    try {
      await onDiscardLocalItem(currentTarget)
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      setDiscardConfirm(null)
      setDiscardError(null)
      clearItemError(currentTarget.id)
      announce(`已放弃本机未传项「${currentTarget.title}」，相关未上传草稿已从本机移除。`)
    } catch (err) {
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart) return
      const mapped = mapQueueError(err)
      if (mapped.requiresRelogin) {
        setSessionLockedByAction(true)
      }
      const latestMatch =
        latestItemsRef.current.find((entry) => entry.id === currentTarget.id) ?? null
      const stillBound =
        latestMatch !== null &&
        canShowDiscardLocal(latestMatch) &&
        buildQueueDiscardBindingSignature(latestMatch) === boundSignature
      if (stillBound) {
        setDiscardError(mapped.message)
      } else {
        setDiscardConfirm(null)
        setDiscardError(null)
        setActionError(mapped.message)
      }
    } finally {
      if (scopeEpochRef.current === epochAtStart) {
        inFlightDiscardRef.current = false
        if (mountedRef.current) {
          setDiscardBusy(false)
        }
      }
    }
  }

  function getFallbackFocusTarget(): HTMLElement | null {
    const activeBtn = filterBtnRefs.current.get(activeFilter)
    if (activeBtn && activeBtn.isConnected) return activeBtn
    const allBtn = filterBtnRefs.current.get('all')
    if (allBtn && allBtn.isConnected) return allBtn
    return headingRef.current
  }

  const activeFilterLabel =
    QUEUE_FILTER_OPTIONS.find((opt) => opt.id === activeFilter)?.label ?? '全部'

  const canKeepDiscardOpen =
    discardConfirm !== null &&
    (discardBusy ||
      (liveDiscardTarget !== null &&
        discardTargetMatches &&
        canShowDiscardLocal(liveDiscardTarget) &&
        !busyBatch &&
        !busyItemIds.includes(liveDiscardTarget.id)))

  const discardTargetItem = discardBusy
    ? (discardConfirm?.item ?? null)
    : discardTargetMatches
      ? liveDiscardTarget
      : null
  const discardTargetMetrics = discardTargetItem ? getItemSlotMetrics(discardTargetItem) : null
  const discardTargetPendingBytes = discardTargetItem
    ? computeItemLocalPendingBytes(discardTargetItem)
    : 0

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      data-testid="queue-view"
      data-queue-offline={offline ? 'true' : 'false'}
      data-queue-session-locked={isSessionLocked ? 'true' : 'false'}
    >
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.headerText}>
            <h2 ref={headingRef} id={headingId} tabIndex={-1} className={styles.title}>
              同步队列与上传状态
            </h2>
            <p className={styles.subtitle}>
              逐项核验本机草稿、附件槽上传进度与云端确认范围；仅在正文与全部托管附件核验完成后才计入已同步。
            </p>
          </div>
          <div className={styles.headerActions}>
            {onRefresh ? (
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={loading || busyRefresh}
                onClick={() => {
                  void handleRefresh()
                }}
              >
                {busyRefresh ? '刷新中…' : '刷新队列'}
              </button>
            ) : null}
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={batchRetryDisabled}
              data-testid="queue-retry-all-btn"
              onClick={() => {
                void handleRetryAllFailed()
              }}
            >
              {busyBatch
                ? '正在批量重试…'
                : `重试全部失败/待传项${retryableItems.length > 0 ? `（${retryableItems.length}）` : ''}`}
            </button>
          </div>
        </div>

        {/* Scope Contrast Summary: Local Pending vs Cloud Confirmed */}
        <div className={styles.scopeGrid} data-testid="queue-scope-summary">
          <div
            className={`${styles.scopeCard} ${
              summary.localUnsyncedCount > 0
                ? styles.scopeCardLocalActive
                : styles.scopeCardLocalClear
            }`}
            data-testid="scope-card-local"
          >
            <div className={styles.scopeCardHeader}>
              <h3 className={styles.scopeHeading}>
                <LocalDeviceIcon size={18} />
                <span>本机待传（不在云端备份内）</span>
              </h3>
              <span
                className={`${styles.badge} ${
                  summary.localUnsyncedCount > 0 ? styles.badgeWarning : styles.badgeMuted
                }`}
              >
                仅本机范围
              </span>
            </div>
            <div className={styles.scopeMetricRow}>
              <span className={styles.scopeCount} data-testid="local-unsynced-count">
                {summary.localUnsyncedCount}
              </span>
              <span className={styles.scopeMetricUnit}>项未完成云端确认</span>
            </div>
            <div className={styles.scopeBreakdown}>
              <span className={`${styles.badge} ${styles.badgeMuted}`}>
                待同步 {pendingOnlyCount}
              </span>
              <span className={`${styles.badge} ${styles.badgeWarning}`}>
                部分待传 {summary.partialCount}
              </span>
              <span className={`${styles.badge} ${styles.badgeDanger}`}>
                失败 {summary.failedCount}
              </span>
              <span className={`${styles.badge} ${styles.badgeWarning}`}>
                版本冲突 {summary.conflictCount}
              </span>
              {summary.syncingCount > 0 ? (
                <span className={`${styles.badge} ${styles.badgeInfo}`}>
                  同步中 {summary.syncingCount}
                </span>
              ) : null}
            </div>
            <p className={styles.scopeMeta}>
              本机待传附件体积：<strong>{formatQueueBytes(summary.totalLocalPendingBytes)}</strong>
            </p>
            <p className={styles.scopeNote}>
              仅留存在当前设备，尚未全部通过服务器收件核验，不包含在云端备份中，也无法在其他设备查看。
            </p>
          </div>

          <div
            className={`${styles.scopeCard} ${styles.scopeCardCloud}`}
            data-testid="scope-card-cloud"
          >
            <div className={styles.scopeCardHeader}>
              <h3 className={styles.scopeHeading}>
                <SyncedCheckIcon size={18} />
                <span>已同步至云端（纳入云端备份）</span>
              </h3>
              <span className={`${styles.badge} ${styles.badgeSuccess}`}>云端已核验</span>
            </div>
            <div className={styles.scopeMetricRow}>
              <span className={styles.scopeCount} data-testid="cloud-confirmed-count">
                {summary.cloudConfirmedCount}
              </span>
              <span className={styles.scopeMetricUnit}>项已确认入云</span>
            </div>
            <p className={styles.scopeMeta}>
              最近云端确认：
              <strong>{lastSyncedAt ? formatQueueTimestamp(lastSyncedAt) : '暂无记录'}</strong>
            </p>
            <p className={styles.scopeNote}>
              正文与所有托管附件均已完成服务端核验，纳入本账号私有空间的云端完整备份与跨端检索范围。
            </p>
          </div>
        </div>
      </header>

      {/* Session-Expired Lockout Banner */}
      {isSessionLocked ? (
        <div
          role="alert"
          className={`${styles.banner} ${styles.bannerDanger}`}
          data-testid="queue-session-expired-banner"
        >
          <div className={styles.bannerRow}>
            <div className={styles.bannerTextBlock}>
              <p className={styles.bannerTitle}>
                <FailedAlertIcon size={18} />
                <span>会话已失效，队列同步已暂停</span>
              </p>
              <p className={styles.bannerText}>
                {SESSION_PAUSED_BANNER_MESSAGE}。本机待传项仍隔离在原账号分区内，不支持跨账号转移。
              </p>
            </div>
            {onOpenAccount ? (
              <button
                type="button"
                className={styles.dangerBtn}
                onClick={onOpenAccount}
              >
                重新登录原账号
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Offline Status Banner */}
      {offline ? (
        <div
          role="status"
          className={`${styles.banner} ${styles.bannerWarning}`}
          data-testid="queue-offline-banner"
        >
          <p className={styles.bannerTitle}>当前处于离线状态</p>
          <p className={styles.bannerText}>
            已暂停联网重试与附件上传；本机草稿与原件已安全保留，恢复网络连接后可沿用原操作标识继续同步。
          </p>
        </div>
      ) : null}

      {/* Queue-level Error Banner */}
      {topErrorMessage ? (
        <div
          role="alert"
          className={`${styles.banner} ${styles.bannerDanger}`}
          data-testid="queue-error-alert"
        >
          <p className={styles.bannerTitle}>队列操作提示</p>
          <p className={styles.bannerText}>{topErrorMessage}</p>
        </div>
      ) : null}

      {/* Polite live region for async action feedback (never steals focus) */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={styles.visuallyHidden}
        data-testid="queue-live-status"
        data-announce-seq={announcement.seq}
      >
        {announcement.text}
      </div>

      {/* Scrollable Filter Bar */}
      <div className={styles.filterWrap}>
        <div
          className={styles.filterBar}
          role="group"
          aria-label="按同步状态筛选队列"
          data-testid="queue-filter-bar"
        >
          {QUEUE_FILTER_OPTIONS.map((option) => {
            const pressed = activeFilter === option.id
            const count = filterCounts[option.id]
            return (
              <button
                key={option.id}
                ref={(node) => {
                  if (node) {
                    filterBtnRefs.current.set(option.id, node)
                  } else {
                    filterBtnRefs.current.delete(option.id)
                  }
                }}
                type="button"
                className={styles.filterBtn}
                aria-pressed={pressed}
                data-filter-id={option.id}
                onClick={() => handleSelectFilter(option.id)}
              >
                <span>{option.label}</span>
                <span className={styles.filterCount}>{count}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Queue Content */}
      {loading && items.length === 0 ? (
        <div className={styles.emptyCard} data-testid="queue-loading">
          <h3 className={styles.emptyTitle}>正在读取同步队列…</h3>
          <p className={styles.emptyDesc}>
            正在核对本机草稿、附件上传进度与服务器收件回执，请稍候。
          </p>
        </div>
      ) : items.length === 0 ? (
        <div className={styles.emptyCard} data-testid="queue-empty">
          <h3 className={styles.emptyTitle}>当前同步队列为空</h3>
          <p className={styles.emptyDesc}>
            本机暂无待传草稿、待核验附件或同步记录。新录入内容将先确认写入本机，再同步至云端。
          </p>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className={styles.emptyCard} data-testid="queue-filter-empty">
          <h3 className={styles.emptyTitle}>当前筛选「{activeFilterLabel}」下暂无条目</h3>
          <p className={styles.emptyDesc}>
            队列中共有 {items.length} 项记录（本机待传 {summary.localUnsyncedCount} 项，已确认入云{' '}
            {summary.cloudConfirmedCount} 项）。
          </p>
          {filter === undefined || onFilterChange ? (
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => handleSelectFilter('all')}
            >
              查看全部队列项
            </button>
          ) : null}
        </div>
      ) : (
        <ul role="list" className={styles.itemList} data-testid="queue-item-list">
          {filteredItems.map((item) => {
            const metrics = getItemSlotMetrics(item)
            const actuallyComplete = isItemActuallyComplete(item)
            const inconsistent = isItemStateInconsistent(item)
            const displayStatus = buildDisplaySaveStatus(item)
            const effectiveErrorCode = getItemEffectiveErrorCode(item)
            const isItemBusy = busyItemIds.includes(item.id)
            const retryable = isItemRetryable(item)
            const canCancel = item.saveState.state === 'syncing' && Boolean(item.canCancel)
            const isConflict = item.saveState.state === 'conflict'
            const offerExternal = canOfferSwitchToExternal(item)
            const showDiscard = canShowDiscardLocal(item)
            const itemError = itemErrors[item.id] ?? null
            const progressId = `${progressIdPrefix}-progress-${item.id}`
            const progressTone = progressToneForItem(
              item,
              actuallyComplete,
              inconsistent,
              metrics.failedSlots,
              metrics.pendingSlots,
            )

            const openLabel =
              item.recordId && !item.draftId
                ? '打开条目'
                : item.kind === 'draft' || item.draftId
                  ? '打开草稿'
                  : '打开条目'

            const hasOmittedMutationCallback =
              (retryable && !onRetryItem) ||
              (canCancel && !onCancelItem) ||
              (isConflict && !onInspectConflict) ||
              (offerExternal && !onSwitchToExternal) ||
              (showDiscard && !onDiscardLocalItem)

            return (
              <li
                key={item.id}
                className={`${styles.itemCard} ${
                  inconsistent
                    ? styles.itemCardInconsistent
                    : actuallyComplete
                      ? styles.itemCardSynced
                      : ''
                }`}
                data-testid={`queue-item-${item.id}`}
                data-save-state={item.saveState.state}
                data-actually-complete={actuallyComplete ? 'true' : 'false'}
                data-state-inconsistent={inconsistent ? 'true' : 'false'}
              >
                <div className={styles.itemHeader}>
                  <div className={styles.itemTitleRow}>
                    <div className={styles.itemTitleGroup}>
                      <span className={`${styles.badge} ${styles.badgeMuted}`}>
                        {formatQueueItemKind(item.kind)}
                      </span>
                      <h3 className={styles.itemTitle}>{item.title}</h3>
                    </div>
                    <span
                      className={`${styles.badge} ${
                        actuallyComplete ? styles.badgeSuccess : styles.badgeWarning
                      }`}
                    >
                      {actuallyComplete ? '已入云端备份' : '仅本机待传 · 未入云端备份'}
                    </span>
                  </div>

                  <div className={styles.itemMetaRow}>
                    <span>更新于 {formatQueueTimestamp(item.updatedAt)}</span>
                    {item.operationKeyShort ? (
                      <span className={`${styles.badge} ${styles.badgeMono}`}>
                        操作键 {item.operationKeyShort}
                      </span>
                    ) : null}
                    {typeof item.retryCount === 'number' &&
                    Number.isSafeInteger(item.retryCount) &&
                    item.retryCount > 0 ? (
                      <span>已重试 {item.retryCount} 次</span>
                    ) : null}
                  </div>
                </div>

                {/* Authoritative SaveStatus badge */}
                <SaveStatus value={displayStatus.value} detail={displayStatus.detail} />

                {/* Explicit honesty guard when synced state contradicts pending/failed slots */}
                {inconsistent ? (
                  <div
                    role="alert"
                    className={styles.inconsistencyAlert}
                    data-testid={`queue-inconsistency-${item.id}`}
                  >
                    {STATE_INCONSISTENCY_WARNING}。请核对下方附件槽状态，在全部托管附件通过服务端核验前不会计入云端备份。
                  </div>
                ) : null}

                {/* Contextual quota / oversized guidance */}
                {offerExternal && isExternalFallbackErrorCode(effectiveErrorCode) ? (
                  <div className={styles.guidanceBox}>
                    原文件信息已保留在本机，未执行超限托管上传。可选择「改为仅登记位置」，仅保存设备与位置备注而不上传文件字节。
                  </div>
                ) : null}

                {/* Contextual session-expired guidance */}
                {!actuallyComplete && isSessionErrorCode(effectiveErrorCode) ? (
                  <div className={styles.guidanceBox}>
                    {SESSION_PAUSED_BANNER_MESSAGE}；请勿将本机待传项转移至其他账号。
                  </div>
                ) : null}

                {/* Slot progress bar + slot-by-slot breakdown */}
                {metrics.totalSlots > 0 || (item.slots && item.slots.length > 0) ? (
                  <div className={styles.slotsSection} data-testid={`queue-slots-${item.id}`}>
                    {metrics.managedSlots > 0 ? (
                      <div className={styles.progressBlock}>
                        <label htmlFor={progressId} className={styles.progressLabel}>
                          {metrics.externalSlots > 0
                            ? `托管附件核验进度：已核验 ${metrics.verifiedSlots} / ${metrics.managedSlots} 项（待传 ${metrics.pendingSlots}，失败 ${metrics.failedSlots}，仅登记位置 ${metrics.externalSlots}）`
                            : `附件核验进度：已核验 ${metrics.verifiedSlots} / ${metrics.totalSlots} 项（待传 ${metrics.pendingSlots}，失败 ${metrics.failedSlots}）`}
                        </label>
                        <progress
                          id={progressId}
                          className={styles.progressBar}
                          value={Math.min(metrics.verifiedSlots, metrics.managedSlots)}
                          max={metrics.managedSlots}
                          data-tone={progressTone}
                        />
                      </div>
                    ) : metrics.externalSlots > 0 ? (
                      <p className={styles.slotNoteText}>
                        共 {metrics.externalSlots} 项附件仅登记外部位置（不上传文件字节）。
                      </p>
                    ) : null}

                    <div className={styles.slotSummaryRow}>
                      <span className={`${styles.badge} ${styles.badgeSuccess}`}>
                        已核验 {metrics.verifiedSlots}
                      </span>
                      <span className={`${styles.badge} ${styles.badgeWarning}`}>
                        待传 {metrics.pendingSlots}
                      </span>
                      <span className={`${styles.badge} ${styles.badgeDanger}`}>
                        失败 {metrics.failedSlots}
                      </span>
                      <span className={`${styles.badge} ${styles.badgeInfo}`}>
                        仅登记位置 {metrics.externalSlots}
                      </span>
                    </div>

                    {item.slots && item.slots.length > 0 ? (
                      <ul
                        role="list"
                        className={styles.slotList}
                        aria-label={`${item.title} 的附件槽清单`}
                      >
                        {item.slots.map((slot, slotIndex) => {
                          const slotMappedError = slot.errorCode
                            ? mapQueueError(slot.errorCode)
                            : null
                          const slotRetryable =
                            retryable &&
                            (slot.status === 'failed' || slot.status === 'pending')
                          const slotOfferExternal =
                            offerExternal &&
                            slot.status === 'failed' &&
                            isExternalFallbackErrorCode(slot.errorCode)
                          const isDuplicateSlotId =
                            typeof slot.localFileId === 'string' &&
                            item.slots !== undefined &&
                            item.slots.filter((entry) => entry.localFileId === slot.localFileId)
                              .length > 1

                          return (
                            <li
                              key={`${slot.localFileId}::${slotIndex}`}
                              className={styles.slotItem}
                              data-testid={`queue-slot-${slot.localFileId}`}
                              data-slot-status={slot.status}
                              data-slot-duplicate={isDuplicateSlotId ? 'true' : undefined}
                            >
                              <div className={styles.slotRowTop}>
                                <div className={styles.slotInfo}>
                                  <span className={styles.slotName}>{slot.name}</span>
                                  <span className={styles.slotSize}>
                                    {formatQueueBytes(slot.bytes)}
                                  </span>
                                </div>
                                <span
                                  className={`${styles.badge} ${
                                    isDuplicateSlotId
                                      ? (styles.badgeDanger ?? '')
                                      : slotBadgeClass(slot.status)
                                  }`}
                                >
                                  {isDuplicateSlotId
                                    ? `${formatSlotStatusLabel(slot.status)} · 标识重复`
                                    : formatSlotStatusLabel(slot.status)}
                                </span>
                              </div>

                              {slot.status === 'external_only' ? (
                                <p className={styles.slotNoteText}>
                                  仅记录外部位置与文件信息，不上传文件字节至服务器。
                                </p>
                              ) : null}

                              {slotMappedError ? (
                                <p className={styles.slotErrorText}>{slotMappedError.message}</p>
                              ) : null}

                              {slotRetryable || slotOfferExternal ? (
                                <div className={styles.slotActions}>
                                  {slotRetryable ? (
                                    <button
                                      type="button"
                                      className={styles.slotBtn}
                                      disabled={
                                        offline ||
                                        isSessionLocked ||
                                        !onRetryItem ||
                                        isItemBusy ||
                                        busyBatch ||
                                        loading
                                      }
                                      aria-label={`重试此附件：${slot.name}`}
                                      onClick={() => {
                                        void handleRetryItem(item, slot)
                                      }}
                                    >
                                      重试此附件
                                    </button>
                                  ) : null}
                                  {slotOfferExternal ? (
                                    <button
                                      type="button"
                                      className={styles.slotBtn}
                                      disabled={
                                        !onSwitchToExternal ||
                                        isSessionLocked ||
                                        isItemBusy ||
                                        busyBatch ||
                                        loading
                                      }
                                      aria-label={`仅登记此文件位置：${slot.name}`}
                                      onClick={() => {
                                        void handleSwitchToExternal(item, slot)
                                      }}
                                    >
                                      仅登记此文件位置
                                    </button>
                                  ) : null}
                                </div>
                              ) : null}
                            </li>
                          )
                        })}
                      </ul>
                    ) : null}
                  </div>
                ) : null}

                {/* Per-item action rejection alert (safe mapped text only) */}
                {itemError ? (
                  <div
                    role="alert"
                    className={styles.itemError}
                    data-testid={`queue-item-error-${item.id}`}
                  >
                    {itemError}
                  </div>
                ) : null}

                {/* Item Action Bar */}
                <div className={styles.cardActions}>
                  {retryable ? (
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={
                        offline ||
                        isSessionLocked ||
                        !onRetryItem ||
                        isItemBusy ||
                        busyBatch ||
                        loading
                      }
                      aria-label={`重试：${item.title}`}
                      onClick={() => {
                        void handleRetryItem(item)
                      }}
                    >
                      {isItemBusy ? '重试中…' : '重试'}
                    </button>
                  ) : null}

                  {canCancel ? (
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={!onCancelItem || isItemBusy || busyBatch || loading}
                      aria-label={`停止本次发送：${item.title}`}
                      onClick={() => {
                        void handleCancelItem(item)
                      }}
                    >
                      {isItemBusy ? '正在停止…' : '停止本次发送'}
                    </button>
                  ) : null}

                  {isConflict ? (
                    <button
                      type="button"
                      className={styles.amberBtn}
                      disabled={!onInspectConflict || isItemBusy}
                      aria-label={`查看差异：${item.title}`}
                      onClick={() => {
                        onInspectConflict?.(item)
                      }}
                    >
                      查看差异
                    </button>
                  ) : null}

                  {offerExternal ? (
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={
                        !onSwitchToExternal ||
                        isSessionLocked ||
                        isItemBusy ||
                        busyBatch ||
                        loading
                      }
                      aria-label={`改为仅登记位置：${item.title}`}
                      onClick={() => {
                        void handleSwitchToExternal(item)
                      }}
                    >
                      改为仅登记位置
                    </button>
                  ) : null}

                  {onOpenItem ? (
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      aria-label={`${openLabel}：${item.title}`}
                      onClick={(event) => {
                        onOpenItem(item, event.currentTarget)
                      }}
                    >
                      {openLabel}
                    </button>
                  ) : null}

                  {showDiscard ? (
                    <button
                      type="button"
                      className={styles.dangerOutlineBtn}
                      disabled={
                        !onDiscardLocalItem || isItemBusy || busyBatch || loading || discardBusy
                      }
                      aria-label={`放弃本机未传项：${item.title}`}
                      onClick={(event) => {
                        handleOpenDiscardDialog(item, event.currentTarget)
                      }}
                    >
                      放弃本机未传项
                    </button>
                  ) : null}
                </div>

                {hasOmittedMutationCallback ? (
                  <p className={styles.readonlyHint}>
                    部分队列变更操作尚未由当前宿主接入，对应按钮已保持禁用，不会虚报操作结果。
                  </p>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      {/* Explicit Confirmation Dialog for Destructive Discard of Unuploaded Local Item */}
      <Dialog
        open={canKeepDiscardOpen}
        title="确认放弃本机未传项"
        description="此操作将永久删除本机尚未同步至服务器的草稿与未核验原件，无法撤销或找回。"
        dismissible={!discardBusy}
        initialFocusRef={cancelDiscardBtnRef}
        returnFocusTo={discardConfirm?.trigger ?? null}
        getFallbackFocusTarget={getFallbackFocusTarget}
        onClose={handleCloseDiscardDialog}
        footer={
          <div className={styles.dialogFooter}>
            <button
              ref={cancelDiscardBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={discardBusy}
              onClick={() => handleCloseDiscardDialog('cancel')}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={
                discardBusy ||
                !onDiscardLocalItem ||
                loading ||
                !liveDiscardTarget ||
                !discardTargetMatches ||
                !canShowDiscardLocal(liveDiscardTarget) ||
                busyBatch ||
                busyItemIds.includes(liveDiscardTarget.id)
              }
              data-testid="confirm-discard-local-btn"
              onClick={() => {
                void handleConfirmDiscard()
              }}
            >
              {discardBusy ? '正在放弃本机项…' : '确认永久放弃'}
            </button>
          </div>
        }
      >
        <div ref={discardDialogBodyRef}>
          {discardTargetItem && discardTargetMetrics ? (
            <div className={styles.dialogContent}>
              <div className={styles.dialogDangerBox}>
                <p>
                  <strong>永久丢失警告：</strong>
                  即将从当前设备永久删除尚未同步的条目「{discardTargetItem.title}」。
                </p>
                <p>
                  本机未上传的正文改动、草稿与待传附件不会进入回收站，也不在云端备份范围内；确认后无法恢复。云端已确认的历史记录不受此操作影响。
                </p>
              </div>
              <ul className={styles.dialogSummaryList}>
                <li>条目类型：{formatQueueItemKind(discardTargetItem.kind)}</li>
                {discardTargetMetrics.pendingSlots + discardTargetMetrics.failedSlots > 0 ? (
                  <li>
                    未核验附件：待传 {discardTargetMetrics.pendingSlots} 项，失败{' '}
                    {discardTargetMetrics.failedSlots} 项（待传体积{' '}
                    {formatQueueBytes(discardTargetPendingBytes)}）
                  </li>
                ) : null}
                {discardTargetItem.operationKeyShort ? (
                  <li>关联操作键：{discardTargetItem.operationKeyShort}</li>
                ) : null}
              </ul>
              {discardError ? (
                <div
                  role="alert"
                  className={styles.itemError}
                  data-testid="discard-dialog-error"
                >
                  {discardError}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </Dialog>
    </section>
  )
}
