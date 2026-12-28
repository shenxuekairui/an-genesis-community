// @vitest-environment jsdom
import { createRef, StrictMode, useLayoutEffect, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type {
  BackHandlingEffect,
  CaptureIntentResolutionEffect,
  LifecycleEffect,
  MobileNavigationState,
  MobileRouteEntry,
  NavigationSnapshotStore,
} from './types.ts'
import * as MobileNavigationBarrel from './index.ts'
import {
  MobileNavigationShell,
  type MobileNavigationHandle,
} from './MobileNavigationShell.tsx'
import { mountMobileNavigationHarness } from './harness.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function createMemorySnapshotStore(initial?: unknown): {
  store: NavigationSnapshotStore
  saveSpy: ReturnType<typeof vi.fn>
  loadSpy: ReturnType<typeof vi.fn>
  clearSpy: ReturnType<typeof vi.fn>
  peek: () => unknown
} {
  let value: unknown = initial
  const saveSpy = vi.fn((snapshot: unknown) => {
    value = snapshot
  })
  const loadSpy = vi.fn(() => value)
  const clearSpy = vi.fn(() => {
    value = undefined
  })
  return {
    store: {
      save: saveSpy,
      load: loadSpy,
      clear: clearSpy,
    },
    saveSpy,
    loadSpy,
    clearSpy,
    peek: () => value,
  }
}

