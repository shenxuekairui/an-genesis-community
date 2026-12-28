import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import type { EditPreferences, Preferences } from '../../../../contracts/identity.ts'
import { SettingsView, type ConflictResolutionAction } from './SettingsView.tsx'
import type {
  ModelOption,
  PinCatalogItem,
  PreferencesConflictState,
} from './settings-validation.ts'

export type SettingsHarnessEventLog = {
  saves: EditPreferences[]
  reloads: number
  conflictResolutions: Array<{
    action: ConflictResolutionAction
    serverVersion?: number | undefined
  }>
  accountOpens: number
  syncQueueOpens: number
  syncRetries: number
}

export type SettingsHarnessState = {
  session: Session | null
  sessionGeneration: number
  preferences: Preferences | null
  availableModels: readonly ModelOption[]
  pinCatalog?: readonly PinCatalogItem[] | undefined
  offline: boolean
  unsyncedCount: number
  saveState?: SaveState | undefined
  saveDetail?: string | undefined
  conflict?: PreferencesConflictState | null | undefined
  loading?: boolean | undefined
  simulateNextConflict?: Preferences | true | null | undefined
  simulateNextErrorCode?: string | null | undefined
}

export type MountSettingsHarnessOptions = Partial<SettingsHarnessState>

export const DEFAULT_HARNESS_SESSION: Session = {
  userId: '11111111-1111-4111-8111-111111111111',
  spaceId: '22222222-2222-4222-8222-222222222222',
  canInvite: true,
  aiEnabled: false,
  promptBytes: 26_214_400,
  maxFileBytes: 104_857_600,
}

export const DEFAULT_HARNESS_PREFERENCES: Preferences = {
  version: 1,
  home: 'workbench',
  pins: ['daily', 'workflow'],
  aiEnabled: false,
  textModelId: null,
  visionModelId: null,
}

function buildSimulatedServerConflict(
  current: Preferences,
  patch: EditPreferences,
  override: Preferences | true,
): Preferences {
  if (override !== true) {
    return {
      ...override,
      pins: [...override.pins],
    }
  }
  const alternateHome: Preferences['home'] =
    patch.home === 'find' ? 'library' : current.home === 'workbench' ? 'find' : 'workbench'
  return {
    version: Math.max(current.version + 1, patch.baseVersion + 1),
    home: alternateHome,
    pins: current.pins.includes('inbox') ? ['daily'] : [...current.pins, 'inbox'].slice(0, 12),
    aiEnabled: current.aiEnabled,
    textModelId: current.textModelId,
    visionModelId: current.visionModelId,
  }
}

