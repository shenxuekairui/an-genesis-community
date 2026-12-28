import type { SaveState } from '../../../../contracts/core.ts'
import type {
  QueueErrorPresentation,
  QueueFileSlotState,
  QueueFilter,
  QueueFilterCounts,
  QueueScopeSummary,
  QueueSlotMetrics,
  SyncQueueItem,
  SyncQueueItemKind,
} from './types.ts'

const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

export const QUEUE_FILTER_OPTIONS: readonly {
  id: QueueFilter
  label: string
}[] = [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '待同步' },
  { id: 'partial', label: '部分待传' },
  { id: 'failed', label: '失败' },
  { id: 'conflict', label: '版本冲突' },
  { id: 'synced', label: '已同步' },
]

export const SESSION_PAUSED_BANNER_MESSAGE =
  '会话已失效，已暂停同步；请重新登录原账号后继续，本机原件已保留'

export const STATE_INCONSISTENCY_WARNING =
  '状态不一致：仍有附件未核验，未计为已完成'

const QUEUE_ERROR_TABLE: Readonly<Record<string, QueueErrorPresentation>> = {
  LOCAL_QUOTA: {
    code: 'LOCAL_QUOTA',
    message: '本机存储空间不足，无法继续写入草稿或原件；请清理本机空间后重试，或先保留当前内容另存。',
    retryable: true,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  LOCAL_WRITE_FAILED: {
    code: 'LOCAL_WRITE_FAILED',
    message: '本机写入未完成，尚未落盘；请保留当前输入并重试或另存。',
    retryable: true,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  STORAGE_FULL: {
    code: 'STORAGE_FULL',
    message: '存储空间已满，本机原件已保留；请释放空间后重试，或改为仅登记位置。',
    retryable: false,
    requiresRelogin: false,
    suggestsExternalOnly: true,
  },
  QUOTA_EXCEEDED: {
    code: 'QUOTA_EXCEEDED',
    message: '服务器剩余空间不足，本机原件已保留；可改为仅登记位置，或释放云端容量后重试。',
    retryable: false,
    requiresRelogin: false,
    suggestsExternalOnly: true,
  },
  FILE_TOO_LARGE: {
    code: 'FILE_TOO_LARGE',
    message: '文件超过托管上传上限，本机原件已保留；建议改为仅登记位置（不上传文件字节）。',
    retryable: false,
    requiresRelogin: false,
    suggestsExternalOnly: true,
  },
  SESSION_EXPIRED: {
    code: 'SESSION_EXPIRED',
    message: `${SESSION_PAUSED_BANNER_MESSAGE}。`,
    retryable: false,
    requiresRelogin: true,
    suggestsExternalOnly: false,
  },
  STALE_SESSION: {
    code: 'STALE_SESSION',
    message: `${SESSION_PAUSED_BANNER_MESSAGE}。`,
    retryable: false,
    requiresRelogin: true,
    suggestsExternalOnly: false,
  },
  FORBIDDEN: {
    code: 'FORBIDDEN',
    message: '当前账号无权操作此队列项，请确认已登录原账号；本机待传项不支持跨账号转移。',
    retryable: false,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  NOT_FOUND: {
    code: 'NOT_FOUND',
    message: '服务器未找到对应记录或原件，本机副本已保留，请刷新核对后再处理。',
    retryable: false,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  INVALID_INPUT: {
    code: 'INVALID_INPUT',
    message: '提交内容未通过格式校验，本机草稿已保留，请打开原条目检查后再提交。',
    retryable: false,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  VERSION_CONFLICT: {
    code: 'VERSION_CONFLICT',
    message: '服务器版本已变化，存在版本冲突；本机改动与远端版本均已保留，请先查看差异后再决定保留或合并。',
    retryable: false,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  OPERATION_REUSED: {
    code: 'OPERATION_REUSED',
    message: '操作标识重复且内容不一致，已阻止覆盖提交；请刷新队列状态后重新确认。',
    retryable: false,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  ATTACHMENT_MISSING: {
    code: 'ATTACHMENT_MISSING',
    message: '部分附件尚未完成上传或字节核验，未计为已完成；请检查本机原件后重试上传。',
    retryable: true,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  NETWORK_INTERRUPTED: {
    code: 'NETWORK_INTERRUPTED',
    message: '网络连接中断，本机原件与草稿已保留；恢复联网后可沿用原操作标识重试。',
    retryable: true,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  RATE_LIMITED: {
    code: 'RATE_LIMITED',
    message: '请求过于频繁，请稍候片刻后再重试，本机原件已保留。',
    retryable: true,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  TEMPORARY_FAILURE: {
    code: 'TEMPORARY_FAILURE',
    message: '服务暂不可用，本机原件与草稿已保留，请稍后重试。',
    retryable: true,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
  UNKNOWN_FAILURE: {
    code: 'UNKNOWN_FAILURE',
    message: '同步或队列操作未完成，本机草稿与原件已保留，请稍后重试。',
    retryable: true,
    requiresRelogin: false,
    suggestsExternalOnly: false,
  },
}

const UNKNOWN_FAILURE_PRESENTATION: QueueErrorPresentation = QUEUE_ERROR_TABLE.UNKNOWN_FAILURE!

export function buildQueueIdentity(queueKey: string | number | null | undefined): string {
  return JSON.stringify([typeof queueKey, Object.is(queueKey, -0) ? '-0' : String(queueKey)])
}

function serializeSignaturePrimitive(value: unknown): unknown {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { $num: 'NaN' }
    if (Object.is(value, -0)) return { $num: '-0' }
    if (!Number.isFinite(value)) return { $num: value > 0 ? 'Infinity' : '-Infinity' }
    return value
  }
  if (value === undefined) return { $undef: true }
  return value
}

export function buildQueueDiscardBindingSignature(item: SyncQueueItem): string {
  const saveState = item.saveState
  let serializedSaveState: unknown
  if (!saveState || typeof saveState !== 'object') {
    serializedSaveState = serializeSignaturePrimitive(saveState)
  } else if (saveState.state === 'partial') {
    serializedSaveState = ['partial', serializeSignaturePrimitive(saveState.pendingCount)]
  } else if (saveState.state === 'failed') {
    serializedSaveState = [
      'failed',
      serializeSignaturePrimitive(saveState.code),
      serializeSignaturePrimitive(saveState.localCopy),
    ]
  } else if (saveState.state === 'conflict') {
    serializedSaveState = [
      'conflict',
      serializeSignaturePrimitive(saveState.baseVersion),
      serializeSignaturePrimitive(saveState.currentVersion),
    ]
  } else {
    serializedSaveState = [serializeSignaturePrimitive(saveState.state)]
  }

  const serializedSlots = Array.isArray(item.slots)
    ? item.slots.map((slot) =>
        slot && typeof slot === 'object'
          ? [
              serializeSignaturePrimitive(slot.localFileId),
              serializeSignaturePrimitive(slot.name),
              serializeSignaturePrimitive(slot.bytes),
              serializeSignaturePrimitive(slot.status),
              serializeSignaturePrimitive(slot.errorCode),
            ]
          : serializeSignaturePrimitive(slot),
      )
    : serializeSignaturePrimitive(item.slots)

  return JSON.stringify([
    serializeSignaturePrimitive(item.id),
    serializeSignaturePrimitive(item.draftId),
    serializeSignaturePrimitive(item.recordId),
    serializeSignaturePrimitive(item.title),
    serializeSignaturePrimitive(item.kind),
    serializedSaveState,
    serializeSignaturePrimitive(item.operationKeyShort),
    serializeSignaturePrimitive(item.updatedAt),
    serializeSignaturePrimitive(item.totalSlots),
    serializeSignaturePrimitive(item.verifiedSlots),
    serializeSignaturePrimitive(item.pendingSlots),
    serializeSignaturePrimitive(item.failedSlots),
    serializeSignaturePrimitive(item.externalSlots),
    serializedSlots,
    serializeSignaturePrimitive(item.errorCode),
    serializeSignaturePrimitive(item.retryCount),
    serializeSignaturePrimitive(item.canDiscardLocal),
  ])
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function toSafeCount(value: unknown): number {
  return isNonNegativeSafeInt(value) ? value : 0
}

function addSafeBytes(current: number, delta: number): number {
  if (!Number.isSafeInteger(delta) || delta <= 0) return current
  if (current >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER
  const remaining = Number.MAX_SAFE_INTEGER - current
  return delta >= remaining ? Number.MAX_SAFE_INTEGER : current + delta
}

export function getItemSlotMetrics(item: SyncQueueItem): QueueSlotMetrics {
  const hasInvalidPartialPendingCount =
    item.saveState.state === 'partial' && !isNonNegativeSafeInt(item.saveState.pendingCount)

  const hasInvalidNumericCounts =
    !isNonNegativeSafeInt(item.totalSlots) ||
    !isNonNegativeSafeInt(item.verifiedSlots) ||
    !isNonNegativeSafeInt(item.pendingSlots) ||
    !isNonNegativeSafeInt(item.failedSlots) ||
    !isNonNegativeSafeInt(item.externalSlots)

  const hasSlotsField = item.slots !== undefined
  const hasMalformedSlotsArray = hasSlotsField && !Array.isArray(item.slots)

  let listVerified = 0
  let listPending = 0
  let listFailed = 0
  let listExternal = 0
  let uniqueVerified = 0
  let hasInvalidSlotStatus = false
  let hasInvalidSlotEntry = false
  let hasDuplicateSlotId = false
  const seenSlotIds = new Set<string>()

  if (Array.isArray(item.slots)) {
    for (const slot of item.slots) {
      if (!slot || typeof slot !== 'object') {
        hasInvalidSlotEntry = true
        continue
      }

      const validId = typeof slot.localFileId === 'string' && slot.localFileId.trim().length > 0
      let isDuplicate = false
      if (!validId) {
        hasInvalidSlotEntry = true
      } else if (seenSlotIds.has(slot.localFileId)) {
        hasDuplicateSlotId = true
        isDuplicate = true
      } else {
        seenSlotIds.add(slot.localFileId)
      }

      if (!isNonNegativeSafeInt(slot.bytes)) {
        hasInvalidSlotEntry = true
      }

      if (slot.status === 'verified') {
        listVerified += 1
        if (validId && !isDuplicate) {
          uniqueVerified += 1
        }
      } else if (slot.status === 'pending' || slot.status === 'uploading') {
        listPending += 1
      } else if (slot.status === 'failed') {
        listFailed += 1
      } else if (slot.status === 'external_only') {
        listExternal += 1
      } else {
        hasInvalidSlotStatus = true
      }
    }
  }

  const safeDeclaredTotal = toSafeCount(item.totalSlots)
  const safeDeclaredVerified = toSafeCount(item.verifiedSlots)
  const safeDeclaredPending = toSafeCount(item.pendingSlots)
  const safeDeclaredFailed = toSafeCount(item.failedSlots)
  const safeDeclaredExternal = toSafeCount(item.externalSlots)

  const declaredSum =
    safeDeclaredVerified + safeDeclaredPending + safeDeclaredFailed + safeDeclaredExternal
  const hasDeclaredSumOverflow = !Number.isSafeInteger(declaredSum)
  const hasDeclaredCountExceedsTotal =
    !hasInvalidNumericCounts && !hasDeclaredSumOverflow && declaredSum > safeDeclaredTotal

  const hasSlotCollectionMismatch =
    Array.isArray(item.slots) &&
    (item.slots.length !== safeDeclaredTotal ||
      listVerified !== safeDeclaredVerified ||
      listPending !== safeDeclaredPending ||
      listFailed !== safeDeclaredFailed ||
      listExternal !== safeDeclaredExternal)

  const partialPendingCount =
    item.saveState.state === 'partial' &&
    Number.isSafeInteger(item.saveState.pendingCount) &&
    item.saveState.pendingCount > 0
      ? item.saveState.pendingCount
      : 0

  const verifiedSlots = Array.isArray(item.slots)
    ? Math.min(safeDeclaredVerified, uniqueVerified)
    : safeDeclaredVerified
  const pendingSlots = Math.max(safeDeclaredPending, listPending, partialPendingCount)
  const failedSlots = Math.max(safeDeclaredFailed, listFailed)
  const externalSlots = Math.max(safeDeclaredExternal, listExternal)
  const rawSumSlots = verifiedSlots + pendingSlots + failedSlots + externalSlots
  const hasSumOverflow = !Number.isSafeInteger(rawSumSlots)
  const sumSlots = hasSumOverflow ? Number.MAX_SAFE_INTEGER : rawSumSlots
  const totalSlots = Math.max(
    safeDeclaredTotal,
    Array.isArray(item.slots) ? item.slots.length : 0,
    sumSlots,
  )
  const managedSlots = Math.max(0, totalSlots - externalSlots)

  const hasInvalidCount =
    hasInvalidNumericCounts ||
    hasInvalidPartialPendingCount ||
    hasMalformedSlotsArray ||
    hasInvalidSlotEntry ||
    hasDuplicateSlotId ||
    hasInvalidSlotStatus ||
    hasDeclaredSumOverflow ||
    hasDeclaredCountExceedsTotal ||
    hasSlotCollectionMismatch ||
    hasSumOverflow

  return {
    totalSlots,
    managedSlots,
    verifiedSlots,
    pendingSlots,
    failedSlots,
    externalSlots,
    hasInvalidCount,
  }
}

export function isItemActuallyComplete(item: SyncQueueItem): boolean {
  if (item.saveState.state !== 'synced') return false
  const metrics = getItemSlotMetrics(item)
  if (metrics.hasInvalidCount) return false
  if (
    Array.isArray(item.slots) &&
    item.slots.some((slot) => slot.status !== 'verified' && slot.status !== 'external_only')
  ) {
    return false
  }
  return (
    metrics.pendingSlots === 0 &&
    metrics.failedSlots === 0 &&
    metrics.verifiedSlots === metrics.managedSlots
  )
}

export function isItemStateInconsistent(item: SyncQueueItem): boolean {
  return item.saveState.state === 'synced' && !isItemActuallyComplete(item)
}

export function getItemEffectiveErrorCode(item: SyncQueueItem): string | null {
  if (item.saveState.state === 'failed') {
    const fromSave = extractAllowlistedQueueErrorCode(item.saveState.code)
    if (fromSave) return fromSave
  }
  if (item.errorCode !== undefined) {
    const fromItem = extractAllowlistedQueueErrorCode(item.errorCode)
    if (fromItem) return fromItem
  }
  if (item.saveState.state === 'conflict') {
    return 'VERSION_CONFLICT'
  }
  if (item.slots) {
    for (const slot of item.slots) {
      if (slot.errorCode !== undefined) {
        const fromSlot = extractAllowlistedQueueErrorCode(slot.errorCode)
        if (fromSlot) return fromSlot
      }
    }
  }
  return null
}

export function isSessionErrorCode(code: string | null | undefined): boolean {
  return code === 'SESSION_EXPIRED' || code === 'STALE_SESSION'
}

export function isExternalFallbackErrorCode(code: string | null | undefined): boolean {
  return code === 'FILE_TOO_LARGE' || code === 'QUOTA_EXCEEDED' || code === 'STORAGE_FULL'
}

export function hasSessionErrorInItems(items: readonly SyncQueueItem[]): boolean {
  return items.some((item) => {
    if (isSessionErrorCode(getItemEffectiveErrorCode(item))) return true
    if (item.saveState.state === 'failed' && isSessionErrorCode(item.saveState.code)) return true
    return Boolean(item.slots?.some((slot) => isSessionErrorCode(slot.errorCode)))
  })
}

export function canOfferSwitchToExternal(item: SyncQueueItem): boolean {
  if (isItemActuallyComplete(item)) return false
  if (item.saveState.state === 'syncing' || item.saveState.state === 'conflict') {
    return false
  }
  if (item.canSwitchToExternal) return true
  if (isExternalFallbackErrorCode(getItemEffectiveErrorCode(item))) return true
  return Boolean(item.slots?.some((slot) => isExternalFallbackErrorCode(slot.errorCode)))
}

export function isItemRetryable(item: SyncQueueItem): boolean {
  if (isItemActuallyComplete(item)) return false
  if (item.saveState.state === 'syncing' || item.saveState.state === 'conflict') {
    return false
  }
  return true
}

export function canShowDiscardLocal(item: SyncQueueItem): boolean {
  if (isItemActuallyComplete(item)) return false
  if (item.saveState.state === 'syncing') return false
  return item.canDiscardLocal !== false
}

export function computeItemLocalPendingBytes(item: SyncQueueItem): number {
  if (isItemActuallyComplete(item) || !item.slots) return 0
  let total = 0
  for (const slot of item.slots) {
    if (slot.status === 'pending' || slot.status === 'uploading' || slot.status === 'failed') {
      if (Number.isSafeInteger(slot.bytes) && slot.bytes > 0) {
        total = addSafeBytes(total, slot.bytes)
      }
    }
  }
  return total
}

export function classifyItemFilterBucket(item: SyncQueueItem): Exclude<QueueFilter, 'all'> {
  if (isItemActuallyComplete(item)) return 'synced'
  if (isItemStateInconsistent(item)) {
    const metrics = getItemSlotMetrics(item)
    return metrics.pendingSlots > 0 ? 'partial' : 'failed'
  }
  switch (item.saveState.state) {
    case 'partial':
      return 'partial'
    case 'failed':
      return 'failed'
    case 'conflict':
      return 'conflict'
    case 'unsaved':
    case 'local':
    case 'syncing':
      return 'pending'
    case 'synced':
      return 'failed'
  }
}

export function computeQueueSummary(items: readonly SyncQueueItem[]): QueueScopeSummary {
  let localUnsyncedCount = 0
  let partialCount = 0
  let failedCount = 0
  let conflictCount = 0
  let syncingCount = 0
  let cloudConfirmedCount = 0
  let totalLocalPendingBytes = 0

  for (const item of items) {
    if (isItemActuallyComplete(item)) {
      cloudConfirmedCount += 1
      continue
    }

    localUnsyncedCount += 1
    totalLocalPendingBytes = addSafeBytes(
      totalLocalPendingBytes,
      computeItemLocalPendingBytes(item),
    )

    if (item.saveState.state === 'syncing') {
      syncingCount += 1
    }

    const bucket = classifyItemFilterBucket(item)
    if (bucket === 'partial') {
      partialCount += 1
    } else if (bucket === 'failed') {
      failedCount += 1
    } else if (bucket === 'conflict') {
      conflictCount += 1
    }
  }

  return {
    localUnsyncedCount,
    partialCount,
    failedCount,
    conflictCount,
    syncingCount,
    cloudConfirmedCount,
    totalLocalPendingBytes,
  }
}

export function filterQueueItems(
  items: readonly SyncQueueItem[],
  filter: QueueFilter,
): readonly SyncQueueItem[] {
  if (filter === 'all') return items
  return items.filter((item) => classifyItemFilterBucket(item) === filter)
}

export function computeFilterCounts(items: readonly SyncQueueItem[]): QueueFilterCounts {
  let pending = 0
  let partial = 0
  let failed = 0
  let conflict = 0
  let synced = 0

  for (const item of items) {
    const bucket = classifyItemFilterBucket(item)
    if (bucket === 'pending') pending += 1
    else if (bucket === 'partial') partial += 1
    else if (bucket === 'failed') failed += 1
    else if (bucket === 'conflict') conflict += 1
    else if (bucket === 'synced') synced += 1
  }

  return {
    all: items.length,
    pending,
    partial,
    failed,
    conflict,
    synced,
  }
}

export function extractAllowlistedQueueErrorCode(error: unknown): string | null {
  if (typeof error === 'string') {
    return SAFE_ERROR_CODE_RE.test(error) && Object.hasOwn(QUEUE_ERROR_TABLE, error)
      ? error
      : null
  }
  if (!error || typeof error !== 'object') return null

  const candidate = error as {
    code?: unknown
    message?: unknown
    error?: { code?: unknown } | undefined
  }

  if (
    typeof candidate.code === 'string' &&
    SAFE_ERROR_CODE_RE.test(candidate.code) &&
    Object.hasOwn(QUEUE_ERROR_TABLE, candidate.code)
  ) {
    return candidate.code
  }

  if (
    candidate.error &&
    typeof candidate.error === 'object' &&
    typeof candidate.error.code === 'string' &&
    SAFE_ERROR_CODE_RE.test(candidate.error.code) &&
    Object.hasOwn(QUEUE_ERROR_TABLE, candidate.error.code)
  ) {
    return candidate.error.code
  }

  if (
    error instanceof Error &&
    typeof error.message === 'string' &&
    SAFE_ERROR_CODE_RE.test(error.message) &&
    Object.hasOwn(QUEUE_ERROR_TABLE, error.message)
  ) {
    return error.message
  }

  return null
}

export function mapQueueError(error: unknown): QueueErrorPresentation {
  const code = extractAllowlistedQueueErrorCode(error)
  if (code) {
    const found = QUEUE_ERROR_TABLE[code]
    if (found) return found
  }
  return UNKNOWN_FAILURE_PRESENTATION
}

const QUEUE_SAVE_DETAIL_REASONS: Readonly<Record<string, string>> = {
  LOCAL_QUOTA: '本机存储空间不足，无法继续写入草稿或原件',
  LOCAL_WRITE_FAILED: '本机存储写入未完成',
  STORAGE_FULL: '存储空间已满，请释放空间或改为仅登记位置',
  QUOTA_EXCEEDED: '服务器剩余空间不足，可改为仅登记位置或释放云端容量',
  FILE_TOO_LARGE: '文件超过托管上传上限，建议改为仅登记位置（不上传文件字节）',
  SESSION_EXPIRED: '会话已失效，已暂停同步；请重新登录原账号后继续',
  STALE_SESSION: '会话状态已过期，已暂停同步；请重新登录原账号后继续',
  FORBIDDEN: '当前账号无权操作此队列项，请确认已登录原账号',
  NOT_FOUND: '服务器未找到对应记录或原件，请刷新核对后再处理',
  INVALID_INPUT: '提交内容未通过格式校验，请打开原条目检查后再提交',
  VERSION_CONFLICT: '服务器版本已更新，请查看差异后再决定保留或合并',
  OPERATION_REUSED: '操作标识重复且内容不一致，已阻止覆盖提交',
  ATTACHMENT_MISSING: '部分附件尚未完成上传或字节核验，未计为已完成',
  NETWORK_INTERRUPTED: '网络连接中断，恢复联网后可沿用原操作标识继续同步',
  RATE_LIMITED: '请求过于频繁，请稍候片刻后再试',
  TEMPORARY_FAILURE: '服务器暂不可用，请稍后重试',
  UNKNOWN_FAILURE: '同步或队列操作未完成',
}

export function buildDisplaySaveStatus(item: SyncQueueItem): {
  value: SaveState
  detail?: string | undefined
} {
  if (isItemStateInconsistent(item)) {
    const metrics = getItemSlotMetrics(item)
    if (metrics.pendingSlots > 0) {
      return {
        value: { state: 'partial', pendingCount: metrics.pendingSlots },
        detail: `${STATE_INCONSISTENCY_WARNING}，请刷新或重新核验待传附件。`,
      }
    }
    return {
      value: { state: 'failed', code: 'ATTACHMENT_MISSING', localCopy: true },
      detail: STATE_INCONSISTENCY_WARNING,
    }
  }

  if (item.saveState.state === 'failed') {
    const mapped = mapQueueError(item.saveState.code)
    const reason = QUEUE_SAVE_DETAIL_REASONS[mapped.code] ?? QUEUE_SAVE_DETAIL_REASONS.UNKNOWN_FAILURE!
    return {
      value: {
        state: 'failed',
        code: mapped.code,
        localCopy: item.saveState.localCopy,
      },
      detail: reason,
    }
  }

  return { value: item.saveState }
}

export function formatQueueBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.trunc(bytes)} B`
  const kib = bytes / 1024
  if (kib < 1024) return `${kib.toFixed(1)} KiB`
  const mib = kib / 1024
  if (mib < 1024) return `${mib.toFixed(2)} MiB`
  return `${(mib / 1024).toFixed(2)} GiB`
}

export function formatQueueItemKind(kind: SyncQueueItemKind): string {
  switch (kind) {
    case 'draft':
      return '本机草稿'
    case 'source':
      return '原件上传'
    case 'record_patch':
      return '记录修订'
    case 'link':
      return '记录关联'
  }
}

export function formatSlotStatusLabel(status: QueueFileSlotState): string {
  switch (status) {
    case 'verified':
      return '已核验'
    case 'uploading':
      return '上传中'
    case 'pending':
      return '待上传'
    case 'failed':
      return '上传失败'
    case 'external_only':
      return '仅登记位置'
    default:
      return '状态异常'
  }
}

export function formatQueueTimestamp(value: string | null | undefined): string {
  if (!value || value.trim().length === 0) return '时间未知'
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return value.trim()
  const date = new Date(parsed)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm}`
}
