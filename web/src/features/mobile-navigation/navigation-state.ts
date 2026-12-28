import type {
  BackHandlingEffect,
  CaptureIntentKind,
  CaptureIntentOutcome,
  CaptureIntentResolutionEffect,
  DiscardPromptState,
  LifecycleEffect,
  MobileLifecycleSnapshot,
  MobileNavigationState,
  MobileRouteEntry,
  MobileRouteKind,
  OverlayEntry,
  PendingCaptureIntent,
} from './types.ts'

export const DEFAULT_ROOT_ROUTE: MobileRouteEntry = Object.freeze({
  id: 'root-workbench',
  kind: 'workbench',
  label: '工作台',
})

export const MAX_EVENT_DEDUP_HISTORY = 128
export const MAX_SETTLED_INTENTS = 128
export const MAX_ROUTE_STACK_DEPTH = 32
export const MOBILE_LIFECYCLE_SNAPSHOT_FORMAT = 'eln-mobile-nav/1' as const

export const ALLOWED_CAPTURE_ERROR_CODES = [
  'PERMISSION_DENIED',
  'STORAGE_FULL',
  'FILE_TOO_LARGE',
  'SESSION_EXPIRED',
  'STALE_SESSION',
  'CANCELLED',
  'CAPTURE_UNAVAILABLE',
  'CAPTURE_FAILED',
  'INVALID_INPUT',
  'UNKNOWN_ERROR',
] as const

export type SafeCaptureErrorCode = (typeof ALLOWED_CAPTURE_ERROR_CODES)[number]

export type StartCaptureIntentInput = Omit<PendingCaptureIntent, 'sessionKey' | 'status'>

export type HandleBackPressOptions = {
  readonly busy?: boolean | undefined
}

export type BackPressResult = {
  readonly state: MobileNavigationState
  readonly effect: BackHandlingEffect
}

export type LifecycleTransitionResult = {
  readonly state: MobileNavigationState
  readonly effect: LifecycleEffect
}

export type RestoreSnapshotOptions = {
  readonly settledIntentIds?: readonly string[] | undefined
}

export type CaptureIntentResolutionResult = {
  readonly state: MobileNavigationState
  readonly effect: CaptureIntentResolutionEffect
}

export type ParseLifecycleSnapshotResult =
  | { readonly ok: true, readonly snapshot: MobileLifecycleSnapshot }
  | { readonly ok: false, readonly reason: 'invalid_format' | 'corrupted' }

const ALLOWED_CAPTURE_ERROR_CODE_SET: ReadonlySet<string> = new Set(ALLOWED_CAPTURE_ERROR_CODES)

const ROOT_NAV_KINDS: ReadonlySet<string> = new Set([
  'workbench',
  'daily',
  'library',
  'workflow',
  'files',
  'inbox',
])

const ALLOWED_ROUTE_KINDS: ReadonlySet<string> = new Set([
  'workbench',
  'daily',
  'library',
  'workflow',
  'files',
  'inbox',
  'quick-capture',
  'capture-preview',
  'record-detail',
])

const ALLOWED_CAPTURE_INTENT_KINDS: ReadonlySet<string> = new Set([
  'camera-append',
  'camera-retake',
  'album-pick',
  'file-import',
])

const SNAPSHOT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'format',
  'sessionKey',
  'routeStack',
  'pendingCaptureIntent',
  'pausedAt',
])

const ROUTE_ENTRY_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'id',
  'kind',
  'label',
  'draftId',
  'recordCode',
  'dirty',
])

const PENDING_INTENT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'intentId',
  'kind',
  'sessionKey',
  'draftId',
  'targetSlotId',
  'routeId',
  'startedAt',
  'status',
])

function hasForbiddenUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x0000) return true
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function isValidNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !hasForbiddenUnicode(value)
}

function isMobileRouteKind(value: unknown): value is MobileRouteKind {
  return typeof value === 'string' && ALLOWED_ROUTE_KINDS.has(value)
}

function isRootNavKind(kind: MobileRouteKind): boolean {
  return ROOT_NAV_KINDS.has(kind)
}

function isCaptureIntentKind(value: unknown): value is CaptureIntentKind {
  return typeof value === 'string' && ALLOWED_CAPTURE_INTENT_KINDS.has(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOnlyAllowedOwnDataKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  if (Object.getOwnPropertySymbols(record).length > 0) return false
  const keys = Object.keys(record)
  const ownNames = Object.getOwnPropertyNames(record)
  if (ownNames.length !== keys.length) return false
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return false
    if (!allowedKeys.has(key)) return false
    const desc = Object.getOwnPropertyDescriptor(record, key)
    if (!desc || !desc.enumerable || !('value' in desc)) return false
  }
  return true
}

function getOwnDataProperty(record: Record<string, unknown>, key: string): {
  readonly present: boolean
  readonly value: unknown
} {
  const desc = Object.getOwnPropertyDescriptor(record, key)
  if (!desc || !desc.enumerable || !('value' in desc)) {
    return { present: false, value: undefined }
  }
  return { present: true, value: desc.value }
}

function normalizeRouteEntry(raw: unknown, strictClosed: boolean): MobileRouteEntry | null {
  if (strictClosed) {
    if (!isPlainRecord(raw) || !hasOnlyAllowedOwnDataKeys(raw, ROUTE_ENTRY_ALLOWED_KEYS)) {
      return null
    }
  } else if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const record = raw as Record<string, unknown>
  const readProp = (key: string): unknown =>
    strictClosed ? getOwnDataProperty(record, key).value : record[key]

  const id = readProp('id')
  const kind = readProp('kind')
  const label = readProp('label')
  const draftId = readProp('draftId')
  const recordCode = readProp('recordCode')
  const dirty = readProp('dirty')

  if (!isValidNonBlankString(id) || !isMobileRouteKind(kind) || !isValidNonBlankString(label)) {
    return null
  }
  if (draftId !== undefined && !isValidNonBlankString(draftId)) return null
  if (recordCode !== undefined && !isValidNonBlankString(recordCode)) return null
  if (dirty !== undefined && typeof dirty !== 'boolean') return null

  const normalized: {
    id: string
    kind: MobileRouteKind
    label: string
    draftId?: string
    recordCode?: string
    dirty?: boolean
  } = { id, kind, label }

  if (draftId !== undefined) normalized.draftId = draftId
  if (recordCode !== undefined) normalized.recordCode = recordCode
  if (dirty !== undefined) normalized.dirty = dirty

  return Object.freeze(normalized)
}

