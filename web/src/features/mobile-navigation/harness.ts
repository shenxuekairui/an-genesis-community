import { createElement, StrictMode, useEffect, useState, type CSSProperties } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type {
  BackHandlingEffect,
  CaptureIntentOutcome,
  CaptureIntentResolutionEffect,
  LifecycleEffect,
  MobileNavigationState,
  MobileRouteEntry,
  NavigationSnapshotStore,
  SafeAreaInsets,
} from './types.ts'
import { createInitialNavigationState } from './navigation-state.ts'
import {
  MobileNavigationShell,
  type MobileNavigationHandle,
  type MobileNavigationRenderContext,
} from './MobileNavigationShell.tsx'
import styles from './mobile-navigation.module.css'

export type MobileNavigationHarnessEventLog = {
  backEffects: BackHandlingEffect[]
  rootExits: MobileRouteEntry[]
  overlaysClosed: string[]
  routesPopped: Array<{ popped: MobileRouteEntry; nextActive: MobileRouteEntry }>
  discardsConfirmed: MobileRouteEntry[]
  lifecycleEffects: LifecycleEffect[]
  captureIntentsResolved: Array<Extract<CaptureIntentResolutionEffect, { accepted: true }>>
  captureIntentsCancelled: string[]
}

export type MountMobileNavigationHarnessOptions = {
  sessionKey?: string | undefined
  initialRoot?: MobileRouteEntry | undefined
  initialSnapshot?: unknown | undefined
  snapshotStore?: NavigationSnapshotStore | undefined
  clearSnapshotOnSessionChange?: boolean | undefined
  safeAreaInsets?: Partial<SafeAreaInsets> | undefined
  keyboardInsetOverride?: number | undefined
  busy?: boolean | undefined
  showTopBar?: boolean | undefined
}

export type MobileNavigationHarnessController = {
  log: MobileNavigationHarnessEventLog
  dispatchBack: (eventId?: string) => BackHandlingEffect
  dispatchPause: (pausedAt?: string, eventId?: string) => LifecycleEffect
  dispatchResume: (eventId?: string) => LifecycleEffect
  requestNavigate: (entry: MobileRouteEntry) => void
  restoreSnapshot: (rawSnapshot: unknown) => LifecycleEffect
  recreateWithSession: (nextSessionKey?: string) => void
  resolveCaptureIntent: (
    intentId: string,
    sessionKey: string,
    outcome: CaptureIntentOutcome,
  ) => CaptureIntentResolutionEffect
  setSafeAreaInsets: (insets: Partial<SafeAreaInsets>) => void
  setKeyboardOpen: (open: boolean) => void
  switchSession: (nextSessionKey: string) => void
  getState: () => MobileNavigationState
  unmount: () => void
}

type HarnessPatch = {
  sessionKey?: string | undefined
  safeAreaInsets?: Partial<SafeAreaInsets> | undefined
}

function createInMemorySnapshotStore(initialSnapshot?: unknown): NavigationSnapshotStore {
  let stored: unknown = initialSnapshot
  return {
    save(snapshot) {
      stored = snapshot
    },
    load() {
      return stored
    },
    clear() {
      stored = undefined
    },
  }
}

const cardStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
  padding: '12px',
  border: '1px solid var(--eln-border, #d7e3de)',
  borderRadius: '12px',
  background: 'var(--eln-surface-card, #ffffff)',
  minInlineSize: 0,
  maxInlineSize: '100%',
}

const buttonGroupStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '8px',
  minInlineSize: 0,
}

const stateListStyle: CSSProperties = {
  margin: 0,
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(140px, 100%), 1fr))',
  gap: '8px',
  fontSize: '14px',
  minInlineSize: 0,
  maxInlineSize: '100%',
}

const stateCellStyle: CSSProperties = {
  minInlineSize: 0,
  overflowWrap: 'anywhere',
}

const stateValueStyle: CSSProperties = {
  margin: 0,
  minInlineSize: 0,
  overflowWrap: 'anywhere',
}

const inputStyle: CSSProperties = {
  inlineSize: '100%',
  padding: '10px 12px',
  border: '1px solid #5c746e',
  borderRadius: '8px',
  font: 'inherit',
}

