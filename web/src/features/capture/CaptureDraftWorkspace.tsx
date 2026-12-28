import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import type { DraftPort, DraftSnapshot } from '../../../../contracts/drafts.ts'
import {
  BackIcon,
  Dialog,
  SaveStatus,
  type CaptureActionId,
  type MobileTabId,
  type NavId,
} from '../../ui/index.ts'
import { WorkbenchView } from '../../views/Workbench.tsx'
import {
  AccountView,
  LogoutSplitDialog,
  formatShortId,
  mapAccountError,
  type LogoutChoice,
} from '../../views/account/index.ts'
import {
  CapturePreview,
  DEFAULT_CAPTURE_LIMITS,
  appendFileItems,
  buildSubmissionPayload,
  formatBytes,
  replaceFileItem,
  type CaptureDraftState,
  type CaptureEntryOrigin,
  type CaptureLimits,
  type CaptureSubmissionPayload,
  type NativeCameraRequest,
} from '../../views/capture/index.ts'
import type { IntakeProgress } from '../intake-files/index.ts'
import {
  buildDraftInputFromPayload,
  buildSessionScopeKey,
  computeEffectiveUnsyncedCount,
  createDraftId,
  hasCaptureDraftContent,
  isValidDraftId,
  isValidDraftSnapshot,
  isVersionCommittingState,
  mergePendingItemsWithDraft,
  normalizeDraftError,
  shouldAcceptDraftSnapshot,
} from './draft-mapper.ts'
import type {
  CaptureDraftWorkspaceProps,
  CaptureOperationPhase,
  CaptureWorkspaceHandle,
  CaptureWorkspaceStateSnapshot,
  CaptureWorkspaceViewMode,
  DirectDraftFilesBinding,
  NativeCaptureKind,
  NativeCaptureRequestBinding,
  PendingNativeCaptureRequest,
  PreparedDraftFile,
} from './types.ts'
import styles from './capture-workspace.module.css'

const EMPTY_DRAFT: CaptureDraftState = Object.freeze({
  text: '',
  items: Object.freeze([] as CaptureDraftState['items']),
})
const UNSAVED_STATE: SaveState = Object.freeze({ state: 'unsaved' })
const NO_PORT_NOTICE = '草稿持久化端口尚未接入，暂不可保存，输入仍保留在当前视图。'
const PORT_RECOVERED_NOTICE =
  '草稿持久化端口已恢复，当前文字、原件顺序与草稿标识已完整保留，可立即保存或重试。'
const NO_LOGOUT_HOST_NOTICE =
  '退出登录宿主端口尚未接入，当前无法执行退出登录或清空本机未传项，草稿内容已完整保留。'

const CAPTURE_ACTION_HEADINGS: Record<CaptureActionId, string> = {
  camera: '拍照或选图录入',
  paste: '粘贴资料与截图',
  manual: '新建实验记录草稿',
  file: '导入文件与位置登记',
}

// Cross-mount unique native request tracking:
// monotonic module-scoped counter + UUID v4 guarantees zero collisions across unmount/remount,
// and settledNativeRequestIds enforces strict one-time settlement across all mounts.
let nextNativeRequestGlobalCounter = 0
const settledNativeRequestIds = new Set<string>()

function createNativeRequestId(): string {
  nextNativeRequestGlobalCounter += 1
  return `native-${nextNativeRequestGlobalCounter}-${createDraftId()}`
}

function markNativeRequestSettled(
  pending: PendingNativeCaptureRequest | null,
  settledSeqs?: Set<number>,
): void {
  if (pending === null) return
  settledNativeRequestIds.add(pending.requestId)
  settledSeqs?.add(pending.requestSeq)
}

type WorkspaceInternalState = {
  readonly session: Session | null
  readonly sessionScopeKey: string
  readonly scopeEpoch: number
  readonly draftPort: DraftPort | null
  readonly viewMode: CaptureWorkspaceViewMode
  readonly activeNav: NavId
  readonly draftId: string
  readonly committedVersion: number
  readonly loadedBaseVersion: number
  readonly dirtySinceCommit: boolean
  readonly saveState: SaveState
  readonly operationPhase: CaptureOperationPhase
  readonly draft: CaptureDraftState
  readonly sessionLocked: boolean
  readonly pendingNativeRequest: PendingNativeCaptureRequest | null
  readonly effectiveUnsyncedCount: number | undefined
  readonly limits: CaptureLimits
}

type WorkspaceCallbacks = {
  readonly onPrepareDraftFiles:
    | ((
        draftId: string,
        files: readonly PreparedDraftFile[],
        signal: AbortSignal,
      ) => void | Promise<void>)
    | undefined
  readonly onNativeCaptureRequested: ((request: PendingNativeCaptureRequest) => void) | undefined
  readonly onRequestNativeCamera: ((request: NativeCameraRequest) => void) | undefined
  readonly onRequestNativeAlbum: (() => void) | undefined
  readonly onRequestNativeFiles: (() => void) | undefined
  readonly onLogout: ((choice: LogoutChoice) => void | Promise<void>) | undefined
  readonly onSessionExpired: (() => void) | undefined
  readonly onInspectConflict: ((snapshot: DraftSnapshot) => void) | undefined
  readonly onOpenRecent: ((id: string, trigger: HTMLButtonElement) => void) | undefined
  readonly onOpenPending: ((id: string, trigger: HTMLButtonElement) => void) | undefined
  readonly onSelectPinnedView: ((viewId: string, trigger: HTMLButtonElement) => void) | undefined
  readonly onSearchSubmit: ((query: string) => void) | undefined
  readonly onDraftSnapshotAccepted: ((snapshot: DraftSnapshot) => void) | undefined
  readonly onHashingProgress: ((progress: IntakeProgress) => void) | undefined
}

type SyncWorkspaceRefsProps = {
  readonly sessionScopeKey: string
  readonly scopeEpoch: number
  readonly draftId: string
  readonly latestState: WorkspaceInternalState
  readonly callbacks: WorkspaceCallbacks
  readonly mountedRef: RefObject<boolean>
  readonly activeScopeRef: RefObject<string>
  readonly lastCommittedScopeRef: RefObject<string>
  readonly activeEpochRef: RefObject<number>
  readonly lastCommittedEpochRef: RefObject<number>
  readonly activeDraftIdRef: RefObject<string>
  readonly opSeqRef: RefObject<number>
  readonly editSeqRef: RefObject<number>
  readonly committedEditSeqRef: RefObject<number>
  readonly logoutSeqRef: RefObject<number>
  readonly logoutInFlightRef: RefObject<boolean>
  readonly settledNativeRequestSeqsRef: RefObject<Set<number>>
  readonly abortControllerRef: RefObject<AbortController | null>
  readonly idMapRef: RefObject<Map<string, string>>
  readonly returnFocusElRef: RefObject<HTMLElement | null>
  readonly returnFocusSelectorRef: RefObject<string | null>
  readonly shouldRestoreFocusOnWorkbenchRef: RefObject<boolean>
  readonly shouldFocusSaveOnCaptureRef: RefObject<boolean>
  readonly latestStateRef: RefObject<WorkspaceInternalState>
  readonly callbacksRef: RefObject<WorkspaceCallbacks>
}

// First-child leaf component whose useLayoutEffect runs before descendants' effects,
// maintaining StrictMode-pure ref mirroring and immediate abort/invalidation on scope change or unmount.
function SyncWorkspaceRefs({
  sessionScopeKey,
  scopeEpoch,
  draftId,
  latestState,
  callbacks,
  mountedRef,
  activeScopeRef,
  lastCommittedScopeRef,
  activeEpochRef,
  lastCommittedEpochRef,
  activeDraftIdRef,
  opSeqRef,
  editSeqRef,
  committedEditSeqRef,
  logoutSeqRef,
  logoutInFlightRef,
  settledNativeRequestSeqsRef,
  abortControllerRef,
  idMapRef,
  returnFocusElRef,
  returnFocusSelectorRef,
  shouldRestoreFocusOnWorkbenchRef,
  shouldFocusSaveOnCaptureRef,
  latestStateRef,
  callbacksRef,
}: SyncWorkspaceRefsProps): null {
  useLayoutEffect(() => {
    latestStateRef.current = latestState
    callbacksRef.current = callbacks
    activeDraftIdRef.current = draftId
  })

  useLayoutEffect(() => {
    return () => {
      markNativeRequestSettled(
        latestStateRef.current.pendingNativeRequest,
        settledNativeRequestSeqsRef.current,
      )
      idMapRef.current.clear()
      settledNativeRequestSeqsRef.current.clear()
      returnFocusElRef.current = null
      returnFocusSelectorRef.current = null
      shouldRestoreFocusOnWorkbenchRef.current = false
      shouldFocusSaveOnCaptureRef.current = false
    }
  }, [
    latestStateRef,
    idMapRef,
    settledNativeRequestSeqsRef,
    returnFocusElRef,
    returnFocusSelectorRef,
    shouldRestoreFocusOnWorkbenchRef,
    shouldFocusSaveOnCaptureRef,
  ])

  useLayoutEffect(() => {
    return () => {
      logoutSeqRef.current += 1
      logoutInFlightRef.current = false
    }
  }, [sessionScopeKey, logoutSeqRef, logoutInFlightRef])

  useLayoutEffect(() => {
    mountedRef.current = true
    activeScopeRef.current = sessionScopeKey
    activeEpochRef.current = scopeEpoch

    const scopeChanged = lastCommittedScopeRef.current !== sessionScopeKey
    const epochChanged = lastCommittedEpochRef.current !== scopeEpoch

    if (scopeChanged || epochChanged) {
      lastCommittedScopeRef.current = sessionScopeKey
      lastCommittedEpochRef.current = scopeEpoch
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortReason('Session or port changed'))
        abortControllerRef.current = null
      }
      opSeqRef.current += 1
      if (scopeChanged) {
        editSeqRef.current += 1
        committedEditSeqRef.current = editSeqRef.current
        idMapRef.current.clear()
        settledNativeRequestSeqsRef.current.clear()
        returnFocusElRef.current = null
        returnFocusSelectorRef.current = null
        shouldRestoreFocusOnWorkbenchRef.current = false
        shouldFocusSaveOnCaptureRef.current = false
      }
    }

    return () => {
      markNativeRequestSettled(
        latestStateRef.current.pendingNativeRequest,
        settledNativeRequestSeqsRef.current,
      )
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortReason('Workspace unmounted or scope changed'))
        abortControllerRef.current = null
      }
      opSeqRef.current += 1
      mountedRef.current = false
    }
  }, [
    sessionScopeKey,
    scopeEpoch,
    latestStateRef,
    mountedRef,
    activeScopeRef,
    lastCommittedScopeRef,
    activeEpochRef,
    lastCommittedEpochRef,
    opSeqRef,
    editSeqRef,
    committedEditSeqRef,
    settledNativeRequestSeqsRef,
    abortControllerRef,
    idMapRef,
    returnFocusElRef,
    returnFocusSelectorRef,
    shouldRestoreFocusOnWorkbenchRef,
    shouldFocusSaveOnCaptureRef,
  ])

  return null
}

function createAbortReason(message: string): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError')
  }
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function isSessionFatalCode(code: string): boolean {
  return code === 'SESSION_EXPIRED' || code === 'STALE_SESSION'
}

function safeInvokeObserver(fn: (() => void) | undefined): void {
  if (!fn) return
  try {
    fn()
  } catch {
    // Isolate observer exceptions so workspace save state and port subscriptions cannot be corrupted.
  }
}

function isSameVersionStateDowngrade(
  current: SaveState,
  incoming: SaveState,
  source: 'save-receipt' | 'subscribe',
): boolean {
  if (current.state === 'synced') {
    return (
      incoming.state === 'syncing' ||
      incoming.state === 'partial' ||
      incoming.state === 'local' ||
      incoming.state === 'unsaved'
    )
  }
  if (current.state === 'partial') {
    return incoming.state === 'local' || incoming.state === 'unsaved'
  }
  if (current.state === 'local' || current.state === 'syncing') {
    if (incoming.state === 'unsaved') {
      return true
    }
  }
  if (source === 'save-receipt' && current.state === 'syncing' && incoming.state === 'local') {
    return true
  }
  return false
}

function nativeKindForAppendOrigin(origin: CaptureEntryOrigin): NativeCaptureKind | null {
  if (origin === 'camera') return 'camera-append'
  if (origin === 'album') return 'album'
  if (origin === 'file') return 'files'
  return null
}

function isMatchingNativeRequestBinding(
  cur: WorkspaceInternalState,
  pending: PendingNativeCaptureRequest | null,
  binding: NativeCaptureRequestBinding | unknown,
  expectedKind: NativeCaptureKind,
  settledSeqs: ReadonlySet<number>,
  expectedTargetId?: string,
): pending is PendingNativeCaptureRequest {
  if (pending === null) return false
  if (typeof binding !== 'object' || binding === null) return false
  const candidate = binding as Partial<NativeCaptureRequestBinding>
  if (pending.kind !== expectedKind) return false
  if (candidate.kind !== undefined && candidate.kind !== expectedKind) return false
  if (
    typeof candidate.requestId !== 'string' ||
    candidate.requestId.length === 0 ||
    candidate.requestId !== pending.requestId ||
    settledNativeRequestIds.has(pending.requestId)
  ) {
    return false
  }
  if (
    typeof candidate.sessionScopeKey !== 'string' ||
    candidate.sessionScopeKey !== cur.sessionScopeKey ||
    pending.sessionScopeKey !== cur.sessionScopeKey
  ) {
    return false
  }
  if (
    candidate.scopeEpoch !== undefined &&
    (typeof candidate.scopeEpoch !== 'number' || candidate.scopeEpoch !== cur.scopeEpoch)
  ) {
    return false
  }
  if (pending.scopeEpoch !== cur.scopeEpoch) return false
  if (
    typeof candidate.draftId !== 'string' ||
    candidate.draftId !== cur.draftId ||
    pending.draftId !== cur.draftId
  ) {
    return false
  }
  if (
    typeof candidate.requestSeq !== 'number' ||
    !Number.isSafeInteger(candidate.requestSeq) ||
    candidate.requestSeq !== pending.requestSeq
  ) {
    return false
  }
  if (settledSeqs.has(pending.requestSeq)) {
    return false
  }
  if (pending.kind === 'camera-retake') {
    if (expectedTargetId !== undefined && pending.targetId !== expectedTargetId) {
      return false
    }
    if (typeof candidate.targetId !== 'string' || candidate.targetId !== pending.targetId) {
      return false
    }
  } else if (candidate.targetId !== undefined) {
    return false
  }
  return true
}

function isFocusableVisible(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let cur: HTMLElement | null = el
    while (cur) {
      if (cur.hasAttribute('hidden')) return false
      const style = window.getComputedStyle(cur)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      cur = cur.parentElement
    }
  }
  return true
}

