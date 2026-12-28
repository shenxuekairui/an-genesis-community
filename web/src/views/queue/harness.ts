import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueueView } from './QueueView.tsx'
import type { QueueFileSlotStatus, QueueFilter, SyncQueueItem } from './types.ts'

export type QueueHarnessEventLog = {
  retries: Array<{ itemId: string, slotId?: string | undefined }>
  batchRetries: string[][]
  cancels: string[]
  conflictInspections: string[]
  opens: string[]
  externalSwitches: Array<{ itemId: string, slotId?: string | undefined }>
  discards: string[]
  accountOpens: number
  refreshes: number
}

export type QueueHarnessState = {
  queueKey?: string | number | null | undefined
  items: readonly SyncQueueItem[]
  offline: boolean
  sessionExpired: boolean
  lastSyncedAt: string | null
  filter: QueueFilter
  loading: boolean
  error?: unknown | undefined
}

export type MountQueueHarnessOptions = Partial<QueueHarnessState>

export function createDefaultQueueHarnessItems(): SyncQueueItem[] {
  return [
    {
      id: 'q-partial-e018',
      draftId: 'draft-e018-01',
      title: 'E-018 纸本记录与三张过程照片',
      kind: 'draft',
      saveState: { state: 'partial', pendingCount: 1 },
      operationKeyShort: 'op-8f1a2c',
      updatedAt: '2026-12-22T14:32:00Z',
      totalSlots: 3,
      verifiedSlots: 2,
      pendingSlots: 1,
      failedSlots: 0,
      externalSlots: 0,
      slots: [
        {
          localFileId: 'slot-e018-1',
          name: 'E018_notebook_p1.jpg',
          bytes: 1_840_000,
          status: 'verified',
        },
        {
          localFileId: 'slot-e018-2',
          name: 'E018_cell_bubbles.jpg',
          bytes: 2_120_000,
          status: 'verified',
        },
        {
          localFileId: 'slot-e018-3',
          name: 'E018_cv_screen.png',
          bytes: 1_460_000,
          status: 'pending',
        },
      ],
      canDiscardLocal: true,
    },
    {
      id: 'q-failed-net',
      draftId: 'draft-e017-02',
      title: 'E-017 电解采样补录与电极拍照',
      kind: 'source',
      saveState: { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true },
      operationKeyShort: 'op-3b7d9e',
      updatedAt: '2026-12-22T15:05:00Z',
      totalSlots: 1,
      verifiedSlots: 0,
      pendingSlots: 0,
      failedSlots: 1,
      externalSlots: 0,
      errorCode: 'NETWORK_INTERRUPTED',
      retryCount: 2,
      slots: [
        {
          localFileId: 'slot-e017-1',
          name: 'T17_electrode_after.jpg',
          bytes: 3_250_000,
          status: 'failed',
          errorCode: 'NETWORK_INTERRUPTED',
        },
      ],
      canDiscardLocal: true,
    },
    {
      id: 'q-failed-quota',
      draftId: 'draft-l18-nmr',
      title: 'L-18 核磁原始采集包（NMR_L18）',
      kind: 'source',
      saveState: { state: 'failed', code: 'QUOTA_EXCEEDED', localCopy: true },
      operationKeyShort: 'op-9c4e10',
      updatedAt: '2026-12-23T09:18:00Z',
      totalSlots: 2,
      verifiedSlots: 0,
      pendingSlots: 0,
      failedSlots: 2,
      externalSlots: 0,
      errorCode: 'QUOTA_EXCEEDED',
      slots: [
        {
          localFileId: 'slot-nmr-1',
          name: 'NMR_L18/1/fid',
          bytes: 48_234_496,
          status: 'failed',
          errorCode: 'QUOTA_EXCEEDED',
        },
        {
          localFileId: 'slot-nmr-2',
          name: 'NMR_L18/1/acqus',
          bytes: 18_432,
          status: 'failed',
          errorCode: 'QUOTA_EXCEEDED',
        },
      ],
      canSwitchToExternal: true,
      canDiscardLocal: true,
    },
    {
      id: 'q-conflict-e018',
      recordId: 'rec-e018',
      title: 'E-018 B 组电位核对修订（−1.40 V）',
      kind: 'record_patch',
      saveState: { state: 'conflict', baseVersion: 2, currentVersion: 3 },
      operationKeyShort: 'op-6a0f55',
      updatedAt: '2026-12-22T20:10:00Z',
      totalSlots: 0,
      verifiedSlots: 0,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 0,
      errorCode: 'VERSION_CONFLICT',
      canDiscardLocal: true,
    },
    {
      id: 'q-local-e019',
      draftId: 'draft-e019-offline',
      title: 'E-019 离线现场快记（pH 4.2 对照）',
      kind: 'draft',
      saveState: { state: 'local' },
      operationKeyShort: 'op-2e5b81',
      updatedAt: '2026-12-22T16:40:00Z',
      totalSlots: 1,
      verifiedSlots: 0,
      pendingSlots: 1,
      failedSlots: 0,
      externalSlots: 0,
      slots: [
        {
          localFileId: 'slot-e019-1',
          name: 'E019_ph_meter.jpg',
          bytes: 1_180_000,
          status: 'pending',
        },
      ],
      canDiscardLocal: true,
    },
    {
      id: 'q-synced-p06',
      recordId: 'rec-p06',
      title: 'P-06 催化剂制备批次与三件电极记录',
      kind: 'source',
      saveState: { state: 'synced' },
      operationKeyShort: 'op-1a9c04',
      updatedAt: '2026-12-18T11:20:00Z',
      totalSlots: 2,
      verifiedSlots: 2,
      pendingSlots: 0,
      failedSlots: 0,
      externalSlots: 0,
      slots: [
        {
          localFileId: 'slot-p06-1',
          name: 'P06_weighing_sheet.jpg',
          bytes: 960_000,
          status: 'verified',
        },
        {
          localFileId: 'slot-p06-2',
          name: 'P06_calcination_log.csv',
          bytes: 42_100,
          status: 'verified',
        },
      ],
      canDiscardLocal: false,
    },
  ]
}