// Dev / Playwright mount harness strictly inside web/src/features/mobile-navigation/.
// Uses an in-memory NavigationSnapshotStore with zero network, storage, or native plugin calls.
export function mountMobileNavigationHarness(
  container: HTMLElement,
  options: MountMobileNavigationHarnessOptions = {},
): MobileNavigationHarnessController {
  const log: MobileNavigationHarnessEventLog = {
    backEffects: [],
    rootExits: [],
    overlaysClosed: [],
    routesPopped: [],
    discardsConfirmed: [],
    lifecycleEffects: [],
    captureIntentsResolved: [],
    captureIntentsCancelled: [],
  }

  const snapshotStore: NavigationSnapshotStore =
    options.snapshotStore ?? createInMemorySnapshotStore(options.initialSnapshot)

  let currentSessionKey = options.sessionKey ?? 'session-account-a'
  let currentSafeAreaInsets: Partial<SafeAreaInsets> | undefined = options.safeAreaInsets
  let activeHandle: MobileNavigationHandle | null = null
  let latestState: MobileNavigationState = createInitialNavigationState(
    currentSessionKey,
    options.initialRoot,
  )
  let applyPatch: ((patch: HarnessPatch) => void) | null = null
  const queuedPatches: HarnessPatch[] = []
  let routeSeq = 1
  let intentSeq = 1
  let root: Root | null = null

  function Harness({
    initialSessionKey,
    initialInsets,
    passInitialSnapshot,
  }: {
    initialSessionKey: string
    initialInsets: Partial<SafeAreaInsets> | undefined
    passInitialSnapshot: boolean
  }) {
    const [sessionKey, setSessionKey] = useState<string>(initialSessionKey)
    const [safeAreaInsets, setSafeAreaInsetsState] = useState<
      Partial<SafeAreaInsets> | undefined
    >(initialInsets)
    const [draftInput, setDraftInput] = useState<string>('')
    const [statusText, setStatusText] = useState<string>('ready')

    useEffect(() => {
      const handler = (patch: HarnessPatch) => {
        if (patch.sessionKey !== undefined) {
          setSessionKey(patch.sessionKey)
          setDraftInput('')
          setStatusText(`session:${patch.sessionKey}`)
        }
        if (patch.safeAreaInsets !== undefined) {
          setSafeAreaInsetsState(patch.safeAreaInsets)
        }
      }
      applyPatch = handler
      while (queuedPatches.length > 0) {
        const next = queuedPatches.shift()
        if (next) handler(next)
      }
      return () => {
        if (applyPatch === handler) {
          applyPatch = null
        }
      }
    }, [])

    return createElement(
      'div',
      { lang: 'zh-CN' },
      createElement(
        MobileNavigationShell,
        {
          sessionKey,
          initialRoot: options.initialRoot,
          ...(passInitialSnapshot && options.initialSnapshot !== undefined
            ? { initialSnapshot: options.initialSnapshot }
            : {}),
          snapshotStore,
          clearSnapshotOnSessionChange: options.clearSnapshotOnSessionChange,
          safeAreaInsets,
          keyboardInsetOverride: options.keyboardInsetOverride,
          busy: options.busy,
          showTopBar: options.showTopBar,
          controllerRef: (instance) => {
            activeHandle = instance
            if (instance !== null) {
              latestState = instance.getState()
            }
          },
          onBackEffect: (effect) => {
            log.backEffects.push(effect)
            setStatusText(`back:${effect.kind}`)
          },
          onRootExit: (rootRoute) => {
            log.rootExits.push(rootRoute)
            setStatusText(`root-exit:${rootRoute.id}`)
          },
          onOverlayClosed: (overlayId) => {
            log.overlaysClosed.push(overlayId)
            setStatusText(`overlay-closed:${overlayId}`)
          },
          onRoutePopped: (popped, nextActive) => {
            log.routesPopped.push({ popped, nextActive })
            setStatusText(`popped:${popped.id}->${nextActive.id}`)
          },
          onDiscardConfirmed: (route) => {
            log.discardsConfirmed.push(route)
            setStatusText(`discarded:${route.id}`)
          },
          onLifecycleEffect: (effect) => {
            log.lifecycleEffects.push(effect)
            setStatusText(`lifecycle:${effect.kind}`)
          },
          onCaptureIntentResolved: (effect) => {
            log.captureIntentsResolved.push(effect)
            setStatusText(`intent-resolved:${effect.intent.intentId}:${effect.outcome.status}`)
          },
          onCaptureIntentCancelled: (intentId) => {
            log.captureIntentsCancelled.push(intentId)
            setStatusText(`intent-cancelled:${intentId}`)
          },
          onStateChange: (nextState) => {
            latestState = nextState
          },
          children: ({ state, activeRoute, handle }: MobileNavigationRenderContext) =>
            createElement(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '12px',
                minInlineSize: 0,
                maxInlineSize: '100%',
              },
            },
            createElement(
              'section',
              { style: cardStyle, 'aria-label': '导航状态概览' },
              createElement(
                'dl',
                { style: stateListStyle },
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '会话'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-session-key' },
                    state.sessionKey,
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '当前路由 ID'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-active-route-id' },
                    activeRoute.id,
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '当前路由类型'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-active-route-kind' },
                    activeRoute.kind,
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '当前路由标题'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-active-route-label' },
                    activeRoute.label,
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '未保存状态'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-active-route-dirty' },
                    activeRoute.dirty === true ? 'dirty' : 'clean',
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '路由深度'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-stack-length' },
                    String(state.routeStack.length),
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '浮层数量'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-overlay-count' },
                    String(state.overlays.length),
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '键盘状态'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-keyboard-open' },
                    state.keyboardOpen ? 'open' : 'closed',
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '生命周期阶段'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-lifecycle-phase' },
                    state.lifecyclePhase,
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '待回收采集意图'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-pending-intent' },
                    state.pendingCaptureIntent
                      ? `${state.pendingCaptureIntent.intentId}:${state.pendingCaptureIntent.kind}`
                      : 'none',
                  ),
                ),
                createElement(
                  'div',
                  { style: stateCellStyle },
                  createElement('dt', null, '生命周期恢复标记'),
                  createElement(
                    'dd',
                    { style: stateValueStyle, 'data-testid': 'harness-recovered-flag' },
                    state.recoveredFromLifecycle ? 'true' : 'false',
                  ),
                ),
              ),
            ),

            state.routeStack.length > 1
              ? createElement(
                  'section',
                  { style: cardStyle, 'aria-label': '子页编辑区' },
                  createElement(
                    'label',
                    { htmlFor: 'harness-subpage-input' },
                    '子页草稿内容',
                  ),
                  createElement('input', {
                    id: 'harness-subpage-input',
                    type: 'text',
                    style: inputStyle,
                    'data-testid': 'harness-subpage-input',
                    placeholder: '输入实验草稿以验证键盘与返回保护',
                    value: draftInput,
                    onChange: (event) => {
                      const nextVal = (event.target as HTMLInputElement).value
                      setDraftInput(nextVal)
                      handle.setRouteDirty(activeRoute.id, nextVal.length > 0)
                    },
                  }),
                )
              : null,

            createElement(
              'section',
              { style: cardStyle, 'aria-label': '测试操作面板' },
              createElement(
                'div',
                { style: buttonGroupStyle },
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: styles.primaryBtn,
                    onClick: () => {
                      const seq = routeSeq
                      routeSeq += 1
                      handle.pushRoute({
                        id: `quick-capture-${seq}`,
                        kind: 'quick-capture',
                        label: '快速记录',
                        draftId: `draft-quick-${seq}`,
                        dirty: true,
                      })
                    },
                  },
                  '进入快记子页（未保存）',
                ),
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: styles.secondaryBtn,
                    onClick: () => {
                      const seq = routeSeq
                      routeSeq += 1
                      handle.pushRoute({
                        id: `record-detail-${seq}`,
                        kind: 'record-detail',
                        label: '记录详情',
                        recordCode: `EXP-2026-${seq}`,
                        dirty: false,
                      })
                    },
                  },
                  '进入详情子页（干净）',
                ),
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: styles.secondaryBtn,
                    onClick: () => {
                      handle.openOverlay({ id: 'overlay-1', label: '弹层 1' })
                    },
                  },
                  '打开弹层 1',
                ),
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: styles.secondaryBtn,
                    onClick: () => {
                      handle.openOverlay({ id: 'overlay-2', label: '弹层 2' })
                    },
                  },
                  '打开弹层 2',
                ),
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: styles.secondaryBtn,
                    onClick: () => {
                      handle.setRouteDirty(activeRoute.id, true)
                    },
                  },
                  '标记未保存',
                ),
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: styles.secondaryBtn,
                    onClick: () => {
                      handle.setRouteDirty(activeRoute.id, false)
                    },
                  },
                  '标记干净',
                ),
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: styles.primaryBtn,
                    onClick: () => {
                      const seq = intentSeq
                      intentSeq += 1
                      handle.startCaptureIntent({
                        intentId: `intent-cam-${seq}`,
                        kind: 'camera-append',
                        draftId: activeRoute.draftId ?? `draft-cam-${seq}`,
                        routeId: activeRoute.id,
                        startedAt: '2026-12-23T18:30:00Z',
                      })
                    },
                  },
                  '发起连拍意图',
                ),
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: styles.secondaryBtn,
                    onClick: () => {
                      handle.handleBack()
                    },
                  },
                  '触发 UI 返回',
                ),
              ),
              createElement(
                'output',
                {
                  style: { minInlineSize: 0, overflowWrap: 'anywhere' },
                  'data-testid': 'mobile-nav-harness-status',
                },
                statusText,
              ),
            ),

            state.overlays.length > 0
              ? createElement(
                  'div',
                  {
                    className: styles.overlayBackdrop,
                    'data-testid': 'harness-overlay-backdrop',
                  },
                  ...state.overlays.map((overlay, index) => {
                    const isTop = index === state.overlays.length - 1
                    return createElement(
                      'div',
                      {
                        key: overlay.id,
                        className: styles.overlaySheet,
                        role: 'dialog',
                        'aria-label': overlay.label,
                        'data-testid': `harness-overlay-${overlay.id}`,
                        style: isTop ? undefined : { display: 'none' },
                      },
                      createElement('h2', { style: { margin: 0, fontSize: '18px' } }, overlay.label),
                      createElement(
                        'p',
                        { style: { margin: 0, fontSize: '14px' } },
                        `当前处于第 ${index + 1} 层浮层（共 ${state.overlays.length} 层）。`,
                      ),
                      createElement(
                        'button',
                        {
                          type: 'button',
                          className: styles.secondaryBtn,
                          onClick: () => {
                            handle.closeOverlay(overlay.id)
                          },
                        },
                        `关闭${overlay.label}`,
                      ),
                    )
                  }),
                )
              : null,
          ),
        }),
    )
  }

  const mountRoot = (passInitialSnapshot: boolean) => {
    root = createRoot(container)
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(Harness, {
          initialSessionKey: currentSessionKey,
          initialInsets: currentSafeAreaInsets,
          passInitialSnapshot,
        }),
      ),
    )
  }

  mountRoot(options.snapshotStore === undefined && options.initialSnapshot !== undefined)

  const requireHandle = (): MobileNavigationHandle => {
    if (activeHandle === null) {
      throw new Error('MOBILE_NAV_HARNESS_NOT_MOUNTED')
    }
    return activeHandle
  }

  return {
    log,
    dispatchBack: (eventId) => requireHandle().handleBack(eventId),
    dispatchPause: (pausedAt, eventId) => requireHandle().pause(pausedAt, eventId),
    dispatchResume: (eventId) => requireHandle().resume(eventId),
    requestNavigate: (entry) => requireHandle().requestNavigate(entry),
    restoreSnapshot: (rawSnapshot) => requireHandle().restoreSnapshot(rawSnapshot),
    recreateWithSession: (nextSessionKey) => {
      if (nextSessionKey !== undefined) {
        currentSessionKey = nextSessionKey
      }
      if (root !== null) {
        root.unmount()
        root = null
      }
      activeHandle = null
      applyPatch = null
      mountRoot(false)
    },
    resolveCaptureIntent: (intentId, sessionKey, outcome) =>
      requireHandle().resolveCaptureIntent(intentId, sessionKey, outcome),
    setSafeAreaInsets: (insets) => {
      currentSafeAreaInsets = { ...insets }
      const patch: HarnessPatch = { safeAreaInsets: currentSafeAreaInsets }
      if (applyPatch !== null) {
        applyPatch(patch)
      } else {
        queuedPatches.push(patch)
      }
    },
    setKeyboardOpen: (open) => {
      requireHandle().setKeyboardOpen(open)
    },
    switchSession: (nextSessionKey) => {
      currentSessionKey = nextSessionKey
      const patch: HarnessPatch = { sessionKey: nextSessionKey }
      if (applyPatch !== null) {
        applyPatch(patch)
      } else {
        queuedPatches.push(patch)
      }
    },
    getState: () => (activeHandle !== null ? activeHandle.getState() : latestState),
    unmount: () => {
      if (root !== null) {
        root.unmount()
        root = null
      }
      activeHandle = null
      applyPatch = null
    },
  }
}