// Dev / Playwright mount harness strictly inside web/src/views/settings/.
// No network requests; never imported by web/src/main.tsx or bundled into production builds.
export function mountSettingsViewHarness(
  container: HTMLElement,
  options: MountSettingsHarnessOptions = {},
): {
  log: SettingsHarnessEventLog
  setState: (patch: Partial<SettingsHarnessState>) => void
  getState: () => SettingsHarnessState
  unmount: () => void
} {
  const log: SettingsHarnessEventLog = {
    saves: [],
    reloads: 0,
    conflictResolutions: [],
    accountOpens: 0,
    syncQueueOpens: 0,
    syncRetries: 0,
  }

  let currentState: SettingsHarnessState = {
    session: options.session === undefined ? DEFAULT_HARNESS_SESSION : options.session,
    sessionGeneration: options.sessionGeneration ?? 1,
    preferences:
      options.preferences === undefined ? DEFAULT_HARNESS_PREFERENCES : options.preferences,
    availableModels: options.availableModels ?? [],
    ...(options.pinCatalog !== undefined ? { pinCatalog: options.pinCatalog } : {}),
    offline: options.offline ?? false,
    unsyncedCount: options.unsyncedCount ?? 0,
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    ...(options.saveDetail !== undefined ? { saveDetail: options.saveDetail } : {}),
    ...(options.conflict !== undefined ? { conflict: options.conflict } : {}),
    ...(options.loading !== undefined ? { loading: options.loading } : {}),
    ...(options.simulateNextConflict !== undefined
      ? { simulateNextConflict: options.simulateNextConflict }
      : {}),
    ...(options.simulateNextErrorCode !== undefined
      ? { simulateNextErrorCode: options.simulateNextErrorCode }
      : {}),
  }

  let serverSnapshot: Preferences | null =
    currentState.preferences ? { ...currentState.preferences, pins: [...currentState.preferences.pins] } : null
  let pushStateToReact: ((next: SettingsHarnessState) => void) | null = null

  function hasSessionIdentityChanged(prev: Session | null, next: Session | null): boolean {
    if (prev === null && next === null) return false
    if (prev === null || next === null) return true
    return prev.userId !== next.userId || prev.spaceId !== next.spaceId
  }

  function updateState(patch: Partial<SettingsHarnessState>) {
    const prevSession = currentState.session
    const hasSessionPatch = 'session' in patch
    const nextSession = hasSessionPatch ? (patch.session ?? null) : prevSession
    const sessionChanged = hasSessionPatch && hasSessionIdentityChanged(prevSession, nextSession)
    const signedOut = hasSessionPatch && nextSession === null && prevSession !== null

    const normalizedPatch: Partial<SettingsHarnessState> = { ...patch }

    if (sessionChanged || signedOut) {
      if (!('sessionGeneration' in patch) || patch.sessionGeneration === undefined) {
        normalizedPatch.sessionGeneration = currentState.sessionGeneration + 1
      }
      if (!('conflict' in patch)) {
        normalizedPatch.conflict = null
      }
      if (!('simulateNextConflict' in patch)) {
        normalizedPatch.simulateNextConflict = null
      }
      if (!('simulateNextErrorCode' in patch)) {
        normalizedPatch.simulateNextErrorCode = null
      }
      if (!('preferences' in patch)) {
        normalizedPatch.preferences = null
      }
    }

    currentState = { ...currentState, ...normalizedPatch }
    if ('preferences' in normalizedPatch) {
      serverSnapshot = normalizedPatch.preferences
        ? { ...normalizedPatch.preferences, pins: [...normalizedPatch.preferences.pins] }
        : null
    }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<SettingsHarnessState>(currentState)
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
        style: { padding: '12px', maxWidth: '960px', margin: '0 auto' },
      },
      createElement(SettingsView, {
        session: state.session,
        sessionGeneration: state.sessionGeneration,
        preferences: state.preferences,
        availableModels: state.availableModels,
        pinCatalog: state.pinCatalog,
        offline: state.offline,
        unsyncedCount: state.unsyncedCount,
        saveState: state.saveState,
        saveDetail: state.saveDetail,
        conflict: state.conflict,
        loading: state.loading,
        onSavePreferences: async (patch) => {
          log.saves.push(patch)
          const latest = currentState

          if (latest.simulateNextErrorCode) {
            const errorCode = latest.simulateNextErrorCode
            updateState({ simulateNextErrorCode: null })
            setStatus(`error:${errorCode}`)
            throw { code: errorCode }
          }

          if (latest.simulateNextConflict && latest.preferences) {
            const serverCurrent = buildSimulatedServerConflict(
              serverSnapshot ?? latest.preferences,
              patch,
              latest.simulateNextConflict,
            )
            serverSnapshot = { ...serverCurrent, pins: [...serverCurrent.pins] }
            updateState({
              simulateNextConflict: null,
              saveState: {
                state: 'conflict',
                baseVersion: patch.baseVersion,
                currentVersion: serverCurrent.version,
              },
            })
            setStatus(`conflict:v${patch.baseVersion}->v${serverCurrent.version}`)
            throw {
              code: 'VERSION_CONFLICT',
              details: {
                baseVersion: patch.baseVersion,
                currentVersion: serverCurrent.version,
                current: serverCurrent,
              },
            }
          }

          const base = serverSnapshot ?? latest.preferences ?? DEFAULT_HARNESS_PREFERENCES
          const next: Preferences = {
            version: Math.max(base.version, patch.baseVersion) + 1,
            home: patch.home ?? base.home,
            pins: patch.pins ? [...patch.pins] : [...base.pins],
            aiEnabled: patch.aiEnabled ?? base.aiEnabled,
            textModelId:
              patch.textModelId !== undefined ? patch.textModelId : base.textModelId,
            visionModelId:
              patch.visionModelId !== undefined ? patch.visionModelId : base.visionModelId,
          }

          serverSnapshot = { ...next, pins: [...next.pins] }
          updateState({
            preferences: next,
            conflict: null,
            saveState: { state: 'synced' },
          })
          setStatus(`saved:v${next.version}:home=${next.home}:pins=${next.pins.length}`)
          return next
        },
        onReloadPreferences: async () => {
          log.reloads += 1
          const current = serverSnapshot ?? currentState.preferences ?? DEFAULT_HARNESS_PREFERENCES
          updateState({ preferences: current })
          setStatus(`reloaded:v${current.version}`)
          return current
        },
        onResolveConflict: (action, serverCurrent) => {
          log.conflictResolutions.push({
            action,
            ...(serverCurrent ? { serverVersion: serverCurrent.version } : {}),
          })
          if (serverCurrent && action === 'adopt_server') {
            updateState({
              preferences: serverCurrent,
              conflict: null,
              saveState: { state: 'synced' },
            })
          } else {
            updateState({
              conflict: null,
              saveState: { state: 'unsaved' },
            })
          }
          setStatus(`resolved:${action}`)
        },
        onOpenAccount: () => {
          log.accountOpens += 1
          setStatus('open-account')
        },
        onOpenSyncQueue: () => {
          log.syncQueueOpens += 1
          setStatus('open-sync-queue')
        },
        onRetrySync: () => {
          log.syncRetries += 1
          setStatus('retry-sync')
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
    unmount: () => {
      pushStateToReact = null
      root.unmount()
    },
  }
}