export const DEFAULT_HARNESS_QUEUE_ITEMS: readonly SyncQueueItem[] =
  createDefaultQueueHarnessItems()

function applySlotMutation(
  item: SyncQueueItem,
  transformSlot: (slot: QueueFileSlotStatus) => QueueFileSlotStatus,
): SyncQueueItem {
  const nextSlots = item.slots ? item.slots.map(transformSlot) : undefined
  if (!nextSlots) {
    return {
      ...item,
      saveState: { state: 'synced' },
      verifiedSlots: item.totalSlots,
      pendingSlots: 0,
      failedSlots: 0,
      errorCode: undefined,
      retryCount: (item.retryCount ?? 0) + 1,
      updatedAt: '2026-12-24T06:00:00Z',
    }
  }

  let verifiedSlots = 0
  let pendingSlots = 0
  let failedSlots = 0
  let externalSlots = 0
  for (const slot of nextSlots) {
    if (slot.status === 'verified') verifiedSlots += 1
    else if (slot.status === 'pending' || slot.status === 'uploading') pendingSlots += 1
    else if (slot.status === 'failed') failedSlots += 1
    else if (slot.status === 'external_only') externalSlots += 1
  }

  const nextSaveState =
    failedSlots > 0
      ? item.saveState
      : pendingSlots > 0
        ? ({ state: 'partial', pendingCount: pendingSlots } as const)
        : ({ state: 'synced' } as const)

  return {
    ...item,
    saveState: nextSaveState,
    totalSlots: nextSlots.length,
    verifiedSlots,
    pendingSlots,
    failedSlots,
    externalSlots,
    slots: nextSlots,
    errorCode: failedSlots > 0 ? item.errorCode : undefined,
    retryCount: (item.retryCount ?? 0) + 1,
    updatedAt: '2026-12-24T06:00:00Z',
  }
}