function normalizeOverlayEntry(raw: unknown): OverlayEntry | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const id = record['id']
  const label = record['label']
  const dismissible = record['dismissible']

  if (!isValidNonBlankString(id) || !isValidNonBlankString(label)) return null
  if (dismissible !== undefined && typeof dismissible !== 'boolean') return null

  const normalized: {
    id: string
    label: string
    dismissible?: boolean
  } = { id, label }

  if (dismissible !== undefined) normalized.dismissible = dismissible

  return Object.freeze(normalized)
}

function normalizePendingCaptureIntent(
  raw: unknown,
  expectedSessionKey: string,
  routesById: ReadonlyMap<string, MobileRouteEntry>,
  strictClosed: boolean,
): PendingCaptureIntent | null {
  if (strictClosed) {
    if (!isPlainRecord(raw) || !hasOnlyAllowedOwnDataKeys(raw, PENDING_INTENT_ALLOWED_KEYS)) {
      return null
    }
  } else if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const record = raw as Record<string, unknown>
  const readProp = (key: string): unknown =>
    strictClosed ? getOwnDataProperty(record, key).value : record[key]

  const intentId = readProp('intentId')
  const kind = readProp('kind')
  const sessionKey = readProp('sessionKey')
  const draftId = readProp('draftId')
  const targetSlotId = readProp('targetSlotId')
  const routeId = readProp('routeId')
  const startedAt = readProp('startedAt')
  const status = readProp('status')

  if (!isValidNonBlankString(intentId)) return null
  if (!isCaptureIntentKind(kind)) return null
  if (!isValidNonBlankString(sessionKey) || sessionKey !== expectedSessionKey) return null
  if (!isValidNonBlankString(draftId)) return null
  if (targetSlotId !== undefined && !isValidNonBlankString(targetSlotId)) return null
  if (!isValidNonBlankString(routeId)) return null
  const boundRoute = routesById.get(routeId)
  if (boundRoute === undefined) return null
  if (boundRoute.draftId !== undefined && boundRoute.draftId !== draftId) return null
  if (!isValidNonBlankString(startedAt)) return null
  if (status !== 'pending') return null

  const normalized: {
    intentId: string
    kind: CaptureIntentKind
    sessionKey: string
    draftId: string
    targetSlotId?: string
    routeId: string
    startedAt: string
    status: 'pending'
  } = {
    intentId,
    kind,
    sessionKey,
    draftId,
    routeId,
    startedAt,
    status: 'pending',
  }

  if (targetSlotId !== undefined) normalized.targetSlotId = targetSlotId

  return Object.freeze(normalized)
}

function findTopmostDirtyRoute(routes: readonly MobileRouteEntry[]): MobileRouteEntry | null {
  for (let i = routes.length - 1; i >= 0; i -= 1) {
    const route = routes[i]
    if (route !== undefined && route.dirty === true) {
      return route
    }
  }
  return null
}

function isIntentBoundToRoutes(
  intent: PendingCaptureIntent,
  routes: readonly MobileRouteEntry[],
): boolean {
  const boundRoute = routes.find((route) => route.id === intent.routeId)
  if (boundRoute === undefined) return false
  if (boundRoute.draftId !== undefined && boundRoute.draftId !== intent.draftId) {
    return false
  }
  return true
}

function reconcilePendingIntentForRoutes(
  state: MobileNavigationState,
  nextRouteStack: readonly MobileRouteEntry[],
  forceClear = false,
): {
  readonly pendingCaptureIntent: PendingCaptureIntent | null
  readonly settledIntentIds: readonly string[]
  readonly recoveredFromLifecycle: boolean
} {
  const activeIntent = state.pendingCaptureIntent
  if (activeIntent === null) {
    return {
      pendingCaptureIntent: null,
      settledIntentIds: state.settledIntentIds,
      recoveredFromLifecycle: state.recoveredFromLifecycle,
    }
  }

  if (!forceClear && isIntentBoundToRoutes(activeIntent, nextRouteStack)) {
    return {
      pendingCaptureIntent: activeIntent,
      settledIntentIds: state.settledIntentIds,
      recoveredFromLifecycle: state.recoveredFromLifecycle,
    }
  }

  return {
    pendingCaptureIntent: null,
    settledIntentIds: appendBoundedUnique(
      state.settledIntentIds,
      activeIntent.intentId,
      MAX_SETTLED_INTENTS,
    ),
    recoveredFromLifecycle: false,
  }
}

function buildDiscardPrompt(
  routeId: string,
  routeLabel: string,
  reason: DiscardPromptState['reason'],
  targetRoute?: MobileRouteEntry,
): DiscardPromptState {
  const prompt: {
    routeId: string
    routeLabel: string
    reason: DiscardPromptState['reason']
    targetRoute?: MobileRouteEntry
  } = {
    routeId,
    routeLabel,
    reason,
  }
  if (targetRoute !== undefined) {
    prompt.targetRoute = targetRoute
  }
  return Object.freeze(prompt)
}

function appendBoundedUnique(
  items: readonly string[],
  value: string,
  maxLength: number,
): readonly string[] {
  if (items.includes(value)) return items
  const next = [...items, value]
  const bounded = next.length > maxLength ? next.slice(next.length - maxLength) : next
  return Object.freeze(bounded)
}

function appendBoundedFifo(
  items: readonly string[],
  value: string,
  maxLength: number,
): readonly string[] {
  const next = [...items, value]
  const bounded = next.length > maxLength ? next.slice(next.length - maxLength) : next
  return Object.freeze(bounded)
}

function capRouteStack(routes: readonly MobileRouteEntry[]): readonly MobileRouteEntry[] {
  if (routes.length <= MAX_ROUTE_STACK_DEPTH) {
    return Object.freeze([...routes])
  }
  const root = routes[0]
  if (root === undefined) {
    return Object.freeze([DEFAULT_ROOT_ROUTE])
  }
  const tail = routes.slice(routes.length - (MAX_ROUTE_STACK_DEPTH - 1))
  return Object.freeze([root, ...tail])
}

function recordEventMeta(
  state: MobileNavigationState,
  eventId: string | undefined,
): {
  readonly handledEventIds: readonly string[]
  readonly lastHandledEventId: string | null
  readonly changed: boolean
} {
  if (!isValidNonBlankString(eventId)) {
    return {
      handledEventIds: state.handledEventIds,
      lastHandledEventId: state.lastHandledEventId,
      changed: false,
    }
  }
  return {
    handledEventIds: appendBoundedFifo(state.handledEventIds, eventId, MAX_EVENT_DEDUP_HISTORY),
    lastHandledEventId: eventId,
    changed: true,
  }
}