describe('MobileNavigationShell', () => {
  test('enforces strict single-layer back cascade from keyboard -> overlays -> dirty discard dialog -> pop -> root exit', async () => {
    const user = userEvent.setup()
    const controllerRef = createRef<MobileNavigationHandle>()
    const onBackEffect = vi.fn<(effect: BackHandlingEffect) => void>()
    const onOverlayClosed = vi.fn<(overlayId: string) => void>()
    const onRoutePopped = vi.fn<(popped: MobileRouteEntry, nextActive: MobileRouteEntry) => void>()
    const onDiscardConfirmed = vi.fn<(route: MobileRouteEntry) => void>()
    const onRootExit = vi.fn<(root: MobileRouteEntry) => void>()

    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-alpha"
          controllerRef={controllerRef}
          onBackEffect={onBackEffect}
          onOverlayClosed={onOverlayClosed}
          onRoutePopped={onRoutePopped}
          onDiscardConfirmed={onDiscardConfirmed}
          onRootExit={onRootExit}
        >
          {({ state, activeRoute }) => (
            <div>
              <span data-testid="active-route-id">{activeRoute.id}</span>
              {activeRoute.id === 'quick-1' ? (
                <input
                  type="text"
                  aria-label="实验草稿输入"
                  data-testid="draft-input"
                  defaultValue="未保存内容"
                />
              ) : null}
              {state.overlays.map((overlay) => (
                <div key={overlay.id} data-testid={`overlay-${overlay.id}`}>
                  {overlay.label}
                </div>
              ))}
            </div>
          )}
        </MobileNavigationShell>
      </StrictMode>,
    )

    const handle = controllerRef.current
    expect(handle).not.toBeNull()
    if (!handle) return

    // Root starts clean without Back button
    expect(screen.queryByRole('button', { name: '返回上一层' })).toBeNull()
    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('工作台')

    // Push dirty subpage + open two stacked overlays
    act(() => {
      handle.pushRoute({
        id: 'quick-1',
        kind: 'quick-capture',
        label: '快速记录',
        draftId: 'draft-1',
        dirty: true,
      })
      handle.openOverlay({ id: 'overlay-1', label: '弹层 1' })
      handle.openOverlay({ id: 'overlay-2', label: '弹层 2' })
    })

    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('快速记录')
    expect(screen.getByTestId('mobile-nav-dirty-badge').textContent).toBe('未保存')
    expect(screen.getByTestId('mobile-nav-stack-depth').textContent).toBe('第 2 层')
    expect(screen.getByRole('button', { name: '返回上一层' })).toBeTruthy()
    expect(screen.getByTestId('overlay-overlay-1')).toBeTruthy()
    expect(screen.getByTestId('overlay-overlay-2')).toBeTruthy()

    // Focus editable input -> sets keyboardOpen true
    const input = screen.getByTestId('draft-input') as HTMLInputElement
    act(() => {
      input.focus()
    })
    expect(document.activeElement).toBe(input)
    expect(handle.getState().keyboardOpen).toBe(true)

    // Back #1: blurs input ONLY; overlays & subpage remain untouched
    let eff1: BackHandlingEffect | undefined
    act(() => {
      eff1 = handle.handleBack('ev-1')
    })
    expect(eff1).toEqual({ kind: 'dismiss-keyboard' })
    expect(document.activeElement).not.toBe(input)
    expect(handle.getState().keyboardOpen).toBe(false)
    expect(handle.getState().overlays.map((o) => o.id)).toEqual(['overlay-1', 'overlay-2'])
    expect(handle.getState().routeStack.length).toBe(2)
    expect(handle.getState().discardPrompt).toBeNull()
    expect(screen.getByTestId('mobile-nav-live-status').textContent).toBe('已收起输入键盘。')

    // Back #2: closes overlay-2 ONLY; overlay-1 stays open
    let eff2: BackHandlingEffect | undefined
    act(() => {
      eff2 = handle.handleBack('ev-2')
    })
    expect(eff2).toEqual({ kind: 'close-overlay', overlayId: 'overlay-2', blocked: false })
    expect(onOverlayClosed).toHaveBeenCalledTimes(1)
    expect(onOverlayClosed).toHaveBeenLastCalledWith('overlay-2')
    expect(screen.queryByTestId('overlay-overlay-2')).toBeNull()
    expect(screen.getByTestId('overlay-overlay-1')).toBeTruthy()
    expect(handle.getState().routeStack.length).toBe(2)

    // Back #3: closes overlay-1 ONLY; dirty subpage stays active
    let eff3: BackHandlingEffect | undefined
    act(() => {
      eff3 = handle.handleBack('ev-3')
    })
    expect(eff3).toEqual({ kind: 'close-overlay', overlayId: 'overlay-1', blocked: false })
    expect(onOverlayClosed).toHaveBeenCalledTimes(2)
    expect(onOverlayClosed).toHaveBeenLastCalledWith('overlay-1')
    expect(screen.queryByTestId('overlay-overlay-1')).toBeNull()
    expect(handle.getState().routeStack.length).toBe(2)
    expect(handle.getState().discardPrompt).toBeNull()

    // Back #4: dirty subpage opens DiscardConfirmDialog ONLY (does NOT pop)
    let eff4: BackHandlingEffect | undefined
    act(() => {
      eff4 = handle.handleBack('ev-4')
    })
    expect(eff4).toEqual({
      kind: 'open-discard-prompt',
      routeId: 'quick-1',
      routeLabel: '快速记录',
    })
    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()
    expect(handle.getState().routeStack.length).toBe(2)
    expect(onRoutePopped).not.toHaveBeenCalled()

    // Back #5: closes DiscardConfirmDialog preserving dirty subpage
    let eff5: BackHandlingEffect | undefined
    act(() => {
      eff5 = handle.handleBack('ev-5')
    })
    expect(eff5).toEqual({
      kind: 'close-discard-prompt',
      routeId: 'quick-1',
      blocked: false,
    })
    expect(screen.queryByRole('heading', { name: '离开前确认未保存内容' })).toBeNull()
    expect(handle.getState().routeStack.length).toBe(2)
    expect(handle.getState().routeStack[1]?.dirty).toBe(true)

    // Trigger back via TopBar button -> opens discard dialog -> confirm discard pops subpage
    await user.click(screen.getByRole('button', { name: '返回上一层' }))
    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '放弃并离开' }))

    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1)
    expect(onDiscardConfirmed.mock.calls[0]?.[0]?.id).toBe('quick-1')
    expect(onRoutePopped).toHaveBeenCalledTimes(1)
    expect(onRoutePopped.mock.calls[0]?.[0]?.id).toBe('quick-1')
    expect(onRoutePopped.mock.calls[0]?.[1]?.id).toBe('root-workbench')
    expect(handle.getState().routeStack.length).toBe(1)
    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('工作台')
    expect(screen.queryByRole('button', { name: '返回上一层' })).toBeNull()
    expect(onRootExit).not.toHaveBeenCalled()

    // Back #6: clean root with no keyboard/overlay/prompt -> fires onRootExit once
    let eff6: BackHandlingEffect | undefined
    act(() => {
      eff6 = handle.handleBack('ev-6')
    })
    expect(eff6?.kind).toBe('exit-root')
    expect(onRootExit).toHaveBeenCalledTimes(1)
    expect(onRootExit.mock.calls[0]?.[0]?.id).toBe('root-workbench')
  })

  test('deduplicates same-tick handleBack, pause, resume, and resolveCaptureIntent synchronously', () => {
    const ref = createRef<MobileNavigationHandle>()
    const memory = createMemorySnapshotStore()
    const onBackEffect = vi.fn<(effect: BackHandlingEffect) => void>()
    const onRoutePopped = vi.fn()
    const onLifecycleEffect = vi.fn<(effect: LifecycleEffect) => void>()
    const onCaptureIntentResolved = vi.fn<
      (effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void
    >()

    render(
      <StrictMode>
        <MobileNavigationShell
          ref={ref}
          sessionKey="acct-dedup"
          snapshotStore={memory.store}
          onBackEffect={onBackEffect}
          onRoutePopped={onRoutePopped}
          onLifecycleEffect={onLifecycleEffect}
          onCaptureIntentResolved={onCaptureIntentResolved}
        >
          <div>dedup body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    const handle = ref.current
    expect(handle).not.toBeNull()
    if (!handle) return

    // Push two clean subpages and start a pending capture intent
    act(() => {
      handle.pushRoute({ id: 'sub-1', kind: 'record-detail', label: '子页 1' })
      handle.pushRoute({ id: 'sub-2', kind: 'record-detail', label: '子页 2' })
      const started = handle.startCaptureIntent({
        intentId: 'int-1',
        kind: 'camera-append',
        draftId: 'draft-dedup',
        routeId: 'sub-1',
        startedAt: '2026-12-23T18:00:00Z',
      })
      expect(started).toBe(true)
    })

    // Same-tick duplicate handleBack('ev-dup') -> pops sub-2 ONLY ONCE
    let b1: BackHandlingEffect | undefined
    let b2: BackHandlingEffect | undefined
    act(() => {
      b1 = handle.handleBack('ev-dup')
      b2 = handle.handleBack('ev-dup')
    })
    expect(b1?.kind).toBe('pop-route')
    expect(b2).toEqual({ kind: 'ignored-duplicate', eventId: 'ev-dup' })
    expect(handle.getState().routeStack.map((r) => r.id)).toEqual(['root-workbench', 'sub-1'])
    expect(onBackEffect).toHaveBeenCalledTimes(1)
    expect(onRoutePopped).toHaveBeenCalledTimes(1)

    // Same-tick duplicate pause('...', 'p-1') -> saves & notifies ONLY ONCE
    let p1: LifecycleEffect | undefined
    let p2: LifecycleEffect | undefined
    act(() => {
      p1 = handle.pause('2026-12-23T18:05:00Z', 'p-1')
      p2 = handle.pause('2026-12-23T18:05:00Z', 'p-1')
    })
    expect(p1?.kind).toBe('paused')
    expect(p2).toEqual({ kind: 'ignored-duplicate', eventId: 'p-1' })
    expect(memory.saveSpy).toHaveBeenCalledTimes(1)
    expect(onLifecycleEffect).toHaveBeenCalledTimes(1)

    // Same-tick duplicate resume('r-1') -> notifies ONLY ONCE
    let r1: LifecycleEffect | undefined
    let r2: LifecycleEffect | undefined
    act(() => {
      r1 = handle.resume('r-1')
      r2 = handle.resume('r-1')
    })
    expect(r1?.kind).toBe('resumed')
    expect(r2).toEqual({ kind: 'ignored-duplicate', eventId: 'r-1' })
    expect(onLifecycleEffect).toHaveBeenCalledTimes(2)

    // Same-tick duplicate resolveCaptureIntent('int-1', ...) -> accepted ONLY ONCE
    let c1: CaptureIntentResolutionEffect | undefined
    let c2: CaptureIntentResolutionEffect | undefined
    let cStale: CaptureIntentResolutionEffect | undefined
    act(() => {
      cStale = handle.resolveCaptureIntent('int-1', 'acct-other', {
        status: 'completed',
        receiptCount: 1,
      })
      c1 = handle.resolveCaptureIntent('int-1', 'acct-dedup', {
        status: 'completed',
        receiptCount: 2,
      })
      c2 = handle.resolveCaptureIntent('int-1', 'acct-dedup', {
        status: 'completed',
        receiptCount: 2,
      })
    })
    expect(cStale).toEqual({ accepted: false, reason: 'stale_session' })
    expect(c1?.accepted).toBe(true)
    expect(c2).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onCaptureIntentResolved).toHaveBeenCalledTimes(1)
    expect(onCaptureIntentResolved.mock.calls[0]?.[0]?.outcome).toEqual({
      status: 'completed',
      receiptCount: 2,
    })
  })

  test('pause -> unmount -> remount restores same session snapshot without duplicate submit, and rejects cross-session snapshot', () => {
    const memory = createMemorySnapshotStore()
    const refA1 = createRef<MobileNavigationHandle>()
    const onLifecycleA1 = vi.fn<(effect: LifecycleEffect) => void>()

    const viewA1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-a"
          snapshotStore={memory.store}
          controllerRef={refA1}
          onLifecycleEffect={onLifecycleA1}
        >
          <div>account a body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    act(() => {
      refA1.current?.pushRoute({
        id: 'capture-sub-1',
        kind: 'quick-capture',
        label: '现场快拍',
        draftId: 'draft-cam-1',
        dirty: true,
      })
      refA1.current?.startCaptureIntent({
        intentId: 'intent-rec-1',
        kind: 'camera-append',
        draftId: 'draft-cam-1',
        routeId: 'capture-sub-1',
        startedAt: '2026-12-23T18:10:00Z',
      })
      refA1.current?.pause('2026-12-23T18:11:00Z', 'pause-rec-1')
    })

    expect(memory.saveSpy).toHaveBeenCalledTimes(1)
    expect(memory.peek()).toBeTruthy()
    viewA1.unmount()

    // Remount with SAME sessionKey -> restores stack, dirty badge, and CaptureRecoveryBanner
    const refA2 = createRef<MobileNavigationHandle>()
    const onLifecycleA2 = vi.fn<(effect: LifecycleEffect) => void>()
    const onResolvedA2 = vi.fn()

    const viewA2 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-a"
          snapshotStore={memory.store}
          controllerRef={refA2}
          onLifecycleEffect={onLifecycleA2}
          onCaptureIntentResolved={onResolvedA2}
        >
          <div>account a recovered</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('现场快拍')
    expect(screen.getByTestId('mobile-nav-dirty-badge').textContent).toBe('未保存')
    expect(screen.getByTestId('mobile-nav-stack-depth').textContent).toBe('第 2 层')
    expect(screen.getByText('采集恢复等待中')).toBeTruthy()
    expect(screen.getByText(/不会重复创建记录/)).toBeTruthy()
    expect(refA2.current?.getState().recoveredFromLifecycle).toBe(true)
    expect(onLifecycleA2).toHaveBeenCalledTimes(1)
    expect(onLifecycleA2.mock.calls[0]?.[0]).toMatchObject({
      kind: 'restored-snapshot',
      routeCount: 2,
    })

    // Resolve restored intent once; duplicate callback is ignored
    let firstRes: CaptureIntentResolutionEffect | undefined
    let secondRes: CaptureIntentResolutionEffect | undefined
    act(() => {
      firstRes = refA2.current?.resolveCaptureIntent('intent-rec-1', 'acct-a', {
        status: 'completed',
        receiptCount: 3,
      })
      secondRes = refA2.current?.resolveCaptureIntent('intent-rec-1', 'acct-a', {
        status: 'completed',
        receiptCount: 3,
      })
    })
    expect(firstRes?.accepted).toBe(true)
    expect(secondRes).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onResolvedA2).toHaveBeenCalledTimes(1)
    viewA2.unmount()

    // Remount with DIFFERENT sessionKey -> rejects Account A snapshot and starts clean at root
    const refB = createRef<MobileNavigationHandle>()
    const onLifecycleB = vi.fn<(effect: LifecycleEffect) => void>()

    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-b"
          snapshotStore={memory.store}
          controllerRef={refB}
          onLifecycleEffect={onLifecycleB}
        >
          <div>account b body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('工作台')
    expect(screen.queryByTestId('mobile-nav-dirty-badge')).toBeNull()
    expect(screen.queryByTestId('mobile-nav-stack-depth')).toBeNull()
    expect(screen.queryByText('采集恢复等待中')).toBeNull()
    expect(refB.current?.getState().sessionKey).toBe('acct-b')
    expect(refB.current?.getState().routeStack.length).toBe(1)
    expect(refB.current?.getState().pendingCaptureIntent).toBeNull()
    expect(onLifecycleB).toHaveBeenCalledTimes(1)
    expect(onLifecycleB).toHaveBeenCalledWith({
      kind: 'rejected-snapshot',
      reason: 'session_mismatch',
    })
  })

  test('dismissing recovered intent via banner rejects subsequent late native callback as duplicate', async () => {
    const user = userEvent.setup()
    const ref = createRef<MobileNavigationHandle>()
    const onCaptureIntentCancelled = vi.fn<(intentId: string) => void>()
    const onCaptureIntentResolved = vi.fn()

    const validSnapshot = {
      format: 'eln-mobile-nav/1',
      sessionKey: 'acct-dismiss',
      routeStack: [
        { id: 'root-workbench', kind: 'workbench', label: '工作台' },
        {
          id: 'quick-rec',
          kind: 'quick-capture',
          label: '连拍草稿',
          draftId: 'draft-rec-9',
          dirty: true,
        },
      ],
      pendingCaptureIntent: {
        intentId: 'intent-late-1',
        kind: 'camera-retake',
        sessionKey: 'acct-dismiss',
        draftId: 'draft-rec-9',
        routeId: 'quick-rec',
        startedAt: '2026-12-23T18:15:00Z',
        status: 'pending',
      },
      pausedAt: '2026-12-23T18:16:00Z',
    }

    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-dismiss"
          initialSnapshot={validSnapshot}
          controllerRef={ref}
          onCaptureIntentCancelled={onCaptureIntentCancelled}
          onCaptureIntentResolved={onCaptureIntentResolved}
        >
          <div>dismiss body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    expect(screen.getByText('采集恢复等待中')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '取消本次采集等待' }))

    expect(onCaptureIntentCancelled).toHaveBeenCalledTimes(1)
    expect(onCaptureIntentCancelled).toHaveBeenCalledWith('intent-late-1')
    expect(screen.queryByText('采集恢复等待中')).toBeNull()

    let lateEffect: CaptureIntentResolutionEffect | undefined
    act(() => {
      lateEffect = ref.current?.resolveCaptureIntent('intent-late-1', 'acct-dismiss', {
        status: 'completed',
        receiptCount: 1,
      })
    })
    expect(lateEffect).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onCaptureIntentResolved).not.toHaveBeenCalled()
  })

  test('synchronously resets all state on sessionKey switch with zero 1-frame cross-account leak', () => {
    const memory = createMemorySnapshotStore()
    const ref = createRef<MobileNavigationHandle>()
    const onLifecycleEffect = vi.fn<(effect: LifecycleEffect) => void>()
    const renderedFramesAfterSwitch: Array<{
      propSessionKey: string
      stateSessionKey: string
      routeCount: number
      overlayCount: number
      hasDiscardPrompt: boolean
      hasPendingIntent: boolean
    }> = []

    let switchedToB = false

    function SessionSwitchHost() {
      const [sessionKey, setSessionKey] = useState('acct-one')
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              switchedToB = true
              setSessionKey('acct-two')
            }}
          >
            切换账号
          </button>
          <MobileNavigationShell
            sessionKey={sessionKey}
            snapshotStore={memory.store}
            controllerRef={ref}
            onLifecycleEffect={onLifecycleEffect}
          >
            {({ state }) => {
              if (switchedToB) {
                renderedFramesAfterSwitch.push({
                  propSessionKey: sessionKey,
                  stateSessionKey: state.sessionKey,
                  routeCount: state.routeStack.length,
                  overlayCount: state.overlays.length,
                  hasDiscardPrompt: state.discardPrompt !== null,
                  hasPendingIntent: state.pendingCaptureIntent !== null,
                })
              }
              return (
                <div data-testid="session-frame-summary">
                  {`${state.sessionKey}|routes=${state.routeStack.length}|overlays=${state.overlays.length}`}
                </div>
              )
            }}
          </MobileNavigationShell>
        </div>
      )
    }

    render(
      <StrictMode>
        <SessionSwitchHost />
      </StrictMode>,
    )

    // Populate Account One with dirty subpage, overlay, pending intent, saved snapshot, and open discard dialog
    act(() => {
      ref.current?.pushRoute({
        id: 'acct-one-dirty',
        kind: 'quick-capture',
        label: '账号一草稿',
        draftId: 'draft-one',
        dirty: true,
      })
      ref.current?.startCaptureIntent({
        intentId: 'intent-one',
        kind: 'album-pick',
        draftId: 'draft-one',
        routeId: 'acct-one-dirty',
        startedAt: '2026-12-23T18:20:00Z',
      })
      ref.current?.pause('2026-12-23T18:21:00Z', 'pause-one')
      ref.current?.resume('resume-one')
      ref.current?.handleBack('open-discard-one')
      ref.current?.openOverlay({ id: 'overlay-one', label: '账号一弹层' })
    })

    expect(memory.peek()).toBeTruthy()
    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()
    expect(screen.getByText('采集恢复等待中')).toBeTruthy()

    // Switch sessionKey synchronously
    fireEvent.click(screen.getByRole('button', { name: '切换账号' }))

    // Every rendered frame after switch MUST already belong cleanly to acct-two (zero 1-frame leak!)
    expect(renderedFramesAfterSwitch.length).toBeGreaterThan(0)
    for (const frame of renderedFramesAfterSwitch) {
      expect(frame).toEqual({
        propSessionKey: 'acct-two',
        stateSessionKey: 'acct-two',
        routeCount: 1,
        overlayCount: 0,
        hasDiscardPrompt: false,
        hasPendingIntent: false,
      })
    }

    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('工作台')
    expect(screen.queryByRole('heading', { name: '离开前确认未保存内容' })).toBeNull()
    expect(screen.queryByText('采集恢复等待中')).toBeNull()
    expect(screen.queryByTestId('mobile-nav-dirty-badge')).toBeNull()
    expect(memory.clearSpy).toHaveBeenCalledTimes(1)
    expect(memory.peek()).toBeUndefined()
    expect(ref.current?.getState().sessionKey).toBe('acct-two')
    expect(onLifecycleEffect).toHaveBeenLastCalledWith({
      kind: 'session-reset',
      sessionKey: 'acct-two',
    })
  })

  test('applies safe-area CSS custom properties, reacts to visualViewport keyboard inset, and cleans up listeners on unmount', () => {
    const listeners = new Map<string, Set<EventListener>>()
    const addEventListenerSpy = vi.fn((type: string, listener: EventListener) => {
      const set = listeners.get(type) ?? new Set<EventListener>()
      set.add(listener)
      listeners.set(type, set)
    })
    const removeEventListenerSpy = vi.fn((type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener)
    })

    const mockVisualViewport = {
      height: 844,
      offsetTop: 0,
      addEventListener: addEventListenerSpy,
      removeEventListener: removeEventListenerSpy,
    }

    const originalInnerHeightDescriptor = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalVisualViewportDescriptor = Object.getOwnPropertyDescriptor(
      window,
      'visualViewport',
    )

    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 844,
    })
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      writable: true,
      value: mockVisualViewport,
    })

    const windowRemoveSpy = vi.spyOn(window, 'removeEventListener')
    const ref = createRef<MobileNavigationHandle>()

    try {
      const { rerender, unmount } = render(
        <StrictMode>
          <MobileNavigationShell
            sessionKey="acct-safe"
            controllerRef={ref}
            safeAreaInsets={{ top: 44, right: 12, bottom: 34, left: 8 }}
          >
            <div>safe area body</div>
          </MobileNavigationShell>
        </StrictMode>,
      )

      const shell = screen.getByTestId('mobile-navigation-shell')
      expect(shell.style.getPropertyValue('--eln-safe-top')).toBe('44px')
      expect(shell.style.getPropertyValue('--eln-safe-right')).toBe('12px')
      expect(shell.style.getPropertyValue('--eln-safe-bottom')).toBe('34px')
      expect(shell.style.getPropertyValue('--eln-safe-left')).toBe('8px')
      expect(shell.style.getPropertyValue('--eln-mobile-kb-inset')).toBe('0px')
      expect(ref.current?.getState().keyboardOpen).toBe(false)

      // Simulate soft keyboard opening via visualViewport shrink
      act(() => {
        mockVisualViewport.height = 544
        for (const fn of listeners.get('resize') ?? []) {
          fn(new Event('resize'))
        }
      })

      expect(shell.style.getPropertyValue('--eln-mobile-kb-inset')).toBe('300px')
      expect(ref.current?.getState().keyboardOpen).toBe(true)

      // Explicit keyboardInsetOverride takes precedence over visualViewport
      rerender(
        <StrictMode>
          <MobileNavigationShell
            sessionKey="acct-safe"
            controllerRef={ref}
            safeAreaInsets={{ top: 44, right: 12, bottom: 34, left: 8 }}
            keyboardInsetOverride={180}
          >
            <div>safe area body</div>
          </MobileNavigationShell>
        </StrictMode>,
      )
      expect(shell.style.getPropertyValue('--eln-mobile-kb-inset')).toBe('180px')

      // Unmount cleans up all visualViewport and window listeners
      unmount()
      expect(removeEventListenerSpy).toHaveBeenCalledWith('resize', expect.any(Function))
      expect(removeEventListenerSpy).toHaveBeenCalledWith('scroll', expect.any(Function))
      expect(listeners.get('resize')?.size ?? 0).toBe(0)
      expect(listeners.get('scroll')?.size ?? 0).toBe(0)
      expect(windowRemoveSpy).toHaveBeenCalledWith('resize', expect.any(Function))
    } finally {
      if (originalInnerHeightDescriptor) {
        Object.defineProperty(window, 'innerHeight', originalInnerHeightDescriptor)
      }
      if (originalVisualViewportDescriptor) {
        Object.defineProperty(window, 'visualViewport', originalVisualViewportDescriptor)
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport
      }
    }
  })

  test('handles non-dismissible overlays, busy discard blocking, requestNavigate, and throwing snapshotStore gracefully', async () => {
    const user = userEvent.setup()
    const ref = createRef<MobileNavigationHandle>()
    const onOverlayClosed = vi.fn()
    const onDiscardConfirmed = vi.fn()
    const throwingStore: NavigationSnapshotStore = {
      save: () => {
        throw new Error('disk full')
      },
      load: () => {
        throw new Error('read failed')
      },
      clear: () => {
        throw new Error('clear failed')
      },
    }

    const { rerender } = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-edge"
          snapshotStore={throwingStore}
          controllerRef={ref}
          onOverlayClosed={onOverlayClosed}
          onDiscardConfirmed={onDiscardConfirmed}
        >
          <div>edge body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    // Throwing store on boot & pause does not crash
    act(() => {
      ref.current?.pushRoute({
        id: 'dirty-edit',
        kind: 'quick-capture',
        label: '草稿页',
        dirty: true,
      })
      ref.current?.openOverlay({ id: 'locked-sheet', label: '强制弹层', dismissible: false })
      ref.current?.pause('2026-12-23T18:22:00Z', 'p-throw')
    })

    // Non-dismissible overlay blocks Back without calling onOverlayClosed
    let blockedEffect: BackHandlingEffect | undefined
    act(() => {
      blockedEffect = ref.current?.handleBack('b-locked')
    })
    expect(blockedEffect).toEqual({
      kind: 'close-overlay',
      overlayId: 'locked-sheet',
      blocked: true,
    })
    expect(onOverlayClosed).not.toHaveBeenCalled()

    // Programmatic closeOverlay removes it and triggers onOverlayClosed
    act(() => {
      ref.current?.closeOverlay('locked-sheet')
    })
    expect(onOverlayClosed).toHaveBeenCalledTimes(1)
    expect(onOverlayClosed).toHaveBeenCalledWith('locked-sheet')

    // requestNavigate on dirty subpage opens discard prompt with target route
    act(() => {
      ref.current?.requestNavigate({ id: 'root-daily', kind: 'daily', label: '今日实验' })
    })
    expect(screen.getByText('即将切换至「今日实验」')).toBeTruthy()

    // While busy=true, clicking confirm discard is blocked
    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-edge"
          snapshotStore={throwingStore}
          controllerRef={ref}
          busy
          onOverlayClosed={onOverlayClosed}
          onDiscardConfirmed={onDiscardConfirmed}
        >
          <div>edge body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    fireEvent.click(screen.getByRole('button', { name: '放弃并离开' }))
    expect(onDiscardConfirmed).not.toHaveBeenCalled()
    expect(ref.current?.getState().routeStack.length).toBe(2)

    // Once busy=false, confirming discard navigates to target root route
    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-edge"
          snapshotStore={throwingStore}
          controllerRef={ref}
          busy={false}
          onOverlayClosed={onOverlayClosed}
          onDiscardConfirmed={onDiscardConfirmed}
        >
          <div>edge body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '放弃并离开' }))
    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1)
    expect(ref.current?.getState().routeStack.map((r) => r.id)).toEqual(['root-daily'])
    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('今日实验')
  })

  test('mountMobileNavigationHarness smoke test exercises UI controls, simulated host events, recreation, and session isolation', async () => {
    const user = userEvent.setup()
    const container = document.createElement('div')
    document.body.appendChild(container)

    let harness!: ReturnType<typeof mountMobileNavigationHarness>
    act(() => {
      harness = mountMobileNavigationHarness(container, {
        sessionKey: 'harness-acct-a',
        safeAreaInsets: { top: 24, bottom: 16 },
      })
    })

    try {
      const view = within(container)
      expect(view.getByTestId('harness-session-key').textContent).toBe('harness-acct-a')
      expect(view.getByTestId('harness-stack-length').textContent).toBe('1')

      // Push dirty subpage, start capture intent, open stacked overlays
      await user.click(view.getByRole('button', { name: '进入快记子页（未保存）' }))
      await user.click(view.getByRole('button', { name: '发起连拍意图' }))
      await user.click(view.getByRole('button', { name: '打开弹层 1' }))
      await user.click(view.getByRole('button', { name: '打开弹层 2' }))

      expect(view.getByTestId('harness-stack-length').textContent).toBe('2')
      expect(view.getByTestId('harness-overlay-count').textContent).toBe('2')
      expect(view.getByTestId('harness-overlay-overlay-2')).toBeTruthy()

      // Simulated Android back pops only top overlay
      act(() => {
        const eff = harness.dispatchBack('h-back-1')
        expect(eff).toEqual({ kind: 'close-overlay', overlayId: 'overlay-2', blocked: false })
      })
      expect(harness.log.overlaysClosed).toEqual(['overlay-2'])
      expect(harness.getState().overlays.map((o) => o.id)).toEqual(['overlay-1'])

      // Pause -> recreate same session restores route stack & pending intent
      const intentId = harness.getState().pendingCaptureIntent?.intentId
      expect(intentId).toBeTruthy()
      act(() => {
        harness.dispatchPause('2026-12-23T18:35:00Z', 'h-pause-1')
      })
      act(() => {
        harness.recreateWithSession('harness-acct-a')
      })

      expect(harness.getState().routeStack.length).toBe(2)
      expect(harness.getState().recoveredFromLifecycle).toBe(true)
      expect(view.getByTestId('harness-recovered-flag').textContent).toBe('true')
      expect(view.getByText('采集恢复等待中')).toBeTruthy()

      // Resolve recovered capture intent once
      if (intentId) {
        act(() => {
          const res = harness.resolveCaptureIntent(intentId, 'harness-acct-a', {
            status: 'completed',
            receiptCount: 2,
          })
          expect(res.accepted).toBe(true)
        })
      }
      expect(harness.log.captureIntentsResolved.length).toBe(1)

      // Update safe-area insets dynamically
      act(() => {
        harness.setSafeAreaInsets({ top: 48, bottom: 32, left: 4, right: 4 })
      })
      const shell = view.getByTestId('mobile-navigation-shell')
      expect(shell.style.getPropertyValue('--eln-safe-top')).toBe('48px')

      // Recreate with DIFFERENT sessionKey rejects old snapshot & starts clean
      act(() => {
        harness.recreateWithSession('harness-acct-b')
      })
      expect(harness.getState().sessionKey).toBe('harness-acct-b')
      expect(harness.getState().routeStack.length).toBe(1)
      expect(harness.getState().pendingCaptureIntent).toBeNull()

      // Live session switch
      act(() => {
        harness.switchSession('harness-acct-c')
      })
      expect(harness.getState().sessionKey).toBe('harness-acct-c')
      expect(view.getByTestId('harness-session-key').textContent).toBe('harness-acct-c')
    } finally {
      act(() => {
        harness.unmount()
      })
      container.remove()
    }
  })

  test('protects pre-effect child useLayoutEffect calls on sessionKey switch and respects clearSnapshotOnSessionChange=false', () => {
    const memory = createMemorySnapshotStore()
    const observedLayoutStates: Array<{
      propSession: string
      handleSession: string
      routeCount: number
    }> = []

    function ChildObserver({
      sessionKey,
      handle,
    }: {
      sessionKey: string
      handle: MobileNavigationHandle
    }) {
      useLayoutEffect(() => {
        const snapshot = handle.getState()
        observedLayoutStates.push({
          propSession: sessionKey,
          handleSession: snapshot.sessionKey,
          routeCount: snapshot.routeStack.length,
        })
      }, [sessionKey, handle])
      return <div>observer</div>
    }

    const ref = createRef<MobileNavigationHandle>()
    const { rerender } = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-pre-a"
          snapshotStore={memory.store}
          clearSnapshotOnSessionChange={false}
          controllerRef={ref}
        >
          {({ handle }) => <ChildObserver sessionKey="acct-pre-a" handle={handle} />}
        </MobileNavigationShell>
      </StrictMode>,
    )

    act(() => {
      ref.current?.pushRoute({ id: 'dirty-a', kind: 'quick-capture', label: 'A 草稿', dirty: true })
      ref.current?.pause('2026-12-23T18:40:00Z', 'p-keep')
    })
    expect(memory.peek()).toBeTruthy()

    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-pre-b"
          snapshotStore={memory.store}
          clearSnapshotOnSessionChange={false}
          controllerRef={ref}
        >
          {({ handle }) => <ChildObserver sessionKey="acct-pre-b" handle={handle} />}
        </MobileNavigationShell>
      </StrictMode>,
    )

    const bObservations = observedLayoutStates.filter((item) => item.propSession === 'acct-pre-b')
    expect(bObservations.length).toBeGreaterThan(0)
    for (const obs of bObservations) {
      expect(obs.handleSession).toBe('acct-pre-b')
      expect(obs.routeCount).toBe(1)
    }
    expect(memory.clearSpy).not.toHaveBeenCalled()
    expect(memory.peek()).toBeTruthy()
  })

  test('supports imperative restoreSnapshot, replaceRootRoute, showTopBar=false, corrupted initialSnapshot, and StrictMode-deduped onStateChange', () => {
    const ref = createRef<MobileNavigationHandle>()
    const onLifecycleEffect = vi.fn<(effect: LifecycleEffect) => void>()
    const onStateChange = vi.fn<(state: MobileNavigationState) => void>()

    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-imp"
          initialSnapshot={{ format: 'wrong-format' }}
          showTopBar={false}
          controllerRef={ref}
          onLifecycleEffect={onLifecycleEffect}
          onStateChange={onStateChange}
        >
          <div>headless shell</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    expect(screen.queryByTestId('mobile-nav-top-bar')).toBeNull()
    expect(onLifecycleEffect).toHaveBeenCalledTimes(1)
    expect(onLifecycleEffect).toHaveBeenLastCalledWith({
      kind: 'rejected-snapshot',
      reason: 'invalid_format',
    })
    expect(onStateChange).toHaveBeenCalledTimes(1)

    // Imperative restoreSnapshot with valid snapshot
    let restored: LifecycleEffect | undefined
    act(() => {
      restored = ref.current?.restoreSnapshot({
        format: 'eln-mobile-nav/1',
        sessionKey: 'acct-imp',
        routeStack: [
          { id: 'root-workbench', kind: 'workbench', label: '工作台' },
          { id: 'detail-9', kind: 'record-detail', label: '实验详情 9' },
        ],
        pendingCaptureIntent: null,
      })
    })
    expect(restored).toEqual({
      kind: 'restored-snapshot',
      routeCount: 2,
      restoredIntent: null,
    })
    expect(ref.current?.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      'detail-9',
    ])

    // replaceRootRoute replaces clean stack with new root
    act(() => {
      ref.current?.replaceRootRoute({ id: 'root-files', kind: 'files', label: '资料文件' })
    })
    expect(ref.current?.getState().routeStack.map((r) => r.id)).toEqual(['root-files'])
  })

  test('barrel index exports public API without exposing dev harness', () => {
    expect(MobileNavigationBarrel.MobileNavigationShell).toBe(MobileNavigationShell)
    expect(typeof MobileNavigationBarrel.DiscardConfirmDialog).toBe('function')
    expect(typeof MobileNavigationBarrel.CaptureRecoveryBanner).toBe('function')
    expect(typeof MobileNavigationBarrel.handleBackPress).toBe('function')
    expect(typeof MobileNavigationBarrel.buildSafeAreaCssVars).toBe('function')
    expect('mountMobileNavigationHarness' in MobileNavigationBarrel).toBe(false)
  })

  test('P0-1: hardware handleBack and dismissRecoveredIntent are blocked while busy=true', () => {
    const ref = createRef<MobileNavigationHandle>()
    const onRoutePopped = vi.fn()
    const onRootExit = vi.fn()
    const onCaptureIntentCancelled = vi.fn()

    const { rerender } = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-busy-guard"
          controllerRef={ref}
          busy={false}
          onRoutePopped={onRoutePopped}
          onRootExit={onRootExit}
          onCaptureIntentCancelled={onCaptureIntentCancelled}
        >
          <div>busy guard body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    // Setup dirty subpage with open discard prompt and active capture intent
    act(() => {
      ref.current?.pushRoute({
        id: 'busy-sub',
        kind: 'quick-capture',
        label: '提交中草稿',
        draftId: 'draft-busy',
        dirty: true,
      })
      ref.current?.startCaptureIntent({
        intentId: 'intent-busy-1',
        kind: 'camera-append',
        draftId: 'draft-busy',
        routeId: 'busy-sub',
        startedAt: '2026-12-23T18:50:00Z',
      })
      ref.current?.handleBack('open-discard-before-busy')
    })
    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()

    // Switch to busy=true
    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-busy-guard"
          controllerRef={ref}
          busy
          onRoutePopped={onRoutePopped}
          onRootExit={onRootExit}
          onCaptureIntentCancelled={onCaptureIntentCancelled}
        >
          <div>busy guard body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    // Hardware Back does NOT close DiscardConfirmDialog while busy=true
    let promptEffect: BackHandlingEffect | undefined
    act(() => {
      promptEffect = ref.current?.handleBack('hw-back-busy-dialog')
    })
    expect(promptEffect).toEqual({
      kind: 'close-discard-prompt',
      routeId: 'busy-sub',
      blocked: true,
    })
    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()
    expect(screen.getByTestId('mobile-nav-live-status').textContent).toBe(
      '当前正在处理请求，暂不可执行返回操作。',
    )

    // dismissRecoveredIntent is blocked while busy=true
    act(() => {
      ref.current?.dismissRecoveredIntent()
    })
    expect(ref.current?.getState().pendingCaptureIntent?.intentId).toBe('intent-busy-1')
    expect(onCaptureIntentCancelled).not.toHaveBeenCalled()

    // Clear discardPrompt by marking route clean, then test Layer 4 (subpage) while busy=true
    act(() => {
      ref.current?.setRouteDirty('busy-sub', false)
    })
    let routeEffect: BackHandlingEffect | undefined
    act(() => {
      routeEffect = ref.current?.handleBack('hw-back-busy-route')
    })
    expect(routeEffect).toEqual({ kind: 'blocked-busy', layer: 'route' })
    expect(ref.current?.getState().routeStack).toHaveLength(2)
    expect(onRoutePopped).not.toHaveBeenCalled()
    expect(screen.getByTestId('mobile-nav-live-status').textContent).toBe(
      '当前正在处理请求，暂不可执行返回操作。',
    )

    // Move back to root cleanly when not busy, then verify Layer 5 (root exit) blocked while busy=true
    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-busy-guard"
          controllerRef={ref}
          busy={false}
          onRoutePopped={onRoutePopped}
          onRootExit={onRootExit}
          onCaptureIntentCancelled={onCaptureIntentCancelled}
        >
          <div>busy guard body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    act(() => {
      ref.current?.handleBack('pop-when-not-busy')
    })
    expect(ref.current?.getState().routeStack).toHaveLength(1)

    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-busy-guard"
          controllerRef={ref}
          busy
          onRoutePopped={onRoutePopped}
          onRootExit={onRootExit}
          onCaptureIntentCancelled={onCaptureIntentCancelled}
        >
          <div>busy guard body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    let rootEffect: BackHandlingEffect | undefined
    act(() => {
      rootEffect = ref.current?.handleBack('hw-back-busy-root')
    })
    expect(rootEffect).toEqual({ kind: 'blocked-busy', layer: 'root' })
    expect(onRootExit).not.toHaveBeenCalled()
    expect(screen.getByTestId('mobile-nav-live-status').textContent).toBe(
      '当前正在处理请求，暂不可执行返回操作。',
    )
  })

  test('P0-2: settling, dismissing, popping, or discarding a pending intent syncs snapshotStore so crash/remount without second pause never resurrects intent', async () => {
    const user = userEvent.setup()

    // Scenario A: pause -> resolveCaptureIntent -> unmount WITHOUT second pause -> remount same sessionKey
    const memResolve = createMemorySnapshotStore()
    const refA1 = createRef<MobileNavigationHandle>()
    const viewA1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p02-resolve"
          snapshotStore={memResolve.store}
          controllerRef={refA1}
        >
          <div>resolve sync body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    act(() => {
      refA1.current?.pushRoute({
        id: 'cap-sync-1',
        kind: 'quick-capture',
        label: '连拍页',
        draftId: 'draft-sync-1',
        dirty: true,
      })
      refA1.current?.startCaptureIntent({
        intentId: 'intent-sync-resolve',
        kind: 'camera-append',
        draftId: 'draft-sync-1',
        routeId: 'cap-sync-1',
        startedAt: '2026-12-23T18:55:00Z',
      })
      refA1.current?.pause('2026-12-23T18:56:00Z', 'p-sync-1')
      const settled = refA1.current?.resolveCaptureIntent(
        'intent-sync-resolve',
        'acct-p02-resolve',
        { status: 'completed', receiptCount: 2 },
      )
      expect(settled?.accepted).toBe(true)
    })

    // Simulate abrupt OS kill WITHOUT a second pause()
    viewA1.unmount()

    const refA2 = createRef<MobileNavigationHandle>()
    const onResolvedAfterCrash = vi.fn()
    const viewA2 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p02-resolve"
          snapshotStore={memResolve.store}
          controllerRef={refA2}
          onCaptureIntentResolved={onResolvedAfterCrash}
        >
          <div>remount after resolve</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(refA2.current?.getState().pendingCaptureIntent).toBeNull()
    expect(refA2.current?.getState().recoveredFromLifecycle).toBe(false)
    expect(screen.queryByText('采集恢复等待中')).toBeNull()

    let duplicateAfterCrash: CaptureIntentResolutionEffect | undefined
    act(() => {
      duplicateAfterCrash = refA2.current?.resolveCaptureIntent(
        'intent-sync-resolve',
        'acct-p02-resolve',
        { status: 'completed', receiptCount: 2 },
      )
    })
    expect(duplicateAfterCrash).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onResolvedAfterCrash).not.toHaveBeenCalled()
    viewA2.unmount()

    // Scenario B: pause -> remount -> dismissRecoveredIntent -> unmount WITHOUT second pause -> remount
    const memDismiss = createMemorySnapshotStore()
    const refB1 = createRef<MobileNavigationHandle>()
    const viewB1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p02-dismiss"
          snapshotStore={memDismiss.store}
          controllerRef={refB1}
        >
          <div>dismiss sync body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    act(() => {
      refB1.current?.pushRoute({
        id: 'cap-sync-2',
        kind: 'quick-capture',
        label: '取消等待页',
        draftId: 'draft-sync-2',
      })
      refB1.current?.startCaptureIntent({
        intentId: 'intent-sync-dismiss',
        kind: 'album-pick',
        draftId: 'draft-sync-2',
        routeId: 'cap-sync-2',
        startedAt: '2026-12-23T18:57:00Z',
      })
      refB1.current?.pause('2026-12-23T18:58:00Z', 'p-sync-2')
      refB1.current?.dismissRecoveredIntent()
    })
    viewB1.unmount()

    const refB2 = createRef<MobileNavigationHandle>()
    const viewB2 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p02-dismiss"
          snapshotStore={memDismiss.store}
          controllerRef={refB2}
        >
          <div>remount after dismiss</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(refB2.current?.getState().pendingCaptureIntent).toBeNull()
    expect(screen.queryByText('采集恢复等待中')).toBeNull()
    viewB2.unmount()

    // Scenario C: pause -> confirmDiscard clears bound intent -> unmount WITHOUT second pause -> remount
    const memDiscard = createMemorySnapshotStore()
    const refC1 = createRef<MobileNavigationHandle>()
    const viewC1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p02-discard"
          snapshotStore={memDiscard.store}
          controllerRef={refC1}
        >
          <div>discard sync body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    act(() => {
      refC1.current?.pushRoute({
        id: 'cap-sync-3',
        kind: 'quick-capture',
        label: '放弃草稿页',
        draftId: 'draft-sync-3',
        dirty: true,
      })
      refC1.current?.startCaptureIntent({
        intentId: 'intent-sync-discard',
        kind: 'file-import',
        draftId: 'draft-sync-3',
        routeId: 'cap-sync-3',
        startedAt: '2026-12-23T18:59:00Z',
      })
      refC1.current?.pause('2026-12-23T19:00:00Z', 'p-sync-3')
      refC1.current?.handleBack('open-discard-sync')
    })
    await user.click(screen.getByRole('button', { name: '放弃并离开' }))
    viewC1.unmount()

    const refC2 = createRef<MobileNavigationHandle>()
    const viewC2 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p02-discard"
          snapshotStore={memDiscard.store}
          controllerRef={refC2}
        >
          <div>remount after discard</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(refC2.current?.getState().pendingCaptureIntent).toBeNull()
    expect(refC2.current?.getState().routeStack).toHaveLength(1)
    viewC2.unmount()

    // Scenario D: pause -> clean pop-route clears bound intent -> unmount WITHOUT second pause -> remount
    const memPop = createMemorySnapshotStore()
    const refD1 = createRef<MobileNavigationHandle>()
    const viewD1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p02-pop"
          snapshotStore={memPop.store}
          controllerRef={refD1}
        >
          <div>pop sync body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    act(() => {
      refD1.current?.pushRoute({
        id: 'cap-sync-4',
        kind: 'quick-capture',
        label: '干净退出页',
        draftId: 'draft-sync-4',
        dirty: false,
      })
      refD1.current?.startCaptureIntent({
        intentId: 'intent-sync-pop',
        kind: 'camera-retake',
        draftId: 'draft-sync-4',
        routeId: 'cap-sync-4',
        startedAt: '2026-12-23T19:01:00Z',
      })
      refD1.current?.pause('2026-12-23T19:02:00Z', 'p-sync-4')
      const popped = refD1.current?.handleBack('pop-sync-4')
      expect(popped?.kind).toBe('pop-route')
    })
    viewD1.unmount()

    const refD2 = createRef<MobileNavigationHandle>()
    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p02-pop"
          snapshotStore={memPop.store}
          controllerRef={refD2}
        >
          <div>remount after pop</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(refD2.current?.getState().pendingCaptureIntent).toBeNull()
    expect(refD2.current?.getState().routeStack).toHaveLength(1)
  })

  test('P1-2: pause announces honestly for saved, throwing, and omitted snapshotStore', () => {
    const refThrow = createRef<MobileNavigationHandle>()
    const throwingStore: NavigationSnapshotStore = {
      save: () => {
        throw new Error('quota exceeded')
      },
      load: () => undefined,
      clear: () => undefined,
    }

    const viewThrow = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p12-throw"
          snapshotStore={throwingStore}
          controllerRef={refThrow}
        >
          <div>throw store</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    act(() => {
      refThrow.current?.pause('2026-12-23T19:05:00Z', 'p-throw-honest')
    })
    const throwMsg = screen.getByTestId('mobile-nav-live-status').textContent ?? ''
    expect(throwMsg).toBe('应用已切入后台，本地导航快照写入失败，仅保留内存状态。')
    expect(throwMsg).not.toContain('已保存当前导航状态')
    viewThrow.unmount()

    const refOmitted = createRef<MobileNavigationHandle>()
    const viewOmitted = render(
      <StrictMode>
        <MobileNavigationShell sessionKey="acct-p12-none" controllerRef={refOmitted}>
          <div>no store</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    act(() => {
      refOmitted.current?.pause('2026-12-23T19:06:00Z', 'p-none-honest')
    })
    const noneMsg = screen.getByTestId('mobile-nav-live-status').textContent ?? ''
    expect(noneMsg).toBe('应用已切入后台，当前仅保留内存导航状态。')
    expect(noneMsg).not.toContain('已保存当前导航状态')
    viewOmitted.unmount()

    const mem = createMemorySnapshotStore()
    const refSaved = createRef<MobileNavigationHandle>()
    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p12-saved"
          snapshotStore={mem.store}
          controllerRef={refSaved}
        >
          <div>working store</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    act(() => {
      refSaved.current?.pause('2026-12-23T19:07:00Z', 'p-saved-honest')
    })
    expect(screen.getByTestId('mobile-nav-live-status').textContent).toBe(
      '应用已切入后台，已保存当前导航状态。',
    )
  })

  test('P1-3: clicking TopBar 返回 while input is focused dismisses ONLY keyboard without popping subpage or unmounting mid-click on root', async () => {
    const user = userEvent.setup()
    const ref = createRef<MobileNavigationHandle>()
    const onBackEffect = vi.fn<(effect: BackHandlingEffect) => void>()
    const onRoutePopped = vi.fn()
    const onRootExit = vi.fn()

    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p13"
          controllerRef={ref}
          onBackEffect={onBackEffect}
          onRoutePopped={onRoutePopped}
          onRootExit={onRootExit}
        >
          {({ activeRoute }) => (
            <input
              type="text"
              aria-label={`输入-${activeRoute.id}`}
              data-testid="p13-input"
            />
          )}
        </MobileNavigationShell>
      </StrictMode>,
    )

    // Root page with focused input: TopBar back button appears and clicking it dismisses keyboard cleanly without unmounting mid-click
    const rootInput = screen.getByTestId('p13-input') as HTMLInputElement
    act(() => {
      rootInput.focus()
    })
    expect(ref.current?.getState().keyboardOpen).toBe(true)
    const rootBackBtn = screen.getByRole('button', { name: '返回上一层' })
    await user.click(rootBackBtn)

    expect(onBackEffect).toHaveBeenCalledTimes(1)
    expect(onBackEffect).toHaveBeenLastCalledWith({ kind: 'dismiss-keyboard' })
    expect(ref.current?.getState().keyboardOpen).toBe(false)
    expect(document.activeElement).not.toBe(rootInput)
    expect(onRootExit).not.toHaveBeenCalled()

    // Clean subpage with focused input: clicking TopBar 返回 dismisses ONLY keyboard and does NOT pop subpage!
    act(() => {
      ref.current?.pushRoute({
        id: 'clean-sub-p13',
        kind: 'record-detail',
        label: '实验记录',
        dirty: false,
      })
    })
    const subInput = screen.getByTestId('p13-input') as HTMLInputElement
    act(() => {
      subInput.focus()
    })
    expect(ref.current?.getState().keyboardOpen).toBe(true)

    await user.click(screen.getByRole('button', { name: '返回上一层' }))
    expect(onBackEffect).toHaveBeenCalledTimes(2)
    expect(onBackEffect).toHaveBeenLastCalledWith({ kind: 'dismiss-keyboard' })
    expect(ref.current?.getState().keyboardOpen).toBe(false)
    expect(ref.current?.getState().routeStack).toHaveLength(2)
    expect(onRoutePopped).not.toHaveBeenCalled()
  })

  test('P1-4 & P2-3: focus never strands on document.body after blur -> open discard -> close discard, or after popping clean subpage to root', async () => {
    const ref = createRef<MobileNavigationHandle>()
    const rafCallbacks: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)

    render(
      <StrictMode>
        <MobileNavigationShell sessionKey="acct-p14" controllerRef={ref}>
          {({ activeRoute }) =>
            activeRoute.id === 'dirty-sub-p14' ? (
              <input type="text" aria-label="草稿输入框" data-testid="p14-input" />
            ) : (
              <div>root view</div>
            )
          }
        </MobileNavigationShell>
      </StrictMode>,
    )

    act(() => {
      ref.current?.pushRoute({
        id: 'dirty-sub-p14',
        kind: 'quick-capture',
        label: '未保存子页',
        dirty: true,
      })
    })

    const input = screen.getByTestId('p14-input') as HTMLInputElement
    act(() => {
      input.focus()
    })
    expect(document.activeElement).toBe(input)

    // Back #1: blurs input (focus drops to document.body)
    act(() => {
      ref.current?.handleBack('p14-b1')
    })
    expect(document.activeElement).toBe(document.body)

    // Back #2: opens DiscardConfirmDialog (must capture real in-DOM fallback target, NOT document.body)
    act(() => {
      ref.current?.handleBack('p14-b2')
    })
    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()

    // Back #3: closes DiscardConfirmDialog -> focus restores to in-DOM Back button, NEVER document.body
    act(() => {
      ref.current?.handleBack('p14-b3')
    })
    expect(screen.queryByRole('heading', { name: '离开前确认未保存内容' })).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '返回上一层' }))

    // P2-3: Mark clean and pop back to root (unmounting Back button) -> rAF moves lost focus to routeHeadingRef
    act(() => {
      ref.current?.setRouteDirty('dirty-sub-p14', false)
      ref.current?.handleBack('p14-b4-pop')
    })
    expect(screen.queryByRole('button', { name: '返回上一层' })).toBeNull()
    act(() => {
      while (rafCallbacks.length > 0) {
        const fn = rafCallbacks.shift()
        fn?.(0)
      }
    })
    expect(document.activeElement).toBe(screen.getByTestId('mobile-nav-route-title'))
  })

  test('P1-7: child useLayoutEffect on sessionKey A -> B sees B fresh callbacks/busy/snapshotStore and retains B saved snapshot', () => {
    const sharedMemory = createMemorySnapshotStore()
    const onBackA = vi.fn<(effect: BackHandlingEffect) => void>()
    const onBackB = vi.fn<(effect: BackHandlingEffect) => void>()
    const onLifecycleA = vi.fn<(effect: LifecycleEffect) => void>()
    const onLifecycleB = vi.fn<(effect: LifecycleEffect) => void>()
    const observedHandles: MobileNavigationHandle[] = []
    const observedBBackEffects: BackHandlingEffect[] = []

    function ChildLayoutActor({
      sessionKey,
      handle,
    }: {
      sessionKey: string
      handle: MobileNavigationHandle
    }) {
      useLayoutEffect(() => {
        observedHandles.push(handle)
        if (sessionKey === 'acct-p17-b') {
          // Runs in child useLayoutEffect on the exact commit where sessionKey switched A -> B:
          // Must see B's busy=false (NOT A's busy=true), B's onBackB (NOT A's onBackA),
          // and saving B's snapshot must NOT be wiped by A's session-reset clear!
          const eff = handle.handleBack('b-layout-back')
          observedBBackEffects.push(eff)
          handle.pause('2026-12-23T19:10:00Z', 'b-layout-pause')
        }
      }, [sessionKey, handle])
      return <div data-testid="p17-child">{sessionKey}</div>
    }

    const ref = createRef<MobileNavigationHandle>()
    const { rerender } = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p17-a"
          initialRoot={{ id: 'root-workbench', kind: 'workbench', label: '工作台' }}
          snapshotStore={sharedMemory.store}
          busy
          controllerRef={ref}
          onBackEffect={onBackA}
          onLifecycleEffect={onLifecycleA}
        >
          {({ handle }) => <ChildLayoutActor sessionKey="acct-p17-a" handle={handle} />}
        </MobileNavigationShell>
      </StrictMode>,
    )

    // Rerender same session with fresh inline initialRoot object -> handle identity stays stable
    const handleBeforeInlineRerender = ref.current
    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p17-a"
          initialRoot={{ id: 'root-workbench', kind: 'workbench', label: '工作台' }}
          snapshotStore={sharedMemory.store}
          busy
          controllerRef={ref}
          onBackEffect={onBackA}
          onLifecycleEffect={onLifecycleA}
        >
          {({ handle }) => <ChildLayoutActor sessionKey="acct-p17-a" handle={handle} />}
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(ref.current).toBe(handleBeforeInlineRerender)

    // Save Account A snapshot before switching
    act(() => {
      ref.current?.pushRoute({ id: 'a-draft', kind: 'quick-capture', label: 'A 草稿', dirty: true })
      ref.current?.pause('2026-12-23T19:09:00Z', 'a-pause')
    })
    expect(sharedMemory.peek()).toMatchObject({ sessionKey: 'acct-p17-a' })

    // Switch A -> B with busy=false and Account B's fresh callbacks
    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p17-b"
          initialRoot={{ id: 'root-library', kind: 'library', label: '实验库' }}
          snapshotStore={sharedMemory.store}
          busy={false}
          controllerRef={ref}
          onBackEffect={onBackB}
          onLifecycleEffect={onLifecycleB}
        >
          {({ handle }) => <ChildLayoutActor sessionKey="acct-p17-b" handle={handle} />}
        </MobileNavigationShell>
      </StrictMode>,
    )

    // Child's handleBack saw B's busy=false (exit-root, NOT blocked-busy!) and invoked onBackB (NOT onBackA!)
    expect(observedBBackEffects).toEqual([
      {
        kind: 'exit-root',
        root: { id: 'root-library', kind: 'library', label: '实验库' },
      },
    ])
    expect(onBackA).not.toHaveBeenCalled()
    expect(onBackB).toHaveBeenCalledTimes(1)

    // A's snapshot was cleared BEFORE child's useLayoutEffect saved B's snapshot, so B's snapshot survives!
    expect(sharedMemory.clearSpy).toHaveBeenCalledTimes(1)
    expect(sharedMemory.peek()).toMatchObject({
      sessionKey: 'acct-p17-b',
      routeStack: [{ id: 'root-library', kind: 'library', label: '实验库' }],
    })
    expect(onLifecycleB).toHaveBeenCalledWith({
      kind: 'session-reset',
      sessionKey: 'acct-p17-b',
    })
    expect(onLifecycleA).not.toHaveBeenCalledWith({
      kind: 'session-reset',
      sessionKey: 'acct-p17-b',
    })

    // Also verify switching snapshotStore (storeA -> storeB) in child useLayoutEffect writes B to storeB (not stale storeA)
    const storeA = createMemorySnapshotStore()
    const storeB = createMemorySnapshotStore()

    function StoreSwitchChild({
      sessionKey,
      handle,
    }: {
      sessionKey: string
      handle: MobileNavigationHandle
    }) {
      useLayoutEffect(() => {
        if (sessionKey === 'acct-store-b') {
          handle.pause('2026-12-23T19:12:00Z', 'store-b-pause')
        }
      }, [sessionKey, handle])
      return null
    }

    const storeRef = createRef<MobileNavigationHandle>()
    const storeView = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-store-a"
          snapshotStore={storeA.store}
          controllerRef={storeRef}
        >
          {({ handle }) => <StoreSwitchChild sessionKey="acct-store-a" handle={handle} />}
        </MobileNavigationShell>
      </StrictMode>,
    )
    act(() => {
      storeRef.current?.pause('2026-12-23T19:11:00Z', 'store-a-pause')
    })
    expect(storeA.peek()).toMatchObject({ sessionKey: 'acct-store-a' })

    storeView.rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-store-b"
          snapshotStore={storeB.store}
          controllerRef={storeRef}
        >
          {({ handle }) => <StoreSwitchChild sessionKey="acct-store-b" handle={handle} />}
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(storeA.clearSpy).toHaveBeenCalledTimes(1)
    expect(storeA.peek()).toBeUndefined()
    expect(storeB.saveSpy).toHaveBeenCalledTimes(1)
    expect(storeB.peek()).toMatchObject({ sessionKey: 'acct-store-b' })
    storeView.unmount()

    // Also verify boot.bootEffect is never delivered to Account B or re-delivered on A -> B -> A
    const bootEffectsA = vi.fn<(effect: LifecycleEffect) => void>()
    const bootEffectsB = vi.fn<(effect: LifecycleEffect) => void>()
    const bootView = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-boot-a"
          initialSnapshot={{ format: 'wrong-boot-format' }}
          onLifecycleEffect={bootEffectsA}
        >
          <div>boot a</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(bootEffectsA).toHaveBeenCalledTimes(1)
    expect(bootEffectsA).toHaveBeenLastCalledWith({
      kind: 'rejected-snapshot',
      reason: 'invalid_format',
    })

    bootView.rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-boot-b"
          initialSnapshot={{ format: 'wrong-boot-format' }}
          onLifecycleEffect={bootEffectsB}
        >
          <div>boot b</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(bootEffectsB).toHaveBeenCalledTimes(1)
    expect(bootEffectsB).toHaveBeenLastCalledWith({
      kind: 'session-reset',
      sessionKey: 'acct-boot-b',
    })

    bootView.rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-boot-a"
          initialSnapshot={{ format: 'wrong-boot-format' }}
          onLifecycleEffect={bootEffectsA}
        >
          <div>boot a again</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(bootEffectsA).toHaveBeenCalledTimes(2)
    expect(bootEffectsA).toHaveBeenLastCalledWith({
      kind: 'session-reset',
      sessionKey: 'acct-boot-a',
    })
    bootView.unmount()
  })
})

