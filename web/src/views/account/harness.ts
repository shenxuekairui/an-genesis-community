import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import { AccountView } from './AccountView.tsx'
import {
  countCodePoints,
  type AccountAuthMode,
  type InvitationReceipt,
  type LogoutChoice,
  type ManagedInvitationSummary,
  type SessionList,
} from './account-validation.ts'

export const HARNESS_ADMIN_SESSION: Session = {
  userId: '11111111-1111-4111-8111-111111111111',
  spaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  canInvite: true,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

export const HARNESS_ORDINARY_SESSION: Session = {
  userId: '22222222-2222-4222-8222-222222222222',
  spaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  canInvite: false,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

export const HARNESS_DEFAULT_SESSIONS: SessionList = {
  items: [
    {
      id: '33333333-3333-4333-8333-333333333331',
      current: true,
      kind: 'web',
      expiresAt: '2026-12-30T12:00:00.000Z',
    },
    {
      id: '33333333-3333-4333-8333-333333333332',
      current: false,
      kind: 'device',
      expiresAt: '2026-12-29T08:30:00.000Z',
    },
  ],
}

export const HARNESS_DEFAULT_INVITATIONS: readonly ManagedInvitationSummary[] = [
  {
    id: '44444444-4444-4444-8444-444444444441',
    status: 'active',
    expiresAt: '2026-12-30T12:00:00.000Z',
  },
  {
    id: '44444444-4444-4444-8444-444444444442',
    status: 'claimed',
    expiresAt: '2026-12-28T12:00:00.000Z',
  },
]

export type AccountHarnessScenario =
  | 'signed-out'
  | 'ordinary'
  | 'admin'
  | 'admin-unsynced'
  | 'offline'

export type AccountHarnessEventLog = {
  logins: Array<{ login: string, passwordCodePoints: number }>
  claims: Array<{ login: string, tokenLength: number, passwordCodePoints: number }>
  resets: Array<{ tokenLength: number, newPasswordCodePoints: number }>
  createdInvitations: Array<{ expiresInDays: number, invitationId: string }>
  revokedInvitations: string[]
  refreshedSessionsCount: number
  revokedSessions: string[]
  passwordChanges: Array<{ oldPasswordCodePoints: number, newPasswordCodePoints: number }>
  logouts: LogoutChoice[]
  goToSyncCount: number
}

export type AccountHarnessStatePatch = {
  session?: Session | null | undefined
  sessionGeneration?: number | undefined
  mode?: AccountAuthMode | undefined
  sessions?: SessionList | null | undefined
  invitations?: readonly ManagedInvitationSummary[] | undefined
  unsyncedCount?: number | undefined
  offline?: boolean | undefined
  saveState?: SaveState | undefined
  failNextCode?: string | null | undefined
}

export type MountAccountHarnessOptions = {
  scenario?: AccountHarnessScenario | undefined
  session?: Session | null | undefined
  sessionGeneration?: number | undefined
  mode?: AccountAuthMode | undefined
  sessions?: SessionList | null | undefined
  invitations?: readonly ManagedInvitationSummary[] | undefined
  unsyncedCount?: number | undefined
  offline?: boolean | undefined
  saveState?: SaveState | undefined
  failNextCode?: string | null | undefined
}

export type AccountHarnessController = {
  log: AccountHarnessEventLog
  update: (patch: AccountHarnessStatePatch) => void
  switchAccount: (nextSession: Session | null) => void
  setFailNextCode: (code: string | null) => void
  unmount: () => void
}

function makeSyntheticToken(seq: number): string {
  const prefix = `syn_${String(seq).padStart(4, '0')}_`
  const pad = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let out = prefix
  for (let i = out.length; i < 43; i += 1) {
    out += pad[(i * 7 + seq) % pad.length] ?? 'A'
  }
  return out.slice(0, 43)
}

function makeSyntheticUuid(seq: number): string {
  const tail = String(seq).padStart(12, '0')
  return `55555555-5555-4555-8555-${tail}`
}

function makeAccountScopedSessions(session: Session, generation: number): SessionList {
  const userTag = session.userId.replace(/[^a-fA-F0-9]/g, '').slice(0, 4).padEnd(4, '0')
  const genTag = String(Math.max(0, generation) % 1000).padStart(3, '0')
  return {
    items: [
      {
        id: `${userTag}${genTag}1-0000-4000-8000-000000000001`,
        current: true,
        kind: 'web',
        expiresAt: '2026-12-30T12:00:00.000Z',
      },
      {
        id: `${userTag}${genTag}2-0000-4000-8000-000000000002`,
        current: false,
        kind: 'device',
        expiresAt: '2026-12-29T08:30:00.000Z',
      },
    ],
  }
}

function isDifferentAccount(prev: Session | null, next: Session | null): boolean {
  if (prev === null && next === null) return false
  if (prev === null || next === null) return true
  return prev.userId !== next.userId || prev.spaceId !== next.spaceId
}

function resolveScenarioDefaults(scenario: AccountHarnessScenario | undefined): {
  session: Session | null
  sessions: SessionList | null
  invitations: readonly ManagedInvitationSummary[]
  unsyncedCount: number
  offline: boolean
  saveState: SaveState | undefined
} {
  switch (scenario) {
    case 'ordinary':
      return {
        session: HARNESS_ORDINARY_SESSION,
        sessions: HARNESS_DEFAULT_SESSIONS,
        invitations: [],
        unsyncedCount: 0,
        offline: false,
        saveState: { state: 'synced' },
      }
    case 'admin':
      return {
        session: HARNESS_ADMIN_SESSION,
        sessions: HARNESS_DEFAULT_SESSIONS,
        invitations: HARNESS_DEFAULT_INVITATIONS,
        unsyncedCount: 0,
        offline: false,
        saveState: { state: 'synced' },
      }
    case 'admin-unsynced':
      return {
        session: HARNESS_ADMIN_SESSION,
        sessions: HARNESS_DEFAULT_SESSIONS,
        invitations: HARNESS_DEFAULT_INVITATIONS,
        unsyncedCount: 3,
        offline: false,
        saveState: { state: 'partial', pendingCount: 3 },
      }
    case 'offline':
      return {
        session: HARNESS_ORDINARY_SESSION,
        sessions: HARNESS_DEFAULT_SESSIONS,
        invitations: [],
        unsyncedCount: 2,
        offline: true,
        saveState: { state: 'local' },
      }
    case 'signed-out':
    default:
      return {
        session: null,
        sessions: null,
        invitations: [],
        unsyncedCount: 0,
        offline: false,
        saveState: undefined,
      }
  }
}

// Dev / Playwright mount harness strictly inside web/src/views/account/.
// Never calls /api/, never logs raw passwords or tokens, never bundled in production main.tsx.
export function mountAccountViewHarness(
  container: HTMLElement,
  options: MountAccountHarnessOptions = {},
): AccountHarnessController {
  const defaults = resolveScenarioDefaults(options.scenario)

  const log: AccountHarnessEventLog = {
    logins: [],
    claims: [],
    resets: [],
    createdInvitations: [],
    revokedInvitations: [],
    refreshedSessionsCount: 0,
    revokedSessions: [],
    passwordChanges: [],
    logouts: [],
    goToSyncCount: 0,
  }

  let seq = 1
  let pendingFailCode: string | null = options.failNextCode ?? null
  let currentSession: Session | null =
    options.session !== undefined ? options.session : defaults.session
  let currentGeneration = options.sessionGeneration ?? 0
  let applyPatch: ((patch: AccountHarnessStatePatch) => void) | null = null
  const queuedPatches: AccountHarnessStatePatch[] = []

  function consumeSimulatedError() {
    if (pendingFailCode) {
      const code = pendingFailCode
      pendingFailCode = null
      throw Object.assign(new Error(code), { code })
    }
  }

  function Harness() {
    const [session, setSession] = useState<Session | null>(currentSession)
    const [sessionGeneration, setSessionGeneration] = useState<number>(currentGeneration)
    const [mode, setMode] = useState<AccountAuthMode>(options.mode ?? 'login')
    const [sessions, setSessions] = useState<SessionList | null>(
      options.sessions !== undefined ? options.sessions : defaults.sessions,
    )
    const [invitations, setInvitations] = useState<readonly ManagedInvitationSummary[]>(
      options.invitations !== undefined ? options.invitations : defaults.invitations,
    )
    const [unsyncedCount, setUnsyncedCount] = useState<number | undefined>(
      'unsyncedCount' in options ? options.unsyncedCount : defaults.unsyncedCount,
    )
    const [offline, setOffline] = useState<boolean>(
      options.offline !== undefined ? options.offline : defaults.offline,
    )
    const [saveState, setSaveState] = useState<SaveState | undefined>(
      options.saveState !== undefined ? options.saveState : defaults.saveState,
    )
    const [statusText, setStatusText] = useState('ready')

    useEffect(() => {
      const handler = (patch: AccountHarnessStatePatch) => {
        if ('session' in patch) setSession(patch.session ?? null)
        if (patch.sessionGeneration !== undefined) setSessionGeneration(patch.sessionGeneration)
        if (patch.mode !== undefined) setMode(patch.mode)
        if ('sessions' in patch) setSessions(patch.sessions ?? null)
        if (patch.invitations !== undefined) setInvitations(patch.invitations)
        if ('unsyncedCount' in patch) setUnsyncedCount(patch.unsyncedCount)
        if (patch.offline !== undefined) setOffline(patch.offline)
        if ('saveState' in patch) setSaveState(patch.saveState)
        if ('failNextCode' in patch) pendingFailCode = patch.failNextCode ?? null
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

    return createElement(
      'main',
      { lang: 'zh-CN', style: { padding: '12px', maxWidth: '920px', margin: '0 auto' } },
      createElement(AccountView, {
        session,
        sessionGeneration,
        initialMode: mode,
        sessions,
        invitations,
        unsyncedCount,
        offline,
        saveState,
        onLogin: async (input) => {
          consumeSimulatedError()
          log.logins.push({
            login: input.login,
            passwordCodePoints: countCodePoints(input.password),
          })
          currentGeneration += 1
          currentSession = HARNESS_ADMIN_SESSION
          setSession(HARNESS_ADMIN_SESSION)
          setSessions(makeAccountScopedSessions(HARNESS_ADMIN_SESSION, currentGeneration))
          setInvitations(HARNESS_DEFAULT_INVITATIONS)
          setUnsyncedCount(0)
          setSaveState({ state: 'synced' })
          setSessionGeneration(currentGeneration)
          setStatusText('logged-in')
        },
        onClaimInvitation: async (input) => {
          consumeSimulatedError()
          log.claims.push({
            login: input.login,
            tokenLength: input.token.length,
            passwordCodePoints: countCodePoints(input.password),
          })
          currentGeneration += 1
          currentSession = HARNESS_ORDINARY_SESSION
          setSession(HARNESS_ORDINARY_SESSION)
          setSessions(makeAccountScopedSessions(HARNESS_ORDINARY_SESSION, currentGeneration))
          setInvitations([])
          setUnsyncedCount(0)
          setSaveState({ state: 'synced' })
          setSessionGeneration(currentGeneration)
          setStatusText('claimed')
        },
        onResetPassword: async (input) => {
          consumeSimulatedError()
          log.resets.push({
            tokenLength: input.token.length,
            newPasswordCodePoints: countCodePoints(input.newPassword),
          })
          setStatusText('password-reset')
        },
        onCreateInvitation: async (input): Promise<InvitationReceipt> => {
          consumeSimulatedError()
          const days = input.expiresInDays ?? 7
          const currentSeq = seq
          seq += 1
          const invitationId = makeSyntheticUuid(currentSeq)
          const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString()
          const receipt: InvitationReceipt = {
            invitationId,
            token: makeSyntheticToken(currentSeq),
            expiresAt,
          }
          log.createdInvitations.push({ expiresInDays: days, invitationId })
          setInvitations((prev) => [{ id: invitationId, status: 'active', expiresAt }, ...prev])
          setStatusText(`invited:days=${days}`)
          return receipt
        },
        onRevokeInvitation: async (invitationId) => {
          consumeSimulatedError()
          log.revokedInvitations.push(invitationId)
          setInvitations((prev) =>
            prev.map((item) =>
              item.id === invitationId ? { ...item, status: 'revoked' as const } : item,
            ),
          )
          setStatusText('invitation-revoked')
        },
        onRefreshSessions: async () => {
          consumeSimulatedError()
          log.refreshedSessionsCount += 1
          setStatusText(`sessions-refreshed:${log.refreshedSessionsCount}`)
        },
        onRevokeSession: async (sessionId) => {
          consumeSimulatedError()
          log.revokedSessions.push(sessionId)
          setSessions((prev) =>
            prev ? { items: prev.items.filter((item) => item.id !== sessionId) } : prev,
          )
          setStatusText('session-revoked')
        },
        onChangePassword: async (input) => {
          consumeSimulatedError()
          log.passwordChanges.push({
            oldPasswordCodePoints: countCodePoints(input.oldPassword),
            newPasswordCodePoints: countCodePoints(input.newPassword),
          })
          setStatusText('password-changed')
        },
        onLogout: async (choice) => {
          consumeSimulatedError()
          log.logouts.push(choice)
          currentGeneration += 1
          currentSession = null
          if (choice === 'clear-local') {
            setUnsyncedCount(0)
          }
          setSession(null)
          setSessions(null)
          setInvitations([])
          setSaveState(undefined)
          setSessionGeneration(currentGeneration)
          setStatusText(`logged-out:${choice}`)
        },
        onGoToSync: () => {
          log.goToSyncCount += 1
          setStatusText(`go-to-sync:${log.goToSyncCount}`)
        },
      }),
      createElement('output', { 'data-testid': 'account-harness-status' }, statusText),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  const dispatchPatch = (patch: AccountHarnessStatePatch) => {
    if ('failNextCode' in patch) {
      pendingFailCode = patch.failNextCode ?? null
    }
    if (applyPatch) {
      applyPatch(patch)
    } else {
      queuedPatches.push(patch)
    }
  }

  const update = (patch: AccountHarnessStatePatch) => {
    const effectivePatch: AccountHarnessStatePatch = { ...patch }
    if ('session' in patch) {
      const nextSession = patch.session ?? null
      const accountChanged = isDifferentAccount(currentSession, nextSession)
      if (patch.sessionGeneration !== undefined) {
        currentGeneration = patch.sessionGeneration
      } else if (accountChanged) {
        currentGeneration += 1
        effectivePatch.sessionGeneration = currentGeneration
      }
      if (accountChanged) {
        if (!('sessions' in patch)) {
          effectivePatch.sessions =
            nextSession === null
              ? null
              : makeAccountScopedSessions(nextSession, currentGeneration)
        }
        if (!('invitations' in patch)) {
          effectivePatch.invitations = []
        }
        if (!('unsyncedCount' in patch)) {
          effectivePatch.unsyncedCount = 0
        }
        if (!('saveState' in patch)) {
          effectivePatch.saveState = nextSession === null ? undefined : { state: 'synced' }
        }
        if (!('failNextCode' in patch)) {
          effectivePatch.failNextCode = null
        }
      }
      currentSession = nextSession
    } else if (patch.sessionGeneration !== undefined) {
      currentGeneration = patch.sessionGeneration
    }
    dispatchPatch(effectivePatch)
  }

  return {
    log,
    update,
    switchAccount: (nextSession) => {
      currentGeneration += 1
      currentSession = nextSession
      pendingFailCode = null
      const resetPatch: AccountHarnessStatePatch =
        nextSession === null
          ? {
              session: null,
              sessionGeneration: currentGeneration,
              sessions: null,
              invitations: [],
              unsyncedCount: 0,
              saveState: undefined,
              failNextCode: null,
            }
          : {
              session: nextSession,
              sessionGeneration: currentGeneration,
              sessions: makeAccountScopedSessions(nextSession, currentGeneration),
              invitations: [],
              unsyncedCount: 0,
              saveState: { state: 'synced' },
              failNextCode: null,
            }
      dispatchPatch(resetPatch)
    },
    setFailNextCode: (code) => {
      pendingFailCode = code
    },
    unmount: () => root.unmount(),
  }
}