function captureTriggerSelector(trigger: HTMLElement | null | undefined): string | null {
  if (!trigger) return null
  const captureAction = trigger.getAttribute('data-capture-action')
  if (captureAction) return `[data-capture-action="${captureAction}"]`
  if (trigger.getAttribute('data-eln-desktop-create') === 'true') {
    return '[data-eln-desktop-create="true"]'
  }
  if (trigger.getAttribute('data-eln-mobile-add') === 'true') {
    return '[data-eln-mobile-add="true"]'
  }
  const workspaceAction = trigger.getAttribute('data-workspace-action')
  if (workspaceAction) return `[data-workspace-action="${workspaceAction}"]`
  if (trigger.id) return `#${trigger.id}`
  return null
}

function findWorkbenchFallbackFocusTarget(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const selectors = [
    '[data-eln-desktop-create="true"]',
    '[data-eln-mobile-add="true"]',
    '[data-capture-action="camera"]',
    '[data-workspace-action="account"]',
    'input[type="search"]',
    '#eln-main-content',
  ]
  for (const selector of selectors) {
    const candidate = document.querySelector(selector)
    if (candidate instanceof HTMLElement && isFocusableVisible(candidate)) {
      return candidate
    }
  }
  return null
}

function describeSaveStateNotice(state: SaveState): string {
  switch (state.state) {
    case 'unsaved':
      return '当前草稿尚未写入本机存储。'
    case 'local':
      return '已收到本机草稿回执：当前内容仅保存在本机，联网后可继续同步。'
    case 'syncing':
      return '草稿正在同步至服务器，期间可取消本次发送且原件不受影响。'
    case 'partial':
      return `正文已写入，仍有 ${state.pendingCount} 项附件待上传核验。`
    case 'synced':
      return '已收到服务器核验回执，全部原件与内容均已同步。'
    case 'failed':
      return state.localCopy
        ? `保存或同步失败（${state.code}），本机副本与输入均已保留，可重试。`
        : `保存失败（${state.code}），尚未写入本机存储，当前输入与原件清单已保留。`
    case 'conflict':
      return `检测到版本冲突（本机基线 v${state.baseVersion}，当前 v${state.currentVersion}），双方内容均已完整保留。`
  }
}

function describeNativeCancelNotice(kind: NativeCaptureKind): string {
  switch (kind) {
    case 'camera-append':
      return '已取消相机拍摄，已输入文字与原件清单保持不变。'
    case 'camera-retake':
      return '已取消重拍替换，原件与已输入文字保持不变。'
    case 'album':
      return '已取消相册选择，已输入文字与原件清单保持不变。'
    case 'files':
      return '已取消文件选择，已输入文字与原件清单保持不变。'
  }
}

const NATIVE_FAILURE_MESSAGES: ReadonlyMap<string, (label: string) => string> = new Map([
  [
    'PERMISSION_DENIED',
    (label) =>
      `${label}未获授权，请改用相册、文件导入、拖放或粘贴；已输入文字与原件清单保持不变。`,
  ],
  [
    'PERMISSION_DENIED_PERMANENTLY',
    (label) =>
      `${label}权限已被系统永久拒绝，请在系统设置中开启或改用相册、文件导入、拖放或粘贴；已输入文字与原件清单保持不变。`,
  ],
  [
    'CAMERA_UNAVAILABLE',
    (label) =>
      `${label}失败：当前设备未检测到可用相机，请改用相册、文件导入、拖放或粘贴；已输入文字与原件清单保持不变。`,
  ],
  [
    'CAMERA_IN_USE',
    (label) =>
      `${label}失败：相机正被其他应用占用，请关闭占用应用后重试或改用相册、文件导入；已输入文字与原件清单保持不变。`,
  ],
  [
    'STORAGE_FULL',
    (label) =>
      `${label}失败：设备存储空间不足，请清理空间后重试；已输入文字与原件清单保持不变。`,
  ],
  [
    'FILE_TOO_LARGE',
    (label) =>
      `${label}失败：所选原件超过大小限制，请改用「仅登记位置」或重新选择；已输入文字与原件清单保持不变。`,
  ],
  [
    'SESSION_EXPIRED',
    (label) =>
      `${label}未能完成：当前登录会话已失效，请重新登录后再试；已输入文字与原件清单保持不变。`,
  ],
  [
    'STALE_SESSION',
    (label) =>
      `${label}未能完成：当前登录状态已变更，请核对账号后重试；已输入文字与原件清单保持不变。`,
  ],
  [
    'READ_FAILED',
    (label) =>
      `${label}失败：未能读取所选文件，请重新选择或改用其他导入方式；已输入文字与原件清单保持不变。`,
  ],
  [
    'CAPTURE_FAILED',
    (label) =>
      `${label}未能完成，已输入文字与原件清单保持不变，可重新尝试或改用其他导入方式。`,
  ],
  ['CANCELLED', (label) => `${label}已取消，已输入文字与原件清单保持不变。`],
])

function describeNativeFailure(kind: NativeCaptureKind, code?: string): string {
  const label =
    kind === 'camera-append'
      ? '相机拍摄'
      : kind === 'camera-retake'
        ? '重拍替换'
        : kind === 'album'
          ? '相册选择'
          : '文件选择'
  if (typeof code === 'string') {
    const formatter = NATIVE_FAILURE_MESSAGES.get(code)
    if (formatter) {
      return formatter(label)
    }
  }
  return `${label}未能完成，已输入文字与原件清单保持不变，可重新尝试。`
}

function describePendingNativeWait(request: PendingNativeCaptureRequest): string {
  switch (request.kind) {
    case 'camera-append':
      return '正在等待相机拍摄返回，完成后将自动追加到当前原件清单…'
    case 'camera-retake':
      return '正在等待重拍原件返回，完成后将仅替换目标原件并保留其余内容…'
    case 'album':
      return '正在等待相册选图返回…'
    case 'files':
      return '正在等待系统文件选择返回…'
  }
}

function countDraftItemKinds(draft: CaptureDraftState): {
  managedItemCount: number
  externalItemCount: number
} {
  let managedItemCount = 0
  let externalItemCount = 0
  for (const item of draft.items) {
    if (item.kind === 'external' || item.uploadDecision === 'switch_to_external') {
      externalItemCount += 1
    } else {
      managedItemCount += 1
    }
  }
  return { managedItemCount, externalItemCount }
}

function buildPublicSnapshot(state: WorkspaceInternalState): CaptureWorkspaceStateSnapshot {
  const { managedItemCount, externalItemCount } = countDraftItemKinds(state.draft)
  return Object.freeze({
    sessionScopeKey: state.sessionScopeKey,
    viewMode: state.viewMode,
    activeNav: state.activeNav,
    draftId: state.draftId,
    committedVersion: state.committedVersion,
    loadedBaseVersion: state.loadedBaseVersion,
    dirtySinceCommit: state.dirtySinceCommit,
    saveState: Object.freeze({ ...state.saveState }),
    operationPhase: state.operationPhase,
    hasDraftContent: hasCaptureDraftContent(state.draft),
    managedItemCount,
    externalItemCount,
    sessionLocked: state.sessionLocked,
    pendingNativeRequest: state.pendingNativeRequest
      ? Object.freeze({ ...state.pendingNativeRequest })
      : null,
    effectiveUnsyncedCount: state.effectiveUnsyncedCount,
  })
}

function resolveInitialWorkspaceBoot(
  session: Session | null,
  draftPort: DraftPort | null,
  initialDraftId: string | undefined,
  initialDraft: CaptureDraftState | undefined,
  initialSnapshot: DraftSnapshot | undefined,
): {
  draftId: string
  committedVersion: number
  saveState: SaveState
  draft: CaptureDraftState
  sessionLocked: boolean
  actionError: string | null
} {
  if (!session) {
    return {
      draftId: createDraftId(),
      committedVersion: 0,
      saveState: UNSAVED_STATE,
      draft: EMPTY_DRAFT,
      sessionLocked: false,
      actionError: null,
    }
  }

  const resolvedDraftId = isValidDraftId(initialDraftId)
    ? initialDraftId
    : initialSnapshot !== undefined && isValidDraftSnapshot(initialSnapshot)
      ? initialSnapshot.draftId
      : createDraftId()

  const acceptInitialSnapshot =
    draftPort !== null &&
    initialSnapshot !== undefined &&
    shouldAcceptDraftSnapshot(
      {
        draftId: resolvedDraftId,
        committedVersion: 0,
        saveState: UNSAVED_STATE,
      },
      initialSnapshot,
    )

  if (!acceptInitialSnapshot) {
    return {
      draftId: resolvedDraftId,
      committedVersion: 0,
      saveState: UNSAVED_STATE,
      draft: initialDraft ?? EMPTY_DRAFT,
      sessionLocked: false,
      actionError: null,
    }
  }

  const committedVersion = isVersionCommittingState(initialSnapshot.state)
    ? initialSnapshot.version
    : initialSnapshot.state.state === 'conflict'
      ? initialSnapshot.state.baseVersion
      : 0

  const sessionLocked =
    initialSnapshot.state.state === 'failed' && isSessionFatalCode(initialSnapshot.state.code)

  const actionError =
    initialSnapshot.state.state === 'failed' || initialSnapshot.state.state === 'conflict'
      ? describeSaveStateNotice(initialSnapshot.state)
      : null

  return {
    draftId: resolvedDraftId,
    committedVersion,
    saveState: initialSnapshot.state,
    draft: initialDraft ?? EMPTY_DRAFT,
    sessionLocked,
    actionError,
  }
}