describe('REQ-N08-01 shell & lifecycle regressions', () => {
  test('1: stale handle from session 甲 cannot inspect, mutate, pause, or settle session 乙 in StrictMode', () => {
    const memory = createMemorySnapshotStore()
    const ref = createRef<MobileNavigationHandle>()
    const onLifecycleEffect = vi.fn<(effect: LifecycleEffect) => void>()
    const onCaptureIntentResolved = vi.fn<
      (effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void
    >()

    const { rerender } = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-jia"
          snapshotStore={memory.store}
          controllerRef={ref}
          onLifecycleEffect={onLifecycleEffect}
          onCaptureIntentResolved={onCaptureIntentResolved}
        >
          <div>session host</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    const handleA = ref.current
    expect(handleA).not.toBeNull()
    if (!handleA) return

    // Switch in-place 甲 -> 乙
    rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-yi"
          snapshotStore={memory.store}
          controllerRef={ref}
          onLifecycleEffect={onLifecycleEffect}
          onCaptureIntentResolved={onCaptureIntentResolved}
        >
          <div>session host</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    const handleB = ref.current
    expect(handleB).not.toBeNull()
    expect(handleB).not.toBe(handleA)
    if (!handleB) return

    onLifecycleEffect.mockClear()
    memory.saveSpy.mockClear()

    // Populate 乙 with dirty draft + pending capture intent
    act(() => {
      handleB.pushRoute({
        id: 'yi-draft-1',
        kind: 'quick-capture',
        label: '乙草稿页',
        draftId: 'draft-yi-1',
        dirty: true,
      })
      const started = handleB.startCaptureIntent({
        intentId: 'intent-yi-1',
        kind: 'camera-append',
        draftId: 'draft-yi-1',
        routeId: 'yi-draft-1',
        startedAt: '2026-12-23T19:20:00Z',
      })
      expect(started).toBe(true)
    })

    // handleA.getState() does NOT mutate stateRef and does NOT leak 乙's live state
    const staleStateA = handleA.getState()
    expect(staleStateA.sessionKey).toBe('acct-jia')
    expect(staleStateA.routeStack.map((r) => r.id)).toEqual(['root-workbench'])
    expect(staleStateA.pendingCaptureIntent).toBeNull()

    expect(handleB.getState().sessionKey).toBe('acct-yi')
    expect(handleB.getState().routeStack.map((r) => r.id)).toEqual(['root-workbench', 'yi-draft-1'])
    expect(handleB.getState().routeStack[1]?.dirty).toBe(true)
    expect(handleB.getState().pendingCaptureIntent?.intentId).toBe('intent-yi-1')

    // handleA.pushRoute and handleA.pause leave 乙 untouched and call store.save 0 times
    let stalePauseEffect: LifecycleEffect | undefined
    act(() => {
      handleA.pushRoute({
        id: 'jia-intrude',
        kind: 'record-detail',
        label: '甲闯入页',
      })
      stalePauseEffect = handleA.pause('2026-12-23T19:21:00Z', 'p-jia-stale')
    })
    expect(stalePauseEffect).toEqual({ kind: 'none' })
    expect(memory.saveSpy).not.toHaveBeenCalled()
    expect(onLifecycleEffect).not.toHaveBeenCalled()
    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('乙草稿页')
    expect(handleB.getState().routeStack.map((r) => r.id)).toEqual(['root-workbench', 'yi-draft-1'])

    // handleA.resolveCaptureIntent returns stale_session and leaves 乙's dirty draft & intent intact
    let staleResolveEffect: CaptureIntentResolutionEffect | undefined
    act(() => {
      staleResolveEffect = handleA.resolveCaptureIntent('intent-yi-1', 'acct-yi', {
        status: 'completed',
        receiptCount: 2,
      })
    })
    expect(staleResolveEffect).toEqual({ accepted: false, reason: 'stale_session' })
    expect(onCaptureIntentResolved).not.toHaveBeenCalled()
    expect(handleB.getState().routeStack.map((r) => r.id)).toEqual(['root-workbench', 'yi-draft-1'])
    expect(handleB.getState().routeStack[1]?.dirty).toBe(true)
    expect(handleB.getState().pendingCaptureIntent?.intentId).toBe('intent-yi-1')
    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('乙草稿页')
    expect(screen.getByTestId('mobile-nav-dirty-badge').textContent).toBe('未保存')
  })

  test('2: round-trip stale handle (甲 -> 乙 -> 甲) cannot dirty-flip, read, or back-pop gen 3 route with identical route id', () => {
    const ref = createRef<MobileNavigationHandle>()
    const onBackEffect = vi.fn<(effect: BackHandlingEffect) => void>()
    const onRootExit = vi.fn()
    const onRoutePopped = vi.fn()
    const onDiscardConfirmed = vi.fn()

    const renderShell = (sessionKey: string) => (
      <StrictMode>
        <MobileNavigationShell
          sessionKey={sessionKey}
          controllerRef={ref}
          onBackEffect={onBackEffect}
          onRootExit={onRootExit}
          onRoutePopped={onRoutePopped}
          onDiscardConfirmed={onDiscardConfirmed}
        >
          <div>roundtrip body</div>
        </MobileNavigationShell>
      </StrictMode>
    )

    const { rerender } = render(renderShell('acct-jia'))
    const oldHandleA = ref.current
    expect(oldHandleA).not.toBeNull()
    if (!oldHandleA) return

    rerender(renderShell('acct-yi'))
    rerender(renderShell('acct-jia'))

    const newHandleA = ref.current
    expect(newHandleA).not.toBeNull()
    expect(newHandleA).not.toBe(oldHandleA)
    if (!newHandleA) return

    // Push gen 3 dirty draft with exact same route id 'quick-same-id'
    act(() => {
      newHandleA.pushRoute({
        id: 'quick-same-id',
        kind: 'quick-capture',
        label: '新甲草稿',
        draftId: 'draft-gen3',
        dirty: true,
      })
    })
    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('新甲草稿')
    expect(screen.getByTestId('mobile-nav-dirty-badge').textContent).toBe('未保存')

    // oldHandleA.setRouteDirty does NOT mark gen 3's draft clean
    act(() => {
      oldHandleA.setRouteDirty('quick-same-id', false)
    })
    expect(newHandleA.getState().routeStack[1]?.dirty).toBe(true)
    expect(screen.getByTestId('mobile-nav-dirty-badge').textContent).toBe('未保存')

    // oldHandleA.getState() does NOT leak gen 3's new dirty draft
    const oldRead = oldHandleA.getState()
    expect(oldRead.sessionKey).toBe('acct-jia')
    expect(oldRead.routeStack.map((r) => r.id)).toEqual(['root-workbench'])
    expect(oldRead.routeStack.some((r) => r.id === 'quick-same-id')).toBe(false)

    // oldHandleA.handleBack() returns ignored-stale with 0 callbacks
    let staleBack: BackHandlingEffect | undefined
    act(() => {
      staleBack = oldHandleA.handleBack('stale-roundtrip-back')
    })
    expect(staleBack).toEqual({ kind: 'ignored-stale' })
    expect(onBackEffect).not.toHaveBeenCalled()
    expect(onRootExit).not.toHaveBeenCalled()
    expect(onRoutePopped).not.toHaveBeenCalled()
    expect(onDiscardConfirmed).not.toHaveBeenCalled()
    expect(newHandleA.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      'quick-same-id',
    ])
    expect(newHandleA.getState().discardPrompt).toBeNull()
  })

  test('3: post-unmount stale handle triggers zero host callbacks and returns inert values in StrictMode', () => {
    const memory = createMemorySnapshotStore()
    const ref = createRef<MobileNavigationHandle>()
    const onBackEffect = vi.fn<(effect: BackHandlingEffect) => void>()
    const onRootExit = vi.fn()
    const onLifecycleEffect = vi.fn<(effect: LifecycleEffect) => void>()
    const onOverlayClosed = vi.fn()
    const onCaptureIntentResolved = vi.fn()
    const onCaptureIntentCancelled = vi.fn()

    const { unmount } = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-unmount"
          snapshotStore={memory.store}
          controllerRef={ref}
          onBackEffect={onBackEffect}
          onRootExit={onRootExit}
          onLifecycleEffect={onLifecycleEffect}
          onOverlayClosed={onOverlayClosed}
          onCaptureIntentResolved={onCaptureIntentResolved}
          onCaptureIntentCancelled={onCaptureIntentCancelled}
        >
          <div>unmount test body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    const staleHandle = ref.current
    expect(staleHandle).not.toBeNull()
    if (!staleHandle) return

    // Seed active route, overlay, and pending intent before unmount
    act(() => {
      staleHandle.pushRoute({
        id: 'sub-before-unmount',
        kind: 'quick-capture',
        label: '卸载前草稿',
        draftId: 'draft-unmount',
        dirty: true,
      })
      staleHandle.openOverlay({ id: 'ov-unmount', label: '卸载前弹层' })
      staleHandle.startCaptureIntent({
        intentId: 'int-unmount',
        kind: 'camera-append',
        draftId: 'draft-unmount',
        routeId: 'sub-before-unmount',
        startedAt: '2026-12-23T19:25:00Z',
      })
    })

    onBackEffect.mockClear()
    onRootExit.mockClear()
    onLifecycleEffect.mockClear()
    onOverlayClosed.mockClear()
    onCaptureIntentResolved.mockClear()
    onCaptureIntentCancelled.mockClear()
    memory.saveSpy.mockClear()

    unmount()

    expect(staleHandle.handleBack('after-unmount-back')).toEqual({ kind: 'ignored-stale' })
    expect(staleHandle.pause('2026-12-23T19:26:00Z', 'after-unmount-pause')).toEqual({
      kind: 'none',
    })
    expect(staleHandle.resume('after-unmount-resume')).toEqual({ kind: 'none' })
    expect(
      staleHandle.restoreSnapshot({
        format: 'eln-mobile-nav/1',
        sessionKey: 'acct-unmount',
        routeStack: [{ id: 'root-workbench', kind: 'workbench', label: '工作台' }],
        pendingCaptureIntent: null,
      }),
    ).toEqual({ kind: 'none' })
    expect(staleHandle.closeOverlay('ov-unmount')).toBeUndefined()
    expect(
      staleHandle.startCaptureIntent({
        intentId: 'int-after-unmount',
        kind: 'album-pick',
        draftId: 'draft-unmount',
        routeId: 'sub-before-unmount',
        startedAt: '2026-12-23T19:26:10Z',
      }),
    ).toBe(false)
    expect(
      staleHandle.resolveCaptureIntent('int-unmount', 'acct-unmount', {
        status: 'completed',
        receiptCount: 1,
      }),
    ).toEqual({ accepted: false, reason: 'stale_session' })
    expect(staleHandle.dismissRecoveredIntent()).toBeUndefined()
    expect(
      staleHandle.pushRoute({
        id: 'route-after-unmount',
        kind: 'record-detail',
        label: '卸载后路由',
      }),
    ).toBeUndefined()

    const fallbackState = staleHandle.getState()
    expect(fallbackState.sessionKey).toBe('acct-unmount')
    expect(fallbackState.routeStack.map((r) => r.id)).toEqual(['root-workbench'])
    expect(fallbackState.overlays).toEqual([])
    expect(fallbackState.pendingCaptureIntent).toBeNull()

    expect(onBackEffect).not.toHaveBeenCalled()
    expect(onRootExit).not.toHaveBeenCalled()
    expect(onLifecycleEffect).not.toHaveBeenCalled()
    expect(onOverlayClosed).not.toHaveBeenCalled()
    expect(onCaptureIntentResolved).not.toHaveBeenCalled()
    expect(onCaptureIntentCancelled).not.toHaveBeenCalled()
    expect(memory.saveSpy).not.toHaveBeenCalled()
  })

  test('4: multi-dirty UI cascade in Shell prompts preview then advances to fast-note with keep-editing and second confirm', async () => {
    const user = userEvent.setup()
    const ref = createRef<MobileNavigationHandle>()
    const onDiscardConfirmed = vi.fn<(route: MobileRouteEntry) => void>()

    const libraryRoot: MobileRouteEntry = {
      id: 'root-library',
      kind: 'library',
      label: '实验库',
    }
    const dirtyFastNote: MobileRouteEntry = {
      id: 'fast-note-1',
      kind: 'quick-capture',
      label: '快速笔记',
      draftId: 'draft-cascade-1',
      dirty: true,
    }
    const dirtyPreview: MobileRouteEntry = {
      id: 'preview-1',
      kind: 'capture-preview',
      label: '拍照预览',
      draftId: 'draft-cascade-1',
      dirty: true,
    }

    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-cascade"
          controllerRef={ref}
          onDiscardConfirmed={onDiscardConfirmed}
        >
          <div>cascade body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    const handle = ref.current
    expect(handle).not.toBeNull()
    if (!handle) return

    act(() => {
      handle.pushRoute(dirtyFastNote)
      handle.pushRoute(dirtyPreview)
      handle.requestNavigate(libraryRoot)
    })

    // Dialog asks about dirtyPreview first
    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()
    expect(screen.getByText(/「拍照预览」有尚未写入本机草稿的内容/)).toBeTruthy()
    expect(screen.getByText('即将切换至「实验库」')).toBeTruthy()

    // Click 放弃并离开 ONCE -> discards dirtyPreview ONLY, keeps dirtyFastNote, advances dialog
    await user.click(screen.getByRole('button', { name: '放弃并离开' }))

    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1)
    expect(onDiscardConfirmed.mock.calls[0]?.[0]?.id).toBe(dirtyPreview.id)
    expect(handle.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      dirtyFastNote.id,
    ])
    expect(handle.getState().routeStack[1]?.dirty).toBe(true)
    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()
    expect(screen.getByText(/「快速笔记」有尚未写入本机草稿的内容/)).toBeTruthy()
    // P2-2: Focus resets back to safe 继续编辑 button so accidental double-Enter cannot drop parent
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '继续编辑' }))

    // Click 继续编辑 -> closes dialog and keeps dirtyFastNote intact
    await user.click(screen.getByRole('button', { name: '继续编辑' }))

    expect(screen.queryByRole('heading', { name: '离开前确认未保存内容' })).toBeNull()
    expect(handle.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      dirtyFastNote.id,
    ])
    expect(handle.getState().routeStack[1]?.dirty).toBe(true)
    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('快速笔记')
    expect(screen.getByTestId('mobile-nav-dirty-badge').textContent).toBe('未保存')
    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1)

    // Reopen & click 放弃并离开 -> lands on LIBRARY_ROOT and fires onDiscardConfirmed for dirtyFastNote
    act(() => {
      handle.requestNavigate(libraryRoot)
    })
    expect(screen.getByText(/「快速笔记」有尚未写入本机草稿的内容/)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '放弃并离开' }))

    expect(onDiscardConfirmed).toHaveBeenCalledTimes(2)
    expect(onDiscardConfirmed.mock.calls[1]?.[0]?.id).toBe(dirtyFastNote.id)
    expect(handle.getState().routeStack).toEqual([libraryRoot])
    expect(screen.getByTestId('mobile-nav-route-title').textContent).toBe('实验库')
    expect(screen.queryByRole('heading', { name: '离开前确认未保存内容' })).toBeNull()
  })

  test('5: runtime restoreSnapshot protects live dirty draft & intent on invalid/cross-session input and blocks settled intent replay', () => {
    // Cold boot with {} still resets safely to root
    const coldRef = createRef<MobileNavigationHandle>()
    const onColdLifecycle = vi.fn<(effect: LifecycleEffect) => void>()
    const coldView = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-rt-cold"
          initialSnapshot={{}}
          controllerRef={coldRef}
          onLifecycleEffect={onColdLifecycle}
        >
          <div>cold boot</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(onColdLifecycle).toHaveBeenCalledWith({
      kind: 'rejected-snapshot',
      reason: 'invalid_format',
    })
    expect(coldRef.current?.getState().routeStack.map((r) => r.id)).toEqual(['root-workbench'])
    coldView.unmount()

    // Runtime restoreSnapshot tests
    const memory = createMemorySnapshotStore()
    const ref = createRef<MobileNavigationHandle>()
    const onLifecycle = vi.fn<(effect: LifecycleEffect) => void>()
    const onResolved = vi.fn<
      (effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void
    >()

    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-rt-live"
          snapshotStore={memory.store}
          controllerRef={ref}
          onLifecycleEffect={onLifecycle}
          onCaptureIntentResolved={onResolved}
        >
          <div>runtime restore body</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    const handle = ref.current
    expect(handle).not.toBeNull()
    if (!handle) return

    act(() => {
      handle.pushRoute({
        id: 'rt-dirty-draft',
        kind: 'quick-capture',
        label: '运行态草稿',
        draftId: 'draft-rt-1',
        dirty: true,
      })
      const started = handle.startCaptureIntent({
        intentId: 'int-1',
        kind: 'camera-append',
        draftId: 'draft-rt-1',
        routeId: 'rt-dirty-draft',
        startedAt: '2026-12-23T19:30:00Z',
      })
      expect(started).toBe(true)
    })

    // Invalid {} snapshot emits rejected-snapshot and keeps live dirty draft + pending intent intact
    let emptyEff: LifecycleEffect | undefined
    act(() => {
      emptyEff = handle.restoreSnapshot({})
    })
    expect(emptyEff).toEqual({ kind: 'rejected-snapshot', reason: 'invalid_format' })
    expect(onLifecycle).toHaveBeenLastCalledWith({
      kind: 'rejected-snapshot',
      reason: 'invalid_format',
    })
    expect(handle.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      'rt-dirty-draft',
    ])
    expect(handle.getState().routeStack[1]?.dirty).toBe(true)
    expect(handle.getState().pendingCaptureIntent?.intentId).toBe('int-1')

    // Cross-session snapshot emits rejected-snapshot and keeps live dirty draft + pending intent intact
    let crossEff: LifecycleEffect | undefined
    act(() => {
      crossEff = handle.restoreSnapshot({
        format: 'eln-mobile-nav/1',
        sessionKey: 'acct-other-session',
        routeStack: [{ id: 'root-library', kind: 'library', label: '实验库' }],
        pendingCaptureIntent: null,
      })
    })
    expect(crossEff).toEqual({ kind: 'rejected-snapshot', reason: 'session_mismatch' })
    expect(onLifecycle).toHaveBeenLastCalledWith({
      kind: 'rejected-snapshot',
      reason: 'session_mismatch',
    })
    expect(handle.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      'rt-dirty-draft',
    ])
    expect(handle.getState().routeStack[1]?.dirty).toBe(true)
    expect(handle.getState().pendingCaptureIntent?.intentId).toBe('int-1')

    // Pause -> resolveCaptureIntent('int-1') -> runtime restoreSnapshot(pausedSnap) -> replay int-1 returns duplicate
    let pauseEff: LifecycleEffect | undefined
    let firstResolve: CaptureIntentResolutionEffect | undefined
    act(() => {
      pauseEff = handle.pause('2026-12-23T19:31:00Z', 'p-rt-1')
      firstResolve = handle.resolveCaptureIntent('int-1', 'acct-rt-live', {
        status: 'completed',
        receiptCount: 2,
      })
    })
    expect(pauseEff?.kind).toBe('paused')
    expect(firstResolve?.accepted).toBe(true)
    expect(onResolved).toHaveBeenCalledTimes(1)
    if (pauseEff?.kind !== 'paused') return
    const pausedSnapshot = pauseEff.snapshot

    let restoreOldEff: LifecycleEffect | undefined
    let replayResolve: CaptureIntentResolutionEffect | undefined
    act(() => {
      restoreOldEff = handle.restoreSnapshot(pausedSnapshot)
      replayResolve = handle.resolveCaptureIntent('int-1', 'acct-rt-live', {
        status: 'completed',
        receiptCount: 2,
      })
    })
    expect(restoreOldEff).toEqual({
      kind: 'rejected-snapshot',
      reason: 'active_state_protected',
    })
    expect(handle.getState().pendingCaptureIntent).toBeNull()
    expect(screen.queryByText('采集恢复等待中')).toBeNull()
    expect(replayResolve).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  test('6a: settlement store.save() failure falls back to clear(), renders recovery warning, preserves draft, and prevents replay on remount', () => {
    let storedSnapshot: unknown
    let saveCalls = 0
    const clearSpy = vi.fn(() => {
      storedSnapshot = undefined
    })
    const diskFullSaveStore: NavigationSnapshotStore = {
      save: vi.fn((snapshot: unknown) => {
        saveCalls += 1
        if (saveCalls === 1) {
          storedSnapshot = snapshot
          return
        }
        throw new Error('ENOSPC: disk full')
      }),
      load: vi.fn(() => storedSnapshot),
      clear: clearSpy,
    }

    const onResolved = vi.fn<
      (effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void
    >()
    const ref1 = createRef<MobileNavigationHandle>()

    const view1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-save-fail-a"
          snapshotStore={diskFullSaveStore}
          controllerRef={ref1}
          onCaptureIntentResolved={onResolved}
        >
          <div>save fail case a</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    act(() => {
      ref1.current?.pushRoute({
        id: 'dirty-draft-a',
        kind: 'quick-capture',
        label: '磁盘满草稿 A',
        draftId: 'draft-fail-a',
        dirty: true,
      })
      ref1.current?.startCaptureIntent({
        intentId: 'int-1',
        kind: 'camera-append',
        draftId: 'draft-fail-a',
        routeId: 'dirty-draft-a',
        startedAt: '2026-12-23T19:35:00Z',
      })
      ref1.current?.pause('2026-12-23T19:36:00Z', 'p-fail-a')
    })
    expect(storedSnapshot).toBeTruthy()

    let resolveEff: CaptureIntentResolutionEffect | undefined
    act(() => {
      resolveEff = ref1.current?.resolveCaptureIntent('int-1', 'acct-save-fail-a', {
        status: 'completed',
        receiptCount: 3,
      })
    })
    expect(resolveEff?.accepted).toBe(true)
    expect(onResolved).toHaveBeenCalledTimes(1)
    expect(clearSpy).toHaveBeenCalledTimes(1)
    expect(storedSnapshot).toBeUndefined()

    const warningBanner = screen.getByTestId('mobile-nav-recovery-warning')
    expect(warningBanner.textContent).toContain('本地恢复快照异常')
    expect(warningBanner.textContent).toContain('原始草稿已保留')
    expect(ref1.current?.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      'dirty-draft-a',
    ])
    expect(ref1.current?.getState().routeStack[1]?.dirty).toBe(true)
    view1.unmount()

    // Remount same session with same store & replay resolveCaptureIntent('int-1', ...)
    const ref2 = createRef<MobileNavigationHandle>()
    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-save-fail-a"
          snapshotStore={diskFullSaveStore}
          controllerRef={ref2}
          onCaptureIntentResolved={onResolved}
        >
          <div>save fail case a remount</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    expect(ref2.current?.getState().pendingCaptureIntent).toBeNull()
    let replayEff: CaptureIntentResolutionEffect | undefined
    act(() => {
      replayEff = ref2.current?.resolveCaptureIntent('int-1', 'acct-save-fail-a', {
        status: 'completed',
        receiptCount: 3,
      })
    })
    expect(replayEff?.accepted).toBe(false)
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  test('6b: when both settlement store.save() and store.clear() throw, intent is quarantined across remount while preserving draft and showing warning', () => {
    let storedSnapshot: unknown
    let saveCalls = 0
    const clearSpy = vi.fn(() => {
      throw new Error('clear failed')
    })
    const doubleFailStore: NavigationSnapshotStore = {
      save: vi.fn((snapshot: unknown) => {
        saveCalls += 1
        if (saveCalls === 1) {
          storedSnapshot = snapshot
          return
        }
        throw new Error('ENOSPC: disk full')
      }),
      load: vi.fn(() => storedSnapshot),
      clear: clearSpy,
    }

    const onResolved = vi.fn<
      (effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void
    >()
    const ref1 = createRef<MobileNavigationHandle>()

    const view1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-save-fail-b"
          snapshotStore={doubleFailStore}
          controllerRef={ref1}
          onCaptureIntentResolved={onResolved}
        >
          <div>save+clear fail case b</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    act(() => {
      ref1.current?.pushRoute({
        id: 'dirty-draft-b',
        kind: 'quick-capture',
        label: '双失败草稿 B',
        draftId: 'draft-fail-b',
        dirty: true,
      })
      ref1.current?.startCaptureIntent({
        intentId: 'int-1',
        kind: 'camera-retake',
        draftId: 'draft-fail-b',
        routeId: 'dirty-draft-b',
        startedAt: '2026-12-23T19:40:00Z',
      })
      ref1.current?.pause('2026-12-23T19:41:00Z', 'p-fail-b')
    })
    expect(storedSnapshot).toBeTruthy()

    let resolveEff: CaptureIntentResolutionEffect | undefined
    act(() => {
      resolveEff = ref1.current?.resolveCaptureIntent('int-1', 'acct-save-fail-b', {
        status: 'completed',
        receiptCount: 1,
      })
    })
    expect(resolveEff?.accepted).toBe(true)
    expect(onResolved).toHaveBeenCalledTimes(1)
    expect(clearSpy).toHaveBeenCalledTimes(1)
    expect(storedSnapshot).toBeTruthy()

    const warning1 = screen.getByTestId('mobile-nav-recovery-warning')
    expect(warning1.textContent).toContain('恢复异常')
    expect(ref1.current?.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      'dirty-draft-b',
    ])
    expect(ref1.current?.getState().routeStack[1]?.dirty).toBe(true)
    view1.unmount()

    // Remount same session with same store: strips quarantined intent, preserves route stack/draft, shows warning
    const ref2 = createRef<MobileNavigationHandle>()
    render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-save-fail-b"
          snapshotStore={doubleFailStore}
          controllerRef={ref2}
          onCaptureIntentResolved={onResolved}
        >
          <div>save+clear fail case b remount</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    const warning2 = screen.getByTestId('mobile-nav-recovery-warning')
    expect(warning2.textContent).toContain('本地恢复快照异常')
    expect(screen.queryByText('采集恢复等待中')).toBeNull()
    expect(ref2.current?.getState().pendingCaptureIntent).toBeNull()
    expect(ref2.current?.getState().recoveredFromLifecycle).toBe(false)
    expect(ref2.current?.getState().routeStack.map((r) => r.id)).toEqual([
      'root-workbench',
      'dirty-draft-b',
    ])
    expect(ref2.current?.getState().routeStack[1]?.dirty).toBe(true)

    // Replaying resolveCaptureIntent('int-1', ...) returns duplicate and onCaptureIntentResolved fires strictly ONCE
    let replayEff: CaptureIntentResolutionEffect | undefined
    act(() => {
      replayEff = ref2.current?.resolveCaptureIntent('int-1', 'acct-save-fail-b', {
        status: 'completed',
        receiptCount: 1,
      })
    })
    expect(replayEff).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  test('P1-2 & P1-3 & P2-3: quarantine survives clear+runtime-restore and fresh store wrapper remounts, session-reset sees attached ref, and warning dismiss preserves focus', async () => {
    const user = userEvent.setup()

    // Path A: save throws -> clear succeeds -> remount seeds settledIntentIds blocking late runtime restoreSnapshot(oldSnap)
    let backingA: unknown
    let saveCountA = 0
    const storeA: NavigationSnapshotStore = {
      save: (snap) => {
        saveCountA += 1
        if (saveCountA === 1) {
          backingA = snap
          return
        }
        throw new Error('disk full')
      },
      load: () => backingA,
      clear: () => {
        backingA = undefined
      },
    }
    const onResolvedA = vi.fn()
    const refA1 = createRef<MobileNavigationHandle>()
    const viewA1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p12-path-a"
          snapshotStore={storeA}
          controllerRef={refA1}
          onCaptureIntentResolved={onResolvedA}
        >
          <div>path a</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    let savedSnapA: unknown
    act(() => {
      refA1.current?.pushRoute({
        id: 'cap-a',
        kind: 'quick-capture',
        label: '草稿 A',
        draftId: 'd-a',
        dirty: true,
      })
      refA1.current?.startCaptureIntent({
        intentId: 'int-path-a',
        kind: 'camera-append',
        draftId: 'd-a',
        routeId: 'cap-a',
        startedAt: '2026-12-23T19:55:00Z',
      })
      const p = refA1.current?.pause('2026-12-23T19:55:01Z', 'p-a')
      if (p?.kind === 'paused') savedSnapA = p.snapshot
      refA1.current?.resolveCaptureIntent('int-path-a', 'acct-p12-path-a', {
        status: 'completed',
        receiptCount: 1,
      })
    })
    expect(onResolvedA).toHaveBeenCalledTimes(1)
    // Dismiss warning button moves focus to an in-DOM control, never document.body (P2-3)
    await user.click(screen.getByRole('button', { name: '知道了' }))
    expect(screen.queryByTestId('mobile-nav-recovery-warning')).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
    viewA1.unmount()

    const refA2 = createRef<MobileNavigationHandle>()
    const viewA2 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p12-path-a"
          snapshotStore={storeA}
          controllerRef={refA2}
          onCaptureIntentResolved={onResolvedA}
        >
          <div>path a remount</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    let replayAfterRuntimeRestore: CaptureIntentResolutionEffect | undefined
    act(() => {
      refA2.current?.restoreSnapshot(savedSnapA)
      replayAfterRuntimeRestore = refA2.current?.resolveCaptureIntent(
        'int-path-a',
        'acct-p12-path-a',
        { status: 'completed', receiptCount: 1 },
      )
    })
    expect(replayAfterRuntimeRestore).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onResolvedA).toHaveBeenCalledTimes(1)
    viewA2.unmount()

    // Path B: save AND clear both throw -> remount with brand-new wrapper object over same backing storage
    let backingB: unknown
    const makeDoubleFailWrapper = (allowFirstSave: boolean): NavigationSnapshotStore => {
      let count = 0
      return {
        save: (snap) => {
          count += 1
          if (allowFirstSave && count === 1) {
            backingB = snap
            return
          }
          throw new Error('disk full')
        },
        load: () => backingB,
        clear: () => {
          throw new Error('clear failed')
        },
      }
    }
    const onResolvedB = vi.fn()
    const refB1 = createRef<MobileNavigationHandle>()
    const viewB1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p12-path-b"
          snapshotStore={makeDoubleFailWrapper(true)}
          controllerRef={refB1}
          onCaptureIntentResolved={onResolvedB}
        >
          <div>path b</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    act(() => {
      refB1.current?.pushRoute({
        id: 'cap-b',
        kind: 'quick-capture',
        label: '草稿 B',
        draftId: 'd-b',
        dirty: true,
      })
      refB1.current?.startCaptureIntent({
        intentId: 'int-path-b',
        kind: 'album-pick',
        draftId: 'd-b',
        routeId: 'cap-b',
        startedAt: '2026-12-23T19:56:00Z',
      })
      refB1.current?.pause('2026-12-23T19:56:01Z', 'p-b')
      refB1.current?.resolveCaptureIntent('int-path-b', 'acct-p12-path-b', {
        status: 'completed',
        receiptCount: 2,
      })
    })
    expect(onResolvedB).toHaveBeenCalledTimes(1)
    viewB1.unmount()

    const refB2 = createRef<MobileNavigationHandle>()
    const viewB2 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p12-path-b"
          snapshotStore={makeDoubleFailWrapper(false)}
          controllerRef={refB2}
          onCaptureIntentResolved={onResolvedB}
        >
          <div>path b new wrapper</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(refB2.current?.getState().pendingCaptureIntent).toBeNull()
    expect(screen.getByTestId('mobile-nav-recovery-warning')).toBeTruthy()
    let replayB: CaptureIntentResolutionEffect | undefined
    act(() => {
      replayB = refB2.current?.resolveCaptureIntent('int-path-b', 'acct-p12-path-b', {
        status: 'completed',
        receiptCount: 2,
      })
    })
    expect(replayB).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onResolvedB).toHaveBeenCalledTimes(1)
    viewB2.unmount()

    // P1-3: onLifecycleEffect('session-reset') sees attached ref.current pointing to new session handle
    const navRef = createRef<MobileNavigationHandle>()
    let sessionObservedInsideCallback: string | null = null
    const viewP13 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p13-first"
          ref={navRef}
          onLifecycleEffect={(eff) => {
            if (eff.kind === 'session-reset') {
              sessionObservedInsideCallback = navRef.current?.getState().sessionKey ?? null
            }
          }}
        >
          <div>p13</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    viewP13.rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-p13-second"
          ref={navRef}
          onLifecycleEffect={(eff) => {
            if (eff.kind === 'session-reset') {
              sessionObservedInsideCallback = navRef.current?.getState().sessionKey ?? null
            }
          }}
        >
          <div>p13</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(sessionObservedInsideCallback).toBe('acct-p13-second')
    viewP13.unmount()
  })

  test('REQ-N08-02 Probe 1 & 2: runtime old root snapshot preserves dirty input & settles live shot, and writable-store remount never resurrects completed intent via old paused snapshot', async () => {
    const user = userEvent.setup()

    // Probe 1: root pause -> resume -> dirty quick-note + live shot + typed input -> restoreSnapshot(oldRootSnap)
    const ref1 = createRef<MobileNavigationHandle>()
    const onResolved1 = vi.fn<
      (effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void
    >()
    const mem1 = createMemorySnapshotStore()

    const view1 = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-req-n08-02-p1"
          snapshotStore={mem1.store}
          controllerRef={ref1}
          onCaptureIntentResolved={onResolved1}
        >
          {({ activeRoute }) =>
            activeRoute.id === 'dirty-quick-p1' ? (
              <input type="text" aria-label="快记输入" data-testid="probe1-input" />
            ) : (
              <div>root</div>
            )
          }
        </MobileNavigationShell>
      </StrictMode>,
    )

    let rootPausedSnap: unknown
    act(() => {
      const p = ref1.current?.pause('2026-12-24T00:10:00Z', 'p-root-1')
      if (p?.kind === 'paused') rootPausedSnap = p.snapshot
      ref1.current?.resume('r-root-1')
      ref1.current?.pushRoute({
        id: 'dirty-quick-p1',
        kind: 'quick-capture',
        label: '快记',
        draftId: 'draft-p1',
        dirty: true,
      })
      const started = ref1.current?.startCaptureIntent({
        intentId: 'shot-p1',
        kind: 'camera-append',
        draftId: 'draft-p1',
        routeId: 'dirty-quick-p1',
        startedAt: '2026-12-24T00:10:05Z',
      })
      expect(started).toBe(true)
    })

    const inputEl = screen.getByTestId('probe1-input') as HTMLInputElement
    await user.type(inputEl, '合成实验快记内容')
    expect(inputEl.value).toBe('合成实验快记内容')

    // Stale valid same-session root snapshot MUST be rejected without unmounting input or cancelling shot-p1
    let rejectEff: LifecycleEffect | undefined
    act(() => {
      rejectEff = ref1.current?.restoreSnapshot(rootPausedSnap)
    })
    expect(rejectEff).toEqual({
      kind: 'rejected-snapshot',
      reason: 'active_state_protected',
    })
    expect(screen.getByTestId('probe1-input')).toBe(inputEl)
    expect(inputEl.value).toBe('合成实验快记内容')
    expect(ref1.current?.getState().pendingCaptureIntent?.intentId).toBe('shot-p1')

    // Active shot MUST still settle normally!
    let settledEff: CaptureIntentResolutionEffect | undefined
    act(() => {
      settledEff = ref1.current?.resolveCaptureIntent('shot-p1', 'acct-req-n08-02-p1', {
        status: 'completed',
        receiptCount: 2,
      })
    })
    expect(settledEff?.accepted).toBe(true)
    expect(onResolved1).toHaveBeenCalledTimes(1)
    view1.unmount()

    // Probe 2: writable store -> pause saves snapshot -> settle fires once -> unmount -> remount same store & session ->
    // verify no pending intent -> feed old paused snapshot + same completion receipt -> total callbacks strictly 1!
    const mem2 = createMemorySnapshotStore()
    const onResolved2 = vi.fn<
      (effect: Extract<CaptureIntentResolutionEffect, { accepted: true }>) => void
    >()
    const ref2a = createRef<MobileNavigationHandle>()
    const view2a = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-req-n08-02-p2"
          snapshotStore={mem2.store}
          controllerRef={ref2a}
          onCaptureIntentResolved={onResolved2}
        >
          <div>probe 2 mount 1</div>
        </MobileNavigationShell>
      </StrictMode>,
    )

    let pausedSnapWithIntent: unknown
    act(() => {
      ref2a.current?.pushRoute({
        id: 'cap-p2',
        kind: 'quick-capture',
        label: '连拍页',
        draftId: 'draft-p2',
        dirty: false,
      })
      ref2a.current?.startCaptureIntent({
        intentId: 'shot-p2',
        kind: 'camera-append',
        draftId: 'draft-p2',
        routeId: 'cap-p2',
        startedAt: '2026-12-24T00:11:00Z',
      })
      const p = ref2a.current?.pause('2026-12-24T00:11:01Z', 'p-p2')
      if (p?.kind === 'paused') pausedSnapWithIntent = p.snapshot
      const settled = ref2a.current?.resolveCaptureIntent('shot-p2', 'acct-req-n08-02-p2', {
        status: 'completed',
        receiptCount: 3,
      })
      expect(settled?.accepted).toBe(true)
    })
    expect(onResolved2).toHaveBeenCalledTimes(1)
    view2a.unmount()

    // Remount with SAME writable store and SAME sessionKey
    const ref2b = createRef<MobileNavigationHandle>()
    const view2b = render(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-req-n08-02-p2"
          snapshotStore={mem2.store}
          controllerRef={ref2b}
          onCaptureIntentResolved={onResolved2}
        >
          <div>probe 2 mount 2</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    expect(ref2b.current?.getState().pendingCaptureIntent).toBeNull()

    // Feeding the older paused snapshot + replaying completion MUST NOT resurrect shot-p2 or fire a 2nd callback!
    let replayAfterRemount: CaptureIntentResolutionEffect | undefined
    act(() => {
      ref2b.current?.restoreSnapshot(pausedSnapWithIntent)
      replayAfterRemount = ref2b.current?.resolveCaptureIntent('shot-p2', 'acct-req-n08-02-p2', {
        status: 'completed',
        receiptCount: 3,
      })
    })
    expect(ref2b.current?.getState().pendingCaptureIntent).toBeNull()
    expect(replayAfterRemount).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onResolved2).toHaveBeenCalledTimes(1)

    // In-place A -> B -> A session switch on the same store must ALSO block replaying shot-p2
    view2b.rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-req-n08-02-other"
          snapshotStore={mem2.store}
          controllerRef={ref2b}
          onCaptureIntentResolved={onResolved2}
        >
          <div>probe 2 switched B</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    view2b.rerender(
      <StrictMode>
        <MobileNavigationShell
          sessionKey="acct-req-n08-02-p2"
          snapshotStore={mem2.store}
          controllerRef={ref2b}
          onCaptureIntentResolved={onResolved2}
        >
          <div>probe 2 switched back A</div>
        </MobileNavigationShell>
      </StrictMode>,
    )
    let replayAfterLoop: CaptureIntentResolutionEffect | undefined
    act(() => {
      ref2b.current?.restoreSnapshot(pausedSnapWithIntent)
      replayAfterLoop = ref2b.current?.resolveCaptureIntent('shot-p2', 'acct-req-n08-02-p2', {
        status: 'completed',
        receiptCount: 3,
      })
    })
    expect(ref2b.current?.getState().pendingCaptureIntent).toBeNull()
    expect(replayAfterLoop).toEqual({ accepted: false, reason: 'duplicate' })
    expect(onResolved2).toHaveBeenCalledTimes(1)
    view2b.unmount()
  })
})
