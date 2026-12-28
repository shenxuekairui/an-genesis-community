// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  DEFAULT_HARNESS_QUEUE_ITEMS,
  createDefaultQueueHarnessItems,
  mountQueueViewHarness,
} from './harness.ts'
import {
  QueueView,
  SESSION_PAUSED_BANNER_MESSAGE,
  STATE_INCONSISTENCY_WARNING,
  buildQueueIdentity,
  canOfferSwitchToExternal,
  computeFilterCounts,
  computeItemLocalPendingBytes,
  computeQueueSummary,
  filterQueueItems,
  formatQueueBytes,
  getItemSlotMetrics,
  isItemActuallyComplete,
  isItemRetryable,
  isItemStateInconsistent,
  mapQueueError,
  type QueueFileSlotState,
  type QueueFilter,
  type QueueViewProps,
  type SyncQueueItem,
} from './index.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled === true
}

function makeSyncingItem(overrides: Partial<SyncQueueItem> = {}): SyncQueueItem {
  return {
    id: 'q-syncing-1',
    draftId: 'draft-syncing-1',
    title: 'E-020 正在上传扫描数据',
    kind: 'source',
    saveState: { state: 'syncing' },
    operationKeyShort: 'op-sync01',
    updatedAt: '2026-12-23T10:15:00Z',
    totalSlots: 2,
    verifiedSlots: 1,
    pendingSlots: 1,
    failedSlots: 0,
    externalSlots: 0,
    slots: [
      {
        localFileId: 'slot-sync-1',
        name: 'E020_scan_1.csv',
        bytes: 204_800,
        status: 'verified',
      },
      {
        localFileId: 'slot-sync-2',
        name: 'E020_scan_2.csv',
        bytes: 409_600,
        status: 'uploading',
      },
    ],
    canCancel: true,
    canDiscardLocal: false,
    ...overrides,
  }
}

function renderQueueView(overrides: Partial<QueueViewProps> = {}) {
  const user = userEvent.setup()
  const onRetryItem = vi.fn<NonNullable<QueueViewProps['onRetryItem']>>()
  const onRetryAllFailed = vi.fn<NonNullable<QueueViewProps['onRetryAllFailed']>>()
  const onCancelItem = vi.fn<NonNullable<QueueViewProps['onCancelItem']>>()
  const onInspectConflict = vi.fn<NonNullable<QueueViewProps['onInspectConflict']>>()
  const onOpenItem = vi.fn<NonNullable<QueueViewProps['onOpenItem']>>()
  const onSwitchToExternal = vi.fn<NonNullable<QueueViewProps['onSwitchToExternal']>>()
  const onDiscardLocalItem = vi.fn<NonNullable<QueueViewProps['onDiscardLocalItem']>>()
  const onOpenAccount = vi.fn<NonNullable<QueueViewProps['onOpenAccount']>>()
  const onRefresh = vi.fn<NonNullable<QueueViewProps['onRefresh']>>()

  const props: QueueViewProps = {
    queueKey: 'space-a',
    items: createDefaultQueueHarnessItems(),
    lastSyncedAt: '2026-12-23T08:45:00Z',
    onRetryItem,
    onRetryAllFailed,
    onCancelItem,
    onInspectConflict,
    onOpenItem,
    onSwitchToExternal,
    onDiscardLocalItem,
    onOpenAccount,
    onRefresh,
    ...overrides,
  }

  const utils = render(
    <StrictMode>
      <QueueView {...props} />
    </StrictMode>,
  )

  return {
    ...utils,
    user,
    props,
    onRetryItem,
    onRetryAllFailed,
    onCancelItem,
    onInspectConflict,
    onOpenItem,
    onSwitchToExternal,
    onDiscardLocalItem,
    onOpenAccount,
    onRefresh,
  }
}

describe('queue-state pure helpers', () => {
  test('buildQueueIdentity distinguishes 0, -0, "0", NaN, "NaN", null, undefined stably', () => {
    const idPosZero = buildQueueIdentity(0)
    const idNegZero = buildQueueIdentity(-0)
    const idStrZero = buildQueueIdentity('0')
    const idNaN = buildQueueIdentity(Number.NaN)
    const idStrNaN = buildQueueIdentity('NaN')
    const idNull = buildQueueIdentity(null)
    const idUndef = buildQueueIdentity(undefined)

    const all = [idPosZero, idNegZero, idStrZero, idNaN, idStrNaN, idNull, idUndef]
    expect(new Set(all).size).toBe(all.length)
    expect(buildQueueIdentity(Number.NaN)).toBe(idNaN)
    expect(buildQueueIdentity(-0)).toBe(idNegZero)
  })

  test('computeQueueSummary and isItemActuallyComplete derive exact local vs cloud counts', () => {
    const summary = computeQueueSummary(DEFAULT_HARNESS_QUEUE_ITEMS)
    expect(summary.localUnsyncedCount).toBe(5)
    expect(summary.cloudConfirmedCount).toBe(1)
    expect(summary.partialCount).toBe(1)
    expect(summary.failedCount).toBe(2)
    expect(summary.conflictCount).toBe(1)
    expect(summary.syncingCount).toBe(0)
    expect(summary.totalLocalPendingBytes).toBe(
      1_460_000 + 3_250_000 + 48_234_496 + 18_432 + 1_180_000,
    )

    const counts = computeFilterCounts(DEFAULT_HARNESS_QUEUE_ITEMS)
    expect(counts).toEqual({
      all: 6,
      pending: 1,
      partial: 1,
      failed: 2,
      conflict: 1,
      synced: 1,
    })
  })

  test('mapQueueError maps allowlisted codes and NEVER echoes raw secrets, URLs, or paths', () => {
    const allowlisted = [
      'LOCAL_QUOTA',
      'STORAGE_FULL',
      'QUOTA_EXCEEDED',
      'FILE_TOO_LARGE',
      'SESSION_EXPIRED',
      'STALE_SESSION',
      'FORBIDDEN',
      'VERSION_CONFLICT',
      'OPERATION_REUSED',
      'NETWORK_INTERRUPTED',
      'RATE_LIMITED',
      'TEMPORARY_FAILURE',
      'UNKNOWN_FAILURE',
    ]
    for (const code of allowlisted) {
      const mapped = mapQueueError({ code })
      expect(mapped.code).toBe(code)
      expect(mapped.message.length).toBeGreaterThan(6)
    }

    const secretErr = new Error(
      'Bearer eyJhbGciOiJIUzI1NiJ9 https://secret.internal.local/api/v1/upload C:\\Users\\admin\\key.pem',
    )
    const fallback = mapQueueError(secretErr)
    expect(fallback.code).toBe('UNKNOWN_FAILURE')
    expect(fallback.message).not.toContain('Bearer')
    expect(fallback.message).not.toContain('secret.internal.local')
    expect(fallback.message).not.toContain('key.pem')
    expect(fallback.message).not.toContain('eyJhbGci')

    expect(formatQueueBytes(0)).toBe('0 B')
    expect(formatQueueBytes(-10)).toBe('0 B')
    expect(formatQueueBytes(Number.NaN)).toBe('0 B')
    expect(formatQueueBytes(512)).toBe('512 B')
    expect(formatQueueBytes(2048)).toBe('2.0 KiB')
    expect(formatQueueBytes(2 * 1024 * 1024)).toBe('2.00 MiB')
  })
})

