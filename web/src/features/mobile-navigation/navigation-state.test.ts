import { describe, expect, test } from 'vitest'
import {
  ALLOWED_CAPTURE_ERROR_CODES,
  cancelDiscardPrompt,
  closeOverlay,
  confirmDiscardPrompt,
  createInitialNavigationState,
  createLifecycleSnapshot,
  DEFAULT_ROOT_ROUTE,
  dismissRecoveredIntent,
  getActiveRoute,
  handleBackPress,
  MAX_EVENT_DEDUP_HISTORY,
  MAX_ROUTE_STACK_DEPTH,
  MAX_SETTLED_INTENTS,
  MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
  openOverlay,
  parseLifecycleSnapshot,
  pauseNavigation,
  pushRoute,
  replaceRootRoute,
  requestNavigate,
  resetForSessionChange,
  resolveCaptureIntent,
  restoreFromLifecycleSnapshot,
  restoreRuntimeSnapshot,
  resumeNavigation,
  sanitizeCaptureErrorCode,
  setKeyboardOpen,
  setRouteDirty,
  startCaptureIntent,
} from './navigation-state.ts'
import type { MobileNavigationState, MobileRouteEntry } from './types.ts'

const SESSION_A = 'inst-1:acct-a:space-1'
const SESSION_B = 'inst-1:acct-b:space-2'

const LIBRARY_ROOT: MobileRouteEntry = {
  id: 'root-library',
  kind: 'library',
  label: '实验库',
}

const CAPTURE_ROUTE: MobileRouteEntry = {
  id: 'route-capture-1',
  kind: 'quick-capture',
  label: '快速记录',
  draftId: 'draft-001',
}

const PREVIEW_ROUTE: MobileRouteEntry = {
  id: 'route-preview-1',
  kind: 'capture-preview',
  label: '拍照预览',
  draftId: 'draft-001',
}

const RECORD_DETAIL_ROUTE: MobileRouteEntry = {
  id: 'route-record-1',
  kind: 'record-detail',
  label: '记录详情 · 25 ℃ 🧪',
  recordCode: 'ELN-2026-001',
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  Object.freeze(value)
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

describe('initialization, constants & error code allowlist', () => {
  test('creates clean initial state with default or custom root route', () => {
    expect(DEFAULT_ROOT_ROUTE).toEqual({
      id: 'root-workbench',
      kind: 'workbench',
      label: '工作台',
    })
    expect(MAX_EVENT_DEDUP_HISTORY).toBe(128)
    expect(MAX_SETTLED_INTENTS).toBe(128)
    expect(MAX_ROUTE_STACK_DEPTH).toBe(32)
    expect(MOBILE_LIFECYCLE_SNAPSHOT_FORMAT).toBe('eln-mobile-nav/1')

    const initial = createInitialNavigationState(SESSION_A)
    expect(initial.sessionKey).toBe(SESSION_A)
    expect(initial.routeStack).toEqual([DEFAULT_ROOT_ROUTE])
    expect(getActiveRoute(initial)).toEqual(DEFAULT_ROOT_ROUTE)
    expect(initial.overlays).toEqual([])
    expect(initial.keyboardOpen).toBe(false)
    expect(initial.discardPrompt).toBeNull()
    expect(initial.pendingCaptureIntent).toBeNull()
    expect(initial.lifecyclePhase).toBe('active')
    expect(initial.recoveredFromLifecycle).toBe(false)
    expect(initial.lastHandledEventId).toBeNull()
    expect(initial.handledEventIds).toEqual([])
    expect(initial.settledIntentIds).toEqual([])

    const custom = createInitialNavigationState(SESSION_A, LIBRARY_ROOT)
    expect(custom.routeStack).toEqual([LIBRARY_ROOT])
    expect(getActiveRoute(custom)).toEqual(LIBRARY_ROOT)
    expect('draftId' in getActiveRoute(custom)).toBe(false)
    expect('dirty' in getActiveRoute(custom)).toBe(false)
  })

  test('getActiveRoute falls back to DEFAULT_ROOT_ROUTE when routeStack is empty', () => {
    const emptyStackState: MobileNavigationState = {
      ...createInitialNavigationState(SESSION_A),
      routeStack: [],
    }
    expect(getActiveRoute(emptyStackState)).toEqual(DEFAULT_ROOT_ROUTE)
  })

  test('rejects invalid sessionKey or rootRoute without echoing raw secret/path/URL', () => {
    const secretSession = 'https://internal.local/login?token=sk-live-secret\u0000'
    for (const badSession of ['', '   ', secretSession, 'bad\ud800key', 'bad\udc00key']) {
      let thrown: unknown
      try {
        createInitialNavigationState(badSession)
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(Error)
      expect((thrown as Error).message).toBe('INVALID_INPUT')
      expect((thrown as Error).message).not.toContain('sk-live-secret')
      expect((thrown as Error).message).not.toContain('internal.local')
    }

    expect(() =>
      createInitialNavigationState(SESSION_A, {
        id: 'root\u0000bad',
        kind: 'workbench',
        label: '工作台',
      }),
    ).toThrow('INVALID_INPUT')
  })

  test('sanitizeCaptureErrorCode enforces strict allowlist and never echoes sensitive data', () => {
    for (const allowed of ALLOWED_CAPTURE_ERROR_CODES) {
      expect(sanitizeCaptureErrorCode(allowed)).toBe(allowed)
    }

    const unsafeInputs: unknown[] = [
      'Error: /data/user/0/com.eln/files/secret.pem',
      'https://api.example.com/upload?token=abc123',
      'permission_denied',
      'PERMISSION_DENIED ',
      '',
      'CUSTOM_ERROR',
      null,
      undefined,
      42,
      { code: 'STORAGE_FULL' },
    ]
    for (const raw of unsafeInputs) {
      const sanitized = sanitizeCaptureErrorCode(raw)
      expect(sanitized).toBe('UNKNOWN_ERROR')
      expect(sanitized).not.toContain('secret')
      expect(sanitized).not.toContain('token')
      expect(sanitized).not.toContain('/data/')
    }
  })
})

describe('route stack, dirty tracking, overlays & keyboard', () => {
  test('pushRoute validates inputs, deduplicates consecutive identical ids, and caps depth', () => {
    let state = createInitialNavigationState(SESSION_A)

    // Invalid inputs are ignored without mutating state
    expect(pushRoute(state, { id: '', kind: 'quick-capture', label: '空' })).toBe(state)
    expect(pushRoute(state, { id: '   ', kind: 'quick-capture', label: '空格' })).toBe(state)
    expect(pushRoute(state, { id: 'r1', kind: 'quick-capture', label: '   ' })).toBe(state)
    expect(pushRoute(state, { id: 'r\u00001', kind: 'quick-capture', label: 'NUL' })).toBe(state)
    expect(pushRoute(state, { id: 'r1', kind: 'quick-capture', label: 'bad\ud800label' })).toBe(state)
    expect(pushRoute(state, { id: 'r1', kind: 'quick-capture', label: 'bad\udc00label' })).toBe(state)
    expect(
      pushRoute(state, { id: 'r1', kind: 'quick-capture', label: 'bad\udc00\ud800pair' }),
    ).toBe(state)
    expect(
      pushRoute(state, {
        id: 'r1',
        kind: 'quick-capture',
        label: '合法标签',
        draftId: 'bad\u0000draft',
      }),
    ).toBe(state)

    // Valid supplementary Unicode & scientific notation accepted
    state = pushRoute(state, RECORD_DETAIL_ROUTE)
    expect(state.routeStack).toHaveLength(2)
    expect(getActiveRoute(state)).toEqual(RECORD_DETAIL_ROUTE)

    // Consecutive identical id is idempotent
    const dupPush = pushRoute(state, { ...RECORD_DETAIL_ROUTE, label: '重复推入' })
    expect(dupPush).toBe(state)

    // Depth cap refuses 33rd+ pushes, keeping length 32 and preserving root + earlier routes
    let deep = createInitialNavigationState(SESSION_A)
    for (let i = 1; i <= MAX_ROUTE_STACK_DEPTH - 1; i += 1) {
      deep = pushRoute(deep, {
        id: `sub-${i}`,
        kind: 'record-detail',
        label: `子页 ${i}`,
      })
    }
    expect(deep.routeStack).toHaveLength(MAX_ROUTE_STACK_DEPTH)
    expect(deep.routeStack[0]).toEqual(DEFAULT_ROOT_ROUTE)
    expect(deep.routeStack[1]?.id).toBe('sub-1')
    expect(getActiveRoute(deep).id).toBe(`sub-${MAX_ROUTE_STACK_DEPTH - 1}`)

    const deepAtCap = deep
    for (let i = MAX_ROUTE_STACK_DEPTH; i <= MAX_ROUTE_STACK_DEPTH + 10; i += 1) {
      deep = pushRoute(deep, {
        id: `sub-${i}`,
        kind: 'record-detail',
        label: `子页 ${i}`,
      })
      expect(deep).toBe(deepAtCap)
    }
    expect(deep.routeStack).toHaveLength(MAX_ROUTE_STACK_DEPTH)
    expect(deep.routeStack[0]).toEqual(DEFAULT_ROOT_ROUTE)
    expect(deep.routeStack[1]?.id).toBe('sub-1')
    expect(getActiveRoute(deep).id).toBe(`sub-${MAX_ROUTE_STACK_DEPTH - 1}`)
  })

  test('setRouteDirty updates matching route and clears stale discardPrompt when clean', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, CAPTURE_ROUTE)
    state = setRouteDirty(state, CAPTURE_ROUTE.id, true)
    expect(getActiveRoute(state).dirty).toBe(true)

    // Back opens discard prompt on dirty route
    const backRes = handleBackPress(state, 'evt-dirty-back')
    state = backRes.state
    expect(state.discardPrompt).toEqual({
      routeId: CAPTURE_ROUTE.id,
      routeLabel: CAPTURE_ROUTE.label,
      reason: 'back',
    })

    // Pushing a new route ALWAYS clears stale discardPrompt from the old top route
    const pushedWhileDirty = pushRoute(state, PREVIEW_ROUTE)
    expect(pushedWhileDirty.discardPrompt).toBeNull()

    // Non-consecutive duplicate route id (e.g. pushing root or earlier subpage again) is rejected
    expect(pushRoute(pushedWhileDirty, DEFAULT_ROOT_ROUTE)).toBe(pushedWhileDirty)
    expect(pushRoute(pushedWhileDirty, CAPTURE_ROUTE)).toBe(pushedWhileDirty)

    // Marking the route clean automatically clears stale discardPrompt
    const cleaned = setRouteDirty(state, CAPTURE_ROUTE.id, false)
    expect(getActiveRoute(cleaned).dirty).toBe(false)
    expect(cleaned.discardPrompt).toBeNull()
  })

  test('requestNavigate and replaceRootRoute guard dirty routes with navigate discardPrompt', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, CAPTURE_ROUTE)
    state = setRouteDirty(state, CAPTURE_ROUTE.id, true)

    // Navigating to a tab from dirty capture opens discardPrompt instead of discarding
    const navGuarded = requestNavigate(state, LIBRARY_ROOT)
    expect(navGuarded.routeStack).toEqual(state.routeStack)
    expect(navGuarded.discardPrompt).toEqual({
      routeId: CAPTURE_ROUTE.id,
      routeLabel: CAPTURE_ROUTE.label,
      reason: 'navigate',
      targetRoute: LIBRARY_ROOT,
    })

    // replaceRootRoute also guards dirty route
    const replaceGuarded = replaceRootRoute(state, LIBRARY_ROOT)
    expect(replaceGuarded.routeStack).toEqual(state.routeStack)
    expect(replaceGuarded.discardPrompt).toEqual({
      routeId: CAPTURE_ROUTE.id,
      routeLabel: CAPTURE_ROUTE.label,
      reason: 'navigate',
      targetRoute: LIBRARY_ROOT,
    })

    // Clean route navigates cleanly
    const clean = setRouteDirty(state, CAPTURE_ROUTE.id, false)
    const switchedTab = requestNavigate(clean, LIBRARY_ROOT)
    expect(switchedTab.routeStack).toEqual([LIBRARY_ROOT])
    expect(switchedTab.discardPrompt).toBeNull()

    const replacedClean = replaceRootRoute(clean, LIBRARY_ROOT)
    expect(replacedClean.routeStack).toEqual([LIBRARY_ROOT])
  })

  test('openOverlay is idempotent by id, closeOverlay removes cleanly, setKeyboardOpen toggles', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = openOverlay(state, { id: 'sheet-1', label: '操作表' })
    expect(state.overlays).toHaveLength(1)
    expect('dismissible' in state.overlays[0]!).toBe(false)

    // Idempotent duplicate overlay id
    expect(openOverlay(state, { id: 'sheet-1', label: '重复操作表' })).toBe(state)
    // Invalid overlay rejected
    expect(openOverlay(state, { id: '', label: '无效' })).toBe(state)
    expect(openOverlay(state, { id: 'ov\u00001', label: '无效' })).toBe(state)

    state = openOverlay(state, { id: 'modal-lock', label: '保存中', dismissible: false })
    expect(state.overlays).toHaveLength(2)

    state = closeOverlay(state, 'modal-lock')
    expect(state.overlays).toHaveLength(1)
    expect(state.overlays[0]?.id).toBe('sheet-1')
    expect(closeOverlay(state, 'nonexistent')).toBe(state)

    state = setKeyboardOpen(state, true)
    expect(state.keyboardOpen).toBe(true)
    expect(setKeyboardOpen(state, true)).toBe(state)
    state = setKeyboardOpen(state, false)
    expect(state.keyboardOpen).toBe(false)
  })
})

