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
  type RefObject,
} from 'react'
import type { SaveState } from '../../../../contracts/core.ts'
import type { DraftPort, DraftSnapshot } from '../../../../contracts/drafts.ts'
import { JournalIcon } from '../../ui/JournalIcon.tsx'
import { OriginalGallery, usePhotoUrls, type GalleryHandle } from './OriginalGallery.tsx'
import { MobileCaptureTools } from './MobileCaptureTools.tsx'
import { MobileCaptureHeader, CaptureVersion } from './MobileCaptureHeader.tsx'
import {
  CapturePreview,
  DEFAULT_CAPTURE_LIMITS,
  appendFileItems,
  buildSubmissionPayload,
  removeCaptureItem,
  replaceFileItem,
  type CameraPermissionState,
  type CaptureDraftState,
  type CaptureItem,
  type CaptureLimits,
  type CaptureSubmissionPayload,
  type NativeCameraRequest,
} from '../../views/capture/index.ts'
import {
  MAX_QUICK_NOTE_TITLE_LENGTH,
  QuickNoteView,
  countCodePoints,
  findForbiddenUnicode,
  type QuickNoteValue,
} from '../../views/quick-note/index.ts'
import {
  MobileNavigationShell,
  parseLifecycleSnapshot,
  type BackHandlingEffect,
  type LifecycleEffect,
  type MobileNavigationHandle,
  type MobileNavigationRenderContext,
  type MobileRouteEntry,
} from '../mobile-navigation/index.ts'
import {
  buildDraftInputFromPayload,
  buildSessionScopeKey,
  createDraftId,
  isValidDraftId,
  isValidDraftSnapshot,
  isVersionCommittingState,
  normalizeDraftError,
  shouldAcceptDraftSnapshot,
  type CaptureOperationPhase,
} from '../capture/index.ts'
import {
  buildMobileCaptureDraftText,
  createMobileCaptureSnapshot,
  deserializeExternalCaptureItems,
  freezeCaptureSnapshot,
  isCaptureDraftUnpersisted,
  isMatchingCaptureBinding,
  mapMobileCaptureNativeError,
  mapNativeActionToIntentKind,
  mapNativeActionToOrigin,
  mergeRestoredCaptureItems,
  parseMobileCaptureSnapshot,
} from './mobile-capture-state.ts'
import type {
  MobileCaptureActionBinding,
  MobileCaptureForwardedAction,
  MobileCaptureHandle,
  MobileCaptureNativeAction,
  MobileCaptureNativeKind,
  MobileCapturePageProps,
  MobileCapturePanel,
  MobileCaptureSnapshot,
  MobileCaptureStateSnapshot,
  SerializedExternalCaptureItem,
} from './types.ts'
import styles from './mobile-capture.module.css'

const UNSAVED_STATE: SaveState = Object.freeze({ state: 'unsaved' })
const ROOT_ROUTE: MobileRouteEntry = Object.freeze({
  id: 'mobile-workbench-root',
  kind: 'workbench',
  label: '移动工作台',
})
const CAPTURE_ROUTE_ID = 'mobile-quick-capture'
const NO_PORT_NOTICE =
  '草稿持久化端口尚未接入，暂不可保存；当前文字、原件与选中项均完整保留在页面中。'
const PORT_RECOVERED_NOTICE =
  '草稿持久化端口已恢复，当前文字、原件顺序与选中项均已保留，可继续保存或重试。'

// Cross-mount globally unique request/action/intent counters and settled request registry.
let nextActionCounter = 0
const MAX_SETTLED_REQUEST_IDS = 1024
const settledRequestIds = new Set<string>()

function createUniqueToken(prefix: string): string {
  nextActionCounter += 1
  return `${prefix}-${nextActionCounter}-${createDraftId()}`
}

function recordSettledRequestId(requestId: string | null | undefined): void {
  if (!requestId) return
  if (settledRequestIds.size >= MAX_SETTLED_REQUEST_IDS) {
    const oldest = settledRequestIds.values().next().value
    if (oldest !== undefined) settledRequestIds.delete(oldest)
  }
  settledRequestIds.add(requestId)
}

function createAbortError(message: string): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(createAbortError('Operation aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError('Operation aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function formatShortDraftId(draftId: string): string {
  return draftId.slice(0, 8)
}

function describeCaptureItemLabel(item: CaptureItem, index: number): string {
  if (item.kind === 'file') {
    return `第 ${index + 1} 项 · ${item.name}`
  }
  return `第 ${index + 1} 项 · 外链 ${item.locator.slice(0, 24)}`
}

function buildCaptureRoute(draftId: string, dirty: boolean): MobileRouteEntry {
  return {
    id: CAPTURE_ROUTE_ID,
    kind: 'quick-capture',
    label: '手机快记与拍照',
    draftId,
    dirty,
  }
}

type PreservedRecoveryMeta =
  | {
      readonly kind: 'preserved-raw-snapshot'
      readonly snapshot: MobileCaptureSnapshot
    }
  | {
      readonly kind: 'incomplete-recovery'
      readonly draftId: string
      readonly expectedManagedFileIds: readonly string[] | undefined
      readonly expectedItemOrder: readonly string[] | undefined
      readonly expectedSelectedItemId: string | null
      readonly expectedExternalItemsTruncated: boolean
      readonly expectedTotalExternalCount: number | undefined
      readonly preservedExternalItems: readonly SerializedExternalCaptureItem[] | undefined
      readonly preservedPendingNativeAction: MobileCaptureNativeAction | null
    }

type HostDraftItemsInspection = {
  readonly uniqueFiles: readonly CaptureItem[]
  readonly uniqueExternals: readonly Extract<CaptureItem, { kind: 'external' }>[]
  readonly uniqueAll: readonly CaptureItem[]
  readonly hasDuplicateFileId: boolean
  readonly hasDuplicateExternalId: boolean
  readonly hasCrossKindCollision: boolean
  readonly hasAnyCollision: boolean
}

function inspectHostDraftItems(items: readonly CaptureItem[]): HostDraftItemsInspection {
  const seenFileIds = new Set<string>()
  const seenExternalIds = new Set<string>()
  const uniqueFiles: CaptureItem[] = []
  const uniqueExternals: Extract<CaptureItem, { kind: 'external' }>[] = []
  const uniqueAll: CaptureItem[] = []
  let hasDuplicateFileId = false
  let hasDuplicateExternalId = false
  let hasCrossKindCollision = false

  for (const item of items) {
    if (item.kind === 'file') {
      if (seenFileIds.has(item.id)) {
        hasDuplicateFileId = true
        continue
      }
      if (seenExternalIds.has(item.id)) {
        hasCrossKindCollision = true
        continue
      }
      seenFileIds.add(item.id)
      uniqueFiles.push(item)
      uniqueAll.push(item)
    } else {
      if (seenExternalIds.has(item.id)) {
        hasDuplicateExternalId = true
        continue
      }
      if (seenFileIds.has(item.id)) {
        hasCrossKindCollision = true
        continue
      }
      seenExternalIds.add(item.id)
      uniqueExternals.push(item)
      uniqueAll.push(item)
    }
  }

  return {
    uniqueFiles,
    uniqueExternals,
    uniqueAll,
    hasDuplicateFileId,
    hasDuplicateExternalId,
    hasCrossKindCollision,
    hasAnyCollision: hasDuplicateFileId || hasDuplicateExternalId || hasCrossKindCollision,
  }
}

function extractExplicitSnapshotVersions(validInitSnap: DraftSnapshot | null): {
  readonly loadedBaseVersion: number
  readonly committedVersion: number
  readonly initialSessionLocked: boolean
} {
  let loadedBaseVersion = validInitSnap?.version ?? 0
  let committedVersion = validInitSnap?.version ?? 0
  let initialSessionLocked = false
  if (validInitSnap !== null) {
    if (validInitSnap.state.state === 'conflict') {
      loadedBaseVersion = validInitSnap.state.baseVersion
      committedVersion = Math.max(validInitSnap.version, validInitSnap.state.currentVersion)
    } else if (
      validInitSnap.state.state === 'failed' &&
      (validInitSnap.state.code === 'SESSION_EXPIRED' ||
        validInitSnap.state.code === 'STALE_SESSION')
    ) {
      initialSessionLocked = true
    } else if (validInitSnap.state.state === 'failed' && !validInitSnap.state.localCopy) {
      loadedBaseVersion = 0
      committedVersion = 0
    }
  }
  return { loadedBaseVersion, committedVersion, initialSessionLocked }
}

function externalMatchesSerialized(
  ext: Extract<CaptureItem, { kind: 'external' }>,
  serialized: SerializedExternalCaptureItem,
): boolean {
  return (
    ext.locator === serialized.locator &&
    (ext.device ?? undefined) === (serialized.device ?? undefined) &&
    (ext.note ?? undefined) === (serialized.note ?? undefined)
  )
}

function cloneFrozenSnapshot(snap: MobileCaptureSnapshot): MobileCaptureSnapshot {
  return freezeCaptureSnapshot({
    ...snap,
    externalItems: snap.externalItems.map((entry) => ({ ...entry })),
    ...(snap.managedFileIds !== undefined ? { managedFileIds: [...snap.managedFileIds] } : {}),
    ...(snap.itemOrder !== undefined ? { itemOrder: [...snap.itemOrder] } : {}),
    saveState: { ...snap.saveState },
    pendingNativeAction: snap.pendingNativeAction ? { ...snap.pendingNativeAction } : null,
  })
}

type BootState = {
  readonly initialScopeEpoch: number
  readonly initialSessionLocked: boolean
  readonly recoveryBlockedReason: string | null
  readonly preservedRecovery: PreservedRecoveryMeta | null
  readonly crossDraftSnapshotRejected: boolean
  readonly draftId: string
  readonly title: string
  readonly text: string
  readonly items: readonly CaptureItem[]
  readonly activePanel: MobileCapturePanel
  readonly selectedItemId: string | null
  readonly loadedBaseVersion: number
  readonly committedVersion: number
  readonly dirtySinceCommit: boolean
  readonly saveState: SaveState
  readonly pendingNativeAction: MobileCaptureNativeAction | null
  readonly recoveredFromLifecycle: boolean
}

function buildExplicitPropBootState(
  props: MobileCapturePageProps,
  recoveryBlockedReason: string | null,
  crossDraftSnapshotRejected: boolean,
  preservedRecovery: PreservedRecoveryMeta | null = null,
): BootState {
  const validInitSnap =
    props.initialSnapshot !== undefined && isValidDraftSnapshot(props.initialSnapshot)
      ? props.initialSnapshot
      : null
  const draftId =
    validInitSnap?.draftId ??
    (props.initialDraftId !== undefined && isValidDraftId(props.initialDraftId)
      ? props.initialDraftId
      : createDraftId())
  const hostInspection = inspectHostDraftItems(props.initialDraft?.items ?? [])
  const initItems = [...hostInspection.uniqueAll]
  const effectiveBlockedReason =
    recoveryBlockedReason ??
    (hostInspection.hasAnyCollision
      ? '检测到宿主回传的原件或外链存在重复标识或跨类型标识冲突，已阻止静默覆盖并锁定写入，请核对后再继续。'
      : null)
  const { loadedBaseVersion, committedVersion, initialSessionLocked } =
    extractExplicitSnapshotVersions(validInitSnap)
  return {
    initialScopeEpoch: 1,
    initialSessionLocked,
    recoveryBlockedReason: effectiveBlockedReason,
    preservedRecovery,
    crossDraftSnapshotRejected,
    draftId,
    title: props.initialTitle ?? '',
    text: props.initialDraft?.text ?? '',
    items: initItems,
    activePanel: props.initialPanel ?? 'note',
    selectedItemId: initItems[0]?.id ?? null,
    loadedBaseVersion,
    committedVersion,
    dirtySinceCommit: false,
    saveState: validInitSnap?.state ?? UNSAVED_STATE,
    pendingNativeAction: null,
    recoveredFromLifecycle: false,
  }
}

function createInitialBootState(
  props: MobileCapturePageProps,
  sessionScopeKey: string,
): BootState {
  const validInitSnap =
    props.initialSnapshot !== undefined && isValidDraftSnapshot(props.initialSnapshot)
      ? props.initialSnapshot
      : null
  const explicitPropDraftId =
    validInitSnap?.draftId ??
    (props.initialDraftId !== undefined && isValidDraftId(props.initialDraftId)
      ? props.initialDraftId
      : null)

  // 1. Attempt lifecycle/rotation snapshot restoration first (must match exact sessionScopeKey & draft identity)
  let rawCandidate: unknown = null
  if (props.initialCaptureSnapshot !== undefined) {
    rawCandidate = props.initialCaptureSnapshot
  } else if (props.captureSnapshotStore !== undefined) {
    try {
      rawCandidate = props.captureSnapshotStore.load()
    } catch {
      rawCandidate = null
    }
  }

  if (rawCandidate !== undefined && rawCandidate !== null) {
    const parsed = parseMobileCaptureSnapshot(rawCandidate, sessionScopeKey)
    if (parsed.ok) {
      const snap = parsed.snapshot

      // Strictly forbid splicing snapshot A with explicit draft B / B's files!
      if (explicitPropDraftId !== null && explicitPropDraftId !== snap.draftId) {
        return buildExplicitPropBootState(
          props,
          '检测到恢复快照与当前显式载入草稿标识不一致，已拒绝跨草稿拼接并阻止写入，请核对后再继续或新建草稿。',
          true,
          {
            kind: 'preserved-raw-snapshot',
            snapshot: cloneFrozenSnapshot(snap),
          },
        )
      }

      // Strictly forbid downgrading an explicitly mounted newer draft version (e.g. host v2 vs stale pause v1)!
      if (validInitSnap !== null && validInitSnap.draftId === snap.draftId) {
        const hostVersions = extractExplicitSnapshotVersions(validInitSnap)
        if (
          snap.committedVersion < hostVersions.committedVersion ||
          snap.loadedBaseVersion < hostVersions.loadedBaseVersion
        ) {
          const staleReason = snap.dirtySinceCommit
            ? `检测到恢复快照基于旧版本（v${snap.committedVersion}）且包含未保存编辑，低于当前显式载入草稿版本（v${hostVersions.committedVersion}）；已拒绝降版覆盖并保留双方输入，请核对后再继续或新建草稿。`
            : `检测到恢复快照版本（v${snap.committedVersion}）低于当前显式载入草稿版本（v${hostVersions.committedVersion}），已拒绝降版恢复并阻止盲目写入，请核对后再继续或新建草稿。`
          return buildExplicitPropBootState(props, staleReason, true, {
            kind: 'preserved-raw-snapshot',
            snapshot: cloneFrozenSnapshot(snap),
          })
        }
      }

      const hostInspection = inspectHostDraftItems(props.initialDraft?.items ?? [])
      const snapExternalIdSet = new Set(snap.externalItems.map((entry) => entry.id))
      const snapManagedIdSet = new Set(snap.managedFileIds ?? [])
      const hostFileCollidesSnapExternal = hostInspection.uniqueFiles.some((file) =>
        snapExternalIdSet.has(file.id),
      )
      const hostExternalCollidesSnapManaged = hostInspection.uniqueExternals.some((ext) =>
        snapManagedIdSet.has(ext.id),
      )
      const hasHostIdConflict =
        hostInspection.hasAnyCollision ||
        hostFileCollidesSnapExternal ||
        hostExternalCollidesSnapManaged

      let externalItems = deserializeExternalCaptureItems(snap.externalItems)
      const initialFiles = hostInspection.uniqueFiles
      let recoveryBlockedReason: string | null = hasHostIdConflict
        ? '检测到宿主回传的原件或外链存在重复标识或跨类型标识冲突，已阻止静默覆盖并锁定写入，请核对后再继续。'
        : null
      let verifiedFiles: CaptureItem[] = []

      if (snap.managedFileIds !== undefined) {
        const expectedManagedSet = new Set(snap.managedFileIds)
        const matchedById = new Map<string, CaptureItem>()
        let hasForeignFiles = false
        for (const file of initialFiles) {
          if (expectedManagedSet.has(file.id)) {
            matchedById.set(file.id, file)
          } else {
            hasForeignFiles = true
          }
        }
        verifiedFiles = Array.from(matchedById.values())
        const missingManaged = snap.managedFileIds.some((id) => !matchedById.has(id))
        if (hasForeignFiles || missingManaged) {
          recoveryBlockedReason =
            recoveryBlockedReason ??
            '恢复快照记录的托管原件与宿主回传文件归属不一致，已阻止盲目覆盖并保留已核验内容，请核对后再继续。'
        }
      } else if (initialFiles.length > 0) {
        const orderFileIds = (snap.itemOrder ?? []).filter((id) => !snapExternalIdSet.has(id))
        const hostFileById = new Map(initialFiles.map((file) => [file.id, file]))
        const exactLegacyMatch =
          explicitPropDraftId === snap.draftId &&
          orderFileIds.length === initialFiles.length &&
          orderFileIds.every((id) => hostFileById.has(id))
        if (exactLegacyMatch) {
          verifiedFiles = [...initialFiles]
        } else {
          // Empty-set snapshot vs non-empty host files, or legacy snapshot without verified file set
          recoveryBlockedReason =
            recoveryBlockedReason ??
            '无法核验宿主回传原件与恢复快照的草稿归属，已阻止跨草稿拼接或覆盖并锁定写入，请核对后再继续。'
        }
      }

      if (snap.externalItemsTruncated === true) {
        const hostExternal = hostInspection.uniqueExternals
        const exactCountMatches =
          snap.totalExternalCount !== undefined && hostExternal.length === snap.totalExternalCount
        const hostById = new Map(hostExternal.map((item) => [item.id, item]))
        const allSnapshotExternalsPresent = snap.externalItems.every((entry) => {
          const match = hostById.get(entry.id)
          return match !== undefined && externalMatchesSerialized(match, entry)
        })
        if (!hostInspection.hasDuplicateExternalId && exactCountMatches && allSnapshotExternalsPresent) {
          externalItems = [...hostExternal]
        } else {
          recoveryBlockedReason =
            recoveryBlockedReason ??
            '恢复快照外链项超过容量上限未能完整核验，已阻止截断覆盖保存并保留现有输入。'
        }
      } else if (!snap.dirtySinceCommit && hostInspection.uniqueExternals.length > 0) {
        // On clean same-version recovery where host explicitly supplies external items,
        // verify none are silently dropped or altered by an incompatible snapshot.
        const snapExtById = new Map(snap.externalItems.map((entry) => [entry.id, entry]))
        const hostExternalMissingOrAltered = hostInspection.uniqueExternals.some((ext) => {
          const match = snapExtById.get(ext.id)
          return match === undefined || !externalMatchesSerialized(ext, match)
        })
        if (hostExternalMissingOrAltered) {
          recoveryBlockedReason =
            recoveryBlockedReason ??
            '恢复快照记录的外链项与宿主当前草稿不一致，已阻止静默丢弃或覆盖并锁定写入，请核对后再继续。'
        }
      }

      const restoredItems = mergeRestoredCaptureItems(
        verifiedFiles,
        externalItems,
        snap.itemOrder,
      )
      const restoredPending =
        snap.pendingNativeAction !== null &&
        !settledRequestIds.has(snap.pendingNativeAction.requestId)
          ? Object.freeze({ ...snap.pendingNativeAction })
          : null
      const initialScopeEpoch = Math.max(1, restoredPending?.scopeEpoch ?? 1)
      const selectedValid =
        snap.selectedItemId !== null &&
        restoredItems.some((item) => item.id === snap.selectedItemId)
          ? snap.selectedItemId
          : restoredItems[0]?.id ?? null
      const hostVersionsOnSameDraft =
        validInitSnap !== null && validInitSnap.draftId === snap.draftId
          ? extractExplicitSnapshotVersions(validInitSnap)
          : null
      const effectiveRestoredSaveState: SaveState =
        validInitSnap !== null &&
        validInitSnap.draftId === snap.draftId &&
        hostVersionsOnSameDraft !== null &&
        (hostVersionsOnSameDraft.initialSessionLocked ||
          (snap.committedVersion === hostVersionsOnSameDraft.committedVersion &&
            !snap.dirtySinceCommit &&
            validInitSnap.state.state === 'synced' &&
            snap.saveState.state !== 'synced'))
          ? validInitSnap.state
          : snap.saveState
      const initialSessionLocked =
        (effectiveRestoredSaveState.state === 'failed' &&
          (effectiveRestoredSaveState.code === 'SESSION_EXPIRED' ||
            effectiveRestoredSaveState.code === 'STALE_SESSION')) ||
        hostVersionsOnSameDraft?.initialSessionLocked === true
      const preservedRecovery: PreservedRecoveryMeta | null =
        recoveryBlockedReason !== null
          ? {
              kind: 'incomplete-recovery',
              draftId: snap.draftId,
              expectedManagedFileIds:
                snap.managedFileIds !== undefined ? [...snap.managedFileIds] : undefined,
              expectedItemOrder: snap.itemOrder !== undefined ? [...snap.itemOrder] : undefined,
              expectedSelectedItemId: snap.selectedItemId,
              expectedExternalItemsTruncated: snap.externalItemsTruncated === true,
              expectedTotalExternalCount: snap.totalExternalCount,
              preservedExternalItems:
                snap.externalItemsTruncated === true
                  ? snap.externalItems.map((entry) => ({ ...entry }))
                  : undefined,
              preservedPendingNativeAction: initialSessionLocked ? null : restoredPending,
            }
          : null
      return {
        initialScopeEpoch,
        initialSessionLocked,
        recoveryBlockedReason,
        preservedRecovery,
        crossDraftSnapshotRejected: false,
        draftId: snap.draftId,
        title: snap.title,
        text: snap.text,
        items: restoredItems,
        activePanel: snap.activePanel,
        selectedItemId: selectedValid,
        loadedBaseVersion: snap.loadedBaseVersion,
        committedVersion: snap.committedVersion,
        dirtySinceCommit: snap.dirtySinceCommit,
        saveState: effectiveRestoredSaveState,
        pendingNativeAction:
          initialSessionLocked || recoveryBlockedReason !== null ? null : restoredPending,
        recoveredFromLifecycle: true,
      }
    }
  }

  // 2. Fallback to initialDraft / initialSnapshot props
  return buildExplicitPropBootState(props, null, false)
}

type LiveDraftCursor = {
  draftId: string
  loadedBaseVersion: number
  committedVersion: number
  dirtySinceCommit: boolean
  saveState: SaveState
  sessionLocked: boolean
}

type InternalMirrorState = {
  readonly sessionScopeKey: string
  readonly sessionEpoch: number
  readonly scopeEpoch: number
  readonly portEpoch: number
  readonly draftPort: DraftPort | null
  readonly activeRouteKind: MobileCaptureStateSnapshot['activeRouteKind']
  readonly activePanel: MobileCapturePanel
  readonly selectedItemId: string | null
  readonly draftId: string
  readonly title: string
  readonly text: string
  readonly items: readonly CaptureItem[]
  readonly loadedBaseVersion: number
  readonly committedVersion: number
  readonly dirtySinceCommit: boolean
  readonly isDraftDirty: boolean
  readonly hasStaleBaseline: boolean
  readonly saveState: SaveState
  readonly operationPhase: CaptureOperationPhase
  readonly sessionLocked: boolean
  readonly recoveryBlockedReason: string | null
  readonly pendingNativeAction: MobileCaptureNativeAction | null
  readonly recoveredFromLifecycle: boolean
  readonly limits: CaptureLimits
  readonly cameraPermission: CameraPermissionState
}

type CallbackMirror = {
  readonly onForwardAction: MobileCapturePageProps['onForwardAction']
  readonly onRequestNativeCapture: MobileCapturePageProps['onRequestNativeCapture']
  readonly onPrepareDraftFiles: MobileCapturePageProps['onPrepareDraftFiles']
  readonly onDraftSnapshotAccepted: MobileCapturePageProps['onDraftSnapshotAccepted']
  readonly onInspectConflict: MobileCapturePageProps['onInspectConflict']
  readonly onSessionExpired: MobileCapturePageProps['onSessionExpired']
  readonly onRootExit: MobileCapturePageProps['onRootExit']
  readonly onBackEffect: MobileCapturePageProps['onBackEffect']
  readonly onLifecycleEffect: MobileCapturePageProps['onLifecycleEffect']
  readonly onCaptureSnapshotChange: MobileCapturePageProps['onCaptureSnapshotChange']
  readonly onHashingProgress: MobileCapturePageProps['onHashingProgress']
  readonly onItemsChange: MobileCapturePageProps['onItemsChange']
  readonly captureSnapshotStore: MobileCapturePageProps['captureSnapshotStore']
  readonly navSnapshotStore: MobileCapturePageProps['navSnapshotStore']
}

type SyncRefsProps = {
  readonly sessionScopeKey: string
  readonly sessionEpoch: number
  readonly scopeEpoch: number
  readonly portEpoch: number
  readonly mirror: InternalMirrorState
  readonly preservedRecovery: PreservedRecoveryMeta | null
  readonly callbacks: CallbackMirror
  readonly mountedRef: RefObject<boolean>
  readonly lastPendingRequestIdRef: RefObject<string | null>
  readonly lastCommittedCaptureStoreRef: RefObject<
    MobileCapturePageProps['captureSnapshotStore']
  >
  readonly lastCommittedNavStoreRef: RefObject<MobileCapturePageProps['navSnapshotStore']>
  readonly activeScopeRef: RefObject<string>
  readonly lastCommittedScopeRef: RefObject<string>
  readonly activeSessionEpochRef: RefObject<number>
  readonly lastCommittedSessionEpochRef: RefObject<number>
  readonly activeScopeEpochRef: RefObject<number>
  readonly lastCommittedScopeEpochRef: RefObject<number>
  readonly activePortEpochRef: RefObject<number>
  readonly lastCommittedPortEpochRef: RefObject<number>
  readonly mirrorRef: RefObject<InternalMirrorState>
  readonly preservedRecoveryRef: RefObject<PreservedRecoveryMeta | null>
  readonly liveCursorRef: RefObject<LiveDraftCursor>
  readonly callbacksRef: RefObject<CallbackMirror>
  readonly inFlightCaptureRef: RefObject<MobileCaptureNativeAction | null>
  readonly opInFlightRef: RefObject<CaptureOperationPhase>
  readonly opSeqRef: RefObject<number>
  readonly editSeqRef: RefObject<number>
  readonly requestSeqRef: RefObject<number>
  readonly abortControllerRef: RefObject<AbortController | null>
  readonly idMapRef: RefObject<Map<string, string>>
  readonly handledBackEventIdsRef: RefObject<Set<string>>
  readonly dismissedNoteDialogElRef: RefObject<Element | null>
  readonly sessionExpiredNotifiedRef: RefObject<boolean>
}

// First-child leaf component keeping StrictMode-pure ref mirroring and deterministic teardown.
function SyncMobileCaptureRefs({
  sessionScopeKey,
  sessionEpoch,
  scopeEpoch,
  portEpoch,
  mirror,
  preservedRecovery,
  callbacks,
  mountedRef,
  lastPendingRequestIdRef,
  lastCommittedCaptureStoreRef,
  lastCommittedNavStoreRef,
  activeScopeRef,
  lastCommittedScopeRef,
  activeSessionEpochRef,
  lastCommittedSessionEpochRef,
  activeScopeEpochRef,
  lastCommittedScopeEpochRef,
  activePortEpochRef,
  lastCommittedPortEpochRef,
  mirrorRef,
  preservedRecoveryRef,
  liveCursorRef,
  callbacksRef,
  inFlightCaptureRef,
  opInFlightRef,
  opSeqRef,
  editSeqRef,
  requestSeqRef,
  abortControllerRef,
  idMapRef,
  handledBackEventIdsRef,
  dismissedNoteDialogElRef,
  sessionExpiredNotifiedRef,
}: SyncRefsProps): null {
  useLayoutEffect(() => {
    mirrorRef.current = mirror
    preservedRecoveryRef.current = preservedRecovery
    callbacksRef.current = callbacks
    inFlightCaptureRef.current = mirror.pendingNativeAction
    liveCursorRef.current = {
      draftId: mirror.draftId,
      loadedBaseVersion: mirror.loadedBaseVersion,
      committedVersion: mirror.committedVersion,
      dirtySinceCommit: mirror.dirtySinceCommit,
      saveState: Object.freeze({ ...mirror.saveState }),
      sessionLocked: mirror.sessionLocked,
    }
  })

  useLayoutEffect(() => {
    mountedRef.current = true
    activeScopeRef.current = sessionScopeKey
    activeSessionEpochRef.current = sessionEpoch
    activeScopeEpochRef.current = scopeEpoch
    activePortEpochRef.current = portEpoch

    const outgoingScope = lastCommittedScopeRef.current
    const outgoingStore = lastCommittedCaptureStoreRef.current
    const outgoingNavStore = lastCommittedNavStoreRef.current
    const scopeChanged =
      outgoingScope !== sessionScopeKey ||
      lastCommittedSessionEpochRef.current !== sessionEpoch
    const scopeEpochChanged = lastCommittedScopeEpochRef.current !== scopeEpoch
    const portEpochChanged = lastCommittedPortEpochRef.current !== portEpoch

    if (scopeChanged || scopeEpochChanged) {
      lastCommittedScopeRef.current = sessionScopeKey
      lastCommittedSessionEpochRef.current = sessionEpoch
      lastCommittedScopeEpochRef.current = scopeEpoch
      lastCommittedPortEpochRef.current = portEpoch
      lastCommittedCaptureStoreRef.current = callbacks.captureSnapshotStore
      lastCommittedNavStoreRef.current = callbacks.navSnapshotStore
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortError('Session or draft scope changed'))
        abortControllerRef.current = null
      }
      opSeqRef.current += 1
      opInFlightRef.current = 'idle'
      if (scopeChanged) {
        // Invalidate outgoing session's pending native capture (including any preserved blocked pending action).
        if (lastPendingRequestIdRef.current !== null) {
          recordSettledRequestId(lastPendingRequestIdRef.current)
          lastPendingRequestIdRef.current = null
        }
        // Only clear the OUTGOING capture store if it actually holds the outgoing session's snapshot.
        // NEVER clear an incoming account's own captureSnapshotStore (e.g. storeB)!
        if (outgoingStore !== undefined) {
          try {
            const existing = outgoingStore.load()
            if (
              existing !== null &&
              existing !== undefined &&
              parseMobileCaptureSnapshot(existing, outgoingScope).ok
            ) {
              outgoingStore.clear()
            }
          } catch {
            // Ignore snapshot store failures during session switch
          }
        }
        // Similarly, only clear the OUTGOING nav snapshot store if it holds the outgoing session's snapshot!
        // Preserves incoming navStoreB on A -> (B, navStoreB) AND clears login 1's navStoreA on A -> null -> A.
        if (outgoingNavStore !== undefined) {
          try {
            const existingNav = outgoingNavStore.load()
            const parsedNav = parseLifecycleSnapshot(existingNav)
            if (parsedNav.ok && parsedNav.snapshot.sessionKey === outgoingScope) {
              outgoingNavStore.clear()
            }
          } catch {
            // Ignore nav snapshot store failures during session switch
          }
        }
        editSeqRef.current = 0
        requestSeqRef.current = mirror.pendingNativeAction?.requestSeq ?? 0
        idMapRef.current.clear()
        handledBackEventIdsRef.current.clear()
        dismissedNoteDialogElRef.current = null
        sessionExpiredNotifiedRef.current = false
      }
    } else if (portEpochChanged) {
      lastCommittedPortEpochRef.current = portEpoch
      lastCommittedCaptureStoreRef.current = callbacks.captureSnapshotStore
      lastCommittedNavStoreRef.current = callbacks.navSnapshotStore
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortError('Draft port changed'))
        abortControllerRef.current = null
      }
      opSeqRef.current += 1
      opInFlightRef.current = 'idle'
    } else {
      lastCommittedCaptureStoreRef.current = callbacks.captureSnapshotStore
      lastCommittedNavStoreRef.current = callbacks.navSnapshotStore
    }

    lastPendingRequestIdRef.current =
      mirror.pendingNativeAction?.requestId ??
      (preservedRecovery?.kind === 'incomplete-recovery'
        ? preservedRecovery.preservedPendingNativeAction?.requestId ?? null
        : preservedRecovery?.kind === 'preserved-raw-snapshot'
          ? preservedRecovery.snapshot.pendingNativeAction?.requestId ?? null
          : null)
  }, [
    sessionScopeKey,
    sessionEpoch,
    scopeEpoch,
    portEpoch,
    mirror.pendingNativeAction,
    preservedRecovery,
    callbacks.captureSnapshotStore,
    callbacks.navSnapshotStore,
    mountedRef,
    lastPendingRequestIdRef,
    lastCommittedCaptureStoreRef,
    lastCommittedNavStoreRef,
    activeScopeRef,
    lastCommittedScopeRef,
    activeSessionEpochRef,
    lastCommittedSessionEpochRef,
    activeScopeEpochRef,
    lastCommittedScopeEpochRef,
    activePortEpochRef,
    lastCommittedPortEpochRef,
    opInFlightRef,
    opSeqRef,
    editSeqRef,
    requestSeqRef,
    abortControllerRef,
    idMapRef,
    handledBackEventIdsRef,
    dismissedNoteDialogElRef,
    sessionExpiredNotifiedRef,
  ])

  useLayoutEffect(() => {
    return () => {
      mountedRef.current = false
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortError('MobileCapturePage unmounted'))
        abortControllerRef.current = null
      }
      inFlightCaptureRef.current = null
      opInFlightRef.current = 'idle'
    }
  }, [
    mountedRef,
    abortControllerRef,
    inFlightCaptureRef,
    opInFlightRef,
  ])

  return null
}

