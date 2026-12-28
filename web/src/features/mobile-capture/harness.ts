import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import type { DraftInput, DraftPort, DraftSnapshot } from '../../../../contracts/drafts.ts'
import { exampleSession } from '../../../../contracts/examples.ts'
import type { CaptureDraftState, CaptureItem } from '../../views/capture/index.ts'
import type {
  BackHandlingEffect,
  LifecycleEffect,
  MobileRouteEntry,
  NavigationSnapshotStore,
  SafeAreaInsets,
} from '../mobile-navigation/index.ts'
import { MobileCapturePage } from './MobileCapturePage.tsx'
import type {
  MobileCaptureActionBinding,
  MobileCaptureForwardedAction,
  MobileCaptureHandle,
  MobileCaptureNativeAction,
  MobileCapturePanel,
  MobileCaptureSnapshot,
  MobileCaptureSnapshotStore,
  MobileCaptureStateSnapshot,
} from './types.ts'

// Synthetic 1x1 dark-teal PNG (no external network, real decodable PNG bytes)
const SYNTHETIC_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

export function createSyntheticPngFile(name: string, extraTag = ''): File {
  const binary = atob(SYNTHETIC_PNG_BASE64)
  const extraBytes = new TextEncoder().encode(extraTag)
  const bytes = new Uint8Array(binary.length + extraBytes.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  bytes.set(extraBytes, binary.length)
  return new File([bytes], name, { type: 'image/png', lastModified: 1_766_534_400_000 })
}

export type MobileCaptureHarnessLog = {
  forwardedActions: MobileCaptureForwardedAction[]
  nativeCaptureRequests: MobileCaptureNativeAction[]
  saveInputs: DraftInput[]
  retryCalls: Array<{ draftId: string; version: number }>
  cancelCalls: Array<{ draftId: string; version: number }>
  acceptedSnapshots: DraftSnapshot[]
  conflictSnapshots: DraftSnapshot[]
  backEffects: BackHandlingEffect[]
  lifecycleEffects: LifecycleEffect[]
  rootExits: MobileRouteEntry[]
  sessionExpiredCount: number
}

export type DeferredSaveControl = {
  readonly input: DraftInput
  readonly signal: AbortSignal | undefined
  readonly resolve: (snapshot: DraftSnapshot) => void
  readonly reject: (error: unknown) => void
}

export type MountMobileCaptureHarnessOptions = {
  session?: Session | null | undefined
  sessionGeneration?: number | undefined
  omitDraftPort?: boolean | undefined
  deferSaves?: boolean | undefined
  startOnWorkbench?: boolean | undefined
  initialPanel?: MobileCapturePanel | undefined
  offline?: boolean | undefined
  safeAreaInsets?: Partial<SafeAreaInsets> | undefined
  keyboardInsetOverride?: number | undefined
}

export type MobileCaptureHarnessController = {
  log: MobileCaptureHarnessLog
  getState: () => MobileCaptureStateSnapshot
  getPendingSaveCount: () => number
  resolveNextSave: (override?: Partial<DraftSnapshot>) => boolean
  rejectNextSave: (error: unknown) => boolean
  pushSubscribedSnapshot: (snapshot: DraftSnapshot) => void
  completeLastNativeCapture: (fileNames: readonly string[], bindingOverride?: Partial<MobileCaptureActionBinding>) => boolean
  cancelLastNativeCapture: (bindingOverride?: Partial<MobileCaptureActionBinding>) => boolean
  failLastNativeCapture: (code?: string, bindingOverride?: Partial<MobileCaptureActionBinding>) => boolean
  dispatchBack: (eventId?: string) => BackHandlingEffect
  dispatchPause: (pausedAt?: string, eventId?: string) => LifecycleEffect
  dispatchResume: (eventId?: string) => LifecycleEffect
  simulateRotationRecreate: (nextSession?: Session | null, nextGeneration?: number) => void
  switchSession: (nextSession: Session | null, nextGeneration?: number) => void
  setDraftPortEnabled: (enabled: boolean) => void
  setDeferSaves: (defer: boolean) => void
  setKeyboardOpen: (open: boolean) => void
  unmount: () => void
}

type HarnessReactState = {
  session: Session | null
  sessionGeneration: number
  draftPort: DraftPort | null
  initialDraft: CaptureDraftState | undefined
  startOnWorkbench: boolean
  initialPanel: MobileCapturePanel
  offline: boolean
  safeAreaInsets: Partial<SafeAreaInsets> | undefined
  keyboardInsetOverride: number | undefined
  mountKey: number
}

function createInMemoryNavStore(): NavigationSnapshotStore {
  let value: unknown = undefined
  return {
    save(snapshot) {
      value = structuredClone(snapshot)
    },
    load() {
      return value === undefined ? undefined : structuredClone(value)
    },
    clear() {
      value = undefined
    },
  }
}

function createInMemoryCaptureStore(): MobileCaptureSnapshotStore {
  let value: MobileCaptureSnapshot | undefined = undefined
  return {
    save(snapshot) {
      value = structuredClone(snapshot)
    },
    load() {
      return value === undefined ? undefined : structuredClone(value)
    },
    clear() {
      value = undefined
    },
  }
}

export function mountMobileCaptureHarness(
  container: HTMLElement,
  options: MountMobileCaptureHarnessOptions = {},
): MobileCaptureHarnessController {
  const log: MobileCaptureHarnessLog = {
    forwardedActions: [],
    nativeCaptureRequests: [],
    saveInputs: [],
    retryCalls: [],
    cancelCalls: [],
    acceptedSnapshots: [],
    conflictSnapshots: [],
    backEffects: [],
    lifecycleEffects: [],
    rootExits: [],
    sessionExpiredCount: 0,
  }

  let deferSaves = options.deferSaves ?? false
  const pendingSaves: DeferredSaveControl[] = []
  const subscribers = new Set<(snapshot: DraftSnapshot) => void>()

  const createSyntheticPort = (): DraftPort => ({
    save(input, signal) {
      log.saveInputs.push(structuredClone(input))
      const defaultSnapshot: DraftSnapshot = {
        draftId: input.draftId,
        version: input.expectedVersion + 1,
        state: { state: 'local' },
      }
      if (!deferSaves) {
        return Promise.resolve(defaultSnapshot)
      }
      return new Promise<DraftSnapshot>((resolve, reject) => {
        pendingSaves.push({ input, signal, resolve, reject })
      })
    },
    async retry(draftId, version) {
      log.retryCalls.push({ draftId, version })
    },
    async cancel(draftId, version) {
      log.cancelCalls.push({ draftId, version })
    },
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
  })

  const navStore = createInMemoryNavStore()
  const captureStore = createInMemoryCaptureStore()

  let handleRef: MobileCaptureHandle | null = null
  let pushReactState: ((next: HarnessReactState) => void) | null = null
  let latestItems: readonly CaptureItem[] = []

  let currentState: HarnessReactState = {
    session: options.session !== undefined ? options.session : { ...exampleSession },
    sessionGeneration: options.sessionGeneration ?? 1,
    draftPort: options.omitDraftPort ? null : createSyntheticPort(),
    initialDraft: undefined,
    startOnWorkbench: options.startOnWorkbench ?? false,
    initialPanel: options.initialPanel ?? 'note',
    offline: options.offline ?? false,
    safeAreaInsets: options.safeAreaInsets,
    keyboardInsetOverride: options.keyboardInsetOverride,
    mountKey: 1,
  }

  const updateReactState = (patch: Partial<HarnessReactState>) => {
    currentState = { ...currentState, ...patch }
    pushReactState?.(currentState)
  }

  function HarnessHost() {
    const [state, setState] = useState<HarnessReactState>(currentState)

    useEffect(() => {
      pushReactState = setState
      setState(currentState)
      return () => {
        pushReactState = null
      }
    }, [])

    return createElement(MobileCapturePage, {
      key: state.mountKey,
      session: state.session,
      sessionGeneration: state.sessionGeneration,
      draftPort: state.draftPort,
      initialDraft: state.initialDraft,
      startOnWorkbench: state.startOnWorkbench,
      initialPanel: state.initialPanel,
      offline: state.offline,
      safeAreaInsets: state.safeAreaInsets,
      keyboardInsetOverride: state.keyboardInsetOverride,
      navSnapshotStore: navStore,
      captureSnapshotStore: captureStore,
      controllerRef: (instance: MobileCaptureHandle | null) => {
        handleRef = instance
      },
      onItemsChange: (nextItems) => {
        latestItems = nextItems
      },
      onForwardAction: (action) => {
        log.forwardedActions.push(action)
      },
      onRequestNativeCapture: (action) => {
        log.nativeCaptureRequests.push(action)
      },
      onDraftSnapshotAccepted: (snapshot) => {
        log.acceptedSnapshots.push(snapshot)
      },
      onInspectConflict: (snapshot) => {
        log.conflictSnapshots.push(snapshot)
      },
      onBackEffect: (effect) => {
        log.backEffects.push(effect)
      },
      onLifecycleEffect: (effect) => {
        log.lifecycleEffects.push(effect)
      },
      onRootExit: (route) => {
        log.rootExits.push(route)
      },
      onSessionExpired: () => {
        log.sessionExpiredCount += 1
      },
    })
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(HarnessHost)))

  const lastBinding = (
    override?: Partial<MobileCaptureActionBinding>,
  ): MobileCaptureActionBinding | null => {
    const last = log.nativeCaptureRequests[log.nativeCaptureRequests.length - 1]
    if (!last) return null
    return {
      requestId: last.requestId,
      intentId: last.intentId,
      kind: last.kind,
      sessionScopeKey: last.sessionScopeKey,
      scopeEpoch: last.scopeEpoch,
      draftId: last.draftId,
      requestSeq: last.requestSeq,
      ...(last.kind === 'camera-retake' ? { targetItemId: last.targetItemId } : {}),
      ...override,
    }
  }

  return {
    log,
    getState: () => {
      if (!handleRef) {
        throw new Error('MobileCapturePage harness handle is not mounted')
      }
      return handleRef.getState()
    },
    getPendingSaveCount: () => pendingSaves.length,
    resolveNextSave: (override) => {
      const next = pendingSaves.shift()
      if (!next) return false
      const snap: DraftSnapshot = {
        draftId: override?.draftId ?? next.input.draftId,
        version: override?.version ?? next.input.expectedVersion + 1,
        state: (override?.state ?? { state: 'local' }) as SaveState,
      }
      next.resolve(snap)
      return true
    },
    rejectNextSave: (error) => {
      const next = pendingSaves.shift()
      if (!next) return false
      next.reject(error)
      return true
    },
    pushSubscribedSnapshot: (snapshot) => {
      for (const listener of Array.from(subscribers)) {
        listener(snapshot)
      }
    },
    completeLastNativeCapture: (fileNames, bindingOverride) => {
      const binding = lastBinding(bindingOverride)
      if (!binding || !handleRef) return false
      const files = fileNames.map((name, idx) =>
        createSyntheticPngFile(name, `${binding.requestId}-${idx}`),
      )
      return handleRef.completeNativeCapture(binding, files)
    },
    cancelLastNativeCapture: (bindingOverride) => {
      const binding = lastBinding(bindingOverride)
      if (!binding || !handleRef) return false
      return handleRef.cancelNativeCapture(binding)
    },
    failLastNativeCapture: (code, bindingOverride) => {
      const binding = lastBinding(bindingOverride)
      if (!binding || !handleRef) return false
      return handleRef.failNativeCapture(binding, code)
    },
    dispatchBack: (eventId) => {
      if (!handleRef) return { kind: 'ignored-stale' }
      return handleRef.handleBack(eventId)
    },
    dispatchPause: (pausedAt, eventId) => {
      if (!handleRef) return { kind: 'none' }
      return handleRef.pause(pausedAt, eventId)
    },
    dispatchResume: (eventId) => {
      if (!handleRef) return { kind: 'none' }
      return handleRef.resume(eventId)
    },
    simulateRotationRecreate: (nextSession, nextGeneration) => {
      const sameSession =
        nextSession === undefined &&
        (nextGeneration === undefined || nextGeneration === currentState.sessionGeneration)
      handleRef?.pause('2026-12-24T08:40:00Z')
      const retainedFileItems = sameSession
        ? latestItems.filter((item) => item.kind === 'file')
        : []
      updateReactState({
        ...(nextSession !== undefined ? { session: nextSession } : {}),
        ...(nextGeneration !== undefined ? { sessionGeneration: nextGeneration } : {}),
        initialDraft:
          retainedFileItems.length > 0 ? { text: '', items: [...retainedFileItems] } : undefined,
        mountKey: currentState.mountKey + 1,
      })
    },
    switchSession: (nextSession, nextGeneration) => {
      updateReactState({
        session: nextSession,
        sessionGeneration: nextGeneration ?? currentState.sessionGeneration + 1,
      })
    },
    setDraftPortEnabled: (enabled) => {
      updateReactState({
        draftPort: enabled ? createSyntheticPort() : null,
      })
    },
    setDeferSaves: (defer) => {
      deferSaves = defer
    },
    setKeyboardOpen: (open) => {
      handleRef?.setKeyboardOpen(open)
    },
    unmount: () => {
      pushReactState = null
      pendingSaves.length = 0
      subscribers.clear()
      root.unmount()
    },
  }
}
