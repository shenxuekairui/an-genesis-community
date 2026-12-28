import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import { BackIcon } from '../../ui/index.ts'
import type {
  BackHandlingEffect,
  CaptureIntentOutcome,
  CaptureIntentResolutionEffect,
  LifecycleEffect,
  MobileNavigationState,
  MobileRouteEntry,
  NavigationSnapshotStore,
  OverlayEntry,
  PendingCaptureIntent,
  SafeAreaInsets,
} from './types.ts'
import {
  cancelDiscardPrompt as cancelDiscardPromptState,
  closeOverlay as closeOverlayState,
  confirmDiscardPrompt as confirmDiscardPromptState,
  createInitialNavigationState,
  createLifecycleSnapshot,
  dismissRecoveredIntent as dismissRecoveredIntentState,
  getActiveRoute,
  handleBackPress,
  MAX_SETTLED_INTENTS,
  openOverlay as openOverlayState,
  parseLifecycleSnapshot,
  pauseNavigation,
  pushRoute as pushRouteState,
  replaceRootRoute as replaceRootRouteState,
  requestNavigate as requestNavigateState,
  resetForSessionChange,
  resolveCaptureIntent as resolveCaptureIntentState,
  restoreFromLifecycleSnapshot,
  restoreRuntimeSnapshot,
  resumeNavigation,
  setKeyboardOpen as setKeyboardOpenState,
  setRouteDirty as setRouteDirtyState,
  startCaptureIntent as startCaptureIntentState,
  type StartCaptureIntentInput,
} from './navigation-state.ts'
import {
  buildSafeAreaCssVars,
  computeVisualViewportKeyboardInset,
  isKeyboardElementFocused,
  normalizeInsetPx,
  normalizeSafeAreaInsets,
} from './safe-area.ts'
import { DiscardConfirmDialog } from './DiscardConfirmDialog.tsx'
import { CaptureRecoveryBanner } from './CaptureRecoveryBanner.tsx'
import styles from './mobile-navigation.module.css'

export type MobileNavigationHandle = {
  getState: () => MobileNavigationState
  pushRoute: (entry: MobileRouteEntry) => void
  requestNavigate: (entry: MobileRouteEntry) => void
  replaceRootRoute: (root: MobileRouteEntry) => void
  setRouteDirty: (routeId: string, dirty: boolean) => void
  openOverlay: (overlay: OverlayEntry) => void
  closeOverlay: (overlayId: string) => void
  setKeyboardOpen: (open: boolean) => void
  handleBack: (eventId?: string) => BackHandlingEffect
  pause: (pausedAt?: string, eventId?: string) => LifecycleEffect
  resume: (eventId?: string) => LifecycleEffect
  restoreSnapshot: (rawSnapshot: unknown) => LifecycleEffect
  startCaptureIntent: (input: StartCaptureIntentInput) => boolean
  resolveCaptureIntent: (
    intentId: string,
    sessionKey: string,
    outcome: CaptureIntentOutcome,
  ) => CaptureIntentResolutionEffect
  dismissRecoveredIntent: () => void
}

export type MobileNavigationRenderContext = {
  readonly state: MobileNavigationState
  readonly activeRoute: MobileRouteEntry
  readonly handle: MobileNavigationHandle
}