describe('strict single-layer back handling & event deduplication', () => {
  test('enforces exact single-layer precedence: keyboard -> discardPrompt -> topOverlay -> dirtySubpage -> cleanSubpage -> rootExit', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, { ...CAPTURE_ROUTE, dirty: true })
    state = handleBackPress(state, 'setup-open-prompt').state // opens discardPrompt
    state = openOverlay(state, { id: 'ov-1', label: '筛选面板' })
    state = openOverlay(state, { id: 'ov-2', label: '二级菜单' })
    state = setKeyboardOpen(state, true)

    // Step 1: ONLY keyboard dismissed
    let res = handleBackPress(state, 'back-1')
    expect(res.effect).toEqual({ kind: 'dismiss-keyboard' })
    expect(res.state.keyboardOpen).toBe(false)
    expect(res.state.discardPrompt).not.toBeNull()
    expect(res.state.overlays).toHaveLength(2)
    expect(res.state.routeStack).toHaveLength(2)
    state = res.state

    // Step 2: ONLY discardPrompt closed
    res = handleBackPress(state, 'back-2')
    expect(res.effect).toEqual({
      kind: 'close-discard-prompt',
      routeId: CAPTURE_ROUTE.id,
      blocked: false,
    })
    expect(res.state.discardPrompt).toBeNull()
    expect(res.state.overlays).toHaveLength(2)
    expect(res.state.routeStack).toHaveLength(2)
    expect(getActiveRoute(res.state).dirty).toBe(true)
    state = res.state

    // Step 3: ONLY top overlay (ov-2) closed
    res = handleBackPress(state, 'back-3')
    expect(res.effect).toEqual({ kind: 'close-overlay', overlayId: 'ov-2', blocked: false })
    expect(res.state.overlays.map((o) => o.id)).toEqual(['ov-1'])
    expect(res.state.routeStack).toHaveLength(2)
    state = res.state

    // Step 4: ONLY remaining overlay (ov-1) closed
    res = handleBackPress(state, 'back-4')
    expect(res.effect).toEqual({ kind: 'close-overlay', overlayId: 'ov-1', blocked: false })
    expect(res.state.overlays).toEqual([])
    expect(res.state.routeStack).toHaveLength(2)
    state = res.state

    // Step 5: dirty subpage opens discardPrompt (NOT popped!)
    res = handleBackPress(state, 'back-5')
    expect(res.effect).toEqual({
      kind: 'open-discard-prompt',
      routeId: CAPTURE_ROUTE.id,
      routeLabel: CAPTURE_ROUTE.label,
    })
    expect(res.state.routeStack).toHaveLength(2)
    expect(res.state.discardPrompt).toEqual({
      routeId: CAPTURE_ROUTE.id,
      routeLabel: CAPTURE_ROUTE.label,
      reason: 'back',
    })
    expect('targetRoute' in res.state.discardPrompt!).toBe(false)
    state = res.state

    // Step 6: back closes discardPrompt, preserving dirty route
    res = handleBackPress(state, 'back-6')
    expect(res.effect).toEqual({
      kind: 'close-discard-prompt',
      routeId: CAPTURE_ROUTE.id,
      blocked: false,
    })
    expect(res.state.discardPrompt).toBeNull()
    expect(res.state.routeStack).toHaveLength(2)
    expect(getActiveRoute(res.state).dirty).toBe(true)
    state = res.state

    // Mark clean -> Step 7: clean subpage pops ONLY top route
    state = setRouteDirty(state, CAPTURE_ROUTE.id, false)
    res = handleBackPress(state, 'back-7')
    expect(res.effect).toEqual({
      kind: 'pop-route',
      popped: { ...CAPTURE_ROUTE, dirty: false },
      nextActive: DEFAULT_ROOT_ROUTE,
    })
    expect(res.state.routeStack).toEqual([DEFAULT_ROOT_ROUTE])
    state = res.state

    // Step 8: root page emits exit-root without mutating routeStack
    res = handleBackPress(state, 'back-8')
    expect(res.effect).toEqual({ kind: 'exit-root', root: DEFAULT_ROOT_ROUTE })
    expect(res.state.routeStack).toEqual([DEFAULT_ROOT_ROUTE])

    // Without eventId on root page, state reference itself is untouched
    const noEvtRoot = handleBackPress(res.state)
    expect(noEvtRoot.effect).toEqual({ kind: 'exit-root', root: DEFAULT_ROOT_ROUTE })
    expect(noEvtRoot.state).toBe(res.state)
  })

  test('non-dismissible overlay blocks back press without closing lower layers', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, CAPTURE_ROUTE)
    state = openOverlay(state, { id: 'ov-lower', label: '底层弹层' })
    state = openOverlay(state, { id: 'ov-blocking', label: '上传校验中', dismissible: false })

    const blocked = handleBackPress(state, 'back-block-1')
    expect(blocked.effect).toEqual({
      kind: 'close-overlay',
      overlayId: 'ov-blocking',
      blocked: true,
    })
    expect(blocked.state.overlays.map((o) => o.id)).toEqual(['ov-lower', 'ov-blocking'])
    expect(blocked.state.routeStack).toHaveLength(2)

    // Duplicate eventId on blocked overlay is ignored
    const dup = handleBackPress(blocked.state, 'back-block-1')
    expect(dup.effect).toEqual({ kind: 'ignored-duplicate', eventId: 'back-block-1' })
    expect(dup.state).toBe(blocked.state)

    // Programmatic close unblocks stack
    const unlocked = closeOverlay(blocked.state, 'ov-blocking')
    const next = handleBackPress(unlocked, 'back-after-unlock')
    expect(next.effect).toEqual({
      kind: 'close-overlay',
      overlayId: 'ov-lower',
      blocked: false,
    })
  })

  test('popping clean route clears pendingCaptureIntent ONLY when bound to the popped route', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, CAPTURE_ROUTE)
    state = startCaptureIntent(state, {
      intentId: 'intent-bound-capture',
      kind: 'camera-append',
      draftId: 'draft-001',
      routeId: CAPTURE_ROUTE.id,
      startedAt: '2026-12-23T18:00:00Z',
    })
    state = pushRoute(state, PREVIEW_ROUTE)

    // Popping preview route keeps intent bound to CAPTURE_ROUTE
    const popPreview = handleBackPress(state, 'pop-preview')
    expect(popPreview.effect.kind).toBe('pop-route')
    expect(popPreview.state.pendingCaptureIntent?.intentId).toBe('intent-bound-capture')

    // Popping CAPTURE_ROUTE clears intent bound to CAPTURE_ROUTE
    const popCapture = handleBackPress(popPreview.state, 'pop-capture')
    expect(popCapture.effect.kind).toBe('pop-route')
    expect(popCapture.state.pendingCaptureIntent).toBeNull()
  })

  test('deduplicates duplicate eventIds across back/pause/resume/discard and bounds history FIFO', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, CAPTURE_ROUTE)
    state = pushRoute(state, PREVIEW_ROUTE)

    const first = handleBackPress(state, 'dup-evt')
    expect(first.effect.kind).toBe('pop-route')
    expect(first.state.routeStack).toHaveLength(2)

    // Replaying exact same eventId performs ZERO state change and prevents double-pop
    const replay = handleBackPress(first.state, 'dup-evt')
    expect(replay.effect).toEqual({ kind: 'ignored-duplicate', eventId: 'dup-evt' })
    expect(replay.state).toBe(first.state)
    expect(replay.state.routeStack).toHaveLength(2)

    // Pause / resume dedup
    const paused = pauseNavigation(first.state, '2026-12-23T18:01:00Z', 'evt-pause-1')
    expect(paused.effect.kind).toBe('paused')
    const pausedDup = pauseNavigation(paused.state, '2026-12-23T18:01:01Z', 'evt-pause-1')
    expect(pausedDup.effect).toEqual({ kind: 'ignored-duplicate', eventId: 'evt-pause-1' })
    expect(pausedDup.state).toBe(paused.state)

    const resumed = resumeNavigation(paused.state, 'evt-resume-1')
    expect(resumed.effect.kind).toBe('resumed')
    const resumedDup = resumeNavigation(resumed.state, 'evt-resume-1')
    expect(resumedDup.effect).toEqual({ kind: 'ignored-duplicate', eventId: 'evt-resume-1' })
    expect(resumedDup.state).toBe(resumed.state)

    // Bounded FIFO eviction at MAX_EVENT_DEDUP_HISTORY
    let bounded = createInitialNavigationState(SESSION_A)
    for (let i = 1; i <= MAX_EVENT_DEDUP_HISTORY + 5; i += 1) {
      bounded = handleBackPress(bounded, `root-evt-${i}`).state
    }
    expect(bounded.handledEventIds).toHaveLength(MAX_EVENT_DEDUP_HISTORY)
    expect(bounded.handledEventIds[0]).toBe('root-evt-6')
    expect(bounded.handledEventIds[bounded.handledEventIds.length - 1]).toBe(
      `root-evt-${MAX_EVENT_DEDUP_HISTORY + 5}`,
    )
    expect(bounded.lastHandledEventId).toBe(`root-evt-${MAX_EVENT_DEDUP_HISTORY + 5}`)
  })
})

