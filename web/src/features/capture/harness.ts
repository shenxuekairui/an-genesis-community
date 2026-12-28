import { createElement, createRef, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Session } from '../../../../contracts/core.ts'
import type { DraftInput, DraftPort, DraftSnapshot } from '../../../../contracts/drafts.ts'
import type { CaptureActionId } from '../../ui/index.ts'
import type { LogoutChoice } from '../../views/account/index.ts'
import type {
  CameraPermissionState,
  CaptureDraftState,
  CaptureEntryOrigin,
  NativeCameraRequest,
} from '../../views/capture/index.ts'
import type { PendingItem, RecentItem } from '../../views/home/HomeContent.tsx'
import { CaptureDraftWorkspace } from './CaptureDraftWorkspace.tsx'
import type {
  CaptureWorkspaceHandle,
  CaptureWorkspaceStateSnapshot,
  DraftSaveErrorCode,
  NativeCaptureKind,
  NativeCaptureRequestBinding,
  PendingNativeCaptureRequest,
  PreparedDraftFile,
} from './types.ts'

export const HARNESS_SESSION_A: Session = {
  userId: '11111111-1111-4111-8111-111111111111',
  spaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  canInvite: true,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

export const HARNESS_SESSION_B: Session = {
  userId: '22222222-2222-4222-8222-222222222222',
  spaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  canInvite: false,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

export type CaptureWorkspaceHarnessScenario =
  | 'signed-in'
  | 'signed-out'
  | 'offline'
  | 'no-port'
  | 'camera-denied'

export type CaptureWorkspaceHarnessEventLog = {
  saves: Array<{
    input: DraftInput
    aborted: boolean
  }>
  preparedFiles: Array<{
    draftId: string
    files: readonly PreparedDraftFile[]
  }>
  retries: Array<{ draftId: string; version: number }>
  cancels: Array<{ draftId: string; version: number }>
  acceptedSnapshots: DraftSnapshot[]
  nativeCameraRequests: NativeCameraRequest[]
  nativeAlbumRequests: number
  nativeFilesRequests: number
  logouts: LogoutChoice[]
  sessionExpiredCount: number
  conflictInspections: DraftSnapshot[]
  activeSubscribers: number
  unsubscribeCount: number
}

export type MountCaptureWorkspaceHarnessOptions = {
  scenario?: CaptureWorkspaceHarnessScenario | undefined
  session?: Session | null | undefined
  sessionGeneration?: number | undefined
  offline?: boolean | undefined
  cameraPermission?: CameraPermissionState | undefined
  unsyncedCount?: number | undefined
  initialDraftId?: string | undefined
  initialDraft?: CaptureDraftState | undefined
  initialSnapshot?: DraftSnapshot | undefined
  recentItems?: readonly RecentItem[] | undefined
  pendingItems?: readonly PendingItem[] | undefined
  enableNativeCallbacks?: boolean | undefined
  useNullPort?: boolean | undefined
}

export type CaptureWorkspaceHarnessController = {
  readonly log: CaptureWorkspaceHarnessEventLog
  readonly getLog: () => CaptureWorkspaceHarnessEventLog
  readonly getState: () => CaptureWorkspaceStateSnapshot
  readonly setSession: (session: Session | null, sessionGeneration?: number) => void
  readonly switchSession: (nextSession: Session | null) => void
  readonly setOffline: (offline: boolean) => void
  readonly setCameraPermission: (permission: CameraPermissionState) => void
  readonly setUnsyncedCount: (count: number | undefined) => void
  readonly setNullPort: (isNull: boolean) => void
  readonly injectNextSaveError: (
    code: DraftSaveErrorCode,
    details?: Record<string, unknown>,
  ) => void
  readonly holdNextSave: () => void
  readonly resolveHeldSave: (override?: Partial<DraftSnapshot>) => boolean
  readonly rejectHeldSave: (err: unknown) => boolean
  readonly emitPortSnapshot: (snapshot: DraftSnapshot) => void
  readonly simulateNativeCameraCancel: (
    kind?: NativeCaptureKind,
    binding?: NativeCaptureRequestBinding,
  ) => boolean
  readonly simulateNativeCameraReturn: (
    files: readonly File[],
    origin?: CaptureEntryOrigin,
    binding?: NativeCaptureRequestBinding,
  ) => boolean
  readonly simulateNativeCameraFail: (
    kind?: NativeCaptureKind,
    code?: string,
    binding?: NativeCaptureRequestBinding,
  ) => boolean
  readonly getPendingNativeRequest: () => PendingNativeCaptureRequest | null
  readonly openCapture: (action?: CaptureActionId) => void
  readonly unmount: () => void
}

type HeldSaveRecord = {
  readonly input: DraftInput
  readonly resolve: (snapshot: DraftSnapshot) => void
  readonly reject: (err: unknown) => void
  readonly cleanup: () => void
}

type SyntheticPortState = {
  readonly port: DraftPort
  readonly emit: (snapshot: DraftSnapshot) => void
  readonly injectNextError: (code: DraftSaveErrorCode, details?: Record<string, unknown>) => void
  readonly holdNextSave: () => void
  readonly resolveHeldSave: (override?: Partial<DraftSnapshot>) => boolean
  readonly rejectHeldSave: (err: unknown) => boolean
}

type HarnessPatch = {
  session?: Session | null | undefined
  sessionGeneration?: number | undefined
  offline?: boolean | undefined
  cameraPermission?: CameraPermissionState | undefined
  unsyncedCount?: number | undefined
  draftPort?: DraftPort | null | undefined
}

function makeAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError')
  }
  const err = new Error('Aborted')
  err.name = 'AbortError'
  return err
}