export type MobileNavigationShellProps = {
  sessionKey: string
  initialRoot?: MobileRouteEntry | undefined
  initialSnapshot?: unknown | undefined
  snapshotStore?: NavigationSnapshotStore | undefined
  clearSnapshotOnSessionChange?: boolean | undefined
  safeAreaInsets?: Partial<SafeAreaInsets> | undefined
  keyboardInsetOverride?: number | undefined
  busy?: boolean | undefined
  showTopBar?: boolean | undefined
  ref?: Ref<MobileNavigationHandle> | undefined
  controllerRef?: Ref<MobileNavigationHandle> | undefined
  onBackEffect?: ((effect: BackHandlingEffect) => void) | undefined
  onRootExit?: ((root: MobileRouteEntry) => void) | undefined
  onOverlayClosed?: ((overlayId: string) => void) | undefined
  onRoutePopped?: ((popped: MobileRouteEntry, nextActive: MobileRouteEntry) => void) | undefined
  onDiscardConfirmed?: ((route: MobileRouteEntry) => void) | undefined
  onLifecycleEffect?: ((effect: LifecycleEffect) => void) | undefined
  onCaptureIntentResolved?:
    | ((effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void)
    | undefined
  onCaptureIntentCancelled?: ((intentId: string) => void) | undefined
  onStateChange?: ((state: MobileNavigationState) => void) | undefined
  children: ReactNode | ((ctx: MobileNavigationRenderContext) => ReactNode)
}

type AnnouncementState = {
  readonly text: string
  readonly seq: number
}

type ShellCallbacks = {
  readonly onBackEffect: ((effect: BackHandlingEffect) => void) | undefined
  readonly onRootExit: ((root: MobileRouteEntry) => void) | undefined
  readonly onOverlayClosed: ((overlayId: string) => void) | undefined
  readonly onRoutePopped:
    | ((popped: MobileRouteEntry, nextActive: MobileRouteEntry) => void)
    | undefined
  readonly onDiscardConfirmed: ((route: MobileRouteEntry) => void) | undefined
  readonly onLifecycleEffect: ((effect: LifecycleEffect) => void) | undefined
  readonly onCaptureIntentResolved:
    | ((effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void)
    | undefined
  readonly onCaptureIntentCancelled: ((intentId: string) => void) | undefined
  readonly onStateChange: ((state: MobileNavigationState) => void) | undefined
}

type InitialBootResult = {
  readonly state: MobileNavigationState
  readonly bootEffect: LifecycleEffect | null
  readonly recoveryWarning: string | null
}

type SnapshotSyncOutcome = 'no-store' | 'saved' | 'cleared-fallback' | 'quarantined'

const RECOVERY_WARNING_CLEARED =
  '本地导航快照写入失败，已清除旧恢复快照以防重复回放；当前页面与原始草稿已保留。'
const RECOVERY_WARNING_QUARANTINED =
  '本地导航快照写入与清理均失败，存在恢复异常；已隔离本次已结束采集并保留原始草稿。'
const RECOVERY_WARNING_BOOT_QUARANTINED =
  '检测到上次本地导航快照写入与清理均失败，已安全隔离已结束的采集等待，当前页面与原始草稿已保留。'

// Per-(NavigationSnapshotStore, sessionKey) settled intent memory: remembers every intent
// settled/dismissed/cancelled on a store across remounts even when store.save() succeeded,
// preventing an older paused snapshot replayed after remount from resurrecting a completed intent.
const settledIntentsByStore = new WeakMap<NavigationSnapshotStore, Map<string, string[]>>()

// Process-local fallback quarantine keyed weakly by NavigationSnapshotStore instance + sessionKey,
// plus a bounded fingerprint quarantine when BOTH save() and clear() throw (covering remounts that
// wrap the same backing storage in a fresh NavigationSnapshotStore object or pass initialSnapshot).
const quarantinedIntentsByStore = new WeakMap<NavigationSnapshotStore, Map<string, string[]>>()
const quarantinedIntentFingerprintsBySession = new Map<string, string[]>()

function appendStoreSessionIntentId(
  map: WeakMap<NavigationSnapshotStore, Map<string, string[]>>,
  store: NavigationSnapshotStore,
  sessionKey: string,
  intentId: string,
): void {
  let bySession = map.get(store)
  if (bySession === undefined) {
    bySession = new Map<string, string[]>()
    map.set(store, bySession)
  }
  const existing = bySession.get(sessionKey) ?? []
  if (!existing.includes(intentId)) {
    existing.push(intentId)
    if (existing.length > MAX_SETTLED_INTENTS) {
      existing.splice(0, existing.length - MAX_SETTLED_INTENTS)
    }
    bySession.set(sessionKey, existing)
  }
}

function readStoreSessionIntentIds(
  map: WeakMap<NavigationSnapshotStore, Map<string, string[]>>,
  store: NavigationSnapshotStore | undefined,
  sessionKey: string,
): readonly string[] {
  if (store === undefined) return []
  const bySession = map.get(store)
  const list = bySession?.get(sessionKey)
  return list ? [...list] : []
}

function mergeBoundedUniqueIds(
  first: readonly string[],
  second: readonly string[],
): string[] {
  const merged: string[] = []
  for (const id of first) {
    if (!merged.includes(id)) merged.push(id)
  }
  for (const id of second) {
    if (!merged.includes(id)) merged.push(id)
  }
  if (merged.length > MAX_SETTLED_INTENTS) {
    return merged.slice(merged.length - MAX_SETTLED_INTENTS)
  }
  return merged
}

function recordSettledIntentForStore(
  store: NavigationSnapshotStore | undefined,
  sessionKey: string,
  intentId: string,
): void {
  if (store === undefined) return
  appendStoreSessionIntentId(settledIntentsByStore, store, sessionKey, intentId)
}

function buildIntentFingerprint(intent: PendingCaptureIntent): string {
  return [
    intent.sessionKey,
    intent.intentId,
    intent.routeId,
    intent.draftId,
    intent.kind,
    intent.startedAt,
    intent.targetSlotId ?? '',
  ].join('\u001f')
}

function isSamePendingIntent(
  a: PendingCaptureIntent | null,
  b: PendingCaptureIntent | null,
): boolean {
  if (a === null || b === null) return false
  return (
    a.intentId === b.intentId &&
    a.sessionKey === b.sessionKey &&
    a.routeId === b.routeId &&
    a.draftId === b.draftId &&
    a.kind === b.kind &&
    a.targetSlotId === b.targetSlotId &&
    a.startedAt === b.startedAt
  )
}

function getQuarantinedIntents(
  store: NavigationSnapshotStore | undefined,
  sessionKey: string,
): readonly string[] {
  return readStoreSessionIntentIds(quarantinedIntentsByStore, store, sessionKey)
}

function isIntentFingerprintQuarantined(intent: PendingCaptureIntent): boolean {
  const list = quarantinedIntentFingerprintsBySession.get(intent.sessionKey)
  return list !== undefined && list.includes(buildIntentFingerprint(intent))
}

function recordQuarantinedIntent(
  store: NavigationSnapshotStore,
  sessionKey: string,
  intent: PendingCaptureIntent,
  includeProcessFingerprint: boolean,
): void {
  appendStoreSessionIntentId(quarantinedIntentsByStore, store, sessionKey, intent.intentId)

  if (includeProcessFingerprint) {
    const fingerprint = buildIntentFingerprint(intent)
    const fpList = quarantinedIntentFingerprintsBySession.get(sessionKey) ?? []
    if (!fpList.includes(fingerprint)) {
      fpList.push(fingerprint)
      if (fpList.length > MAX_SETTLED_INTENTS) {
        fpList.splice(0, fpList.length - MAX_SETTLED_INTENTS)
      }
      quarantinedIntentFingerprintsBySession.set(sessionKey, fpList)
    }
  }
}

function clearQuarantinedIntentsForSession(
  store: NavigationSnapshotStore | undefined,
  sessionKey: string,
): void {
  quarantinedIntentFingerprintsBySession.delete(sessionKey)
  if (store === undefined) return
  const bySession = quarantinedIntentsByStore.get(store)
  if (bySession === undefined) return
  bySession.delete(sessionKey)
  if (bySession.size === 0) {
    quarantinedIntentsByStore.delete(store)
  }
}

function computeInitialBoot(
  sessionKey: string,
  initialRoot: MobileRouteEntry | undefined,
  initialSnapshot: unknown,
  snapshotStore: NavigationSnapshotStore | undefined,
): InitialBootResult {
  let rawSnapshot: unknown = initialSnapshot
  let hasSnapshotCandidate = initialSnapshot !== undefined

  if (!hasSnapshotCandidate && snapshotStore !== undefined) {
    try {
      const loaded = snapshotStore.load()
      if (loaded !== undefined && loaded !== null) {
        rawSnapshot = loaded
        hasSnapshotCandidate = true
      }
    } catch {
      hasSnapshotCandidate = false
    }
  }

  const quarantined = getQuarantinedIntents(snapshotStore, sessionKey)
  const settledHistory = mergeBoundedUniqueIds(
    readStoreSessionIntentIds(settledIntentsByStore, snapshotStore, sessionKey),
    quarantined,
  )

  if (hasSnapshotCandidate) {
    let strippedQuarantinedIntent = false
    const parsedPreview = parseLifecycleSnapshot(rawSnapshot)
    if (
      parsedPreview.ok &&
      parsedPreview.snapshot.sessionKey === sessionKey &&
      parsedPreview.snapshot.pendingCaptureIntent !== null
    ) {
      const candidateIntent = parsedPreview.snapshot.pendingCaptureIntent
      const matchedByQuarantine = quarantined.includes(candidateIntent.intentId)
      const matchedByFingerprint = isIntentFingerprintQuarantined(candidateIntent)
      if (matchedByQuarantine || matchedByFingerprint) {
        strippedQuarantinedIntent = true
        if (!settledHistory.includes(candidateIntent.intentId)) {
          settledHistory.push(candidateIntent.intentId)
        }
      }
    }

    const result = restoreFromLifecycleSnapshot(sessionKey, rawSnapshot, initialRoot, {
      settledIntentIds: settledHistory,
    })
    return {
      state: result.state,
      bootEffect: result.effect,
      recoveryWarning: strippedQuarantinedIntent ? RECOVERY_WARNING_BOOT_QUARANTINED : null,
    }
  }

  const baseState = createInitialNavigationState(sessionKey, initialRoot)
  const seededState =
    settledHistory.length > 0
      ? Object.freeze({
          ...baseState,
          settledIntentIds: Object.freeze(settledHistory),
        })
      : baseState

  return {
    state: seededState,
    bootEffect: null,
    recoveryWarning: null,
  }
}

function getBootAnnouncement(boot: InitialBootResult): AnnouncementState {
  if (boot.recoveryWarning !== null) {
    return {
      text: boot.recoveryWarning,
      seq: 1,
    }
  }
  const bootEffect = boot.bootEffect
  if (bootEffect === null) {
    return { text: '', seq: 0 }
  }
  if (bootEffect.kind === 'restored-snapshot') {
    return {
      text:
        bootEffect.restoredIntent !== null
          ? '已从后台快照恢复页面导航与采集等待状态。'
          : '已从后台快照恢复页面导航状态。',
      seq: 1,
    }
  }
  if (bootEffect.kind === 'rejected-snapshot') {
    return {
      text: '检测到无效或跨账号快照，已重置至安全根页面。',
      seq: 1,
    }
  }
  return { text: '', seq: 0 }
}

function getActiveHtmlElement(): HTMLElement | null {
  if (typeof document === 'undefined') {
    return null
  }
  const active = document.activeElement
  if (
    !(active instanceof HTMLElement) ||
    active === document.body ||
    active === document.documentElement
  ) {
    return null
  }
  return active
}

type SyncShellRefsProps = {
  readonly state: MobileNavigationState
  readonly sessionKey: string
  readonly sessionGeneration: number
  readonly snapshotStore: NavigationSnapshotStore | undefined
  readonly clearSnapshotOnSessionChange: boolean
  readonly initialRoot: MobileRouteEntry | undefined
  readonly busy: boolean
  readonly callbacks: ShellCallbacks
  readonly pendingSessionResetEffect: LifecycleEffect | null
  readonly stateRef: RefObject<MobileNavigationState>
  readonly mountedRef: RefObject<boolean>
  readonly activeGenerationRef: RefObject<number>
  readonly activeSessionKeyRef: RefObject<string>
  readonly lastCommittedGenerationRef: RefObject<number>
  readonly snapshotStoreRef: RefObject<NavigationSnapshotStore | undefined>
  readonly clearSnapshotOnSessionChangeRef: RefObject<boolean>
  readonly initialRootRef: RefObject<MobileRouteEntry | undefined>
  readonly busyRef: RefObject<boolean>
  readonly callbacksRef: RefObject<ShellCallbacks>
  readonly lastClearedResetEffectRef: RefObject<LifecycleEffect | null>
  readonly bootEffectDeliveredRef: RefObject<boolean>
}

// First-child leaf component whose useLayoutEffect executes before any descendant
// children's useLayoutEffect — keeping ref synchronization, mount/generation handle
// invalidation, and outgoing-session snapshot cleanup StrictMode-pure with zero
// render-phase ref writes.
function SyncShellRefs({
  state,
  sessionKey,
  sessionGeneration,
  snapshotStore,
  clearSnapshotOnSessionChange,
  initialRoot,
  busy,
  callbacks,
  pendingSessionResetEffect,
  stateRef,
  mountedRef,
  activeGenerationRef,
  activeSessionKeyRef,
  lastCommittedGenerationRef,
  snapshotStoreRef,
  clearSnapshotOnSessionChangeRef,
  initialRootRef,
  busyRef,
  callbacksRef,
  lastClearedResetEffectRef,
  bootEffectDeliveredRef,
}: SyncShellRefsProps): null {
  const latestRenderRef = useRef({ state, sessionKey })
  const previousSessionKeyRef = useRef<string>(sessionKey)

  useLayoutEffect(() => {
    latestRenderRef.current = { state, sessionKey }
  })

  useLayoutEffect(() => {
    mountedRef.current = true
    activeGenerationRef.current = sessionGeneration
    activeSessionKeyRef.current = latestRenderRef.current.sessionKey
    if (lastCommittedGenerationRef.current !== sessionGeneration) {
      lastCommittedGenerationRef.current = sessionGeneration
      stateRef.current = latestRenderRef.current.state
    }
    return () => {
      if (activeGenerationRef.current === sessionGeneration) {
        activeGenerationRef.current = -1
      }
      mountedRef.current = false
    }
  }, [
    sessionGeneration,
    mountedRef,
    activeGenerationRef,
    activeSessionKeyRef,
    lastCommittedGenerationRef,
    stateRef,
  ])

  useLayoutEffect(() => {
    const previousSnapshotStore = snapshotStoreRef.current
    const outgoingSessionKey = previousSessionKeyRef.current
    previousSessionKeyRef.current = sessionKey
    snapshotStoreRef.current = snapshotStore
    clearSnapshotOnSessionChangeRef.current = clearSnapshotOnSessionChange
    initialRootRef.current = initialRoot
    busyRef.current = busy
    callbacksRef.current = callbacks

    if (
      pendingSessionResetEffect !== null &&
      lastClearedResetEffectRef.current !== pendingSessionResetEffect
    ) {
      lastClearedResetEffectRef.current = pendingSessionResetEffect
      bootEffectDeliveredRef.current = true
      if (clearSnapshotOnSessionChangeRef.current) {
        const storeToClear = previousSnapshotStore ?? snapshotStoreRef.current
        try {
          storeToClear?.clear()
          clearQuarantinedIntentsForSession(storeToClear, outgoingSessionKey)
        } catch {
          // Ignore snapshot store clear failures; keep any quarantine intact.
        }
      }
    }
  })

  return null
}

export function MobileNavigationShell({
  sessionKey,
  initialRoot,
  initialSnapshot,
  snapshotStore,
  clearSnapshotOnSessionChange = true,
  safeAreaInsets,
  keyboardInsetOverride,
  busy = false,
  showTopBar = true,
  ref,
  controllerRef,
  onBackEffect,
  onRootExit,
  onOverlayClosed,
  onRoutePopped,
  onDiscardConfirmed,
  onLifecycleEffect,
  onCaptureIntentResolved,
  onCaptureIntentCancelled,
  onStateChange,
  children,
}: MobileNavigationShellProps) {
  const [boot] = useState<InitialBootResult>(() =>
    computeInitialBoot(sessionKey, initialRoot, initialSnapshot, snapshotStore),
  )
  const [trackedSessionKey, setTrackedSessionKey] = useState<string>(sessionKey)
  const [sessionGeneration, setSessionGeneration] = useState<number>(1)
  const [state, setState] = useState<MobileNavigationState>(boot.state)
  const [pendingSessionResetEffect, setPendingSessionResetEffect] =
    useState<LifecycleEffect | null>(null)
  const [discardReturnFocus, setDiscardReturnFocus] = useState<HTMLElement | null>(null)
  const [recoveryWarning, setRecoveryWarning] = useState<string | null>(boot.recoveryWarning)
  const [announcement, setAnnouncement] = useState<AnnouncementState>(() =>
    getBootAnnouncement(boot),
  )
  const [visualViewportKeyboardInset, setVisualViewportKeyboardInset] = useState<number>(0)

  // Strictly mirrored inside SyncShellRefs useLayoutEffect and imperative handlers — zero render-phase ref writes.
  const stateRef = useRef<MobileNavigationState>(boot.state)
  const mountedRef = useRef<boolean>(false)
  const activeGenerationRef = useRef<number>(-1)
  const activeSessionKeyRef = useRef<string>(sessionKey)
  const lastCommittedGenerationRef = useRef<number>(0)
  const snapshotStoreRef = useRef<NavigationSnapshotStore | undefined>(snapshotStore)
  const clearSnapshotOnSessionChangeRef = useRef<boolean>(clearSnapshotOnSessionChange)
  const initialRootRef = useRef<MobileRouteEntry | undefined>(initialRoot)
  const busyRef = useRef<boolean>(busy)
  const latestCallbacks: ShellCallbacks = {
    onBackEffect,
    onRootExit,
    onOverlayClosed,
    onRoutePopped,
    onDiscardConfirmed,
    onLifecycleEffect,
    onCaptureIntentResolved,
    onCaptureIntentCancelled,
    onStateChange,
  }
  const callbacksRef = useRef<ShellCallbacks>(latestCallbacks)
  const bootEffectDeliveredRef = useRef<boolean>(false)
  const lastClearedResetEffectRef = useRef<LifecycleEffect | null>(null)
  const lastDeliveredResetEffectRef = useRef<LifecycleEffect | null>(null)
  const lastReportedStateRef = useRef<MobileNavigationState | null>(null)
  const prevViewportInsetRef = useRef<number>(0)
  const pendingFocusFrameRef = useRef<number | null>(null)

  const backButtonRef = useRef<HTMLButtonElement>(null)
  const routeHeadingRef = useRef<HTMLHeadingElement>(null)

  // Synchronous render-phase reset on sessionKey change (StrictMode-pure: pure React state only).
  let renderedState = state
  let renderedGeneration = sessionGeneration
  let renderedPendingSessionResetEffect = pendingSessionResetEffect
  let renderedRecoveryWarning = recoveryWarning
  if (!Object.is(trackedSessionKey, sessionKey)) {
    const resetResult = resetForSessionChange(state, sessionKey, initialRoot)
    const seededSettled = mergeBoundedUniqueIds(
      readStoreSessionIntentIds(settledIntentsByStore, snapshotStore, sessionKey),
      getQuarantinedIntents(snapshotStore, sessionKey),
    )
    const nextResetState =
      seededSettled.length > 0
        ? Object.freeze({
            ...resetResult.state,
            settledIntentIds: Object.freeze(seededSettled),
          })
        : resetResult.state
    renderedState = nextResetState
    renderedGeneration = sessionGeneration + 1
    renderedPendingSessionResetEffect = resetResult.effect
    renderedRecoveryWarning = null
    setTrackedSessionKey(sessionKey)
    setSessionGeneration(renderedGeneration)
    setState(nextResetState)
    setPendingSessionResetEffect(resetResult.effect)
    setDiscardReturnFocus(null)
    setRecoveryWarning(null)
    setAnnouncement({
      text: '已切换账号会话，已重置导航状态。',
      seq: announcement.seq + 1,
    })
  }

  useEffect(() => {
    return () => {
      if (
        pendingFocusFrameRef.current !== null &&
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(pendingFocusFrameRef.current)
        pendingFocusFrameRef.current = null
      }
    }
  }, [])

  // Deliver mount-time snapshot restore/rejection effect once (StrictMode-safe; skips stale boot effect after session switch).
  useEffect(() => {
    if (
      bootEffectDeliveredRef.current ||
      boot.bootEffect === null ||
      renderedGeneration !== 1 ||
      trackedSessionKey !== boot.state.sessionKey
    ) {
      return
    }
    bootEffectDeliveredRef.current = true
    if (
      boot.bootEffect.kind !== 'none' &&
      boot.bootEffect.kind !== 'ignored-duplicate'
    ) {
      callbacksRef.current.onLifecycleEffect?.(boot.bootEffect)
    }
  }, [boot.bootEffect, boot.state.sessionKey, renderedGeneration, trackedSessionKey])

  // Notify onStateChange once per distinct state object.
  useEffect(() => {
    if (lastReportedStateRef.current !== state) {
      lastReportedStateRef.current = state
      callbacksRef.current.onStateChange?.(state)
    }
  }, [state])

  const syncSnapshotStoreAfterIntentClear = (
    next: MobileNavigationState,
    clearedIntent: PendingCaptureIntent,
  ): SnapshotSyncOutcome => {
    const store = snapshotStoreRef.current
    if (store === undefined) {
      return 'no-store'
    }
    recordSettledIntentForStore(store, next.sessionKey, clearedIntent.intentId)
    try {
      store.save(createLifecycleSnapshot(next))
      clearQuarantinedIntentsForSession(store, next.sessionKey)
      setRecoveryWarning(null)
      return 'saved'
    } catch {
      try {
        store.clear()
        recordQuarantinedIntent(store, next.sessionKey, clearedIntent, false)
        setRecoveryWarning(RECOVERY_WARNING_CLEARED)
        return 'cleared-fallback'
      } catch {
        recordQuarantinedIntent(store, next.sessionKey, clearedIntent, true)
        setRecoveryWarning(RECOVERY_WARNING_QUARANTINED)
        return 'quarantined'
      }
    }
  }

  const handle = useMemo<MobileNavigationHandle>(() => {
    const handleGeneration = renderedGeneration
    const handleSessionKey = sessionKey
    const detachedFallbackState = createInitialNavigationState(
      handleSessionKey,
      renderedState.routeStack[0],
    )

    const isHandleActive = (): boolean =>
      mountedRef.current &&
      activeGenerationRef.current === handleGeneration &&
      Object.is(activeSessionKeyRef.current, handleSessionKey)

    const announce = (text: string) => {
      setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
    }

    const formatSyncWarningSuffix = (syncOutcome: SnapshotSyncOutcome): string => {
      if (syncOutcome === 'cleared-fallback') {
        return '；本地导航快照写入失败，已清除旧恢复快照以防重复回放，原件与当前内容已保留。'
      }
      if (syncOutcome === 'quarantined') {
        return '；本地导航快照写入与清理均失败，存在恢复异常，已隔离本次已结束采集并保留原件。'
      }
      return '。'
    }

    const captureDiscardReturnFocus = () => {
      setDiscardReturnFocus(
        getActiveHtmlElement() ?? backButtonRef.current ?? routeHeadingRef.current,
      )
    }

    const scheduleRootHeadingFocusIfLost = () => {
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        return
      }
      if (
        pendingFocusFrameRef.current !== null &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(pendingFocusFrameRef.current)
      }
      pendingFocusFrameRef.current = window.requestAnimationFrame(() => {
        pendingFocusFrameRef.current = null
        if (!isHandleActive()) {
          return
        }
        if (getActiveHtmlElement() === null) {
          routeHeadingRef.current?.focus()
        }
      })
    }

    const commitState = (next: MobileNavigationState) => {
      stateRef.current = next
      setState(next)
    }

    return {
      getState: () => (isHandleActive() ? stateRef.current : detachedFallbackState),

      pushRoute: (entry) => {
        if (!isHandleActive()) return
        const current = stateRef.current
        const next = pushRouteState(current, entry)
        if (next !== current) {
          commitState(next)
        }
      },

      requestNavigate: (entry) => {
        if (!isHandleActive()) return
        const current = stateRef.current
        const next = requestNavigateState(current, entry)
        if (next !== current) {
          if (current.discardPrompt === null && next.discardPrompt !== null) {
            captureDiscardReturnFocus()
            announce(`「${next.discardPrompt.routeLabel}」有未保存内容，请确认是否放弃并离开。`)
          }
          commitState(next)
          if (current.pendingCaptureIntent !== null && next.pendingCaptureIntent === null) {
            const syncOutcome = syncSnapshotStoreAfterIntentClear(
              next,
              current.pendingCaptureIntent,
            )
            if (syncOutcome === 'cleared-fallback') {
              announce(RECOVERY_WARNING_CLEARED)
            } else if (syncOutcome === 'quarantined') {
              announce(RECOVERY_WARNING_QUARANTINED)
            }
          }
        }
      },

      replaceRootRoute: (root) => {
        if (!isHandleActive()) return
        const current = stateRef.current
        const next = replaceRootRouteState(current, root)
        if (next !== current) {
          if (current.discardPrompt === null && next.discardPrompt !== null) {
            captureDiscardReturnFocus()
            announce(`「${next.discardPrompt.routeLabel}」有未保存内容，请确认是否放弃并离开。`)
          }
          commitState(next)
          if (current.pendingCaptureIntent !== null && next.pendingCaptureIntent === null) {
            const syncOutcome = syncSnapshotStoreAfterIntentClear(
              next,
              current.pendingCaptureIntent,
            )
            if (syncOutcome === 'cleared-fallback') {
              announce(RECOVERY_WARNING_CLEARED)
            } else if (syncOutcome === 'quarantined') {
              announce(RECOVERY_WARNING_QUARANTINED)
            }
          }
        }
      },

      setRouteDirty: (routeId, dirty) => {
        if (!isHandleActive()) return
        const current = stateRef.current
        const next = setRouteDirtyState(current, routeId, dirty)
        if (next !== current) {
          commitState(next)
        }
      },

      openOverlay: (overlay) => {
        if (!isHandleActive()) return
        const current = stateRef.current
        const next = openOverlayState(current, overlay)
        if (next !== current) {
          commitState(next)
        }
      },

      closeOverlay: (overlayId) => {
        if (!isHandleActive()) return
        const current = stateRef.current
        const next = closeOverlayState(current, overlayId)
        if (next !== current) {
          commitState(next)
          callbacksRef.current.onOverlayClosed?.(overlayId)
        }
      },

      setKeyboardOpen: (open) => {
        if (!isHandleActive()) return
        const current = stateRef.current
        const next = setKeyboardOpenState(current, open)
        if (next !== current) {
          commitState(next)
        }
      },

      handleBack: (eventId) => {
        if (!isHandleActive()) {
          return Object.freeze({ kind: 'ignored-stale' })
        }
        const current = stateRef.current
        const { state: next, effect } = handleBackPress(current, eventId, {
          busy: busyRef.current,
        })

        if (effect.kind === 'ignored-duplicate') {
          return effect
        }

        if (effect.kind === 'open-discard-prompt') {
          captureDiscardReturnFocus()
        }

        if (next !== current) {
          commitState(next)
        }

        switch (effect.kind) {
          case 'dismiss-keyboard': {
            const activeEl = getActiveHtmlElement()
            if (activeEl !== null && isKeyboardElementFocused(activeEl)) {
              activeEl.blur()
            }
            announce('已收起输入键盘。')
            break
          }
          case 'close-discard-prompt': {
            if (effect.blocked === true) {
              announce('当前正在处理请求，暂不可执行返回操作。')
            } else {
              announce('已关闭未保存离开确认，继续留在当前页面。')
            }
            break
          }
          case 'blocked-busy': {
            announce('当前正在处理请求，暂不可执行返回操作。')
            break
          }
          case 'close-overlay': {
            if (effect.blocked) {
              announce('当前浮层暂不可通过返回关闭。')
            } else {
              announce('已关闭当前浮层。')
              callbacksRef.current.onOverlayClosed?.(effect.overlayId)
            }
            break
          }
          case 'open-discard-prompt': {
            announce(`「${effect.routeLabel}」有未保存内容，请确认是否放弃并离开。`)
            break
          }
          case 'pop-route': {
            let syncOutcome: SnapshotSyncOutcome = 'no-store'
            if (current.pendingCaptureIntent !== null && next.pendingCaptureIntent === null) {
              syncOutcome = syncSnapshotStoreAfterIntentClear(
                next,
                current.pendingCaptureIntent,
              )
            }
            if (next.routeStack.length === 1) {
              scheduleRootHeadingFocusIfLost()
            }
            announce(
              `已返回至「${effect.nextActive.label}」${formatSyncWarningSuffix(syncOutcome)}`,
            )
            callbacksRef.current.onRoutePopped?.(effect.popped, effect.nextActive)
            break
          }
          case 'exit-root': {
            announce(`已到达根页面「${effect.root.label}」。`)
            callbacksRef.current.onRootExit?.(effect.root)
            break
          }
          case 'ignored-stale': {
            break
          }
        }

        callbacksRef.current.onBackEffect?.(effect)
        return effect
      },

      pause: (pausedAt, eventId) => {
        if (!isHandleActive()) {
          return Object.freeze({ kind: 'none' })
        }
        const current = stateRef.current
        const { state: next, effect } = pauseNavigation(current, pausedAt, eventId)

        if (effect.kind === 'ignored-duplicate') {
          return effect
        }

        if (next !== current) {
          commitState(next)
        }

        if (effect.kind === 'paused') {
          const store = snapshotStoreRef.current
          if (store === undefined) {
            announce('应用已切入后台，当前仅保留内存导航状态。')
          } else {
            let saved = false
            try {
              store.save(effect.snapshot)
              clearQuarantinedIntentsForSession(store, next.sessionKey)
              setRecoveryWarning(null)
              saved = true
            } catch {
              saved = false
            }
            announce(
              saved
                ? '应用已切入后台，已保存当前导航状态。'
                : '应用已切入后台，本地导航快照写入失败，仅保留内存状态。',
            )
          }
          callbacksRef.current.onLifecycleEffect?.(effect)
        }

        return effect
      },

      resume: (eventId) => {
        if (!isHandleActive()) {
          return Object.freeze({ kind: 'none' })
        }
        const current = stateRef.current
        const { state: next, effect } = resumeNavigation(current, eventId)

        if (effect.kind === 'ignored-duplicate') {
          return effect
        }

        if (next !== current) {
          commitState(next)
        }

        if (effect.kind === 'resumed') {
          announce(
            effect.restoredIntent !== null
              ? '应用已回到前台，正在恢复未完成的原生采集等待。'
              : '应用已回到前台。',
          )
          callbacksRef.current.onLifecycleEffect?.(effect)
        }

        return effect
      },

      restoreSnapshot: (rawSnapshot) => {
        if (!isHandleActive()) {
          return Object.freeze({ kind: 'none' })
        }
        const current = stateRef.current
        const { state: next, effect } = restoreRuntimeSnapshot(current, rawSnapshot)

        if (effect.kind === 'rejected-snapshot') {
          announce(
            effect.reason === 'active_state_protected'
              ? '当前存在未保存内容或进行中的采集等待，已拒绝使用旧快照覆盖当前页面。'
              : '检测到无效或跨账号快照，已拒绝替换并保留当前页面状态。',
          )
          callbacksRef.current.onLifecycleEffect?.(effect)
          return effect
        }

        let syncOutcome: SnapshotSyncOutcome = 'no-store'
        if (next !== current) {
          commitState(next)
          if (
            current.pendingCaptureIntent !== null &&
            !isSamePendingIntent(current.pendingCaptureIntent, next.pendingCaptureIntent)
          ) {
            syncOutcome = syncSnapshotStoreAfterIntentClear(next, current.pendingCaptureIntent)
          }
        }

        if (effect.kind === 'restored-snapshot') {
          const suffix = formatSyncWarningSuffix(syncOutcome)
          announce(
            effect.restoredIntent !== null
              ? `已恢复页面导航状态与未完成的采集等待${suffix}`
              : `已恢复页面导航状态${suffix}`,
          )
        }

        if (effect.kind !== 'none' && effect.kind !== 'ignored-duplicate') {
          callbacksRef.current.onLifecycleEffect?.(effect)
        }

        return effect
      },

      startCaptureIntent: (input) => {
        if (!isHandleActive()) {
          return false
        }
        const current = stateRef.current
        const next = startCaptureIntentState(current, input)
        if (next === current) {
          return false
        }
        commitState(next)
        announce('已进入原生采集等待状态，返回前将保留当前上下文。')
        return true
      },

      resolveCaptureIntent: (intentId, callbackSessionKey, outcome) => {
        if (!isHandleActive()) {
          return Object.freeze({ accepted: false, reason: 'stale_session' })
        }
        const current = stateRef.current
        const { state: next, effect } = resolveCaptureIntentState(
          current,
          intentId,
          callbackSessionKey,
          outcome,
        )
        if (next !== current) {
          commitState(next)
        }

        if (effect.accepted) {
          const syncOutcome = syncSnapshotStoreAfterIntentClear(next, effect.intent)
          const suffix = formatSyncWarningSuffix(syncOutcome)
          if (effect.outcome.status === 'completed') {
            announce(`已完成原生采集返回，共收到 ${effect.outcome.receiptCount} 项回执${suffix}`)
          } else if (effect.outcome.status === 'cancelled') {
            announce(`已取消原生采集${suffix}`)
          } else {
            announce(`原生采集未能完成，请重试或检查权限${suffix}`)
          }
          callbacksRef.current.onCaptureIntentResolved?.(effect)
        }

        return effect
      },

      dismissRecoveredIntent: () => {
        if (!isHandleActive() || busyRef.current) {
          return
        }
        const current = stateRef.current
        const activeIntent = current.pendingCaptureIntent
        const next = dismissRecoveredIntentState(current)
        if (next === current) {
          return
        }
        commitState(next)
        let syncOutcome: SnapshotSyncOutcome = 'no-store'
        if (activeIntent !== null) {
          syncOutcome = syncSnapshotStoreAfterIntentClear(next, activeIntent)
        }
        announce(`已取消本次采集等待${formatSyncWarningSuffix(syncOutcome)}`)
        if (activeIntent !== null) {
          callbacksRef.current.onCaptureIntentCancelled?.(activeIntent.intentId)
        }
      },
    }
    // renderedState.routeStack[0] is read strictly when sessionKey or renderedGeneration changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, renderedGeneration])

  useImperativeHandle(ref, () => handle, [handle])
  useImperativeHandle(controllerRef, () => handle, [handle])

  const handleRef = useRef<MobileNavigationHandle>(handle)
  useLayoutEffect(() => {
    handleRef.current = handle
  }, [handle])

  // Deliver session-reset after useImperativeHandle has attached the new handle to ref/controllerRef.
  useLayoutEffect(() => {
    if (
      renderedPendingSessionResetEffect !== null &&
      lastDeliveredResetEffectRef.current !== renderedPendingSessionResetEffect
    ) {
      lastDeliveredResetEffectRef.current = renderedPendingSessionResetEffect
      callbacksRef.current.onLifecycleEffect?.(renderedPendingSessionResetEffect)
    }
  }, [renderedPendingSessionResetEffect])

  // Subscribe to visualViewport resize/scroll once on mount for live keyboard inset & soft-keyboard state.
  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }

    const syncVisualViewport = () => {
      const vv = window.visualViewport
      const nextInset = computeVisualViewportKeyboardInset(vv, window.innerHeight)
      setVisualViewportKeyboardInset(nextInset)

      const prevInset = prevViewportInsetRef.current
      prevViewportInsetRef.current = nextInset

      if (nextInset > 0 && prevInset === 0) {
        handleRef.current.setKeyboardOpen(true)
      } else if (nextInset === 0 && prevInset > 0) {
        handleRef.current.setKeyboardOpen(false)
      }
    }

    syncVisualViewport()

    const vv = window.visualViewport
    if (vv && typeof vv.addEventListener === 'function') {
      vv.addEventListener('resize', syncVisualViewport)
      vv.addEventListener('scroll', syncVisualViewport)
    }
    window.addEventListener('resize', syncVisualViewport)

    return () => {
      if (vv && typeof vv.removeEventListener === 'function') {
        vv.removeEventListener('resize', syncVisualViewport)
        vv.removeEventListener('scroll', syncVisualViewport)
      }
      window.removeEventListener('resize', syncVisualViewport)
    }
  }, [])

  const handleFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && isKeyboardElementFocused(event.target)) {
      handle.setKeyboardOpen(true)
    }
  }

  const handleBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element) || !isKeyboardElementFocused(event.target)) {
      return
    }
    const nextFocused = event.relatedTarget instanceof Element ? event.relatedTarget : null
    if (!isKeyboardElementFocused(nextFocused)) {
      handle.setKeyboardOpen(false)
    }
  }

  const handleKeepEditing = () => {
    if (
      !mountedRef.current ||
      activeGenerationRef.current !== renderedGeneration ||
      busyRef.current
    ) {
      return
    }
    const current = stateRef.current
    const next = cancelDiscardPromptState(current)
    if (next !== current) {
      stateRef.current = next
      setState(next)
      setAnnouncement((prev) => ({
        text: '已取消离开，继续编辑当前页面。',
        seq: prev.seq + 1,
      }))
    }
  }

  const handleConfirmDiscard = () => {
    if (
      !mountedRef.current ||
      activeGenerationRef.current !== renderedGeneration ||
      busyRef.current
    ) {
      return
    }
    const current = stateRef.current
    const promptBefore = current.discardPrompt
    if (promptBefore === null) {
      return
    }
    const promptedBefore = current.routeStack.find((route) => route.id === promptBefore.routeId)
    const next = confirmDiscardPromptState(current)
    if (next === current) {
      return
    }
    stateRef.current = next
    setState(next)

    let syncOutcome: SnapshotSyncOutcome = 'no-store'
    if (current.pendingCaptureIntent !== null && next.pendingCaptureIntent === null) {
      syncOutcome = syncSnapshotStoreAfterIntentClear(next, current.pendingCaptureIntent)
    }

    const didDiscardRoute =
      promptedBefore !== undefined &&
      promptedBefore.dirty === true &&
      !next.routeStack.some((route) => route.id === promptedBefore.id && route.dirty === true)
    const nextActive = getActiveRoute(next)

    if (didDiscardRoute && promptedBefore !== undefined) {
      callbacksRef.current.onDiscardConfirmed?.(promptedBefore)
      if (
        (promptBefore.reason === 'back' || promptBefore.reason === 'close-route') &&
        next.routeStack.length < current.routeStack.length
      ) {
        callbacksRef.current.onRoutePopped?.(promptedBefore, nextActive)
      }
      const syncNotice =
        syncOutcome === 'cleared-fallback'
          ? '；本地导航快照写入失败，已清除旧恢复快照以防重复回放，原件与当前内容已保留。'
          : syncOutcome === 'quarantined'
            ? '；本地导航快照写入与清理均失败，存在恢复异常，已隔离本次已结束采集并保留原件。'
            : '。'
      setAnnouncement((prev) => ({
        text:
          next.discardPrompt !== null
            ? `已放弃「${promptedBefore.label}」未保存内容，「${next.discardPrompt.routeLabel}」仍有未保存内容，请确认是否继续放弃并离开${syncNotice}`
            : `已放弃「${promptedBefore.label}」未保存内容，当前位于「${nextActive.label}」${syncNotice}`,
        seq: prev.seq + 1,
      }))
    } else if (
      next.discardPrompt !== null &&
      next.discardPrompt.routeId !== promptBefore.routeId
    ) {
      setAnnouncement((prev) => ({
        text: `「${next.discardPrompt!.routeLabel}」有未保存内容，请先确认是否放弃并离开。`,
        seq: prev.seq + 1,
      }))
    }
  }

  const activeRoute = getActiveRoute(renderedState)
  const showBackButton =
    renderedState.routeStack.length > 1 ||
    renderedState.overlays.length > 0 ||
    renderedState.keyboardOpen

  const normalizedHostInsets = normalizeSafeAreaInsets(safeAreaInsets)
  const effectiveKeyboardBottom =
    keyboardInsetOverride !== undefined
      ? normalizeInsetPx(keyboardInsetOverride)
      : Math.max(normalizedHostInsets.keyboardBottom, visualViewportKeyboardInset)

  const effectiveInsets: SafeAreaInsets = {
    top: normalizedHostInsets.top,
    right: normalizedHostInsets.right,
    bottom: normalizedHostInsets.bottom,
    left: normalizedHostInsets.left,
    keyboardBottom: effectiveKeyboardBottom,
  }
  const safeAreaStyle = buildSafeAreaCssVars(effectiveInsets) as CSSProperties

  return (
    <div
      className={styles.shell}
      style={safeAreaStyle}
      data-testid="mobile-navigation-shell"
      data-lifecycle-phase={renderedState.lifecyclePhase}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
    >
      <SyncShellRefs
        state={renderedState}
        sessionKey={sessionKey}
        sessionGeneration={renderedGeneration}
        snapshotStore={snapshotStore}
        clearSnapshotOnSessionChange={clearSnapshotOnSessionChange}
        initialRoot={initialRoot}
        busy={busy}
        callbacks={latestCallbacks}
        pendingSessionResetEffect={renderedPendingSessionResetEffect}
        stateRef={stateRef}
        mountedRef={mountedRef}
        activeGenerationRef={activeGenerationRef}
        activeSessionKeyRef={activeSessionKeyRef}
        lastCommittedGenerationRef={lastCommittedGenerationRef}
        snapshotStoreRef={snapshotStoreRef}
        clearSnapshotOnSessionChangeRef={clearSnapshotOnSessionChangeRef}
        initialRootRef={initialRootRef}
        busyRef={busyRef}
        callbacksRef={callbacksRef}
        lastClearedResetEffectRef={lastClearedResetEffectRef}
        bootEffectDeliveredRef={bootEffectDeliveredRef}
      />
      {showTopBar ? (
        <header className={styles.topBar} data-testid="mobile-nav-top-bar">
          <div className={styles.topBarLeading}>
            {showBackButton ? (
              <button
                ref={backButtonRef}
                type="button"
                className={styles.backBtn}
                aria-label="返回上一层"
                disabled={busy}
                onPointerDown={(event) => {
                  event.preventDefault()
                }}
                onMouseDown={(event) => {
                  event.preventDefault()
                }}
                onClick={() => {
                  handle.handleBack()
                }}
              >
                <BackIcon size={18} />
                <span>返回</span>
              </button>
            ) : null}
            <h1
              ref={routeHeadingRef}
              tabIndex={-1}
              className={styles.routeTitle}
              data-testid="mobile-nav-route-title"
            >
              {activeRoute.label}
            </h1>
          </div>
          <div className={styles.topBarMeta}>
            {activeRoute.dirty === true ? (
              <span className={styles.dirtyBadge} data-testid="mobile-nav-dirty-badge">
                未保存
              </span>
            ) : null}
            {renderedState.routeStack.length > 1 ? (
              <span className={styles.stackDepthBadge} data-testid="mobile-nav-stack-depth">
                {`第 ${renderedState.routeStack.length} 层`}
              </span>
            ) : null}
          </div>
        </header>
      ) : null}

      <div className={styles.content}>
        {renderedRecoveryWarning !== null ? (
          <div
            className={`${styles.recoveryBanner} ${styles.recoveryBannerError}`}
            role="alert"
            data-testid="mobile-nav-recovery-warning"
          >
            <div className={styles.recoveryBody}>
              <div className={styles.recoveryHeader}>
                <span className={styles.recoveryBadge}>本地恢复快照异常</span>
              </div>
              <p className={styles.recoveryText}>{renderedRecoveryWarning}</p>
            </div>
            <div className={styles.recoveryActions}>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => {
                  setRecoveryWarning(null)
                  ;(backButtonRef.current ?? routeHeadingRef.current)?.focus()
                }}
              >
                知道了
              </button>
            </div>
          </div>
        ) : null}
        <CaptureRecoveryBanner
          intent={renderedState.pendingCaptureIntent}
          recoveredFromLifecycle={renderedState.recoveredFromLifecycle}
          disabled={busy}
          onCancelIntent={() => {
            handle.dismissRecoveredIntent()
          }}
        />
        {typeof children === 'function'
          ? children({ state: renderedState, activeRoute, handle })
          : children}
      </div>

      <DiscardConfirmDialog
        prompt={renderedState.discardPrompt}
        busy={busy}
        returnFocusTo={discardReturnFocus}
        getFallbackFocusTarget={() => backButtonRef.current ?? routeHeadingRef.current}
        onKeepEditing={handleKeepEditing}
        onConfirmDiscard={handleConfirmDiscard}
      />

      <div
        className="eln-visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="mobile-nav-live-status"
      >
        {announcement.seq > 0 ? announcement.text : ''}
      </div>
    </div>
  )
}