describe('discard confirmation actions & stale prompt protection', () => {
  test('cancelDiscardPrompt preserves dirty route; confirmDiscardPrompt pops dirty route once', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, { ...CAPTURE_ROUTE, dirty: true })
    state = startCaptureIntent(state, {
      intentId: 'intent-on-dirty',
      kind: 'album-pick',
      draftId: 'draft-001',
      routeId: CAPTURE_ROUTE.id,
      startedAt: '2026-12-23T18:00:00Z',
    })

    state = handleBackPress(state, 'open-prompt').state
    expect(state.discardPrompt?.reason).toBe('back')

    // Cancel preserves dirty route & intent
    const cancelled = cancelDiscardPrompt(state, 'cancel-1')
    expect(cancelled.discardPrompt).toBeNull()
    expect(cancelled.routeStack).toHaveLength(2)
    expect(getActiveRoute(cancelled).dirty).toBe(true)
    expect(cancelled.pendingCaptureIntent?.intentId).toBe('intent-on-dirty')
    expect(cancelDiscardPrompt(cancelled, 'cancel-1')).toBe(cancelled)

    // Re-open prompt & confirm once
    const reopened = handleBackPress(cancelled, 'reopen-prompt').state
    const confirmed = confirmDiscardPrompt(reopened, 'confirm-1')
    expect(confirmed.discardPrompt).toBeNull()
    expect(confirmed.routeStack).toEqual([DEFAULT_ROOT_ROUTE])
    expect(confirmed.pendingCaptureIntent).toBeNull()

    // Duplicate confirm eventId does NOT double-pop or fail
    expect(confirmDiscardPrompt(confirmed, 'confirm-1')).toBe(confirmed)
  })

  test('confirmDiscardPrompt handles navigate reason for tab switch and subpage switch', () => {
    // Tab switch from dirty subpage
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, { ...CAPTURE_ROUTE, dirty: true })
    state = requestNavigate(state, LIBRARY_ROOT)
    expect(state.discardPrompt?.reason).toBe('navigate')
    const afterTabConfirm = confirmDiscardPrompt(state, 'confirm-tab')
    expect(afterTabConfirm.discardPrompt).toBeNull()
    expect(afterTabConfirm.routeStack).toEqual([LIBRARY_ROOT])

    // Subpage switch from dirty subpage replaces discarded subpage and keeps root
    let subState = createInitialNavigationState(SESSION_A)
    subState = pushRoute(subState, { ...CAPTURE_ROUTE, dirty: true })
    subState = requestNavigate(subState, RECORD_DETAIL_ROUTE)
    const afterSubConfirm = confirmDiscardPrompt(subState, 'confirm-sub')
    expect(afterSubConfirm.discardPrompt).toBeNull()
    expect(afterSubConfirm.routeStack).toEqual([DEFAULT_ROOT_ROUTE, RECORD_DETAIL_ROUTE])
  })

  test('stale discardPrompt after route becomes clean or changes closes cleanly without double-pop', () => {
    const cleanSubpage: MobileRouteEntry = { ...CAPTURE_ROUTE, dirty: false }
    const staleCleanState: MobileNavigationState = {
      ...createInitialNavigationState(SESSION_A),
      routeStack: [DEFAULT_ROOT_ROUTE, cleanSubpage],
      discardPrompt: {
        routeId: CAPTURE_ROUTE.id,
        routeLabel: CAPTURE_ROUTE.label,
        reason: 'back',
      },
    }

    const afterCleanStale = confirmDiscardPrompt(staleCleanState, 'confirm-stale-clean')
    expect(afterCleanStale.discardPrompt).toBeNull()
    expect(afterCleanStale.routeStack).toEqual([DEFAULT_ROOT_ROUTE, cleanSubpage])

    const staleRouteChangedState: MobileNavigationState = {
      ...createInitialNavigationState(SESSION_A),
      routeStack: [DEFAULT_ROOT_ROUTE, { ...RECORD_DETAIL_ROUTE, dirty: true }],
      discardPrompt: {
        routeId: CAPTURE_ROUTE.id,
        routeLabel: CAPTURE_ROUTE.label,
        reason: 'close-route',
      },
    }

    const afterChangedStale = confirmDiscardPrompt(staleRouteChangedState, 'confirm-stale-route')
    expect(afterChangedStale.discardPrompt).toBeNull()
    expect(afterChangedStale.routeStack).toHaveLength(2)
    expect(getActiveRoute(afterChangedStale).id).toBe(RECORD_DETAIL_ROUTE.id)
  })
})

describe('capture intent lifecycle, pause/restore/resume & duplicate/stale rejection', () => {
  test('full flow: start -> pause -> recreate/restore -> resume -> accept once -> reject duplicate & stale', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, { ...CAPTURE_ROUTE, dirty: true })
    state = setKeyboardOpen(state, true)
    state = openOverlay(state, { id: 'transient-sheet', label: '临时菜单' })

    // Invalid start inputs rejected cleanly
    expect(
      startCaptureIntent(state, {
        intentId: '   ',
        kind: 'camera-append',
        draftId: 'draft-001',
        routeId: CAPTURE_ROUTE.id,
        startedAt: '2026-12-23T18:00:00Z',
      }),
    ).toBe(state)
    expect(
      startCaptureIntent(state, {
        intentId: 'intent\u00001',
        kind: 'camera-append',
        draftId: 'draft-001',
        routeId: CAPTURE_ROUTE.id,
        startedAt: '2026-12-23T18:00:00Z',
      }),
    ).toBe(state)
    expect(
      startCaptureIntent(state, {
        intentId: 'intent-surrogate',
        kind: 'camera-append',
        draftId: 'draft\ud800bad',
        routeId: CAPTURE_ROUTE.id,
        startedAt: '2026-12-23T18:00:00Z',
      }),
    ).toBe(state)

    // Start valid intent (without targetSlotId -> key omitted)
    state = startCaptureIntent(state, {
      intentId: 'intent-photo-1',
      kind: 'camera-append',
      draftId: 'draft-001',
      routeId: CAPTURE_ROUTE.id,
      startedAt: '2026-12-23T18:00:00Z',
    })
    expect(state.pendingCaptureIntent).toEqual({
      intentId: 'intent-photo-1',
      kind: 'camera-append',
      sessionKey: SESSION_A,
      draftId: 'draft-001',
      routeId: CAPTURE_ROUTE.id,
      startedAt: '2026-12-23T18:00:00Z',
      status: 'pending',
    })
    expect('targetSlotId' in state.pendingCaptureIntent!).toBe(false)

    // Duplicate launch of active intentId rejected
    expect(
      startCaptureIntent(state, {
        intentId: 'intent-photo-1',
        kind: 'camera-append',
        draftId: 'draft-001',
        routeId: CAPTURE_ROUTE.id,
        startedAt: '2026-12-23T18:00:05Z',
      }),
    ).toBe(state)

    // Pause emits snapshot stripping transient overlays/keyboard/discardPrompt
    const paused = pauseNavigation(state, '2026-12-23T18:01:00Z', 'pause-1')
    expect(paused.state.lifecyclePhase).toBe('paused')
    expect(paused.state.keyboardOpen).toBe(false)
    expect(paused.effect.kind).toBe('paused')
    if (paused.effect.kind !== 'paused') return

    const serialized: unknown = JSON.parse(JSON.stringify(paused.effect.snapshot))
    expect(Object.keys(serialized as Record<string, unknown>).sort()).toEqual([
      'format',
      'pausedAt',
      'pendingCaptureIntent',
      'routeStack',
      'sessionKey',
    ])

    // Simulate OS process kill & recreation restore for SAME session
    const restored = restoreFromLifecycleSnapshot(SESSION_A, serialized)
    expect(restored.effect).toEqual({
      kind: 'restored-snapshot',
      routeCount: 2,
      restoredIntent: state.pendingCaptureIntent,
    })
    expect(restored.state.lifecyclePhase).toBe('active')
    expect(restored.state.recoveredFromLifecycle).toBe(true)
    expect(restored.state.overlays).toEqual([])
    expect(restored.state.keyboardOpen).toBe(false)
    expect(restored.state.discardPrompt).toBeNull()
    expect(getActiveRoute(restored.state).dirty).toBe(true)

    // Resume preserves pending intent without auto-submitting
    const resumed = resumeNavigation(restored.state, 'resume-1')
    expect(resumed.effect).toEqual({
      kind: 'resumed',
      restoredIntent: state.pendingCaptureIntent,
    })
    expect(resumed.state.recoveredFromLifecycle).toBe(true)

    // Stale session callback rejected with ZERO mutation (argument mismatch)
    const staleRes = resolveCaptureIntent(resumed.state, 'intent-photo-1', SESSION_B, {
      status: 'completed',
      receiptCount: 2,
    })
    expect(staleRes.effect).toEqual({ accepted: false, reason: 'stale_session' })
    expect(staleRes.state).toBe(resumed.state)

    // Stale session also rejected if pendingCaptureIntent itself carries mismatched sessionKey
    const craftedStaleIntentState: MobileNavigationState = {
      ...resumed.state,
      pendingCaptureIntent: {
        ...state.pendingCaptureIntent!,
        sessionKey: SESSION_B,
      },
    }
    const staleIntentFieldRes = resolveCaptureIntent(
      craftedStaleIntentState,
      'intent-photo-1',
      SESSION_A,
      { status: 'completed', receiptCount: 1 },
    )
    expect(staleIntentFieldRes.effect).toEqual({ accepted: false, reason: 'stale_session' })
    expect(staleIntentFieldRes.state).toBe(craftedStaleIntentState)

    // Invalid outcome rejected with ZERO mutation
    const invalidRes = resolveCaptureIntent(resumed.state, 'intent-photo-1', SESSION_A, {
      status: 'completed',
      receiptCount: -1,
    })
    expect(invalidRes.effect).toEqual({ accepted: false, reason: 'invalid_outcome' })
    expect(invalidRes.state).toBe(resumed.state)

    const floatRes = resolveCaptureIntent(resumed.state, 'intent-photo-1', SESSION_A, {
      status: 'completed',
      receiptCount: 1.5,
    })
    expect(floatRes.effect).toEqual({ accepted: false, reason: 'invalid_outcome' })
    expect(floatRes.state).toBe(resumed.state)

    // First valid result accepted ONCE
    const accepted = resolveCaptureIntent(resumed.state, 'intent-photo-1', SESSION_A, {
      status: 'completed',
      receiptCount: 3,
    })
    expect(accepted.effect).toEqual({
      accepted: true,
      intent: state.pendingCaptureIntent,
      outcome: { status: 'completed', receiptCount: 3 },
    })
    expect(accepted.state.pendingCaptureIntent).toBeNull()
    expect(accepted.state.recoveredFromLifecycle).toBe(false)
    expect(accepted.state.settledIntentIds).toContain('intent-photo-1')

    // Second duplicate callback rejected as 'duplicate'
    const dupRes = resolveCaptureIntent(accepted.state, 'intent-photo-1', SESSION_A, {
      status: 'completed',
      receiptCount: 3,
    })
    expect(dupRes.effect).toEqual({ accepted: false, reason: 'duplicate' })
    expect(dupRes.state).toBe(accepted.state)

    // Re-launching settled intentId also rejected
    expect(
      startCaptureIntent(accepted.state, {
        intentId: 'intent-photo-1',
        kind: 'camera-append',
        draftId: 'draft-001',
        routeId: CAPTURE_ROUTE.id,
        startedAt: '2026-12-23T18:05:00Z',
      }),
    ).toBe(accepted.state)

    // Unknown intentId rejected
    const unknownRes = resolveCaptureIntent(accepted.state, 'intent-never-existed', SESSION_A, {
      status: 'cancelled',
    })
    expect(unknownRes.effect).toEqual({ accepted: false, reason: 'unknown_intent' })
    expect(unknownRes.state).toBe(accepted.state)
  })

  test('sanitizes failed capture error codes and dismissRecoveredIntent rejects late callbacks as duplicate', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, CAPTURE_ROUTE)
    state = startCaptureIntent(state, {
      intentId: 'intent-fail-1',
      kind: 'camera-retake',
      draftId: 'draft-001',
      targetSlotId: 'slot-2',
      routeId: CAPTURE_ROUTE.id,
      startedAt: '2026-12-23T18:00:00Z',
    })
    expect(state.pendingCaptureIntent?.targetSlotId).toBe('slot-2')

    const failed = resolveCaptureIntent(state, 'intent-fail-1', SESSION_A, {
      status: 'failed',
      code: 'Error at /private/var/mobile/secret?token=xyz',
    })
    expect(failed.effect).toEqual({
      accepted: true,
      intent: state.pendingCaptureIntent,
      outcome: { status: 'failed', code: 'UNKNOWN_ERROR' },
    })

    // Start and recover a second intent, then dismiss it
    let state2 = startCaptureIntent(failed.state, {
      intentId: 'intent-dismiss-2',
      kind: 'file-import',
      draftId: 'draft-001',
      routeId: CAPTURE_ROUTE.id,
      startedAt: '2026-12-23T18:02:00Z',
    })
    state2 = resumeNavigation(state2).state
    expect(state2.recoveredFromLifecycle).toBe(true)

    const dismissed = dismissRecoveredIntent(state2)
    expect(dismissed.pendingCaptureIntent).toBeNull()
    expect(dismissed.recoveredFromLifecycle).toBe(false)
    expect(dismissed.settledIntentIds).toContain('intent-dismiss-2')

    const lateCallback = resolveCaptureIntent(dismissed, 'intent-dismiss-2', SESSION_A, {
      status: 'completed',
      receiptCount: 1,
    })
    expect(lateCallback.effect).toEqual({ accepted: false, reason: 'duplicate' })
    expect(lateCallback.state).toBe(dismissed)

    // Bounded FIFO on settledIntentIds
    let bounded = createInitialNavigationState(SESSION_A)
    for (let i = 1; i <= MAX_SETTLED_INTENTS + 4; i += 1) {
      const intentId = `settled-${i}`
      bounded = startCaptureIntent(bounded, {
        intentId,
        kind: 'camera-append',
        draftId: 'draft-1',
        routeId: DEFAULT_ROOT_ROUTE.id,
        startedAt: '2026-12-23T18:00:00Z',
      })
      bounded = resolveCaptureIntent(bounded, intentId, SESSION_A, { status: 'cancelled' }).state
    }
    expect(bounded.settledIntentIds).toHaveLength(MAX_SETTLED_INTENTS)
    expect(bounded.settledIntentIds[0]).toBe('settled-5')
    expect(bounded.settledIntentIds[bounded.settledIntentIds.length - 1]).toBe(
      `settled-${MAX_SETTLED_INTENTS + 4}`,
    )
  })
})