function freezeState(state: MobileNavigationState): MobileNavigationState {
  return Object.freeze(state)
}

function updateRouteDirtyFlag(entry: MobileRouteEntry, dirty: boolean): MobileRouteEntry {
  const updated: {
    id: string
    kind: MobileRouteKind
    label: string
    draftId?: string
    recordCode?: string
    dirty?: boolean
  } = {
    id: entry.id,
    kind: entry.kind,
    label: entry.label,
    dirty,
  }
  if (entry.draftId !== undefined) updated.draftId = entry.draftId
  if (entry.recordCode !== undefined) updated.recordCode = entry.recordCode
  return Object.freeze(updated)
}

export function sanitizeCaptureErrorCode(code: unknown): SafeCaptureErrorCode {
  if (typeof code === 'string' && ALLOWED_CAPTURE_ERROR_CODE_SET.has(code)) {
    return code as SafeCaptureErrorCode
  }
  return 'UNKNOWN_ERROR'
}

export function createInitialNavigationState(
  sessionKey: string,
  rootRoute?: MobileRouteEntry,
): MobileNavigationState {
  if (!isValidNonBlankString(sessionKey)) {
    throw new Error('INVALID_INPUT')
  }
  const normalizedRoot =
    rootRoute === undefined ? DEFAULT_ROOT_ROUTE : normalizeRouteEntry(rootRoute, false)
  if (normalizedRoot === null || !isRootNavKind(normalizedRoot.kind)) {
    throw new Error('INVALID_INPUT')
  }
  return freezeState({
    sessionKey,
    routeStack: Object.freeze([normalizedRoot]),
    overlays: Object.freeze([]),
    keyboardOpen: false,
    discardPrompt: null,
    pendingCaptureIntent: null,
    lifecyclePhase: 'active',
    recoveredFromLifecycle: false,
    lastHandledEventId: null,
    handledEventIds: Object.freeze([]),
    settledIntentIds: Object.freeze([]),
  })
}

export function getActiveRoute(state: MobileNavigationState): MobileRouteEntry {
  const top = state.routeStack[state.routeStack.length - 1]
  return top ?? DEFAULT_ROOT_ROUTE
}

export function pushRoute(
  state: MobileNavigationState,
  entry: MobileRouteEntry,
): MobileNavigationState {
  const normalized = normalizeRouteEntry(entry, false)
  if (normalized === null) return state

  if (state.routeStack.some((route) => route.id === normalized.id)) {
    return state
  }

  if (state.routeStack.length >= MAX_ROUTE_STACK_DEPTH) {
    return state
  }

  return freezeState({
    ...state,
    routeStack: Object.freeze([...state.routeStack, normalized]),
    discardPrompt: null,
  })
}

export function requestNavigate(
  state: MobileNavigationState,
  entry: MobileRouteEntry,
): MobileNavigationState {
  const normalized = normalizeRouteEntry(entry, false)
  if (normalized === null) return state

  const currentTop = getActiveRoute(state)
  if (currentTop.id === normalized.id) {
    return state
  }

  if (isRootNavKind(normalized.kind)) {
    const topmostDirty = findTopmostDirtyRoute(state.routeStack)
    if (topmostDirty !== null) {
      return freezeState({
        ...state,
        discardPrompt: buildDiscardPrompt(
          topmostDirty.id,
          topmostDirty.label,
          'navigate',
          normalized,
        ),
      })
    }

    const nextRouteStack = Object.freeze([normalized])
    const intentUpdate = reconcilePendingIntentForRoutes(state, nextRouteStack)
    return freezeState({
      ...state,
      routeStack: nextRouteStack,
      overlays: Object.freeze([]),
      discardPrompt: null,
      pendingCaptureIntent: intentUpdate.pendingCaptureIntent,
      settledIntentIds: intentUpdate.settledIntentIds,
      recoveredFromLifecycle: intentUpdate.recoveredFromLifecycle,
    })
  }

  if (currentTop.dirty === true) {
    return freezeState({
      ...state,
      discardPrompt: buildDiscardPrompt(currentTop.id, currentTop.label, 'navigate', normalized),
    })
  }

  return pushRoute(state, normalized)
}

export function setRouteDirty(
  state: MobileNavigationState,
  routeId: string,
  dirty: boolean,
): MobileNavigationState {
  if (!isValidNonBlankString(routeId) || typeof dirty !== 'boolean') {
    return state
  }

  let routeChanged = false
  const nextRouteStack = state.routeStack.map((route) => {
    if (route.id !== routeId) return route
    if (route.dirty === dirty) return route
    routeChanged = true
    return updateRouteDirtyFlag(route, dirty)
  })

  const shouldClearPrompt = dirty === false && state.discardPrompt?.routeId === routeId
  if (!routeChanged && !shouldClearPrompt) {
    return state
  }

  return freezeState({
    ...state,
    routeStack: routeChanged ? Object.freeze(nextRouteStack) : state.routeStack,
    discardPrompt: shouldClearPrompt ? null : state.discardPrompt,
  })
}

export function replaceRootRoute(
  state: MobileNavigationState,
  root: MobileRouteEntry,
): MobileNavigationState {
  const normalized = normalizeRouteEntry(root, false)
  if (normalized === null || !isRootNavKind(normalized.kind)) return state

  const currentTop = getActiveRoute(state)
  if (state.routeStack.length === 1 && currentTop.id === normalized.id) {
    return state
  }

  const topmostDirty = findTopmostDirtyRoute(state.routeStack)
  if (topmostDirty !== null) {
    return freezeState({
      ...state,
      discardPrompt: buildDiscardPrompt(
        topmostDirty.id,
        topmostDirty.label,
        'navigate',
        normalized,
      ),
    })
  }

  const nextRouteStack = Object.freeze([normalized])
  const intentUpdate = reconcilePendingIntentForRoutes(state, nextRouteStack)
  return freezeState({
    ...state,
    routeStack: nextRouteStack,
    overlays: Object.freeze([]),
    discardPrompt: null,
    pendingCaptureIntent: intentUpdate.pendingCaptureIntent,
    settledIntentIds: intentUpdate.settledIntentIds,
    recoveredFromLifecycle: intentUpdate.recoveredFromLifecycle,
  })
}