describe('QueueView truthfulness, interactions, accessibility, and concurrency', () => {
  test('1. renders local-pending vs cloud-confirmed scope summary and partial upload honesty with slot breakdown & determinate <progress>', () => {
    renderQueueView()

    const localCard = screen.getByTestId('scope-card-local')
    const cloudCard = screen.getByTestId('scope-card-cloud')
    expect(localCard.textContent).toContain('本机待传（不在云端备份内）')
    expect(screen.getByTestId('local-unsynced-count').textContent).toBe('5')
    expect(cloudCard.textContent).toContain('已同步至云端（纳入云端备份）')
    expect(screen.getByTestId('cloud-confirmed-count').textContent).toBe('1')

    const partialCard = screen.getByTestId('queue-item-q-partial-e018')
    expect(partialCard.getAttribute('data-actually-complete')).toBe('false')
    expect(partialCard.textContent).toContain('附件待传 1 项')
    expect(partialCard.textContent).toContain('仅本机待传 · 未入云端备份')
    // Partial upload MUST NEVER display "已完成" or "已同步"
    expect(partialCard.textContent).not.toContain('已完成')
    expect(partialCard.textContent).not.toContain('已同步')

    // Slot-by-slot breakdown
    expect(within(partialCard).getByTestId('queue-slot-slot-e018-1').textContent).toContain('已核验')
    expect(within(partialCard).getByTestId('queue-slot-slot-e018-2').textContent).toContain('已核验')
    expect(within(partialCard).getByTestId('queue-slot-slot-e018-3').textContent).toContain('待上传')

    // Determinate <progress> labeled properly and never focusable
    const progress = within(partialCard).getByRole('progressbar')
    expect(progress.tagName).toBe('PROGRESS')
    expect(progress.getAttribute('value')).toBe('2')
    expect(progress.getAttribute('max')).toBe('3')
    expect(progress.hasAttribute('tabindex')).toBe(false)
    expect(document.activeElement).not.toBe(progress)
  })

  test('2. malformed items (synced with pendingSlots > 0 or failedSlots > 0 or pending slot entry) are NOT counted as cloud-confirmed and surface honest warning', () => {
    const malformedPending: SyncQueueItem = {
      id: 'q-malformed-1',
      draftId: 'draft-bad-1',
      title: '异常核验条目 E-099',
      kind: 'source',
      saveState: { state: 'synced' },
      updatedAt: '2026-12-23T12:00:00Z',
      totalSlots: 2,
      verifiedSlots: 1,
      pendingSlots: 1,
      failedSlots: 0,
      externalSlots: 0,
      slots: [
        { localFileId: 's-ok', name: 'page1.jpg', bytes: 100_000, status: 'verified' },
        { localFileId: 's-wait', name: 'page2.jpg', bytes: 150_000, status: 'pending' },
      ],
    }

    const malformedFailedSlotOnly: SyncQueueItem = {
      id: 'q-malformed-2',
      draftId: 'draft-bad-2',
      title: '异常失败槽条目 E-100',
      kind: 'source',
      saveState: { state: 'synced' },
      updatedAt: '2026-12-23T12:05:00Z',
      totalSlots: 1,
      verifiedSlots: 0,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 0,
      slots: [
        {
          localFileId: 's-fail',
          name: 'spectrum.raw',
          bytes: 200_000,
          status: 'failed',
          errorCode: 'ATTACHMENT_MISSING',
        },
      ],
    }

    expect(isItemActuallyComplete(malformedPending)).toBe(false)
    expect(isItemStateInconsistent(malformedPending)).toBe(true)
    expect(isItemActuallyComplete(malformedFailedSlotOnly)).toBe(false)
    expect(isItemStateInconsistent(malformedFailedSlotOnly)).toBe(true)
    expect(filterQueueItems([malformedPending, malformedFailedSlotOnly], 'synced')).toHaveLength(0)
    expect(filterQueueItems([malformedPending, malformedFailedSlotOnly], 'partial')).toHaveLength(1)
    expect(filterQueueItems([malformedPending, malformedFailedSlotOnly], 'failed')).toHaveLength(1)

    renderQueueView({ items: [malformedPending, malformedFailedSlotOnly] })

    expect(screen.getByTestId('cloud-confirmed-count').textContent).toBe('0')
    expect(screen.getByTestId('local-unsynced-count').textContent).toBe('2')

    const card = screen.getByTestId('queue-item-q-malformed-1')
    expect(card.getAttribute('data-state-inconsistent')).toBe('true')
    expect(card.getAttribute('data-actually-complete')).toBe('false')

    const alert = within(card).getByTestId('queue-inconsistency-q-malformed-1')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain(STATE_INCONSISTENCY_WARNING)
    // Must not show green "已同步" badge
    expect(within(card).queryByText('已同步')).toBeNull()
  })

  test('3. single retry, slot retry, batch retry, cancel syncing, inspect conflict, switch to external, refresh with busy mutex & zero raw error echo', async () => {
    const retryDeferred = createDeferred<void>()
    const batchDeferred = createDeferred<void>()
    const syncingCancelable = makeSyncingItem()
    const syncingNonCancelable = makeSyncingItem({
      id: 'q-syncing-nocancel',
      title: 'E-021 不可取消同步项',
      canCancel: false,
      slots: undefined,
      totalSlots: 0,
      verifiedSlots: 0,
      pendingSlots: 0,
    })
    const items = [...createDefaultQueueHarnessItems(), syncingCancelable, syncingNonCancelable]

    const {
      user,
      onRetryItem,
      onRetryAllFailed,
      onCancelItem,
      onInspectConflict,
      onSwitchToExternal,
      onOpenItem,
      onRefresh,
    } = renderQueueView({ items })

    // Single item retry with busy mutex
    onRetryItem.mockImplementationOnce(() => retryDeferred.promise)
    const netCard = screen.getByTestId('queue-item-q-failed-net')
    const retryBtn = within(netCard).getByRole('button', {
      name: '重试：E-017 电解采样补录与电极拍照',
    })

    await user.click(retryBtn)
    expect(onRetryItem).toHaveBeenCalledTimes(1)
    expect(isDisabled(retryBtn)).toBe(true)
    fireEvent.click(retryBtn)
    expect(onRetryItem).toHaveBeenCalledTimes(1)

    // Resolve retry: live status announces honestly without fabricating synced state
    await act(async () => {
      retryDeferred.resolve()
      await retryDeferred.promise
    })
    expect(screen.getByTestId('queue-live-status').textContent).toContain(
      '已发起「E-017 电解采样补录与电极拍照」的同步重试',
    )
    expect(netCard.getAttribute('data-actually-complete')).toBe('false')

    // Per-slot retry rejection with secret/URL/path MUST NOT echo raw details
    onRetryItem.mockRejectedValueOnce(
      new Error('Authorization: Bearer top-secret-token https://10.0.0.5/internal /srv/data/file.bin'),
    )
    const partialCard = screen.getByTestId('queue-item-q-partial-e018')
    const slotRetryBtn = within(partialCard).getByRole('button', {
      name: '重试此附件：E018_cv_screen.png',
    })
    await user.click(slotRetryBtn)
    const itemAlert = await within(partialCard).findByTestId('queue-item-error-q-partial-e018')
    expect(itemAlert.getAttribute('role')).toBe('alert')
    expect(itemAlert.textContent).toContain('同步或队列操作未完成')
    expect(itemAlert.textContent).not.toContain('top-secret-token')
    expect(itemAlert.textContent).not.toContain('10.0.0.5')
    expect(itemAlert.textContent).not.toContain('/srv/data/file.bin')

    // Batch retry with busy mutex (excludes synced, syncing, conflict -> 4 items)
    onRetryAllFailed.mockImplementationOnce(() => batchDeferred.promise)
    const batchBtn = screen.getByTestId('queue-retry-all-btn')
    await user.click(batchBtn)
    expect(onRetryAllFailed).toHaveBeenCalledTimes(1)
    expect(onRetryAllFailed.mock.calls[0]?.[0].map((it) => it.id)).toEqual([
      'q-partial-e018',
      'q-failed-net',
      'q-failed-quota',
      'q-local-e019',
    ])
    expect(isDisabled(batchBtn)).toBe(true)
    await act(async () => {
      batchDeferred.resolve()
      await batchDeferred.promise
    })
    expect(screen.getByTestId('queue-live-status').textContent).toContain(
      '已为 4 项待传或失败项发起批量重试',
    )

    // Cancel syncing item (canCancel: true shows button; canCancel: false hides button)
    const syncingCard = screen.getByTestId('queue-item-q-syncing-1')
    const cancelBtn = within(syncingCard).getByRole('button', {
      name: '停止本次发送：E-020 正在上传扫描数据',
    })
    await user.click(cancelBtn)
    expect(onCancelItem).toHaveBeenCalledTimes(1)
    expect(onCancelItem.mock.calls[0]?.[0].id).toBe('q-syncing-1')
    expect(screen.getByTestId('queue-live-status').textContent).toContain(
      '已停止「E-020 正在上传扫描数据」的本次发送',
    )

    const nonCancelCard = screen.getByTestId('queue-item-q-syncing-nocancel')
    expect(within(nonCancelCard).queryByRole('button', { name: /停止本次发送/ })).toBeNull()

    // Inspect conflict
    const conflictCard = screen.getByTestId('queue-item-q-conflict-e018')
    const conflictBtn = within(conflictCard).getByRole('button', { name: /查看差异/ })
    await user.click(conflictBtn)
    expect(onInspectConflict).toHaveBeenCalledTimes(1)
    expect(onInspectConflict.mock.calls[0]?.[0].id).toBe('q-conflict-e018')

    // Switch to external for QUOTA_EXCEEDED item & specific slot
    const quotaCard = screen.getByTestId('queue-item-q-failed-quota')
    await user.click(
      within(quotaCard).getByRole('button', {
        name: '改为仅登记位置：L-18 核磁原始采集包（NMR_L18）',
      }),
    )
    expect(onSwitchToExternal).toHaveBeenCalledTimes(1)
    expect(onSwitchToExternal.mock.calls[0]?.[0].id).toBe('q-failed-quota')

    await user.click(
      within(quotaCard).getByRole('button', {
        name: '仅登记此文件位置：NMR_L18/1/fid',
      }),
    )
    expect(onSwitchToExternal).toHaveBeenCalledTimes(2)
    expect(onSwitchToExternal.mock.calls[1]?.[1]?.localFileId).toBe('slot-nmr-1')

    // Open draft/record & refresh
    await user.click(within(partialCard).getByRole('button', { name: /打开草稿/ }))
    expect(onOpenItem).toHaveBeenCalledTimes(1)
    expect(onOpenItem.mock.calls[0]?.[0].id).toBe('q-partial-e018')

    await user.click(screen.getByRole('button', { name: '刷新队列' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  test('3b. raw unsanitized failure code in saveState and top-level error prop never echo secrets', () => {
    const poisonedItem: SyncQueueItem = {
      id: 'q-poison',
      title: '恶意错误码防护测试',
      kind: 'draft',
      saveState: {
        state: 'failed',
        code: 'https://evil.example/token=abc123',
        localCopy: false,
      },
      updatedAt: '2026-12-23T12:00:00Z',
      totalSlots: 0,
      verifiedSlots: 0,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 0,
    }

    renderQueueView({
      items: [poisonedItem],
      error: new Error('postgres://user:pass@127.0.0.1/eln?ssl=true'),
    })

    const root = screen.getByTestId('queue-view')
    expect(root.textContent).not.toContain('evil.example')
    expect(root.textContent).not.toContain('abc123')
    expect(root.textContent).not.toContain('postgres://')
    expect(root.textContent).not.toContain('127.0.0.1')
    expect(screen.getByTestId('queue-item-q-poison').textContent).toContain('尚未写入本机存储')
    expect(screen.getByTestId('queue-error-alert').textContent).toContain('同步或队列操作未完成')
  })

  test('4. offline, sessionExpired prop, and item-level STALE_SESSION lock retry/sync actions cleanly and guide user to re-login original account', async () => {
    const { user, rerender, props, onOpenAccount, onRetryItem, onRetryAllFailed } =
      renderQueueView({ offline: true })

    expect(screen.getByTestId('queue-offline-banner').textContent).toContain('当前处于离线状态')
    expect(isDisabled(screen.getByTestId('queue-retry-all-btn'))).toBe(true)

    const netCard = screen.getByTestId('queue-item-q-failed-net')
    expect(isDisabled(within(netCard).getByRole('button', { name: /重试：/ }))).toBe(true)
    expect(onRetryItem).not.toHaveBeenCalled()
    expect(onRetryAllFailed).not.toHaveBeenCalled()

    // Now test sessionExpired lockout (online, expired session)
    rerender(
      <StrictMode>
        <QueueView {...props} offline={false} sessionExpired={true} />
      </StrictMode>,
    )

    const sessionBanner = screen.getByTestId('queue-session-expired-banner')
    expect(sessionBanner.getAttribute('role')).toBe('alert')
    expect(sessionBanner.textContent).toContain(SESSION_PAUSED_BANNER_MESSAGE)
    expect(sessionBanner.textContent).toContain('不支持跨账号转移')

    expect(isDisabled(screen.getByTestId('queue-retry-all-btn'))).toBe(true)
    expect(isDisabled(within(netCard).getByRole('button', { name: /重试：/ }))).toBe(true)

    const quotaCard = screen.getByTestId('queue-item-q-failed-quota')
    expect(isDisabled(within(quotaCard).getByRole('button', { name: /改为仅登记位置/ }))).toBe(true)

    await user.click(within(sessionBanner).getByRole('button', { name: '重新登录原账号' }))
    expect(onOpenAccount).toHaveBeenCalledTimes(1)

    // Item-level STALE_SESSION also pauses queue even when sessionExpired prop is false
    const staleItem: SyncQueueItem = {
      id: 'q-stale',
      title: '会话过期条目',
      kind: 'draft',
      saveState: { state: 'failed', code: 'STALE_SESSION', localCopy: true },
      errorCode: 'STALE_SESSION',
      updatedAt: '2026-12-23T12:00:00Z',
      totalSlots: 0,
      verifiedSlots: 0,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 0,
    }
    rerender(
      <StrictMode>
        <QueueView {...props} offline={false} sessionExpired={false} items={[staleItem]} />
      </StrictMode>,
    )
    expect(screen.getByTestId('queue-session-expired-banner').textContent).toContain(
      SESSION_PAUSED_BANNER_MESSAGE,
    )
    expect(isDisabled(screen.getByTestId('queue-retry-all-btn'))).toBe(true)
  })

  test('5. discard confirmation <Dialog>: initial focus on safe Cancel, Escape closes & restores focus (including hidden-trigger fallback), explicit confirm & rejection alert', async () => {
    const discardDeferred = createDeferred<void>()
    const { user, onDiscardLocalItem } = renderQueueView()

    // Cloud-confirmed item must NEVER expose "放弃本机未传项"
    const syncedCard = screen.getByTestId('queue-item-q-synced-p06')
    expect(within(syncedCard).queryByRole('button', { name: /放弃本机未传项/ })).toBeNull()

    const localCard = screen.getByTestId('queue-item-q-local-e019')
    const triggerBtn = within(localCard).getByRole('button', {
      name: '放弃本机未传项：E-019 离线现场快记（pH 4.2 对照）',
    })

    // Open dialog: initial focus lands on safe "取消", callback NOT fired yet
    await user.click(triggerBtn)
    expect(onDiscardLocalItem).not.toHaveBeenCalled()

    const dialog = document.querySelector('dialog[open]')
    expect(dialog).not.toBeNull()
    const cancelBtn = within(dialog as HTMLElement).getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelBtn)
    expect(dialog?.textContent).toContain('永久丢失警告')

    // Escape closes dialog and restores focus to visible trigger button
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeNull()
    })
    expect(document.activeElement).toBe(triggerBtn)

    // Reopen, hide trigger button while dialog is open, then Escape -> fallback focus target (NEVER document.body!)
    await user.click(triggerBtn)
    expect(document.querySelector('dialog[open]')).not.toBeNull()
    triggerBtn.hidden = true
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeNull()
    })
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).not.toBeNull()
    expect(document.activeElement).not.toBe(triggerBtn)
    triggerBtn.hidden = false

    // Reopen and test rejection inside dialog with secret scrubbing
    onDiscardLocalItem.mockRejectedValueOnce(
      new Error('LOCAL_WRITE_FAILED raw /var/secret/token'),
    )
    await user.click(triggerBtn)
    const openDialog = document.querySelector('dialog[open]') as HTMLElement
    const confirmBtn = within(openDialog).getByTestId('confirm-discard-local-btn')
    await user.click(confirmBtn)

    expect(onDiscardLocalItem).toHaveBeenCalledTimes(1)
    const dialogAlert = await within(openDialog).findByTestId('discard-dialog-error')
    expect(dialogAlert.getAttribute('role')).toBe('alert')
    expect(dialogAlert.textContent).not.toContain('/var/secret/token')
    expect(document.querySelector('dialog[open]')).not.toBeNull()

    // Test submitting mutex + Escape blocked while submitting, then clean resolve
    onDiscardLocalItem.mockImplementationOnce(() => discardDeferred.promise)
    await user.click(confirmBtn)
    expect(isDisabled(confirmBtn)).toBe(true)
    await user.keyboard('{Escape}')
    expect(document.querySelector('dialog[open]')).not.toBeNull()

    await act(async () => {
      discardDeferred.resolve()
      await discardDeferred.promise
    })
    await waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeNull()
    })
    expect(screen.getByTestId('queue-live-status').textContent).toContain('已放弃本机未传项')
  })

  test('6. omitted callbacks honestly disable mutations; filter tabs work; synchronous queueKey switch resets dialogs/errors & discards late promises', async () => {
    // 6a. Omitted callbacks honestly disable mutations
    const syncingItem = makeSyncingItem()
    const items = [...createDefaultQueueHarnessItems(), syncingItem]
    const user = userEvent.setup()
    const { unmount } = render(
      <StrictMode>
        <QueueView queueKey="readonly-space" items={items} />
      </StrictMode>,
    )

    expect(isDisabled(screen.getByTestId('queue-retry-all-btn'))).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-failed-net')).getByRole('button', { name: /重试：/ }),
      ),
    ).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-syncing-1')).getByRole('button', {
          name: /停止本次发送/,
        }),
      ),
    ).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-conflict-e018')).getByRole('button', {
          name: /查看差异/,
        }),
      ),
    ).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-failed-quota')).getByRole('button', {
          name: /改为仅登记位置/,
        }),
      ),
    ).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-local-e019')).getByRole('button', {
          name: /放弃本机未传项/,
        }),
      ),
    ).toBe(true)

    // Filter tabs work uncontrolled with accurate aria-pressed & filtering
    const partialTab = screen.getByRole('button', { name: /部分待传/ })
    await user.click(partialTab)
    expect(partialTab.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('queue-item-q-partial-e018').isConnected).toBe(true)
    expect(screen.queryByTestId('queue-item-q-synced-p06')).toBeNull()

    const syncedTab = screen.getByRole('button', { name: /已同步/ })
    await user.click(syncedTab)
    expect(syncedTab.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('queue-item-q-synced-p06').isConnected).toBe(true)
    expect(screen.queryByTestId('queue-item-q-partial-e018')).toBeNull()
    unmount()

    // 6b. Synchronous queueKey switch (0 -> -0 and NaN stability) hard-resets dialogs/errors & discards late promises
    const lateRetry = createDeferred<void>()
    const onRetryA = vi.fn(() => lateRetry.promise)
    const onDiscardA = vi.fn()

    function ScopeSwitchHost() {
      const [key, setKey] = useState<string | number>(0)
      const [filter, setFilter] = useState<QueueFilter | undefined>(undefined)
      const currentItems = Object.is(key, 0)
        ? createDefaultQueueHarnessItems()
        : [
            {
              id: 'q-space-b-1',
              title: '空间 B 独立队列项',
              kind: 'draft' as const,
              saveState: { state: 'local' as const },
              updatedAt: '2026-12-24T01:00:00Z',
              totalSlots: 0,
              verifiedSlots: 0,
              pendingSlots: 0,
              failedSlots: 0,
              externalSlots: 0,
            },
          ]

      return (
        <StrictMode>
          <button type="button" onClick={() => setKey(-0)}>
            switch-neg-zero
          </button>
          <button type="button" onClick={() => setKey(Number.NaN)}>
            switch-nan
          </button>
          <QueueView
            queueKey={key}
            items={currentItems}
            filter={filter}
            onFilterChange={setFilter}
            onRetryItem={onRetryA}
            onDiscardLocalItem={onDiscardA}
          />
        </StrictMode>
      )
    }

    const hostUser = userEvent.setup()
    render(<ScopeSwitchHost />)

    // Trigger in-flight retry AND open discard dialog on queueKey = 0
    await hostUser.click(
      within(screen.getByTestId('queue-item-q-failed-net')).getByRole('button', { name: /重试：/ }),
    )
    await hostUser.click(
      within(screen.getByTestId('queue-item-q-local-e019')).getByRole('button', {
        name: /放弃本机未传项/,
      }),
    )
    expect(document.querySelector('dialog[open]')).not.toBeNull()

    // Switch queueKey from 0 -> -0: dialog closes synchronously, items switch cleanly
    await hostUser.click(screen.getByRole('button', { name: 'switch-neg-zero' }))
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(screen.getByTestId('queue-item-q-space-b-1').isConnected).toBe(true)

    // Reject late promise from queueKey = 0 -> MUST be discarded with zero error leak into -0!
    await act(async () => {
      lateRetry.reject(new Error('NETWORK_INTERRUPTED'))
      await lateRetry.promise.catch(() => undefined)
    })
    expect(screen.queryByTestId('queue-error-alert')).toBeNull()
    expect(screen.getByTestId('queue-live-status').textContent).toBe('')

    // Switch to NaN and verify stable render without crashing or infinite loop
    await hostUser.click(screen.getByRole('button', { name: 'switch-nan' }))
    expect(screen.getByTestId('queue-item-q-space-b-1').isConnected).toBe(true)
  })

  test('7. empty state, filter-empty reset, and external-only slot rendering work honestly', async () => {
    const externalOnlyItem: SyncQueueItem = {
      id: 'q-ext-only',
      recordId: 'rec-ext-1',
      title: '外部核磁数据仅登记位置',
      kind: 'source',
      saveState: { state: 'synced' },
      updatedAt: '2026-12-23T14:00:00Z',
      totalSlots: 1,
      verifiedSlots: 0,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 1,
      slots: [
        {
          localFileId: 'slot-ext-1',
          name: 'NMR_L18/1/fid',
          bytes: 52_000_000,
          status: 'external_only',
        },
      ],
    }

    const { user, rerender, props } = renderQueueView({ items: [] })
    expect(screen.getByTestId('queue-empty').textContent).toContain('当前同步队列为空')

    rerender(
      <StrictMode>
        <QueueView {...props} items={[externalOnlyItem]} />
      </StrictMode>,
    )
    expect(screen.getByTestId('cloud-confirmed-count').textContent).toBe('1')
    expect(screen.getByTestId('scope-card-local').textContent).toContain('0 B')
    expect(screen.getByTestId('queue-slot-slot-ext-1').textContent).toContain('仅登记位置')
    expect(screen.getByTestId('queue-slot-slot-ext-1').textContent).toContain('不上传文件字节')

    // Click empty filter bucket -> shows empty filter card and reset button works
    const filterBar = screen.getByTestId('queue-filter-bar')
    await user.click(within(filterBar).getByRole('button', { name: /失败/ }))
    expect(screen.getByTestId('queue-filter-empty').textContent).toContain('暂无条目')
    await user.click(screen.getByRole('button', { name: '查看全部队列项' }))
    expect(screen.getByTestId('queue-item-q-ext-only').isConnected).toBe(true)
  })

  test('8. mountQueueViewHarness StrictMode smoke test exercises AC04 retry, external switch, filter, and discard cleanly', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const user = userEvent.setup()

    const handle = mountQueueViewHarness(container)
    try {
      await waitFor(() => {
        expect(within(container).getByTestId('local-unsynced-count').textContent).toBe('5')
      })
      expect(within(container).getByTestId('cloud-confirmed-count').textContent).toBe('1')

      // Retry partial upload item -> transitions to synced
      const partialCard = within(container).getByTestId('queue-item-q-partial-e018')
      await user.click(within(partialCard).getByRole('button', { name: /重试：/ }))
      await waitFor(() => {
        expect(within(container).getByTestId('cloud-confirmed-count').textContent).toBe('2')
      })
      expect(handle.log.retries).toHaveLength(1)

      // Switch QUOTA_EXCEEDED item to external-only
      const quotaCard = within(container).getByTestId('queue-item-q-failed-quota')
      await user.click(within(quotaCard).getByRole('button', { name: /改为仅登记位置：/ }))
      await waitFor(() => {
        expect(within(container).getByTestId('cloud-confirmed-count').textContent).toBe('3')
      })
      expect(handle.log.externalSwitches).toHaveLength(1)

      // Discard local pending item through explicit Dialog
      const localCard = within(container).getByTestId('queue-item-q-local-e019')
      await user.click(within(localCard).getByRole('button', { name: /放弃本机未传项：/ }))
      const dialog = container.querySelector('dialog[open]') as HTMLElement
      expect(dialog).not.toBeNull()
      await user.click(within(dialog).getByTestId('confirm-discard-local-btn'))
      await waitFor(() => {
        expect(within(container).queryByTestId('queue-item-q-local-e019')).toBeNull()
      })
      expect(handle.log.discards).toEqual(['q-local-e019'])
    } finally {
      handle.unmount()
      container.remove()
    }
  })

  test('9. [P0-1] synced items with verifiedSlots < managedSlots, unknown runtime slot status, or overflowing counts are never counted as cloud-confirmed', () => {
    const underVerifiedItem: SyncQueueItem = {
      id: 'q-under-verified',
      draftId: 'draft-uv-1',
      title: '未全部核验却标为已同步 E-101',
      kind: 'source',
      saveState: { state: 'synced' },
      updatedAt: '2026-12-23T12:10:00Z',
      totalSlots: 3,
      verifiedSlots: 2,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 0,
    }

    const unknownStatusSlotItem: SyncQueueItem = {
      id: 'q-unknown-slot',
      draftId: 'draft-unk-1',
      title: '含未知附件槽状态 E-102',
      kind: 'source',
      saveState: { state: 'synced' },
      updatedAt: '2026-12-23T12:12:00Z',
      totalSlots: 1,
      verifiedSlots: 1,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 0,
      slots: [
        {
          localFileId: 'slot-unk-1',
          name: 'mystery_raw.bin',
          bytes: 4096,
          status: 'corrupted_runtime_state' as unknown as QueueFileSlotState,
        },
      ],
    }

    const overflowSlotsItem: SyncQueueItem = {
      id: 'q-overflow-slots',
      draftId: 'draft-ov-1',
      title: '计数溢出异常项 E-103',
      kind: 'source',
      saveState: { state: 'synced' },
      updatedAt: '2026-12-23T12:14:00Z',
      totalSlots: Number.MAX_SAFE_INTEGER,
      verifiedSlots: Number.MAX_SAFE_INTEGER,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 1,
    }

    expect(isItemActuallyComplete(underVerifiedItem)).toBe(false)
    expect(isItemStateInconsistent(underVerifiedItem)).toBe(true)

    expect(getItemSlotMetrics(unknownStatusSlotItem).hasInvalidCount).toBe(true)
    expect(isItemActuallyComplete(unknownStatusSlotItem)).toBe(false)
    expect(isItemStateInconsistent(unknownStatusSlotItem)).toBe(true)

    expect(getItemSlotMetrics(overflowSlotsItem).hasInvalidCount).toBe(true)
    expect(isItemActuallyComplete(overflowSlotsItem)).toBe(false)
    expect(isItemStateInconsistent(overflowSlotsItem)).toBe(true)

    renderQueueView({ items: [underVerifiedItem, unknownStatusSlotItem, overflowSlotsItem] })

    expect(screen.getByTestId('cloud-confirmed-count').textContent).toBe('0')
    expect(screen.getByTestId('local-unsynced-count').textContent).toBe('3')

    const uvCard = screen.getByTestId('queue-item-q-under-verified')
    expect(uvCard.getAttribute('data-actually-complete')).toBe('false')
    expect(uvCard.getAttribute('data-state-inconsistent')).toBe('true')
    expect(within(uvCard).getByTestId('queue-inconsistency-q-under-verified').textContent).toContain(
      STATE_INCONSISTENCY_WARNING,
    )
    expect(within(uvCard).queryByText('已同步')).toBeNull()

    const unkCard = screen.getByTestId('queue-item-q-unknown-slot')
    expect(unkCard.getAttribute('data-actually-complete')).toBe('false')
    expect(unkCard.getAttribute('data-state-inconsistent')).toBe('true')
    expect(within(unkCard).getByTestId('queue-slot-slot-unk-1').textContent).toContain('状态异常')
    expect(within(unkCard).queryByText('已同步')).toBeNull()
  })

  test('10. [P1-3] error={{ code: SESSION_EXPIRED }} prop and action rejection with STALE_SESSION lock all retry/external actions and unlock on refresh or queueKey switch', async () => {
    // 10a. error prop with SESSION_EXPIRED triggers session lockout banner & disables all sync/external buttons
    const { user, rerender, props, onRetryItem, onRefresh } = renderQueueView({
      sessionExpired: false,
      error: { code: 'SESSION_EXPIRED' },
    })

    expect(screen.getByTestId('queue-view').getAttribute('data-queue-session-locked')).toBe('true')
    expect(screen.getByTestId('queue-session-expired-banner').textContent).toContain(
      SESSION_PAUSED_BANNER_MESSAGE,
    )
    expect(isDisabled(screen.getByTestId('queue-retry-all-btn'))).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-failed-net')).getByRole('button', { name: /重试：/ }),
      ),
    ).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-partial-e018')).getByRole('button', {
          name: '重试此附件：E018_cv_screen.png',
        }),
      ),
    ).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-failed-quota')).getByRole('button', {
          name: /改为仅登记位置/,
        }),
      ),
    ).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-failed-quota')).getByRole('button', {
          name: '仅登记此文件位置：NMR_L18/1/fid',
        }),
      ),
    ).toBe(true)

    // 10b. Clear error prop -> actions unlocked; then reject retry with STALE_SESSION -> locks actions immediately
    rerender(
      <StrictMode>
        <QueueView {...props} sessionExpired={false} error={undefined} />
      </StrictMode>,
    )
    expect(screen.queryByTestId('queue-session-expired-banner')).toBeNull()

    onRetryItem.mockRejectedValueOnce({ code: 'STALE_SESSION' })
    const retryBtn = within(screen.getByTestId('queue-item-q-failed-net')).getByRole('button', {
      name: /重试：/,
    })
    await user.click(retryBtn)

    await waitFor(() => {
      expect(screen.getByTestId('queue-session-expired-banner').isConnected).toBe(true)
    })
    expect(screen.getByTestId('queue-view').getAttribute('data-queue-session-locked')).toBe('true')
    expect(isDisabled(screen.getByTestId('queue-retry-all-btn'))).toBe(true)
    expect(isDisabled(retryBtn)).toBe(true)
    expect(
      isDisabled(
        within(screen.getByTestId('queue-item-q-failed-quota')).getByRole('button', {
          name: /改为仅登记位置/,
        }),
      ),
    ).toBe(true)

    // Successful onRefresh clears action-triggered session lock
    onRefresh.mockResolvedValueOnce(undefined)
    await user.click(screen.getByRole('button', { name: '刷新队列' }))
    await waitFor(() => {
      expect(screen.queryByTestId('queue-session-expired-banner')).toBeNull()
    })
    expect(isDisabled(retryBtn)).toBe(false)

    // Trigger STALE_SESSION again, then switch queueKey -> synchronously clears lock
    onRetryItem.mockRejectedValueOnce({ code: 'STALE_SESSION' })
    await user.click(retryBtn)
    await waitFor(() => {
      expect(screen.getByTestId('queue-session-expired-banner').isConnected).toBe(true)
    })
    rerender(
      <StrictMode>
        <QueueView {...props} queueKey="space-b" sessionExpired={false} error={undefined} />
      </StrictMode>,
    )
    expect(screen.queryByTestId('queue-session-expired-banner')).toBeNull()
    expect(screen.getByTestId('queue-view').getAttribute('data-queue-session-locked')).toBe('false')
  })

  test('11. [P1-4] syncing and conflict items block item-level and per-slot retry and switch-to-external actions', () => {
    const syncingWithFailedSlot: SyncQueueItem = {
      id: 'q-syncing-mixed',
      draftId: 'draft-sync-mixed',
      title: '同步中但含历史失败槽 E-104',
      kind: 'source',
      saveState: { state: 'syncing' },
      updatedAt: '2026-12-23T12:20:00Z',
      totalSlots: 2,
      verifiedSlots: 0,
      pendingSlots: 1,
      failedSlots: 1,
      externalSlots: 0,
      canCancel: true,
      canSwitchToExternal: true,
      slots: [
        {
          localFileId: 'slot-sm-1',
          name: 'scan_pending.csv',
          bytes: 1024,
          status: 'pending',
        },
        {
          localFileId: 'slot-sm-2',
          name: 'scan_oversize.raw',
          bytes: 50_000_000,
          status: 'failed',
          errorCode: 'QUOTA_EXCEEDED',
        },
      ],
    }

    const conflictWithFailedSlot: SyncQueueItem = {
      id: 'q-conflict-mixed',
      recordId: 'rec-conf-1',
      title: '冲突项但含待传与超限槽 E-105',
      kind: 'record_patch',
      saveState: { state: 'conflict', baseVersion: 1, currentVersion: 2 },
      updatedAt: '2026-12-23T12:25:00Z',
      totalSlots: 2,
      verifiedSlots: 0,
      pendingSlots: 1,
      failedSlots: 1,
      externalSlots: 0,
      canSwitchToExternal: true,
      slots: [
        {
          localFileId: 'slot-cm-1',
          name: 'notes_patch.png',
          bytes: 2048,
          status: 'pending',
        },
        {
          localFileId: 'slot-cm-2',
          name: 'huge_dataset.bin',
          bytes: 90_000_000,
          status: 'failed',
          errorCode: 'FILE_TOO_LARGE',
        },
      ],
    }

    expect(isItemRetryable(syncingWithFailedSlot)).toBe(false)
    expect(canOfferSwitchToExternal(syncingWithFailedSlot)).toBe(false)
    expect(isItemRetryable(conflictWithFailedSlot)).toBe(false)
    expect(canOfferSwitchToExternal(conflictWithFailedSlot)).toBe(false)

    renderQueueView({ items: [syncingWithFailedSlot, conflictWithFailedSlot] })

    const syncCard = screen.getByTestId('queue-item-q-syncing-mixed')
    expect(within(syncCard).queryByRole('button', { name: /重试/ })).toBeNull()
    expect(within(syncCard).queryByRole('button', { name: /仅登记/ })).toBeNull()

    const conflictCard = screen.getByTestId('queue-item-q-conflict-mixed')
    expect(within(conflictCard).queryByRole('button', { name: /重试/ })).toBeNull()
    expect(within(conflictCard).queryByRole('button', { name: /仅登记/ })).toBeNull()
    expect(within(conflictCard).getByRole('button', { name: /查看差异/ }).isConnected).toBe(true)
  })

  test('12. [P1-7 & REQ-G08-01] discard dialog preserves identical structuredClone, but invalidates on title/draftId/updatedAt/operationKey/slot changes, syncing, or canDiscardLocal=false', async () => {
    const baseItem: SyncQueueItem = {
      id: 'q-live-discard',
      draftId: 'draft-live-1',
      title: '初始草稿标题 E-106',
      kind: 'draft',
      saveState: { state: 'local' },
      operationKeyShort: 'op-live-01',
      updatedAt: '2026-12-23T12:30:00Z',
      totalSlots: 1,
      verifiedSlots: 0,
      pendingSlots: 1,
      failedSlots: 0,
      externalSlots: 0,
      slots: [
        { localFileId: 'slot-ld-1', name: 'img1.jpg', bytes: 2048, status: 'pending' },
      ],
      canDiscardLocal: true,
    }

    const { user, rerender, props, onDiscardLocalItem } = renderQueueView({ items: [baseItem] })

    const trigger = screen.getByRole('button', { name: '放弃本机未传项：初始草稿标题 E-106' })
    await user.click(trigger)
    const openDialog = document.querySelector('dialog[open]') as HTMLElement
    expect(openDialog).not.toBeNull()
    expect(openDialog.textContent).toContain('初始草稿标题 E-106')

    // Identical structuredClone MUST NOT falsely invalidate or block the open dialog
    rerender(
      <StrictMode>
        <QueueView {...props} items={[structuredClone(baseItem)]} />
      </StrictMode>,
    )
    expect(document.querySelector('dialog[open]')).not.toBeNull()

    // Changing title while dialog is open invalidates old confirmation and forces re-inspection
    const updatedTitleItem: SyncQueueItem = {
      ...baseItem,
      title: '已更新草稿标题 E-106-v2',
    }
    rerender(
      <StrictMode>
        <QueueView {...props} items={[updatedTitleItem]} />
      </StrictMode>,
    )
    await waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeNull()
    })
    expect(onDiscardLocalItem).not.toHaveBeenCalled()

    // Reopen on updated title, then transition to syncing -> auto-closes cleanly
    await user.click(
      screen.getByRole('button', { name: '放弃本机未传项：已更新草稿标题 E-106-v2' }),
    )
    expect(document.querySelector('dialog[open]')).not.toBeNull()

    rerender(
      <StrictMode>
        <QueueView {...props} items={[{ ...updatedTitleItem, saveState: { state: 'syncing' } }]} />
      </StrictMode>,
    )
    await waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeNull()
    })
    expect(onDiscardLocalItem).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(document.body)

    // Reopen when local again, then flip canDiscardLocal to false -> dialog auto-closes cleanly
    rerender(
      <StrictMode>
        <QueueView {...props} items={[updatedTitleItem]} />
      </StrictMode>,
    )
    await user.click(
      screen.getByRole('button', { name: '放弃本机未传项：已更新草稿标题 E-106-v2' }),
    )
    expect(document.querySelector('dialog[open]')).not.toBeNull()

    rerender(
      <StrictMode>
        <QueueView {...props} items={[{ ...updatedTitleItem, canDiscardLocal: false }]} />
      </StrictMode>,
    )
    await waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeNull()
    })
    expect(onDiscardLocalItem).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(document.body)
  })

  test('13. [P2-1 & P2-2 & headings] partial.pendingCount reflects in slot progress, pending bytes clamp safely without Infinity->0 B, and section heading uses h2', () => {
    // P2-1: partial.pendingCount reflected even when pendingSlots is stale at 0
    const partialStaleCountItem: SyncQueueItem = {
      id: 'q-partial-stale',
      draftId: 'draft-ps-1',
      title: '部分待传计数补齐 E-107',
      kind: 'draft',
      saveState: { state: 'partial', pendingCount: 2 },
      updatedAt: '2026-12-23T12:40:00Z',
      totalSlots: 3,
      verifiedSlots: 1,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 0,
    }

    const metrics = getItemSlotMetrics(partialStaleCountItem)
    expect(metrics.pendingSlots).toBe(2)
    expect(metrics.totalSlots).toBe(3)
    expect(metrics.managedSlots).toBe(3)

    // P2-2: byte overflow clamping & non-safe bytes rejection
    const hugeBytesItemA: SyncQueueItem = {
      id: 'q-huge-a',
      draftId: 'draft-ha',
      title: '超大体积防溢出 A',
      kind: 'source',
      saveState: { state: 'local' },
      updatedAt: '2026-12-23T12:45:00Z',
      totalSlots: 4,
      verifiedSlots: 0,
      pendingSlots: 4,
      failedSlots: 0,
      externalSlots: 0,
      slots: [
        { localFileId: 's-max-1', name: 'a.bin', bytes: Number.MAX_SAFE_INTEGER, status: 'pending' },
        { localFileId: 's-max-2', name: 'b.bin', bytes: Number.MAX_SAFE_INTEGER, status: 'failed' },
        { localFileId: 's-inf', name: 'c.bin', bytes: Number.POSITIVE_INFINITY, status: 'pending' },
        { localFileId: 's-frac', name: 'd.bin', bytes: 12.5, status: 'pending' },
      ],
    }

    const hugeBytesItemB: SyncQueueItem = {
      ...hugeBytesItemA,
      id: 'q-huge-b',
      title: '超大体积防溢出 B',
    }

    expect(computeItemLocalPendingBytes(hugeBytesItemA)).toBe(Number.MAX_SAFE_INTEGER)
    const summary = computeQueueSummary([hugeBytesItemA, hugeBytesItemB])
    expect(summary.totalLocalPendingBytes).toBe(Number.MAX_SAFE_INTEGER)
    expect(Number.isSafeInteger(summary.totalLocalPendingBytes)).toBe(true)
    expect(formatQueueBytes(summary.totalLocalPendingBytes)).not.toBe('0 B')

    renderQueueView({ items: [partialStaleCountItem, hugeBytesItemA, hugeBytesItemB] })

    // Clean h2 section heading (AppShell owns h1)
    const mainHeading = screen.getByRole('heading', { name: '同步队列与上传状态' })
    expect(mainHeading.tagName).toBe('H2')

    const partialCard = screen.getByTestId('queue-item-q-partial-stale')
    expect(partialCard.textContent).toContain('附件核验进度：已核验 1 / 3 项（待传 2，失败 0）')
    const progress = within(partialCard).getByRole('progressbar')
    expect(progress.getAttribute('value')).toBe('1')
    expect(progress.getAttribute('max')).toBe('3')

    // Local scope card shows clamped huge bytes (never '0 B')
    expect(screen.getByTestId('scope-card-local').textContent).not.toContain('0 B')
    expect(screen.getByTestId('scope-card-local').textContent).toContain('GiB')
  })

  test('14. [REQ-G08-01 #2] q-local-e019 discard confirmation binds identity, version, and impact: rejects mutated draftId/updatedAt/title/operationKeyShort/slots, allows exact structuredClone', async () => {
    const baseItems = createDefaultQueueHarnessItems()
    const target = baseItems.find((entry) => entry.id === 'q-local-e019')!
    expect(target).toBeDefined()

    const mutations: ReadonlyArray<{
      name: string
      mutate: (item: SyncQueueItem) => SyncQueueItem
    }> = [
      {
        name: 'draftId changed',
        mutate: (item) => ({ ...item, draftId: 'draft-e019-replaced' }),
      },
      {
        name: 'updatedAt changed',
        mutate: (item) => ({ ...item, updatedAt: '2026-12-24T08:00:00Z' }),
      },
      {
        name: 'title changed',
        mutate: (item) => ({ ...item, title: 'E-019 新替换离线草稿' }),
      },
      {
        name: 'operationKeyShort changed',
        mutate: (item) => ({ ...item, operationKeyShort: 'op-999999' }),
      },
      {
        name: 'slot impact changed',
        mutate: (item) => ({
          ...item,
          totalSlots: 2,
          pendingSlots: 2,
          slots: [
            ...(item.slots ?? []),
            {
              localFileId: 'slot-e019-2',
              name: 'E019_extra.jpg',
              bytes: 512_000,
              status: 'pending',
            },
          ],
        }),
      },
    ]

    for (const testCase of mutations) {
      const { user, rerender, props, onDiscardLocalItem, unmount } = renderQueueView({
        items: [structuredClone(target)],
      })

      await user.click(
        screen.getByRole('button', {
          name: `放弃本机未传项：${target.title}`,
        }),
      )
      const openDialog = document.querySelector('dialog[open]') as HTMLElement
      expect(openDialog, `dialog should open before ${testCase.name}`).not.toBeNull()
      const staleConfirmBtn = within(openDialog).getByTestId('confirm-discard-local-btn')

      rerender(
        <StrictMode>
          <QueueView {...props} items={[testCase.mutate(structuredClone(target))]} />
        </StrictMode>,
      )

      expect(
        document.querySelector('dialog[open]'),
        `dialog must close when ${testCase.name}`,
      ).toBeNull()
      expect(isDisabled(staleConfirmBtn)).toBe(true)
      fireEvent.click(staleConfirmBtn)
      expect(onDiscardLocalItem, `must not discard after ${testCase.name}`).not.toHaveBeenCalled()
      unmount()
    }

    // Positive control: identical structuredClone keeps dialog open and confirms cleanly
    const { user, rerender, props, onDiscardLocalItem } = renderQueueView({
      items: [structuredClone(target)],
    })
    await user.click(
      screen.getByRole('button', {
        name: `放弃本机未传项：${target.title}`,
      }),
    )
    expect(document.querySelector('dialog[open]')).not.toBeNull()

    rerender(
      <StrictMode>
        <QueueView {...props} items={[structuredClone(target)]} />
      </StrictMode>,
    )
    const stillOpenDialog = document.querySelector('dialog[open]') as HTMLElement
    expect(stillOpenDialog).not.toBeNull()
    await user.click(within(stillOpenDialog).getByTestId('confirm-discard-local-btn'))
    expect(onDiscardLocalItem).toHaveBeenCalledTimes(1)
    expect(onDiscardLocalItem.mock.calls[0]?.[0].id).toBe('q-local-e019')
  })

  test('15. [REQ-G08-01 #3] q-synced-p06 duplicate localFileId or verifiedSlots=3 fails cloud confirmation while legitimate 2-slot control stays confirmed', () => {
    const validTwoSlot = createDefaultQueueHarnessItems().find(
      (entry) => entry.id === 'q-synced-p06',
    )!
    expect(validTwoSlot).toBeDefined()

    // Positive control: legitimate 2 unique verified slots === 2 verifiedSlots === 2 totalSlots
    expect(isItemActuallyComplete(validTwoSlot)).toBe(true)
    expect(isItemStateInconsistent(validTwoSlot)).toBe(false)

    // Negative 1: duplicate localFileId across two verified slots
    const duplicateSlotIdItem: SyncQueueItem = {
      ...structuredClone(validTwoSlot),
      slots: [
        { ...validTwoSlot.slots![0]!, localFileId: 'slot-p06-1' },
        { ...validTwoSlot.slots![1]!, localFileId: 'slot-p06-1' },
      ],
    }
    expect(getItemSlotMetrics(duplicateSlotIdItem).hasInvalidCount).toBe(true)
    expect(isItemActuallyComplete(duplicateSlotIdItem)).toBe(false)
    expect(isItemStateInconsistent(duplicateSlotIdItem)).toBe(true)

    // Negative 2: verifiedSlots=3 contradicting 2 verified slots (and totalSlots=2)
    const inflatedVerifiedItem: SyncQueueItem = {
      ...structuredClone(validTwoSlot),
      verifiedSlots: 3,
    }
    expect(getItemSlotMetrics(inflatedVerifiedItem).hasInvalidCount).toBe(true)
    expect(isItemActuallyComplete(inflatedVerifiedItem)).toBe(false)
    expect(isItemStateInconsistent(inflatedVerifiedItem)).toBe(true)

    // Negative 3: totalSlots=3 and verifiedSlots=3 contradicting 2-item slots array
    const inflatedBothItem: SyncQueueItem = {
      ...structuredClone(validTwoSlot),
      totalSlots: 3,
      verifiedSlots: 3,
    }
    expect(getItemSlotMetrics(inflatedBothItem).hasInvalidCount).toBe(true)
    expect(isItemActuallyComplete(inflatedBothItem)).toBe(false)
    expect(isItemStateInconsistent(inflatedBothItem)).toBe(true)

    // Render legitimate control -> cloudConfirmedCount=1
    const { rerender, props } = renderQueueView({ items: [validTwoSlot] })
    expect(screen.getByTestId('cloud-confirmed-count').textContent).toBe('1')
    expect(screen.getByTestId('local-unsynced-count').textContent).toBe('0')
    expect(screen.getByTestId('queue-item-q-synced-p06').getAttribute('data-actually-complete')).toBe(
      'true',
    )

    // Render duplicate localFileId -> cloudConfirmedCount=0, alert rendered, never "已同步"
    rerender(
      <StrictMode>
        <QueueView {...props} items={[duplicateSlotIdItem]} />
      </StrictMode>,
    )
    expect(screen.getByTestId('cloud-confirmed-count').textContent).toBe('0')
    expect(screen.getByTestId('local-unsynced-count').textContent).toBe('1')
    const dupCard = screen.getByTestId('queue-item-q-synced-p06')
    expect(dupCard.getAttribute('data-actually-complete')).toBe('false')
    expect(dupCard.getAttribute('data-state-inconsistent')).toBe('true')
    expect(within(dupCard).getByTestId('queue-inconsistency-q-synced-p06').textContent).toContain(
      STATE_INCONSISTENCY_WARNING,
    )
    expect(within(dupCard).queryByText('已同步')).toBeNull()

    // Render verifiedSlots=3 -> cloudConfirmedCount=0, alert rendered, never "已同步"
    rerender(
      <StrictMode>
        <QueueView {...props} items={[inflatedVerifiedItem]} />
      </StrictMode>,
    )
    expect(screen.getByTestId('cloud-confirmed-count').textContent).toBe('0')
    expect(screen.getByTestId('local-unsynced-count').textContent).toBe('1')
    const inflatedCard = screen.getByTestId('queue-item-q-synced-p06')
    expect(inflatedCard.getAttribute('data-actually-complete')).toBe('false')
    expect(inflatedCard.getAttribute('data-state-inconsistent')).toBe('true')
    expect(within(inflatedCard).queryByText('已同步')).toBeNull()
  })

  test('16. [REQ-G08-01 #3] in-flight discard blocks Escape, header close button, and repeated confirm without losing rejection state', async () => {
    const target = createDefaultQueueHarnessItems().find((entry) => entry.id === 'q-local-e019')!
    const pendingDiscard = createDeferred<void>()
    const { user, rerender, props, onDiscardLocalItem } = renderQueueView({
      items: [structuredClone(target)],
    })

    onDiscardLocalItem.mockImplementationOnce(() => pendingDiscard.promise)

    await user.click(
      screen.getByRole('button', {
        name: `放弃本机未传项：${target.title}`,
      }),
    )
    const openDialog = document.querySelector('dialog[open]') as HTMLElement
    const confirmBtn = within(openDialog).getByTestId('confirm-discard-local-btn')
    const closeBtn = within(openDialog).getByRole('button', { name: '关闭对话框' })

    // Synchronous repeated clicks MUST invoke callback only once
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(onDiscardLocalItem).toHaveBeenCalledTimes(1)
    expect(isDisabled(confirmBtn)).toBe(true)

    // Repeated Escape and header close button while in-flight MUST NOT close or lose state
    await user.keyboard('{Escape}')
    await user.keyboard('{Escape}')
    await user.click(closeBtn)
    expect(document.querySelector('dialog[open]')).not.toBeNull()
    expect(onDiscardLocalItem).toHaveBeenCalledTimes(1)

    // Reject while target mutated -> closes stale dialog AND surfaces alert on queue panel (zero lost error!)
    rerender(
      <StrictMode>
        <QueueView
          {...props}
          items={[{ ...structuredClone(target), title: 'E-019 提交期间已变更新标题' }]}
        />
      </StrictMode>,
    )
    expect(document.querySelector('dialog[open]')).not.toBeNull()

    await act(async () => {
      pendingDiscard.reject({ code: 'LOCAL_WRITE_FAILED' })
      await pendingDiscard.promise.catch(() => undefined)
    })

    await waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeNull()
    })
    expect(screen.getByTestId('queue-error-alert').textContent).toContain('本机写入未完成')
  })
})