describe('strict session isolation, snapshot parser & deep-frozen immutability', () => {
  test('strict session isolation rejects Account A snapshot under Account B and resetForSessionChange wipes all state', () => {
    let stateA = createInitialNavigationState(SESSION_A)
    stateA = pushRoute(stateA, { ...CAPTURE_ROUTE, dirty: true })
    stateA = openOverlay(stateA, { id: 'ov-a', label: 'A 账号弹层' })
    stateA = setKeyboardOpen(stateA, true)
    stateA = startCaptureIntent(stateA, {
      intentId: 'intent-acct-a',
      kind: 'camera-append',
      draftId: 'draft-secret-a',
      routeId: CAPTURE_ROUTE.id,
      startedAt: '2026-12-23T18:00:00Z',
    })

    const snapA = createLifecycleSnapshot(stateA)
    expect('pausedAt' in snapA).toBe(false)

    // Restoring Account A's snapshot into Account B MUST reject with session_mismatch
    const restoredB = restoreFromLifecycleSnapshot(SESSION_B, snapA, LIBRARY_ROOT)
    expect(restoredB.effect).toEqual({ kind: 'rejected-snapshot', reason: 'session_mismatch' })
    expect(restoredB.state.sessionKey).toBe(SESSION_B)
    expect(restoredB.state.routeStack).toEqual([LIBRARY_ROOT])
    expect(restoredB.state.pendingCaptureIntent).toBeNull()
    expect(restoredB.state.overlays).toEqual([])
    expect(restoredB.state.discardPrompt).toBeNull()

    // resetForSessionChange invalidates everything from Account A
    const reset = resetForSessionChange(stateA, SESSION_B, LIBRARY_ROOT)
    expect(reset.effect).toEqual({ kind: 'session-reset', sessionKey: SESSION_B })
    expect(reset.state.sessionKey).toBe(SESSION_B)
    expect(reset.state.routeStack).toEqual([LIBRARY_ROOT])
    expect(reset.state.overlays).toEqual([])
    expect(reset.state.keyboardOpen).toBe(false)
    expect(reset.state.discardPrompt).toBeNull()
    expect(reset.state.pendingCaptureIntent).toBeNull()
    expect(reset.state.handledEventIds).toEqual([])
    expect(reset.state.settledIntentIds).toEqual([])
  })

  test('parseLifecycleSnapshot rejects unknown format, extra keys, prototype pollution, dangling intent, and forbidden Unicode', () => {
    const validBase = {
      format: 'eln-mobile-nav/1',
      sessionKey: SESSION_A,
      routeStack: [
        { id: 'root-workbench', kind: 'workbench', label: '工作台' },
        { id: 'route-cap', kind: 'quick-capture', label: '采集', draftId: 'd-1', dirty: true },
      ],
      pendingCaptureIntent: {
        intentId: 'intent-1',
        kind: 'camera-append',
        sessionKey: SESSION_A,
        draftId: 'd-1',
        routeId: 'route-cap',
        startedAt: '2026-12-23T18:00:00Z',
        status: 'pending',
      },
    }
    expect(parseLifecycleSnapshot(validBase).ok).toBe(true)

    // Non-objects & unknown format -> invalid_format
    for (const invalidFormat of [
      null,
      undefined,
      'string',
      123,
      [],
      new Date(),
      {},
      { ...validBase, format: 'eln-mobile-nav/2' },
      { ...validBase, format: '' },
    ]) {
      expect(parseLifecycleSnapshot(invalidFormat)).toEqual({
        ok: false,
        reason: 'invalid_format',
      })
    }

    // Extra keys at EVERY level & prototype pollution -> corrupted
    const protoPolluted: unknown = JSON.parse(
      '{"format":"eln-mobile-nav/1","sessionKey":"s1","routeStack":[{"id":"r1","kind":"workbench","label":"工作台"}],"pendingCaptureIntent":null,"__proto__":{"polluted":true}}',
    )
    const routeProtoPolluted: unknown = JSON.parse(
      '{"format":"eln-mobile-nav/1","sessionKey":"s1","routeStack":[{"id":"r1","kind":"workbench","label":"工作台","constructor":{}}],"pendingCaptureIntent":null}',
    )
    const getterTrap = Object.defineProperty(
      { ...validBase },
      'pausedAt',
      {
        enumerable: true,
        get() {
          throw new Error('getter must never run')
        },
      },
    )
    const sparseRoutes = [{ id: 'r1', kind: 'workbench', label: '工作台' }]
    sparseRoutes.length = 2 // creates hole at index 1

    const tooDeepRoutes = Array.from({ length: MAX_ROUTE_STACK_DEPTH + 1 }, (_, i) => ({
      id: `r-${i}`,
      kind: 'record-detail',
      label: `页 ${i}`,
    }))

    const nonEnumerableExtra = Object.defineProperty({ ...validBase }, 'hidden', {
      value: 'secret',
      enumerable: false,
    })
    const symbolKeyExtra = { ...validBase, [Symbol('extra')]: 1 }
    const { pendingCaptureIntent: _omitIntent, ...missingIntentKey } = validBase
    void _omitIntent

    const corruptedCases: unknown[] = [
      { ...validBase, extraTopKey: true },
      nonEnumerableExtra,
      symbolKeyExtra,
      missingIntentKey,
      protoPolluted,
      routeProtoPolluted,
      getterTrap,
      { ...validBase, sessionKey: '' },
      { ...validBase, sessionKey: 'bad\u0000session' },
      { ...validBase, sessionKey: 'bad\ud800session' },
      { ...validBase, pausedAt: '' },
      { ...validBase, pausedAt: null },
      { ...validBase, pausedAt: 'bad\udc00ts' },
      { ...validBase, routeStack: [] },
      { ...validBase, routeStack: sparseRoutes },
      { ...validBase, routeStack: tooDeepRoutes },
      {
        ...validBase,
        routeStack: [{ id: 'r1', kind: 'unknown-kind', label: '工作台' }],
        pendingCaptureIntent: null,
      },
      {
        ...validBase,
        routeStack: [{ id: 'r1', kind: 'workbench', label: '工作台', dirty: 'true' }],
        pendingCaptureIntent: null,
      },
      {
        ...validBase,
        routeStack: [{ id: 'r1', kind: 'workbench', label: '工作台', extraRouteKey: 1 }],
        pendingCaptureIntent: null,
      },
      {
        ...validBase,
        routeStack: [{ id: 'r1', kind: 'workbench', label: 'bad\u0000label' }],
        pendingCaptureIntent: null,
      },
      // Mismatched intent sessionKey
      {
        ...validBase,
        pendingCaptureIntent: { ...validBase.pendingCaptureIntent, sessionKey: SESSION_B },
      },
      // Dangling intent.routeId not present in routeStack
      {
        ...validBase,
        pendingCaptureIntent: { ...validBase.pendingCaptureIntent, routeId: 'route-deleted' },
      },
      // Extra key inside pendingCaptureIntent
      {
        ...validBase,
        pendingCaptureIntent: { ...validBase.pendingCaptureIntent, extraIntentKey: 'x' },
      },
      // Non-pending status
      {
        ...validBase,
        pendingCaptureIntent: { ...validBase.pendingCaptureIntent, status: 'completed' },
      },
      // Unknown capture intent kind
      {
        ...validBase,
        pendingCaptureIntent: { ...validBase.pendingCaptureIntent, kind: 'video-stream' },
      },
      // Forbidden lone surrogate in intent field
      {
        ...validBase,
        pendingCaptureIntent: { ...validBase.pendingCaptureIntent, draftId: 'draft\udfff' },
      },
    ]

    for (const candidate of corruptedCases) {
      expect(parseLifecycleSnapshot(candidate)).toEqual({
        ok: false,
        reason: 'corrupted',
      })
    }

    // Snapshot without pendingCaptureIntent restores cleanly with recoveredFromLifecycle: false
    const cleanSnap = { ...validBase, pendingCaptureIntent: null }
    const cleanRestored = restoreFromLifecycleSnapshot(SESSION_A, cleanSnap)
    expect(cleanRestored.effect).toEqual({
      kind: 'restored-snapshot',
      routeCount: 2,
      restoredIntent: null,
    })
    expect(cleanRestored.state.recoveredFromLifecycle).toBe(false)
    const cleanResumed = resumeNavigation(cleanRestored.state)
    expect(cleanResumed.effect).toEqual({ kind: 'resumed', restoredIntent: null })
    expect(cleanResumed.state.recoveredFromLifecycle).toBe(false)

    // restoreFromLifecycleSnapshot falls back cleanly on invalid/corrupted snapshot
    const badRestore = restoreFromLifecycleSnapshot(SESSION_A, { format: 'wrong' })
    expect(badRestore.effect).toEqual({ kind: 'rejected-snapshot', reason: 'invalid_format' })
    expect(badRestore.state.routeStack).toEqual([DEFAULT_ROOT_ROUTE])
  })

  test('verifies deep-frozen immutability across all state transitions', () => {
    const s0 = deepFreeze(createInitialNavigationState(SESSION_A))
    const s1 = deepFreeze(pushRoute(s0, CAPTURE_ROUTE))
    const s2 = deepFreeze(setRouteDirty(s1, CAPTURE_ROUTE.id, true))
    const s3 = deepFreeze(openOverlay(s2, { id: 'ov-1', label: '面板' }))
    const s4 = deepFreeze(setKeyboardOpen(s3, true))
    const s5 = deepFreeze(
      startCaptureIntent(s4, {
        intentId: 'immut-intent',
        kind: 'camera-append',
        draftId: 'draft-001',
        routeId: CAPTURE_ROUTE.id,
        startedAt: '2026-12-23T18:00:00Z',
      }),
    )

    const paused = pauseNavigation(s5, '2026-12-23T18:01:00Z', 'immut-pause')
    expect(Object.isFrozen(paused.state)).toBe(true)
    expect(Object.isFrozen(paused.effect)).toBe(true)
    expect(s5.lifecyclePhase).toBe('active')
    expect(s5.keyboardOpen).toBe(true)

    const resumed = resumeNavigation(deepFreeze(paused.state), 'immut-resume')
    expect(Object.isFrozen(resumed.state)).toBe(true)

    const resolved = resolveCaptureIntent(deepFreeze(resumed.state), 'immut-intent', SESSION_A, {
      status: 'completed',
      receiptCount: 1,
    })
    expect(Object.isFrozen(resolved.state)).toBe(true)
    expect(resumed.state.pendingCaptureIntent?.intentId).toBe('immut-intent')

    const b1 = handleBackPress(deepFreeze(resolved.state), 'immut-b1') // keyboard already false -> closes ov-1
    expect(b1.effect).toEqual({ kind: 'close-overlay', overlayId: 'ov-1', blocked: false })
    const b2 = handleBackPress(deepFreeze(b1.state), 'immut-b2') // opens discardPrompt
    expect(b2.effect.kind).toBe('open-discard-prompt')

    const cancelled = deepFreeze(cancelDiscardPrompt(deepFreeze(b2.state), 'immut-cancel'))
    expect(cancelled.discardPrompt).toBeNull()

    const navPrompt = deepFreeze(requestNavigate(cancelled, LIBRARY_ROOT))
    expect(navPrompt.discardPrompt?.reason).toBe('navigate')

    const confirmed = deepFreeze(confirmDiscardPrompt(navPrompt, 'immut-confirm'))
    expect(confirmed.routeStack).toEqual([LIBRARY_ROOT])

    const replaced = deepFreeze(replaceRootRoute(confirmed, DEFAULT_ROOT_ROUTE))
    expect(replaced.routeStack).toEqual([DEFAULT_ROOT_ROUTE])

    const reset = resetForSessionChange(replaced, SESSION_B)
    expect(Object.isFrozen(reset.state)).toBe(true)
    expect(replaced.sessionKey).toBe(SESSION_A)
  })
})