export function openOverlay(
  state: MobileNavigationState,
  overlay: OverlayEntry,
): MobileNavigationState {
  const normalized = normalizeOverlayEntry(overlay)
  if (normalized === null) return state
  if (state.overlays.some((item) => item.id === normalized.id)) {
    return state
  }
  return freezeState({
    ...state,
    overlays: Object.freeze([...state.overlays, normalized]),
  })
}

export function closeOverlay(
  state: MobileNavigationState,
  overlayId: string,
): MobileNavigationState {
  if (!isValidNonBlankString(overlayId)) return state
  if (!state.overlays.some((item) => item.id === overlayId)) {
    return state
  }
  return freezeState({
    ...state,
    overlays: Object.freeze(state.overlays.filter((item) => item.id !== overlayId)),
  })
}

export function setKeyboardOpen(
  state: MobileNavigationState,
  open: boolean,
): MobileNavigationState {
  if (typeof open !== 'boolean' || state.keyboardOpen === open) {
    return state
  }
  return freezeState({
    ...state,
    keyboardOpen: open,
  })
}

export function handleBackPress(
  state: MobileNavigationState,
  eventId?: string,
  options?: HandleBackPressOptions,
): BackPressResult {
  if (isValidNonBlankString(eventId) && state.handledEventIds.includes(eventId)) {
    return Object.freeze({
      state,
      effect: Object.freeze({ kind: 'ignored-duplicate', eventId }),
    })
  }

  const eventMeta = recordEventMeta(state, eventId)
  const isBusy = options?.busy === true

  // Layer 1: Keyboard
  if (state.keyboardOpen) {
    return Object.freeze({
      state: freezeState({
        ...state,
        keyboardOpen: false,
        handledEventIds: eventMeta.handledEventIds,
        lastHandledEventId: eventMeta.lastHandledEventId,
      }),
      effect: Object.freeze({ kind: 'dismiss-keyboard' }),
    })
  }

  // Layer 2: Discard confirmation prompt
  if (state.discardPrompt !== null) {
    const routeId = state.discardPrompt.routeId
    if (isBusy) {
      const nextState = eventMeta.changed
        ? freezeState({
            ...state,
            handledEventIds: eventMeta.handledEventIds,
            lastHandledEventId: eventMeta.lastHandledEventId,
          })
        : state
      return Object.freeze({
        state: nextState,
        effect: Object.freeze({ kind: 'close-discard-prompt', routeId, blocked: true }),
      })
    }
    return Object.freeze({
      state: freezeState({
        ...state,
        discardPrompt: null,
        handledEventIds: eventMeta.handledEventIds,
        lastHandledEventId: eventMeta.lastHandledEventId,
      }),
      effect: Object.freeze({ kind: 'close-discard-prompt', routeId, blocked: false }),
    })
  }

  // Layer 3: Top overlay
  const topOverlay = state.overlays[state.overlays.length - 1]
  if (topOverlay !== undefined) {
    if (topOverlay.dismissible === false) {
      const nextState = eventMeta.changed
        ? freezeState({
            ...state,
            handledEventIds: eventMeta.handledEventIds,
            lastHandledEventId: eventMeta.lastHandledEventId,
          })
        : state
      return Object.freeze({
        state: nextState,
        effect: Object.freeze({
          kind: 'close-overlay',
          overlayId: topOverlay.id,
          blocked: true,
        }),
      })
    }

    return Object.freeze({
      state: freezeState({
        ...state,
        overlays: Object.freeze(state.overlays.slice(0, -1)),
        handledEventIds: eventMeta.handledEventIds,
        lastHandledEventId: eventMeta.lastHandledEventId,
      }),
      effect: Object.freeze({
        kind: 'close-overlay',
        overlayId: topOverlay.id,
        blocked: false,
      }),
    })
  }

  // Layer 4: Subpage route stack
  if (state.routeStack.length > 1) {
    if (isBusy) {
      const nextState = eventMeta.changed
        ? freezeState({
            ...state,
            handledEventIds: eventMeta.handledEventIds,
            lastHandledEventId: eventMeta.lastHandledEventId,
          })
        : state
      return Object.freeze({
        state: nextState,
        effect: Object.freeze({ kind: 'blocked-busy', layer: 'route' }),
      })
    }

    const topRoute = state.routeStack[state.routeStack.length - 1]
    if (topRoute !== undefined) {
      if (topRoute.dirty === true) {
        return Object.freeze({
          state: freezeState({
            ...state,
            discardPrompt: buildDiscardPrompt(topRoute.id, topRoute.label, 'back'),
            handledEventIds: eventMeta.handledEventIds,
            lastHandledEventId: eventMeta.lastHandledEventId,
          }),
          effect: Object.freeze({
            kind: 'open-discard-prompt',
            routeId: topRoute.id,
            routeLabel: topRoute.label,
          }),
        })
      }

      const nextRouteStack = Object.freeze(state.routeStack.slice(0, -1))
      const nextActive = nextRouteStack[nextRouteStack.length - 1] ?? DEFAULT_ROOT_ROUTE
      const intentUpdate = reconcilePendingIntentForRoutes(state, nextRouteStack)

      return Object.freeze({
        state: freezeState({
          ...state,
          routeStack: nextRouteStack,
          pendingCaptureIntent: intentUpdate.pendingCaptureIntent,
          settledIntentIds: intentUpdate.settledIntentIds,
          recoveredFromLifecycle: intentUpdate.recoveredFromLifecycle,
          handledEventIds: eventMeta.handledEventIds,
          lastHandledEventId: eventMeta.lastHandledEventId,
        }),
        effect: Object.freeze({
          kind: 'pop-route',
          popped: topRoute,
          nextActive,
        }),
      })
    }
  }

  // Layer 5: Root page
  const nextState = eventMeta.changed
    ? freezeState({
        ...state,
        handledEventIds: eventMeta.handledEventIds,
        lastHandledEventId: eventMeta.lastHandledEventId,
      })
    : state

  if (isBusy) {
    return Object.freeze({
      state: nextState,
      effect: Object.freeze({ kind: 'blocked-busy', layer: 'root' }),
    })
  }

  const root = getActiveRoute(state)
  return Object.freeze({
    state: nextState,
    effect: Object.freeze({ kind: 'exit-root', root }),
  })
}

