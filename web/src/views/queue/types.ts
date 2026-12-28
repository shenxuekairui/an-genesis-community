import type { SaveState } from '../../../../contracts/core.ts'

export type QueueFileSlotState =
  | 'verified'
  | 'uploading'
  | 'pending'
  | 'failed'
  | 'external_only'

export type QueueFileSlotStatus = {
  localFileId: string
  name: string
  bytes: number
  status: QueueFileSlotState
  errorCode?: string | undefined
}

export type SyncQueueItemKind = 'draft' | 'source' | 'record_patch' | 'link'

export type SyncQueueItem = {
  id: string
  draftId?: string | undefined
  recordId?: string | undefined
  title: string
  kind: SyncQueueItemKind
  saveState: SaveState
  operationKeyShort?: string | undefined
  updatedAt: string
  totalSlots: number
  verifiedSlots: number
  pendingSlots: number
  failedSlots: number
  externalSlots: number
  slots?: readonly QueueFileSlotStatus[] | undefined
  errorCode?: string | undefined
  retryCount?: number | undefined
  canCancel?: boolean | undefined
  canSwitchToExternal?: boolean | undefined
  canDiscardLocal?: boolean | undefined
}

export type QueueFilter = 'all' | 'pending' | 'partial' | 'failed' | 'conflict' | 'synced'

export type QueueScopeSummary = {
  localUnsyncedCount: number
  partialCount: number
  failedCount: number
  conflictCount: number
  syncingCount: number
  cloudConfirmedCount: number
  totalLocalPendingBytes: number
}

export type QueueErrorPresentation = {
  code: string
  message: string
  retryable: boolean
  requiresRelogin: boolean
  suggestsExternalOnly: boolean
}

export type QueueSlotMetrics = {
  totalSlots: number
  managedSlots: number
  verifiedSlots: number
  pendingSlots: number
  failedSlots: number
  externalSlots: number
  hasInvalidCount: boolean
}

export type QueueFilterCounts = Readonly<Record<QueueFilter, number>>