describe('adversarial regression invariants (P0-1, P1-1, P1-5, P1-6, P2-1, P2-2)', () => {
  test('P0-1: handleBackPress blocks discard-prompt close, route pop, and root exit while busy=true', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, { ...CAPTURE_ROUTE, dirty: true })
    state = handleBackPress(state, 'open-prompt-for-busy').state
    state = setKeyboardOpen(state, true)

    // Layer 1 (keyboard) still dismisses cleanly even when busy=true
    const kb = handleBackPress(state, 'busy-kb', { busy: true })
    expect(kb.effect).toEqual({ kind: 'dismiss-keyboard' })
    expect(kb.state.keyboardOpen).toBe(false)
    expect(kb.state.discardPrompt).not.toBeNull()

    // Layer 2 (discardPrompt) is blocked when busy=true and NOT cleared
    const blockedPrompt = handleBackPress(kb.state, 'busy-prompt-1', { busy: true })
    expect(blockedPrompt.effect).toEqual({
      kind: 'close-discard-prompt',
      routeId: CAPTURE_ROUTE.id,
      blocked: true,
    })
    expect(blockedPrompt.state.discardPrompt).toEqual(kb.state.discardPrompt)

    // Duplicate eventId while busy is still ignored
    const dupBlocked = handleBackPress(blockedPrompt.state, 'busy-prompt-1', { busy: true })
    expect(dupBlocked.effect).toEqual({ kind: 'ignored-duplicate', eventId: 'busy-prompt-1' })
    expect(dupBlocked.state).toBe(blockedPrompt.state)

    // Layer 4 (subpage route) is blocked when busy=true without popping or opening discard prompt
    const cleanSub = setRouteDirty(cancelDiscardPrompt(blockedPrompt.state), CAPTURE_ROUTE.id, false)
    const blockedRoute = handleBackPress(cleanSub, 'busy-route', { busy: true })
    expect(blockedRoute.effect).toEqual({ kind: 'blocked-busy', layer: 'route' })
    expect(blockedRoute.state.routeStack).toHaveLength(2)
    expect(blockedRoute.state.discardPrompt).toBeNull()

    // Layer 5 (root page) is blocked when busy=true without emitting exit-root
    const atRoot = createInitialNavigationState(SESSION_A)
    const blockedRoot = handleBackPress(atRoot, 'busy-root', { busy: true })
    expect(blockedRoot.effect).toEqual({ kind: 'blocked-busy', layer: 'root' })
    expect(blockedRoot.state.routeStack).toEqual([DEFAULT_ROOT_ROUTE])
  })

  test('P1-1: confirmDiscardPrompt truncates existing base target without duplicate IDs and route transitions clear stale overlays', () => {
    // [root, capture, preview(dirty)] -> navigate to capture -> confirmDiscardPrompt truncates to [root, capture]
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, CAPTURE_ROUTE)
    state = pushRoute(state, { ...PREVIEW_ROUTE, dirty: true })
    state = openOverlay(state, { id: 'stale-ov-1', label: '遗留浮层' })
    state = requestNavigate(state, CAPTURE_ROUTE)
    expect(state.discardPrompt?.targetRoute?.id).toBe(CAPTURE_ROUTE.id)

    const confirmedExisting = confirmDiscardPrompt(state, 'confirm-trunc-1')
    expect(confirmedExisting.routeStack.map((r) => r.id)).toEqual([
      DEFAULT_ROOT_ROUTE.id,
      CAPTURE_ROUTE.id,
    ])
    expect(confirmedExisting.overlays).toEqual([])

    // Deep stack [root, capture, preview, detail(dirty)] -> navigate to capture -> truncates to [root, capture]
    let deep = createInitialNavigationState(SESSION_A)
    deep = pushRoute(deep, CAPTURE_ROUTE)
    deep = pushRoute(deep, PREVIEW_ROUTE)
    deep = pushRoute(deep, { ...RECORD_DETAIL_ROUTE, dirty: true })
    deep = openOverlay(deep, { id: 'stale-ov-2', label: '深栈浮层' })
    deep = requestNavigate(deep, CAPTURE_ROUTE)

    const confirmedDeep = confirmDiscardPrompt(deep, 'confirm-trunc-deep')
    expect(confirmedDeep.routeStack.map((r) => r.id)).toEqual([
      DEFAULT_ROOT_ROUTE.id,
      CAPTURE_ROUTE.id,
    ])
    expect(confirmedDeep.overlays).toEqual([])

    // confirmDiscardPrompt with reason='back' also clears stale overlays
    let backDiscard = createInitialNavigationState(SESSION_A)
    backDiscard = pushRoute(backDiscard, { ...CAPTURE_ROUTE, dirty: true })
    backDiscard = handleBackPress(backDiscard, 'open-for-ov').state
    backDiscard = openOverlay(backDiscard, { id: 'stale-ov-back', label: '返回遗留浮层' })
    const afterBackConfirm = confirmDiscardPrompt(backDiscard, 'confirm-back-ov')
    expect(afterBackConfirm.routeStack).toEqual([DEFAULT_ROOT_ROUTE])
    expect(afterBackConfirm.overlays).toEqual([])

    // requestNavigate switching to root clears stale overlays
    let navRoot = createInitialNavigationState(SESSION_A)
    navRoot = pushRoute(navRoot, CAPTURE_ROUTE)
    navRoot = openOverlay(navRoot, { id: 'stale-ov-nav', label: '切根浮层' })
    const afterNavRoot = requestNavigate(navRoot, LIBRARY_ROOT)
    expect(afterNavRoot.routeStack).toEqual([LIBRARY_ROOT])
    expect(afterNavRoot.overlays).toEqual([])

    // replaceRootRoute clears stale overlays
    let repRoot = createInitialNavigationState(SESSION_A)
    repRoot = openOverlay(repRoot, { id: 'stale-ov-rep', label: '替根浮层' })
    const afterRepRoot = replaceRootRoute(repRoot, LIBRARY_ROOT)
    expect(afterRepRoot.routeStack).toEqual([LIBRARY_ROOT])
    expect(afterRepRoot.overlays).toEqual([])
  })

  test('P1-5 & P2-1: enforces root kind invariants, unique route IDs, array own-property checks, and prototype-chain isolation', () => {
    // createInitialNavigationState rejects non-root kind
    expect(() => createInitialNavigationState(SESSION_A, CAPTURE_ROUTE)).toThrow('INVALID_INPUT')
    expect(() => createInitialNavigationState(SESSION_A, PREVIEW_ROUTE)).toThrow('INVALID_INPUT')
    expect(() => createInitialNavigationState(SESSION_A, RECORD_DETAIL_ROUTE)).toThrow(
      'INVALID_INPUT',
    )

    // replaceRootRoute rejects non-root kind as no-op
    const base = createInitialNavigationState(SESSION_A)
    expect(replaceRootRoute(base, CAPTURE_ROUTE)).toBe(base)
    expect(replaceRootRoute(base, RECORD_DETAIL_ROUTE)).toBe(base)

    // parseLifecycleSnapshot rejects non-root routeStack[0]
    expect(
      parseLifecycleSnapshot({
        format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
        sessionKey: SESSION_A,
        routeStack: [{ id: 'sub-as-root', kind: 'quick-capture', label: '非法根页' }],
        pendingCaptureIntent: null,
      }),
    ).toEqual({ ok: false, reason: 'corrupted' })

    // parseLifecycleSnapshot rejects duplicate route.id in routeStack
    expect(
      parseLifecycleSnapshot({
        format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
        sessionKey: SESSION_A,
        routeStack: [
          { id: 'dup-id', kind: 'workbench', label: '工作台' },
          { id: 'dup-id', kind: 'quick-capture', label: '重复 ID' },
        ],
        pendingCaptureIntent: null,
      }),
    ).toEqual({ ok: false, reason: 'corrupted' })

    // P2-1: parseLifecycleSnapshot rejects extra own keys (string or symbol) on routeStack array
    const arrayWithNamedProp = [{ id: 'root-workbench', kind: 'workbench', label: '工作台' }]
    Object.defineProperty(arrayWithNamedProp, 'extraProp', {
      value: 'tampered',
      enumerable: true,
    })
    expect(
      parseLifecycleSnapshot({
        format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
        sessionKey: SESSION_A,
        routeStack: arrayWithNamedProp,
        pendingCaptureIntent: null,
      }),
    ).toEqual({ ok: false, reason: 'corrupted' })

    const arrayWithSymbolProp = [{ id: 'root-workbench', kind: 'workbench', label: '工作台' }]
    Object.defineProperty(arrayWithSymbolProp, Symbol('extra'), {
      value: 1,
      enumerable: true,
    })
    expect(
      parseLifecycleSnapshot({
        format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
        sessionKey: SESSION_A,
        routeStack: arrayWithSymbolProp,
        pendingCaptureIntent: null,
      }),
    ).toEqual({ ok: false, reason: 'corrupted' })

    // P2-1: strict snapshot parsing ignores polluted Object.prototype optional properties
    const proto = Object.prototype as Record<string, unknown>
    Object.defineProperty(proto, 'dirty', {
      value: 'polluted-non-boolean',
      configurable: true,
      writable: true,
    })
    Object.defineProperty(proto, 'targetSlotId', {
      value: 'polluted-slot',
      configurable: true,
      writable: true,
    })
    try {
      const parsed = parseLifecycleSnapshot({
        format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
        sessionKey: SESSION_A,
        routeStack: [{ id: 'root-workbench', kind: 'workbench', label: '工作台' }],
        pendingCaptureIntent: {
          intentId: 'intent-proto-safe',
          kind: 'camera-append',
          sessionKey: SESSION_A,
          draftId: 'draft-1',
          routeId: 'root-workbench',
          startedAt: '2026-12-23T18:00:00Z',
          status: 'pending',
        },
      })
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(Object.prototype.hasOwnProperty.call(parsed.snapshot.routeStack[0], 'dirty')).toBe(
          false,
        )
        expect(
          Object.prototype.hasOwnProperty.call(
            parsed.snapshot.pendingCaptureIntent,
            'targetSlotId',
          ),
        ).toBe(false)
      }
    } finally {
      delete proto['dirty']
      delete proto['targetSlotId']
    }
  })

  test('P1-6 & P2-2: startCaptureIntent rejects dangling routeId and concurrent overwrite; resolveCaptureIntent normalizes -0 and reads status once', () => {
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, CAPTURE_ROUTE)

    // P1-6: dangling routeId not in routeStack is rejected
    expect(
      startCaptureIntent(state, {
        intentId: 'intent-dangling',
        kind: 'camera-append',
        draftId: 'draft-001',
        routeId: 'route-not-in-stack',
        startedAt: '2026-12-23T18:00:00Z',
      }),
    ).toBe(state)

    // Start first valid intent
    state = startCaptureIntent(state, {
      intentId: 'intent-first',
      kind: 'camera-append',
      draftId: 'draft-001',
      routeId: CAPTURE_ROUTE.id,
      startedAt: '2026-12-23T18:00:00Z',
    })
    expect(state.pendingCaptureIntent?.intentId).toBe('intent-first')

    // P1-6: starting a second concurrent intent does NOT overwrite the active pending intent
    expect(
      startCaptureIntent(state, {
        intentId: 'intent-second-overwrite',
        kind: 'album-pick',
        draftId: 'draft-002',
        routeId: CAPTURE_ROUTE.id,
        startedAt: '2026-12-23T18:01:00Z',
      }),
    ).toBe(state)
    expect(state.pendingCaptureIntent?.intentId).toBe('intent-first')

    // P2-2: resolveCaptureIntent reads outcome.status once and normalizes -0 receiptCount to +0
    let statusReads = 0
    const trickyOutcome = {
      get status() {
        statusReads += 1
        return statusReads === 1 ? 'completed' : 'cancelled'
      },
      receiptCount: -0,
    } as unknown as { readonly status: 'completed'; readonly receiptCount: number }

    const resolved = resolveCaptureIntent(state, 'intent-first', SESSION_A, trickyOutcome)
    expect(statusReads).toBe(1)
    expect(resolved.effect.accepted).toBe(true)
    if (resolved.effect.accepted && resolved.effect.outcome.status === 'completed') {
      expect(Object.is(resolved.effect.outcome.receiptCount, 0)).toBe(true)
      expect(Object.is(resolved.effect.outcome.receiptCount, -0)).toBe(false)
    }
  })
})