export function cancelDiscardPrompt(
  state: MobileNavigationState,
  eventId?: string,
): MobileNavigationState {
  if (isValidNonBlankString(eventId) && state.handledEventIds.includes(eventId)) {
    return state
  }
  if (state.discardPrompt === null) {
    return state
  }

  const eventMeta = recordEventMeta(state, eventId)
  return freezeState({
    ...state,
    discardPrompt: null,
    handledEventIds: eventMeta.handledEventIds,
    lastHandledEventId: eventMeta.lastHandledEventId,
  })
}

export function confirmDiscardPrompt(
  state: MobileNavigationState,
  eventId?: string,
): MobileNavigationState {
  if (isValidNonBlankString(eventId) && state.handledEventIds.includes(eventId)) {
    return state
  }
  const prompt = state.discardPrompt
  if (prompt === null) {
    return state
  }

  const eventMeta = recordEventMeta(state, eventId)
  const top = getActiveRoute(state)
  const promptIndex = state.routeStack.findIndex((route) => route.id === prompt.routeId)
  const promptedRoute = promptIndex === -1 ? undefined : state.routeStack[promptIndex]

  // Stale prompt check: route missing, already became clean, or non-top for back/close-route
  if (
    promptedRoute === undefined ||
    promptedRoute.dirty !== true ||
    ((prompt.reason === 'back' || prompt.reason === 'close-route') &&
      promptIndex !== state.routeStack.length - 1)
  ) {
    return freezeState({
      ...state,
      discardPrompt: null,
      handledEventIds: eventMeta.handledEventIds,
      lastHandledEventId: eventMeta.lastHandledEventId,
    })
  }

  if (prompt.reason === 'back' || prompt.reason === 'close-route') {
    if (state.routeStack.length > 1) {
      const nextRouteStack = Object.freeze(state.routeStack.slice(0, -1))
      const intentUpdate = reconcilePendingIntentForRoutes(state, nextRouteStack)

      return freezeState({
        ...state,
        routeStack: nextRouteStack,
        overlays: Object.freeze([]),
        discardPrompt: null,
        pendingCaptureIntent: intentUpdate.pendingCaptureIntent,
        settledIntentIds: intentUpdate.settledIntentIds,
        recoveredFromLifecycle: intentUpdate.recoveredFromLifecycle,
        handledEventIds: eventMeta.handledEventIds,
        lastHandledEventId: eventMeta.lastHandledEventId,
      })
    }

    return freezeState({
      ...state,
      discardPrompt: null,
      handledEventIds: eventMeta.handledEventIds,
      lastHandledEventId: eventMeta.lastHandledEventId,
    })
  }

  // reason === 'navigate'
  const normalizedTarget =
    prompt.targetRoute === undefined ? null : normalizeRouteEntry(prompt.targetRoute, false)
  if (normalizedTarget === null) {
    return freezeState({
      ...state,
      discardPrompt: null,
      handledEventIds: eventMeta.handledEventIds,
      lastHandledEventId: eventMeta.lastHandledEventId,
    })
  }

  // Guard against any route strictly above promptIndex becoming dirty after prompt opened
  const dirtyAbove = findTopmostDirtyRoute(state.routeStack.slice(promptIndex + 1))
  if (dirtyAbove !== null) {
    return freezeState({
      ...state,
      discardPrompt: buildDiscardPrompt(
        dirtyAbove.id,
        dirtyAbove.label,
        'navigate',
        normalizedTarget,
      ),
      handledEventIds: eventMeta.handledEventIds,
      lastHandledEventId: eventMeta.lastHandledEventId,
    })
  }

  if (isRootNavKind(normalizedTarget.kind)) {
    const remaining = state.routeStack.slice(0, promptIndex)
    const nextDirty = findTopmostDirtyRoute(remaining)

    if (nextDirty !== null) {
      const nextRouteStack = Object.freeze(remaining)
      const intentUpdate = reconcilePendingIntentForRoutes(state, nextRouteStack)
      return freezeState({
        ...state,
        routeStack: nextRouteStack,
        overlays: Object.freeze([]),
        discardPrompt: buildDiscardPrompt(
          nextDirty.id,
          nextDirty.label,
          'navigate',
          normalizedTarget,
        ),
        pendingCaptureIntent: intentUpdate.pendingCaptureIntent,
        settledIntentIds: intentUpdate.settledIntentIds,
        recoveredFromLifecycle: intentUpdate.recoveredFromLifecycle,
        handledEventIds: eventMeta.handledEventIds,
        lastHandledEventId: eventMeta.lastHandledEventId,
      })
    }

    const nextRouteStack = Object.freeze([normalizedTarget])
    const forceClearDiscardedRootIntent =
      promptIndex === 0 && state.pendingCaptureIntent?.routeId === promptedRoute.id
    const intentUpdate = reconcilePendingIntentForRoutes(
      state,
      nextRouteStack,
      forceClearDiscardedRootIntent,
    )
    return freezeState({
      ...state,
      routeStack: nextRouteStack,
      overlays: Object.freeze([]),
      discardPrompt: null,
      pendingCaptureIntent: intentUpdate.pendingCaptureIntent,
      settledIntentIds: intentUpdate.settledIntentIds,
      recoveredFromLifecycle: intentUpdate.recoveredFromLifecycle,
      handledEventIds: eventMeta.handledEventIds,
      lastHandledEventId: eventMeta.lastHandledEventId,
    })
  }

  let nextRouteStack: readonly MobileRouteEntry[]
  let forceClearIntent = state.pendingCaptureIntent?.routeId === promptedRoute.id

  if (state.routeStack.length > 1) {
    const base = state.routeStack.slice(0, promptIndex)
    const existingIndex = base.findIndex((route) => route.id === normalizedTarget.id)
    if (existingIndex !== -1) {
      const dirtyBetween = findTopmostDirtyRoute(base.slice(existingIndex + 1))
      if (dirtyBetween !== null) {
        const preservedBase = Object.freeze(base)
        const intentUpdate = reconcilePendingIntentForRoutes(state, preservedBase)
        return freezeState({
          ...state,
          routeStack: preservedBase,
          overlays: Object.freeze([]),
          discardPrompt: buildDiscardPrompt(
            dirtyBetween.id,
            dirtyBetween.label,
            'navigate',
            normalizedTarget,
          ),
          pendingCaptureIntent: intentUpdate.pendingCaptureIntent,
          settledIntentIds: intentUpdate.settledIntentIds,
          recoveredFromLifecycle: intentUpdate.recoveredFromLifecycle,
          handledEventIds: eventMeta.handledEventIds,
          lastHandledEventId: eventMeta.lastHandledEventId,
        })
      }
      nextRouteStack = Object.freeze(base.slice(0, existingIndex + 1))
      forceClearIntent = false
    } else {
      nextRouteStack = Object.freeze([...base, normalizedTarget])
    }
  } else {
    const cleanedRoot = updateRouteDirtyFlag(top, false)
    nextRouteStack =
      cleanedRoot.id === normalizedTarget.id
        ? Object.freeze([cleanedRoot])
        : Object.freeze([cleanedRoot, normalizedTarget])
  }

  const intentUpdate = reconcilePendingIntentForRoutes(state, nextRouteStack, forceClearIntent)

  return freezeState({
    ...state,
    routeStack: nextRouteStack,
    overlays: Object.freeze([]),
    discardPrompt: null,
    pendingCaptureIntent: intentUpdate.pendingCaptureIntent,
    settledIntentIds: intentUpdate.settledIntentIds,
    recoveredFromLifecycle: intentUpdate.recoveredFromLifecycle,
    handledEventIds: eventMeta.handledEventIds,
    lastHandledEventId: eventMeta.lastHandledEventId,
  })
}