export function createMemoryDraftPort(
  log: CaptureWorkspaceHarnessEventLog,
): SyntheticPortState {
  const listeners = new Set<(snapshot: DraftSnapshot) => void>()
  const versionByDraft = new Map<string, number>()
  let nextError: { code: DraftSaveErrorCode; details?: Record<string, unknown> } | null = null
  let shouldHoldNext = false
  let heldSave: HeldSaveRecord | null = null

  const emit = (snapshot: DraftSnapshot) => {
    for (const listener of Array.from(listeners)) {
      listener(snapshot)
    }
  }

  const port: DraftPort = {
    async save(input: DraftInput, signal?: AbortSignal): Promise<DraftSnapshot> {
      const saveEntry = { input, aborted: Boolean(signal?.aborted) }
      log.saves.push(saveEntry)

      if (signal?.aborted) {
        throw makeAbortError()
      }

      if (shouldHoldNext) {
        shouldHoldNext = false
        return new Promise<DraftSnapshot>((resolve, reject) => {
          const onAbort = () => {
            saveEntry.aborted = true
            if (heldSave && heldSave.resolve === resolve) {
              heldSave = null
            }
            reject(makeAbortError())
          }
          const cleanup = () => {
            signal?.removeEventListener('abort', onAbort)
          }
          signal?.addEventListener('abort', onAbort, { once: true })
          heldSave = { input, resolve, reject, cleanup }
        })
      }

      if (nextError !== null) {
        const injected = nextError
        nextError = null
        throw Object.assign(new Error(injected.code), {
          code: injected.code,
          ...(injected.details !== undefined ? { details: injected.details } : {}),
        })
      }

      const currentVersion = versionByDraft.get(input.draftId) ?? 0
      const nextVersion = Math.max(currentVersion, input.expectedVersion) + 1
      versionByDraft.set(input.draftId, nextVersion)
      return {
        draftId: input.draftId,
        version: nextVersion,
        state: { state: 'local' },
      }
    },

    async retry(draftId: string, version: number): Promise<void> {
      log.retries.push({ draftId, version })
      emit({
        draftId,
        version,
        state: { state: 'syncing' },
      })
    },

    async cancel(draftId: string, version: number): Promise<void> {
      log.cancels.push({ draftId, version })
      emit({
        draftId,
        version,
        state: { state: 'local' },
      })
    },

    subscribe(listener: (snapshot: DraftSnapshot) => void): () => void {
      listeners.add(listener)
      log.activeSubscribers += 1
      let unsubscribed = false
      return () => {
        if (unsubscribed) return
        unsubscribed = true
        listeners.delete(listener)
        log.activeSubscribers = Math.max(0, log.activeSubscribers - 1)
        log.unsubscribeCount += 1
      }
    },
  }

  return {
    port,
    emit,
    injectNextError: (code, details) => {
      nextError = details !== undefined ? { code, details } : { code }
    },
    holdNextSave: () => {
      shouldHoldNext = true
    },
    resolveHeldSave: (override) => {
      if (!heldSave) return false
      const current = heldSave
      heldSave = null
      current.cleanup()
      const currentVersion = versionByDraft.get(current.input.draftId) ?? 0
      const nextVersion =
        override?.version ?? Math.max(currentVersion, current.input.expectedVersion) + 1
      versionByDraft.set(current.input.draftId, nextVersion)
      current.resolve({
        draftId: override?.draftId ?? current.input.draftId,
        version: nextVersion,
        state: override?.state ?? { state: 'local' },
      })
      return true
    },
    rejectHeldSave: (err) => {
      if (!heldSave) return false
      const current = heldSave
      heldSave = null
      current.cleanup()
      current.reject(err)
      return true
    },
  }
}