export function CaptureDraftWorkspace({
  session,
  sessionGeneration = 0,
  draftPort,
  initialDraftId,
  initialDraft,
  initialSnapshot,
  initialNav = 'workbench',
  navItems,
  pinnedViews,
  recentItems = [],
  pendingItems = [],
  unsyncedCount,
  offline = false,
  cameraPermission = 'available',
  accountProps,
  controllerRef,
  onPrepareDraftFiles,
  onNativeCaptureRequested,
  onRequestNativeCamera,
  onRequestNativeAlbum,
  onRequestNativeFiles,
  onLogout,
  onSessionExpired,
  onInspectConflict,
  onOpenRecent,
  onOpenPending,
  onSelectPinnedView,
  onSearchSubmit,
  onDraftSnapshotAccepted,
  onHashingProgress,
}: CaptureDraftWorkspaceProps) {
  const sessionScopeKey = buildSessionScopeKey(session, sessionGeneration)
  const limits: CaptureLimits = useMemo(
    () =>
      session
        ? { promptBytes: session.promptBytes, maxFileBytes: session.maxFileBytes }
        : DEFAULT_CAPTURE_LIMITS,
    [session],
  )

  const [initialBoot] = useState(() =>
    resolveInitialWorkspaceBoot(session, draftPort, initialDraftId, initialDraft, initialSnapshot),
  )

  // Track active session scope and injected DraftPort purely via React state (StrictMode-pure).
  const [trackedScopeKey, setTrackedScopeKey] = useState<string>(sessionScopeKey)
  const [trackedPort, setTrackedPort] = useState<DraftPort | null>(draftPort)
  const [scopeEpoch, setScopeEpoch] = useState<number>(1)

  const [draftId, setDraftId] = useState<string>(initialBoot.draftId)
  const [committedVersion, setCommittedVersion] = useState<number>(initialBoot.committedVersion)
  const [loadedBaseVersion, setLoadedBaseVersion] = useState<number>(initialBoot.committedVersion)
  const [dirtySinceCommit, setDirtySinceCommit] = useState<boolean>(
    () => initialBoot.committedVersion === 0 && hasCaptureDraftContent(initialBoot.draft),
  )
  const [saveState, setSaveState] = useState<SaveState>(initialBoot.saveState)
  const [draft, setDraft] = useState<CaptureDraftState>(initialBoot.draft)
  const [viewMode, setViewMode] = useState<CaptureWorkspaceViewMode>('workbench')
  const [captureEntryAction, setCaptureEntryAction] = useState<CaptureActionId | null>(null)
  const [navStack, setNavStack] = useState<readonly NavId[]>([initialNav])
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [searchFeedback, setSearchFeedback] = useState<string | null>(null)

  const [operationPhase, setOperationPhase] = useState<CaptureOperationPhase>('idle')
  const [hashingProgress, setHashingProgress] = useState<IntakeProgress | null>(null)
  const [actionError, setActionError] = useState<string | null>(initialBoot.actionError)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [sessionLocked, setSessionLocked] = useState<boolean>(initialBoot.sessionLocked)
  const [pendingNativeRequest, setPendingNativeRequest] =
    useState<PendingNativeCaptureRequest | null>(null)

  const [discardDialogOpen, setDiscardDialogOpen] = useState<boolean>(false)
  const [discardReturnFocus, setDiscardReturnFocus] = useState<HTMLElement | null>(null)
  const [logoutDialogOpen, setLogoutDialogOpen] = useState<boolean>(false)
  const [logoutReturnFocus, setLogoutReturnFocus] = useState<HTMLElement | null>(null)
  const [logoutSubmitting, setLogoutSubmitting] = useState<boolean>(false)
  const [logoutError, setLogoutError] = useState<string | null>(null)
  const [moreDialogOpen, setMoreDialogOpen] = useState<boolean>(false)
  const [moreReturnFocus, setMoreReturnFocus] = useState<HTMLElement | null>(null)

  // Synchronous render-phase isolation on session/generation or DraftPort change:
  // guarantees zero 1-frame cross-account leakage and invalidates all in-flight operations.
  let renderedScopeEpoch = scopeEpoch
  let renderedDraftId = draftId
  let renderedCommittedVersion = committedVersion
  let renderedLoadedBaseVersion = loadedBaseVersion
  let renderedDirtySinceCommit = dirtySinceCommit
  let renderedSaveState = saveState
  let renderedDraft = draft
  let renderedViewMode = viewMode
  let renderedCaptureEntryAction = captureEntryAction
  let renderedNavStack = navStack
  let renderedSearchQuery = searchQuery
  let renderedSearchFeedback = searchFeedback
  let renderedOperationPhase = operationPhase
  let renderedHashingProgress = hashingProgress
  let renderedActionError = actionError
  let renderedStatusNotice = statusNotice
  let renderedSessionLocked = sessionLocked
  let renderedPendingNativeRequest = pendingNativeRequest
  let renderedDiscardDialogOpen = discardDialogOpen
  let renderedLogoutDialogOpen = logoutDialogOpen
  let renderedLogoutSubmitting = logoutSubmitting
  let renderedLogoutError = logoutError
  let renderedMoreDialogOpen = moreDialogOpen

  if (!Object.is(trackedScopeKey, sessionScopeKey)) {
    const freshDraftId = createDraftId()
    const nextEpoch = scopeEpoch + 1
    renderedScopeEpoch = nextEpoch
    renderedDraftId = freshDraftId
    renderedCommittedVersion = 0
    renderedLoadedBaseVersion = 0
    renderedDirtySinceCommit = false
    renderedSaveState = UNSAVED_STATE
    renderedDraft = EMPTY_DRAFT
    renderedViewMode = 'workbench'
    renderedCaptureEntryAction = null
    renderedNavStack = [initialNav]
    renderedSearchQuery = ''
    renderedSearchFeedback = null
    renderedOperationPhase = 'idle'
    renderedHashingProgress = null
    renderedActionError = null
    renderedStatusNotice = null
    renderedSessionLocked = false
    renderedPendingNativeRequest = null
    renderedDiscardDialogOpen = false
    renderedLogoutDialogOpen = false
    renderedLogoutSubmitting = false
    renderedLogoutError = null
    renderedMoreDialogOpen = false

    setTrackedScopeKey(sessionScopeKey)
    setTrackedPort(draftPort)
    setScopeEpoch(nextEpoch)
    setDraftId(freshDraftId)
    setCommittedVersion(0)
    setLoadedBaseVersion(0)
    setDirtySinceCommit(false)
    setSaveState(UNSAVED_STATE)
    setDraft(EMPTY_DRAFT)
    setViewMode('workbench')
    setCaptureEntryAction(null)
    setNavStack([initialNav])
    setSearchQuery('')
    setSearchFeedback(null)
    setOperationPhase('idle')
    setHashingProgress(null)
    setActionError(null)
    setStatusNotice(null)
    setSessionLocked(false)
    setPendingNativeRequest(null)
    setDiscardDialogOpen(false)
    setDiscardReturnFocus(null)
    setLogoutDialogOpen(false)
    setLogoutReturnFocus(null)
    setLogoutSubmitting(false)
    setLogoutError(null)
    setMoreDialogOpen(false)
    setMoreReturnFocus(null)
  } else if (!Object.is(trackedPort, draftPort)) {
    // Same account & session generation port recovery/swap:
    // preserve unsaved text, attachment order, draftId, viewMode, and retryability
    // while advancing scopeEpoch to invalidate old handles, old subscriptions, and in-flight port ops.
    const nextEpoch = scopeEpoch + 1
    const portRecoveredFromNull = trackedPort === null && draftPort !== null
    const nextActionError =
      portRecoveredFromNull && actionError === NO_PORT_NOTICE ? null : actionError
    const clearingWaitNotice =
      pendingNativeRequest !== null && statusNotice === describePendingNativeWait(pendingNativeRequest)
    const nextStatusNotice =
      portRecoveredFromNull && !sessionLocked
        ? PORT_RECOVERED_NOTICE
        : clearingWaitNotice
          ? null
          : statusNotice

    renderedScopeEpoch = nextEpoch
    renderedOperationPhase = 'idle'
    renderedHashingProgress = null
    renderedPendingNativeRequest = null
    renderedActionError = nextActionError
    renderedStatusNotice = nextStatusNotice

    setTrackedPort(draftPort)
    setScopeEpoch(nextEpoch)
    setOperationPhase('idle')
    setHashingProgress(null)
    setPendingNativeRequest(null)
    if (nextActionError !== actionError) {
      setActionError(nextActionError)
    }
    if (nextStatusNotice !== statusNotice) {
      setStatusNotice(nextStatusNotice)
    }
  }

  const activeNav: NavId = renderedNavStack[renderedNavStack.length - 1] ?? 'workbench'
  const hasDraftContent = hasCaptureDraftContent(renderedDraft)
  const effectiveUnsyncedCount = computeEffectiveUnsyncedCount(
    unsyncedCount,
    renderedDraft,
    renderedCommittedVersion,
    renderedDirtySinceCommit,
    renderedSaveState,
  )

  const latestState: WorkspaceInternalState = {
    session,
    sessionScopeKey,
    scopeEpoch: renderedScopeEpoch,
    draftPort,
    viewMode: renderedViewMode,
    activeNav,
    draftId: renderedDraftId,
    committedVersion: renderedCommittedVersion,
    loadedBaseVersion: renderedLoadedBaseVersion,
    dirtySinceCommit: renderedDirtySinceCommit,
    saveState: renderedSaveState,
    operationPhase: renderedOperationPhase,
    draft: renderedDraft,
    sessionLocked: renderedSessionLocked,
    pendingNativeRequest: renderedPendingNativeRequest,
    effectiveUnsyncedCount,
    limits,
  }

  const latestCallbacks: WorkspaceCallbacks = {
    onPrepareDraftFiles,
    onNativeCaptureRequested,
    onRequestNativeCamera,
    onRequestNativeAlbum,
    onRequestNativeFiles,
    onLogout,
    onSessionExpired,
    onInspectConflict,
    onOpenRecent,
    onOpenPending,
    onSelectPinnedView,
    onSearchSubmit,
    onDraftSnapshotAccepted,
    onHashingProgress,
  }

  // Mutable refs synchronized strictly via SyncWorkspaceRefs useLayoutEffect and event handlers.
  const mountedRef = useRef<boolean>(false)
  const activeScopeRef = useRef<string>(sessionScopeKey)
  const lastCommittedScopeRef = useRef<string>(sessionScopeKey)
  const activeEpochRef = useRef<number>(renderedScopeEpoch)
  const lastCommittedEpochRef = useRef<number>(renderedScopeEpoch)
  const activeDraftIdRef = useRef<string>(renderedDraftId)
  const opSeqRef = useRef<number>(0)
  const editSeqRef = useRef<number>(0)
  const committedEditSeqRef = useRef<number>(0)
  const logoutSeqRef = useRef<number>(0)
  const logoutInFlightRef = useRef<boolean>(false)
  const nativeRequestSeqRef = useRef<number>(0)
  const settledNativeRequestSeqsRef = useRef<Set<number>>(new Set())
  const abortControllerRef = useRef<AbortController | null>(null)
  const idMapRef = useRef<Map<string, string>>(new Map())
  const latestStateRef = useRef<WorkspaceInternalState>(latestState)
  const callbacksRef = useRef<WorkspaceCallbacks>(latestCallbacks)

  // Focus management refs
  const returnFocusElRef = useRef<HTMLElement | null>(null)
  const returnFocusSelectorRef = useRef<string | null>(null)
  const shouldRestoreFocusOnWorkbenchRef = useRef<boolean>(false)
  const shouldFocusSaveOnCaptureRef = useRef<boolean>(false)
  const captureHeadingRef = useRef<HTMLHeadingElement>(null)
  const accountHeadingRef = useRef<HTMLHeadingElement>(null)
  const captureMainRef = useRef<HTMLElement>(null)
  const keepEditingBtnRef = useRef<HTMLButtonElement>(null)
  const moreCloseBtnRef = useRef<HTMLButtonElement>(null)

  const progressId = useId()

  const isOpCurrent = useCallback(
    (scope: string, epoch: number, targetDraftId: string, opSeq: number): boolean =>
      mountedRef.current &&
      activeScopeRef.current === scope &&
      activeEpochRef.current === epoch &&
      activeDraftIdRef.current === targetDraftId &&
      opSeqRef.current === opSeq,
    [],
  )

  const isScopeDraftCurrent = useCallback(
    (scope: string, epoch: number, targetDraftId: string): boolean =>
      mountedRef.current &&
      activeScopeRef.current === scope &&
      activeEpochRef.current === epoch &&
      activeDraftIdRef.current === targetDraftId,
    [],
  )

  // Subscribe to injected DraftPort strictly within active (session, draftPort, scopeKey, scopeEpoch).
  useEffect(() => {
    if (!session || !draftPort) return
    const subScope = sessionScopeKey
    const subEpoch = renderedScopeEpoch
    let active = true

    const unsubscribe = draftPort.subscribe((incoming) => {
      if (
        !active ||
        !mountedRef.current ||
        activeScopeRef.current !== subScope ||
        activeEpochRef.current !== subEpoch
      ) {
        return
      }
      if (!isValidDraftSnapshot(incoming)) {
        return
      }
      const cur = latestStateRef.current
      if (cur.sessionLocked) {
        return
      }
      if (incoming.draftId !== cur.draftId) {
        return
      }

      const hasUncommittedLocalEdits =
        cur.dirtySinceCommit || (cur.loadedBaseVersion === 0 && hasCaptureDraftContent(cur.draft))

      if (incoming.state.state === 'failed' && isSessionFatalCode(incoming.state.code)) {
        if (incoming.version < cur.committedVersion) {
          return
        }
        abortControllerRef.current?.abort(createAbortReason('Session expired'))
        abortControllerRef.current = null
        opSeqRef.current += 1
        markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
        const canCommitFatalLocalCopy =
          incoming.state.localCopy &&
          !hasUncommittedLocalEdits &&
          incoming.version > cur.committedVersion
        const nextVersion = canCommitFatalLocalCopy ? incoming.version : cur.committedVersion
        const nextSaveState: SaveState =
          incoming.state.localCopy && !canCommitFatalLocalCopy && incoming.version > cur.committedVersion
            ? {
                state: 'failed',
                code: incoming.state.code,
                localCopy: cur.committedVersion > 0,
              }
            : incoming.state

        latestStateRef.current = {
          ...cur,
          committedVersion: nextVersion,
          saveState: nextSaveState,
          dirtySinceCommit: cur.dirtySinceCommit,
          sessionLocked: true,
          operationPhase: 'idle',
          pendingNativeRequest: null,
        }

        setCommittedVersion(nextVersion)
        setSaveState(nextSaveState)
        setSessionLocked(true)
        setOperationPhase('idle')
        setHashingProgress(null)
        setPendingNativeRequest(null)
        setDiscardDialogOpen(false)
        setActionError(describeSaveStateNotice(nextSaveState))

        safeInvokeObserver(callbacksRef.current.onSessionExpired)
        safeInvokeObserver(() =>
          callbacksRef.current.onDraftSnapshotAccepted?.({
            ...incoming,
            version: nextVersion,
            state: nextSaveState,
          }),
        )
        return
      }

      if (
        !shouldAcceptDraftSnapshot(
          {
            draftId: cur.draftId,
            committedVersion: cur.committedVersion,
            saveState: cur.saveState,
          },
          incoming,
        )
      ) {
        return
      }
      if (
        incoming.version === cur.committedVersion &&
        isSameVersionStateDowngrade(cur.saveState, incoming.state, 'subscribe')
      ) {
        return
      }
      if (incoming.version === cur.committedVersion && cur.saveState.state === 'synced') {
        if (
          incoming.state.state === 'failed' &&
          (incoming.state.localCopy || !cur.dirtySinceCommit)
        ) {
          return
        }
        if (
          incoming.state.state === 'conflict' &&
          cur.committedVersion === cur.loadedBaseVersion &&
          (!cur.dirtySinceCommit || incoming.state.currentVersion <= cur.committedVersion)
        ) {
          return
        }
      }

      const commitsVersion = isVersionCommittingState(incoming.state)

      // Keep subscribe() strictly separate from in-flight/uncommitted local edits:
      // never credit a concurrent/external higher-version push as committing local edits.
      if (commitsVersion && incoming.version > cur.committedVersion && hasUncommittedLocalEdits) {
        return
      }

      const nextVersion = commitsVersion
        ? Math.max(cur.committedVersion, incoming.version)
        : cur.committedVersion

      latestStateRef.current = {
        ...cur,
        committedVersion: nextVersion,
        saveState: incoming.state,
        dirtySinceCommit: cur.dirtySinceCommit,
      }

      setCommittedVersion(nextVersion)
      setSaveState(incoming.state)

      if (incoming.state.state === 'conflict' || incoming.state.state === 'failed') {
        setActionError(describeSaveStateNotice(incoming.state))
      } else {
        setActionError(null)
        setStatusNotice(describeSaveStateNotice(incoming.state))
      }

      safeInvokeObserver(() => callbacksRef.current.onDraftSnapshotAccepted?.(incoming))
    })

    return () => {
      active = false
      if (typeof unsubscribe === 'function') {
        unsubscribe()
      }
    }
  }, [session, draftPort, sessionScopeKey, renderedScopeEpoch])

  const focusCaptureSaveOrRetryTarget = useCallback((): boolean => {
    const root = captureMainRef.current
    if (!root) return false
    const preferredSelectors = [
      'button[data-testid="workspace-retry-btn"]:not(:disabled)',
      '[data-workspace-action="retry-sync"]:not(:disabled)',
      '[data-workspace-action="retry-alert"]:not(:disabled)',
    ]
    for (const selector of preferredSelectors) {
      const candidate = root.querySelector<HTMLElement>(selector)
      if (candidate && isFocusableVisible(candidate)) {
        candidate.focus()
        return true
      }
    }
    const captureSubmitBtn = Array.from(
      root.querySelectorAll<HTMLButtonElement>('section button[type="button"]:not(:disabled)'),
    ).find((btn) => btn.textContent?.trim() === '保存草稿')
    if (captureSubmitBtn && isFocusableVisible(captureSubmitBtn)) {
      captureSubmitBtn.focus()
      return true
    }
    const fallbackSubmit = root.querySelector<HTMLElement>('form button[type="submit"]:not(:disabled)')
    if (fallbackSubmit && isFocusableVisible(fallbackSubmit)) {
      fallbackSubmit.focus()
      return true
    }
    const textarea = root.querySelector<HTMLElement>('textarea:not(:disabled)')
    if (textarea && isFocusableVisible(textarea)) {
      textarea.focus()
      return true
    }
    return false
  }, [])

  const findCurrentViewFallbackFocusTarget = useCallback((): HTMLElement | null => {
    const mode = latestStateRef.current.viewMode
    if (mode === 'capture') {
      if (typeof document !== 'undefined') {
        const selectors = [
          '[data-workspace-state="capture"] [data-workspace-action="logout"]',
          '[data-workspace-state="capture"] [data-workspace-action="account"]',
        ]
        for (const selector of selectors) {
          const candidate = document.querySelector(selector)
          if (candidate instanceof HTMLElement && isFocusableVisible(candidate)) {
            return candidate
          }
        }
      }
      return captureHeadingRef.current
    }
    if (mode === 'account') {
      return accountHeadingRef.current
    }
    return findWorkbenchFallbackFocusTarget()
  }, [])

  // Manage focus restoration when switching between Workbench, Capture, and Account views.
  useEffect(() => {
    if (!session) return

    if (renderedViewMode === 'capture') {
      if (shouldFocusSaveOnCaptureRef.current) {
        shouldFocusSaveOnCaptureRef.current = false
        if (focusCaptureSaveOrRetryTarget()) {
          return
        }
      }
      captureHeadingRef.current?.focus()
      return
    }

    if (renderedViewMode === 'account') {
      accountHeadingRef.current?.focus()
      return
    }

    if (renderedViewMode === 'workbench' && shouldRestoreFocusOnWorkbenchRef.current) {
      shouldRestoreFocusOnWorkbenchRef.current = false
      const storedEl = returnFocusElRef.current
      const storedSelector = returnFocusSelectorRef.current
      returnFocusElRef.current = null
      returnFocusSelectorRef.current = null

      const applyFocusRestore = () => {
        if (isFocusableVisible(storedEl)) {
          storedEl.focus()
          if (document.activeElement === storedEl) return
        }
        if (storedSelector && typeof document !== 'undefined') {
          const matched = document.querySelector(storedSelector)
          if (matched instanceof HTMLElement && isFocusableVisible(matched)) {
            matched.focus()
            if (document.activeElement === matched) return
          }
        }
        const fallback = findWorkbenchFallbackFocusTarget()
        if (fallback) {
          fallback.focus()
        }
      }

      applyFocusRestore()
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        const scheduledEpoch = activeEpochRef.current
        const frame = window.requestAnimationFrame(() => {
          if (!mountedRef.current || activeEpochRef.current !== scheduledEpoch) return
          const active =
            document.activeElement instanceof HTMLElement ? document.activeElement : null
          if (!active || active === document.body || !isFocusableVisible(active)) {
            applyFocusRestore()
          }
        })
        return () => window.cancelAnimationFrame(frame)
      }
    }
  }, [session, renderedViewMode, focusCaptureSaveOrRetryTarget])

  const openCaptureView = useCallback(
    (action?: CaptureActionId, trigger?: HTMLElement | null) => {
      if (!mountedRef.current) return
      const cur = latestStateRef.current
      if (!cur.session) return
      const resolvedTrigger =
        trigger ??
        (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null)
      if (cur.viewMode === 'workbench') {
        returnFocusElRef.current = resolvedTrigger
        returnFocusSelectorRef.current = captureTriggerSelector(resolvedTrigger)
      }
      latestStateRef.current = {
        ...cur,
        viewMode: 'capture',
      }
      setCaptureEntryAction(action ?? null)
      setViewMode('capture')
      setLogoutDialogOpen(false)
      setLogoutError(null)
      setDiscardDialogOpen(false)
      setMoreDialogOpen(false)
    },
    [],
  )

  const openAccountView = useCallback((trigger?: HTMLElement | null) => {
    if (!mountedRef.current) return
    const cur = latestStateRef.current
    if (!cur.session) return
    const resolvedTrigger =
      trigger ??
      (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null)
    if (cur.viewMode === 'workbench') {
      returnFocusElRef.current = resolvedTrigger
      returnFocusSelectorRef.current = captureTriggerSelector(resolvedTrigger)
    }
    latestStateRef.current = {
      ...cur,
      viewMode: 'account',
    }
    setViewMode('account')
    setLogoutDialogOpen(false)
    setLogoutError(null)
    setDiscardDialogOpen(false)
    setMoreDialogOpen(false)
  }, [])

  const returnToContext = useCallback(() => {
    if (!mountedRef.current) return
    const cur = latestStateRef.current
    if (!cur.session || cur.viewMode === 'workbench') return
    shouldRestoreFocusOnWorkbenchRef.current = true
    latestStateRef.current = {
      ...cur,
      viewMode: 'workbench',
    }
    setViewMode('workbench')
    setLogoutDialogOpen(false)
    setLogoutError(null)
    setDiscardDialogOpen(false)
    setMoreDialogOpen(false)
  }, [])

  const handleCaptureHeaderBack = useCallback(() => {
    const root = captureMainRef.current
    if (root) {
      const cancelBtn =
        root.querySelector<HTMLButtonElement>('button[data-capture-cancel="true"]:not(:disabled)') ??
        Array.from(
          root.querySelectorAll<HTMLButtonElement>('section button[type="button"]:not(:disabled)'),
        ).find((btn) => btn.textContent?.trim() === '取消')
      if (cancelBtn) {
        cancelBtn.click()
        return
      }
    }
    returnToContext()
  }, [returnToContext])

  const startNewDraftInternal = useCallback(
    (announceClear: boolean, allowWhenLocked = false) => {
      if (!mountedRef.current) return
      const cur = latestStateRef.current
      if (!cur.session) return
      if (cur.sessionLocked && !allowWhenLocked) return
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortReason('Draft cleared'))
        abortControllerRef.current = null
      }
    opSeqRef.current += 1
    editSeqRef.current += 1
    committedEditSeqRef.current = editSeqRef.current
    markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
    idMapRef.current.clear()

    const freshId = createDraftId()
    activeDraftIdRef.current = freshId
    latestStateRef.current = {
      ...cur,
      draftId: freshId,
      committedVersion: 0,
      loadedBaseVersion: 0,
      dirtySinceCommit: false,
      saveState: UNSAVED_STATE,
      operationPhase: 'idle',
      draft: EMPTY_DRAFT,
      pendingNativeRequest: null,
    }

    setDraftId(freshId)
    setCommittedVersion(0)
    setLoadedBaseVersion(0)
    setDirtySinceCommit(false)
    setSaveState(UNSAVED_STATE)
    setDraft(EMPTY_DRAFT)
    setOperationPhase('idle')
    setHashingProgress(null)
    setActionError(null)
    setPendingNativeRequest(null)
    setDiscardDialogOpen(false)
    setStatusNotice(announceClear ? '已清空当前草稿并新建空白草稿。' : null)
  }, [])

  const runSave = useCallback(
    async (payload: CaptureSubmissionPayload) => {
      const cur = latestStateRef.current
      if (cur.operationPhase !== 'idle' || cur.sessionLocked || logoutInFlightRef.current) return

      if (!cur.session) {
        setActionError('当前未登录，请先登录后再保存草稿。')
        return
      }

      if (!cur.draftPort) {
        const failedState: SaveState = {
          state: 'failed',
          code: 'LOCAL_WRITE_FAILED',
          localCopy: false,
        }
        latestStateRef.current = {
          ...cur,
          saveState: failedState,
        }
        setSaveState(failedState)
        setActionError(NO_PORT_NOTICE)
        return
      }

      const myScope = cur.sessionScopeKey
      const myEpoch = cur.scopeEpoch
      const myDraftId = cur.draftId
      const expectedVersion = cur.loadedBaseVersion
      const myEditSeq = editSeqRef.current
      opSeqRef.current += 1
      const myOpSeq = opSeqRef.current

      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort(createAbortReason('Replaced by newer save'))
      }
      const controller = new AbortController()
      abortControllerRef.current = controller

      latestStateRef.current = {
        ...cur,
        operationPhase: 'hashing',
      }
      setOperationPhase('hashing')
      setHashingProgress(null)
      setActionError(null)
      setStatusNotice(null)

      let acceptedReceiptToNotify: DraftSnapshot | null = null
      let notifySessionExpired = false

      try {
        const buildResult = await buildDraftInputFromPayload({
          draftId: myDraftId,
          expectedVersion,
          payload,
          limits: cur.limits,
          existingIdMap: idMapRef.current,
          signal: controller.signal,
          onProgress: (progress) => {
            if (!isOpCurrent(myScope, myEpoch, myDraftId, myOpSeq)) return
            setHashingProgress(progress)
            safeInvokeObserver(() => callbacksRef.current.onHashingProgress?.(progress))
          },
        })

        if (!isOpCurrent(myScope, myEpoch, myDraftId, myOpSeq) || latestStateRef.current.sessionLocked) {
          return
        }

        if (!buildResult.ok) {
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null
          }
          latestStateRef.current = {
            ...latestStateRef.current,
            operationPhase: 'idle',
          }
          setOperationPhase('idle')
          setHashingProgress(null)

          if (buildResult.code === 'CANCELLED') {
            setStatusNotice('已取消本次保存，原输入与原件清单已完整保留。')
          } else {
            setActionError(buildResult.message)
          }
          return
        }

        idMapRef.current = new Map(buildResult.nextIdMap)

        latestStateRef.current = {
          ...latestStateRef.current,
          operationPhase: 'saving',
        }
        setOperationPhase('saving')

        if (callbacksRef.current.onPrepareDraftFiles && buildResult.preparedFiles.length > 0) {
          await callbacksRef.current.onPrepareDraftFiles(
            myDraftId,
            buildResult.preparedFiles,
            controller.signal,
          )
          if (
            !isOpCurrent(myScope, myEpoch, myDraftId, myOpSeq) ||
            latestStateRef.current.sessionLocked
          ) {
            return
          }
        }

        const receipt = await cur.draftPort.save(buildResult.draftInput, controller.signal)

        if (!isOpCurrent(myScope, myEpoch, myDraftId, myOpSeq) || latestStateRef.current.sessionLocked) {
          return
        }

        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }

        const live = latestStateRef.current
        const observedStatusVersion = live.committedVersion
        const validReceipt = isValidDraftSnapshot(receipt)

        if (
          validReceipt &&
          receipt.draftId === myDraftId &&
          receipt.state.state === 'failed' &&
          isSessionFatalCode(receipt.state.code) &&
          receipt.version >= expectedVersion
        ) {
          const commitsExactNext =
            receipt.state.localCopy &&
            receipt.version === expectedVersion + 1 &&
            receipt.version > observedStatusVersion &&
            live.loadedBaseVersion === expectedVersion
          const nextVersion = commitsExactNext ? receipt.version : live.committedVersion
          const nextLoadedBaseVersion = commitsExactNext
            ? receipt.version
            : live.loadedBaseVersion
          if (commitsExactNext) {
            committedEditSeqRef.current = Math.max(committedEditSeqRef.current, myEditSeq)
          }
          const stillDirty = commitsExactNext
            ? editSeqRef.current !== committedEditSeqRef.current
            : live.dirtySinceCommit || editSeqRef.current !== committedEditSeqRef.current
          markNativeRequestSettled(live.pendingNativeRequest, settledNativeRequestSeqsRef.current)
          const normalizedFatalState: SaveState =
            receipt.state.localCopy && !commitsExactNext
              ? {
                  state: 'failed',
                  code: receipt.state.code,
                  localCopy: live.loadedBaseVersion > 0,
                }
              : receipt.state

          latestStateRef.current = {
            ...live,
            committedVersion: nextVersion,
            loadedBaseVersion: nextLoadedBaseVersion,
            saveState: normalizedFatalState,
            dirtySinceCommit: stillDirty,
            operationPhase: 'idle',
            sessionLocked: true,
            pendingNativeRequest: null,
          }
          setCommittedVersion(nextVersion)
          setLoadedBaseVersion(nextLoadedBaseVersion)
          setSaveState(normalizedFatalState)
          setDirtySinceCommit(stillDirty)
          setSessionLocked(true)
          setOperationPhase('idle')
          setHashingProgress(null)
          setPendingNativeRequest(null)
          setDiscardDialogOpen(false)
          setActionError(describeSaveStateNotice(normalizedFatalState))
          acceptedReceiptToNotify = {
            ...receipt,
            version: nextVersion,
            state: normalizedFatalState,
          }
          notifySessionExpired = true
        } else {
          const commitsVersion = validReceipt && isVersionCommittingState(receipt.state)
          const staleBaselineConflict =
            validReceipt &&
            receipt.draftId === myDraftId &&
            commitsVersion &&
            live.loadedBaseVersion === expectedVersion &&
            observedStatusVersion > live.loadedBaseVersion &&
            receipt.version > live.loadedBaseVersion &&
            receipt.version <= observedStatusVersion

          if (staleBaselineConflict) {
            const conflictState: SaveState = {
              state: 'conflict',
              baseVersion: live.loadedBaseVersion,
              currentVersion: observedStatusVersion,
            }
            const stillDirty =
              live.dirtySinceCommit ||
              editSeqRef.current !== committedEditSeqRef.current ||
              (live.loadedBaseVersion === 0 && hasCaptureDraftContent(live.draft))
            latestStateRef.current = {
              ...live,
              saveState: conflictState,
              dirtySinceCommit: stillDirty,
              operationPhase: 'idle',
            }
            setSaveState(conflictState)
            setDirtySinceCommit(stillDirty)
            setOperationPhase('idle')
            setHashingProgress(null)
            setActionError(describeSaveStateNotice(conflictState))
            return
          }

          const receiptStructurallyValid =
            validReceipt &&
            receipt.draftId === myDraftId &&
            receipt.state.state !== 'unsaved' &&
            (commitsVersion
              ? receipt.version === expectedVersion + 1 &&
                receipt.version > observedStatusVersion
              : receipt.state.state === 'conflict'
                ? receipt.version >= expectedVersion &&
                  receipt.state.baseVersion === expectedVersion
                : receipt.version >= expectedVersion)

          if (!receiptStructurallyValid) {
            const invalidState: SaveState = {
              state: 'failed',
              code: 'INVALID_RECEIPT',
              localCopy: false,
            }
            const stillDirty =
              live.dirtySinceCommit ||
              editSeqRef.current !== committedEditSeqRef.current ||
              (live.loadedBaseVersion === 0 && hasCaptureDraftContent(live.draft))
            latestStateRef.current = {
              ...live,
              saveState: invalidState,
              dirtySinceCommit: stillDirty,
              operationPhase: 'idle',
            }
            setSaveState(invalidState)
            setDirtySinceCommit(stillDirty)
            setOperationPhase('idle')
            setHashingProgress(null)
            setActionError(
              '收到与当前草稿或预期版本不符的保存回执，未确认已保存；当前输入、原基线与未保存状态均已保留，请核对后重试。',
            )
            return
          }

          const normalizedReceiptState: SaveState =
            receipt.state.state === 'conflict' &&
            receipt.state.currentVersion < observedStatusVersion
              ? {
                  state: 'conflict',
                  baseVersion: receipt.state.baseVersion,
                  currentVersion: observedStatusVersion,
                }
              : receipt.state

          const supersededByCleanSynced =
            !commitsVersion &&
            live.loadedBaseVersion > 0 &&
            live.committedVersion === live.loadedBaseVersion &&
            live.saveState.state === 'synced' &&
            !live.dirtySinceCommit

          const shouldAccept =
            live.loadedBaseVersion === expectedVersion &&
            !supersededByCleanSynced &&
            shouldAcceptDraftSnapshot(
              {
                draftId: live.draftId,
                committedVersion: live.loadedBaseVersion,
                saveState: live.saveState,
              },
              {
                ...receipt,
                state: normalizedReceiptState,
              },
            ) &&
            !(
              receipt.version === live.committedVersion &&
              isSameVersionStateDowngrade(live.saveState, normalizedReceiptState, 'save-receipt')
            )

          if (shouldAccept) {
            const nextVersion = commitsVersion ? receipt.version : live.committedVersion
            const nextLoadedBaseVersion = commitsVersion ? receipt.version : live.loadedBaseVersion
            if (commitsVersion) {
              committedEditSeqRef.current = Math.max(committedEditSeqRef.current, myEditSeq)
            }
            const stillDirty = commitsVersion
              ? editSeqRef.current !== committedEditSeqRef.current
              : live.dirtySinceCommit || editSeqRef.current !== committedEditSeqRef.current
            latestStateRef.current = {
              ...live,
              committedVersion: nextVersion,
              loadedBaseVersion: nextLoadedBaseVersion,
              saveState: normalizedReceiptState,
              dirtySinceCommit: stillDirty,
              operationPhase: 'idle',
            }
            setCommittedVersion(nextVersion)
            setLoadedBaseVersion(nextLoadedBaseVersion)
            setSaveState(normalizedReceiptState)
            setDirtySinceCommit(stillDirty)
            setOperationPhase('idle')
            setHashingProgress(null)
            if (
              normalizedReceiptState.state === 'failed' ||
              normalizedReceiptState.state === 'conflict'
            ) {
              setActionError(describeSaveStateNotice(normalizedReceiptState))
            } else {
              setActionError(null)
              setStatusNotice(describeSaveStateNotice(normalizedReceiptState))
            }
            acceptedReceiptToNotify = {
              ...receipt,
              state: normalizedReceiptState,
            }
          } else {
            // A strictly newer version/state for this draft already exists.
            // Do not downgrade state and never advance committedEditSeqRef or clear dirtySinceCommit.
            latestStateRef.current = {
              ...live,
              operationPhase: 'idle',
            }
            setOperationPhase('idle')
            setHashingProgress(null)
          }
        }
      } catch (err) {
        if (!isOpCurrent(myScope, myEpoch, myDraftId, myOpSeq) || latestStateRef.current.sessionLocked) {
          return
        }
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }

        const live = latestStateRef.current
        const normalized = normalizeDraftError(err)

        if (normalized.cancelled) {
          latestStateRef.current = {
            ...live,
            operationPhase: 'idle',
          }
          setOperationPhase('idle')
          setHashingProgress(null)
          setStatusNotice('已停止本次保存，原输入与原件清单已保留。')
          return
        }

        if (normalized.sessionFatal) {
          markNativeRequestSettled(live.pendingNativeRequest, settledNativeRequestSeqsRef.current)
          const failedState: SaveState = {
            state: 'failed',
            code: normalized.code,
            localCopy: normalized.localCopyOverride ?? (live.loadedBaseVersion > 0),
          }
          latestStateRef.current = {
            ...live,
            saveState: failedState,
            operationPhase: 'idle',
            sessionLocked: true,
            pendingNativeRequest: null,
          }
          setSessionLocked(true)
          setSaveState(failedState)
          setOperationPhase('idle')
          setHashingProgress(null)
          setPendingNativeRequest(null)
          setDiscardDialogOpen(false)
          setActionError(normalized.message)
          notifySessionExpired = true
        } else if (
          live.loadedBaseVersion > expectedVersion ||
          (live.loadedBaseVersion === expectedVersion &&
            live.committedVersion === expectedVersion &&
            live.loadedBaseVersion > 0 &&
            live.saveState.state === 'synced' &&
            !live.dirtySinceCommit)
        ) {
          latestStateRef.current = {
            ...live,
            operationPhase: 'idle',
          }
          setOperationPhase('idle')
          setHashingProgress(null)
        } else if (
          normalized.code === 'VERSION_CONFLICT' &&
          normalized.conflict &&
          normalized.conflict.baseVersion === expectedVersion
        ) {
          const conflictState: SaveState = {
            state: 'conflict',
            baseVersion: normalized.conflict.baseVersion,
            currentVersion: Math.max(normalized.conflict.currentVersion, live.committedVersion),
          }
          latestStateRef.current = {
            ...live,
            saveState: conflictState,
            operationPhase: 'idle',
          }
          setSaveState(conflictState)
          setOperationPhase('idle')
          setHashingProgress(null)
          setActionError(normalized.message)
        } else if (
          normalized.code === 'VERSION_CONFLICT' &&
          live.committedVersion > expectedVersion
        ) {
          const conflictState: SaveState = {
            state: 'conflict',
            baseVersion: expectedVersion,
            currentVersion: live.committedVersion,
          }
          latestStateRef.current = {
            ...live,
            saveState: conflictState,
            operationPhase: 'idle',
          }
          setSaveState(conflictState)
          setOperationPhase('idle')
          setHashingProgress(null)
          setActionError(normalized.message)
        } else {
          const failedState: SaveState = {
            state: 'failed',
            code: normalized.code,
            localCopy: normalized.localCopyOverride ?? (live.loadedBaseVersion > 0),
          }
          latestStateRef.current = {
            ...live,
            saveState: failedState,
            operationPhase: 'idle',
          }
          setSaveState(failedState)
          setOperationPhase('idle')
          setHashingProgress(null)
          setActionError(normalized.message)
        }
      }

      if (notifySessionExpired) {
        safeInvokeObserver(callbacksRef.current.onSessionExpired)
      }
      if (acceptedReceiptToNotify !== null) {
        const snapshotToNotify = acceptedReceiptToNotify
        safeInvokeObserver(() => callbacksRef.current.onDraftSnapshotAccepted?.(snapshotToNotify))
      }
    },
    [isOpCurrent],
  )

  const handleCaptureSubmit = useCallback(
    (payload: CaptureSubmissionPayload) => {
      void runSave(payload)
    },
    [runSave],
  )

  const handleCancelOperation = useCallback(async () => {
    const cur = latestStateRef.current
    if (!cur.session || cur.sessionLocked || logoutInFlightRef.current) return
    if (cur.operationPhase === 'cancelling') return

    const canCancelCurrent =
      cur.operationPhase === 'hashing' ||
      cur.operationPhase === 'saving' ||
      (cur.draftPort !== null && cur.saveState.state === 'syncing')
    if (!canCancelCurrent) return

    const myScope = cur.sessionScopeKey
    const myEpoch = cur.scopeEpoch
    const myDraftId = cur.draftId
    const versionToCancel = cur.committedVersion
    const shouldCancelRemoteSync =
      cur.operationPhase === 'idle' &&
      cur.draftPort !== null &&
      cur.saveState.state === 'syncing' &&
      versionToCancel > 0

    if (abortControllerRef.current !== null) {
      abortControllerRef.current.abort(createAbortReason('Cancelled by user'))
      abortControllerRef.current = null
    }
    opSeqRef.current += 1
    const myCancelSeq = opSeqRef.current

    setHashingProgress(null)
    setActionError(null)

    if (shouldCancelRemoteSync && cur.draftPort !== null) {
      latestStateRef.current = {
        ...cur,
        operationPhase: 'cancelling',
      }
      setOperationPhase('cancelling')

      let notifySessionExpired = false

      try {
        await cur.draftPort.cancel(myDraftId, versionToCancel)
        if (!isOpCurrent(myScope, myEpoch, myDraftId, myCancelSeq) || latestStateRef.current.sessionLocked) {
          return
        }
        const live = latestStateRef.current
        latestStateRef.current = {
          ...live,
          operationPhase: 'idle',
        }
        setOperationPhase('idle')
        if (
          live.committedVersion === versionToCancel &&
          live.saveState.state !== 'synced' &&
          live.saveState.state !== 'failed' &&
          live.saveState.state !== 'conflict'
        ) {
          setStatusNotice('已停止本次发送，原输入与原件清单已完整保留。')
        }
      } catch (err) {
        if (!isOpCurrent(myScope, myEpoch, myDraftId, myCancelSeq) || latestStateRef.current.sessionLocked) {
          return
        }
        const live = latestStateRef.current
        const normalized = normalizeDraftError(err)
        if (normalized.sessionFatal) {
          markNativeRequestSettled(live.pendingNativeRequest, settledNativeRequestSeqsRef.current)
          const failedState: SaveState = {
            state: 'failed',
            code: normalized.code,
            localCopy: normalized.localCopyOverride ?? (live.committedVersion > 0),
          }
          latestStateRef.current = {
            ...live,
            saveState: failedState,
            operationPhase: 'idle',
            sessionLocked: true,
            pendingNativeRequest: null,
          }
          setSessionLocked(true)
          setSaveState(failedState)
          setOperationPhase('idle')
          setPendingNativeRequest(null)
          setActionError(normalized.message)
          notifySessionExpired = true
        } else if (
          live.committedVersion > versionToCancel ||
          (live.committedVersion === versionToCancel && live.saveState.state === 'synced')
        ) {
          latestStateRef.current = {
            ...live,
            operationPhase: 'idle',
          }
          setOperationPhase('idle')
        } else {
          latestStateRef.current = {
            ...live,
            operationPhase: 'idle',
          }
          setOperationPhase('idle')
          setActionError(normalized.message)
        }
      }

      if (notifySessionExpired) {
        safeInvokeObserver(callbacksRef.current.onSessionExpired)
      }
      return
    }

    latestStateRef.current = {
      ...cur,
      operationPhase: 'idle',
    }
    setOperationPhase('idle')
    setStatusNotice('已取消本次保存，原输入与原件清单已完整保留。')
  }, [isOpCurrent])

  const handleRetry = useCallback(async () => {
    const cur = latestStateRef.current
    if (cur.operationPhase !== 'idle' || cur.sessionLocked || logoutInFlightRef.current) return

    if (!cur.session) {
      setActionError('当前未登录，请先登录后重试。')
      return
    }

    if (!cur.draftPort) {
      const failedState: SaveState = {
        state: 'failed',
        code: 'LOCAL_WRITE_FAILED',
        localCopy: false,
      }
      latestStateRef.current = {
        ...cur,
        saveState: failedState,
      }
      setSaveState(failedState)
      setActionError(NO_PORT_NOTICE)
      return
    }

    if (cur.committedVersion > 0 && !cur.dirtySinceCommit && cur.saveState.state !== 'unsaved') {
      const myScope = cur.sessionScopeKey
      const myEpoch = cur.scopeEpoch
      const myDraftId = cur.draftId
      const preRetrySaveState = cur.saveState
      const preRetryVersion = cur.committedVersion
      opSeqRef.current += 1
      const myOpSeq = opSeqRef.current

      latestStateRef.current = {
        ...cur,
        operationPhase: 'retrying',
      }
      setOperationPhase('retrying')
      setActionError(null)
      setStatusNotice(null)

      let notifySessionExpired = false

      try {
        await cur.draftPort.retry(myDraftId, cur.committedVersion)
        if (!isOpCurrent(myScope, myEpoch, myDraftId, myOpSeq) || latestStateRef.current.sessionLocked) {
          return
        }
        const live = latestStateRef.current
        latestStateRef.current = {
          ...live,
          operationPhase: 'idle',
        }
        setOperationPhase('idle')
        const portUpdatedDuringRetry =
          live.sessionLocked ||
          live.committedVersion !== preRetryVersion ||
          live.saveState !== preRetrySaveState ||
          live.saveState.state === 'synced'
        if (!portUpdatedDuringRetry) {
          setStatusNotice('已重新提交草稿同步请求，正在等待端口状态更新。')
        }
      } catch (err) {
        if (!isOpCurrent(myScope, myEpoch, myDraftId, myOpSeq) || latestStateRef.current.sessionLocked) {
          return
        }
        const live = latestStateRef.current
        const normalized = normalizeDraftError(err)

        if (normalized.cancelled) {
          latestStateRef.current = {
            ...live,
            operationPhase: 'idle',
          }
          setOperationPhase('idle')
          if (live.committedVersion === preRetryVersion && live.saveState.state !== 'synced') {
            setStatusNotice('已停止本次重试，原输入与原件清单已保留。')
          }
          return
        }

        if (normalized.sessionFatal) {
          markNativeRequestSettled(live.pendingNativeRequest, settledNativeRequestSeqsRef.current)
          const failedState: SaveState = {
            state: 'failed',
            code: normalized.code,
            localCopy: normalized.localCopyOverride ?? (live.committedVersion > 0),
          }
          latestStateRef.current = {
            ...live,
            saveState: failedState,
            operationPhase: 'idle',
            sessionLocked: true,
            pendingNativeRequest: null,
          }
          setSessionLocked(true)
          setSaveState(failedState)
          setOperationPhase('idle')
          setPendingNativeRequest(null)
          setDiscardDialogOpen(false)
          setActionError(normalized.message)
          notifySessionExpired = true
        } else if (
          live.committedVersion > preRetryVersion ||
          (live.committedVersion === preRetryVersion &&
            (live.saveState.state === 'synced' || live.saveState.state === 'conflict'))
        ) {
          // Stale retry failure MUST NEVER overwrite a newer version or same-version synced/conflict outcome.
          latestStateRef.current = {
            ...live,
            operationPhase: 'idle',
          }
          setOperationPhase('idle')
        } else if (
          normalized.code === 'VERSION_CONFLICT' &&
          normalized.conflict &&
          normalized.conflict.baseVersion <= preRetryVersion
        ) {
          const conflictState: SaveState = {
            state: 'conflict',
            baseVersion: normalized.conflict.baseVersion,
            currentVersion: normalized.conflict.currentVersion,
          }
          latestStateRef.current = {
            ...live,
            saveState: conflictState,
            operationPhase: 'idle',
          }
          setSaveState(conflictState)
          setOperationPhase('idle')
          setActionError(normalized.message)
        } else {
          const failedState: SaveState = {
            state: 'failed',
            code: normalized.code,
            localCopy: normalized.localCopyOverride ?? (live.committedVersion > 0),
          }
          latestStateRef.current = {
            ...live,
            saveState: failedState,
            operationPhase: 'idle',
          }
          setSaveState(failedState)
          setOperationPhase('idle')
          setActionError(normalized.message)
        }
      }

      if (notifySessionExpired) {
        safeInvokeObserver(callbacksRef.current.onSessionExpired)
      }
      return
    }

    const payload = buildSubmissionPayload(cur.draft, cur.limits)
    const hasSubmittable =
      payload.text.trim().length > 0 ||
      payload.managedFiles.length > 0 ||
      payload.externalRefs.length > 0
    const hasBlockingIssues =
      payload.invalidTextReason !== null ||
      payload.blockedHardLimitIds.length > 0 ||
      payload.awaitingPromptIds.length > 0 ||
      payload.invalidExternalFallbackIds.length > 0

    if (!hasSubmittable || hasBlockingIssues) {
      if (cur.viewMode !== 'capture') {
        openCaptureView()
      }
      setActionError(
        !hasSubmittable
          ? '当前草稿为空，请先输入文字、添加原件或登记位置后再保存。'
          : '当前草稿存在待确认或超限条目，请在录入清单中处理后再保存。',
      )
      return
    }

    await runSave(payload)
  }, [isOpCurrent, openCaptureView, runSave])

  const handleInspectConflict = useCallback(() => {
    const cur = latestStateRef.current
    if (cur.saveState.state !== 'conflict') return
    const snapshot: DraftSnapshot = {
      draftId: cur.draftId,
      version: Math.max(1, cur.committedVersion, cur.saveState.currentVersion),
      state: cur.saveState,
    }
    setStatusNotice(
      `版本冲突说明：本机基线 v${cur.saveState.baseVersion} 与服务器当前 v${cur.saveState.currentVersion} 均已完整保留，未覆盖或伪造新版本。`,
    )
    callbacksRef.current.onInspectConflict?.(snapshot)
  }, [])

  const handleDraftChange = useCallback((nextDraft: CaptureDraftState) => {
    const cur = latestStateRef.current
    if (
      !cur.session ||
      cur.operationPhase !== 'idle' ||
      cur.sessionLocked ||
      logoutInFlightRef.current
    ) {
      return
    }

    // Invalidate localFileId cache for any removed or replaced File items while preserving unchanged items' IDs.
    const nextFileById = new Map<string, File>()
    for (const item of nextDraft.items) {
      if (item.kind === 'file') {
        nextFileById.set(item.id, item.file)
      }
    }
    for (const prevItem of cur.draft.items) {
      if (prevItem.kind !== 'file') continue
      const nextFile = nextFileById.get(prevItem.id)
      if (nextFile === undefined || nextFile !== prevItem.file) {
        idMapRef.current.delete(prevItem.id)
      }
    }

    editSeqRef.current += 1
    const nextDirty =
      hasCaptureDraftContent(nextDraft) || cur.committedVersion > 0 || cur.loadedBaseVersion > 0
    const clearPendingRetake =
      cur.pendingNativeRequest !== null &&
      cur.pendingNativeRequest.kind === 'camera-retake' &&
      !nextFileById.has(cur.pendingNativeRequest.targetId)
    if (clearPendingRetake) {
      markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
    }
    const nextPendingNative = clearPendingRetake ? null : cur.pendingNativeRequest

    latestStateRef.current = {
      ...cur,
      draft: nextDraft,
      dirtySinceCommit: nextDirty,
      pendingNativeRequest: nextPendingNative,
    }
    setDraft(nextDraft)
    setDirtySinceCommit(nextDirty)
    if (clearPendingRetake) {
      setPendingNativeRequest(null)
      setStatusNotice((prev) =>
        cur.pendingNativeRequest !== null && prev === describePendingNativeWait(cur.pendingNativeRequest)
          ? null
          : prev,
      )
    }
    if (cur.saveState.state !== 'failed' && cur.saveState.state !== 'conflict') {
      setActionError(null)
    }
  }, [])

  const failNativeLauncherIfCurrent = useCallback((pending: PendingNativeCaptureRequest) => {
    const live = latestStateRef.current
    if (live.pendingNativeRequest?.requestId !== pending.requestId) return
    markNativeRequestSettled(pending, settledNativeRequestSeqsRef.current)
    latestStateRef.current = {
      ...live,
      pendingNativeRequest: null,
    }
    setPendingNativeRequest(null)
    setStatusNotice((prev) => (prev === describePendingNativeWait(pending) ? null : prev))
    setActionError(describeNativeFailure(pending.kind))
  }, [])

  const handleNativeCameraRequest = useCallback(
    (request: NativeCameraRequest) => {
      const cur = latestStateRef.current
      if (
        !cur.session ||
        cur.operationPhase !== 'idle' ||
        cur.sessionLocked ||
        logoutInFlightRef.current
      ) {
        return
      }
      markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
      nativeRequestSeqRef.current += 1
      const requestId = createNativeRequestId()
      const pending: PendingNativeCaptureRequest =
        request.mode === 'retake'
          ? {
              kind: 'camera-retake',
              requestId,
              sessionScopeKey: cur.sessionScopeKey,
              scopeEpoch: cur.scopeEpoch,
              draftId: cur.draftId,
              targetId: request.targetId,
              requestSeq: nativeRequestSeqRef.current,
            }
          : {
              kind: 'camera-append',
              requestId,
              sessionScopeKey: cur.sessionScopeKey,
              scopeEpoch: cur.scopeEpoch,
              draftId: cur.draftId,
              requestSeq: nativeRequestSeqRef.current,
            }
      latestStateRef.current = {
        ...cur,
        pendingNativeRequest: pending,
      }
      setPendingNativeRequest(pending)
      setStatusNotice(describePendingNativeWait(pending))
      safeInvokeObserver(() =>
        callbacksRef.current.onNativeCaptureRequested?.(Object.freeze({ ...pending })),
      )
      try {
        callbacksRef.current.onRequestNativeCamera?.(request)
      } catch {
        failNativeLauncherIfCurrent(pending)
      }
    },
    [failNativeLauncherIfCurrent],
  )

  const handleNativeAlbumRequest = useCallback(() => {
    const cur = latestStateRef.current
    if (
      !cur.session ||
      cur.operationPhase !== 'idle' ||
      cur.sessionLocked ||
      logoutInFlightRef.current
    ) {
      return
    }
    markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
    nativeRequestSeqRef.current += 1
    const pending: PendingNativeCaptureRequest = {
      kind: 'album',
      requestId: createNativeRequestId(),
      sessionScopeKey: cur.sessionScopeKey,
      scopeEpoch: cur.scopeEpoch,
      draftId: cur.draftId,
      requestSeq: nativeRequestSeqRef.current,
    }
    latestStateRef.current = {
      ...cur,
      pendingNativeRequest: pending,
    }
    setPendingNativeRequest(pending)
    setStatusNotice(describePendingNativeWait(pending))
    safeInvokeObserver(() =>
      callbacksRef.current.onNativeCaptureRequested?.(Object.freeze({ ...pending })),
    )
    try {
      callbacksRef.current.onRequestNativeAlbum?.()
    } catch {
      failNativeLauncherIfCurrent(pending)
    }
  }, [failNativeLauncherIfCurrent])

  const handleNativeFilesRequest = useCallback(() => {
    const cur = latestStateRef.current
    if (
      !cur.session ||
      cur.operationPhase !== 'idle' ||
      cur.sessionLocked ||
      logoutInFlightRef.current
    ) {
      return
    }
    markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
    nativeRequestSeqRef.current += 1
    const pending: PendingNativeCaptureRequest = {
      kind: 'files',
      requestId: createNativeRequestId(),
      sessionScopeKey: cur.sessionScopeKey,
      scopeEpoch: cur.scopeEpoch,
      draftId: cur.draftId,
      requestSeq: nativeRequestSeqRef.current,
    }
    latestStateRef.current = {
      ...cur,
      pendingNativeRequest: pending,
    }
    setPendingNativeRequest(pending)
    setStatusNotice(describePendingNativeWait(pending))
    safeInvokeObserver(() =>
      callbacksRef.current.onNativeCaptureRequested?.(Object.freeze({ ...pending })),
    )
    try {
      callbacksRef.current.onRequestNativeFiles?.()
    } catch {
      failNativeLauncherIfCurrent(pending)
    }
  }, [failNativeLauncherIfCurrent])

  // Imperative handle exposed via controllerRef for host/native bridge & test coordination.
  // Bound to (sessionScopeKey, renderedScopeEpoch, renderedDraftId) so stale handles across scope switches,
  // port swaps, draft clears, or unmount are completely inert.
  const handle = useMemo<CaptureWorkspaceHandle>(() => {
    const boundScopeKey = sessionScopeKey
    const boundEpoch = renderedScopeEpoch
    const boundDraftId = renderedDraftId
    const detachedSnapshot: CaptureWorkspaceStateSnapshot = Object.freeze({
      sessionScopeKey: boundScopeKey,
      viewMode: 'workbench',
      activeNav: 'workbench',
      draftId: '',
      committedVersion: 0,
      loadedBaseVersion: 0,
      dirtySinceCommit: false,
      saveState: UNSAVED_STATE,
      operationPhase: 'idle',
      hasDraftContent: false,
      managedItemCount: 0,
      externalItemCount: 0,
      sessionLocked: true,
      pendingNativeRequest: null,
      effectiveUnsyncedCount: undefined,
    })

    const isHandleCurrent = (): boolean =>
      mountedRef.current &&
      activeScopeRef.current === boundScopeKey &&
      activeEpochRef.current === boundEpoch &&
      activeDraftIdRef.current === boundDraftId

    return Object.freeze({
      getState: () =>
        isHandleCurrent() ? buildPublicSnapshot(latestStateRef.current) : detachedSnapshot,
      openCapture: (action, trigger) => {
        if (!isHandleCurrent()) return
        openCaptureView(action, trigger)
      },
      openAccount: (trigger) => {
        if (!isHandleCurrent()) return
        openAccountView(trigger)
      },
      returnToContext: () => {
        if (!isHandleCurrent()) return
        returnToContext()
      },
      addDraftFiles: (files, origin, binding?: DirectDraftFilesBinding) => {
        if (!isHandleCurrent() || logoutInFlightRef.current) return false
        const cur = latestStateRef.current
        if (!cur.session || cur.sessionLocked || cur.operationPhase !== 'idle') return false
        if (binding !== undefined) {
          if (typeof binding !== 'object' || binding === null) return false
          if (
            binding.sessionScopeKey !== undefined &&
            binding.sessionScopeKey !== cur.sessionScopeKey
          ) {
            return false
          }
          if (binding.draftId !== undefined && binding.draftId !== cur.draftId) {
            return false
          }
        }
        if (files.length === 0) return false
        const nextItems = appendFileItems(cur.draft.items, files, origin, cur.limits)
        const nextDraft: CaptureDraftState = { ...cur.draft, items: nextItems }
        editSeqRef.current += 1
        latestStateRef.current = {
          ...cur,
          draft: nextDraft,
          dirtySinceCommit: true,
        }
        setDraft(nextDraft)
        setDirtySinceCommit(true)
        setActionError(null)
        setStatusNotice(`已直接添加 ${files.length} 项原件至当前草稿，已保留原有文字与清单顺序。`)
        return true
      },
      appendCapturedFiles: (files, origin, binding) => {
        if (!isHandleCurrent() || logoutInFlightRef.current) return false
        const cur = latestStateRef.current
        if (!cur.session || cur.sessionLocked || cur.operationPhase !== 'idle') return false
        const expectedKind = nativeKindForAppendOrigin(origin)
        if (expectedKind === null) return false
        if (
          !isMatchingNativeRequestBinding(
            cur,
            cur.pendingNativeRequest,
            binding,
            expectedKind,
            settledNativeRequestSeqsRef.current,
          )
        ) {
          return false
        }
        markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
        const settledWaitNotice = describePendingNativeWait(cur.pendingNativeRequest)
        if (files.length === 0) {
          latestStateRef.current = { ...cur, pendingNativeRequest: null }
          setPendingNativeRequest(null)
          setStatusNotice((prev) => (prev === settledWaitNotice ? null : prev))
          return false
        }
        const nextItems = appendFileItems(cur.draft.items, files, origin, cur.limits)
        const nextDraft: CaptureDraftState = { ...cur.draft, items: nextItems }
        editSeqRef.current += 1
        latestStateRef.current = {
          ...cur,
          draft: nextDraft,
          dirtySinceCommit: true,
          pendingNativeRequest: null,
        }
        setDraft(nextDraft)
        setDirtySinceCommit(true)
        setPendingNativeRequest(null)
        setActionError(null)
        setStatusNotice(`已追加 ${files.length} 项原件至当前草稿，已保留原有文字与清单顺序。`)
        return true
      },
      replaceCapturedFile: (targetId, file, origin, binding) => {
        if (!isHandleCurrent() || logoutInFlightRef.current) return false
        const cur = latestStateRef.current
        if (!cur.session || cur.sessionLocked || cur.operationPhase !== 'idle') return false
        if (origin !== 'camera') return false
        if (
          !isMatchingNativeRequestBinding(
            cur,
            cur.pendingNativeRequest,
            binding,
            'camera-retake',
            settledNativeRequestSeqsRef.current,
            targetId,
          )
        ) {
          return false
        }
        markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
        const settledWaitNotice = describePendingNativeWait(cur.pendingNativeRequest)
        const targetExists = cur.draft.items.some(
          (item) => item.kind === 'file' && item.id === targetId,
        )
        if (!targetExists) {
          latestStateRef.current = { ...cur, pendingNativeRequest: null }
          setPendingNativeRequest(null)
          setStatusNotice((prev) => (prev === settledWaitNotice ? null : prev))
          return false
        }
        idMapRef.current.delete(targetId)
        const nextItems = replaceFileItem(cur.draft.items, targetId, file, origin, cur.limits)
        const nextDraft: CaptureDraftState = { ...cur.draft, items: nextItems }
        editSeqRef.current += 1
        latestStateRef.current = {
          ...cur,
          draft: nextDraft,
          dirtySinceCommit: true,
          pendingNativeRequest: null,
        }
        setDraft(nextDraft)
        setDirtySinceCommit(true)
        setPendingNativeRequest(null)
        setActionError(null)
        setStatusNotice(`已替换为「${file.name}」，其余文字与原件保持不变。`)
        return true
      },
      notifyNativeRequestCancelled: (kind, binding) => {
        if (!isHandleCurrent() || logoutInFlightRef.current) return false
        const cur = latestStateRef.current
        if (!cur.session || cur.sessionLocked) return false
        if (
          !isMatchingNativeRequestBinding(
            cur,
            cur.pendingNativeRequest,
            binding,
            kind,
            settledNativeRequestSeqsRef.current,
          )
        ) {
          return false
        }
        markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
        latestStateRef.current = {
          ...cur,
          pendingNativeRequest: null,
        }
        setPendingNativeRequest(null)
        setStatusNotice(describeNativeCancelNotice(kind))
        return true
      },
      notifyNativeRequestFailed: (kind, code, binding) => {
        if (!isHandleCurrent() || logoutInFlightRef.current) return false
        const cur = latestStateRef.current
        if (!cur.session || cur.sessionLocked) return false
        if (
          !isMatchingNativeRequestBinding(
            cur,
            cur.pendingNativeRequest,
            binding,
            kind,
            settledNativeRequestSeqsRef.current,
          )
        ) {
          return false
        }
        markNativeRequestSettled(cur.pendingNativeRequest, settledNativeRequestSeqsRef.current)
        latestStateRef.current = {
          ...cur,
          pendingNativeRequest: null,
        }
        setPendingNativeRequest(null)
        setActionError(describeNativeFailure(kind, code))
        return true
      },
      startNewDraft: () => {
        if (!isHandleCurrent() || logoutInFlightRef.current) return
        startNewDraftInternal(false)
      },
    })
  }, [
    sessionScopeKey,
    renderedScopeEpoch,
    renderedDraftId,
    openAccountView,
    openCaptureView,
    returnToContext,
    startNewDraftInternal,
  ])

  useImperativeHandle(controllerRef, () => handle, [handle])

  // Unsynced logout coordination shared by both workspace LogoutSplitDialog and AccountView.
  const handleGoToSync = useCallback(() => {
    if (!mountedRef.current || logoutInFlightRef.current) return
    setLogoutDialogOpen(false)
    setLogoutError(null)
    setDiscardDialogOpen(false)
    setMoreDialogOpen(false)
    const cur = latestStateRef.current
    if (!cur.session) return

    const canAutoRetry =
      cur.draftPort !== null &&
      !cur.sessionLocked &&
      cur.operationPhase === 'idle' &&
      (cur.saveState.state === 'failed' ||
        cur.saveState.state === 'partial' ||
        cur.saveState.state === 'local') &&
      (cur.committedVersion > 0 || hasCaptureDraftContent(cur.draft))

    const alreadyInCapture = cur.viewMode === 'capture'

    if (!canAutoRetry) {
      setStatusNotice('已返回草稿录入视图，请先保存或核对未同步内容后再退出登录。')
      if (alreadyInCapture) {
        shouldFocusSaveOnCaptureRef.current = false
        if (!focusCaptureSaveOrRetryTarget()) {
          captureHeadingRef.current?.focus()
        }
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          const scheduledEpoch = activeEpochRef.current
          window.requestAnimationFrame(() => {
            if (
              !mountedRef.current ||
              activeEpochRef.current !== scheduledEpoch ||
              latestStateRef.current.viewMode !== 'capture'
            ) {
              return
            }
            if (!focusCaptureSaveOrRetryTarget()) {
              captureHeadingRef.current?.focus()
            }
          })
        }
      } else {
        shouldFocusSaveOnCaptureRef.current = true
        openCaptureView()
      }
      return
    }

    shouldFocusSaveOnCaptureRef.current = false
    if (!alreadyInCapture) {
      openCaptureView()
    }
    void handleRetry()
  }, [focusCaptureSaveOrRetryTarget, handleRetry, openCaptureView])

  const abortInFlightForLogout = useCallback(() => {
    if (abortControllerRef.current !== null) {
      abortControllerRef.current.abort(createAbortReason('Logging out'))
      abortControllerRef.current = null
    }
    opSeqRef.current += 1
    latestStateRef.current = {
      ...latestStateRef.current,
      operationPhase: 'idle',
    }
    setOperationPhase('idle')
    setHashingProgress(null)
  }, [])

  const handleWorkspaceLogout = useCallback(
    async (choice: LogoutChoice) => {
      if (logoutInFlightRef.current) return
      const logoutHandler = callbacksRef.current.onLogout
      if (typeof logoutHandler !== 'function') {
        setLogoutError(NO_LOGOUT_HOST_NOTICE)
        return
      }
      const cur = latestStateRef.current
      const startedScope = cur.sessionScopeKey
      const startedDraftId = cur.draftId
      logoutSeqRef.current += 1
      const myLogoutSeq = logoutSeqRef.current

      logoutInFlightRef.current = true
      abortInFlightForLogout()
      setLogoutSubmitting(true)
      setLogoutError(null)

      try {
        await logoutHandler(choice)
        if (
          !mountedRef.current ||
          activeScopeRef.current !== startedScope ||
          logoutSeqRef.current !== myLogoutSeq
        ) {
          return
        }
        setLogoutDialogOpen(false)
        if (
          choice === 'clear-local' &&
          activeScopeRef.current === startedScope &&
          activeDraftIdRef.current === startedDraftId
        ) {
          startNewDraftInternal(false, true)
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          activeScopeRef.current !== startedScope ||
          logoutSeqRef.current !== myLogoutSeq
        ) {
          return
        }
        setLogoutError(mapAccountError(err, 'logout'))
      } finally {
        if (logoutSeqRef.current === myLogoutSeq) {
          logoutInFlightRef.current = false
        }
        if (
          mountedRef.current &&
          activeScopeRef.current === startedScope &&
          logoutSeqRef.current === myLogoutSeq
        ) {
          setLogoutSubmitting(false)
        }
      }
    },
    [abortInFlightForLogout, startNewDraftInternal],
  )

  const handleAccountViewLogout = useCallback(
    async (choice: LogoutChoice) => {
      if (logoutInFlightRef.current) {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const logoutHandler = callbacksRef.current.onLogout
      if (typeof logoutHandler !== 'function') {
        throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
      }
      const cur = latestStateRef.current
      const startedScope = cur.sessionScopeKey
      const startedDraftId = cur.draftId
      logoutSeqRef.current += 1
      const myLogoutSeq = logoutSeqRef.current

      logoutInFlightRef.current = true
      abortInFlightForLogout()
      try {
        await logoutHandler(choice)
        if (
          !mountedRef.current ||
          activeScopeRef.current !== startedScope ||
          logoutSeqRef.current !== myLogoutSeq
        ) {
          return
        }
        if (
          choice === 'clear-local' &&
          activeScopeRef.current === startedScope &&
          activeDraftIdRef.current === startedDraftId
        ) {
          startNewDraftInternal(false, true)
        }
      } finally {
        if (logoutSeqRef.current === myLogoutSeq) {
          logoutInFlightRef.current = false
        }
      }
    },
    [abortInFlightForLogout, startNewDraftInternal],
  )

  const handleWorkbenchNavigate = useCallback((nextNav: NavId) => {
    setNavStack((stack) => {
      const current = stack[stack.length - 1] ?? 'workbench'
      if (current === nextNav) return stack
      return [...stack, nextNav]
    })
  }, [])

  const handleWorkbenchBack = useCallback(() => {
    setNavStack((stack) => (stack.length > 1 ? stack.slice(0, -1) : ['workbench']))
  }, [])

  const handleWorkbenchReturnHome = useCallback(() => {
    setNavStack(['workbench'])
  }, [])

  const handleMobileTabAction = useCallback(
    (tab: MobileTabId, trigger: HTMLButtonElement) => {
      if (tab === 'add') {
        openCaptureView(undefined, trigger)
      } else if (tab === 'more') {
        setMoreReturnFocus(trigger)
        setMoreDialogOpen(true)
      }
    },
    [openCaptureView],
  )

  const handleSearchSubmit = useCallback((query: string) => {
    const trimmed = query.trim()
    if (callbacksRef.current.onSearchSubmit) {
      callbacksRef.current.onSearchSubmit(query)
      return
    }
    setSearchFeedback(
      trimmed
        ? `已收到查找关键词「${trimmed}」，当前工作区尚未接入远端查询，已保留输入内容。`
        : '请输入关键词后再查找。',
    )
  }, [])

  const handleOpenPending = useCallback(
    (id: string, trigger: HTMLButtonElement) => {
      if (id === `active-draft:${latestStateRef.current.draftId}`) {
        openCaptureView(undefined, trigger)
        return
      }
      callbacksRef.current.onOpenPending?.(id, trigger)
    },
    [openCaptureView],
  )

  const syncRefsNode = (
    <SyncWorkspaceRefs
      sessionScopeKey={sessionScopeKey}
      scopeEpoch={renderedScopeEpoch}
      draftId={renderedDraftId}
      latestState={latestState}
      callbacks={latestCallbacks}
      mountedRef={mountedRef}
      activeScopeRef={activeScopeRef}
      lastCommittedScopeRef={lastCommittedScopeRef}
      activeEpochRef={activeEpochRef}
      lastCommittedEpochRef={lastCommittedEpochRef}
      activeDraftIdRef={activeDraftIdRef}
      opSeqRef={opSeqRef}
      editSeqRef={editSeqRef}
      committedEditSeqRef={committedEditSeqRef}
      logoutSeqRef={logoutSeqRef}
      logoutInFlightRef={logoutInFlightRef}
      settledNativeRequestSeqsRef={settledNativeRequestSeqsRef}
      abortControllerRef={abortControllerRef}
      idMapRef={idMapRef}
      returnFocusElRef={returnFocusElRef}
      returnFocusSelectorRef={returnFocusSelectorRef}
      shouldRestoreFocusOnWorkbenchRef={shouldRestoreFocusOnWorkbenchRef}
      shouldFocusSaveOnCaptureRef={shouldFocusSaveOnCaptureRef}
      latestStateRef={latestStateRef}
      callbacksRef={callbacksRef}
    />
  )

  // Signed-out boundary: zero workbench/capture UI leakage and zero DraftPort subscriptions.
  if (!session) {
    return (
      <div
        className={`${styles.root} ${styles.signedOutShell}`}
        data-workspace-state="signed-out"
        data-session-scope={sessionScopeKey}
      >
        {syncRefsNode}
        <div className={styles.signedOutInner}>
          <header className={styles.signedOutHeader}>
            <p className={styles.signedOutEyebrow}>实验手记 · 溯光·格物</p>
            <h1 className={styles.signedOutTitle}>私人实验记录空间</h1>
          </header>
          <main id="eln-main-content" lang="zh-CN">
            <AccountView
              {...accountProps}
              session={null}
              sessionGeneration={sessionGeneration}
              offline={offline}
            />
          </main>
        </div>
      </div>
    )
  }

  const isBusy = renderedOperationPhase !== 'idle'
  const canRetry =
    !isBusy &&
    !renderedSessionLocked &&
    draftPort !== null &&
    (renderedSaveState.state === 'failed' ||
      renderedSaveState.state === 'partial' ||
      renderedSaveState.state === 'local')

  const showCancelOpButton =
    !renderedSessionLocked &&
    (renderedOperationPhase === 'hashing' ||
      renderedOperationPhase === 'saving' ||
      (draftPort !== null && renderedSaveState.state === 'syncing'))

  const captureInstanceKey = JSON.stringify([sessionScopeKey, renderedDraftId])
  const hasLogoutHost = typeof onLogout === 'function'

  const mergedPendingItems = mergePendingItemsWithDraft(pendingItems, {
    draftId: renderedDraftId,
    hasDraftContent,
    committedVersion: renderedCommittedVersion,
    dirtySinceCommit: renderedDirtySinceCommit,
    saveState: renderedSaveState,
    sessionLocked: renderedSessionLocked,
  })

  const saveStatusDetail =
    draftPort === null
      ? NO_PORT_NOTICE
      : renderedActionError &&
          (renderedSaveState.state === 'failed' || renderedSaveState.state === 'conflict')
        ? renderedActionError
        : undefined

  const openLogoutDialogFrom = (trigger: HTMLButtonElement) => {
    setLogoutReturnFocus(trigger)
    setLogoutError(null)
    setLogoutDialogOpen(true)
  }

  const positiveUnsynced =
    typeof effectiveUnsyncedCount === 'number' &&
    Number.isSafeInteger(effectiveUnsyncedCount) &&
    effectiveUnsyncedCount > 0
      ? effectiveUnsyncedCount
      : null

  const logoutSplitDialogNode = (
    <LogoutSplitDialog
      open={renderedLogoutDialogOpen}
      unsyncedCount={effectiveUnsyncedCount}
      sessionKey={sessionScopeKey}
      offline={offline}
      busy={renderedLogoutSubmitting}
      errorMessage={renderedLogoutError ?? (!hasLogoutHost ? NO_LOGOUT_HOST_NOTICE : undefined)}
      returnFocusTo={logoutReturnFocus}
      onClose={() => {
        if (renderedLogoutSubmitting) return
        setLogoutDialogOpen(false)
        setLogoutError(null)
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          const scheduledEpoch = activeEpochRef.current
          window.requestAnimationFrame(() => {
            if (!mountedRef.current || activeEpochRef.current !== scheduledEpoch) return
            const active =
              document.activeElement instanceof HTMLElement ? document.activeElement : null
            if (!active || active === document.body || !isFocusableVisible(active)) {
              const fallback = findCurrentViewFallbackFocusTarget()
              fallback?.focus()
            }
          })
        }
      }}
      onGoToSync={handleGoToSync}
      onLogout={handleWorkspaceLogout}
    />
  )

  // Account subview
  if (renderedViewMode === 'account') {
    return (
      <div
        className={`${styles.root} ${styles.subviewShell}`}
        data-workspace-state="account"
        data-session-scope={sessionScopeKey}
      >
        {syncRefsNode}
        <header className={styles.subviewHeader}>
          <div className={styles.subviewHeaderInner}>
            <div className={styles.subviewLeading}>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={returnToContext}
              >
                <BackIcon size={18} />
                <span>返回工作台</span>
              </button>
              <div className={styles.headingGroup}>
                <p className={styles.eyebrow}>
                  私人空间 · {formatShortId(session.spaceId)}
                </p>
                <h1 ref={accountHeadingRef} tabIndex={-1} className={styles.pageTitle}>
                  账号与会话
                </h1>
              </div>
            </div>
            <div className={styles.subviewActions}>
              {hasDraftContent ? (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={() => openCaptureView()}
                >
                  回到当前草稿
                </button>
              ) : null}
            </div>
          </div>
        </header>

        <main id="eln-main-content" className={styles.subviewMain} lang="zh-CN">
          <div className={styles.subviewMainInner}>
            {!hasLogoutHost ? (
              <div className={styles.warningCard} role="note" data-testid="no-logout-host-notice">
                <span>{NO_LOGOUT_HOST_NOTICE}</span>
              </div>
            ) : null}
            <AccountView
              {...accountProps}
              session={session}
              sessionGeneration={sessionGeneration}
              offline={offline}
              saveState={renderedSaveState}
              saveStateDetail={saveStatusDetail}
              unsyncedCount={effectiveUnsyncedCount}
              onRetrySave={canRetry ? () => void handleRetry() : undefined}
              onInspectConflict={
                renderedSaveState.state === 'conflict' ? handleInspectConflict : undefined
              }
              onGoToSync={handleGoToSync}
              onLogout={handleAccountViewLogout}
            />
          </div>
        </main>
      </div>
    )
  }

  // Capture workspace subview
  if (renderedViewMode === 'capture') {
    const captureHeading =
      renderedCaptureEntryAction !== null
        ? CAPTURE_ACTION_HEADINGS[renderedCaptureEntryAction]
        : '快速录入与原件草稿'

    const isDeterminateProgress =
      renderedOperationPhase === 'hashing' &&
      renderedHashingProgress !== null &&
      renderedHashingProgress.totalSlots > 0

    const progressMax =
      isDeterminateProgress && renderedHashingProgress !== null
        ? Math.max(1, renderedHashingProgress.totalSlots * 100)
        : 100

    const progressValue =
      isDeterminateProgress && renderedHashingProgress !== null
        ? Math.min(
            progressMax,
            renderedHashingProgress.slotIndex * 100 +
              (renderedHashingProgress.slotTotalBytes > 0
                ? Math.round(
                    (renderedHashingProgress.slotBytesRead /
                      renderedHashingProgress.slotTotalBytes) *
                      100,
                  )
                : 100),
          )
        : 0

    const progressLabelText =
      renderedOperationPhase === 'hashing'
        ? renderedHashingProgress !== null && renderedHashingProgress.totalSlots > 0
          ? `正在计算原件 SHA-256 摘要（第 ${Math.min(
              renderedHashingProgress.slotIndex + 1,
              renderedHashingProgress.totalSlots,
            )}/${renderedHashingProgress.totalSlots} 项）`
          : '正在准备与校验原件清单…'
        : renderedOperationPhase === 'saving'
          ? '正在写入本机草稿并等待回执…'
          : renderedOperationPhase === 'retrying'
            ? '正在重新提交草稿…'
            : '正在停止本次操作…'

    const submitLabel =
      renderedOperationPhase === 'hashing'
        ? '正在校验原件…'
        : renderedOperationPhase === 'saving'
          ? '正在保存草稿…'
          : renderedOperationPhase === 'retrying'
            ? '正在重试…'
            : renderedOperationPhase === 'cancelling'
              ? '正在取消…'
              : '保存草稿'

    return (
      <div
        className={`${styles.root} ${styles.subviewShell}`}
        data-workspace-state="capture"
        data-session-scope={sessionScopeKey}
        data-draft-id={renderedDraftId}
        data-operation-phase={renderedOperationPhase}
      >
        {syncRefsNode}
        <header className={styles.subviewHeader}>
          <div className={styles.subviewHeaderInner}>
            <div className={styles.subviewLeading}>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={isBusy}
                onClick={handleCaptureHeaderBack}
              >
                <BackIcon size={18} />
                <span>返回工作台</span>
              </button>
              <div className={styles.headingGroup}>
                <p className={styles.eyebrow}>
                  草稿 {formatShortId(renderedDraftId)}
                  {renderedCommittedVersion > renderedLoadedBaseVersion
                    ? ` · 已载入 v${renderedLoadedBaseVersion} / 当前 v${renderedCommittedVersion}`
                    : renderedCommittedVersion > 0
                      ? ` · v${renderedCommittedVersion}`
                      : ' · 未提交'}
                  {renderedDirtySinceCommit ? ' · 有未保存修改' : ''}
                </p>
                <h1 ref={captureHeadingRef} tabIndex={-1} className={styles.pageTitle}>
                  {captureHeading}
                </h1>
              </div>
            </div>

            <div className={styles.subviewActions}>
              <button
                type="button"
                className={styles.dangerOutlineBtn}
                disabled={!hasDraftContent || isBusy || renderedSessionLocked}
                onClick={(event) => {
                  setDiscardReturnFocus(event.currentTarget)
                  setDiscardDialogOpen(true)
                }}
              >
                清空当前草稿
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                data-workspace-action="account"
                onClick={(event) => openAccountView(event.currentTarget)}
              >
                账号与会话
              </button>
              <button
                type="button"
                className={styles.dangerOutlineBtn}
                data-workspace-action="logout"
                onClick={(event) => openLogoutDialogFrom(event.currentTarget)}
              >
                <span>退出登录</span>
                {positiveUnsynced !== null ? (
                  <span className={styles.badgeCount}>未同步 {positiveUnsynced}</span>
                ) : null}
              </button>
            </div>
          </div>
        </header>

        <main
          ref={captureMainRef}
          id="eln-main-content"
          className={styles.subviewMain}
          lang="zh-CN"
        >
          <div className={styles.subviewMainInner}>
            <SaveStatus
              value={renderedSaveState}
              detail={saveStatusDetail}
              onRetry={canRetry ? () => void handleRetry() : undefined}
              onInspectConflict={
                renderedSaveState.state === 'conflict' ? handleInspectConflict : undefined
              }
            />

            {draftPort === null ? (
              <div className={styles.warningCard} role="note" data-testid="no-draft-port-notice">
                <span>{NO_PORT_NOTICE}</span>
              </div>
            ) : null}

            {renderedCommittedVersion > renderedLoadedBaseVersion && !renderedSessionLocked ? (
              <div
                className={styles.warningCard}
                role="status"
                data-testid="stale-baseline-notice"
              >
                <span>
                  检测到该草稿已有更新版本（v{renderedCommittedVersion}），但当前编辑区仍显示本机已载入的 v{renderedLoadedBaseVersion} 内容；继续保存将以基线 v{renderedLoadedBaseVersion} 校验提交，避免覆盖未载入的更新内容。
                </span>
              </div>
            ) : null}

            {offline ? (
              <div className={styles.noticeCard} role="status">
                当前处于离线状态：提交后仅写入本机草稿，恢复联网后将继续同步至服务器。
              </div>
            ) : null}

            {renderedSessionLocked ? (
              <div className={styles.alertCard} role="alert" data-testid="session-locked-banner">
                <p className={styles.alertText}>
                  当前账号会话已失效或无权写入，请重新登录原账号后再继续；已输入文字与原件清单仍完整保留在当前视图中。
                </p>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={(event) => openAccountView(event.currentTarget)}
                >
                  前往账号与会话
                </button>
              </div>
            ) : null}

            {renderedPendingNativeRequest !== null ? (
              <div
                className={styles.noticeCard}
                role="status"
                aria-live="polite"
                data-testid="pending-native-request"
              >
                {describePendingNativeWait(renderedPendingNativeRequest)}
              </div>
            ) : null}

            {isBusy ? (
              <div className={styles.progressCard} data-testid="capture-operation-progress">
                <div className={styles.progressTop}>
                  <label htmlFor={progressId} className={styles.progressLabel}>
                    {progressLabelText}
                  </label>
                  {showCancelOpButton ? (
                    <button
                      type="button"
                      className={styles.dangerOutlineBtn}
                      onClick={() => void handleCancelOperation()}
                    >
                      停止本次保存
                    </button>
                  ) : null}
                </div>
                <progress
                  id={progressId}
                  className={styles.progressBar}
                  {...(isDeterminateProgress
                    ? { max: progressMax, value: progressValue }
                    : {})}
                />
                {renderedOperationPhase === 'hashing' && renderedHashingProgress !== null ? (
                  <p className={styles.progressDetail}>
                    已读取 {formatBytes(renderedHashingProgress.slotBytesRead)} /{' '}
                    {formatBytes(renderedHashingProgress.slotTotalBytes)}（不改写原件字节）
                  </p>
                ) : null}
              </div>
            ) : renderedSaveState.state === 'syncing' && showCancelOpButton ? (
              <div className={styles.statusActionsBar}>
                <p className={styles.statusMetaText}>
                  草稿正在后台同步发送中；如需中止发送，原输入与原件清单均会保留。
                </p>
                <button
                  type="button"
                  className={styles.dangerOutlineBtn}
                  onClick={() => void handleCancelOperation()}
                >
                  取消本次发送
                </button>
              </div>
            ) : null}

            {!isBusy &&
            !renderedSessionLocked &&
            draftPort !== null &&
            (renderedSaveState.state === 'partial' || renderedSaveState.state === 'local') ? (
              <div className={styles.statusActionsBar}>
                <p className={styles.statusMetaText}>
                  {renderedSaveState.state === 'partial'
                    ? `当前仍有 ${renderedSaveState.pendingCount} 项附件等待上传核验，可手动触发重试同步。`
                    : '当前草稿仅保存在本机，可手动触发重试同步至服务器。'}
                </p>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  data-testid="workspace-retry-btn"
                  data-workspace-action="retry-sync"
                  onClick={() => void handleRetry()}
                >
                  重试同步
                </button>
              </div>
            ) : null}

            {renderedActionError !== null ? (
              <div className={styles.alertCard} role="alert" data-testid="workspace-action-error">
                <p className={styles.alertText}>{renderedActionError}</p>
                {canRetry ? (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    data-testid={
                      renderedSaveState.state === 'failed' ? 'workspace-retry-btn' : undefined
                    }
                    data-workspace-action="retry-alert"
                    onClick={() => void handleRetry()}
                  >
                    立即重试保存
                  </button>
                ) : null}
              </div>
            ) : null}

            {renderedStatusNotice !== null ? (
              <div
                className={styles.noticeCard}
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-testid="workspace-status-notice"
              >
                {renderedStatusNotice}
              </div>
            ) : null}

            <CapturePreview
              key={captureInstanceKey}
              draftKey={captureInstanceKey}
              value={renderedDraft}
              onChange={handleDraftChange}
              onSubmit={handleCaptureSubmit}
              onCancel={returnToContext}
              limits={limits}
              cameraPermission={cameraPermission}
              onRequestNativeCamera={onRequestNativeCamera ? handleNativeCameraRequest : undefined}
              onRequestNativeAlbum={onRequestNativeAlbum ? handleNativeAlbumRequest : undefined}
              onRequestNativeFiles={onRequestNativeFiles ? handleNativeFilesRequest : undefined}
              heading="添加到当前草稿"
              submitLabel={submitLabel}
              saving={!renderedSessionLocked && !renderedLogoutSubmitting &&
                (renderedOperationPhase === 'hashing' || renderedOperationPhase === 'saving')}
              disabled={isBusy || renderedSessionLocked || renderedLogoutSubmitting}
            />
          </div>
        </main>

        <Dialog
          open={renderedDiscardDialogOpen}
          title="确认清空当前草稿？"
          description="清空后将放弃当前视图中的文字说明、待传原件与位置引用，并新建一份空白草稿。已同步的正式记录不受影响。"
          dismissible={!isBusy}
          initialFocusRef={keepEditingBtnRef}
          returnFocusTo={discardReturnFocus}
          getFallbackFocusTarget={() => captureHeadingRef.current}
          onClose={() => setDiscardDialogOpen(false)}
          footer={
            <div className={styles.dialogFooter}>
              <button
                ref={keepEditingBtnRef}
                type="button"
                className={styles.secondaryBtn}
                onClick={() => setDiscardDialogOpen(false)}
              >
                继续编辑
              </button>
              <button
                type="button"
                className={styles.dangerBtn}
                onClick={() => startNewDraftInternal(true)}
              >
                确认清空
              </button>
            </div>
          }
        >
          <div className={styles.dialogBody}>
            <p>当前草稿内容尚未正式归档，清空后无法从本视图直接撤回。</p>
            <p>如果只是想先返回工作台，请点击「继续编辑」，再使用「取消」或「返回工作台」，您的输入与原件将被保留。</p>
          </div>
        </Dialog>

        {logoutSplitDialogNode}
      </div>
    )
  }

  // Default signed-in Workbench view
  const workbenchUtilityBanner = (
    <div className={styles.workbenchBannerStack}>
      <div className={styles.workspaceUtilityBar} data-testid="workspace-utility-bar">
        <div className={styles.workspaceUtilityMeta}>
          <span className={styles.scopePill}>
            私人空间 · {formatShortId(session.spaceId)}
          </span>
          {positiveUnsynced !== null ? (
            <span className={styles.unsyncedPill}>未同步 {positiveUnsynced} 项</span>
          ) : null}
          {offline ? <span className={styles.offlinePill}>离线模式</span> : null}
        </div>
        <div className={styles.workspaceUtilityActions}>
          {hasDraftContent ? (
            <button
              type="button"
              className={styles.primaryBtn}
              data-workspace-action="resume-draft"
              onClick={(event) => openCaptureView(undefined, event.currentTarget)}
            >
              继续编辑草稿
            </button>
          ) : null}
          <button
            type="button"
            className={styles.secondaryBtn}
            data-workspace-action="account"
            onClick={(event) => openAccountView(event.currentTarget)}
          >
            账号与会话
          </button>
          <button
            type="button"
            className={styles.dangerOutlineBtn}
            data-workspace-action="logout"
            onClick={(event) => openLogoutDialogFrom(event.currentTarget)}
          >
            <span>退出登录</span>
            {positiveUnsynced !== null ? (
              <span className={styles.badgeCount}>{positiveUnsynced}</span>
            ) : null}
          </button>
        </div>
      </div>

      {renderedStatusNotice !== null ? (
        <div
          className={styles.noticeCard}
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="workspace-status-notice"
        >
          {renderedStatusNotice}
        </div>
      ) : null}

      {renderedSearchFeedback !== null ? (
        <p className={styles.searchNotice} role="status">
          {renderedSearchFeedback}
        </p>
      ) : null}
    </div>
  )

  const sidebarFooterNode = (
    <div className={styles.sidebarFooterCard}>
      <p className={styles.sidebarFooterTitle}>私人空间 · 严格隔离</p>
      <p className={styles.sidebarFooterMeta}>账号 {formatShortId(session.userId)}</p>
      <p className={styles.sidebarFooterMeta}>
        {positiveUnsynced !== null ? `本机未同步：${positiveUnsynced} 项` : '本机草稿通道就绪'}
      </p>
    </div>
  )

  return (
    <div
      className={styles.root}
      data-workspace-state="workbench"
      data-session-scope={sessionScopeKey}
      data-draft-id={renderedDraftId}
    >
      {syncRefsNode}
      <WorkbenchView
        session={session}
        saveState={renderedSaveState}
        saveDetail={saveStatusDetail}
        activeNav={activeNav}
        navItems={navItems}
        pinnedViews={pinnedViews}
        recentItems={recentItems}
        pendingItems={mergedPendingItems}
        searchQuery={renderedSearchQuery}
        statusNote={draftPort === null ? NO_PORT_NOTICE : undefined}
        showBack={renderedNavStack.length > 1}
        sidebarFooter={sidebarFooterNode}
        searchBanner={workbenchUtilityBanner}
        onNavigate={handleWorkbenchNavigate}
        onMobileTabAction={handleMobileTabAction}
        onSelectPinnedView={onSelectPinnedView}
        onSearchChange={setSearchQuery}
        onSearchSubmit={handleSearchSubmit}
        onPrimaryAction={(trigger) => openCaptureView('manual', trigger)}
        onCaptureSelect={(action, trigger) => openCaptureView(action, trigger)}
        onOpenRecent={onOpenRecent}
        onOpenPending={handleOpenPending}
        onRetrySync={canRetry ? () => void handleRetry() : undefined}
        onInspectConflict={
          renderedSaveState.state === 'conflict' ? handleInspectConflict : undefined
        }
        onBack={handleWorkbenchBack}
        onReturnWorkbench={handleWorkbenchReturnHome}
      />

      <Dialog
        open={renderedMoreDialogOpen}
        title="更多入口"
        description="移动端快捷切换空间导航、账号管理与安全退出。"
        initialFocusRef={moreCloseBtnRef}
        returnFocusTo={moreReturnFocus}
        getFallbackFocusTarget={findWorkbenchFallbackFocusTarget}
        onClose={() => setMoreDialogOpen(false)}
        footer={
          <div className={styles.dialogFooter}>
            <button
              ref={moreCloseBtnRef}
              type="button"
              className={styles.secondaryBtn}
              onClick={() => setMoreDialogOpen(false)}
            >
              关闭
            </button>
          </div>
        }
      >
        <ul className={styles.moreList} role="list">
          {(['daily', 'workflow', 'files', 'inbox'] as const).map((navId) => (
            <li key={navId}>
              <button
                type="button"
                className={styles.moreItemBtn}
                onClick={() => {
                  setMoreDialogOpen(false)
                  handleWorkbenchNavigate(navId)
                }}
              >
                {navId === 'daily'
                  ? '每日记录'
                  : navId === 'workflow'
                    ? '工作流'
                    : navId === 'files'
                      ? '样品与文件'
                      : '待整理'}
              </button>
            </li>
          ))}
          <li>
            <button
              type="button"
              className={styles.moreItemBtn}
              onClick={() => {
                setMoreDialogOpen(false)
                openAccountView(moreReturnFocus)
              }}
            >
              前往账号与会话
            </button>
          </li>
        </ul>
      </Dialog>

      {logoutSplitDialogNode}
    </div>
  )
}