export function startCaptureIntent(
  state: MobileNavigationState,
  input: StartCaptureIntentInput,
): MobileNavigationState {
  if (input === null || typeof input !== 'object') return state
  if (!isValidNonBlankString(input.intentId)) return state
  if (!isCaptureIntentKind(input.kind)) return state
  if (!isValidNonBlankString(input.draftId)) return state
  if (!isValidNonBlankString(input.routeId)) return state
  if (!isValidNonBlankString(input.startedAt)) return state
  if (input.targetSlotId !== undefined && !isValidNonBlankString(input.targetSlotId)) {
    return state
  }

  if (state.pendingCaptureIntent !== null) {
    return state
  }
  const targetRoute = state.routeStack.find((route) => route.id === input.routeId)
  if (targetRoute === undefined) {
    return state
  }
  if (targetRoute.draftId !== undefined && targetRoute.draftId !== input.draftId) {
    return state
  }
  if (state.settledIntentIds.includes(input.intentId)) {
    return state
  }

  const intent: {
    intentId: string
    kind: CaptureIntentKind
    sessionKey: string
    draftId: string
    targetSlotId?: string
    routeId: string
    startedAt: string
    status: 'pending'
  } = {
    intentId: input.intentId,
    kind: input.kind,
    sessionKey: state.sessionKey,
    draftId: input.draftId,
    routeId: input.routeId,
    startedAt: input.startedAt,
    status: 'pending',
  }

  if (input.targetSlotId !== undefined) {
    intent.targetSlotId = input.targetSlotId
  }

  return freezeState({
    ...state,
    pendingCaptureIntent: Object.freeze(intent),
    recoveredFromLifecycle: false,
  })
}

export function resolveCaptureIntent(
  state: MobileNavigationState,
  intentId: string,
  sessionKey: string,
  outcome: CaptureIntentOutcome,
): CaptureIntentResolutionResult {
  if (!isValidNonBlankString(sessionKey) || sessionKey !== state.sessionKey) {
    return Object.freeze({
      state,
      effect: Object.freeze({ accepted: false, reason: 'stale_session' }),
    })
  }

  if (!isValidNonBlankString(intentId)) {
    return Object.freeze({
      state,
      effect: Object.freeze({ accepted: false, reason: 'unknown_intent' }),
    })
  }

  if (state.settledIntentIds.includes(intentId)) {
    return Object.freeze({
      state,
      effect: Object.freeze({ accepted: false, reason: 'duplicate' }),
    })
  }

  const activeIntent = state.pendingCaptureIntent
  if (activeIntent === null || activeIntent.intentId !== intentId) {
    return Object.freeze({
      state,
      effect: Object.freeze({ accepted: false, reason: 'unknown_intent' }),
    })
  }

  if (activeIntent.sessionKey !== state.sessionKey) {
    return Object.freeze({
      state,
      effect: Object.freeze({ accepted: false, reason: 'stale_session' }),
    })
  }

  if (!isIntentBoundToRoutes(activeIntent, state.routeStack)) {
    return Object.freeze({
      state,
      effect: Object.freeze({ accepted: false, reason: 'unknown_intent' }),
    })
  }

  if (outcome === null || typeof outcome !== 'object') {
    return Object.freeze({
      state,
      effect: Object.freeze({ accepted: false, reason: 'invalid_outcome' }),
    })
  }

  const outcomeRecord = outcome as {
    readonly status?: unknown
    readonly receiptCount?: unknown
    readonly code?: unknown
  }
  const status = outcomeRecord.status

  let sanitizedOutcome: CaptureIntentOutcome
  if (status === 'completed') {
    const receiptCount = outcomeRecord.receiptCount
    if (
      typeof receiptCount !== 'number' ||
      !Number.isSafeInteger(receiptCount) ||
      receiptCount < 0
    ) {
      return Object.freeze({
        state,
        effect: Object.freeze({ accepted: false, reason: 'invalid_outcome' }),
      })
    }
    sanitizedOutcome = Object.freeze({
      status: 'completed',
      receiptCount: receiptCount === 0 ? 0 : receiptCount,
    })
  } else if (status === 'cancelled') {
    sanitizedOutcome = Object.freeze({ status: 'cancelled' })
  } else if (status === 'failed') {
    sanitizedOutcome = Object.freeze({
      status: 'failed',
      code: sanitizeCaptureErrorCode(outcomeRecord.code),
    })
  } else {
    return Object.freeze({
      state,
      effect: Object.freeze({ accepted: false, reason: 'invalid_outcome' }),
    })
  }

  const nextState = freezeState({
    ...state,
    pendingCaptureIntent: null,
    settledIntentIds: appendBoundedUnique(state.settledIntentIds, intentId, MAX_SETTLED_INTENTS),
    recoveredFromLifecycle: false,
  })

  return Object.freeze({
    state: nextState,
    effect: Object.freeze({
      accepted: true,
      intent: activeIntent,
      outcome: sanitizedOutcome,
    }),
  })
}

export function dismissRecoveredIntent(state: MobileNavigationState): MobileNavigationState {
  const activeIntent = state.pendingCaptureIntent
  if (activeIntent === null) {
    if (!state.recoveredFromLifecycle) return state
    return freezeState({
      ...state,
      recoveredFromLifecycle: false,
    })
  }

  return freezeState({
    ...state,
    pendingCaptureIntent: null,
    settledIntentIds: appendBoundedUnique(
      state.settledIntentIds,
      activeIntent.intentId,
      MAX_SETTLED_INTENTS,
    ),
    recoveredFromLifecycle: false,
  })
}