describe('REQ-N08-01 regressions', () => {
  test('2a: dirty quick-capture under clean capture-preview is guarded by both requestNavigate and replaceRootRoute', () => {
    const dirtyQuickCapture: MobileRouteEntry = { ...CAPTURE_ROUTE, dirty: true }
    const cleanPreview: MobileRouteEntry = { ...PREVIEW_ROUTE, dirty: false }

    let base = createInitialNavigationState(SESSION_A)
    base = pushRoute(base, dirtyQuickCapture)
    base = pushRoute(base, cleanPreview)

    // requestNavigate(LIBRARY_ROOT) guards parent dirtyQuickCapture without modifying routeStack
    const navGuarded = requestNavigate(base, LIBRARY_ROOT)
    expect(navGuarded.routeStack).toEqual([DEFAULT_ROOT_ROUTE, dirtyQuickCapture, cleanPreview])
    expect(navGuarded.discardPrompt).toEqual({
      routeId: dirtyQuickCapture.id,
      routeLabel: dirtyQuickCapture.label,
      reason: 'navigate',
      targetRoute: LIBRARY_ROOT,
    })

    const navCancelled = cancelDiscardPrompt(navGuarded, 'cancel-2a-nav')
    expect(navCancelled.discardPrompt).toBeNull()
    expect(navCancelled.routeStack).toEqual([DEFAULT_ROOT_ROUTE, dirtyQuickCapture, cleanPreview])
    expect(navCancelled.routeStack[1]?.dirty).toBe(true)

    const navConfirmed = confirmDiscardPrompt(navGuarded, 'confirm-2a-nav')
    expect(navConfirmed.discardPrompt).toBeNull()
    expect(navConfirmed.routeStack).toEqual([LIBRARY_ROOT])

    // replaceRootRoute(LIBRARY_ROOT) also guards parent dirtyQuickCapture
    const replaceGuarded = replaceRootRoute(base, LIBRARY_ROOT)
    expect(replaceGuarded.routeStack).toEqual([DEFAULT_ROOT_ROUTE, dirtyQuickCapture, cleanPreview])
    expect(replaceGuarded.discardPrompt).toEqual({
      routeId: dirtyQuickCapture.id,
      routeLabel: dirtyQuickCapture.label,
      reason: 'navigate',
      targetRoute: LIBRARY_ROOT,
    })

    const replaceCancelled = cancelDiscardPrompt(replaceGuarded, 'cancel-2a-replace')
    expect(replaceCancelled.discardPrompt).toBeNull()
    expect(replaceCancelled.routeStack).toEqual([
      DEFAULT_ROOT_ROUTE,
      dirtyQuickCapture,
      cleanPreview,
    ])
    expect(replaceCancelled.routeStack[1]?.dirty).toBe(true)

    const replaceConfirmed = confirmDiscardPrompt(replaceGuarded, 'confirm-2a-replace')
    expect(replaceConfirmed.discardPrompt).toBeNull()
    expect(replaceConfirmed.routeStack).toEqual([LIBRARY_ROOT])
  })

  test('2b: multi-dirty stack cascades confirmations one layer at a time for root and non-root navigation', () => {
    const dirtyQuickCapture: MobileRouteEntry = { ...CAPTURE_ROUTE, dirty: true }
    const dirtyPreview: MobileRouteEntry = { ...PREVIEW_ROUTE, dirty: true }

    let base = createInitialNavigationState(SESSION_A)
    base = pushRoute(base, dirtyQuickCapture)
    base = pushRoute(base, dirtyPreview)

    for (const [label, trigger] of [
      ['requestNavigate', (s: MobileNavigationState) => requestNavigate(s, LIBRARY_ROOT)],
      ['replaceRootRoute', (s: MobileNavigationState) => replaceRootRoute(s, LIBRARY_ROOT)],
    ] as const) {
      const promptedTop = trigger(base)
      expect(promptedTop.routeStack).toEqual([DEFAULT_ROOT_ROUTE, dirtyQuickCapture, dirtyPreview])
      expect(promptedTop.discardPrompt).toEqual({
        routeId: dirtyPreview.id,
        routeLabel: dirtyPreview.label,
        reason: 'navigate',
        targetRoute: LIBRARY_ROOT,
      })

      // Confirming once pops ONLY dirtyPreview and advances discardPrompt to dirtyQuickCapture
      const afterFirstConfirm = confirmDiscardPrompt(promptedTop, `confirm-1-${label}`)
      expect(afterFirstConfirm.routeStack).toEqual([DEFAULT_ROOT_ROUTE, dirtyQuickCapture])
      expect(getActiveRoute(afterFirstConfirm)).toEqual(dirtyQuickCapture)
      expect(getActiveRoute(afterFirstConfirm).dirty).toBe(true)
      expect(afterFirstConfirm.discardPrompt).toEqual({
        routeId: dirtyQuickCapture.id,
        routeLabel: dirtyQuickCapture.label,
        reason: 'navigate',
        targetRoute: LIBRARY_ROOT,
      })

      // Cancelling second prompt preserves dirtyQuickCapture intact
      const cancelledSecond = cancelDiscardPrompt(afterFirstConfirm, `cancel-2-${label}`)
      expect(cancelledSecond.discardPrompt).toBeNull()
      expect(cancelledSecond.routeStack).toEqual([DEFAULT_ROOT_ROUTE, dirtyQuickCapture])
      expect(getActiveRoute(cancelledSecond).dirty).toBe(true)

      // Confirming second prompt lands on LIBRARY_ROOT
      const confirmedSecond = confirmDiscardPrompt(afterFirstConfirm, `confirm-2-${label}`)
      expect(confirmedSecond.discardPrompt).toBeNull()
      expect(confirmedSecond.routeStack).toEqual([LIBRARY_ROOT])
    }

    // Non-root navigation: [root, r1, dirtyMid, dirtyTop] -> r1 requires confirming both dirtyTop and dirtyMid
    const routeR1: MobileRouteEntry = {
      id: 'route-r1',
      kind: 'record-detail',
      label: '实验记录 R1',
      recordCode: 'ELN-2026-R1',
    }
    const dirtyMid: MobileRouteEntry = { ...CAPTURE_ROUTE, dirty: true }
    const dirtyTop: MobileRouteEntry = { ...PREVIEW_ROUTE, dirty: true }

    let deep = createInitialNavigationState(SESSION_A)
    deep = pushRoute(deep, routeR1)
    deep = pushRoute(deep, dirtyMid)
    deep = pushRoute(deep, dirtyTop)

    const navToR1 = requestNavigate(deep, routeR1)
    expect(navToR1.routeStack).toEqual([DEFAULT_ROOT_ROUTE, routeR1, dirtyMid, dirtyTop])
    expect(navToR1.discardPrompt).toEqual({
      routeId: dirtyTop.id,
      routeLabel: dirtyTop.label,
      reason: 'navigate',
      targetRoute: routeR1,
    })

    // First confirm pops dirtyTop ONLY and preserves dirtyMid with prompt advanced to dirtyMid
    const afterTopConfirm = confirmDiscardPrompt(navToR1, 'confirm-nonroot-1')
    expect(afterTopConfirm.routeStack).toEqual([DEFAULT_ROOT_ROUTE, routeR1, dirtyMid])
    expect(getActiveRoute(afterTopConfirm)).toEqual(dirtyMid)
    expect(getActiveRoute(afterTopConfirm).dirty).toBe(true)
    expect(afterTopConfirm.discardPrompt).toEqual({
      routeId: dirtyMid.id,
      routeLabel: dirtyMid.label,
      reason: 'navigate',
      targetRoute: routeR1,
    })

    const cancelMid = cancelDiscardPrompt(afterTopConfirm, 'cancel-nonroot-mid')
    expect(cancelMid.discardPrompt).toBeNull()
    expect(cancelMid.routeStack).toEqual([DEFAULT_ROOT_ROUTE, routeR1, dirtyMid])

    const afterMidConfirm = confirmDiscardPrompt(afterTopConfirm, 'confirm-nonroot-2')
    expect(afterMidConfirm.discardPrompt).toBeNull()
    expect(afterMidConfirm.routeStack).toEqual([DEFAULT_ROOT_ROUTE, routeR1])
  })

  test('2c: 32-layer stack rejects 33rd push while preserving dirty draft and bound pendingCaptureIntent at index 1', () => {
    const dirtyDraft: MobileRouteEntry = { ...CAPTURE_ROUTE, dirty: true }
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, dirtyDraft)
    state = startCaptureIntent(state, {
      intentId: 'intent-at-index-1',
      kind: 'camera-append',
      draftId: 'draft-001',
      routeId: dirtyDraft.id,
      startedAt: '2026-12-23T19:00:00Z',
    })

    for (let i = 2; i < MAX_ROUTE_STACK_DEPTH; i += 1) {
      state = pushRoute(state, {
        id: `filler-${i}`,
        kind: 'record-detail',
        label: `详情 ${i}`,
      })
    }
    expect(state.routeStack).toHaveLength(MAX_ROUTE_STACK_DEPTH)
    expect(state.routeStack[1]).toEqual(dirtyDraft)
    expect(state.pendingCaptureIntent?.intentId).toBe('intent-at-index-1')

    const rejected = pushRoute(state, {
      id: 'overflow-33',
      kind: 'record-detail',
      label: '超限第 33 层',
    })
    expect(rejected).toBe(state)
    expect(rejected.routeStack).toHaveLength(MAX_ROUTE_STACK_DEPTH)
    expect(rejected.routeStack[0]).toEqual(DEFAULT_ROOT_ROUTE)
    expect(rejected.routeStack[1]).toEqual(dirtyDraft)
    expect(rejected.routeStack[1]?.dirty).toBe(true)
    expect(rejected.pendingCaptureIntent).toEqual(state.pendingCaptureIntent)
    expect(getActiveRoute(rejected).id).toBe(`filler-${MAX_ROUTE_STACK_DEPTH - 1}`)
  })

  test('3a: startCaptureIntent rejects mismatched draftId on route with explicit draftId and accepts matching draftId', () => {
    const routeDraftA: MobileRouteEntry = {
      id: 'route-draft-a',
      kind: 'quick-capture',
      label: '草稿 A',
      draftId: 'draft-a',
      dirty: true,
    }
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, routeDraftA)

    const mismatched = startCaptureIntent(state, {
      intentId: 'intent-mismatch',
      kind: 'camera-append',
      draftId: 'draft-b',
      routeId: routeDraftA.id,
      startedAt: '2026-12-23T19:05:00Z',
    })
    expect(mismatched).toBe(state)
    expect(mismatched.pendingCaptureIntent).toBeNull()

    const matched = startCaptureIntent(state, {
      intentId: 'intent-match',
      kind: 'camera-append',
      draftId: 'draft-a',
      routeId: routeDraftA.id,
      startedAt: '2026-12-23T19:05:01Z',
    })
    expect(matched).not.toBe(state)
    expect(matched.pendingCaptureIntent).toEqual({
      intentId: 'intent-match',
      kind: 'camera-append',
      sessionKey: SESSION_A,
      draftId: 'draft-a',
      routeId: routeDraftA.id,
      startedAt: '2026-12-23T19:05:01Z',
      status: 'pending',
    })
  })

  test('3b: snapshot parse/restore and resolveCaptureIntent reject mismatched draftId between intent and bound route', () => {
    const mismatchedSnapshot = {
      format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
      sessionKey: SESSION_A,
      routeStack: [
        { id: 'root-workbench', kind: 'workbench', label: '工作台' },
        {
          id: 'route-draft-a',
          kind: 'quick-capture',
          label: '草稿 A',
          draftId: 'draft-a',
          dirty: true,
        },
      ],
      pendingCaptureIntent: {
        intentId: 'intent-bad-draft',
        kind: 'camera-append',
        sessionKey: SESSION_A,
        draftId: 'draft-b',
        routeId: 'route-draft-a',
        startedAt: '2026-12-23T19:06:00Z',
        status: 'pending',
      },
    }

    expect(parseLifecycleSnapshot(mismatchedSnapshot)).toEqual({
      ok: false,
      reason: 'corrupted',
    })

    const restored = restoreFromLifecycleSnapshot(SESSION_A, mismatchedSnapshot)
    expect(restored.effect).toEqual({ kind: 'rejected-snapshot', reason: 'corrupted' })
    expect(restored.state.routeStack).toEqual([DEFAULT_ROOT_ROUTE])
    expect(restored.state.pendingCaptureIntent).toBeNull()

    const settleAfterReject = resolveCaptureIntent(
      restored.state,
      'intent-bad-draft',
      SESSION_A,
      { status: 'completed', receiptCount: 1 },
    )
    expect(settleAfterReject.effect).toEqual({ accepted: false, reason: 'unknown_intent' })

    // Direct resolveCaptureIntent on a crafted state whose bound route draftId mismatches intent draftId
    const craftedMismatchState: MobileNavigationState = {
      ...createInitialNavigationState(SESSION_A),
      routeStack: [
        DEFAULT_ROOT_ROUTE,
        {
          id: 'route-draft-a',
          kind: 'quick-capture',
          label: '草稿 A',
          draftId: 'draft-a',
          dirty: true,
        },
      ],
      pendingCaptureIntent: {
        intentId: 'intent-crafted-mismatch',
        kind: 'camera-append',
        sessionKey: SESSION_A,
        draftId: 'draft-b',
        routeId: 'route-draft-a',
        startedAt: '2026-12-23T19:06:30Z',
        status: 'pending',
      },
    }
    const craftedRes = resolveCaptureIntent(
      craftedMismatchState,
      'intent-crafted-mismatch',
      SESSION_A,
      { status: 'completed', receiptCount: 1 },
    )
    expect(craftedRes.effect).toEqual({ accepted: false, reason: 'unknown_intent' })
    expect(craftedRes.state).toBe(craftedMismatchState)
  })

  test('3c: implicit cancellation on back pop, requestNavigate, replaceRootRoute, and confirmDiscardPrompt records settledIntentIds and blocks reuse/late callbacks', () => {
    const routeA: MobileRouteEntry = {
      id: 'route-a',
      kind: 'quick-capture',
      label: '草稿 A',
      draftId: 'draft-a',
      dirty: false,
    }
    const routeB: MobileRouteEntry = {
      id: 'route-b',
      kind: 'quick-capture',
      label: '草稿 B',
      draftId: 'draft-b',
      dirty: true,
    }

    const assertBlockedForRouteB = (afterCancel: MobileNavigationState, intentId: string) => {
      expect(afterCancel.pendingCaptureIntent).toBeNull()
      expect(afterCancel.settledIntentIds).toContain(intentId)

      const withB = pushRoute(afterCancel, routeB)
      expect(getActiveRoute(withB).id).toBe(routeB.id)

      // Route B cannot reuse the implicitly cancelled intentId
      const attemptedReuse = startCaptureIntent(withB, {
        intentId,
        kind: 'camera-append',
        draftId: 'draft-b',
        routeId: routeB.id,
        startedAt: '2026-12-23T19:10:00Z',
      })
      expect(attemptedReuse).toBe(withB)
      expect(attemptedReuse.pendingCaptureIntent).toBeNull()

      // Late native callback for cancelled intentId is rejected as duplicate (NOT claimed by B)
      const late = resolveCaptureIntent(withB, intentId, SESSION_A, {
        status: 'completed',
        receiptCount: 2,
      })
      expect(late.effect).toEqual({ accepted: false, reason: 'duplicate' })
      expect(late.state).toBe(withB)
    }

    // Path 1: Clean back pop (handleBackPress)
    let sBack = createInitialNavigationState(SESSION_A)
    sBack = pushRoute(sBack, routeA)
    sBack = startCaptureIntent(sBack, {
      intentId: 'intent-reuse',
      kind: 'camera-append',
      draftId: 'draft-a',
      routeId: routeA.id,
      startedAt: '2026-12-23T19:08:00Z',
    })
    const backPopped = handleBackPress(sBack, 'pop-clean-a')
    expect(backPopped.effect.kind).toBe('pop-route')
    assertBlockedForRouteB(backPopped.state, 'intent-reuse')

    // Path 2: Clean requestNavigate(LIBRARY_ROOT)
    let sNav = createInitialNavigationState(SESSION_A)
    sNav = pushRoute(sNav, routeA)
    sNav = startCaptureIntent(sNav, {
      intentId: 'intent-nav-cancel',
      kind: 'album-pick',
      draftId: 'draft-a',
      routeId: routeA.id,
      startedAt: '2026-12-23T19:08:10Z',
    })
    const navCleared = requestNavigate(sNav, LIBRARY_ROOT)
    expect(navCleared.routeStack).toEqual([LIBRARY_ROOT])
    assertBlockedForRouteB(navCleared, 'intent-nav-cancel')

    // Path 3: Clean replaceRootRoute(LIBRARY_ROOT)
    let sReplace = createInitialNavigationState(SESSION_A)
    sReplace = pushRoute(sReplace, routeA)
    sReplace = startCaptureIntent(sReplace, {
      intentId: 'intent-replace-cancel',
      kind: 'file-import',
      draftId: 'draft-a',
      routeId: routeA.id,
      startedAt: '2026-12-23T19:08:20Z',
    })
    const replaceCleared = replaceRootRoute(sReplace, LIBRARY_ROOT)
    expect(replaceCleared.routeStack).toEqual([LIBRARY_ROOT])
    assertBlockedForRouteB(replaceCleared, 'intent-replace-cancel')

    // Path 4: confirmDiscardPrompt (both back and navigate reasons)
    const dirtyA: MobileRouteEntry = { ...routeA, dirty: true }
    let sDiscardBack = createInitialNavigationState(SESSION_A)
    sDiscardBack = pushRoute(sDiscardBack, dirtyA)
    sDiscardBack = startCaptureIntent(sDiscardBack, {
      intentId: 'intent-discard-back-cancel',
      kind: 'camera-retake',
      draftId: 'draft-a',
      routeId: dirtyA.id,
      startedAt: '2026-12-23T19:08:30Z',
    })
    sDiscardBack = handleBackPress(sDiscardBack, 'open-discard-back').state
    const discardedBack = confirmDiscardPrompt(sDiscardBack, 'confirm-discard-back')
    assertBlockedForRouteB(discardedBack, 'intent-discard-back-cancel')

    let sDiscardNav = createInitialNavigationState(SESSION_A)
    sDiscardNav = pushRoute(sDiscardNav, dirtyA)
    sDiscardNav = startCaptureIntent(sDiscardNav, {
      intentId: 'intent-discard-nav-cancel',
      kind: 'camera-append',
      draftId: 'draft-a',
      routeId: dirtyA.id,
      startedAt: '2026-12-23T19:08:40Z',
    })
    sDiscardNav = requestNavigate(sDiscardNav, LIBRARY_ROOT)
    const discardedNav = confirmDiscardPrompt(sDiscardNav, 'confirm-discard-nav')
    assertBlockedForRouteB(discardedNav, 'intent-discard-nav-cancel')
  })

  test('4a & 4b: restoreRuntimeSnapshot rejects invalid/corrupted/cross-session without mutating live state, and strips already-settled intents from older snapshots', () => {
    const dirtyCapture: MobileRouteEntry = { ...CAPTURE_ROUTE, dirty: true }
    let state = createInitialNavigationState(SESSION_A)
    state = pushRoute(state, dirtyCapture)

    // Settle one intent first and record events so handledEventIds & settledIntentIds are populated
    state = startCaptureIntent(state, {
      intentId: 'intent-settled-earlier',
      kind: 'camera-append',
      draftId: 'draft-001',
      routeId: dirtyCapture.id,
      startedAt: '2026-12-23T19:10:00Z',
    })
    const pausedWithEarlier = pauseNavigation(state, '2026-12-23T19:11:00Z', 'evt-pause-earlier')
    expect(pausedWithEarlier.effect.kind).toBe('paused')
    if (pausedWithEarlier.effect.kind !== 'paused') return
    const olderPausedSnapshot = pausedWithEarlier.effect.snapshot

    state = resolveCaptureIntent(
      pausedWithEarlier.state,
      'intent-settled-earlier',
      SESSION_A,
      { status: 'completed', receiptCount: 2 },
    ).state
    state = resumeNavigation(state, 'evt-resume-after-settle').state

    // Start a live pending intent on the dirty draft
    const liveState = startCaptureIntent(state, {
      intentId: 'intent-live-active',
      kind: 'album-pick',
      draftId: 'draft-001',
      routeId: dirtyCapture.id,
      startedAt: '2026-12-23T19:12:00Z',
    })

    // 4a: {} / corrupted / cross-session snapshots are rejected with ZERO live state mutation
    const emptyReject = restoreRuntimeSnapshot(liveState, {})
    expect(emptyReject.effect).toEqual({ kind: 'rejected-snapshot', reason: 'invalid_format' })
    expect(emptyReject.state).toBe(liveState)

    const corruptedReject = restoreRuntimeSnapshot(liveState, {
      format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
      sessionKey: SESSION_A,
      routeStack: [],
      pendingCaptureIntent: null,
    })
    expect(corruptedReject.effect).toEqual({ kind: 'rejected-snapshot', reason: 'corrupted' })
    expect(corruptedReject.state).toBe(liveState)

    const crossSessionSnap = createLifecycleSnapshot(
      createInitialNavigationState(SESSION_B, LIBRARY_ROOT),
    )
    const crossReject = restoreRuntimeSnapshot(liveState, crossSessionSnap)
    expect(crossReject.effect).toEqual({ kind: 'rejected-snapshot', reason: 'session_mismatch' })
    expect(crossReject.state).toBe(liveState)

    expect(liveState.routeStack).toEqual([DEFAULT_ROOT_ROUTE, dirtyCapture])
    expect(liveState.pendingCaptureIntent?.intentId).toBe('intent-live-active')
    expect(liveState.handledEventIds).toEqual(['evt-pause-earlier', 'evt-resume-after-settle'])
    expect(liveState.settledIntentIds).toEqual(['intent-settled-earlier'])

    // 4b: Restoring older valid paused snapshot when live screen is dirty is REJECTED (active_state_protected),
    // keeping dirty draft & settledIntentIds intact; on a clean stack it restores routes while stripping settled intents.
    const rejectedWhileDirty = restoreRuntimeSnapshot(state, olderPausedSnapshot)
    expect(rejectedWhileDirty.effect).toEqual({
      kind: 'rejected-snapshot',
      reason: 'active_state_protected',
    })
    expect(rejectedWhileDirty.state).toBe(state)

    const cleanAfterSettle = setRouteDirty(state, dirtyCapture.id, false)
    const restoredOld = restoreRuntimeSnapshot(cleanAfterSettle, olderPausedSnapshot)
    expect(restoredOld.effect).toEqual({
      kind: 'restored-snapshot',
      routeCount: 2,
      restoredIntent: null,
    })
    expect(restoredOld.state.pendingCaptureIntent).toBeNull()
    expect(restoredOld.state.recoveredFromLifecycle).toBe(false)
    expect(restoredOld.state.handledEventIds).toEqual([
      'evt-pause-earlier',
      'evt-resume-after-settle',
    ])
    expect(restoredOld.state.settledIntentIds).toEqual(['intent-settled-earlier'])

    // Subsequent callback for already-settled intent returns duplicate
    const replaySettled = resolveCaptureIntent(
      restoredOld.state,
      'intent-settled-earlier',
      SESSION_A,
      { status: 'completed', receiptCount: 2 },
    )
    expect(replaySettled.effect).toEqual({ accepted: false, reason: 'duplicate' })
    expect(replaySettled.state).toBe(restoredOld.state)
  })

  test('REQ-N08-02 & P1-1: restoreRuntimeSnapshot rejects replacing active dirty/pending state without cancelling live intent, and still blocks cross-draft hijack', () => {
    const routeA: MobileRouteEntry = {
      id: 'route-a',
      kind: 'quick-capture',
      label: '草稿 A',
      draftId: 'draft-a',
      dirty: true,
    }
    const rootPaused = pauseNavigation(
      createInitialNavigationState(SESSION_A),
      '2026-12-24T00:00:00Z',
      'p-root',
    )
    expect(rootPaused.effect.kind).toBe('paused')
    if (rootPaused.effect.kind !== 'paused') return
    const oldRootSnapshot = rootPaused.effect.snapshot

    let live = resumeNavigation(rootPaused.state, 'r-root').state
    live = pushRoute(live, routeA)
    live = startCaptureIntent(live, {
      intentId: 'int-hijack-1',
      kind: 'camera-append',
      draftId: 'draft-a',
      routeId: routeA.id,
      startedAt: '2026-12-23T19:50:00Z',
    })

    // Probe 1: restoring valid older root snapshot is REJECTED without dropping dirty routeA or cancelling int-hijack-1
    const rejectedOldRoot = restoreRuntimeSnapshot(live, oldRootSnapshot)
    expect(rejectedOldRoot.effect).toEqual({
      kind: 'rejected-snapshot',
      reason: 'active_state_protected',
    })
    expect(rejectedOldRoot.state).toBe(live)
    expect(rejectedOldRoot.state.routeStack).toEqual([DEFAULT_ROOT_ROUTE, routeA])
    expect(rejectedOldRoot.state.pendingCaptureIntent?.intentId).toBe('int-hijack-1')

    // Cross-draft hijack snapshot reusing active intentId on route-b is also REJECTED without cancelling route-a's intent
    const hijackSnapshot = {
      format: MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
      sessionKey: SESSION_A,
      routeStack: [
        { id: 'root-workbench', kind: 'workbench', label: '工作台' },
        {
          id: 'route-b',
          kind: 'quick-capture',
          label: '草稿 B',
          draftId: 'draft-b',
          dirty: true,
        },
      ],
      pendingCaptureIntent: {
        intentId: 'int-hijack-1',
        kind: 'camera-append',
        sessionKey: SESSION_A,
        draftId: 'draft-b',
        routeId: 'route-b',
        startedAt: '2026-12-23T19:51:00Z',
        status: 'pending',
      },
    }

    const rejectedHijack = restoreRuntimeSnapshot(live, hijackSnapshot)
    expect(rejectedHijack.effect).toEqual({
      kind: 'rejected-snapshot',
      reason: 'active_state_protected',
    })
    expect(rejectedHijack.state).toBe(live)

    // Because rejection is NOT treated as user cancellation, route-a's live intent still settles cleanly!
    const settledLive = resolveCaptureIntent(rejectedHijack.state, 'int-hijack-1', SESSION_A, {
      status: 'completed',
      receiptCount: 2,
    })
    expect(settledLive.effect.accepted).toBe(true)
    if (settledLive.effect.accepted) {
      expect(settledLive.effect.intent.routeId).toBe('route-a')
      expect(settledLive.effect.intent.draftId).toBe('draft-a')
    }

    // Even after route-a becomes clean, replaying hijackSnapshot strips int-hijack-1 because it is settled!
    const cleanState = setRouteDirty(settledLive.state, routeA.id, false)
    const afterCleanRestore = restoreRuntimeSnapshot(cleanState, hijackSnapshot)
    expect(afterCleanRestore.effect).toEqual({
      kind: 'restored-snapshot',
      routeCount: 2,
      restoredIntent: null,
    })
    expect(afterCleanRestore.state.pendingCaptureIntent).toBeNull()
    expect(
      resolveCaptureIntent(afterCleanRestore.state, 'int-hijack-1', SESSION_A, {
        status: 'completed',
        receiptCount: 2,
      }).effect,
    ).toEqual({ accepted: false, reason: 'duplicate' })
  })
})