export function MobileCapturePage(props: MobileCapturePageProps) {
  const {
    session,
    sessionGeneration = 1,
    draftPort,
    startOnWorkbench = false,
    limits: propLimits,
    offline = false,
    cameraPermission = 'available',
    safeAreaInsets,
    keyboardInsetOverride,
    navSnapshotStore,
    initialNavSnapshot,
    captureSnapshotStore,
    controllerRef,
    ref,
    onForwardAction,
    onRequestNativeCapture,
    onPrepareDraftFiles,
    onDraftSnapshotAccepted,
    onInspectConflict,
    onSessionExpired,
    onRootExit,
    onBackEffect,
    onLifecycleEffect,
    onCaptureSnapshotChange,
    onHashingProgress,
    onItemsChange,
  } = props

  const limits = useMemo<CaptureLimits>(() => {
    if (propLimits !== undefined) return propLimits
    if (
      session !== null &&
      Number.isSafeInteger(session.promptBytes) &&
      session.promptBytes >= 0 &&
      Number.isSafeInteger(session.maxFileBytes) &&
      session.maxFileBytes >= 1 &&
      session.promptBytes <= session.maxFileBytes
    ) {
      return {
        promptBytes: session.promptBytes,
        maxFileBytes: session.maxFileBytes,
      }
    }
    return DEFAULT_CAPTURE_LIMITS
  }, [propLimits, session])

  const sessionScopeKey = buildSessionScopeKey(session, sessionGeneration)
  const [initialBoot] = useState<BootState>(() => createInitialBootState(props, sessionScopeKey))

  const [trackedScope, setTrackedScope] = useState(sessionScopeKey)
  const [trackedPort, setTrackedPort] = useState<DraftPort | null>(draftPort)
  const [sessionEpoch, setSessionEpoch] = useState(1)
  const [scopeEpoch, setScopeEpoch] = useState(initialBoot.initialScopeEpoch)
  const [portEpoch, setPortEpoch] = useState(1)

  const [draftId, setDraftId] = useState(initialBoot.draftId)
  const [title, setTitle] = useState(initialBoot.title)
  const [text, setText] = useState(initialBoot.text)
  const [items, setItems] = useState<readonly CaptureItem[]>(initialBoot.items)
  const [activePanel, setActivePanel] = useState<MobileCapturePanel>(initialBoot.activePanel)
  const [selectedItemId, setSelectedItemId] = useState<string | null>(initialBoot.selectedItemId)
  const [loadedBaseVersion, setLoadedBaseVersion] = useState(initialBoot.loadedBaseVersion)
  const [committedVersion, setCommittedVersion] = useState(initialBoot.committedVersion)
  const [dirtySinceCommit, setDirtySinceCommit] = useState(initialBoot.dirtySinceCommit)
  const [saveState, setSaveState] = useState<SaveState>(initialBoot.saveState)
  const [operationPhase, setOperationPhase] = useState<CaptureOperationPhase>('idle')
  const [sessionLocked, setSessionLocked] = useState(initialBoot.initialSessionLocked)
  const [recoveryBlockedReason, setRecoveryBlockedReason] = useState<string | null>(
    initialBoot.recoveryBlockedReason,
  )
  const [preservedRecovery, setPreservedRecovery] = useState<PreservedRecoveryMeta | null>(
    initialBoot.preservedRecovery,
  )
  const [pendingNativeAction, setPendingNativeAction] =
    useState<MobileCaptureNativeAction | null>(initialBoot.pendingNativeAction)
  const [recoveredFromLifecycle, setRecoveredFromLifecycle] = useState(
    initialBoot.recoveredFromLifecycle,
  )
  const [activeRouteKind, setActiveRouteKind] = useState<
    MobileCaptureStateSnapshot['activeRouteKind']
  >(startOnWorkbench && !initialBoot.recoveredFromLifecycle ? 'workbench' : 'quick-capture')

  const [bannerError, setBannerError] = useState<string | null>(
    initialBoot.recoveryBlockedReason ??
      (initialBoot.initialSessionLocked
        ? '当前账号会话已失效或已切换，已暂停采集与写入并保留全部输入，请重新验证原账号。'
        : null),
  )
  const [bannerNotice, setBannerNotice] = useState<string | null>(
    initialBoot.recoveredFromLifecycle && initialBoot.recoveryBlockedReason === null
      ? '已从页面旋转或中断恢复先前的快记输入与选中项。'
      : null,
  )
  const [announcement, setAnnouncement] = useState<{ readonly text: string; readonly seq: number }>(
    { text: '', seq: 0 },
  )

  const headingId = useId()
  const noteTabId = useId()
  const attachmentsTabId = useId()
  const notePanelId = useId()
  const attachmentsPanelId = useId()
  const navHandleRef = useRef<MobileNavigationHandle | null>(null)
  const notePanelRef = useRef<HTMLDivElement | null>(null)
  const noteTabRef = useRef<HTMLButtonElement | null>(null)
  const attachmentsTabRef = useRef<HTMLButtonElement | null>(null)

  // Render-phase synchronous state reset on sessionScopeKey change, or port recovery on draftPort swap.
  // 100% StrictMode-pure: zero ref reads or writes during render.
  let effectiveSessionEpoch = sessionEpoch
  let effectiveScopeEpoch = scopeEpoch
  let effectivePortEpoch = portEpoch
  let effectiveDraftId = draftId
  let effectiveTitle = title
  let effectiveText = text
  let effectiveItems = items
  let effectiveActivePanel = activePanel
  let effectiveSelectedItemId = selectedItemId
  let effectiveLoadedBaseVersion = loadedBaseVersion
  let effectiveCommittedVersion = committedVersion
  let effectiveDirtySinceCommit = dirtySinceCommit
  let effectiveSaveState = saveState
  let effectiveOperationPhase = operationPhase
  let effectiveSessionLocked = sessionLocked
  let effectiveRecoveryBlockedReason = recoveryBlockedReason
  let effectivePreservedRecovery = preservedRecovery
  let effectivePendingNativeAction = pendingNativeAction
  let effectiveRecovered = recoveredFromLifecycle
  let effectiveRouteKind = activeRouteKind
  let effectiveBannerError = bannerError
  let effectiveBannerNotice = bannerNotice

  if (!Object.is(trackedScope, sessionScopeKey)) {
    const freshDraftId = createDraftId()
    effectiveSessionEpoch = sessionEpoch + 1
    effectiveScopeEpoch = scopeEpoch + 1
    effectivePortEpoch = portEpoch + 1
    effectiveDraftId = freshDraftId
    effectiveTitle = ''
    effectiveText = ''
    effectiveItems = []
    effectiveActivePanel = props.initialPanel ?? 'note'
    effectiveSelectedItemId = null
    effectiveLoadedBaseVersion = 0
    effectiveCommittedVersion = 0
    effectiveDirtySinceCommit = false
    effectiveSaveState = UNSAVED_STATE
    effectiveOperationPhase = 'idle'
    effectiveSessionLocked = false
    effectiveRecoveryBlockedReason = null
    effectivePreservedRecovery = null
    effectivePendingNativeAction = null
    effectiveRecovered = false
    effectiveRouteKind = startOnWorkbench ? 'workbench' : 'quick-capture'
    effectiveBannerError = null
    effectiveBannerNotice = null

    setTrackedScope(sessionScopeKey)
    setTrackedPort(draftPort)
    setSessionEpoch(effectiveSessionEpoch)
    setScopeEpoch(effectiveScopeEpoch)
    setPortEpoch(effectivePortEpoch)
    setDraftId(freshDraftId)
    setTitle('')
    setText('')
    setItems([])
    setActivePanel(effectiveActivePanel)
    setSelectedItemId(null)
    setLoadedBaseVersion(0)
    setCommittedVersion(0)
    setDirtySinceCommit(false)
    setSaveState(UNSAVED_STATE)
    setOperationPhase('idle')
    setSessionLocked(false)
    setRecoveryBlockedReason(null)
    setPreservedRecovery(null)
    setPendingNativeAction(null)
    setRecoveredFromLifecycle(false)
    setActiveRouteKind(effectiveRouteKind)
    setBannerError(null)
    setBannerNotice(null)
    setAnnouncement({ text: '', seq: 0 })
  } else if (!Object.is(trackedPort, draftPort)) {
    // Same account, same sessionGeneration: preserve text, title, items, selection & draftId!
    effectivePortEpoch = portEpoch + 1
    effectiveOperationPhase = 'idle'
    const portRecoveredFromNull = trackedPort === null && draftPort !== null
    effectiveBannerError =
      sessionLocked || recoveryBlockedReason !== null
        ? bannerError
        : portRecoveredFromNull && bannerError === NO_PORT_NOTICE
          ? null
          : bannerError
    effectiveBannerNotice =
      pendingNativeAction !== null
        ? bannerNotice
        : portRecoveredFromNull && !sessionLocked && recoveryBlockedReason === null
          ? PORT_RECOVERED_NOTICE
          : bannerNotice

    setTrackedPort(draftPort)
    setPortEpoch(effectivePortEpoch)
    setOperationPhase('idle')
    if (effectiveBannerError !== bannerError) {
      setBannerError(effectiveBannerError)
    }
    if (effectiveBannerNotice !== bannerNotice) {
      setBannerNotice(effectiveBannerNotice)
    }
  }

  const isDraftDirty = isCaptureDraftUnpersisted({
    title: effectiveTitle,
    text: effectiveText,
    itemCount: effectiveItems.length,
    saveState: effectiveSaveState,
    committedVersion: effectiveCommittedVersion,
    dirtySinceCommit: effectiveDirtySinceCommit,
    hasPendingNativeAction: effectivePendingNativeAction !== null,
  })
  const hasStaleBaseline = effectiveCommittedVersion > effectiveLoadedBaseVersion

  const mirror: InternalMirrorState = {
    sessionScopeKey,
    sessionEpoch: effectiveSessionEpoch,
    scopeEpoch: effectiveScopeEpoch,
    portEpoch: effectivePortEpoch,
    draftPort,
    activeRouteKind: effectiveRouteKind,
    activePanel: effectiveActivePanel,
    selectedItemId: effectiveSelectedItemId,
    draftId: effectiveDraftId,
    title: effectiveTitle,
    text: effectiveText,
    items: effectiveItems,
    loadedBaseVersion: effectiveLoadedBaseVersion,
    committedVersion: effectiveCommittedVersion,
    dirtySinceCommit: effectiveDirtySinceCommit,
    isDraftDirty,
    hasStaleBaseline,
    saveState: effectiveSaveState,
    operationPhase: effectiveOperationPhase,
    sessionLocked: effectiveSessionLocked,
    recoveryBlockedReason: effectiveRecoveryBlockedReason,
    pendingNativeAction: effectivePendingNativeAction,
    recoveredFromLifecycle: effectiveRecovered,
    limits,
    cameraPermission,
  }

  const callbacks: CallbackMirror = {
    onForwardAction,
    onRequestNativeCapture,
    onPrepareDraftFiles,
    onDraftSnapshotAccepted,
    onInspectConflict,
    onSessionExpired,
    onRootExit,
    onBackEffect,
    onLifecycleEffect,
    onCaptureSnapshotChange,
    onHashingProgress,
    onItemsChange,
    captureSnapshotStore,
    navSnapshotStore,
  }

  const mountedRef = useRef(true)
  const lastPendingRequestIdRef = useRef<string | null>(
    effectivePendingNativeAction?.requestId ??
      (effectivePreservedRecovery?.kind === 'incomplete-recovery'
        ? effectivePreservedRecovery.preservedPendingNativeAction?.requestId ?? null
        : effectivePreservedRecovery?.kind === 'preserved-raw-snapshot'
          ? effectivePreservedRecovery.snapshot.pendingNativeAction?.requestId ?? null
          : null),
  )
  const lastCommittedCaptureStoreRef = useRef<MobileCapturePageProps['captureSnapshotStore']>(
    captureSnapshotStore,
  )
  const lastCommittedNavStoreRef = useRef<MobileCapturePageProps['navSnapshotStore']>(
    navSnapshotStore,
  )
  const activeScopeRef = useRef(sessionScopeKey)
  const lastCommittedScopeRef = useRef(sessionScopeKey)
  const activeSessionEpochRef = useRef(effectiveSessionEpoch)
  const lastCommittedSessionEpochRef = useRef(effectiveSessionEpoch)
  const activeScopeEpochRef = useRef(effectiveScopeEpoch)
  const lastCommittedScopeEpochRef = useRef(effectiveScopeEpoch)
  const activePortEpochRef = useRef(effectivePortEpoch)
  const lastCommittedPortEpochRef = useRef(effectivePortEpoch)
  const mirrorRef = useRef(mirror)
  const preservedRecoveryRef = useRef<PreservedRecoveryMeta | null>(effectivePreservedRecovery)
  const liveCursorRef = useRef<LiveDraftCursor>({
    draftId: effectiveDraftId,
    loadedBaseVersion: effectiveLoadedBaseVersion,
    committedVersion: effectiveCommittedVersion,
    dirtySinceCommit: effectiveDirtySinceCommit,
    saveState: Object.freeze({ ...effectiveSaveState }),
    sessionLocked: effectiveSessionLocked,
  })
  const callbacksRef = useRef(callbacks)
  const inFlightCaptureRef = useRef<MobileCaptureNativeAction | null>(
    effectivePendingNativeAction,
  )
  const opInFlightRef = useRef<CaptureOperationPhase>('idle')
  const opSeqRef = useRef(0)
  const editSeqRef = useRef(0)
  const requestSeqRef = useRef(effectivePendingNativeAction?.requestSeq ?? 0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const idMapRef = useRef<Map<string, string>>(new Map())
  const handledBackEventIdsRef = useRef<Set<string>>(new Set())
  const dismissedNoteDialogElRef = useRef<Element | null>(null)
  const sessionExpiredNotifiedRef = useRef(false)
  const lastBootedScopeRef = useRef<string | null>(null)

  const announce = useCallback((message: string) => {
    setAnnouncement((prev) => ({ text: message, seq: prev.seq + 1 }))
  }, [])

  // Synchronously keep mirrorRef up to date across batched imperative/event calls within a single act()
  // so an immediate pause() after completeNativeCapture / cancel / reset / edit never reads stale state.
  const patchMirrorSync = useCallback(
    (
      patch: Partial<Omit<InternalMirrorState, 'isDraftDirty' | 'hasStaleBaseline'>>,
    ): InternalMirrorState => {
      const merged = { ...mirrorRef.current, ...patch }
      const nextDirty = isCaptureDraftUnpersisted({
        title: merged.title,
        text: merged.text,
        itemCount: merged.items.length,
        saveState: merged.saveState,
        committedVersion: merged.committedVersion,
        dirtySinceCommit: merged.dirtySinceCommit,
        hasPendingNativeAction: merged.pendingNativeAction !== null,
      })
      const next: InternalMirrorState = {
        ...merged,
        isDraftDirty: nextDirty,
        hasStaleBaseline: merged.committedVersion > merged.loadedBaseVersion,
      }
      mirrorRef.current = next
      return next
    },
    [],
  )

  const buildSnapshotFromMirror = useCallback(
    (savedAt?: string): MobileCaptureSnapshot => {
      const m = mirrorRef.current
      const preserved = preservedRecoveryRef.current
      if (preserved !== null && preserved.kind === 'preserved-raw-snapshot') {
        const snap = preserved.snapshot
        return {
          ...snap,
          externalItems: snap.externalItems.map((entry) => ({ ...entry })),
          ...(snap.managedFileIds !== undefined
            ? { managedFileIds: [...snap.managedFileIds] }
            : {}),
          ...(snap.itemOrder !== undefined ? { itemOrder: [...snap.itemOrder] } : {}),
          saveState: { ...snap.saveState },
          pendingNativeAction: snap.pendingNativeAction ? { ...snap.pendingNativeAction } : null,
          ...(savedAt !== undefined
            ? { savedAt }
            : snap.savedAt !== undefined
              ? { savedAt: snap.savedAt }
              : {}),
        }
      }

      const base = createMobileCaptureSnapshot({
        sessionScopeKey: m.sessionScopeKey,
        draftId: m.draftId,
        title: m.title,
        text: m.text,
        activePanel: m.activePanel,
        selectedItemId: m.selectedItemId,
        items: m.items,
        loadedBaseVersion: m.loadedBaseVersion,
        committedVersion: m.committedVersion,
        dirtySinceCommit: m.dirtySinceCommit,
        saveState: m.saveState,
        pendingNativeAction: m.pendingNativeAction,
        savedAt,
      })

      if (
        preserved !== null &&
        preserved.kind === 'incomplete-recovery' &&
        preserved.draftId === m.draftId
      ) {
        const {
          managedFileIds: _dropManaged,
          itemOrder: _dropOrder,
          externalItemsTruncated: _dropTruncated,
          totalExternalCount: _dropTotal,
          ...rest
        } = base
        const preservedPending =
          preserved.preservedPendingNativeAction !== null &&
          !settledRequestIds.has(preserved.preservedPendingNativeAction.requestId)
            ? { ...preserved.preservedPendingNativeAction }
            : null
        return {
          ...rest,
          selectedItemId: preserved.expectedSelectedItemId,
          pendingNativeAction: preservedPending,
          externalItems:
            preserved.expectedExternalItemsTruncated &&
            preserved.preservedExternalItems !== undefined
              ? preserved.preservedExternalItems.map((entry) => ({ ...entry }))
              : base.externalItems,
          ...(preserved.expectedManagedFileIds !== undefined
            ? { managedFileIds: [...preserved.expectedManagedFileIds] }
            : {}),
          ...(preserved.expectedItemOrder !== undefined
            ? { itemOrder: [...preserved.expectedItemOrder] }
            : {}),
          ...(preserved.expectedExternalItemsTruncated
            ? {
                externalItemsTruncated: true,
                ...(preserved.expectedTotalExternalCount !== undefined
                  ? { totalExternalCount: preserved.expectedTotalExternalCount }
                  : {}),
              }
            : {}),
        }
      }

      return base
    },
    [],
  )

  const persistCaptureSnapshotSafe = useCallback(
    (override?: Partial<MobileCaptureSnapshot>, savedAt?: string) => {
      const base = buildSnapshotFromMirror(savedAt)
      const next: MobileCaptureSnapshot = override ? { ...base, ...override } : base
      const storeCopy: MobileCaptureSnapshot = {
        ...next,
        externalItems: next.externalItems.map((entry) => ({ ...entry })),
        ...(next.managedFileIds !== undefined ? { managedFileIds: [...next.managedFileIds] } : {}),
        ...(next.itemOrder !== undefined ? { itemOrder: [...next.itemOrder] } : {}),
        saveState: { ...next.saveState },
        pendingNativeAction: next.pendingNativeAction ? { ...next.pendingNativeAction } : null,
      }
      try {
        callbacksRef.current.captureSnapshotStore?.save(storeCopy)
      } catch {
        // NEVER clear an existing good recovery snapshot on QuotaExceededError / write failure!
        // Keep the previous valid snapshot & live inputs intact and inform the user honestly.
        setBannerNotice(
          '恢复快照未能持久化（本地存储空间不足或写入受限），已保留上次完好快照与当前全部输入。',
        )
        announce('恢复快照未能持久化，已保留上次完好快照与当前全部输入。')
      }
      try {
        callbacksRef.current.onCaptureSnapshotChange?.(
          freezeCaptureSnapshot({
            ...next,
            externalItems: next.externalItems.map((entry) => ({ ...entry })),
            ...(next.managedFileIds !== undefined
              ? { managedFileIds: [...next.managedFileIds] }
              : {}),
            ...(next.itemOrder !== undefined ? { itemOrder: [...next.itemOrder] } : {}),
            saveState: { ...next.saveState },
            pendingNativeAction: next.pendingNativeAction
              ? { ...next.pendingNativeAction }
              : null,
          }),
        )
      } catch {
        // Isolate observer throw from live capture/lifecycle flows
      }
      return next
    },
    [buildSnapshotFromMirror, announce],
  )

  const triggerSessionExpired = useCallback(
    (fatalCode?: 'SESSION_EXPIRED' | 'STALE_SESSION') => {
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortError('Session expired'))
        abortControllerRef.current = null
      }
      opSeqRef.current += 1
      opInFlightRef.current = 'idle'
      if (inFlightCaptureRef.current !== null) {
        recordSettledRequestId(inFlightCaptureRef.current.requestId)
        inFlightCaptureRef.current = null
        lastPendingRequestIdRef.current = null
      }
      const curState = liveCursorRef.current.saveState
      const alreadyFatal =
        curState.state === 'failed' &&
        (curState.code === 'SESSION_EXPIRED' || curState.code === 'STALE_SESSION')
      const nextSaveState: SaveState = alreadyFatal
        ? curState
        : Object.freeze({
            state: 'failed',
            code: fatalCode ?? 'SESSION_EXPIRED',
            localCopy: liveCursorRef.current.committedVersion > 0,
          })
      liveCursorRef.current = {
        ...liveCursorRef.current,
        saveState: nextSaveState,
        sessionLocked: true,
      }
      patchMirrorSync({
        saveState: nextSaveState,
        sessionLocked: true,
        operationPhase: 'idle',
        pendingNativeAction: null,
      })
      if (!alreadyFatal) {
        setSaveState(nextSaveState)
      }
      setSessionLocked(true)
      setOperationPhase('idle')
      setPendingNativeAction(null)
      setBannerError(
        '当前账号会话已失效或已切换，已暂停采集与写入并保留全部输入，请重新验证原账号。',
      )
      if (!sessionExpiredNotifiedRef.current) {
        sessionExpiredNotifiedRef.current = true
        callbacksRef.current.onSessionExpired?.()
      }
    },
    [patchMirrorSync],
  )

  // Push quick-capture route on mount or session change when startOnWorkbench=false
  // (respecting any route stack already restored by N08 lifecycle snapshot).
  useEffect(() => {
    if (session === null) {
      lastBootedScopeRef.current = null
      return
    }
    if (lastBootedScopeRef.current === sessionScopeKey) return
    lastBootedScopeRef.current = sessionScopeKey
    const nav = navHandleRef.current
    if (!nav) return
    if (initialBoot.crossDraftSnapshotRejected) {
      nav.dismissRecoveredIntent()
    }
    const navState = nav.getState()
    if (navState.recoveredFromLifecycle && !initialBoot.crossDraftSnapshotRejected) {
      const top = navState.routeStack[navState.routeStack.length - 1]
      if (top) setActiveRouteKind(top.kind)
      return
    }
    if (startOnWorkbench) return
    const hasCaptureRoute = navState.routeStack.some((r) => r.id === CAPTURE_ROUTE_ID)
    if (!hasCaptureRoute) {
      nav.pushRoute(buildCaptureRoute(mirrorRef.current.draftId, mirrorRef.current.isDraftDirty))
    }
  }, [session, sessionScopeKey, startOnWorkbench, initialBoot.crossDraftSnapshotRejected])

  // Keep N08 capture route dirty flag synchronized with live draft dirtiness.
  useEffect(() => {
    const nav = navHandleRef.current
    if (!nav) return
    const navState = nav.getState()
    const captureRoute = navState.routeStack.find((r) => r.id === CAPTURE_ROUTE_ID)
    if (captureRoute && Boolean(captureRoute.dirty) !== isDraftDirty) {
      nav.setRouteDirty(CAPTURE_ROUTE_ID, isDraftDirty)
    }
  }, [isDraftDirty, activeRouteKind])

  // Subscribe to DraftPort receipts strictly bound to (sessionScopeKey, sessionEpoch, portEpoch).
  // Uses liveCursorRef synchronously so batched emissions inside one act() cannot downgrade or regress!
  useEffect(() => {
    if (!draftPort || session === null) return
    const subScope = sessionScopeKey
    const subSessionEpoch = effectiveSessionEpoch
    const subPortEpoch = effectivePortEpoch
    const unsubscribe = draftPort.subscribe((incoming) => {
      if (
        !mountedRef.current ||
        activeScopeRef.current !== subScope ||
        activeSessionEpochRef.current !== subSessionEpoch ||
        activePortEpochRef.current !== subPortEpoch
      ) {
        return
      }
      const cursor = liveCursorRef.current
      if (cursor.sessionLocked) return
      if (!isValidDraftSnapshot(incoming)) return
      if (incoming.draftId !== cursor.draftId) return

      // Immediate lock on session-fatal failure subscription
      if (
        incoming.state.state === 'failed' &&
        (incoming.state.code === 'SESSION_EXPIRED' || incoming.state.code === 'STALE_SESSION')
      ) {
        const fatalState: SaveState = Object.freeze({
          state: 'failed',
          code: incoming.state.code,
          localCopy: incoming.state.localCopy || cursor.committedVersion > 0,
        })
        liveCursorRef.current = {
          ...cursor,
          saveState: fatalState,
          sessionLocked: true,
        }
        patchMirrorSync({ saveState: fatalState, sessionLocked: true })
        setSaveState(fatalState)
        try {
          triggerSessionExpired()
        } catch {
          // Isolate subscriber errors from host DraftPort loop
        }
        return
      }

      // Reject same-version OR non-committing (localCopy: false) failures downgrading already-synced state!
      if (
        cursor.saveState.state === 'synced' &&
        incoming.state.state === 'failed' &&
        (incoming.version === cursor.committedVersion || !incoming.state.localCopy)
      ) {
        return
      }

      // Never overwrite or clobber unsaved edits or an in-flight save with a higher-version subscription
      if (
        (cursor.dirtySinceCommit ||
          opInFlightRef.current === 'hashing' ||
          opInFlightRef.current === 'saving') &&
        incoming.version > cursor.committedVersion
      ) {
        return
      }

      if (incoming.state.state === 'conflict') {
        if (
          incoming.state.baseVersion !== cursor.loadedBaseVersion ||
          incoming.state.currentVersion <= cursor.loadedBaseVersion
        ) {
          return
        }
      }

      if (
        !shouldAcceptDraftSnapshot(
          {
            draftId: cursor.draftId,
            committedVersion: cursor.committedVersion,
            saveState: cursor.saveState,
          },
          incoming,
        )
      ) {
        return
      }

      if (incoming.state.state === 'failed') {
        const normalized = normalizeDraftError(incoming.state.code)
        const nextCommitted =
          incoming.state.localCopy && incoming.version > cursor.committedVersion
            ? incoming.version
            : cursor.committedVersion
        const sanitizedState: SaveState = Object.freeze({
          state: 'failed',
          code: normalized.code,
          localCopy: incoming.state.localCopy || nextCommitted > 0,
        })
        liveCursorRef.current = {
          ...cursor,
          committedVersion: nextCommitted,
          saveState: sanitizedState,
        }
        const nextMirror = patchMirrorSync({
          committedVersion: nextCommitted,
          saveState: sanitizedState,
        })
        navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
        if (nextCommitted !== cursor.committedVersion) {
          setCommittedVersion(nextCommitted)
        }
        setSaveState(sanitizedState)
        setBannerError(normalized.message)
        try {
          callbacksRef.current.onDraftSnapshotAccepted?.(
            freezeCaptureSnapshot({
              ...incoming,
              state: { ...sanitizedState },
            }),
          )
        } catch {
          // Isolate observer throw from DraftPort subscriber loop
        }
        return
      }

      // Keep loadedBaseVersion untouched when clean subscription advances status version,
      // so any subsequent edit submits expectedVersion = loadedBaseVersion and surfaces conflict!
      const nextCommitted =
        incoming.state.state === 'conflict'
          ? Math.max(incoming.version, incoming.state.currentVersion)
          : isVersionCommittingState(incoming.state)
            ? incoming.version
            : cursor.committedVersion
      const nextState: SaveState = Object.freeze({ ...incoming.state })
      liveCursorRef.current = {
        ...cursor,
        committedVersion: nextCommitted,
        saveState: nextState,
      }
      const nextMirror = patchMirrorSync({
        committedVersion: nextCommitted,
        saveState: nextState,
      })
      navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
      if (nextCommitted !== cursor.committedVersion) {
        setCommittedVersion(nextCommitted)
      }
      setSaveState(nextState)
      if (
        incoming.state.state !== 'conflict' &&
        mirrorRef.current.recoveryBlockedReason === null
      ) {
        setBannerError(null)
      }
      if (nextCommitted > cursor.loadedBaseVersion) {
        setBannerNotice(
          `检测到草稿已在其他位置更新至 v${nextCommitted}；当前编辑内容仍基于 v${cursor.loadedBaseVersion}，继续保存将按 v${cursor.loadedBaseVersion} 提交以防静默覆盖。`,
        )
      }
      try {
        callbacksRef.current.onDraftSnapshotAccepted?.(
          freezeCaptureSnapshot({
            ...incoming,
            state: { ...nextState },
          }),
        )
      } catch {
        // Isolate observer throw from DraftPort subscriber loop
      }
    })

    return () => {
      unsubscribe()
    }
  }, [
    draftPort,
    session,
    sessionScopeKey,
    effectiveSessionEpoch,
    effectivePortEpoch,
    patchMirrorSync,
    triggerSessionExpired,
  ])

  const emitForwardedAction = useCallback((action: MobileCaptureForwardedAction) => {
    callbacksRef.current.onForwardAction?.(freezeCaptureSnapshot({ ...action }))
  }, [])

  const handleSelectPanel = useCallback(
    (panel: MobileCapturePanel) => {
      patchMirrorSync({ activePanel: panel })
      setActivePanel(panel)
    },
    [patchMirrorSync],
  )

  const handleSelectItem = useCallback(
    (itemId: string | null) => {
      const live = mirrorRef.current
      if (live.sessionLocked || liveCursorRef.current.sessionLocked || live.recoveryBlockedReason !== null) {
        return
      }
      if (itemId === null || live.items.some((item) => item.id === itemId)) {
        patchMirrorSync({ selectedItemId: itemId })
        setSelectedItemId(itemId)
      }
    },
    [patchMirrorSync],
  )

  const openQuickCaptureRoute = useCallback(
    (panel?: MobileCapturePanel) => {
      patchMirrorSync({
        ...(panel ? { activePanel: panel } : {}),
        activeRouteKind: 'quick-capture',
      })
      if (panel) setActivePanel(panel)
      const nav = navHandleRef.current
      if (!nav) {
        setActiveRouteKind('quick-capture')
        return
      }
      const navState = nav.getState()
      const active = navState.routeStack[navState.routeStack.length - 1]
      if (active?.id !== CAPTURE_ROUTE_ID) {
        const existing = navState.routeStack.find((r) => r.id === CAPTURE_ROUTE_ID)
        if (!existing) {
          nav.pushRoute(
            buildCaptureRoute(mirrorRef.current.draftId, mirrorRef.current.isDraftDirty),
          )
        }
      }
      setActiveRouteKind('quick-capture')
    },
    [patchMirrorSync],
  )

  const handleNoteChange = useCallback(
    (next: QuickNoteValue) => {
      if (
        mirrorRef.current.sessionLocked ||
        liveCursorRef.current.sessionLocked ||
        mirrorRef.current.recoveryBlockedReason !== null
      ) {
        return
      }
      editSeqRef.current += 1
      const nextTitle = next.title ?? ''
      const nextSaveState =
        liveCursorRef.current.committedVersion === 0 ? UNSAVED_STATE : mirrorRef.current.saveState
      liveCursorRef.current = {
        ...liveCursorRef.current,
        dirtySinceCommit: true,
        ...(liveCursorRef.current.committedVersion === 0 ? { saveState: UNSAVED_STATE } : {}),
      }
      const nextMirror = patchMirrorSync({
        title: nextTitle,
        text: next.text,
        dirtySinceCommit: true,
        saveState: nextSaveState,
      })
      setTitle(nextTitle)
      setText(next.text)
      setDirtySinceCommit(true)
      if (mirrorRef.current.recoveryBlockedReason === null) {
        setBannerError(null)
      }
      if (liveCursorRef.current.committedVersion === 0) {
        setSaveState(UNSAVED_STATE)
      }
      navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
    },
    [patchMirrorSync],
  )

  const handleItemsUpdated = useCallback(
    (nextItems: readonly CaptureItem[], preferredSelectionId?: string | null) => {
      editSeqRef.current += 1
      const prevSelected = mirrorRef.current.selectedItemId
      let nextSelected: string | null
      if (
        preferredSelectionId !== undefined &&
        (preferredSelectionId === null ||
          nextItems.some((item) => item.id === preferredSelectionId))
      ) {
        nextSelected = preferredSelectionId
      } else if (prevSelected !== null && nextItems.some((item) => item.id === prevSelected)) {
        nextSelected = prevSelected
      } else {
        nextSelected = nextItems[0]?.id ?? null
      }
      const nextSaveState =
        liveCursorRef.current.committedVersion === 0 ? UNSAVED_STATE : mirrorRef.current.saveState
      liveCursorRef.current = {
        ...liveCursorRef.current,
        dirtySinceCommit: true,
        ...(liveCursorRef.current.committedVersion === 0 ? { saveState: UNSAVED_STATE } : {}),
      }
      const nextMirror = patchMirrorSync({
        items: nextItems,
        selectedItemId: nextSelected,
        dirtySinceCommit: true,
        saveState: nextSaveState,
      })
      setItems(nextItems)
      setSelectedItemId(nextSelected)
      setDirtySinceCommit(true)
      if (mirrorRef.current.recoveryBlockedReason === null) {
        setBannerError(null)
      }
      if (liveCursorRef.current.committedVersion === 0) {
        setSaveState(UNSAVED_STATE)
      }
      navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
      callbacksRef.current.onItemsChange?.(nextItems)
    },
    [patchMirrorSync],
  )

  const removeOriginal = (item: CaptureItem) => {
    const live = mirrorRef.current
    if (live.sessionLocked || liveCursorRef.current.sessionLocked || live.recoveryBlockedReason !== null ||
        opInFlightRef.current !== 'idle' || inFlightCaptureRef.current !== null ||
        live.sessionScopeKey !== sessionScopeKey || live.draftId !== effectiveDraftId ||
        !live.items.includes(item)) return
    const remaining = removeCaptureItem(live.items, item.id)
    const next = remaining[Math.min(remaining.length - 1, live.items.indexOf(item))]
    handleItemsUpdated(remaining, next?.id ?? null)
    queueMicrotask(() => {
      if (document.activeElement !== document.body || mirrorRef.current.items !== remaining) return
      if (next) gallery.current?.focus(next.id)
      else filesButton.current?.focus()
    })
    const message = '已从草稿移除 1 项，本机原件保留。'
    setBannerNotice(message)
    announce(message)
    persistCaptureSnapshotSafe()
  }

  const handleCapturePreviewChange = useCallback(
    (nextDraft: CaptureDraftState) => {
      if (
        mirrorRef.current.sessionLocked ||
        liveCursorRef.current.sessionLocked ||
        mirrorRef.current.recoveryBlockedReason !== null
      ) {
        return
      }
      // Keep QuickNoteView's title & text strictly intact; CapturePreview manages attachment items.
      // If CapturePreview text itself changed (when user types in CapturePreview's own textarea),
      // keep QuickNoteView text synchronized losslessly.
      if (nextDraft.text !== mirrorRef.current.text) {
        editSeqRef.current += 1
        const nextSaveState =
          liveCursorRef.current.committedVersion === 0 ? UNSAVED_STATE : mirrorRef.current.saveState
        liveCursorRef.current = {
          ...liveCursorRef.current,
          dirtySinceCommit: true,
          ...(liveCursorRef.current.committedVersion === 0 ? { saveState: UNSAVED_STATE } : {}),
        }
        const nextMirror = patchMirrorSync({
          text: nextDraft.text,
          dirtySinceCommit: true,
          saveState: nextSaveState,
        })
        setText(nextDraft.text)
        setDirtySinceCommit(true)
        if (liveCursorRef.current.committedVersion === 0) {
          setSaveState(UNSAVED_STATE)
        }
        navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
      }
      if (nextDraft.items !== mirrorRef.current.items) {
        handleItemsUpdated(nextDraft.items)
      }
    },
    [handleItemsUpdated, patchMirrorSync],
  )

  const handlePasteImagesFromNote = useCallback(
    (files: readonly File[]) => {
      const live = mirrorRef.current
      if (
        live.sessionLocked ||
        liveCursorRef.current.sessionLocked ||
        live.recoveryBlockedReason !== null ||
        files.length === 0
      ) {
        return
      }
      const nextItems = appendFileItems(live.items, files, 'paste', live.limits)
      const addedCount = nextItems.length - live.items.length
      if (addedCount === 0) return
      handleItemsUpdated(nextItems, live.selectedItemId)
      announce(`已将剪贴板中的 ${addedCount} 张图片加入附件预览，原有文字已保留。`)
    },
    [handleItemsUpdated, announce],
  )

  // Strict single-forward dispatcher for all native camera/album/file actions.
  const forwardNativeCapture = useCallback(
    (kind: MobileCaptureNativeKind, targetItemId?: string): MobileCaptureNativeAction | null => {
      const live = mirrorRef.current
      if (live.sessionLocked || liveCursorRef.current.sessionLocked) {
        setBannerError('当前会话已锁定，请重新验证原账号后再采集。')
        return null
      }
      if (live.recoveryBlockedReason !== null) {
        setBannerError(live.recoveryBlockedReason)
        return null
      }
      if (opInFlightRef.current !== 'idle') {
        return null
      }
      // Synchronous anti-double-click guard: strictly forward ONCE until settled/cancelled.
      if (inFlightCaptureRef.current !== null) {
        return null
      }
      if (
        (kind === 'camera-append' || kind === 'camera-retake') &&
        live.cameraPermission !== 'available'
      ) {
        const mapped = mapMobileCaptureNativeError(
          live.cameraPermission === 'denied' ? 'CAMERA_DENIED' : 'CAMERA_UNAVAILABLE',
        )
        setBannerError(mapped.message)
        return null
      }
      if (kind === 'camera-retake') {
        if (
          !targetItemId ||
          !live.items.some((item) => item.kind === 'file' && item.id === targetItemId)
        ) {
          return null
        }
      }

      // Ensure quick-capture route exists on N08 stack with exact matching draftId and dirty=true
      const nav = navHandleRef.current
      if (nav) {
        const navState = nav.getState()
        const existingCapture = navState.routeStack.find((r) => r.id === CAPTURE_ROUTE_ID)
        if (!existingCapture) {
          nav.pushRoute(buildCaptureRoute(live.draftId, true))
        } else if (existingCapture.draftId !== live.draftId) {
          nav.setRouteDirty(CAPTURE_ROUTE_ID, false)
          nav.requestNavigate(ROOT_ROUTE)
          nav.pushRoute(buildCaptureRoute(live.draftId, true))
        } else {
          nav.setRouteDirty(CAPTURE_ROUTE_ID, true)
        }
      }
      setActiveRouteKind('quick-capture')

      const nextSeq = requestSeqRef.current + 1
      requestSeqRef.current = nextSeq
      const actionId = createUniqueToken('mc-act')
      const requestId = createUniqueToken('mc-req')
      const intentId = createUniqueToken('mc-intent')

      // Freeze our internal action binding AND hand separate frozen clones to callbacks so
      // observers (e.g. Reflect.set(action, 'targetItemId', ...)) can NEVER mutate internal targetItemId!
      const action: MobileCaptureNativeAction = Object.freeze(
        kind === 'camera-retake'
          ? {
              kind: 'camera-retake',
              actionId,
              requestId,
              intentId,
              sessionScopeKey: live.sessionScopeKey,
              scopeEpoch: live.scopeEpoch,
              draftId: live.draftId,
              targetItemId: targetItemId!,
              requestSeq: nextSeq,
            }
          : {
              kind,
              actionId,
              requestId,
              intentId,
              sessionScopeKey: live.sessionScopeKey,
              scopeEpoch: live.scopeEpoch,
              draftId: live.draftId,
              requestSeq: nextSeq,
            },
      )

      inFlightCaptureRef.current = action
      lastPendingRequestIdRef.current = requestId
      patchMirrorSync({
        activeRouteKind: 'quick-capture',
        pendingNativeAction: action,
      })
      setPendingNativeAction(action)
      setBannerError(null)
      setBannerNotice(
        kind === 'camera-retake'
          ? '已转发重拍请求，等待原生相机返回（原已拍页与输入均已保留）。'
          : kind === 'camera-append'
            ? '已转发拍照请求，等待原生相机返回（现有输入与选中项均已保留）。'
            : kind === 'album-pick'
              ? '已转发相册选择请求，等待原生选择器返回。'
              : '已转发文件导入请求，等待原生选择器返回。',
      )

      const startedIntent = nav
        ? nav.startCaptureIntent({
            intentId,
            kind: mapNativeActionToIntentKind(kind),
            draftId: live.draftId,
            routeId: CAPTURE_ROUTE_ID,
            startedAt: new Date().toISOString(),
            ...(targetItemId !== undefined ? { targetSlotId: targetItemId } : {}),
          })
        : true

      if (!startedIntent) {
        recordSettledRequestId(requestId)
        inFlightCaptureRef.current = null
        lastPendingRequestIdRef.current = null
        const rolled = patchMirrorSync({ pendingNativeAction: null })
        nav?.setRouteDirty(CAPTURE_ROUTE_ID, rolled.isDraftDirty)
        setPendingNativeAction(null)
        setBannerError('当前已有未结束的采集等待，未重复发起原生采集。')
        return null
      }

      const rollbackFailedForward = (error: unknown): null => {
        recordSettledRequestId(requestId)
        if (inFlightCaptureRef.current?.requestId === requestId) {
          inFlightCaptureRef.current = null
          lastPendingRequestIdRef.current = null
          const rolled = patchMirrorSync({ pendingNativeAction: null })
          nav?.setRouteDirty(CAPTURE_ROUTE_ID, rolled.isDraftDirty)
          setPendingNativeAction(null)
        }
        nav?.resolveCaptureIntent(intentId, live.sessionScopeKey, {
          status: 'failed',
          code: 'CAPTURE_FAILED',
        })
        const normalized = normalizeDraftError(error, 'UNKNOWN_FAILURE')
        setBannerNotice(null)
        setBannerError(normalized.message)
        return null
      }

      const hasNativeHandler = typeof callbacksRef.current.onRequestNativeCapture === 'function'
      if (hasNativeHandler) {
        try {
          callbacksRef.current.onRequestNativeCapture?.(Object.freeze({ ...action }))
        } catch (error) {
          return rollbackFailedForward(error)
        }
        // Isolate observer callback and pass a separate frozen clone so observer mutations or throws
        // can NEVER corrupt an already-launched/settled native capture.
        try {
          callbacksRef.current.onForwardAction?.(Object.freeze({ ...action }))
        } catch {
          // Do not roll back an already-dispatched native capture
        }
      } else {
        try {
          callbacksRef.current.onForwardAction?.(Object.freeze({ ...action }))
        } catch (error) {
          return rollbackFailedForward(error)
        }
      }

      return Object.freeze({ ...action })
    },
    [patchMirrorSync],
  )

  const handleRequestNativeCamera = useCallback(
    (req: NativeCameraRequest) => {
      if (req.mode === 'retake') {
        forwardNativeCapture('camera-retake', req.targetId)
      } else {
        forwardNativeCapture('camera-append')
      }
    },
    [forwardNativeCapture],
  )

  const handleRequestNativeAlbum = useCallback(() => {
    forwardNativeCapture('album-pick')
  }, [forwardNativeCapture])

  const handleRequestNativeFiles = useCallback(() => {
    forwardNativeCapture('file-import')
  }, [forwardNativeCapture])

  const completeNativeCaptureInternal = useCallback(
    (binding: MobileCaptureActionBinding, files: readonly File[]): boolean => {
      const live = mirrorRef.current
      if (!mountedRef.current || live.sessionLocked || liveCursorRef.current.sessionLocked) {
        return false
      }
      const pending = inFlightCaptureRef.current
      if (!pending || settledRequestIds.has(binding.requestId)) return false
      if (
        !isMatchingCaptureBinding(
          pending,
          binding,
          live.sessionScopeKey,
          live.scopeEpoch,
          live.draftId,
        )
      ) {
        return false
      }

      // Retake targets strictly ONE slot: reject multi-file payloads without replacing or losing order!
      if (pending.kind === 'camera-retake' && files.length > 1) {
        setBannerError('重拍仅允许返回单份替换原件，已拒绝本次多文件回执并保留原有顺序与原件。')
        announce('重拍返回了多份文件，已拒绝并保留原有顺序与原件。')
        return false
      }

      recordSettledRequestId(pending.requestId)
      inFlightCaptureRef.current = null
      lastPendingRequestIdRef.current = null
      const clearedMirror = patchMirrorSync({
        pendingNativeAction: null,
        recoveredFromLifecycle: false,
      })
      setPendingNativeAction(null)
      setRecoveredFromLifecycle(false)

      const nav = navHandleRef.current
      if (files.length === 0) {
        nav?.resolveCaptureIntent(pending.intentId, live.sessionScopeKey, { status: 'cancelled' })
        nav?.setRouteDirty(CAPTURE_ROUTE_ID, clearedMirror.isDraftDirty)
        setBannerNotice('已取消本次原生采集，原有文字、原件顺序与选中项均已保留。')
        announce('已取消本次原生采集，原有输入与选中项均已保留。')
        persistCaptureSnapshotSafe()
        return true
      }

      const origin = mapNativeActionToOrigin(pending.kind)
      if (pending.kind === 'camera-retake') {
        const replacement = files[0]!
        const hasTarget = live.items.some(
          (item) => item.kind === 'file' && item.id === pending.targetItemId,
        )
        if (!hasTarget) {
          nav?.resolveCaptureIntent(pending.intentId, live.sessionScopeKey, {
            status: 'failed',
            code: 'CAPTURE_FAILED',
          })
          nav?.setRouteDirty(CAPTURE_ROUTE_ID, clearedMirror.isDraftDirty)
          setBannerError('原重拍目标已不存在，已保留现有清单。')
          persistCaptureSnapshotSafe()
          return false
        }
        const nextItems = replaceFileItem(
          live.items,
          pending.targetItemId,
          replacement,
          origin,
          live.limits,
        )
        const nextSelection =
          live.selectedItemId !== null &&
          nextItems.some((item) => item.id === live.selectedItemId)
            ? live.selectedItemId
            : nextItems[0]?.id ?? null
        nav?.resolveCaptureIntent(pending.intentId, live.sessionScopeKey, {
          status: 'completed',
          receiptCount: 1,
        })
        handleItemsUpdated(nextItems, nextSelection)
        setBannerNotice('已完成重拍，其他原件顺序不变。')
        announce('已完成重拍并保持原页序。')
        persistCaptureSnapshotSafe()
        return true
      }

      const nextItems = appendFileItems(live.items, files, origin, live.limits)
      const addedCount = nextItems.length - live.items.length
      const nextPreferredSelection =
        live.selectedItemId !== null &&
        nextItems.some((item) => item.id === live.selectedItemId)
          ? live.selectedItemId
          : nextItems[nextItems.length - 1]?.id ?? null
      nav?.resolveCaptureIntent(pending.intentId, live.sessionScopeKey, {
        status: 'completed',
        receiptCount: addedCount,
      })
      handleItemsUpdated(nextItems, nextPreferredSelection)
      setBannerNotice(`已添加 ${addedCount} 项，点缩略图检查。`)
      announce(`已接收 ${addedCount} 份新原件，当前共 ${nextItems.length} 项。`)
      persistCaptureSnapshotSafe()
      return true
    },
    [handleItemsUpdated, announce, persistCaptureSnapshotSafe, patchMirrorSync],
  )

  const cancelNativeCaptureInternal = useCallback(
    (binding: MobileCaptureActionBinding): boolean => {
      const live = mirrorRef.current
      if (!mountedRef.current || live.sessionLocked || liveCursorRef.current.sessionLocked) {
        return false
      }
      const pending = inFlightCaptureRef.current
      if (!pending || settledRequestIds.has(binding.requestId)) return false
      if (
        !isMatchingCaptureBinding(
          pending,
          binding,
          live.sessionScopeKey,
          live.scopeEpoch,
          live.draftId,
        )
      ) {
        return false
      }

      recordSettledRequestId(pending.requestId)
      inFlightCaptureRef.current = null
      lastPendingRequestIdRef.current = null
      const nextMirror = patchMirrorSync({
        pendingNativeAction: null,
        recoveredFromLifecycle: false,
      })
      setPendingNativeAction(null)
      setRecoveredFromLifecycle(false)
      navHandleRef.current?.resolveCaptureIntent(pending.intentId, live.sessionScopeKey, {
        status: 'cancelled',
      })
      navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
      setBannerError(null)
      setBannerNotice('已取消，原有文字和原件已保留。')
      announce('已取消本次拍摄或选择，原有文字与已拍页已保留。')
      persistCaptureSnapshotSafe()
      return true
    },
    [announce, persistCaptureSnapshotSafe, patchMirrorSync],
  )

  const failNativeCaptureInternal = useCallback(
    (binding: MobileCaptureActionBinding, code?: string): boolean => {
      const live = mirrorRef.current
      if (!mountedRef.current || live.sessionLocked || liveCursorRef.current.sessionLocked) {
        return false
      }
      const pending = inFlightCaptureRef.current
      if (!pending || settledRequestIds.has(binding.requestId)) return false
      if (
        !isMatchingCaptureBinding(
          pending,
          binding,
          live.sessionScopeKey,
          live.scopeEpoch,
          live.draftId,
        )
      ) {
        return false
      }

      recordSettledRequestId(pending.requestId)
      inFlightCaptureRef.current = null
      lastPendingRequestIdRef.current = null
      const nextMirror = patchMirrorSync({
        pendingNativeAction: null,
        recoveredFromLifecycle: false,
      })
      setPendingNativeAction(null)
      setRecoveredFromLifecycle(false)

      const mapped = mapMobileCaptureNativeError(code)
      navHandleRef.current?.resolveCaptureIntent(pending.intentId, live.sessionScopeKey, {
        status: 'failed',
        code: code ?? 'CAPTURE_FAILED',
      })
      navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
      setBannerNotice(null)
      setBannerError(mapped.message)
      announce(mapped.message)
      if (mapped.sessionFatal) {
        triggerSessionExpired(code === 'STALE_SESSION' ? 'STALE_SESSION' : 'SESSION_EXPIRED')
      }
      persistCaptureSnapshotSafe()
      return true
    },
    [announce, persistCaptureSnapshotSafe, triggerSessionExpired, patchMirrorSync],
  )

  // Unified save flow triggered by QuickNoteView, CapturePreview, or top status bar.
  const runSaveDraft = useCallback(
    async (
      explicitPayload?: CaptureSubmissionPayload,
      options?: { readonly throwOnFailure?: boolean | undefined },
    ) => {
      const throwOnFailure = options?.throwOnFailure === true
      const failOut = (code: string): void => {
        if (throwOnFailure) {
          throw { code }
        }
      }

      const live = mirrorRef.current
      if (!mountedRef.current || live.sessionLocked || liveCursorRef.current.sessionLocked) {
        failOut('SESSION_EXPIRED')
        return
      }
      if (live.recoveryBlockedReason !== null) {
        setBannerError(live.recoveryBlockedReason)
        failOut('INVALID_INPUT')
        return
      }
      if (opInFlightRef.current !== 'idle') {
        failOut('TEMPORARY_FAILURE')
        return
      }
      if (inFlightCaptureRef.current !== null) {
        setBannerError('当前仍在等待原生拍摄或选择返回，请先完成或取消该操作后再保存。')
        failOut('TEMPORARY_FAILURE')
        return
      }
      if (!live.draftPort) {
        setBannerError(NO_PORT_NOTICE)
        failOut('LOCAL_WRITE_FAILED')
        return
      }

      if (findForbiddenUnicode(live.title) !== null) {
        setBannerError('标题包含非法控制字符或孤立代理码元，原输入已保留，请修正后再保存。')
        failOut('INVALID_INPUT')
        return
      }
      const titleCodePoints = countCodePoints(live.title)
      if (titleCodePoints > MAX_QUICK_NOTE_TITLE_LENGTH) {
        setBannerError(
          `标题长度为 ${titleCodePoints} 个字符，超过上限 ${MAX_QUICK_NOTE_TITLE_LENGTH}，原输入已保留请缩短后再保存。`,
        )
        failOut('INVALID_INPUT')
        return
      }

      const combinedText = buildMobileCaptureDraftText(live.title, live.text)
      const payload: CaptureSubmissionPayload = explicitPayload
        ? { ...explicitPayload, text: combinedText }
        : buildSubmissionPayload(
            {
              text: combinedText,
              items: [...live.items],
            },
            live.limits,
          )

      const startedScope = live.sessionScopeKey
      const startedSessionEpoch = live.sessionEpoch
      const startedPortEpoch = live.portEpoch
      const startedDraftId = live.draftId
      const startedExpectedVersion = liveCursorRef.current.loadedBaseVersion
      const startedObservedVersion = liveCursorRef.current.committedVersion
      const startedEditSeq = editSeqRef.current
      const startedOpSeq = opSeqRef.current + 1
      opSeqRef.current = startedOpSeq

      const controller = new AbortController()
      abortControllerRef.current = controller
      opInFlightRef.current = 'hashing'
      patchMirrorSync({ operationPhase: 'hashing' })
      setOperationPhase('hashing')
      setBannerError(null)
      setBannerNotice(null)

      const isStillCurrent = (): boolean =>
        mountedRef.current &&
        activeScopeRef.current === startedScope &&
        activeSessionEpochRef.current === startedSessionEpoch &&
        activePortEpochRef.current === startedPortEpoch &&
        opSeqRef.current === startedOpSeq &&
        mirrorRef.current.draftId === startedDraftId &&
        !liveCursorRef.current.sessionLocked &&
        !controller.signal.aborted

      let failureCodeToThrow: string | null = null
      try {
        const built = await buildDraftInputFromPayload({
          draftId: startedDraftId,
          expectedVersion: startedExpectedVersion,
          payload,
          limits: live.limits,
          existingIdMap: idMapRef.current,
          signal: controller.signal,
          onProgress: (progress) => {
            if (isStillCurrent()) {
              callbacksRef.current.onHashingProgress?.(progress)
            }
          },
        })

        if (!isStillCurrent()) {
          failureCodeToThrow = 'TEMPORARY_FAILURE'
          return
        }

        if (!built.ok) {
          opInFlightRef.current = 'idle'
          patchMirrorSync({ operationPhase: 'idle' })
          setOperationPhase('idle')
          if (built.code === 'CANCELLED') {
            setBannerNotice(built.message)
            failureCodeToThrow = 'TEMPORARY_FAILURE'
          } else {
            setBannerError(built.message)
            failureCodeToThrow = built.code
          }
          return
        }

        // Preserve stable localFileId mapping for future retries of the same draft items.
        for (const [uiId, localFileId] of built.nextIdMap.entries()) {
          idMapRef.current.set(uiId, localFileId)
        }

        opInFlightRef.current = 'saving'
        patchMirrorSync({ operationPhase: 'saving' })
        setOperationPhase('saving')

        if (callbacksRef.current.onPrepareDraftFiles && built.preparedFiles.length > 0) {
          await raceWithAbort(
            Promise.resolve(
              callbacksRef.current.onPrepareDraftFiles(
                startedDraftId,
                built.preparedFiles,
                controller.signal,
              ),
            ),
            controller.signal,
          )
          if (!isStillCurrent()) {
            failureCodeToThrow = 'TEMPORARY_FAILURE'
            return
          }
        }

        // Forward save action ONCE right before invoking DraftPort.save
        emitForwardedAction({
          kind: 'save-draft',
          actionId: createUniqueToken('mc-save'),
          sessionScopeKey: startedScope,
          scopeEpoch: mirrorRef.current.scopeEpoch,
          draftId: startedDraftId,
          expectedVersion: startedExpectedVersion,
          fileCount: built.draftInput.files.length,
          externalCount: built.draftInput.external.length,
          hasText: built.draftInput.text.trim().length > 0,
        })

        const receipt = await raceWithAbort(
          live.draftPort.save(built.draftInput, controller.signal),
          controller.signal,
        )
        if (!isStillCurrent()) {
          failureCodeToThrow = 'TEMPORARY_FAILURE'
          return
        }

        // Strict receipt validation (matches A11 REQ-A11-01 & REQ-A11-02 invariants)
        if (!isValidDraftSnapshot(receipt) || receipt.draftId !== startedDraftId) {
          setBannerError('保存回执格式或草稿标识无效，未确认写入，当前输入与原件清单已保留。')
          failureCodeToThrow = 'LOCAL_WRITE_FAILED'
          return
        }

        if (
          receipt.state.state === 'failed' &&
          (receipt.state.code === 'SESSION_EXPIRED' || receipt.state.code === 'STALE_SESSION')
        ) {
          const fatalState: SaveState = Object.freeze({ ...receipt.state })
          liveCursorRef.current = {
            ...liveCursorRef.current,
            saveState: fatalState,
            sessionLocked: true,
          }
          patchMirrorSync({ saveState: fatalState, sessionLocked: true })
          setSaveState(fatalState)
          triggerSessionExpired()
          failureCodeToThrow = receipt.state.code
          return
        }

        if (receipt.state.state === 'conflict') {
          if (
            receipt.state.baseVersion !== startedExpectedVersion ||
            receipt.state.currentVersion <= startedExpectedVersion
          ) {
            setBannerError('版本冲突回执基线不一致，未确认生效，当前输入已保留。')
            failureCodeToThrow = 'LOCAL_WRITE_FAILED'
            return
          }
          const nextConflictState: SaveState = Object.freeze({ ...receipt.state })
          const nextCommitted = Math.max(
            liveCursorRef.current.committedVersion,
            receipt.state.currentVersion,
          )
          liveCursorRef.current = {
            ...liveCursorRef.current,
            committedVersion: nextCommitted,
            saveState: nextConflictState,
          }
          patchMirrorSync({
            committedVersion: nextCommitted,
            saveState: nextConflictState,
          })
          setCommittedVersion(nextCommitted)
          setSaveState(nextConflictState)
          setBannerError(
            `草稿存在版本冲突（本地基线 v${receipt.state.baseVersion}，最新 v${receipt.state.currentVersion}）；已保留本地输入，请查看差异处理。`,
          )
          callbacksRef.current.onDraftSnapshotAccepted?.(
            freezeCaptureSnapshot({
              ...receipt,
              state: { ...nextConflictState },
            }),
          )
          failureCodeToThrow = 'VERSION_CONFLICT'
          return
        }

        if (isVersionCommittingState(receipt.state)) {
          const liveCommittedNow = liveCursorRef.current.committedVersion
          if (
            receipt.version !== startedExpectedVersion + 1 ||
            receipt.version <= startedObservedVersion ||
            liveCommittedNow !== startedExpectedVersion
          ) {
            setBannerError(
              '保存回执版本号与预期基线不匹配（可能为过期或错版回执），已拒收并保留全部输入。',
            )
            failureCodeToThrow = 'LOCAL_WRITE_FAILED'
            return
          }
          const editedDuringSave = editSeqRef.current !== startedEditSeq
          if (receipt.state.state === 'failed') {
            // Committed locally (localCopy: true) but remote/sync failed: surface error honestly!
            const normalized = normalizeDraftError(receipt.state.code)
            const sanitizedState: SaveState = Object.freeze({
              state: 'failed',
              code: normalized.code,
              localCopy: true,
            })
            liveCursorRef.current = {
              ...liveCursorRef.current,
              loadedBaseVersion: receipt.version,
              committedVersion: receipt.version,
              dirtySinceCommit: editedDuringSave,
              saveState: sanitizedState,
            }
            const nextMirror = patchMirrorSync({
              loadedBaseVersion: receipt.version,
              committedVersion: receipt.version,
              dirtySinceCommit: editedDuringSave,
              saveState: sanitizedState,
            })
            navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
            setLoadedBaseVersion(receipt.version)
            setCommittedVersion(receipt.version)
            setSaveState(sanitizedState)
            setDirtySinceCommit(editedDuringSave)
            setBannerNotice(null)
            setBannerError(normalized.message)
            callbacksRef.current.onDraftSnapshotAccepted?.(
              freezeCaptureSnapshot({
                ...receipt,
                state: { ...sanitizedState },
              }),
            )
            failureCodeToThrow = normalized.code
            return
          }

          const acceptedState: SaveState = Object.freeze({ ...receipt.state })
          liveCursorRef.current = {
            ...liveCursorRef.current,
            loadedBaseVersion: receipt.version,
            committedVersion: receipt.version,
            dirtySinceCommit: editedDuringSave,
            saveState: acceptedState,
          }
          const nextMirror = patchMirrorSync({
            loadedBaseVersion: receipt.version,
            committedVersion: receipt.version,
            dirtySinceCommit: editedDuringSave,
            saveState: acceptedState,
          })
          navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
          setLoadedBaseVersion(receipt.version)
          setCommittedVersion(receipt.version)
          setSaveState(acceptedState)
          if (editedDuringSave) {
            setDirtySinceCommit(true)
            setBannerNotice(
              `已收到 v${receipt.version} 持久化回执，但保存期间产生的新输入尚未提交，请再次保存。`,
            )
            announce(`已写入 v${receipt.version}，仍有未保存的新修改。`)
          } else {
            setDirtySinceCommit(false)
            setBannerNotice(`草稿已按端口回执保存至 v${receipt.version}。`)
            announce(`草稿已保存至 v${receipt.version}。`)
          }
          callbacksRef.current.onDraftSnapshotAccepted?.(
            freezeCaptureSnapshot({
              ...receipt,
              state: { ...acceptedState },
            }),
          )
          return
        }

        // Non-committing failed receipt (localCopy: false) or unsaved
        if (receipt.state.state === 'failed') {
          const normalized = normalizeDraftError(receipt.state.code)
          const failedState: SaveState = Object.freeze({
            state: 'failed',
            code: normalized.code,
            localCopy: receipt.state.localCopy,
          })
          liveCursorRef.current = {
            ...liveCursorRef.current,
            saveState: failedState,
          }
          patchMirrorSync({ saveState: failedState })
          setSaveState(failedState)
          setBannerError(normalized.message)
          failureCodeToThrow = normalized.code
          return
        }

        setBannerError('保存回执状态无效，未确认写入，当前输入已保留。')
        failureCodeToThrow = 'LOCAL_WRITE_FAILED'
      } catch (error) {
        if (!isStillCurrent()) {
          failureCodeToThrow = 'TEMPORARY_FAILURE'
          return
        }
        const normalized = normalizeDraftError(error)
        if (normalized.cancelled) {
          setBannerNotice(normalized.message)
          failureCodeToThrow = 'TEMPORARY_FAILURE'
          return
        }
        if (normalized.sessionFatal) {
          const fatalState: SaveState = Object.freeze({
            state: 'failed',
            code: normalized.code,
            localCopy: liveCursorRef.current.committedVersion > 0,
          })
          liveCursorRef.current = {
            ...liveCursorRef.current,
            saveState: fatalState,
            sessionLocked: true,
          }
          patchMirrorSync({ saveState: fatalState, sessionLocked: true })
          setSaveState(fatalState)
          triggerSessionExpired()
          failureCodeToThrow = normalized.code
          return
        }
        if (normalized.code === 'VERSION_CONFLICT' && normalized.conflict) {
          if (
            normalized.conflict.baseVersion !== startedExpectedVersion ||
            normalized.conflict.currentVersion <= startedExpectedVersion
          ) {
            setBannerError('版本冲突错误基线不一致，未确认生效，当前输入已保留。')
            failureCodeToThrow = 'LOCAL_WRITE_FAILED'
            return
          }
          const conflictState: SaveState = Object.freeze({
            state: 'conflict',
            baseVersion: normalized.conflict.baseVersion,
            currentVersion: normalized.conflict.currentVersion,
          })
          const nextCommitted = Math.max(
            liveCursorRef.current.committedVersion,
            normalized.conflict.currentVersion,
          )
          liveCursorRef.current = {
            ...liveCursorRef.current,
            committedVersion: nextCommitted,
            saveState: conflictState,
          }
          patchMirrorSync({
            committedVersion: nextCommitted,
            saveState: conflictState,
          })
          setCommittedVersion(nextCommitted)
          setSaveState(conflictState)
          setBannerError(normalized.message)
          failureCodeToThrow = 'VERSION_CONFLICT'
          return
        }
        const hasLocalCopy =
          normalized.localCopyOverride !== undefined
            ? normalized.localCopyOverride && liveCursorRef.current.committedVersion > 0
            : liveCursorRef.current.committedVersion > 0
        const failedState: SaveState = Object.freeze({
          state: 'failed',
          code: normalized.code,
          localCopy: hasLocalCopy,
        })
        liveCursorRef.current = {
          ...liveCursorRef.current,
          saveState: failedState,
        }
        patchMirrorSync({ saveState: failedState })
        setSaveState(failedState)
        setBannerError(normalized.message)
        failureCodeToThrow = normalized.code
      } finally {
        if (
          mountedRef.current &&
          activeScopeRef.current === startedScope &&
          activeSessionEpochRef.current === startedSessionEpoch &&
          activePortEpochRef.current === startedPortEpoch &&
          opSeqRef.current === startedOpSeq
        ) {
          abortControllerRef.current = null
          opInFlightRef.current = 'idle'
          patchMirrorSync({ operationPhase: 'idle' })
          setOperationPhase('idle')
        }
      }

      if (failureCodeToThrow !== null) {
        failOut(failureCodeToThrow)
      }
    },
    [emitForwardedAction, announce, triggerSessionExpired, patchMirrorSync],
  )

  const handleRetryDraft = useCallback(async () => {
    const live = mirrorRef.current
    if (!mountedRef.current || live.sessionLocked || liveCursorRef.current.sessionLocked) return
    if (live.recoveryBlockedReason !== null) {
      setBannerError(live.recoveryBlockedReason)
      return
    }
    if (opInFlightRef.current !== 'idle') return
    if (!live.draftPort) {
      setBannerError(NO_PORT_NOTICE)
      return
    }
    // If never committed to local store yet (v0) or has new local edits, retry via save()!
    if (live.committedVersion === 0 || live.dirtySinceCommit) {
      await runSaveDraft()
      return
    }

    const startedScope = live.sessionScopeKey
    const startedPortEpoch = live.portEpoch
    const startedDraftId = live.draftId
    const targetVersion = live.committedVersion
    const startedOpSeq = opSeqRef.current + 1
    opSeqRef.current = startedOpSeq

    opInFlightRef.current = 'retrying'
    patchMirrorSync({ operationPhase: 'retrying' })
    setOperationPhase('retrying')
    setBannerError(null)
    setBannerNotice(null)

    try {
      emitForwardedAction({
        kind: 'retry-draft',
        actionId: createUniqueToken('mc-retry'),
        sessionScopeKey: startedScope,
        scopeEpoch: live.scopeEpoch,
        draftId: startedDraftId,
        version: targetVersion,
      })

      await live.draftPort.retry(startedDraftId, targetVersion)
      if (
        !mountedRef.current ||
        activeScopeRef.current !== startedScope ||
        activePortEpochRef.current !== startedPortEpoch ||
        opSeqRef.current !== startedOpSeq ||
        mirrorRef.current.sessionLocked
      ) {
        return
      }
      setBannerNotice(`已提交 v${targetVersion} 重试请求，等待端口回执。`)
      announce(`已提交 v${targetVersion} 重试请求。`)
    } catch (error) {
      if (
        !mountedRef.current ||
        activeScopeRef.current !== startedScope ||
        activePortEpochRef.current !== startedPortEpoch ||
        opSeqRef.current !== startedOpSeq ||
        mirrorRef.current.sessionLocked
      ) {
        return
      }
      const normalized = normalizeDraftError(error)
      if (normalized.sessionFatal) {
        triggerSessionExpired(
          normalized.code === 'STALE_SESSION' ? 'STALE_SESSION' : 'SESSION_EXPIRED',
        )
        return
      }
      // Never downgrade an already-synced state from a late retry failure (checked synchronously via liveCursorRef!)
      if (liveCursorRef.current.saveState.state !== 'synced') {
        const failedRetryState: SaveState = Object.freeze({
          state: 'failed',
          code: normalized.code,
          localCopy: liveCursorRef.current.committedVersion > 0,
        })
        liveCursorRef.current = {
          ...liveCursorRef.current,
          saveState: failedRetryState,
        }
        patchMirrorSync({ saveState: failedRetryState })
        setSaveState(failedRetryState)
      }
      setBannerError(normalized.message)
    } finally {
      if (
        mountedRef.current &&
        activeScopeRef.current === startedScope &&
        activePortEpochRef.current === startedPortEpoch &&
        opSeqRef.current === startedOpSeq
      ) {
        opInFlightRef.current = 'idle'
        patchMirrorSync({ operationPhase: 'idle' })
        setOperationPhase('idle')
      }
    }
  }, [runSaveDraft, emitForwardedAction, announce, triggerSessionExpired, patchMirrorSync])

  const handleCancelOperation = useCallback(async () => {
    const live = mirrorRef.current
    if (!mountedRef.current || live.sessionLocked || liveCursorRef.current.sessionLocked) return

    // 1. Cancel local in-flight hashing/saving via AbortController
    if (opInFlightRef.current === 'hashing' || opInFlightRef.current === 'saving') {
      opSeqRef.current += 1
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortError('User cancelled save'))
        abortControllerRef.current = null
      }
      opInFlightRef.current = 'idle'
      patchMirrorSync({ operationPhase: 'idle' })
      setOperationPhase('idle')
      setBannerNotice('已停止本次保存操作，所有文字、原件与选中项均完整保留。')
      announce('已停止本次保存操作，所有输入与原件已保留。')
      return
    }

    // 2. Only forward draftPort.cancel when status is actively syncing
    if (
      live.saveState.state !== 'syncing' ||
      live.committedVersion < 1 ||
      !live.draftPort ||
      opInFlightRef.current !== 'idle'
    ) {
      return
    }

    const startedScope = live.sessionScopeKey
    const startedPortEpoch = live.portEpoch
    const startedDraftId = live.draftId
    const targetVersion = live.committedVersion
    const startedOpSeq = opSeqRef.current + 1
    opSeqRef.current = startedOpSeq

    opInFlightRef.current = 'cancelling'
    patchMirrorSync({ operationPhase: 'cancelling' })
    setOperationPhase('cancelling')
    setBannerError(null)

    try {
      emitForwardedAction({
        kind: 'cancel-sync',
        actionId: createUniqueToken('mc-cancel'),
        sessionScopeKey: startedScope,
        scopeEpoch: live.scopeEpoch,
        draftId: startedDraftId,
        version: targetVersion,
      })

      await live.draftPort.cancel(startedDraftId, targetVersion)
      if (
        !mountedRef.current ||
        activeScopeRef.current !== startedScope ||
        activePortEpochRef.current !== startedPortEpoch ||
        opSeqRef.current !== startedOpSeq ||
        mirrorRef.current.sessionLocked
      ) {
        return
      }
      setBannerNotice('已请求停止本次同步发送，本机草稿与原件均完整保留。')
      announce('已请求停止本次同步发送，本机原件未删除。')
    } catch (error) {
      if (
        !mountedRef.current ||
        activeScopeRef.current !== startedScope ||
        activePortEpochRef.current !== startedPortEpoch ||
        opSeqRef.current !== startedOpSeq ||
        mirrorRef.current.sessionLocked
      ) {
        return
      }
      const normalized = normalizeDraftError(error)
      if (normalized.sessionFatal) {
        triggerSessionExpired(
          normalized.code === 'STALE_SESSION' ? 'STALE_SESSION' : 'SESSION_EXPIRED',
        )
        return
      }
      setBannerError(normalized.message)
    } finally {
      if (
        mountedRef.current &&
        activeScopeRef.current === startedScope &&
        activePortEpochRef.current === startedPortEpoch &&
        opSeqRef.current === startedOpSeq
      ) {
        opInFlightRef.current = 'idle'
        patchMirrorSync({ operationPhase: 'idle' })
        setOperationPhase('idle')
      }
    }
  }, [emitForwardedAction, announce, triggerSessionExpired, patchMirrorSync])

  const handleInspectConflict = useCallback(() => {
    const live = mirrorRef.current
    if (
      live.sessionLocked ||
      liveCursorRef.current.sessionLocked ||
      liveCursorRef.current.saveState.state !== 'conflict'
    ) {
      return
    }
    const conflictState = liveCursorRef.current.saveState
    emitForwardedAction({
      kind: 'inspect-conflict',
      actionId: createUniqueToken('mc-conflict'),
      sessionScopeKey: live.sessionScopeKey,
      scopeEpoch: live.scopeEpoch,
      draftId: live.draftId,
      version: liveCursorRef.current.committedVersion,
      baseVersion: conflictState.baseVersion,
      currentVersion: conflictState.currentVersion,
    })
    callbacksRef.current.onInspectConflict?.({
      draftId: live.draftId,
      version: liveCursorRef.current.committedVersion,
      state: { ...conflictState },
    })
  }, [emitForwardedAction])

  const resetToFreshDraft = useCallback(
    (options?: { readonly keepOnCaptureRoute?: boolean | undefined }) => {
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortError('Draft reset'))
        abortControllerRef.current = null
      }
      if (inFlightCaptureRef.current !== null) {
        recordSettledRequestId(inFlightCaptureRef.current.requestId)
        const oldIntentId = inFlightCaptureRef.current.intentId
        inFlightCaptureRef.current = null
        lastPendingRequestIdRef.current = null
        navHandleRef.current?.resolveCaptureIntent(oldIntentId, mirrorRef.current.sessionScopeKey, {
          status: 'cancelled',
        })
      }
      const prevPreserved = preservedRecoveryRef.current
      if (prevPreserved !== null) {
        if (prevPreserved.kind === 'incomplete-recovery' && prevPreserved.preservedPendingNativeAction) {
          recordSettledRequestId(prevPreserved.preservedPendingNativeAction.requestId)
          navHandleRef.current?.resolveCaptureIntent(
            prevPreserved.preservedPendingNativeAction.intentId,
            mirrorRef.current.sessionScopeKey,
            { status: 'cancelled' },
          )
        } else if (
          prevPreserved.kind === 'preserved-raw-snapshot' &&
          prevPreserved.snapshot.pendingNativeAction
        ) {
          recordSettledRequestId(prevPreserved.snapshot.pendingNativeAction.requestId)
        }
        navHandleRef.current?.dismissRecoveredIntent()
        lastPendingRequestIdRef.current = null
      }
      opSeqRef.current += 1
      opInFlightRef.current = 'idle'
      idMapRef.current.clear()
      editSeqRef.current = 0
      const nextDraftId = createDraftId()
      const nextScopeEpoch = mirrorRef.current.scopeEpoch + 1
      activeScopeEpochRef.current = nextScopeEpoch
      lastCommittedScopeEpochRef.current = nextScopeEpoch
      preservedRecoveryRef.current = null
      liveCursorRef.current = {
        draftId: nextDraftId,
        loadedBaseVersion: 0,
        committedVersion: 0,
        dirtySinceCommit: false,
        saveState: UNSAVED_STATE,
        sessionLocked: liveCursorRef.current.sessionLocked,
      }
      patchMirrorSync({
        scopeEpoch: nextScopeEpoch,
        draftId: nextDraftId,
        title: '',
        text: '',
        items: [],
        selectedItemId: null,
        loadedBaseVersion: 0,
        committedVersion: 0,
        dirtySinceCommit: false,
        saveState: UNSAVED_STATE,
        operationPhase: 'idle',
        recoveryBlockedReason: null,
        pendingNativeAction: null,
        recoveredFromLifecycle: false,
      })
      setScopeEpoch(nextScopeEpoch)
      setDraftId(nextDraftId)
      setTitle('')
      setText('')
      setItems([])
      setSelectedItemId(null)
      setLoadedBaseVersion(0)
      setCommittedVersion(0)
      setDirtySinceCommit(false)
      setSaveState(UNSAVED_STATE)
      setOperationPhase('idle')
      setRecoveryBlockedReason(null)
      setPreservedRecovery(null)
      setPendingNativeAction(null)
      setRecoveredFromLifecycle(false)
      setBannerError(null)
      setBannerNotice(null)
      try {
        callbacksRef.current.captureSnapshotStore?.clear()
      } catch {
        // Ignore store clear errors
      }

      // Keep N08's mobile-quick-capture route entry synchronized with nextDraftId
      // so native captures on Draft 2+ match targetRoute.draftId cleanly.
      const nav = navHandleRef.current
      if (nav) {
        const navState = nav.getState()
        const hasCapture = navState.routeStack.some((r) => r.id === CAPTURE_ROUTE_ID)
        if (hasCapture) {
          nav.setRouteDirty(CAPTURE_ROUTE_ID, false)
          if (options?.keepOnCaptureRoute !== false) {
            nav.requestNavigate(ROOT_ROUTE)
            nav.pushRoute(buildCaptureRoute(nextDraftId, false))
          }
        }
      }
      // Clear stale nav snapshot for the current session so an unmount without another pause()
      // never resurrects the discarded draft's routeStack on next mount.
      const navStore = callbacksRef.current.navSnapshotStore
      if (navStore !== undefined) {
        try {
          const existingNav = navStore.load()
          const parsedNav = parseLifecycleSnapshot(existingNav)
          if (parsedNav.ok && parsedNav.snapshot.sessionKey === mirrorRef.current.sessionScopeKey) {
            navStore.clear()
          }
        } catch {
          // Ignore nav snapshot store clear errors
        }
      }
    },
    [patchMirrorSync],
  )

  const handleQuickNoteDiscard = useCallback(() => {
    if (opInFlightRef.current !== 'idle') return
    // QuickNoteView.handleConfirmDiscard synchronously calls onDiscard then onCancel.
    // Reset draft and clear dirty here; leave the single pop of CAPTURE_ROUTE_ID to handleQuickNoteCancelClean!
    resetToFreshDraft({ keepOnCaptureRoute: false })
  }, [resetToFreshDraft])

  const handleQuickNoteCancelClean = useCallback(() => {
    const nav = navHandleRef.current
    if (!nav) return
    const navState = nav.getState()
    const top = navState.routeStack[navState.routeStack.length - 1]
    if (top?.id === CAPTURE_ROUTE_ID) {
      nav.handleBack()
    }
  }, [])

  const handleCapturePreviewCancel = useCallback(() => {
    const nav = navHandleRef.current
    if (!nav) return
    const navState = nav.getState()
    const top = navState.routeStack[navState.routeStack.length - 1]
    if (top?.id === CAPTURE_ROUTE_ID) {
      nav.handleBack()
    }
  }, [])

  const handleNavDiscardConfirmed = useCallback(
    (route: MobileRouteEntry) => {
      if (route.id === CAPTURE_ROUTE_ID) {
        resetToFreshDraft({ keepOnCaptureRoute: false })
      }
    },
    [resetToFreshDraft],
  )

  const handleNavCaptureIntentCancelled = useCallback(
    (intentId: string) => {
      const pending = inFlightCaptureRef.current
      if (pending && pending.intentId === intentId) {
        recordSettledRequestId(pending.requestId)
        inFlightCaptureRef.current = null
        lastPendingRequestIdRef.current = null
        const nextMirror = patchMirrorSync({
          pendingNativeAction: null,
          recoveredFromLifecycle: false,
        })
        navHandleRef.current?.setRouteDirty(CAPTURE_ROUTE_ID, nextMirror.isDraftDirty)
        setPendingNativeAction(null)
        setRecoveredFromLifecycle(false)
        setBannerNotice('已取消挂起的采集等待，原有文字、原件与选中项均完整保留。')
        announce('已取消挂起的采集等待，原有输入与选中项已保留。')
        persistCaptureSnapshotSafe()
        return
      }
      const preserved = preservedRecoveryRef.current
      if (
        preserved?.kind === 'incomplete-recovery' &&
        preserved.preservedPendingNativeAction?.intentId === intentId
      ) {
        recordSettledRequestId(preserved.preservedPendingNativeAction.requestId)
        lastPendingRequestIdRef.current = null
        const nextPreserved: PreservedRecoveryMeta = {
          ...preserved,
          preservedPendingNativeAction: null,
        }
        preservedRecoveryRef.current = nextPreserved
        setPreservedRecovery(nextPreserved)
        persistCaptureSnapshotSafe()
      }
    },
    [announce, persistCaptureSnapshotSafe, patchMirrorSync],
  )

  const handleNavRootExit = useCallback(
    (route: MobileRouteEntry) => {
      emitForwardedAction({
        kind: 'exit-root',
        actionId: createUniqueToken('mc-exit'),
        sessionScopeKey: mirrorRef.current.sessionScopeKey,
        route,
      })
      callbacksRef.current.onRootExit?.(route)
    },
    [emitForwardedAction],
  )

  const buildPublicStateSnapshot = useCallback((): MobileCaptureStateSnapshot => {
    const m = mirrorRef.current
    let managedItemCount = 0
    let externalItemCount = 0
    for (const item of m.items) {
      if (item.kind === 'file') managedItemCount += 1
      else externalItemCount += 1
    }
    return freezeCaptureSnapshot({
      sessionScopeKey: m.sessionScopeKey,
      activeRouteKind: m.activeRouteKind,
      activePanel: m.activePanel,
      selectedItemId: m.selectedItemId,
      draftId: m.draftId,
      title: m.title,
      text: m.text,
      itemIds: m.items.map((item) => item.id),
      managedItemCount,
      externalItemCount,
      totalItemCount: m.items.length,
      loadedBaseVersion: m.loadedBaseVersion,
      committedVersion: m.committedVersion,
      dirtySinceCommit: m.dirtySinceCommit,
      isDraftDirty: m.isDraftDirty,
      hasStaleBaseline: m.hasStaleBaseline,
      saveState: { ...m.saveState },
      operationPhase: m.operationPhase,
      sessionLocked: m.sessionLocked,
      pendingNativeAction: m.pendingNativeAction ? { ...m.pendingNativeAction } : null,
      recoveredFromLifecycle: m.recoveredFromLifecycle,
    })
  }, [])

  const buildImperativeHandle = useCallback((): MobileCaptureHandle => {
    const handleScope = sessionScopeKey
    const handleSessionEpoch = effectiveSessionEpoch
    const isActive = (): boolean =>
      mountedRef.current &&
      activeScopeRef.current === handleScope &&
      activeSessionEpochRef.current === handleSessionEpoch

    const rememberBackEventId = (id: string): void => {
      const set = handledBackEventIdsRef.current
      if (set.size >= 256) {
        const oldest = set.values().next().value
        if (oldest !== undefined) set.delete(oldest)
      }
      set.add(id)
    }

    const fallbackState = (): MobileCaptureStateSnapshot =>
      freezeCaptureSnapshot({
        sessionScopeKey: handleScope,
        activeRouteKind: 'workbench',
        activePanel: 'note',
        selectedItemId: null,
        draftId: '',
        title: '',
        text: '',
        itemIds: [],
        managedItemCount: 0,
        externalItemCount: 0,
        totalItemCount: 0,
        loadedBaseVersion: 0,
        committedVersion: 0,
        dirtySinceCommit: false,
        isDraftDirty: false,
        hasStaleBaseline: false,
        saveState: UNSAVED_STATE,
        operationPhase: 'idle',
        sessionLocked: false,
        pendingNativeAction: null,
        recoveredFromLifecycle: false,
      })

    return {
      getState: () => (isActive() ? buildPublicStateSnapshot() : fallbackState()),
      openQuickCapture: (panel) => {
        if (!isActive()) return
        openQuickCaptureRoute(panel)
      },
      selectPanel: (panel) => {
        if (!isActive()) return
        handleSelectPanel(panel)
      },
      selectItem: (itemId) => {
        if (!isActive()) return
        handleSelectItem(itemId)
      },
      handleBack: (eventId): BackHandlingEffect => {
        if (!isActive() || !navHandleRef.current) return { kind: 'ignored-stale' }
        const normalizedEventId =
          typeof eventId === 'string' && eventId.trim().length > 0 ? eventId : undefined
        if (
          normalizedEventId !== undefined &&
          handledBackEventIdsRef.current.has(normalizedEventId)
        ) {
          return { kind: 'ignored-duplicate', eventId: normalizedEventId }
        }
        // Close QuickNoteView's own leave-confirmation dialog first so hardware Back never stacks two dialogs.
        // Track dismissedNoteDialogElRef so a second distinct eventId in the same act() falls through cleanly,
        // and block dismissal while mutating!
        const openNoteDialog = notePanelRef.current?.querySelector('dialog[open]') ?? null
        if (openNoteDialog === null) {
          dismissedNoteDialogElRef.current = null
        } else if (openNoteDialog !== dismissedNoteDialogElRef.current) {
          if (normalizedEventId !== undefined) {
            rememberBackEventId(normalizedEventId)
          }
          if (opInFlightRef.current !== 'idle') {
            const blockedEffect: BackHandlingEffect = {
              kind: 'close-overlay',
              overlayId: 'quick-note-leave-dialog',
              blocked: true,
            }
            callbacksRef.current.onBackEffect?.(blockedEffect)
            return blockedEffect
          }
          dismissedNoteDialogElRef.current = openNoteDialog
          const cancelled = new Event('cancel', { cancelable: true })
          openNoteDialog.dispatchEvent(cancelled)
          const closedEffect: BackHandlingEffect = {
            kind: 'close-overlay',
            overlayId: 'quick-note-leave-dialog',
            blocked: false,
          }
          callbacksRef.current.onBackEffect?.(closedEffect)
          return closedEffect
        }
        const effect = navHandleRef.current.handleBack(eventId)
        if (normalizedEventId !== undefined && effect.kind !== 'ignored-stale') {
          rememberBackEventId(normalizedEventId)
        }
        const nextTop = navHandleRef.current.getState().routeStack.slice(-1)[0]
        if (nextTop) {
          patchMirrorSync({ activeRouteKind: nextTop.kind })
        }
        return effect
      },
      pause: (pausedAt, eventId): LifecycleEffect => {
        if (!isActive() || !navHandleRef.current) return { kind: 'none' }
        const navEffect = navHandleRef.current.pause(pausedAt, eventId)
        if (navEffect.kind === 'paused') {
          persistCaptureSnapshotSafe(undefined, pausedAt)
        }
        return navEffect
      },
      resume: (eventId): LifecycleEffect => {
        if (!isActive() || !navHandleRef.current) return { kind: 'none' }
        return navHandleRef.current.resume(eventId)
      },
      restoreSnapshot: (rawNavSnapshot, rawCaptureSnapshot): LifecycleEffect => {
        if (!isActive() || !navHandleRef.current) return { kind: 'none' }
        const rejectRestore = (
          reason: Extract<LifecycleEffect, { kind: 'rejected-snapshot' }>['reason'],
        ): LifecycleEffect => {
          const effect: LifecycleEffect = Object.freeze({ kind: 'rejected-snapshot', reason })
          try {
            callbacksRef.current.onLifecycleEffect?.(effect)
          } catch {
            // Isolate observer throw
          }
          return effect
        }

        const live = mirrorRef.current
        if (
          live.sessionLocked ||
          liveCursorRef.current.sessionLocked ||
          live.recoveryBlockedReason !== null ||
          opInFlightRef.current !== 'idle' ||
          inFlightCaptureRef.current !== null ||
          live.isDraftDirty
        ) {
          return rejectRestore('active_state_protected')
        }

        // Validate capture snapshot, nav/capture draftId alignment, version monotonicity,
        // bidirectional managed-file/external identity verification, and truncation completeness
        // BEFORE mutating N08 navigation state!
        let parsedCapture: MobileCaptureSnapshot | null = null
        let matchedLiveFiles: CaptureItem[] = []
        let restoredExternal: CaptureItem[] = []
        const parsedNavPrecheck = parseLifecycleSnapshot(rawNavSnapshot)
        if (rawCaptureSnapshot !== undefined && rawCaptureSnapshot !== null) {
          const parsed = parseMobileCaptureSnapshot(rawCaptureSnapshot, live.sessionScopeKey)
          if (!parsed.ok) {
            return rejectRestore(parsed.reason)
          }
          const snap = parsed.snapshot
          parsedCapture = snap
          restoredExternal = deserializeExternalCaptureItems(snap.externalItems)

          if (parsedNavPrecheck.ok) {
            const navCaptureRoute = parsedNavPrecheck.snapshot.routeStack.find(
              (r) => r.id === CAPTURE_ROUTE_ID,
            )
            if (
              navCaptureRoute?.draftId !== undefined &&
              navCaptureRoute.draftId !== snap.draftId
            ) {
              return rejectRestore('corrupted')
            }
          }

          const liveInspection = inspectHostDraftItems(live.items)
          if (liveInspection.hasAnyCollision) {
            return rejectRestore('active_state_protected')
          }
          const liveFiles = liveInspection.uniqueFiles
          const liveExternals = liveInspection.uniqueExternals
          const liveFileById = new Map<string, CaptureItem>(
            liveFiles.map((file) => [file.id, file]),
          )
          const snapExternalIdSet = new Set(snap.externalItems.map((entry) => entry.id))
          const sameDraft = live.draftId === snap.draftId

          if (sameDraft) {
            // Never downgrade committedVersion or loadedBaseVersion on the same draft!
            const liveCommitted = Math.max(
              live.committedVersion,
              liveCursorRef.current.committedVersion,
            )
            const liveBase = Math.max(
              live.loadedBaseVersion,
              liveCursorRef.current.loadedBaseVersion,
            )
            if (
              snap.committedVersion < liveCommitted ||
              snap.loadedBaseVersion < liveBase
            ) {
              return rejectRestore('active_state_protected')
            }
            // Prevent same-version clean status regression (synced -> non-synced, partial -> local/unsaved)
            const liveState = liveCursorRef.current.saveState
            if (
              snap.committedVersion === liveCommitted &&
              !snap.dirtySinceCommit &&
              ((liveState.state === 'synced' && snap.saveState.state !== 'synced') ||
                (liveState.state === 'partial' &&
                  (snap.saveState.state === 'local' || snap.saveState.state === 'unsaved')))
            ) {
              return rejectRestore('active_state_protected')
            }
            // Reject cross-kind ID collision between snapshot externals and live managed files
            if (liveFiles.some((file) => snapExternalIdSet.has(file.id))) {
              return rejectRestore('active_state_protected')
            }
          }

          if (snap.externalItemsTruncated === true) {
            const liveExternal = sameDraft ? liveExternals : []
            const exactCountMatches =
              snap.totalExternalCount !== undefined &&
              liveExternal.length === snap.totalExternalCount
            const liveById = new Map(liveExternal.map((item) => [item.id, item]))
            const allSnapshotExternalsPresent = snap.externalItems.every((entry) => {
              const match = liveById.get(entry.id)
              return match !== undefined && externalMatchesSerialized(match, entry)
            })
            if (exactCountMatches && allSnapshotExternalsPresent) {
              restoredExternal = [...liveExternal]
            } else {
              return rejectRestore('active_state_protected')
            }
          } else if (
            sameDraft &&
            !snap.dirtySinceCommit &&
            snap.committedVersion ===
              Math.max(live.committedVersion, liveCursorRef.current.committedVersion)
          ) {
            // On clean same-version snapshot, do not silently drop or alter existing committed externals
            const snapExtById = new Map(snap.externalItems.map((entry) => [entry.id, entry]))
            const droppedOrAlteredCommittedExternal = liveExternals.some((ext) => {
              const match = snapExtById.get(ext.id)
              return match === undefined || !externalMatchesSerialized(ext, match)
            })
            if (droppedOrAlteredCommittedExternal) {
              return rejectRestore('active_state_protected')
            }
          }

          // Bidirectional managed-file verification:
          // - Forward: every managedFileId in snap must exist in live (same draft).
          // - Reverse: on same draft, every live managed file must be accounted for in snap (never silently drop [a,b] -> [a] or [a,b] -> []!).
          if (snap.managedFileIds !== undefined && snap.managedFileIds.length > 0) {
            if (!sameDraft) {
              return rejectRestore('active_state_protected')
            }
            if (snap.managedFileIds.length !== liveFiles.length) {
              return rejectRestore('active_state_protected')
            }
            for (const reqId of snap.managedFileIds) {
              const found = liveFileById.get(reqId)
              if (!found) {
                return rejectRestore('active_state_protected')
              }
              matchedLiveFiles.push(found)
            }
          } else if (snap.managedFileIds !== undefined) {
            // Explicit empty managedFileIds: [] — must not drop existing live files on same draft
            if (sameDraft && liveFiles.length > 0) {
              return rejectRestore('active_state_protected')
            }
          } else if (sameDraft && liveFiles.length > 0) {
            // Legacy snapshot without managedFileIds OR modern 0-file snapshot:
            // require exact 1-to-1 match between non-external itemOrder entries and liveFiles.
            const orderFileIds = (snap.itemOrder ?? []).filter((id) => !snapExternalIdSet.has(id))
            if (
              orderFileIds.length === liveFiles.length &&
              orderFileIds.every((id) => liveFileById.has(id))
            ) {
              matchedLiveFiles = [...liveFiles]
            } else {
              return rejectRestore('active_state_protected')
            }
          }
        } else if (parsedNavPrecheck.ok) {
          // Nav-only restoreSnapshot: ensure nav capture route draftId does not conflict with live draftId
          const navCaptureRoute = parsedNavPrecheck.snapshot.routeStack.find(
            (r) => r.id === CAPTURE_ROUTE_ID,
          )
          if (navCaptureRoute?.draftId !== undefined && navCaptureRoute.draftId !== live.draftId) {
            return rejectRestore('active_state_protected')
          }
        }

        const navEffect = navHandleRef.current.restoreSnapshot(rawNavSnapshot)
        if (navEffect.kind !== 'restored-snapshot') {
          return navEffect
        }

        const restoredTopKind =
          navHandleRef.current?.getState().routeStack.slice(-1)[0]?.kind ?? live.activeRouteKind

        if (parsedCapture === null) {
          patchMirrorSync({ activeRouteKind: restoredTopKind })
          setActiveRouteKind(restoredTopKind)
          return navEffect
        }

        if (parsedCapture !== null) {
          const snap = parsedCapture
          const restoredExternalOnly = restoredExternal.filter(
            (item): item is Extract<CaptureItem, { kind: 'external' }> => item.kind === 'external',
          )
          const restoredItems = mergeRestoredCaptureItems(
            matchedLiveFiles,
            restoredExternalOnly,
            snap.itemOrder,
          )
          const validSelection =
            snap.selectedItemId !== null &&
            restoredItems.some((item) => item.id === snap.selectedItemId)
              ? snap.selectedItemId
              : restoredItems[0]?.id ?? null

          if (live.draftId !== snap.draftId) {
            idMapRef.current.clear()
          }
          editSeqRef.current = 0
          preservedRecoveryRef.current = null
          const restoredSaveState: SaveState = Object.freeze({ ...snap.saveState })
          const restoredSessionLocked =
            restoredSaveState.state === 'failed' &&
            (restoredSaveState.code === 'SESSION_EXPIRED' ||
              restoredSaveState.code === 'STALE_SESSION')
          liveCursorRef.current = {
            draftId: snap.draftId,
            loadedBaseVersion: snap.loadedBaseVersion,
            committedVersion: snap.committedVersion,
            dirtySinceCommit: snap.dirtySinceCommit,
            saveState: restoredSaveState,
            sessionLocked: liveCursorRef.current.sessionLocked || restoredSessionLocked,
          }

          let nextRestoredAction: MobileCaptureNativeAction | null = null
          let nextScopeEpoch = live.scopeEpoch
          if (
            !restoredSessionLocked &&
            snap.pendingNativeAction !== null &&
            !settledRequestIds.has(snap.pendingNativeAction.requestId) &&
            navEffect.restoredIntent !== null &&
            navEffect.restoredIntent.intentId === snap.pendingNativeAction.intentId
          ) {
            nextRestoredAction = Object.freeze({ ...snap.pendingNativeAction })
            nextScopeEpoch = Math.max(live.scopeEpoch, nextRestoredAction.scopeEpoch)
            activeScopeEpochRef.current = nextScopeEpoch
            lastCommittedScopeEpochRef.current = nextScopeEpoch
            requestSeqRef.current = Math.max(requestSeqRef.current, nextRestoredAction.requestSeq)
            inFlightCaptureRef.current = nextRestoredAction
            lastPendingRequestIdRef.current = nextRestoredAction.requestId
            setScopeEpoch(nextScopeEpoch)
            setPendingNativeAction(nextRestoredAction)
          } else {
            inFlightCaptureRef.current = null
            lastPendingRequestIdRef.current = null
            setPendingNativeAction(null)
          }

          patchMirrorSync({
            scopeEpoch: nextScopeEpoch,
            activeRouteKind: restoredTopKind,
            draftId: snap.draftId,
            title: snap.title,
            text: snap.text,
            activePanel: snap.activePanel,
            selectedItemId: validSelection,
            items: restoredItems,
            loadedBaseVersion: snap.loadedBaseVersion,
            committedVersion: snap.committedVersion,
            dirtySinceCommit: snap.dirtySinceCommit,
            saveState: restoredSaveState,
            sessionLocked: liveCursorRef.current.sessionLocked,
            recoveryBlockedReason: null,
            recoveredFromLifecycle: true,
            pendingNativeAction: nextRestoredAction,
          })
          setActiveRouteKind(restoredTopKind)
          setDraftId(snap.draftId)
          setTitle(snap.title)
          setText(snap.text)
          setActivePanel(snap.activePanel)
          setSelectedItemId(validSelection)
          setItems(restoredItems)
          setLoadedBaseVersion(snap.loadedBaseVersion)
          setCommittedVersion(snap.committedVersion)
          setDirtySinceCommit(snap.dirtySinceCommit)
          setSaveState(restoredSaveState)
          if (restoredSessionLocked) {
            setSessionLocked(true)
            setBannerError(
              '当前账号会话已失效或已切换，已暂停采集与写入并保留全部输入，请重新验证原账号。',
            )
            setBannerNotice(null)
          } else {
            setBannerError(null)
            setBannerNotice('已从页面旋转或中断恢复先前的快记输入与选中项。')
          }
          setRecoveryBlockedReason(null)
          setPreservedRecovery(null)
          setRecoveredFromLifecycle(true)
        }
        return navEffect
      },
      completeNativeCapture: (binding, files) =>
        isActive() ? completeNativeCaptureInternal(binding, files) : false,
      cancelNativeCapture: (binding) =>
        isActive() ? cancelNativeCaptureInternal(binding) : false,
      failNativeCapture: (binding, code) =>
        isActive() ? failNativeCaptureInternal(binding, code) : false,
      setKeyboardOpen: (open) => {
        if (!isActive()) return
        navHandleRef.current?.setKeyboardOpen(open)
      },
      startNewDraft: () => {
        if (!isActive()) return
        resetToFreshDraft()
      },
    }
  }, [
    sessionScopeKey,
    effectiveSessionEpoch,
    buildPublicStateSnapshot,
    openQuickCaptureRoute,
    handleSelectPanel,
    handleSelectItem,
    persistCaptureSnapshotSafe,
    completeNativeCaptureInternal,
    cancelNativeCaptureInternal,
    failNativeCaptureInternal,
    resetToFreshDraft,
    patchMirrorSync,
  ])

  useImperativeHandle(controllerRef, buildImperativeHandle, [buildImperativeHandle])
  useImperativeHandle(ref, buildImperativeHandle, [buildImperativeHandle])

  const captureDraftForPreview = useMemo<CaptureDraftState>(
    () => ({
      text: effectiveText,
      items: effectiveItems,
    }),
    [effectiveText, effectiveItems],
  )

  const quickNoteValue = useMemo<QuickNoteValue>(
    () => ({
      title: effectiveTitle,
      text: effectiveText,
    }),
    [effectiveTitle, effectiveText],
  )

  const isMutating = effectiveOperationPhase !== 'idle'
  const isNativePending = effectivePendingNativeAction !== null
  const controlsDisabled =
    effectiveSessionLocked || isMutating || effectiveRecoveryBlockedReason !== null

  const saveDetail = useMemo(() => {
    if (effectiveOperationPhase === 'hashing') return '正在本地计算原件指纹（未发起上传）…'
    if (effectiveOperationPhase === 'saving') return '正在等待草稿端口持久回执…'
    if (effectiveOperationPhase === 'retrying') return '正在提交重试请求…'
    if (effectiveOperationPhase === 'cancelling') return '正在停止本次同步发送…'
    if (effectiveCommittedVersion > 0) {
      return `草稿 ${formatShortDraftId(effectiveDraftId)} · v${effectiveCommittedVersion}`
    }
    return `新草稿 ${formatShortDraftId(effectiveDraftId)}`
  }, [effectiveOperationPhase, effectiveCommittedVersion, effectiveDraftId])

  const cameraUnavailable = cameraPermission !== 'available'
  // DeviceNotebook already provides the draft list and storage context.
  const filesButton = useRef<HTMLButtonElement>(null)
  const enteredCapture = useRef(false)
  const embedded = Boolean(props.initialDraftId && onRootExit && !startOnWorkbench)

  const gallery = useRef<GalleryHandle>(null)
  const galleryScope = embedded && props.notebook && !effectiveSessionLocked && !effectiveRecoveryBlockedReason
    ? JSON.stringify([sessionScopeKey, effectiveDraftId]) : null
  const photoUrls = usePhotoUrls(effectiveItems, limits, galleryScope)

  const handlePanelTabKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (
        event.key !== 'ArrowLeft' &&
        event.key !== 'ArrowRight' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return
      }
      event.preventDefault()
      const nextPanel: MobileCapturePanel =
        event.key === 'Home'
          ? 'note'
          : event.key === 'End'
            ? 'attachments'
            : mirrorRef.current.activePanel === 'note'
              ? 'attachments'
              : 'note'
      handleSelectPanel(nextPanel)
      if (nextPanel === 'note') {
        noteTabRef.current?.focus()
      } else {
        attachmentsTabRef.current?.focus()
      }
    },
    [handleSelectPanel],
  )

  const syncRefsNode = (
    <SyncMobileCaptureRefs
      sessionScopeKey={sessionScopeKey}
      sessionEpoch={effectiveSessionEpoch}
      scopeEpoch={effectiveScopeEpoch}
      portEpoch={effectivePortEpoch}
      mirror={mirror}
      preservedRecovery={effectivePreservedRecovery}
      callbacks={callbacks}
      mountedRef={mountedRef}
      lastPendingRequestIdRef={lastPendingRequestIdRef}
      lastCommittedCaptureStoreRef={lastCommittedCaptureStoreRef}
      lastCommittedNavStoreRef={lastCommittedNavStoreRef}
      activeScopeRef={activeScopeRef}
      lastCommittedScopeRef={lastCommittedScopeRef}
      activeSessionEpochRef={activeSessionEpochRef}
      lastCommittedSessionEpochRef={lastCommittedSessionEpochRef}
      activeScopeEpochRef={activeScopeEpochRef}
      lastCommittedScopeEpochRef={lastCommittedScopeEpochRef}
      activePortEpochRef={activePortEpochRef}
      lastCommittedPortEpochRef={lastCommittedPortEpochRef}
      mirrorRef={mirrorRef}
      preservedRecoveryRef={preservedRecoveryRef}
      liveCursorRef={liveCursorRef}
      callbacksRef={callbacksRef}
      inFlightCaptureRef={inFlightCaptureRef}
      opInFlightRef={opInFlightRef}
      opSeqRef={opSeqRef}
      editSeqRef={editSeqRef}
      requestSeqRef={requestSeqRef}
      abortControllerRef={abortControllerRef}
      idMapRef={idMapRef}
      handledBackEventIdsRef={handledBackEventIdsRef}
      dismissedNoteDialogElRef={dismissedNoteDialogElRef}
      sessionExpiredNotifiedRef={sessionExpiredNotifiedRef}
    />
  )

  if (session === null) {
    return (
      <>
        {syncRefsNode}
        <section
          className={styles.pageContainer}
          aria-label="手机快记录入"
          data-mobile-capture-signed-out="true"
        >
          <div className={styles.signedOutCard}>
            <h2 className={styles.workbenchHeading}>请先登录私有空间账号</h2>
            <p className={styles.workbenchSubtitle}>
              未登录状态下不会开启本地草稿写入或原生采集转发，请通过宿主登录入口认证后再继续录入。
            </p>
          </div>
        </section>
      </>
    )
  }

  return (
    <>
      {syncRefsNode}

      <MobileNavigationShell
        sessionKey={sessionScopeKey}
        initialRoot={ROOT_ROUTE}
        showTopBar={!embedded}
        initialSnapshot={initialNavSnapshot}
        snapshotStore={navSnapshotStore}
        clearSnapshotOnSessionChange={false}
        safeAreaInsets={safeAreaInsets}
        keyboardInsetOverride={keyboardInsetOverride}
        busy={isMutating}
        controllerRef={navHandleRef}
        onBackEffect={onBackEffect}
        onRootExit={handleNavRootExit}
        onDiscardConfirmed={handleNavDiscardConfirmed}
        onLifecycleEffect={onLifecycleEffect}
        onCaptureIntentCancelled={handleNavCaptureIntentCancelled}
        onStateChange={(navState) => {
          const top = navState.routeStack[navState.routeStack.length - 1]
          if (top) {
            patchMirrorSync({ activeRouteKind: top.kind })
            setActiveRouteKind(top.kind)
            if (props.notebook && embedded) {
              if (top.id === CAPTURE_ROUTE_ID) enteredCapture.current = true
              else if (enteredCapture.current && top.kind === 'workbench') {
                enteredCapture.current = false
                onRootExit?.(top)
              }
            }
          }
        }}
      >
        {(navCtx: MobileNavigationRenderContext) => {
          const onWorkbench = navCtx.activeRoute.kind === 'workbench'

          if (onWorkbench) {
            return (
              <div
                className={styles.pageContainer}
                data-mobile-capture-view="workbench"
                data-mobile-capture-draft-id={effectiveDraftId}
              >
                <div className={styles.workbenchCard}>
                  <h2 className={styles.workbenchHeading}>手机快记入口</h2>
                  <p className={styles.workbenchSubtitle}>
                    先记一句，或添加照片和文件。完成后请保存草稿。
                  </p>

                  {effectiveBannerError ? (
                    <div
                      className={styles.bannerAlert}
                      role="alert"
                      data-testid="mobile-capture-error-banner"
                    >
                      <div className={styles.bannerRow}>
                        <p className={styles.bannerText}>{effectiveBannerError}</p>
                        {effectiveRecoveryBlockedReason !== null && !effectiveSessionLocked ? (
                          <button
                            type="button"
                            className={styles.actionBtn}
                            data-testid="mobile-capture-reset-blocked-btn"
                            onClick={() => resetToFreshDraft({ keepOnCaptureRoute: true })}
                          >
                            新建空白草稿
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {effectiveBannerNotice ? (
                    <div
                      className={styles.bannerInfo}
                      role="status"
                      data-testid="mobile-capture-notice-banner"
                    >
                      <p className={styles.bannerText}>{effectiveBannerNotice}</p>
                    </div>
                  ) : null}

                  {isDraftDirty ? (
                    <div className={styles.resumeCard} data-testid="mobile-capture-resume-card">
                      <p className={styles.resumeMeta}>
                        存在未提交草稿（{formatShortDraftId(effectiveDraftId)}）：正文{' '}
                        {effectiveText.trim().length > 0 ? '已填写' : '未填写'}，附件{' '}
                        {effectiveItems.length} 项。
                      </p>
                      <button
                        type="button"
                        className={`${styles.entryButton} ${styles.entryButtonPrimary}`}
                        onClick={() => openQuickCaptureRoute()}
                      >
                        继续编辑草稿
                      </button>
                    </div>
                  ) : null}

                  <div className={styles.entryGrid}>
                    <button
                      type="button"
                      className={`${styles.entryButton} ${styles.entryButtonPrimary}`}
                      disabled={controlsDisabled || isNativePending || cameraUnavailable}
                      onClick={() => {
                        openQuickCaptureRoute('attachments')
                        forwardNativeCapture('camera-append')
                      }}
                    >
                      拍照连拍
                    </button>
                    <button
                      type="button"
                      className={styles.entryButton}
                      disabled={controlsDisabled}
                      onClick={() => openQuickCaptureRoute('note')}
                    >
                      快速记一句
                    </button>
                    <button
                      type="button"
                      className={styles.entryButton}
                      disabled={controlsDisabled || isNativePending}
                      onClick={() => {
                        openQuickCaptureRoute('attachments')
                        forwardNativeCapture('album-pick')
                      }}
                    >
                      从相册选图
                    </button>
                    <button
                      type="button"
                      className={styles.entryButton}
                      disabled={controlsDisabled || isNativePending}
                      onClick={() => {
                        openQuickCaptureRoute('attachments')
                        forwardNativeCapture('file-import')
                      }}
                    >
                      导入文件
                    </button>
                  </div>
                </div>
                <div className={styles.visuallyHidden} role="status" aria-live="polite">
                  {announcement.seq > 0 ? announcement.text : ''}
                </div>
              </div>
            )
          }

          const toolsInNote = embedded && effectiveActivePanel === 'note'
          const captureTools = (
            <>
              <MobileCaptureTools embedded={embedded} disabled={controlsDisabled || isNativePending}
                cameraUnavailable={cameraUnavailable} pending={effectivePendingNativeAction?.kind}
                filesButton={filesButton} forwardNativeCapture={forwardNativeCapture} />

              {/* Persistent item selection strip preserved across capture, cancel, and rotation */}
              {effectiveItems.length > 0 && galleryScope !== null ? (
                <OriginalGallery key={galleryScope} handle={gallery} items={effectiveItems} urls={photoUrls}
                  selected={effectiveSelectedItemId} disabled={controlsDisabled || isNativePending || !!props.notebook?.paused}
                  cameraUnavailable={cameraUnavailable} onSelect={handleSelectItem} onRemove={removeOriginal}
                  onRetake={id => forwardNativeCapture('camera-retake', id)} />
              ) : effectiveItems.length > 0 ? (
                <div
                  className={styles.selectionStrip}
                  role="region"
                  aria-label="已拍原件与选中项"
                  data-testid="mobile-capture-selection-strip"
                >
                  <span className={styles.selectionStripLabel}>
                    当前原件（{effectiveItems.length}）：
                  </span>
                  {effectiveItems.map((item, idx) => {
                    const selected = effectiveSelectedItemId === item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`${styles.stripItemBtn} ${
                          selected ? styles.stripItemBtnSelected : ''
                        }`}
                        aria-pressed={selected}
                        data-selected={selected ? 'true' : 'false'}
                        data-testid={`mobile-capture-select-item-${item.id}`}
                        disabled={controlsDisabled}
                        onClick={() => handleSelectItem(item.id)}
                      >
                        {describeCaptureItemLabel(item, idx)}
                      </button>
                    )
                  })}
                  {effectiveSelectedItemId !== null &&
                  effectiveItems.some(
                    (item) => item.kind === 'file' && item.id === effectiveSelectedItemId,
                  ) ? (
                    <button
                      type="button"
                      className={styles.actionBtn}
                      data-testid="mobile-capture-retake-selected-btn"
                      disabled={controlsDisabled || isNativePending || cameraUnavailable}
                      onClick={() =>
                        forwardNativeCapture('camera-retake', effectiveSelectedItemId)
                      }
                    >
                      重拍当前页
                    </button>
                  ) : null}
                </div>
              ) : null}
            </>
          )

          return (
            <section
              className={styles.pageContainer}
              aria-labelledby={headingId}
              data-device-editor={embedded ? 'true' : undefined}
              data-mobile-capture-view="quick-capture"
              data-mobile-capture-panel={effectiveActivePanel}
              data-mobile-capture-draft-id={effectiveDraftId}
              data-mobile-capture-selected-item={effectiveSelectedItemId ?? ''}
              data-mobile-capture-dirty={isDraftDirty ? 'true' : 'false'}
              data-mobile-capture-phase={effectiveOperationPhase}
            >
              <MobileCaptureHeader
                notebook={props.notebook}
                embedded={embedded}
                headingId={headingId}
                dirty={isDraftDirty}
                base={effectiveLoadedBaseVersion}
                current={effectiveCommittedVersion}
                value={effectiveSaveState}
                detail={saveDetail}
                onRetry={draftPort !== null && !controlsDisabled ? () => void handleRetryDraft() : undefined}
                onInspectConflict={
                  effectiveSaveState.state === 'conflict' && !effectiveSessionLocked
                    ? handleInspectConflict
                    : undefined
                }
              >
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                  data-testid="mobile-capture-save-btn"
                  disabled={
                    controlsDisabled ||
                    isNativePending ||
                    draftPort === null ||
                    (effectiveTitle.trim().length === 0 &&
                      effectiveText.trim().length === 0 &&
                      effectiveItems.length === 0)
                  }
                  onClick={() => void runSaveDraft()}
                >
                  {embedded && effectiveOperationPhase === 'idle' && <JournalIcon name="done" size={19} />}
                  {effectiveOperationPhase === 'hashing'
                    ? '正在校验原件…'
                    : effectiveOperationPhase === 'saving'
                      ? '正在保存…'
                      : embedded ? '保存' : '保存草稿'}
                </button>

                {isMutating || effectiveSaveState.state === 'syncing' ? (
                  <button
                    type="button"
                    className={styles.actionBtn}
                    data-testid="mobile-capture-cancel-op-btn"
                    disabled={
                      effectiveSessionLocked || effectiveOperationPhase === 'cancelling'
                    }
                    onClick={() => void handleCancelOperation()}
                  >
                    {effectiveOperationPhase === 'cancelling' ? '正在停止…' : '停止发送'}
                  </button>
                ) : null}

                {effectiveCommittedVersion > 0 && !isDraftDirty && !isMutating ? (
                  <button
                    type="button"
                    className={styles.actionBtn}
                    data-testid="mobile-capture-new-draft-btn"
                    disabled={controlsDisabled || isNativePending}
                    onClick={() => resetToFreshDraft({ keepOnCaptureRoute: true })}
                  >
                    新建下一条
                  </button>
                ) : null}
              </MobileCaptureHeader>

              {draftPort === null ? (
                <div className={styles.bannerWarning} role="status" data-testid="mobile-capture-no-port">
                  <p className={styles.bannerText}>{NO_PORT_NOTICE}</p>
                </div>
              ) : null}

              {hasStaleBaseline ? (
                <div
                  className={styles.bannerWarning}
                  role="status"
                  data-testid="mobile-capture-stale-baseline"
                >
                  <p className={styles.bannerText}>
                    远端或宿主已推进至 v{effectiveCommittedVersion}，当前编辑区基于 v
                    {effectiveLoadedBaseVersion}；下次保存将携带预期版本 v
                    {effectiveLoadedBaseVersion} 避免覆盖未读修改。
                  </p>
                </div>
              ) : null}

              {effectiveBannerError ? (
                <div
                  className={styles.bannerAlert}
                  role="alert"
                  data-testid="mobile-capture-error-banner"
                >
                  <div className={styles.bannerRow}>
                    <p className={styles.bannerText}>{effectiveBannerError}</p>
                    {effectiveRecoveryBlockedReason !== null && !effectiveSessionLocked ? (
                      <button
                        type="button"
                        className={styles.actionBtn}
                        data-testid="mobile-capture-reset-blocked-btn"
                        onClick={() => resetToFreshDraft({ keepOnCaptureRoute: true })}
                      >
                        新建空白草稿
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {effectiveBannerNotice ? (
                <div
                  className={styles.bannerInfo}
                  role="status"
                  data-testid="mobile-capture-notice-banner"
                >
                  <div className={styles.bannerRow}>
                    <p className={styles.bannerText}>{effectiveBannerNotice}</p>
                    {effectivePendingNativeAction !== null ? (
                      <button
                        type="button"
                        className={styles.actionBtn}
                        data-testid="mobile-capture-cancel-pending-native-btn"
                        onClick={() =>
                          cancelNativeCaptureInternal({
                            requestId: effectivePendingNativeAction.requestId,
                            intentId: effectivePendingNativeAction.intentId,
                            kind: effectivePendingNativeAction.kind,
                            sessionScopeKey: effectivePendingNativeAction.sessionScopeKey,
                            scopeEpoch: effectivePendingNativeAction.scopeEpoch,
                            draftId: effectivePendingNativeAction.draftId,
                            requestSeq: effectivePendingNativeAction.requestSeq,
                            ...(effectivePendingNativeAction.kind === 'camera-retake'
                              ? { targetItemId: effectivePendingNativeAction.targetItemId }
                              : {}),
                          })
                        }
                      >
                        取消等待
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {!toolsInNote && captureTools}

              {/* Narrow-screen panel switcher (hidden via @container when >= 45rem landscape/tablet) */}
              <div
                className={styles.panelTabs}
                role="tablist"
                aria-label="快记内容分区"
              >
                <button
                  ref={noteTabRef}
                  id={noteTabId}
                  type="button"
                  role="tab"
                  aria-selected={effectiveActivePanel === 'note'}
                  aria-controls={notePanelId}
                  tabIndex={effectiveActivePanel === 'note' ? 0 : -1}
                  className={`${styles.panelTab} ${
                    effectiveActivePanel === 'note' ? styles.panelTabActive : ''
                  }`}
                  data-testid="mobile-capture-tab-note"
                  onClick={() => handleSelectPanel('note')}
                  onKeyDown={handlePanelTabKeyDown}
                >
                  {embedded ? '正文' : '文字快记'}
                  {!embedded && (effectiveText.trim().length > 0 || effectiveTitle.trim().length > 0) ? (
                    <span className={styles.tabBadge}>已填</span>
                  ) : null}
                </button>
                <button
                  ref={attachmentsTabRef}
                  id={attachmentsTabId}
                  type="button"
                  role="tab"
                  aria-selected={effectiveActivePanel === 'attachments'}
                  aria-controls={attachmentsPanelId}
                  tabIndex={effectiveActivePanel === 'attachments' ? 0 : -1}
                  className={`${styles.panelTab} ${
                    effectiveActivePanel === 'attachments' ? styles.panelTabActive : ''
                  }`}
                  data-testid="mobile-capture-tab-attachments"
                  onClick={() => handleSelectPanel('attachments')}
                  onKeyDown={handlePanelTabKeyDown}
                >
                  {embedded ? '原件' : '拍照与原件'}
                  <span className={styles.tabBadge}>{effectiveItems.length}</span>
                </button>
              </div>

              {/* Keep BOTH QuickNoteView and CapturePreview mounted so rotation or tab switch NEVER loses IME/text/selection */}
              <div className={styles.panelsGrid}>
                <div
                  ref={notePanelRef}
                  id={notePanelId}
                  role="tabpanel"
                  aria-labelledby={noteTabId}
                  className={`${styles.panelSlot} ${
                    effectiveActivePanel !== 'note' ? styles.panelHiddenNarrow : ''
                  }`}
                  data-testid="mobile-capture-note-panel"
                >
                  <QuickNoteView
                    value={quickNoteValue}
                    embedded={embedded}
                    captureTools={toolsInNote ? captureTools : undefined}
                    onChange={handleNoteChange}
                    saveState={effectiveSaveState}
                    saveDetail={saveDetail}
                    draftKey={`${sessionScopeKey}:${effectiveDraftId}`}
                    hasOtherContent={effectiveItems.length > 0}
                    dirtySinceSaved={effectiveDirtySinceCommit}
                    offline={offline}
                    disabled={effectiveSessionLocked || effectiveRecoveryBlockedReason !== null}
                    heading="文字快记"
                    submitLabel="保存快记"
                    onSubmit={
                      draftPort !== null
                        ? () => runSaveDraft(undefined, { throwOnFailure: true })
                        : undefined
                    }
                    onCancel={!isMutating ? handleQuickNoteCancelClean : undefined}
                    onDiscard={!isMutating ? handleQuickNoteDiscard : undefined}
                    onRetry={
                      draftPort !== null && !controlsDisabled
                        ? () => void handleRetryDraft()
                        : undefined
                    }
                    onInspectConflict={
                      effectiveSaveState.state === 'conflict' && !effectiveSessionLocked
                        ? handleInspectConflict
                        : undefined
                    }
                    onPasteImageFiles={handlePasteImagesFromNote}
                  />
                </div>

                <div
                  id={attachmentsPanelId}
                  role="tabpanel"
                  aria-labelledby={attachmentsTabId}
                  className={`${styles.panelSlot} ${
                    effectiveActivePanel !== 'attachments' ? styles.panelHiddenNarrow : ''
                  }`}
                  data-testid="mobile-capture-attachments-panel"
                >
                  <CapturePreview
                    value={captureDraftForPreview}
                    onChange={handleCapturePreviewChange}
                    onSubmit={(payload) => void runSaveDraft(payload)}
                    onCancel={handleCapturePreviewCancel}
                    limits={limits}
                    cameraPermission={cameraPermission}
                    onRequestNativeCamera={handleRequestNativeCamera}
                    onRequestNativeAlbum={handleRequestNativeAlbum}
                    onRequestNativeFiles={handleRequestNativeFiles}
                    notebookPreviews={embedded && props.notebook ? photoUrls : undefined}
                    onReviewOriginal={galleryScope === null ? undefined : (id, remove) => gallery.current?.open(id, remove)}
                    notebookFilesButton={embedded && props.notebook ? filesButton : undefined}
                    heading="原件拍照与排序"
                    submitLabel="保存整批草稿"
                    disabled={controlsDisabled || isNativePending}
                    draftKey={`${sessionScopeKey}:${effectiveDraftId}`}
                  />
                </div>
              </div>

              {props.notebook && <small className={styles.storage}>{props.notebook.storage}</small>}
              {embedded && effectiveCommittedVersion > 0 && <CaptureVersion base={effectiveLoadedBaseVersion} current={effectiveCommittedVersion} />}
              <div className={styles.visuallyHidden} role="status" aria-live="polite">
                {announcement.seq > 0 ? announcement.text : ''}
              </div>
            </section>
          )
        }}
      </MobileNavigationShell>
    </>
  )
}