export function createLifecycleSnapshot(
  state: MobileNavigationState,
  pausedAt?: string,
): MobileLifecycleSnapshot {
  const normalizedRoutes: MobileRouteEntry[] = []
  for (const entry of state.routeStack) {
    const normalized = normalizeRouteEntry(entry, false)
    if (normalized !== null) {
      normalizedRoutes.push(normalized)
    }
  }
  const routeStack =
    normalizedRoutes.length > 0
      ? capRouteStack(normalizedRoutes)
      : Object.freeze([DEFAULT_ROOT_ROUTE])
  const routesById = new Map<string, MobileRouteEntry>(
    routeStack.map((route) => [route.id, route]),
  )

  const pendingCaptureIntent =
    state.pendingCaptureIntent === null
      ? null
      : normalizePendingCaptureIntent(
          state.pendingCaptureIntent,
          state.sessionKey,
          routesById,
          false,
        )

  const snapshot: {
    format: typeof MOBILE_LIFECYCLE_SNAPSHOT_FORMAT
    sessionKey: string
    routeStack: readonly MobileRouteEntry[]
    pendingCaptureIntent: PendingCaptureIntent | null
    pausedAt?: string
  } = {
    format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
    sessionKey: state.sessionKey,
    routeStack,
    pendingCaptureIntent,
  }

  if (pausedAt !== undefined && isValidNonBlankString(pausedAt)) {
    snapshot.pausedAt = pausedAt
  }

  return Object.freeze(snapshot)
}

export function parseLifecycleSnapshot(raw: unknown): ParseLifecycleSnapshotResult {
  if (!isPlainRecord(raw)) {
    return Object.freeze({ ok: false, reason: 'invalid_format' })
  }

  const formatProp = getOwnDataProperty(raw, 'format')
  if (!formatProp.present || formatProp.value !== MOBILE_LIFECYCLE_SNAPSHOT_FORMAT) {
    return Object.freeze({ ok: false, reason: 'invalid_format' })
  }

  if (!hasOnlyAllowedOwnDataKeys(raw, SNAPSHOT_ALLOWED_KEYS)) {
    return Object.freeze({ ok: false, reason: 'corrupted' })
  }

  const sessionKeyProp = getOwnDataProperty(raw, 'sessionKey')
  if (!sessionKeyProp.present || !isValidNonBlankString(sessionKeyProp.value)) {
    return Object.freeze({ ok: false, reason: 'corrupted' })
  }
  const sessionKey = sessionKeyProp.value

  const pausedAtProp = getOwnDataProperty(raw, 'pausedAt')
  let pausedAt: string | undefined
  if (pausedAtProp.present && pausedAtProp.value !== undefined) {
    if (!isValidNonBlankString(pausedAtProp.value)) {
      return Object.freeze({ ok: false, reason: 'corrupted' })
    }
    pausedAt = pausedAtProp.value
  }

  const routeStackProp = getOwnDataProperty(raw, 'routeStack')
  if (
    !routeStackProp.present ||
    !Array.isArray(routeStackProp.value) ||
    routeStackProp.value.length === 0 ||
    routeStackProp.value.length > MAX_ROUTE_STACK_DEPTH
  ) {
    return Object.freeze({ ok: false, reason: 'corrupted' })
  }

  const rawRoutes = routeStackProp.value
  if (
    Object.getOwnPropertySymbols(rawRoutes).length !== 0 ||
    Object.getOwnPropertyNames(rawRoutes).length !== rawRoutes.length + 1
  ) {
    return Object.freeze({ ok: false, reason: 'corrupted' })
  }

  const parsedRoutes: MobileRouteEntry[] = []
  const routesById = new Map<string, MobileRouteEntry>()
  for (let i = 0; i < rawRoutes.length; i += 1) {
    const elemDesc = Object.getOwnPropertyDescriptor(rawRoutes, String(i))
    if (!elemDesc || !elemDesc.enumerable || !('value' in elemDesc)) {
      return Object.freeze({ ok: false, reason: 'corrupted' })
    }
    const normalizedRoute = normalizeRouteEntry(elemDesc.value, true)
    if (normalizedRoute === null || routesById.has(normalizedRoute.id)) {
      return Object.freeze({ ok: false, reason: 'corrupted' })
    }
    routesById.set(normalizedRoute.id, normalizedRoute)
    parsedRoutes.push(normalizedRoute)
  }

  const rootEntry = parsedRoutes[0]
  if (rootEntry === undefined || !isRootNavKind(rootEntry.kind)) {
    return Object.freeze({ ok: false, reason: 'corrupted' })
  }
  const routeStack = Object.freeze(parsedRoutes)

  const intentProp = getOwnDataProperty(raw, 'pendingCaptureIntent')
  if (!intentProp.present) {
    return Object.freeze({ ok: false, reason: 'corrupted' })
  }

  let pendingCaptureIntent: PendingCaptureIntent | null
  if (intentProp.value === null) {
    pendingCaptureIntent = null
  } else {
    const normalizedIntent = normalizePendingCaptureIntent(
      intentProp.value,
      sessionKey,
      routesById,
      true,
    )
    if (normalizedIntent === null) {
      return Object.freeze({ ok: false, reason: 'corrupted' })
    }
    pendingCaptureIntent = normalizedIntent
  }

  const snapshot: {
    format: typeof MOBILE_LIFECYCLE_SNAPSHOT_FORMAT
    sessionKey: string
    routeStack: readonly MobileRouteEntry[]
    pendingCaptureIntent: PendingCaptureIntent | null
    pausedAt?: string
  } = {
    format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
    sessionKey,
    routeStack,
    pendingCaptureIntent,
  }

  if (pausedAt !== undefined) {
    snapshot.pausedAt = pausedAt
  }

  return Object.freeze({
    ok: true,
    snapshot: Object.freeze(snapshot),
  })
}

export function pauseNavigation(
  state: MobileNavigationState,
  pausedAt?: string,
  eventId?: string,
): LifecycleTransitionResult {
  if (isValidNonBlankString(eventId) && state.handledEventIds.includes(eventId)) {
    return Object.freeze({
      state,
      effect: Object.freeze({ kind: 'ignored-duplicate', eventId }),
    })
  }

  const eventMeta = recordEventMeta(state, eventId)
  const nextState = freezeState({
    ...state,
    lifecyclePhase: 'paused',
    keyboardOpen: false,
    handledEventIds: eventMeta.handledEventIds,
    lastHandledEventId: eventMeta.lastHandledEventId,
  })
  const snapshot = createLifecycleSnapshot(nextState, pausedAt)

  return Object.freeze({
    state: nextState,
    effect: Object.freeze({ kind: 'paused', snapshot }),
  })
}