function resolveScenarioDefaults(scenario: CaptureWorkspaceHarnessScenario | undefined): {
  session: Session | null
  offline: boolean
  cameraPermission: CameraPermissionState
  useNullPort: boolean
} {
  switch (scenario) {
    case 'signed-out':
      return {
        session: null,
        offline: false,
        cameraPermission: 'available',
        useNullPort: false,
      }
    case 'offline':
      return {
        session: HARNESS_SESSION_A,
        offline: true,
        cameraPermission: 'available',
        useNullPort: false,
      }
    case 'no-port':
      return {
        session: HARNESS_SESSION_A,
        offline: false,
        cameraPermission: 'available',
        useNullPort: true,
      }
    case 'camera-denied':
      return {
        session: HARNESS_SESSION_A,
        offline: false,
        cameraPermission: 'denied',
        useNullPort: false,
      }
    case 'signed-in':
    default:
      return {
        session: HARNESS_SESSION_A,
        offline: false,
        cameraPermission: 'available',
        useNullPort: false,
      }
  }
}

// Dev / Playwright browser test harness strictly inside web/src/features/capture/.
// Uses a synthetic in-memory DraftPort with zero network /api/ calls or real storage mutations.
export function mountCaptureWorkspaceHarness(
  container: HTMLElement,
  options: MountCaptureWorkspaceHarnessOptions = {},
): CaptureWorkspaceHarnessController {
  const defaults = resolveScenarioDefaults(options.scenario)

  const log: CaptureWorkspaceHarnessEventLog = {
    saves: [],
    preparedFiles: [],
    retries: [],
    cancels: [],
    acceptedSnapshots: [],
    nativeCameraRequests: [],
    nativeAlbumRequests: 0,
    nativeFilesRequests: 0,
    logouts: [],
    sessionExpiredCount: 0,
    conflictInspections: [],
    activeSubscribers: 0,
    unsubscribeCount: 0,
  }

  let activeSyntheticPort = createMemoryDraftPort(log)
  let currentSession: Session | null =
    options.session !== undefined ? options.session : defaults.session
  let currentGeneration = options.sessionGeneration ?? 0
  let currentOffline = options.offline ?? defaults.offline
  let currentCameraPermission: CameraPermissionState =
    options.cameraPermission ?? defaults.cameraPermission
  let currentUnsyncedCount: number | undefined = options.unsyncedCount
  let currentPort: DraftPort | null =
    (options.useNullPort ?? defaults.useNullPort) ? null : activeSyntheticPort.port

  const controllerRef = createRef<CaptureWorkspaceHandle | null>()
  let applyPatch: ((patch: HarnessPatch) => void) | null = null
  const queuedPatches: HarnessPatch[] = []

  const dispatchPatch = (patch: HarnessPatch) => {
    if (applyPatch) {
      applyPatch(patch)
    } else {
      queuedPatches.push(patch)
    }
  }

  function Harness() {
    const [session, setSessionState] = useState<Session | null>(currentSession)
    const [sessionGeneration, setSessionGenerationState] = useState<number>(currentGeneration)
    const [offline, setOfflineState] = useState<boolean>(currentOffline)
    const [cameraPermission, setCameraPermissionState] =
      useState<CameraPermissionState>(currentCameraPermission)
    const [unsyncedCount, setUnsyncedCountState] = useState<number | undefined>(
      currentUnsyncedCount,
    )
    const [draftPort, setDraftPortState] = useState<DraftPort | null>(currentPort)

    useEffect(() => {
      const handler = (patch: HarnessPatch) => {
        if ('session' in patch) setSessionState(patch.session ?? null)
        if (patch.sessionGeneration !== undefined) {
          setSessionGenerationState(patch.sessionGeneration)
        }
        if (patch.offline !== undefined) setOfflineState(patch.offline)
        if (patch.cameraPermission !== undefined) {
          setCameraPermissionState(patch.cameraPermission)
        }
        if ('unsyncedCount' in patch) setUnsyncedCountState(patch.unsyncedCount)
        if ('draftPort' in patch) setDraftPortState(patch.draftPort ?? null)
      }
      applyPatch = handler
      while (queuedPatches.length > 0) {
        const next = queuedPatches.shift()
        if (next) handler(next)
      }
      return () => {
        if (applyPatch === handler) applyPatch = null
      }
    }, [])

    return createElement(CaptureDraftWorkspace, {
      session,
      sessionGeneration,
      draftPort,
      initialDraftId: options.initialDraftId,
      initialDraft: options.initialDraft,
      initialSnapshot: options.initialSnapshot,
      recentItems: options.recentItems,
      pendingItems: options.pendingItems,
      unsyncedCount,
      offline,
      cameraPermission,
      controllerRef,
      onPrepareDraftFiles: (draftId, files) => {
        log.preparedFiles.push({ draftId, files })
      },
      onRequestNativeCamera: options.enableNativeCallbacks
        ? (request) => {
            log.nativeCameraRequests.push(request)
          }
        : undefined,
      onRequestNativeAlbum: options.enableNativeCallbacks
        ? () => {
            log.nativeAlbumRequests += 1
          }
        : undefined,
      onRequestNativeFiles: options.enableNativeCallbacks
        ? () => {
            log.nativeFilesRequests += 1
          }
        : undefined,
      onDraftSnapshotAccepted: (snapshot) => {
        log.acceptedSnapshots.push(snapshot)
      },
      onSessionExpired: () => {
        log.sessionExpiredCount += 1
      },
      onInspectConflict: (snapshot) => {
        log.conflictInspections.push(snapshot)
      },
      onLogout: async (choice) => {
        log.logouts.push(choice)
        currentGeneration += 1
        currentSession = null
        if (choice === 'clear-local') {
          currentUnsyncedCount = 0
        }
        dispatchPatch({
          session: null,
          sessionGeneration: currentGeneration,
          unsyncedCount: currentUnsyncedCount,
        })
      },
      accountProps: {
        onLogin: async () => {
          currentGeneration += 1
          currentSession = HARNESS_SESSION_A
          activeSyntheticPort = createMemoryDraftPort(log)
          currentPort = activeSyntheticPort.port
          dispatchPatch({
            session: currentSession,
            sessionGeneration: currentGeneration,
            draftPort: currentPort,
          })
        },
      },
    })
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  const requireHandle = (): CaptureWorkspaceHandle => {
    if (!controllerRef.current) {
      throw new Error('CAPTURE_WORKSPACE_HARNESS_NOT_MOUNTED')
    }
    return controllerRef.current
  }

  return {
    log,
    getLog: () => log,
    getState: () => requireHandle().getState(),
    setSession: (nextSession, generation) => {
      currentSession = nextSession
      if (generation !== undefined) {
        currentGeneration = generation
      }
      dispatchPatch({
        session: currentSession,
        sessionGeneration: currentGeneration,
      })
    },
    switchSession: (nextSession) => {
      currentGeneration += 1
      currentSession = nextSession
      activeSyntheticPort = createMemoryDraftPort(log)
      currentPort = nextSession ? activeSyntheticPort.port : null
      dispatchPatch({
        session: currentSession,
        sessionGeneration: currentGeneration,
        draftPort: currentPort,
      })
    },
    setOffline: (nextOffline) => {
      currentOffline = nextOffline
      dispatchPatch({ offline: nextOffline })
    },
    setCameraPermission: (nextPerm) => {
      currentCameraPermission = nextPerm
      dispatchPatch({ cameraPermission: nextPerm })
    },
    setUnsyncedCount: (nextCount) => {
      currentUnsyncedCount = nextCount
      dispatchPatch({ unsyncedCount: nextCount })
    },
    setNullPort: (isNull) => {
      currentPort = isNull ? null : activeSyntheticPort.port
      dispatchPatch({ draftPort: currentPort })
    },
    injectNextSaveError: (code, details) => {
      activeSyntheticPort.injectNextError(code, details)
    },
    holdNextSave: () => {
      activeSyntheticPort.holdNextSave()
    },
    resolveHeldSave: (override) => activeSyntheticPort.resolveHeldSave(override),
    rejectHeldSave: (err) => activeSyntheticPort.rejectHeldSave(err),
    emitPortSnapshot: (snapshot) => {
      activeSyntheticPort.emit(snapshot)
    },
    getPendingNativeRequest: () => requireHandle().getState().pendingNativeRequest,
    simulateNativeCameraCancel: (kind = 'camera-append', binding) => {
      const handle = requireHandle()
      const resolvedBinding = binding ?? handle.getState().pendingNativeRequest
      if (!resolvedBinding) return false
      return handle.notifyNativeRequestCancelled(kind, resolvedBinding)
    },
    simulateNativeCameraReturn: (files, origin = 'camera', binding) => {
      const handle = requireHandle()
      const resolvedBinding = binding ?? handle.getState().pendingNativeRequest
      if (!resolvedBinding) return false
      return handle.appendCapturedFiles(files, origin, resolvedBinding)
    },
    simulateNativeCameraFail: (kind = 'camera-append', code = 'CAPTURE_FAILED', binding) => {
      const handle = requireHandle()
      const resolvedBinding = binding ?? handle.getState().pendingNativeRequest
      if (!resolvedBinding) return false
      return handle.notifyNativeRequestFailed(kind, code, resolvedBinding)
    },
    openCapture: (action) => {
      requireHandle().openCapture(action)
    },
    unmount: () => {
      root.unmount()
    },
  }
}

declare global {
  interface Window {
    __ELN_A11_HARNESS__?: {
      readonly mount: typeof mountCaptureWorkspaceHarness
      readonly HARNESS_SESSION_A: Session
      readonly HARNESS_SESSION_B: Session
    }
  }
}

if (typeof window !== 'undefined') {
  window.__ELN_A11_HARNESS__ = {
    mount: mountCaptureWorkspaceHarness,
    HARNESS_SESSION_A,
    HARNESS_SESSION_B,
  }
}