// Dev / Playwright mount harness strictly inside web/src/views/queue/.
// Zero network requests; never imported by web/src/main.tsx or bundled into production builds.
export function mountQueueViewHarness(
  container: HTMLElement,
  options: MountQueueHarnessOptions = {},
): {
  log: QueueHarnessEventLog
  setState: (patch: Partial<QueueHarnessState>) => void
  getState: () => QueueHarnessState
  armDeferredDiscard: () => void
  resolveDeferredDiscard: () => void
  rejectDeferredDiscard: (code?: string) => void
  unmount: () => void
} {
  const log: QueueHarnessEventLog = {
    retries: [],
    batchRetries: [],
    cancels: [],
    conflictInspections: [],
    opens: [],
    externalSwitches: [],
    discards: [],
    accountOpens: 0,
    refreshes: 0,
  }

  let currentState: QueueHarnessState = {
    queueKey: options.queueKey ?? 'space-synthetic-a',
    items: options.items ?? createDefaultQueueHarnessItems(),
    offline: options.offline ?? false,
    sessionExpired: options.sessionExpired ?? false,
    lastSyncedAt:
      options.lastSyncedAt === undefined ? '2026-12-23T08:45:00Z' : options.lastSyncedAt,
    filter: options.filter ?? 'all',
    loading: options.loading ?? false,
    ...(options.error !== undefined ? { error: options.error } : {}),
  }

  let pushStateToReact: ((next: QueueHarnessState) => void) | null = null
  let deferNextDiscard = false
  let pendingDiscard: {
    itemId: string
    resolve: () => void
    reject: (reason?: unknown) => void
  } | null = null

  function updateState(patch: Partial<QueueHarnessState>) {
    currentState = { ...currentState, ...patch }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<QueueHarnessState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '1040px', margin: '0 auto' },
      },
      createElement(QueueView, {
        queueKey: state.queueKey,
        items: state.items,
        offline: state.offline,
        sessionExpired: state.sessionExpired,
        lastSyncedAt: state.lastSyncedAt,
        filter: state.filter,
        loading: state.loading,
        error: state.error,
        onFilterChange: (nextFilter) => {
          updateState({ filter: nextFilter })
          setStatus(`filter:${nextFilter}`)
        },
        onRetryItem: (item, slot) => {
          log.retries.push({
            itemId: item.id,
            ...(slot ? { slotId: slot.localFileId } : {}),
          })
          const nextItems = currentState.items.map((entry) => {
            if (entry.id !== item.id) return entry
            return applySlotMutation(entry, (entrySlot) => {
              if (slot && entrySlot.localFileId !== slot.localFileId) return entrySlot
              if (entrySlot.status === 'external_only') return entrySlot
              return { ...entrySlot, status: 'verified', errorCode: undefined }
            })
          })
          updateState({
            items: nextItems,
            lastSyncedAt: '2026-12-24T06:00:00Z',
          })
          setStatus(`retried:${item.id}${slot ? `:${slot.localFileId}` : ''}`)
        },
        onRetryAllFailed: (targets) => {
          const ids = targets.map((t) => t.id)
          log.batchRetries.push(ids)
          const idSet = new Set(ids)
          const nextItems = currentState.items.map((entry) => {
            if (!idSet.has(entry.id)) return entry
            return applySlotMutation(entry, (entrySlot) =>
              entrySlot.status === 'external_only'
                ? entrySlot
                : { ...entrySlot, status: 'verified', errorCode: undefined },
            )
          })
          updateState({
            items: nextItems,
            lastSyncedAt: '2026-12-24T06:00:00Z',
          })
          setStatus(`batch-retried:${ids.length}`)
        },
        onCancelItem: (item) => {
          log.cancels.push(item.id)
          const nextItems = currentState.items.map((entry) =>
            entry.id === item.id
              ? { ...entry, saveState: { state: 'local' } as const, canCancel: false }
              : entry,
          )
          updateState({ items: nextItems })
          setStatus(`cancelled:${item.id}`)
        },
        onInspectConflict: (item) => {
          log.conflictInspections.push(item.id)
          setStatus(`inspect-conflict:${item.id}`)
        },
        onOpenItem: (item) => {
          log.opens.push(item.id)
          setStatus(`open:${item.id}`)
        },
        onSwitchToExternal: (item, slot) => {
          log.externalSwitches.push({
            itemId: item.id,
            ...(slot ? { slotId: slot.localFileId } : {}),
          })
          const nextItems = currentState.items.map((entry) => {
            if (entry.id !== item.id) return entry
            return applySlotMutation(entry, (entrySlot) => {
              if (slot && entrySlot.localFileId !== slot.localFileId) return entrySlot
              if (entrySlot.status === 'verified') return entrySlot
              return { ...entrySlot, status: 'external_only', errorCode: undefined }
            })
          })
          updateState({
            items: nextItems,
            lastSyncedAt: '2026-12-24T06:00:00Z',
          })
          setStatus(`external:${item.id}${slot ? `:${slot.localFileId}` : ''}`)
        },
        onDiscardLocalItem: (item) => {
          log.discards.push(item.id)
          if (deferNextDiscard) {
            deferNextDiscard = false
            return new Promise<void>((resolve, reject) => {
              pendingDiscard = {
                itemId: item.id,
                resolve: () => {
                  updateState({
                    items: currentState.items.filter((entry) => entry.id !== item.id),
                  })
                  setStatus(`discarded:${item.id}`)
                  resolve()
                },
                reject: (err) => {
                  setStatus(`discard-failed:${item.id}`)
                  reject(err)
                },
              }
            })
          }
          updateState({
            items: currentState.items.filter((entry) => entry.id !== item.id),
          })
          setStatus(`discarded:${item.id}`)
        },
        onOpenAccount: () => {
          log.accountOpens += 1
          setStatus('open-account')
        },
        onRefresh: () => {
          log.refreshes += 1
          setStatus(`refreshed:${log.refreshes}`)
        },
      }),
      createElement('output', { 'data-testid': 'harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    log,
    setState: updateState,
    getState: () => currentState,
    armDeferredDiscard: () => {
      deferNextDiscard = true
    },
    resolveDeferredDiscard: () => {
      const active = pendingDiscard
      pendingDiscard = null
      active?.resolve()
    },
    rejectDeferredDiscard: (code = 'LOCAL_WRITE_FAILED') => {
      const active = pendingDiscard
      pendingDiscard = null
      active?.reject({ code })
    },
    unmount: () => {
      pushStateToReact = null
      pendingDiscard = null
      root.unmount()
    },
  }
}