export function resumeNavigation(
  state: MobileNavigationState,
  eventId?: string,
): LifecycleTransitionResult {
  if (isValidNonBlankString(eventId) && state.handledEventIds.includes(eventId)) {
    return Object.freeze({
      state,
      effect: Object.freeze({ kind: 'ignored-duplicate', eventId }),
    })
  }

  const eventMeta = recordEventMeta(state, eventId)
  const restoredIntent =
    state.pendingCaptureIntent !== null &&
    state.pendingCaptureIntent.sessionKey === state.sessionKey
      ? state.pendingCaptureIntent
      : null

  const nextState = freezeState({
    ...state,
    lifecyclePhase: 'active',
    pendingCaptureIntent: restoredIntent,
    recoveredFromLifecycle: restoredIntent !== null,
    handledEventIds: eventMeta.handledEventIds,
    lastHandledEventId: eventMeta.lastHandledEventId,
  })

  return Object.freeze({
    state: nextState,
    effect: Object.freeze({ kind: 'resumed', restoredIntent }),
  })
}

export function restoreFromLifecycleSnapshot(
  currentSessionKey: string,
  rawSnapshot: unknown,
  fallbackRoot?: MobileRouteEntry,
  options?: RestoreSnapshotOptions,
): LifecycleTransitionResult {
  const initialState = createInitialNavigationState(currentSessionKey, fallbackRoot)
  let seededSettledIntentIds: readonly string[] = Object.freeze([])
  if (options?.settledIntentIds !== undefined) {
    for (const id of options.settledIntentIds) {
      if (isValidNonBlankString(id)) {
        seededSettledIntentIds = appendBoundedUnique(
          seededSettledIntentIds,
          id,
          MAX_SETTLED_INTENTS,
        )
      }
    }
  }

  const parsed = parseLifecycleSnapshot(rawSnapshot)
  if (!parsed.ok) {
    const rejectedState =
      seededSettledIntentIds.length > 0
        ? freezeState({ ...initialState, settledIntentIds: seededSettledIntentIds })
        : initialState
    return Object.freeze({
      state: rejectedState,
      effect: Object.freeze({ kind: 'rejected-snapshot', reason: parsed.reason }),
    })
  }

  const { snapshot } = parsed
  if (snapshot.sessionKey !== currentSessionKey) {
    const rejectedState =
      seededSettledIntentIds.length > 0
        ? freezeState({ ...initialState, settledIntentIds: seededSettledIntentIds })
        : initialState
    return Object.freeze({
      state: rejectedState,
      effect: Object.freeze({ kind: 'rejected-snapshot', reason: 'session_mismatch' }),
    })
  }

  const restoredIntent =
    snapshot.pendingCaptureIntent !== null &&
    !seededSettledIntentIds.includes(snapshot.pendingCaptureIntent.intentId)
      ? snapshot.pendingCaptureIntent
      : null

  const restoredState = freezeState({
    sessionKey: currentSessionKey,
    routeStack: snapshot.routeStack,
    overlays: Object.freeze([]),
    keyboardOpen: false,
    discardPrompt: null,
    pendingCaptureIntent: restoredIntent,
    lifecyclePhase: 'active',
    recoveredFromLifecycle: restoredIntent !== null,
    lastHandledEventId: null,
    handledEventIds: Object.freeze([]),
    settledIntentIds: seededSettledIntentIds,
  })

  return Object.freeze({
    state: restoredState,
    effect: Object.freeze({
      kind: 'restored-snapshot',
      routeCount: snapshot.routeStack.length,
      restoredIntent,
    }),
  })
}

export function restoreRuntimeSnapshot(
  current: MobileNavigationState,
  rawSnapshot: unknown,
): LifecycleTransitionResult {
  const parsed = parseLifecycleSnapshot(rawSnapshot)
  if (!parsed.ok) {
    return Object.freeze({
      state: current,
      effect: Object.freeze({ kind: 'rejected-snapshot', reason: parsed.reason }),
    })
  }

  const { snapshot } = parsed
  if (snapshot.sessionKey !== current.sessionKey) {
    return Object.freeze({
      state: current,
      effect: Object.freeze({ kind: 'rejected-snapshot', reason: 'session_mismatch' }),
    })
  }

  // Never let an unproven runtime snapshot overwrite live dirty drafts or an active capture intent.
  // Rejecting leaves live inputs and active intents untouched so they can still settle normally.
  const hasLiveDirtyRoute = current.routeStack.some((route) => route.dirty === true)
  if (hasLiveDirtyRoute || current.pendingCaptureIntent !== null) {
    return Object.freeze({
      state: current,
      effect: Object.freeze({
        kind: 'rejected-snapshot',
        reason: 'active_state_protected',
      }),
    })
  }

  const nextSettledIntentIds = current.settledIntentIds
  const restoredIntent =
    snapshot.pendingCaptureIntent !== null &&
    !nextSettledIntentIds.includes(snapshot.pendingCaptureIntent.intentId)
      ? snapshot.pendingCaptureIntent
      : null

  const restoredState = freezeState({
    sessionKey: current.sessionKey,
    routeStack: snapshot.routeStack,
    overlays: Object.freeze([]),
    keyboardOpen: false,
    discardPrompt: null,
    pendingCaptureIntent: restoredIntent,
    lifecyclePhase: 'active',
    recoveredFromLifecycle: restoredIntent !== null,
    lastHandledEventId: current.lastHandledEventId,
    handledEventIds: current.handledEventIds,
    settledIntentIds: nextSettledIntentIds,
  })

  return Object.freeze({
    state: restoredState,
    effect: Object.freeze({
      kind: 'restored-snapshot',
      routeCount: snapshot.routeStack.length,
      restoredIntent,
    }),
  })
}

export function resetForSessionChange(
  state: MobileNavigationState,
  nextSessionKey: string,
  rootRoute?: MobileRouteEntry,
): LifecycleTransitionResult {
  void state
  const nextState = createInitialNavigationState(nextSessionKey, rootRoute)
  return Object.freeze({
    state: nextState,
    effect: Object.freeze({ kind: 'session-reset', sessionKey: nextSessionKey }),
  })
}
