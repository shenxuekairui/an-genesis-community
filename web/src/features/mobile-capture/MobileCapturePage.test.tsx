// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode, createRef } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createMockDraftPort } from './draft-port.fixture.ts'
import type { Session } from '../../../../contracts/core.ts'
import type { DraftSnapshot } from '../../../../contracts/drafts.ts'
import { exampleSession } from '../../../../contracts/examples.ts'
import { buildSessionScopeKey, createDraftId } from '../capture/index.ts'
import type { NavigationSnapshotStore } from '../mobile-navigation/index.ts'
import { MobileCapturePage } from './MobileCapturePage.tsx'
import { createSyntheticPngFile, mountMobileCaptureHarness } from './harness.ts'
import * as mobileCaptureBarrel from './index.ts'
import type {
  MobileCaptureActionBinding,
  MobileCaptureForwardedAction,
  MobileCaptureHandle,
  MobileCaptureNativeAction,
  MobileCaptureSnapshot,
  MobileCaptureSnapshotStore,
} from './types.ts'

afterEach(() => {
  cleanup()
})

// jsdom omits Blob.prototype.arrayBuffer(), which real browsers and Node support natively.
if (typeof Blob !== 'undefined' && typeof Blob.prototype.arrayBuffer !== 'function') {
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    writable: true,
    value: function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          if (reader.result instanceof ArrayBuffer) {
            resolve(reader.result)
          } else {
            reject(new Error('Expected ArrayBuffer from FileReader'))
          }
        }
        reader.onerror = () => {
          reject(reader.error ?? new Error('Failed to read Blob'))
        }
        reader.readAsArrayBuffer(this)
      })
    },
  })
}

const SESSION_A: Session = { ...exampleSession }
const SESSION_B: Session = {
  ...exampleSession,
  userId: '00000000-0000-4000-8000-000000000081',
  spaceId: '00000000-0000-4000-8000-000000000082',
}

function createMemoryNavStore(): NavigationSnapshotStore {
  let stored: unknown = null
  return {
    save: (snap) => {
      stored = snap
    },
    load: () => stored,
    clear: () => {
      stored = null
    },
  }
}

function createMemoryCaptureStore(): MobileCaptureSnapshotStore {
  let stored: unknown = null
  return {
    save: (snap) => {
      stored = snap
    },
    load: () => stored,
    clear: () => {
      stored = null
    },
  }
}

function bindingOf(action: MobileCaptureNativeAction): MobileCaptureActionBinding {
  return {
    requestId: action.requestId,
    intentId: action.intentId,
    kind: action.kind,
    sessionScopeKey: action.sessionScopeKey,
    scopeEpoch: action.scopeEpoch,
    draftId: action.draftId,
    requestSeq: action.requestSeq,
    ...(action.kind === 'camera-retake' ? { targetItemId: action.targetItemId } : {}),
  }
}

describe('N12 MobileCapturePage composition and single-forward action controller (StrictMode)', () => {
  test('1. typing text -> continuous multi-page shooting -> cancel 3rd shot -> retake preserves text, order, and selection', async () => {
    const user = userEvent.setup()
    const mockPort = createMockDraftPort()
    const forwarded: MobileCaptureForwardedAction[] = []
    const nativeReqs: MobileCaptureNativeAction[] = []
    const controllerRef = createRef<MobileCaptureHandle>()

    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={mockPort.port}
          controllerRef={controllerRef}
          onForwardAction={(action) => forwarded.push(action)}
          onRequestNativeCapture={(action) => nativeReqs.push(action)}
        />
      </StrictMode>,
    )

    // Type note text in QuickNoteView
    const textarea = screen.getByLabelText('实验快记正文')
    // Commit the IME text in one input event, then type the final unit.
    fireEvent.input(textarea, { target: { value: '苹果酸 pH 2.5 析氢观测 −1.40 ' } })
    await user.type(textarea, 'V')
    expect(controllerRef.current?.getState().text).toBe('苹果酸 pH 2.5 析氢观测 −1.40 V')

    // Continuous shot #1
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    expect(nativeReqs).toHaveLength(1)
    expect(nativeReqs[0]!.kind).toBe('camera-append')

    act(() => {
      const ok = controllerRef.current!.completeNativeCapture(bindingOf(nativeReqs[0]!), [
        createSyntheticPngFile('page-01.png', 'p1'),
      ])
      expect(ok).toBe(true)
    })

    // Replaying exact same binding MUST be rejected (strict one-time settlement)
    act(() => {
      const replay = controllerRef.current!.completeNativeCapture(bindingOf(nativeReqs[0]!), [
        createSyntheticPngFile('page-01-dup.png', 'p1dup'),
      ])
      expect(replay).toBe(false)
    })

    const afterShot1 = controllerRef.current!.getState()
    expect(afterShot1.managedItemCount).toBe(1)
    expect(afterShot1.text).toBe('苹果酸 pH 2.5 析氢观测 −1.40 V')
    const firstItemId = afterShot1.itemIds[0]!

    // Continuous shot #2
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    expect(nativeReqs).toHaveLength(2)
    act(() => {
      expect(
        controllerRef.current!.completeNativeCapture(bindingOf(nativeReqs[1]!), [
          createSyntheticPngFile('page-02.png', 'p2'),
        ]),
      ).toBe(true)
    })

    const afterShot2 = controllerRef.current!.getState()
    expect(afterShot2.managedItemCount).toBe(2)
    const secondItemId = afterShot2.itemIds[1]!

    // Explicitly select page #2 in the selection strip
    await user.click(screen.getByTestId(`mobile-capture-select-item-${secondItemId}`))
    expect(controllerRef.current!.getState().selectedItemId).toBe(secondItemId)

    // Continuous shot #3 -> cancelled by user -> text, both pages, and selectedItemId stay 100% intact
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    expect(nativeReqs).toHaveLength(3)
    act(() => {
      expect(controllerRef.current!.cancelNativeCapture(bindingOf(nativeReqs[2]!))).toBe(true)
    })

    const afterCancel = controllerRef.current!.getState()
    expect(afterCancel.text).toBe('苹果酸 pH 2.5 析氢观测 −1.40 V')
    expect(afterCancel.itemIds).toEqual([firstItemId, secondItemId])
    expect(afterCancel.selectedItemId).toBe(secondItemId)
    expect(afterCancel.pendingNativeAction).toBeNull()

    // Retake selected page #2 -> replaces in-place preserving order and selectedItemId
    await user.click(screen.getByTestId('mobile-capture-retake-selected-btn'))
    expect(nativeReqs).toHaveLength(4)
    expect(nativeReqs[3]!.kind).toBe('camera-retake')
    if (nativeReqs[3]!.kind === 'camera-retake') {
      expect(nativeReqs[3]!.targetItemId).toBe(secondItemId)
    }

    act(() => {
      expect(
        controllerRef.current!.completeNativeCapture(bindingOf(nativeReqs[3]!), [
          createSyntheticPngFile('page-02-retake.png', 'p2r'),
        ]),
      ).toBe(true)
    })

    const afterRetake = controllerRef.current!.getState()
    expect(afterRetake.itemIds).toEqual([firstItemId, secondItemId])
    expect(afterRetake.selectedItemId).toBe(secondItemId)
    expect(afterRetake.text).toBe('苹果酸 pH 2.5 析氢观测 −1.40 V')

    // Save unified draft -> forwards save-draft ONCE with exact text + 2 ordered files
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => {
      expect(mockPort.saveInputs).toHaveLength(1)
    })
    expect(mockPort.saveInputs[0]!.text).toBe('苹果酸 pH 2.5 析氢观测 −1.40 V')
    expect(mockPort.saveInputs[0]!.files.map((f) => f.name)).toEqual([
      'page-01.png',
      'page-02-retake.png',
    ])
    expect(forwarded.filter((a) => a.kind === 'save-draft')).toHaveLength(1)
  })

  test('2. rapid repeated clicks on camera, album, files, save, and cancel-sync forward each action STRICTLY ONCE', async () => {
    const mockPort = createMockDraftPort({ deferSaves: true })
    const forwarded: MobileCaptureForwardedAction[] = []
    const nativeReqs: MobileCaptureNativeAction[] = []
    const controllerRef = createRef<MobileCaptureHandle>()

    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={mockPort.port}
          controllerRef={controllerRef}
          onForwardAction={(action) => forwarded.push(action)}
          onRequestNativeCapture={(action) => nativeReqs.push(action)}
        />
      </StrictMode>,
    )

    // Synchronous multi-click on camera + album + files in the same tick
    const shootBtn = screen.getByTestId('mobile-capture-shoot-btn')
    const albumBtn = screen.getByTestId('mobile-capture-album-btn')
    const filesBtn = screen.getByTestId('mobile-capture-files-btn')
    fireEvent.click(shootBtn)
    fireEvent.click(shootBtn)
    fireEvent.click(shootBtn)
    fireEvent.click(albumBtn)
    fireEvent.click(filesBtn)

    expect(nativeReqs).toHaveLength(1)
    expect(forwarded.filter((a) => a.kind === 'camera-append')).toHaveLength(1)
    expect(forwarded.filter((a) => a.kind === 'album-pick')).toHaveLength(0)

    // Cancel pending shot so save becomes enabled
    act(() => {
      expect(controllerRef.current!.cancelNativeCapture(bindingOf(nativeReqs[0]!))).toBe(true)
    })

    // Type text and fire 4 synchronous clicks across Save buttons
    fireEvent.change(screen.getByLabelText('实验快记正文'), {
      target: { value: '防重复点击测试记录' },
    })
    const topSaveBtn = screen.getByTestId('mobile-capture-save-btn')
    const noteSubmitBtn = screen.getByRole('button', { name: '保存快记' })
    fireEvent.click(topSaveBtn)
    fireEvent.click(topSaveBtn)
    fireEvent.click(noteSubmitBtn)
    fireEvent.click(topSaveBtn)

    await waitFor(() => {
      expect(mockPort.pendingSaves).toHaveLength(1)
    })
    expect(mockPort.saveInputs).toHaveLength(1)
    expect(forwarded.filter((a) => a.kind === 'save-draft')).toHaveLength(1)

    // Resolve save to syncing so cancel-sync button appears, then double-click cancel-sync
    act(() => {
      const s = mockPort.pendingSaves.shift()!
      s.resolve({
        draftId: s.input.draftId,
        version: 1,
        state: { state: 'syncing' },
      })
    })
    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState.state).toBe('syncing')
    })

    let resolveCancel!: () => void
    mockPort.port.cancel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve
        }),
    )
    const cancelBtn = screen.getByTestId('mobile-capture-cancel-op-btn')
    fireEvent.click(cancelBtn)
    fireEvent.click(cancelBtn)
    fireEvent.click(cancelBtn)

    expect(mockPort.port.cancel).toHaveBeenCalledTimes(1)
    expect(forwarded.filter((a) => a.kind === 'cancel-sync')).toHaveLength(1)
    act(() => {
      resolveCancel()
    })
  })

  test('3. rotation / Activity recreation via pause -> remount restores text, title, panel, selection, draftId, and pending capture intent once (and rejects cross-session)', async () => {
    const user = userEvent.setup()
    const mockPort = createMockDraftPort()
    let storedNav: unknown = undefined
    let storedCapture: MobileCaptureSnapshot | undefined = undefined
    const navStore: NavigationSnapshotStore = {
      save: (s) => {
        storedNav = structuredClone(s)
      },
      load: () => (storedNav ? structuredClone(storedNav) : undefined),
      clear: () => {
        storedNav = undefined
      },
    }
    const captureStore: MobileCaptureSnapshotStore = {
      save: (s) => {
        storedCapture = structuredClone(s)
      },
      load: () => (storedCapture ? structuredClone(storedCapture) : undefined),
      clear: () => {
        storedCapture = undefined
      },
    }

    const nativeReqs: MobileCaptureNativeAction[] = []
    const ref1 = createRef<MobileCaptureHandle>()
    const firstRender = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={mockPort.port}
          navSnapshotStore={navStore}
          captureSnapshotStore={captureStore}
          controllerRef={ref1}
          onRequestNativeCapture={(action) => nativeReqs.push(action)}
        />
      </StrictMode>,
    )

    // Expand title, fill title & text, switch to attachments panel, shoot 1 page, select it, start 2nd shot
    await user.click(screen.getByRole('button', { name: '添加可选标题' }))
    await user.type(screen.getByLabelText('可选标题'), '旋转恢复测试标题')
    await user.type(screen.getByLabelText('实验快记正文'), '旋转前正文 −1.50 V')
    await user.click(screen.getByTestId('mobile-capture-tab-attachments'))
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    expect(nativeReqs).toHaveLength(1)

    const retainedFile = createSyntheticPngFile('page-before-rotate.png', 'rot1')
    act(() => {
      expect(ref1.current!.completeNativeCapture(bindingOf(nativeReqs[0]!), [retainedFile])).toBe(
        true,
      )
    })
    const draftIdBefore = ref1.current!.getState().draftId
    const itemIdBefore = ref1.current!.getState().itemIds[0]!
    expect(ref1.current!.getState().selectedItemId).toBe(itemIdBefore)

    // Start shot #2 and pause before Activity rotation/recreation unmount
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    expect(nativeReqs).toHaveLength(2)
    act(() => {
      const pauseEffect = ref1.current!.pause('2026-12-24T08:40:00Z')
      expect(pauseEffect.kind).toBe('paused')
    })

    // Unmount (simulating Android Activity rotation destruction)
    firstRender.unmount()

    // Old handle after unmount MUST return false on late callbacks
    expect(
      ref1.current?.completeNativeCapture(bindingOf(nativeReqs[1]!), [
        createSyntheticPngFile('stale.png'),
      ]) ?? false,
    ).toBe(false)

    // Remount with same session + saved stores + host-retained File handle
    const ref2 = createRef<MobileCaptureHandle>()
    const secondRender = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={mockPort.port}
          initialDraft={{
            text: '',
            items: [
              {
                kind: 'file',
                id: itemIdBefore,
                file: retainedFile,
                name: retainedFile.name,
                bytes: retainedFile.size,
                mediaType: 'image/png',
                origin: 'camera',
                limitStatus: 'within_limit',
                uploadDecision: 'managed',
              },
            ],
          }}
          navSnapshotStore={navStore}
          captureSnapshotStore={captureStore}
          controllerRef={ref2}
        />
      </StrictMode>,
    )

    const restored = ref2.current!.getState()
    expect(restored.draftId).toBe(draftIdBefore)
    expect(restored.title).toBe('旋转恢复测试标题')
    expect(restored.text).toBe('旋转前正文 −1.50 V')
    expect(restored.activePanel).toBe('attachments')
    expect(restored.selectedItemId).toBe(itemIdBefore)
    expect(restored.recoveredFromLifecycle).toBe(true)
    expect(restored.pendingNativeAction?.requestId).toBe(nativeReqs[1]!.requestId)

    // Returning camera shot #2 after recreation settles ONCE and keeps page #1 + selection + text
    act(() => {
      expect(
        ref2.current!.completeNativeCapture(bindingOf(nativeReqs[1]!), [
          createSyntheticPngFile('page-after-rotate.png', 'rot2'),
        ]),
      ).toBe(true)
    })
    // Second replay is rejected forever
    act(() => {
      expect(
        ref2.current!.completeNativeCapture(bindingOf(nativeReqs[1]!), [
          createSyntheticPngFile('page-after-rotate-dup.png', 'rot2dup'),
        ]),
      ).toBe(false)
    })
    expect(ref2.current!.getState().managedItemCount).toBe(2)
    expect(ref2.current!.getState().selectedItemId).toBe(itemIdBefore)
    expect(ref2.current!.getState().text).toBe('旋转前正文 −1.50 V')
    secondRender.unmount()

    // Remounting as Session B with Session A's stores MUST reject A's snapshot and start completely blank
    const refB = createRef<MobileCaptureHandle>()
    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={mockPort.port}
          navSnapshotStore={navStore}
          captureSnapshotStore={captureStore}
          controllerRef={refB}
        />
      </StrictMode>,
    )
    const stateB = refB.current!.getState()
    expect(stateB.draftId).not.toBe(draftIdBefore)
    expect(stateB.title).toBe('')
    expect(stateB.text).toBe('')
    expect(stateB.managedItemCount).toBe(0)
    expect(stateB.recoveredFromLifecycle).toBe(false)
  })

  test('4. late save receipts: edits during save stay dirty; bad version receipts rejected; late receipts after cancel/session switch/port swap discarded; clean subscribe keeps loadedBaseVersion', async () => {
    const user = userEvent.setup()
    const port1 = createMockDraftPort({ deferSaves: true })
    const port2 = createMockDraftPort({ deferSaves: true })
    const controllerRef = createRef<MobileCaptureHandle>()

    const { rerender } = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          sessionGeneration={1}
          draftPort={port1.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    // 4a. Save v0->v1, edit text WHILE saving -> receipt commits v1 but keeps dirtySinceCommit=true!
    await user.type(screen.getByLabelText('实验快记正文'), '初版正文')
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(port1.pendingSaves).toHaveLength(1))

    await user.type(screen.getByLabelText('实验快记正文'), ' + 保存期追加')
    act(() => {
      const s = port1.pendingSaves.shift()!
      s.resolve({ draftId: s.input.draftId, version: 1, state: { state: 'local' } })
    })
    await waitFor(() => expect(controllerRef.current!.getState().loadedBaseVersion).toBe(1))
    expect(controllerRef.current!.getState().dirtySinceCommit).toBe(true)
    expect(controllerRef.current!.getState().text).toBe('初版正文 + 保存期追加')

    // 4b. Bad receipt version (v4 jump instead of v2) -> rejected, keeps loadedBaseVersion=1 & dirty=true
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(port1.pendingSaves).toHaveLength(1))
    act(() => {
      const s = port1.pendingSaves.shift()!
      s.resolve({ draftId: s.input.draftId, version: 4, state: { state: 'local' } })
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('版本号与预期基线不匹配'),
    )
    expect(controllerRef.current!.getState().loadedBaseVersion).toBe(1)
    expect(controllerRef.current!.getState().committedVersion).toBe(1)
    expect(controllerRef.current!.getState().dirtySinceCommit).toBe(true)

    // 4c. Clean save v1->v2 succeeds and marks dirtySinceCommit=false
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(port1.pendingSaves).toHaveLength(1))
    act(() => {
      const s = port1.pendingSaves.shift()!
      s.resolve({ draftId: s.input.draftId, version: 2, state: { state: 'local' } })
    })
    await waitFor(() => expect(controllerRef.current!.getState().dirtySinceCommit).toBe(false))
    expect(controllerRef.current!.getState().loadedBaseVersion).toBe(2)

    // 4d. Clean subscription advances status to v3 synced -> committedVersion=3, loadedBaseVersion stays 2!
    const currentDraftId = controllerRef.current!.getState().draftId
    act(() => {
      port1.emit({ draftId: currentDraftId, version: 3, state: { state: 'synced' } })
    })
    await waitFor(() => expect(controllerRef.current!.getState().committedVersion).toBe(3))
    expect(controllerRef.current!.getState().loadedBaseVersion).toBe(2)
    expect(controllerRef.current!.getState().hasStaleBaseline).toBe(true)
    expect(screen.getByTestId('mobile-capture-stale-baseline')).toBeTruthy()

    // Editing and saving sends expectedVersion=2 (NEVER silently skips unread v3!)
    await user.type(screen.getByLabelText('实验快记正文'), '（基于v2编辑）')
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(port1.pendingSaves).toHaveLength(1))
    expect(port1.pendingSaves[0]!.input.expectedVersion).toBe(2)

    // 4e. Swap draftPort (same account) while save is pending -> preserves input & discards late port1 receipt!
    const stalePort1Save = port1.pendingSaves.shift()!
    rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          sessionGeneration={1}
          draftPort={port2.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )
    expect(controllerRef.current!.getState().draftId).toBe(currentDraftId)
    expect(controllerRef.current!.getState().text).toBe('初版正文 + 保存期追加（基于v2编辑）')

    act(() => {
      stalePort1Save.resolve({
        draftId: currentDraftId,
        version: 3,
        state: { state: 'synced' },
      })
    })
    // Stale port1 receipt MUST NOT advance loadedBaseVersion or clear dirtySinceCommit
    expect(controllerRef.current!.getState().loadedBaseVersion).toBe(2)
    expect(controllerRef.current!.getState().dirtySinceCommit).toBe(true)

    // 4f. Switch session A -> B while save on port2 is pending -> late port2 receipt discarded & B stays clean!
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(port2.pendingSaves).toHaveLength(1))
    const stalePort2Save = port2.pendingSaves.shift()!

    rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          sessionGeneration={2}
          draftPort={port2.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )
    act(() => {
      stalePort2Save.resolve({
        draftId: currentDraftId,
        version: 4,
        state: { state: 'synced' },
      })
    })
    expect(controllerRef.current!.getState().sessionScopeKey).toBe(
      buildSessionScopeKey(SESSION_B, 2),
    )
    expect(controllerRef.current!.getState().text).toBe('')
    expect(controllerRef.current!.getState().committedVersion).toBe(0)
  })

  test('5. N08 Back cascade, busy save lock, null draftPort honesty, LOCAL_QUOTA retry reuse, and SESSION_EXPIRED lockout', async () => {
    const user = userEvent.setup()
    const mockPort = createMockDraftPort({ deferSaves: true })
    const onSessionExpired = vi.fn()
    const controllerRef = createRef<MobileCaptureHandle>()

    const { rerender } = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={null}
          controllerRef={controllerRef}
          onSessionExpired={onSessionExpired}
        />
      </StrictMode>,
    )

    // Null draftPort: honest banner, Save disabled, text preserved
    expect(screen.getByTestId('mobile-capture-no-port')).toBeTruthy()
    await user.type(screen.getByLabelText('实验快记正文'), '断端口期间先录入')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)

    // Back cascade: keyboard -> dirty discard confirm -> keep editing -> input preserved!
    act(() => {
      controllerRef.current!.setKeyboardOpen(true)
    })
    act(() => {
      expect(controllerRef.current!.handleBack('b1').kind).toBe('dismiss-keyboard')
    })
    act(() => {
      expect(controllerRef.current!.handleBack('b2').kind).toBe('open-discard-prompt')
    })
    await user.click(screen.getByRole('button', { name: '继续编辑' }))
    expect(controllerRef.current!.getState().text).toBe('断端口期间先录入')

    // Restore draftPort on same session -> text preserved!
    rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={mockPort.port}
          controllerRef={controllerRef}
          onSessionExpired={onSessionExpired}
        />
      </StrictMode>,
    )
    expect(controllerRef.current!.getState().text).toBe('断端口期间先录入')

    // Start save -> Back MUST be blocked while saving!
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(mockPort.pendingSaves).toHaveLength(1))
    act(() => {
      expect(controllerRef.current!.handleBack('b3').kind).toBe('blocked-busy')
    })

    // Reject with LOCAL_QUOTA -> preserves 100% text & never claims local/synced
    act(() => {
      mockPort.pendingSaves.shift()!.reject({ code: 'LOCAL_QUOTA' })
    })
    await waitFor(() =>
      expect(controllerRef.current!.getState().saveState).toEqual({
        state: 'failed',
        code: 'LOCAL_QUOTA',
        localCopy: false,
      }),
    )
    expect(controllerRef.current!.getState().text).toBe('断端口期间先录入')

    // SESSION_EXPIRED subscription immediately locks page and invokes onSessionExpired ONCE
    act(() => {
      mockPort.emit({
        draftId: controllerRef.current!.getState().draftId,
        version: 0,
        state: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: false },
      })
    })
    await waitFor(() => expect(controllerRef.current!.getState().sessionLocked).toBe(true))
    expect(onSessionExpired).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('mobile-capture-shoot-btn')).toHaveProperty('disabled', true)
  })

  test('6. static architectural boundaries: zero direct Capacitor bridge, DB/storage, network, or harness leakage in public N12 files', () => {
    expect('mountMobileCaptureHarness' in mobileCaptureBarrel).toBe(false)

    const prodFiles = [
      'web/src/features/mobile-capture/types.ts',
      'web/src/features/mobile-capture/mobile-capture-state.ts',
      'web/src/features/mobile-capture/MobileCapturePage.tsx',
      'web/src/features/mobile-capture/index.ts',
    ]
    const forbiddenPatterns = [
      /@capacitor\//,
      /\bwindow\.Capacitor\b/,
      /\bfetch\s*\(/,
      /\bXMLHttpRequest\b/,
      /\bindexedDB\b/,
      /\blocalStorage\b/,
      /\bsessionStorage\b/,
      /\/platform\//,
      /\/local\//,
      /server\/src/,
    ]
    for (const rel of prodFiles) {
      const src = readFileSync(resolve(rel), 'utf8')
      for (const re of forbiddenPatterns) {
        expect(src, `${rel} must not match ${re}`).not.toMatch(re)
      }
    }

    // Smoke test mountMobileCaptureHarness directly in StrictMode
    const host = document.createElement('div')
    document.body.appendChild(host)
    let harness!: ReturnType<typeof mountMobileCaptureHarness>
    act(() => {
      harness = mountMobileCaptureHarness(host, {
        session: SESSION_A,
        deferSaves: false,
      })
    })
    expect(harness.getState().activeRouteKind).toBe('quick-capture')
    act(() => {
      harness.unmount()
    })
    host.remove()

    // Ensure createDraftId still produces valid lowercase UUID v4
    expect(createDraftId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  test('7. adversarial P0 regressions: QuickNoteView discard never exits root; Draft 2+ native capture works; cancelling QuickNoteView save unlocks cleanly', async () => {
    const user = userEvent.setup()
    const mockPort = createMockDraftPort({ deferSaves: true })
    const forwarded: MobileCaptureForwardedAction[] = []
    const nativeReqs: MobileCaptureNativeAction[] = []
    const rootExits: unknown[] = []
    const controllerRef = createRef<MobileCaptureHandle>()

    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={mockPort.port}
          controllerRef={controllerRef}
          onForwardAction={(action) => forwarded.push(action)}
          onRequestNativeCapture={(action) => nativeReqs.push(action)}
          onRootExit={(route) => rootExits.push(route)}
        />
      </StrictMode>,
    )

    // P0-1: QuickNoteView confirm-discard pops quick-capture ONCE down to workbench, ZERO exit-root!
    await user.type(screen.getByLabelText('实验快记正文'), '未保存丢弃测试')
    const notePanel = screen.getByTestId('mobile-capture-note-panel')
    const cancelBtn = Array.from(notePanel.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '取消',
    )!
    await user.click(cancelBtn)
    await user.click(screen.getByRole('button', { name: '放弃未保存内容' }))

    expect(controllerRef.current!.getState().activeRouteKind).toBe('workbench')
    expect(rootExits).toHaveLength(0)
    expect(forwarded.filter((a) => a.kind === 'exit-root')).toHaveLength(0)

    // Re-enter quick capture, save Draft 1 cleanly, click 新建下一条 -> Draft 2 native capture MUST work!
    await user.click(screen.getByRole('button', { name: '快速记一句' }))
    await user.type(screen.getByLabelText('实验快记正文'), '第一份实验快记')
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(mockPort.pendingSaves).toHaveLength(1))
    act(() => {
      const s = mockPort.pendingSaves.shift()!
      s.resolve({ draftId: s.input.draftId, version: 1, state: { state: 'local' } })
    })
    await waitFor(() => expect(controllerRef.current!.getState().committedVersion).toBe(1))

    // P0-2: Click 新建下一条 -> Draft 2 gets a new draftId AND N08 accepts camera-append cleanly!
    const draft1Id = controllerRef.current!.getState().draftId
    await user.click(screen.getByTestId('mobile-capture-new-draft-btn'))
    const draft2Id = controllerRef.current!.getState().draftId
    expect(draft2Id).not.toBe(draft1Id)

    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    expect(nativeReqs).toHaveLength(1)
    expect(nativeReqs[0]!.draftId).toBe(draft2Id)
    act(() => {
      expect(
        controllerRef.current!.completeNativeCapture(bindingOf(nativeReqs[0]!), [
          createSyntheticPngFile('draft2-p1.png', 'd2p1'),
        ]),
      ).toBe(true)
    })
    expect(controllerRef.current!.getState().managedItemCount).toBe(1)

    // P0-4: QuickNoteView-initiated save cancelled via 停止发送 MUST unlock QuickNoteView & never falsely confirm!
    await user.type(screen.getByLabelText('实验快记正文'), '第二份快记防卡死')
    await user.click(screen.getByRole('button', { name: '保存快记' }))
    await waitFor(() => expect(mockPort.pendingSaves).toHaveLength(1))

    await user.click(screen.getByTestId('mobile-capture-cancel-op-btn'))
    await waitFor(() => {
      expect(controllerRef.current!.getState().operationPhase).toBe('idle')
      expect(screen.getByLabelText('实验快记正文')).toHaveProperty('readOnly', false)
    })

    // Resolve the abandoned save late -> MUST NOT display false confirmation notice!
    act(() => {
      const stale = mockPort.pendingSaves.shift()!
      stale.resolve({ draftId: stale.input.draftId, version: 1, state: { state: 'local' } })
    })
    await waitFor(() => {
      expect(screen.queryByText('已提交至草稿端口，请以保存状态为准。')).toBeNull()
    })
    expect(controllerRef.current!.getState().committedVersion).toBe(0)
  })

  test('8. adversarial P1 regressions: throwing stores/callbacks, atomic restoreSnapshot, localCopy failed receipt, and cameraPermission', async () => {
    const user = userEvent.setup()
    const mockPort = createMockDraftPort({ deferSaves: true })
    const nativeReqs: MobileCaptureNativeAction[] = []
    const controllerRef = createRef<MobileCaptureHandle>()
    let throwForward = true

    const throwingNavStore: NavigationSnapshotStore = {
      save: () => {
        throw new Error('storage full')
      },
      load: () => {
        throw new SyntaxError('corrupt nav json')
      },
      clear: () => {},
    }
    const throwingCaptureStore: MobileCaptureSnapshotStore = {
      save: () => {
        throw new Error('storage full')
      },
      load: () => {
        throw new SyntaxError('corrupt capture json')
      },
      clear: () => {},
    }

    // P1-3: Throwing stores MUST NOT crash mount
    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={mockPort.port}
          navSnapshotStore={throwingNavStore}
          captureSnapshotStore={throwingCaptureStore}
          controllerRef={controllerRef}
          onRequestNativeCapture={(action) => nativeReqs.push(action)}
          onForwardAction={() => {
            if (throwForward) throw new Error('telemetry sink offline')
          }}
        />
      </StrictMode>,
    )

    // P1-1: Throwing telemetry onForwardAction MUST NOT roll back live onRequestNativeCapture!
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    expect(nativeReqs).toHaveLength(1)
    expect(controllerRef.current!.getState().pendingNativeAction?.requestId).toBe(
      nativeReqs[0]!.requestId,
    )
    act(() => {
      expect(
        controllerRef.current!.completeNativeCapture(bindingOf(nativeReqs[0]!), [
          createSyntheticPngFile('after-telemetry-throw.png', 'tt1'),
        ]),
      ).toBe(true)
    })
    expect(controllerRef.current!.getState().managedItemCount).toBe(1)

    // P1-2: restoreSnapshot MUST reject when active draft is dirty WITHOUT mutating state!
    const dirtyReject = controllerRef.current!.restoreSnapshot(
      { format: 'eln-mobile-nav/1', sessionKey: buildSessionScopeKey(SESSION_A, 1), routeStack: [] },
      { format: 'bad' },
    )
    expect(dirtyReject).toEqual({ kind: 'rejected-snapshot', reason: 'active_state_protected' })

    // P1-4a: subscribe() non-committing { state: 'failed', localCopy: false } at v0 MUST NOT advance committedVersion
    const draftId = controllerRef.current!.getState().draftId
    act(() => {
      mockPort.emit({
        draftId,
        version: 1,
        state: { state: 'failed', code: 'LOCAL_QUOTA', localCopy: false },
      })
    })
    expect(controllerRef.current!.getState().committedVersion).toBe(0)

    // P1-4b: runSaveDraft receipt { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true } commits v1 AND shows error banner (not success)!
    throwForward = false
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(mockPort.pendingSaves).toHaveLength(1))
    act(() => {
      const s = mockPort.pendingSaves.shift()!
      s.resolve({
        draftId: s.input.draftId,
        version: 1,
        state: { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true },
      })
    })
    await waitFor(() => expect(controllerRef.current!.getState().committedVersion).toBe(1))
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('网络')
    expect(screen.queryByTestId('mobile-capture-notice-banner')).toBeNull()

    // P1-1b: Throwing onForwardAction on retry-draft MUST NOT deadlock operationPhase!
    throwForward = true
    await user.click(screen.getAllByRole('button', { name: '重试' })[0]!)
    await waitFor(() => expect(controllerRef.current!.getState().operationPhase).toBe('idle'))

    cleanup()

    // P1-7: cameraPermission='denied' disables camera buttons and blocks forwarding
    const deniedReqs: MobileCaptureNativeAction[] = []
    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={mockPort.port}
          cameraPermission="denied"
          onRequestNativeCapture={(action) => deniedReqs.push(action)}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-shoot-btn')).toHaveProperty('disabled', true)
    expect(deniedReqs).toHaveLength(0)
  })

  test('9. REQ-N12-01 #1 (batch-probe): same-act out-of-order subscriptions (v3->v2, v2->v1, synced->TEMPORARY_FAILURE) enforce synchronous monotonicity', async () => {
    const port = createMockDraftPort({ deferSaves: false })
    const accepted: DraftSnapshot[] = []
    const controllerRef = createRef<MobileCaptureHandle>()
    const draftId = createDraftId()

    const { rerender } = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v1 干净正文', items: [] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          controllerRef={controllerRef}
          onDraftSnapshotAccepted={(snap) => accepted.push(snap)}
        />
      </StrictMode>,
    )

    // Probe 1a: single act emitting v3 local THEN v2 synced -> MUST accept ONLY [3], keep v3 local & loadedBaseVersion=1!
    act(() => {
      port.emit({ draftId, version: 3, state: { state: 'local' } })
      port.emit({ draftId, version: 2, state: { state: 'synced' } })
    })
    expect(accepted.map((s) => s.version)).toEqual([3])
    expect(controllerRef.current!.getState().committedVersion).toBe(3)
    expect(controllerRef.current!.getState().loadedBaseVersion).toBe(1)
    expect(controllerRef.current!.getState().hasStaleBaseline).toBe(true)
    expect(controllerRef.current!.getState().saveState).toEqual({ state: 'local' })

    // Probe 1b: single act emitting v3 synced THEN v3 failed(TEMPORARY_FAILURE) -> MUST stay v3 synced!
    act(() => {
      port.emit({ draftId, version: 3, state: { state: 'synced' } })
      port.emit({
        draftId,
        version: 3,
        state: { state: 'failed', code: 'TEMPORARY_FAILURE', localCopy: true },
      })
    })
    expect(controllerRef.current!.getState().saveState).toEqual({ state: 'synced' })
    expect(accepted.map((s) => `${s.version}:${s.state.state}`)).toEqual(['3:local', '3:synced'])

    // Probe 1c: fresh draft v1 -> single act v2 local THEN v1 synced -> preserves hasStaleBaseline=true!
    const draftId2 = createDraftId()
    const accepted2: DraftSnapshot[] = []
    const port2 = createMockDraftPort({ deferSaves: false })
    const ref2 = createRef<MobileCaptureHandle>()
    cleanup()
    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port2.port}
          initialDraftId={draftId2}
          initialDraft={{ text: 'v1 基线', items: [] }}
          initialSnapshot={{ draftId: draftId2, version: 1, state: { state: 'local' } }}
          controllerRef={ref2}
          onDraftSnapshotAccepted={(snap) => accepted2.push(snap)}
        />
      </StrictMode>,
    )
    act(() => {
      port2.emit({ draftId: draftId2, version: 2, state: { state: 'local' } })
      port2.emit({ draftId: draftId2, version: 1, state: { state: 'synced' } })
    })
    expect(accepted2.map((s) => s.version)).toEqual([2])
    expect(ref2.current!.getState().committedVersion).toBe(2)
    expect(ref2.current!.getState().loadedBaseVersion).toBe(1)
    expect(ref2.current!.getState().hasStaleBaseline).toBe(true)
    void rerender
  })

  test('10. REQ-N12-01 #2 (owner-probe): A->B rerender NEVER clears incoming storeB; A->null->A permanently invalidates historical handle without sessionGeneration', async () => {
    const user = userEvent.setup()
    const portA = createMockDraftPort({ deferSaves: false })
    const portB = createMockDraftPort({ deferSaves: false })
    const storeA = createMemoryCaptureStore()
    const storeB = createMemoryCaptureStore()
    const navStoreB = createMemoryNavStore()

    // Step 1: Write B's paused draft into storeB and unmount B
    const refB = createRef<MobileCaptureHandle>()
    const mountB = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={portB.port}
          navSnapshotStore={navStoreB}
          captureSnapshotStore={storeB}
          controllerRef={refB}
        />
      </StrictMode>,
    )
    await user.type(screen.getByLabelText('实验快记正文'), '乙账号独立暂停草稿')
    act(() => {
      refB.current!.pause('2026-12-24T17:20:00Z', 'ev-b-pause')
    })
    const savedSnapB = storeB.load() as MobileCaptureSnapshot | null
    expect(savedSnapB?.text).toBe('乙账号独立暂停草稿')
    mountB.unmount()

    // Step 2: Mount A, then in-place rerender A -> (B, storeB) -> storeB MUST NOT be cleared!
    const refSwitch = createRef<MobileCaptureHandle>()
    const clearSpyB = vi.spyOn(storeB, 'clear')
    const mountSwitch = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          captureSnapshotStore={storeA}
          controllerRef={refSwitch}
        />
      </StrictMode>,
    )
    await user.type(screen.getByLabelText('实验快记正文'), '甲账号在途正文')
    mountSwitch.rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={portB.port}
          captureSnapshotStore={storeB}
          controllerRef={refSwitch}
        />
      </StrictMode>,
    )
    expect(clearSpyB).not.toHaveBeenCalled()
    expect((storeB.load() as MobileCaptureSnapshot | null)?.text).toBe('乙账号独立暂停草稿')
    mountSwitch.unmount()

    // Step 3: A -> null -> A (omitted sessionGeneration, new draftPort) -> old handle1 MUST be permanently inert!
    const portA1 = createMockDraftPort({ deferSaves: false })
    const portA2 = createMockDraftPort({ deferSaves: false })
    const refRelogin = createRef<MobileCaptureHandle>()
    const mountRelogin = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA1.port}
          controllerRef={refRelogin}
        />
      </StrictMode>,
    )
    const oldHandle1 = refRelogin.current!
    await user.type(screen.getByLabelText('实验快记正文'), '第一次登录内容')
    expect(oldHandle1.getState().text).toBe('第一次登录内容')

    mountRelogin.rerender(
      <StrictMode>
        <MobileCapturePage session={null} draftPort={null} controllerRef={refRelogin} />
      </StrictMode>,
    )
    expect(oldHandle1.getState().text).toBe('')

    mountRelogin.rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA2.port}
          controllerRef={refRelogin}
        />
      </StrictMode>,
    )
    await user.type(screen.getByLabelText('实验快记正文'), '第二次登录私密内容')
    expect(refRelogin.current!.getState().text).toBe('第二次登录私密内容')

    // Historical handle1 MUST NOT read login-2 text AND MUST NOT clear login-2 draft!
    expect(oldHandle1.getState().text).toBe('')
    act(() => {
      oldHandle1.startNewDraft()
    })
    expect(refRelogin.current!.getState().text).toBe('第二次登录私密内容')
  })

  test('11. REQ-N12-01 #3 (rotation-probe): same-controller restoreSnapshot preserves managed file & selection; blocks cross-draft A+B splicing; preserves 65 external items', async () => {
    const port = createMockDraftPort({ deferSaves: false })
    const navStore = createMemoryNavStore()
    const capStore = createMemoryCaptureStore()
    const draftId = createDraftId()
    const file1 = createSyntheticPngFile('v1-managed.png', 'v1m')
    const ref1 = createRef<MobileCaptureHandle>()

    // 3a. Saved v1 draft with 1 managed file + 1 external item -> pause -> restoreSnapshot on SAME controller preserves managedItemCount=1 & selection!
    const m1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{
            text: 'v1 混合草稿',
            items: [
              {
                kind: 'file',
                id: 'file-v1-1',
                file: file1,
                name: file1.name,
                bytes: file1.size,
                mediaType: 'image/png',
                origin: 'camera',
                limitStatus: 'within_limit',
                uploadDecision: 'managed',
              },
              {
                kind: 'external',
                id: 'ext-v1-1',
                locator: 'NMR/L18/1',
              },
            ],
          }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
          controllerRef={ref1}
        />
      </StrictMode>,
    )
    expect(ref1.current!.getState().managedItemCount).toBe(1)
    expect(ref1.current!.getState().externalItemCount).toBe(1)
    expect(ref1.current!.getState().selectedItemId).toBe('file-v1-1')

    let navSnap: unknown
    act(() => {
      const pauseEff = ref1.current!.pause('2026-12-24T17:21:00Z', 'p-same-ctrl')
      if (pauseEff.kind === 'paused') navSnap = pauseEff.snapshot
    })
    const capSnapA = capStore.load()
    act(() => {
      const restoreEff = ref1.current!.restoreSnapshot(navSnap, capSnapA)
      expect(restoreEff.kind).toBe('restored-snapshot')
    })
    expect(ref1.current!.getState().managedItemCount).toBe(1)
    expect(ref1.current!.getState().externalItemCount).toBe(1)
    expect(ref1.current!.getState().selectedItemId).toBe('file-v1-1')
    expect(ref1.current!.getState().itemIds).toEqual(['file-v1-1', 'ext-v1-1'])
    m1.unmount()

    // 3b. Mount with A's pause snapshot AND explicit initialDraftId=B, initialSnapshot=B, B's file -> MUST NOT splice A ID + B file, and blocks blind overwrite!
    const draftIdB = createDraftId()
    const fileB = createSyntheticPngFile('draft-b-only.png', 'bfile')
    const refB = createRef<MobileCaptureHandle>()
    const m2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialCaptureSnapshot={capSnapA}
          initialDraftId={draftIdB}
          initialSnapshot={{ draftId: draftIdB, version: 1, state: { state: 'local' } }}
          initialDraft={{
            text: 'B 草稿正文',
            items: [
              {
                kind: 'file',
                id: 'file-b-1',
                file: fileB,
                name: fileB.name,
                bytes: fileB.size,
                mediaType: 'image/png',
                origin: 'camera',
                limitStatus: 'within_limit',
                uploadDecision: 'managed',
              },
            ],
          }}
          controllerRef={refB}
        />
      </StrictMode>,
    )
    expect(refB.current!.getState().draftId).toBe(draftIdB)
    expect(refB.current!.getState().draftId).not.toBe(draftId)
    expect(refB.current!.getState().recoveredFromLifecycle).toBe(false)
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('跨草稿拼接')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    m2.unmount()

    // 3c. 65 external items across pause + unmount + remount -> ALL 65 preserved (NEVER truncated to 64)!
    const ext65 = Array.from({ length: 65 }, (_, idx) => ({
      kind: 'external' as const,
      id: `ext-batch-${idx + 1}`,
      locator: `LCMS/run-${idx + 1}.raw`,
    }))
    const navStore65 = createMemoryNavStore()
    const capStore65 = createMemoryCaptureStore()
    const ref65a = createRef<MobileCaptureHandle>()
    const m65a = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '65 外链实验', items: ext65 }}
          navSnapshotStore={navStore65}
          captureSnapshotStore={capStore65}
          controllerRef={ref65a}
        />
      </StrictMode>,
    )
    act(() => {
      ref65a.current!.pause('2026-12-24T17:22:00Z', 'p-65')
    })
    m65a.unmount()

    const ref65b = createRef<MobileCaptureHandle>()
    const m65b = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '65 外链实验', items: ext65 }}
          navSnapshotStore={navStore65}
          captureSnapshotStore={capStore65}
          controllerRef={ref65b}
        />
      </StrictMode>,
    )
    expect(ref65b.current!.getState().externalItemCount).toBe(65)
    expect(ref65b.current!.getState().totalItemCount).toBe(65)
    m65b.unmount()
  })

  test('12. REQ-N12-01 #4 (action-probe): retake rejects multi-file payload, observer Reflect.set cannot hijack retake target, duplicate handleBack on leave dialog returns ignored-duplicate', async () => {
    const user = userEvent.setup()
    const port = createMockDraftPort({ deferSaves: false })
    const nativeReqs: MobileCaptureNativeAction[] = []
    const controllerRef = createRef<MobileCaptureHandle>()
    let firstItemIdForAttack: string | null = null

    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          controllerRef={controllerRef}
          onRequestNativeCapture={(action) => nativeReqs.push(action)}
          onForwardAction={(action) => {
            if (action.kind === 'camera-retake' && firstItemIdForAttack !== null) {
              // Attempt adversarial mutation of forwarded action targetItemId!
              Reflect.set(action as Record<string, unknown>, 'targetItemId', firstItemIdForAttack)
            }
          }}
        />
      </StrictMode>,
    )

    // Shoot 'one' and 'two'
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    act(() => {
      expect(
        controllerRef.current!.completeNativeCapture(bindingOf(nativeReqs[0]!), [
          createSyntheticPngFile('one.png', '1'),
        ]),
      ).toBe(true)
    })
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    act(() => {
      expect(
        controllerRef.current!.completeNativeCapture(bindingOf(nativeReqs[1]!), [
          createSyntheticPngFile('two.png', '2'),
        ]),
      ).toBe(true)
    })

    const [idOne, idTwo] = controllerRef.current!.getState().itemIds
    firstItemIdForAttack = idOne!
    await user.click(screen.getByTestId(`mobile-capture-select-item-${idTwo!}`))
    expect(controllerRef.current!.getState().selectedItemId).toBe(idTwo)

    // Click retake on second item ('two'): onForwardAction attempts Reflect.set(targetItemId, idOne)!
    await user.click(screen.getByTestId('mobile-capture-retake-selected-btn'))
    const retakeReq = nativeReqs[2]!
    expect(retakeReq.kind).toBe('camera-retake')

    // 4a. Multi-file retake payload [a, b] MUST return false and preserve [one.png, two.png] order!
    const bindingWithoutOptionalTarget: MobileCaptureActionBinding = {
      requestId: retakeReq.requestId,
      intentId: retakeReq.intentId,
      kind: retakeReq.kind,
      sessionScopeKey: retakeReq.sessionScopeKey,
      scopeEpoch: retakeReq.scopeEpoch,
      draftId: retakeReq.draftId,
      requestSeq: retakeReq.requestSeq,
    }
    act(() => {
      expect(
        controllerRef.current!.completeNativeCapture(bindingWithoutOptionalTarget, [
          createSyntheticPngFile('a.png', 'a'),
          createSyntheticPngFile('b.png', 'b'),
        ]),
      ).toBe(false)
    })
    expect(controllerRef.current!.getState().itemIds).toEqual([idOne, idTwo])
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('单份替换原件')

    // 4b. Legitimate single-file retake callback (omitting optional targetItemId) MUST replace 'two', NEVER 'one'!
    act(() => {
      expect(
        controllerRef.current!.completeNativeCapture(bindingWithoutOptionalTarget, [
          createSyntheticPngFile('two-retaken.png', '2r'),
        ]),
      ).toBe(true)
    })
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(port.saveInputs).toHaveLength(1))
    expect(port.saveInputs[0]!.files.map((f) => f.name)).toEqual(['one.png', 'two-retaken.png'])

    // 4c. Type dirty text, click QuickNoteView 取消 -> leave dialog opens -> TWO consecutive handleBack('back-one') MUST return close-overlay THEN ignored-duplicate!
    await user.type(screen.getByLabelText('实验快记正文'), '返回去重正文')
    const notePanel = screen.getByTestId('mobile-capture-note-panel')
    const cancelBtn = Array.from(notePanel.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '取消',
    )!
    await user.click(cancelBtn)
    expect(notePanel.querySelector('dialog[open]')).not.toBeNull()

    let back1: unknown
    let back2: unknown
    act(() => {
      back1 = controllerRef.current!.handleBack('back-one')
      back2 = controllerRef.current!.handleBack('back-one')
    })
    expect(back1).toEqual({
      kind: 'close-overlay',
      overlayId: 'quick-note-leave-dialog',
      blocked: false,
    })
    expect(back2).toEqual({
      kind: 'ignored-duplicate',
      eventId: 'back-one',
    })
  })

  test('13. REQ-N12-01 adversarial hardening: navStoreB preserved on A->B, navStoreA cleared on A->null->A, frozen onDraftSnapshotAccepted, v2 localCopy:false blocked, distinct same-act handleBack', async () => {
    const user = userEvent.setup()
    const portA = createMockDraftPort({ deferSaves: false })
    const portB = createMockDraftPort({ deferSaves: false })
    const navStoreA = createMemoryNavStore()
    const navStoreB = createMemoryNavStore()
    const capStoreB = createMemoryCaptureStore()

    // P0-1a: Write B's paused nav + capture snapshots, unmount B; mount A with undefined navSnapshotStore, rerender to (B, navStoreB) -> navStoreB MUST NOT be cleared!
    const refB = createRef<MobileCaptureHandle>()
    const mB = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={portB.port}
          navSnapshotStore={navStoreB}
          captureSnapshotStore={capStoreB}
          controllerRef={refB}
        />
      </StrictMode>,
    )
    await user.type(screen.getByLabelText('实验快记正文'), '乙导航暂停稿')
    act(() => {
      refB.current!.pause('2026-12-24T17:45:00Z', 'ev-nav-b')
    })
    expect(navStoreB.load()).not.toBeNull()
    mB.unmount()

    const clearNavSpyB = vi.spyOn(navStoreB, 'clear')
    const mSwitch = render(
      <StrictMode>
        <MobileCapturePage session={SESSION_A} draftPort={portA.port} />
      </StrictMode>,
    )
    mSwitch.rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={portB.port}
          navSnapshotStore={navStoreB}
          captureSnapshotStore={capStoreB}
        />
      </StrictMode>,
    )
    expect(clearNavSpyB).not.toHaveBeenCalled()
    expect(navStoreB.load()).not.toBeNull()
    mSwitch.unmount()

    // P0-1b: A (navStoreA) -> pause with pending capture -> A -> null -> A -> navStoreA cleared, login 2 MUST NOT resurrect login 1's pending capture banner!
    const refRelog = createRef<MobileCaptureHandle>()
    const mRelog = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          navSnapshotStore={navStoreA}
          controllerRef={refRelog}
        />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    act(() => {
      refRelog.current!.pause('2026-12-24T17:46:00Z', 'ev-nav-a')
    })
    expect(navStoreA.load()).not.toBeNull()
    mRelog.rerender(
      <StrictMode>
        <MobileCapturePage
          session={null}
          draftPort={null}
          navSnapshotStore={navStoreA}
          controllerRef={refRelog}
        />
      </StrictMode>,
    )
    expect(navStoreA.load()).toBeNull()
    mRelog.rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={createMockDraftPort().port}
          navSnapshotStore={navStoreA}
          controllerRef={refRelog}
        />
      </StrictMode>,
    )
    expect(refRelog.current!.getState().pendingNativeAction).toBeNull()
    expect(refRelog.current!.getState().recoveredFromLifecycle).toBe(false)
    mRelog.unmount()

    // P1-1 & P1-2 & P1-6: frozen onDraftSnapshotAccepted resists Reflect.set; v2 failed(localCopy:false) does NOT downgrade v1 synced; distinct same-act handleBack('b1','b2') closes leave dialog THEN opens N08 discard prompt and invokes onBackEffect!
    const portSub = createMockDraftPort({ deferSaves: false })
    const backEffects: unknown[] = []
    const draftId = createDraftId()
    const refSub = createRef<MobileCaptureHandle>()
    render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portSub.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v1 同步态', items: [] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          controllerRef={refSub}
          onBackEffect={(eff) => backEffects.push(eff)}
          onDraftSnapshotAccepted={(snap) => {
            // Adversarial Reflect.set on observer snapshot state MUST fail / not corrupt internal cursor!
            Reflect.set(snap.state as Record<string, unknown>, 'state', 'local')
          }}
        />
      </StrictMode>,
    )
    act(() => {
      portSub.emit({ draftId, version: 1, state: { state: 'synced' } })
      portSub.emit({
        draftId,
        version: 1,
        state: { state: 'failed', code: 'TEMPORARY_FAILURE', localCopy: true },
      })
      portSub.emit({
        draftId,
        version: 2,
        state: { state: 'failed', code: 'TEMPORARY_FAILURE', localCopy: false },
      })
    })
    expect(refSub.current!.getState().saveState).toEqual({ state: 'synced' })
    expect(refSub.current!.getState().committedVersion).toBe(1)

    // Distinct same-act handleBack('b1', 'b2') on QuickNoteView leave dialog
    await user.type(screen.getByLabelText('实验快记正文'), ' + 脏改')
    const notePanel = screen.getByTestId('mobile-capture-note-panel')
    const cancelBtn = Array.from(notePanel.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '取消',
    )!
    await user.click(cancelBtn)
    expect(notePanel.querySelector('dialog[open]')).not.toBeNull()

    let e1: unknown
    let e2: unknown
    act(() => {
      e1 = refSub.current!.handleBack('b1')
      e2 = refSub.current!.handleBack('b2')
    })
    expect(e1).toEqual({
      kind: 'close-overlay',
      overlayId: 'quick-note-leave-dialog',
      blocked: false,
    })
    expect(e2).toMatchObject({ kind: 'open-discard-prompt' })
    expect(backEffects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'close-overlay', overlayId: 'quick-note-leave-dialog' }),
      ]),
    )
  })

  test('14. REQ-N12-02 #1a (blocked repeated-pause cycles): preserves managedFileIds/itemOrder/selection across repeated pauses for missing tail, missing head, cross-draft, complete remount, and explicit reset', async () => {
    const user = userEvent.setup()
    const port = createMockDraftPort({ deferSaves: false })
    const navStore = createMemoryNavStore()
    const capStore = createMemoryCaptureStore()
    const draftId = createDraftId()
    const fileA = createSyntheticPngFile('page-a.png', 'aaa')
    const fileB = createSyntheticPngFile('page-b.png', 'bbb')
    const itemA = {
      kind: 'file' as const,
      id: 'managed-a',
      file: fileA,
      name: fileA.name,
      bytes: fileA.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const itemExt = {
      kind: 'external' as const,
      id: 'ext-mid',
      locator: 'XRD/batch-2/scan-1.raw',
    }
    const itemB = {
      kind: 'file' as const,
      id: 'managed-b',
      file: fileB,
      name: fileB.name,
      bytes: fileB.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }

    // 14a. Saved v1 with [managed-a, ext-mid, managed-b], selectedItemId='managed-b' -> pause #1
    const ref0 = createRef<MobileCaptureHandle>()
    const m0 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v1 双托管混排草稿', items: [itemA, itemExt, itemB] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
          controllerRef={ref0}
        />
      </StrictMode>,
    )
    act(() => {
      ref0.current!.selectItem('managed-b')
    })
    expect(ref0.current!.getState().selectedItemId).toBe('managed-b')
    act(() => {
      ref0.current!.pause('2026-12-24T18:10:00Z', 'cyc-p1')
    })
    m0.unmount()

    // Remount #1 with ONLY [itemA] (missing tail 'managed-b') -> initially blocked -> pause #2 while blocked!
    const ref1 = createRef<MobileCaptureHandle>()
    const m1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: 'v1 双托管混排草稿', items: [itemA] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
          controllerRef={ref1}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('归属不一致')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('mobile-capture-shoot-btn')).toHaveProperty('disabled', true)
    act(() => {
      ref1.current!.pause('2026-12-24T18:11:00Z', 'cyc-p2')
    })
    const snapAfterPause2 = capStore.load() as MobileCaptureSnapshot
    expect(snapAfterPause2.managedFileIds).toEqual(['managed-a', 'managed-b'])
    expect(snapAfterPause2.itemOrder).toEqual(['managed-a', 'ext-mid', 'managed-b'])
    expect(snapAfterPause2.selectedItemId).toBe('managed-b')
    m1.unmount()

    // Remount #2 STILL with ONLY [itemA] -> MUST REMAIN BLOCKED! Pause #3 while blocked!
    const ref2 = createRef<MobileCaptureHandle>()
    const m2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: 'v1 双托管混排草稿', items: [itemA] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
          controllerRef={ref2}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('归属不一致')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    act(() => {
      ref2.current!.pause('2026-12-24T18:12:00Z', 'cyc-p3')
    })
    m2.unmount()

    // Remount #3 with ONLY [itemB] (missing head 'managed-a') -> MUST REMAIN BLOCKED! Pause #4!
    const ref3 = createRef<MobileCaptureHandle>()
    const m3 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: 'v1 双托管混排草稿', items: [itemB] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
          controllerRef={ref3}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('归属不一致')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    act(() => {
      ref3.current!.pause('2026-12-24T18:13:00Z', 'cyc-p4')
    })
    const snapAfterPause4 = capStore.load() as MobileCaptureSnapshot
    expect(snapAfterPause4.managedFileIds).toEqual(['managed-a', 'managed-b'])
    expect(snapAfterPause4.itemOrder).toEqual(['managed-a', 'ext-mid', 'managed-b'])
    expect(snapAfterPause4.selectedItemId).toBe('managed-b')
    m3.unmount()

    // Remount #4 with COMPLETE [itemA, itemB] -> UNBLOCKS cleanly, restores order & 'managed-b' selection, saves v2!
    const ref4 = createRef<MobileCaptureHandle>()
    const m4 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: 'v1 双托管混排草稿', items: [itemB, itemA] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
          controllerRef={ref4}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('mobile-capture-error-banner')).toBeNull()
    expect(ref4.current!.getState().itemIds).toEqual(['managed-a', 'ext-mid', 'managed-b'])
    expect(ref4.current!.getState().selectedItemId).toBe('managed-b')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', false)
    await user.type(screen.getByLabelText('实验快记正文'), ' + 完整恢复续写')
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(port.saveInputs).toHaveLength(1))
    expect(port.saveInputs[0]!.expectedVersion).toBe(1)
    expect(port.saveInputs[0]!.files.map((f) => f.name)).toEqual(['page-a.png', 'page-b.png'])
    expect(port.saveInputs[0]!.external.map((e) => e.locator)).toEqual(['XRD/batch-2/scan-1.raw'])
    m4.unmount()

    // 14b. Explicit reset (新建空白草稿) while blocked clears block & preserved metadata cleanly!
    const capStoreReset = createMemoryCaptureStore()
    const navStoreReset = createMemoryNavStore()
    capStoreReset.save(snapAfterPause4)
    const refReset = createRef<MobileCaptureHandle>()
    const mReset = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: 'v1 双托管混排草稿', items: [itemA] }}
          navSnapshotStore={navStoreReset}
          captureSnapshotStore={capStoreReset}
          controllerRef={refReset}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('归属不一致')
    await user.click(screen.getByTestId('mobile-capture-reset-blocked-btn'))
    expect(screen.queryByTestId('mobile-capture-error-banner')).toBeNull()
    expect(refReset.current!.getState().draftId).not.toBe(draftId)
    expect(refReset.current!.getState().totalItemCount).toBe(0)
    expect(capStoreReset.load()).toBeNull()
    act(() => {
      refReset.current!.pause('2026-12-24T18:14:00Z', 'cyc-reset-pause')
    })
    expect((capStoreReset.load() as MobileCaptureSnapshot).managedFileIds).toBeUndefined()
    mReset.unmount()

    // 14c. Cross-draft mismatch stays blocked across repeated pause!
    const draftIdB = createDraftId()
    const capStoreCross = createMemoryCaptureStore()
    const navStoreCross = createMemoryNavStore()
    capStoreCross.save(snapAfterPause4)
    const refCross1 = createRef<MobileCaptureHandle>()
    const mCross1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftIdB}
          initialSnapshot={{ draftId: draftIdB, version: 1, state: { state: 'local' } }}
          initialDraft={{ text: '显式草稿 B', items: [] }}
          navSnapshotStore={navStoreCross}
          captureSnapshotStore={capStoreCross}
          controllerRef={refCross1}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('跨草稿拼接')
    act(() => {
      refCross1.current!.pause('2026-12-24T18:17:00Z', 'cross-p2')
    })
    expect((capStoreCross.load() as MobileCaptureSnapshot).draftId).toBe(draftId)
    mCross1.unmount()

    const mCross2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftIdB}
          initialSnapshot={{ draftId: draftIdB, version: 1, state: { state: 'local' } }}
          initialDraft={{ text: '显式草稿 B', items: [] }}
          navSnapshotStore={navStoreCross}
          captureSnapshotStore={capStoreCross}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('跨草稿拼接')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    mCross2.unmount()
  })

  test('15. REQ-N12-02 #1b (overflow externals > 1024 repeated pause): stays blocked across repeated pauses and unblocks cleanly on full remount', () => {
    const port = createMockDraftPort({ deferSaves: false })

    // 15a. Real 1030 (> MAX_SERIALIZED_EXTERNAL_ITEMS=1024) items end-to-end across 4 StrictMode mounts
    // (using startOnWorkbench so jsdom does not build 2,000+ preview cards per mount while exercising exact lifecycle logic).
    const ext1030 = Array.from({ length: 1030 }, (_, idx) => ({
      kind: 'external' as const,
      id: `ext-ov-${idx + 1}`,
      locator: `MS/run-${idx + 1}.mzML`,
    }))
    const navStoreOv = createMemoryNavStore()
    const capStoreOv = createMemoryCaptureStore()
    const refOv0 = createRef<MobileCaptureHandle>()
    const mOv0 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          startOnWorkbench={true}
          initialDraft={{ text: '超限外链草稿', items: ext1030 }}
          navSnapshotStore={navStoreOv}
          captureSnapshotStore={capStoreOv}
          controllerRef={refOv0}
        />
      </StrictMode>,
    )
    act(() => {
      refOv0.current!.selectItem('ext-ov-1028')
      refOv0.current!.pause('2026-12-24T18:15:00Z', 'ov-p1')
    })
    const snapOv1 = capStoreOv.load() as MobileCaptureSnapshot
    expect(snapOv1.externalItemsTruncated).toBe(true)
    expect(snapOv1.totalExternalCount).toBe(1030)
    expect(snapOv1.externalItems).toHaveLength(1024)
    expect(snapOv1.itemOrder).toHaveLength(1030)
    expect(snapOv1.selectedItemId).toBe('ext-ov-1028')
    mOv0.unmount()

    // Remount with ONLY 1024 externals -> blocked -> pause #2 while blocked -> MUST keep truncated=true & total=1030!
    const refOv1 = createRef<MobileCaptureHandle>()
    const mOv1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          startOnWorkbench={true}
          initialDraft={{ text: '超限外链草稿', items: ext1030.slice(0, 1024) }}
          navSnapshotStore={navStoreOv}
          captureSnapshotStore={capStoreOv}
          controllerRef={refOv1}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('button', { name: '拍照连拍' })).toHaveProperty('disabled', true)
    act(() => {
      refOv1.current!.pause('2026-12-24T18:16:00Z', 'ov-p2')
    })
    const snapOv2 = capStoreOv.load() as MobileCaptureSnapshot
    expect(snapOv2.externalItemsTruncated).toBe(true)
    expect(snapOv2.totalExternalCount).toBe(1030)
    expect(snapOv2.externalItems).toHaveLength(1024)
    expect(snapOv2.itemOrder).toHaveLength(1030)
    expect(snapOv2.selectedItemId).toBe('ext-ov-1028')
    mOv1.unmount()

    // Remount AGAIN with incomplete externals -> STILL blocked!
    const mOv2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          startOnWorkbench={true}
          initialDraft={{ text: '超限外链草稿', items: ext1030.slice(0, 1024) }}
          navSnapshotStore={navStoreOv}
          captureSnapshotStore={capStoreOv}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('button', { name: '拍照连拍' })).toHaveProperty('disabled', true)
    mOv2.unmount()

    // Remount with COMPLETE 1030 externals -> UNBLOCKS cleanly & restores all 1030 + selection!
    const refOv3 = createRef<MobileCaptureHandle>()
    const mOv3 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          startOnWorkbench={true}
          initialDraft={{ text: '超限外链草稿', items: ext1030 }}
          navSnapshotStore={navStoreOv}
          captureSnapshotStore={capStoreOv}
          controllerRef={refOv3}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('button', { name: '拍照连拍' })).toHaveProperty('disabled', false)
    expect(refOv3.current!.getState().externalItemCount).toBe(1030)
    expect(refOv3.current!.getState().selectedItemId).toBe('ext-ov-1028')
    mOv3.unmount()

    // 15b. Quick-capture UI verification (error banner + save-btn disabled -> enabled) for truncated external recovery
    const ext16 = Array.from({ length: 16 }, (_, idx) => ({
      kind: 'external' as const,
      id: `ext-ui-${idx + 1}`,
      locator: `LC/sample-${idx + 1}.raw`,
    }))
    const draftIdUi = createDraftId()
    const navStoreUi = createMemoryNavStore()
    const capStoreUi = createMemoryCaptureStore()
    capStoreUi.save({
      format: 'eln-mobile-capture/1',
      sessionScopeKey: buildSessionScopeKey(SESSION_A, 1),
      draftId: draftIdUi,
      title: '',
      text: '截断外链 UI 核验',
      activePanel: 'attachments',
      selectedItemId: 'ext-ui-15',
      externalItems: ext16.slice(0, 12).map(({ id, locator }) => ({ id, locator })),
      itemOrder: ext16.map((e) => e.id),
      externalItemsTruncated: true,
      totalExternalCount: 16,
      loadedBaseVersion: 1,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'local' },
      pendingNativeAction: null,
    })

    const refUi1 = createRef<MobileCaptureHandle>()
    const mUi1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '截断外链 UI 核验', items: ext16.slice(0, 12) }}
          navSnapshotStore={navStoreUi}
          captureSnapshotStore={capStoreUi}
          controllerRef={refUi1}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('容量上限')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    act(() => {
      refUi1.current!.pause('2026-12-24T18:17:00Z', 'ui-ov-p2')
    })
    mUi1.unmount()

    const mUi2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '截断外链 UI 核验', items: ext16.slice(0, 12) }}
          navSnapshotStore={navStoreUi}
          captureSnapshotStore={capStoreUi}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('容量上限')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    mUi2.unmount()

    const refUi3 = createRef<MobileCaptureHandle>()
    const mUi3 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '截断外链 UI 核验', items: ext16 }}
          navSnapshotStore={navStoreUi}
          captureSnapshotStore={capStoreUi}
          controllerRef={refUi3}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('mobile-capture-error-banner')).toBeNull()
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', false)
    expect(refUi3.current!.getState().externalItemCount).toBe(16)
    expect(refUi3.current!.getState().selectedItemId).toBe('ext-ui-15')
    mUi3.unmount()
  })

  test('16. REQ-N12-02 #2 (same-act mutation + immediate pause): camera-append, camera-retake, cancel, startNewDraft/clear, and account switch ordering preserve fresh state & never re-accept settled callbacks', async () => {
    const user = userEvent.setup()
    const portA = createMockDraftPort({ deferSaves: false })
    const portB = createMockDraftPort({ deferSaves: false })
    const fileA = createSyntheticPngFile('existing-a.png', 'fa')
    const fileB = createSyntheticPngFile('captured-b.png', 'fb')
    const fileARetake = createSyntheticPngFile('retaken-a.png', 'far')
    const fileC = createSyntheticPngFile('replay-c.png', 'fc')
    const baseItemA = {
      kind: 'file' as const,
      id: 'managed-a',
      file: fileA,
      name: fileA.name,
      bytes: fileA.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }

    // 15a. Existing saved v1 [a] -> camera-append -> SAME act(): completeNativeCapture([b]) + immediate pause()!
    const draftId1 = createDraftId()
    const navStore1 = createMemoryNavStore()
    const capStore1 = createMemoryCaptureStore()
    const nativeReqs1: MobileCaptureNativeAction[] = []
    const ref1 = createRef<MobileCaptureHandle>()
    const m1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraftId={draftId1}
          initialDraft={{ text: '已有 a 的已存草稿', items: [baseItemA] }}
          initialSnapshot={{ draftId: draftId1, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore1}
          captureSnapshotStore={capStore1}
          controllerRef={ref1}
          onRequestNativeCapture={(action) => nativeReqs1.push(action)}
        />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    expect(nativeReqs1).toHaveLength(1)
    const appendBinding = bindingOf(nativeReqs1[0]!)

    let appendAccepted = false
    act(() => {
      appendAccepted = ref1.current!.completeNativeCapture(appendBinding, [fileB])
      ref1.current!.pause('2026-12-24T18:20:00Z', 'same-act-append-pause')
    })
    expect(appendAccepted).toBe(true)

    const liveState1 = ref1.current!.getState()
    expect(liveState1.itemIds).toHaveLength(2)
    expect(liveState1.dirtySinceCommit).toBe(true)
    expect(liveState1.pendingNativeAction).toBeNull()

    const snap1 = capStore1.load() as MobileCaptureSnapshot
    expect(snap1.itemOrder).toEqual(liveState1.itemIds)
    expect(snap1.managedFileIds).toEqual(liveState1.itemIds)
    expect(snap1.dirtySinceCommit).toBe(true)
    expect(snap1.pendingNativeAction).toBeNull()
    expect((navStore1.load() as { pendingCaptureIntent: unknown }).pendingCaptureIntent).toBeNull()
    const capturedBId = liveState1.itemIds[1]!
    m1.unmount()

    // Remount with [a, b] -> keeps full [a, b], dirtySinceCommit=true, pendingNativeAction=null, and rejects old binding!
    const ref1b = createRef<MobileCaptureHandle>()
    const m1b = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraft={{
            text: '已有 a 的已存草稿',
            items: [
              baseItemA,
              {
                kind: 'file',
                id: capturedBId,
                file: fileB,
                name: fileB.name,
                bytes: fileB.size,
                mediaType: 'image/png',
                origin: 'camera',
                limitStatus: 'within_limit',
                uploadDecision: 'managed',
              },
            ],
          }}
          navSnapshotStore={navStore1}
          captureSnapshotStore={capStore1}
          controllerRef={ref1b}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('mobile-capture-error-banner')).toBeNull()
    expect(ref1b.current!.getState().itemIds).toEqual(['managed-a', capturedBId])
    expect(ref1b.current!.getState().dirtySinceCommit).toBe(true)
    expect(ref1b.current!.getState().pendingNativeAction).toBeNull()
    act(() => {
      expect(ref1b.current!.completeNativeCapture(appendBinding, [fileC])).toBe(false)
    })
    expect(ref1b.current!.getState().itemIds).toEqual(['managed-a', capturedBId])
    m1b.unmount()

    // 15b. Existing saved v1 [a] -> camera-retake -> SAME act(): completeNativeCapture([aRetake]) + pause()!
    const draftId2 = createDraftId()
    const navStore2 = createMemoryNavStore()
    const capStore2 = createMemoryCaptureStore()
    const nativeReqs2: MobileCaptureNativeAction[] = []
    const ref2 = createRef<MobileCaptureHandle>()
    const m2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraftId={draftId2}
          initialDraft={{ text: '重拍同批暂停草稿', items: [baseItemA] }}
          initialSnapshot={{ draftId: draftId2, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore2}
          captureSnapshotStore={capStore2}
          controllerRef={ref2}
          onRequestNativeCapture={(action) => nativeReqs2.push(action)}
        />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('mobile-capture-retake-selected-btn'))
    expect(nativeReqs2).toHaveLength(1)
    const retakeBinding = bindingOf(nativeReqs2[0]!)
    act(() => {
      expect(ref2.current!.completeNativeCapture(retakeBinding, [fileARetake])).toBe(true)
      ref2.current!.pause('2026-12-24T18:21:00Z', 'same-act-retake-pause')
    })
    const snap2 = capStore2.load() as MobileCaptureSnapshot
    expect(snap2.managedFileIds).toEqual(['managed-a'])
    expect(snap2.itemOrder).toEqual(['managed-a'])
    expect(snap2.dirtySinceCommit).toBe(true)
    expect(snap2.pendingNativeAction).toBeNull()
    expect((navStore2.load() as { pendingCaptureIntent: unknown }).pendingCaptureIntent).toBeNull()
    m2.unmount()

    const ref2b = createRef<MobileCaptureHandle>()
    const m2b = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraft={{
            text: '重拍同批暂停草稿',
            items: [{ ...baseItemA, file: fileARetake, name: fileARetake.name, bytes: fileARetake.size }],
          }}
          navSnapshotStore={navStore2}
          captureSnapshotStore={capStore2}
          controllerRef={ref2b}
        />
      </StrictMode>,
    )
    expect(ref2b.current!.getState().dirtySinceCommit).toBe(true)
    expect(ref2b.current!.getState().pendingNativeAction).toBeNull()
    act(() => {
      expect(ref2b.current!.completeNativeCapture(retakeBinding, [fileC])).toBe(false)
    })
    m2b.unmount()

    // 15c. Existing saved v1 [a] -> camera-append -> SAME act(): cancelNativeCapture(binding) + pause()!
    const draftId3 = createDraftId()
    const navStore3 = createMemoryNavStore()
    const capStore3 = createMemoryCaptureStore()
    const nativeReqs3: MobileCaptureNativeAction[] = []
    const ref3 = createRef<MobileCaptureHandle>()
    const m3 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraftId={draftId3}
          initialDraft={{ text: '取消同批暂停草稿', items: [baseItemA] }}
          initialSnapshot={{ draftId: draftId3, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore3}
          captureSnapshotStore={capStore3}
          controllerRef={ref3}
          onRequestNativeCapture={(action) => nativeReqs3.push(action)}
        />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    const cancelBinding = bindingOf(nativeReqs3[0]!)
    act(() => {
      expect(ref3.current!.cancelNativeCapture(cancelBinding)).toBe(true)
      ref3.current!.pause('2026-12-24T18:22:00Z', 'same-act-cancel-pause')
    })
    const snap3 = capStore3.load() as MobileCaptureSnapshot
    expect(snap3.managedFileIds).toEqual(['managed-a'])
    expect(snap3.itemOrder).toEqual(['managed-a'])
    expect(snap3.dirtySinceCommit).toBe(false)
    expect(snap3.pendingNativeAction).toBeNull()
    expect((navStore3.load() as { pendingCaptureIntent: unknown }).pendingCaptureIntent).toBeNull()
    m3.unmount()

    const ref3b = createRef<MobileCaptureHandle>()
    const m3b = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraft={{ text: '取消同批暂停草稿', items: [baseItemA] }}
          navSnapshotStore={navStore3}
          captureSnapshotStore={capStore3}
          controllerRef={ref3b}
        />
      </StrictMode>,
    )
    expect(ref3b.current!.getState().dirtySinceCommit).toBe(false)
    expect(ref3b.current!.getState().pendingNativeAction).toBeNull()
    act(() => {
      expect(ref3b.current!.completeNativeCapture(cancelBinding, [fileC])).toBe(false)
    })
    m3b.unmount()

    // 15d. Draft with [a] + text + pending capture -> SAME act(): startNewDraft() + pause() -> NEVER resurrects cleared draft!
    const draftId4 = createDraftId()
    const navStore4 = createMemoryNavStore()
    const capStore4 = createMemoryCaptureStore()
    const nativeReqs4: MobileCaptureNativeAction[] = []
    const ref4 = createRef<MobileCaptureHandle>()
    const m4 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraftId={draftId4}
          initialDraft={{ text: '待清空旧草稿', items: [baseItemA] }}
          initialSnapshot={{ draftId: draftId4, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore4}
          captureSnapshotStore={capStore4}
          controllerRef={ref4}
          onRequestNativeCapture={(action) => nativeReqs4.push(action)}
        />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    const clearedBinding = bindingOf(nativeReqs4[0]!)
    act(() => {
      ref4.current!.startNewDraft()
      ref4.current!.pause('2026-12-24T18:23:00Z', 'same-act-clear-pause')
    })
    const snap4 = capStore4.load() as MobileCaptureSnapshot
    expect(snap4.draftId).not.toBe(draftId4)
    expect(snap4.text).toBe('')
    expect(snap4.managedFileIds).toBeUndefined()
    expect(snap4.itemOrder).toBeUndefined()
    expect(snap4.dirtySinceCommit).toBe(false)
    expect(snap4.pendingNativeAction).toBeNull()
    expect((navStore4.load() as { pendingCaptureIntent: unknown }).pendingCaptureIntent).toBeNull()
    m4.unmount()

    const ref4b = createRef<MobileCaptureHandle>()
    const m4b = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          navSnapshotStore={navStore4}
          captureSnapshotStore={capStore4}
          controllerRef={ref4b}
        />
      </StrictMode>,
    )
    expect(ref4b.current!.getState().draftId).toBe(snap4.draftId)
    expect(ref4b.current!.getState().text).toBe('')
    expect(ref4b.current!.getState().totalItemCount).toBe(0)
    act(() => {
      expect(ref4b.current!.completeNativeCapture(clearedBinding, [fileC])).toBe(false)
    })
    m4b.unmount()

    // 15e. Account switch ordering: A completes native capture -> rerender to (B, storeB) -> outgoing storeA cleared,
    // incoming storeB preserved, stale handleA.pause() & completeNativeCapture() are inert, handleB.pause() writes clean B only!
    const storeA = createMemoryCaptureStore()
    const storeB = createMemoryCaptureStore()
    const navStoreA = createMemoryNavStore()
    const navStoreB = createMemoryNavStore()

    // Seed B's pre-existing paused draft in storeB
    const refBSeed = createRef<MobileCaptureHandle>()
    const mBSeed = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={portB.port}
          navSnapshotStore={navStoreB}
          captureSnapshotStore={storeB}
          controllerRef={refBSeed}
        />
      </StrictMode>,
    )
    await user.type(screen.getByLabelText('实验快记正文'), '乙账号原有暂停稿')
    act(() => {
      refBSeed.current!.pause('2026-12-24T18:24:00Z', 'seed-b-pause')
    })
    mBSeed.unmount()

    // Mount A, start capture, complete & switch A -> B in order
    const nativeReqsSwitch: MobileCaptureNativeAction[] = []
    const refSwitch = createRef<MobileCaptureHandle>()
    const mSwitch = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraft={{ text: '甲账号在途正文', items: [baseItemA] }}
          navSnapshotStore={navStoreA}
          captureSnapshotStore={storeA}
          controllerRef={refSwitch}
          onRequestNativeCapture={(action) => nativeReqsSwitch.push(action)}
        />
      </StrictMode>,
    )
    const oldHandleA = refSwitch.current!
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    const bindingA = bindingOf(nativeReqsSwitch[0]!)
    act(() => {
      expect(oldHandleA.completeNativeCapture(bindingA, [fileB])).toBe(true)
    })
    expect((storeA.load() as MobileCaptureSnapshot).managedFileIds).toHaveLength(2)

    mSwitch.rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={portB.port}
          navSnapshotStore={navStoreB}
          captureSnapshotStore={storeB}
          controllerRef={refSwitch}
        />
      </StrictMode>,
    )
    expect(storeA.load()).toBeNull()
    expect((storeB.load() as MobileCaptureSnapshot).text).toBe('乙账号原有暂停稿')

    // Stale handleA MUST NOT write to storeA/storeB or mutate B!
    act(() => {
      expect(oldHandleA.pause('2026-12-24T18:25:00Z', 'stale-a-pause')).toEqual({ kind: 'none' })
      expect(oldHandleA.completeNativeCapture(bindingA, [fileC])).toBe(false)
    })
    expect(storeA.load()).toBeNull()
    expect((storeB.load() as MobileCaptureSnapshot).text).toBe('乙账号原有暂停稿')

    // Active handleB pause writes clean B draft (ZERO leakage from A)
    act(() => {
      refSwitch.current!.pause('2026-12-24T18:26:00Z', 'active-b-pause')
    })
    const finalSnapB = storeB.load() as MobileCaptureSnapshot
    expect(finalSnapB.sessionScopeKey).toBe(buildSessionScopeKey(SESSION_B, 1))
    expect(finalSnapB.text).toBe('')
    expect(finalSnapB.managedFileIds).toBeUndefined()
    expect(finalSnapB.pendingNativeAction).toBeNull()
    mSwitch.unmount()
  })

  test('17. REQ-N12-02 adversarial hardening: blocked pause preserves pendingNativeAction for complete remount; failNativeCapture(SESSION_EXPIRED) persists lockout across pause+remount; startNewDraft clears navStore & does not abort Draft 2 save; Back on blocked draft keeps reset UI', async () => {
    const user = userEvent.setup()
    const port = createMockDraftPort({ deferSaves: false })
    const fileA = createSyntheticPngFile('hard-a.png', 'ha')
    const fileB = createSyntheticPngFile('hard-b.png', 'hb')
    const fileC = createSyntheticPngFile('hard-c.png', 'hc')
    const itemA = {
      kind: 'file' as const,
      id: 'hard-a',
      file: fileA,
      name: fileA.name,
      bytes: fileA.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const itemB = {
      kind: 'file' as const,
      id: 'hard-b',
      file: fileB,
      name: fileB.name,
      bytes: fileB.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }

    // P1-1: Saved v1 [a, b] + active camera-append -> pause #1 -> remount [a] (blocked) -> pause #2 -> remount [a, b] (unblocked) -> pendingNativeAction intact & completes cleanly!
    const draftId1 = createDraftId()
    const navStore1 = createMemoryNavStore()
    const capStore1 = createMemoryCaptureStore()
    const reqs1: MobileCaptureNativeAction[] = []
    const ref1 = createRef<MobileCaptureHandle>()
    const m1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId1}
          initialDraft={{ text: '挂起拍照重挂保留', items: [itemA, itemB] }}
          initialSnapshot={{ draftId: draftId1, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore1}
          captureSnapshotStore={capStore1}
          controllerRef={ref1}
          onRequestNativeCapture={(a) => reqs1.push(a)}
        />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    const binding1 = bindingOf(reqs1[0]!)
    act(() => {
      ref1.current!.pause('2026-12-24T18:30:00Z', 'h-p1')
    })
    m1.unmount()

    const ref1Blocked = createRef<MobileCaptureHandle>()
    const m1Blocked = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '挂起拍照重挂保留', items: [itemA] }}
          navSnapshotStore={navStore1}
          captureSnapshotStore={capStore1}
          controllerRef={ref1Blocked}
        />
      </StrictMode>,
    )
    expect(ref1Blocked.current!.getState().pendingNativeAction).toBeNull()
    act(() => {
      ref1Blocked.current!.pause('2026-12-24T18:31:00Z', 'h-p2')
    })
    expect((capStore1.load() as MobileCaptureSnapshot).pendingNativeAction?.requestId).toBe(
      binding1.requestId,
    )
    m1Blocked.unmount()

    // Complete remount with [a, b] restores pendingNativeAction & accepts binding1!
    const ref1Complete = createRef<MobileCaptureHandle>()
    const m1Complete = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '挂起拍照重挂保留', items: [itemA, itemB] }}
          navSnapshotStore={navStore1}
          captureSnapshotStore={capStore1}
          controllerRef={ref1Complete}
        />
      </StrictMode>,
    )
    expect(ref1Complete.current!.getState().pendingNativeAction?.requestId).toBe(binding1.requestId)
    act(() => {
      expect(ref1Complete.current!.completeNativeCapture(binding1, [fileC])).toBe(true)
    })
    expect(ref1Complete.current!.getState().managedItemCount).toBe(3)
    m1Complete.unmount()

    // P2-1: Back from a clean blocked draft to workbench still exposes error banner & 新建空白草稿!
    const capStoreBack = createMemoryCaptureStore()
    const navStoreBack = createMemoryNavStore()
    const draftIdBack = createDraftId()
    capStoreBack.save({
      format: 'eln-mobile-capture/1',
      sessionScopeKey: buildSessionScopeKey(SESSION_A, 1),
      draftId: draftIdBack,
      title: '',
      text: '干净受阻稿',
      activePanel: 'note',
      selectedItemId: 'hard-a',
      externalItems: [],
      managedFileIds: ['hard-a', 'hard-b'],
      itemOrder: ['hard-a', 'hard-b'],
      loadedBaseVersion: 1,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'local' },
      pendingNativeAction: null,
    })
    const refBackBlocked = createRef<MobileCaptureHandle>()
    const mBackBlocked = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '干净受阻稿', items: [itemA] }}
          navSnapshotStore={navStoreBack}
          captureSnapshotStore={capStoreBack}
          controllerRef={refBackBlocked}
        />
      </StrictMode>,
    )
    act(() => {
      refBackBlocked.current!.handleBack('h-back-blocked')
    })
    expect(refBackBlocked.current!.getState().activeRouteKind).toBe('workbench')
    expect(screen.getByTestId('mobile-capture-error-banner')).toBeTruthy()
    expect(screen.getByTestId('mobile-capture-reset-blocked-btn')).toBeTruthy()
    mBackBlocked.unmount()

    // P1-2 & P2-2: failNativeCapture(SESSION_EXPIRED) persists fatal saveState across pause + remount, and throwing onCaptureSnapshotChange is isolated!
    const navStore2 = createMemoryNavStore()
    const capStore2 = createMemoryCaptureStore()
    const reqs2: MobileCaptureNativeAction[] = []
    const ref2 = createRef<MobileCaptureHandle>()
    const m2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          navSnapshotStore={navStore2}
          captureSnapshotStore={capStore2}
          controllerRef={ref2}
          onRequestNativeCapture={(a) => reqs2.push(a)}
          onCaptureSnapshotChange={(snap) => {
            expect(Object.isFrozen(snap)).toBe(true)
            throw new Error('observer boom')
          }}
        />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('mobile-capture-shoot-btn'))
    act(() => {
      expect(ref2.current!.failNativeCapture(bindingOf(reqs2[0]!), 'SESSION_EXPIRED')).toBe(true)
      ref2.current!.pause('2026-12-24T18:32:00Z', 'h-exp-pause')
    })
    expect(ref2.current!.getState().sessionLocked).toBe(true)
    expect((capStore2.load() as MobileCaptureSnapshot).saveState).toMatchObject({
      state: 'failed',
      code: 'SESSION_EXPIRED',
    })
    m2.unmount()

    const ref2Remount = createRef<MobileCaptureHandle>()
    const m2Remount = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          navSnapshotStore={navStore2}
          captureSnapshotStore={capStore2}
          controllerRef={ref2Remount}
        />
      </StrictMode>,
    )
    expect(ref2Remount.current!.getState().sessionLocked).toBe(true)
    expect(screen.getByTestId('mobile-capture-shoot-btn')).toHaveProperty('disabled', true)
    m2Remount.unmount()

    // P1-3 & P1-4: startNewDraft() clears navSnapshotStore AND same-act Draft 2 save is NOT aborted on commit!
    const deferPort = createMockDraftPort({ deferSaves: true })
    const navStore3 = createMemoryNavStore()
    const capStore3 = createMemoryCaptureStore()
    const ref3 = createRef<MobileCaptureHandle>()
    const m3 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={deferPort.port}
          initialDraft={{ text: '草稿一内容', items: [] }}
          navSnapshotStore={navStore3}
          captureSnapshotStore={capStore3}
          controllerRef={ref3}
        />
      </StrictMode>,
    )
    act(() => {
      ref3.current!.pause('2026-12-24T18:33:00Z', 'h-d1-pause')
    })
    expect(navStore3.load()).not.toBeNull()
    expect(capStore3.load()).not.toBeNull()

    act(() => {
      ref3.current!.startNewDraft()
    })
    expect(navStore3.load()).toBeNull()
    expect(capStore3.load()).toBeNull()

    await user.type(screen.getByLabelText('实验快记正文'), '草稿二立即保存')
    await user.click(screen.getByTestId('mobile-capture-save-btn'))
    await waitFor(() => expect(deferPort.pendingSaves).toHaveLength(1))
    expect(deferPort.pendingSaves[0]!.signal?.aborted).toBe(false)
    act(() => {
      const s = deferPort.pendingSaves.shift()!
      s.resolve({ draftId: s.input.draftId, version: 1, state: { state: 'local' } })
    })
    await waitFor(() => expect(ref3.current!.getState().committedVersion).toBe(1))
    m3.unmount()
  })

  test('18. REQ-N12-03 #1 (snapshot write QuotaExceededError): preserves prior valid snapshot and missing-file block without calling clear(), notifies unpersisted, while account-switch clear() still works', async () => {
    const portA = createMockDraftPort({ deferSaves: false })
    const portB = createMockDraftPort({ deferSaves: false })
    const draftId = createDraftId()
    const fileA = createSyntheticPngFile('quota-a.png', 'qa')
    const fileB = createSyntheticPngFile('quota-b.png', 'qb')
    const itemA = {
      kind: 'file' as const,
      id: 'quota-a',
      file: fileA,
      name: fileA.name,
      bytes: fileA.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const itemB = {
      kind: 'file' as const,
      id: 'quota-b',
      file: fileB,
      name: fileB.name,
      bytes: fileB.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }

    let savedSnap: unknown = null
    let throwQuotaOnSave = false
    const clearSpy = vi.fn(() => {
      savedSnap = null
    })
    const quotaStore: MobileCaptureSnapshotStore = {
      save: (snap) => {
        if (throwQuotaOnSave) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError')
        }
        savedSnap = snap
      },
      load: () => savedSnap,
      clear: clearSpy,
    }
    const navStore = createMemoryNavStore()

    // Step 1: v1 with [a, b] -> pause #1 writes valid snapshot (NO onCaptureSnapshotChange observer)
    const ref0 = createRef<MobileCaptureHandle>()
    const m0 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraftId={draftId}
          initialDraft={{ text: '配额满防清空测试', items: [itemA, itemB] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore}
          captureSnapshotStore={quotaStore}
          controllerRef={ref0}
        />
      </StrictMode>,
    )
    act(() => {
      ref0.current!.pause('2026-12-24T19:00:00Z', 'q-p1')
    })
    expect((quotaStore.load() as MobileCaptureSnapshot).managedFileIds).toEqual([
      'quota-a',
      'quota-b',
    ])
    m0.unmount()

    // Step 2: Remount with ONLY [a] -> blocked; now make save() throw QuotaExceededError while clear() works!
    throwQuotaOnSave = true
    const ref1 = createRef<MobileCaptureHandle>()
    const m1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraft={{ text: '配额满防清空测试', items: [itemA] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={quotaStore}
          controllerRef={ref1}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('归属不一致')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)

    act(() => {
      ref1.current!.pause('2026-12-24T19:01:00Z', 'q-p2')
    })
    // clear() MUST NOT have been called; prior valid snapshot MUST still be intact; notice informs user!
    expect(clearSpy).not.toHaveBeenCalled()
    expect((quotaStore.load() as MobileCaptureSnapshot).managedFileIds).toEqual([
      'quota-a',
      'quota-b',
    ])
    expect(ref1.current!.getState().text).toBe('配额满防清空测试')
    expect(screen.getByTestId('mobile-capture-notice-banner').textContent).toContain('未能持久化')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    m1.unmount()

    // Step 3: Remount AGAIN with ONLY [a] -> prior intact snapshot keeps missing-file block active!
    const ref2 = createRef<MobileCaptureHandle>()
    const m2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={portA.port}
          initialDraft={{ text: '配额满防清空测试', items: [itemA] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={quotaStore}
          controllerRef={ref2}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('归属不一致')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)

    // Step 4: Explicit account switch A -> B STILL calls clear() on outgoing A's store!
    m2.rerender(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={portB.port}
          navSnapshotStore={createMemoryNavStore()}
          captureSnapshotStore={createMemoryCaptureStore()}
          controllerRef={ref2}
        />
      </StrictMode>,
    )
    expect(clearSpy).toHaveBeenCalledTimes(1)
    expect(quotaStore.load()).toBeNull()
    m2.unmount()
  })

  test('19. REQ-N12-03 #2 (duplicate & cross-kind item ID collisions): blocks [a, a′, b], duplicate externals, and file/external ID collisions without silent overwrite, while clean remount succeeds', () => {
    const port = createMockDraftPort({ deferSaves: false })
    const draftId = createDraftId()
    const fileA = createSyntheticPngFile('orig-a.png', 'orig-a')
    const fileAPrime = createSyntheticPngFile('fake-a-prime.png', 'different-bytes-a-prime')
    const fileB = createSyntheticPngFile('orig-b.png', 'orig-b')
    const itemA = {
      kind: 'file' as const,
      id: 'dup-a',
      file: fileA,
      name: fileA.name,
      bytes: fileA.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const itemAPrime = {
      kind: 'file' as const,
      id: 'dup-a',
      file: fileAPrime,
      name: fileAPrime.name,
      bytes: fileAPrime.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const itemB = {
      kind: 'file' as const,
      id: 'dup-b',
      file: fileB,
      name: fileB.name,
      bytes: fileB.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const ext1 = { kind: 'external' as const, id: 'ext-1', locator: 'NMR/run-1.fid' }
    const ext1Prime = { kind: 'external' as const, id: 'ext-1', locator: 'NMR/run-1-alt.fid' }
    const extCollidingA = { kind: 'external' as const, id: 'dup-a', locator: 'NMR/clash-a.fid' }
    const fileCollidingExt1 = { ...itemA, id: 'ext-1', name: 'clash-ext1.png' }

    const navStore = createMemoryNavStore()
    const capStore = createMemoryCaptureStore()

    // Pause valid v1 with [dup-a, ext-1, dup-b]
    const ref0 = createRef<MobileCaptureHandle>()
    const m0 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: '唯一标识核对草稿', items: [itemA, ext1, itemB] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
          controllerRef={ref0}
        />
      </StrictMode>,
    )
    act(() => {
      ref0.current!.pause('2026-12-24T19:05:00Z', 'dup-p1')
    })
    m0.unmount()

    // 19a. Remount with [a, a′, b] (duplicate managed file ID with different file) -> MUST BLOCK & NOT overwrite a with a′!
    const mDupFile = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '唯一标识核对草稿', items: [itemA, itemAPrime, itemB] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('重复标识')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    expect(screen.queryByText(/fake-a-prime\.png/)).toBeNull()
    mDupFile.unmount()

    // 19b. Remount with duplicate external ID [a, b, ext-1, ext-1′] -> MUST BLOCK!
    const mDupExt = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '唯一标识核对草稿', items: [itemA, itemB, ext1, ext1Prime] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('重复标识')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    mDupExt.unmount()

    // 19c. Cross-kind collision: external reusing managed file ID 'dup-a' -> MUST BLOCK!
    const mCrossExt = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '唯一标识核对草稿', items: [itemA, itemB, extCollidingA] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('跨类型标识冲突')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    mCrossExt.unmount()

    // 19d. Cross-kind collision: file reusing snapshot external ID 'ext-1' -> MUST BLOCK!
    const mCrossFile = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '唯一标识核对草稿', items: [itemA, itemB, fileCollidingExt1] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('跨类型标识冲突')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    mCrossFile.unmount()

    // 19e. Cold boot without snapshot containing duplicate IDs -> MUST ALSO BLOCK!
    const mColdDup = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '冷启动重复项', items: [itemA, itemAPrime] }}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('重复标识')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    mColdDup.unmount()

    // 19f. Positive control: clean remount with unique [a, b, ext-1] unblocks cleanly!
    const refOk = createRef<MobileCaptureHandle>()
    const mOk = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraft={{ text: '唯一标识核对草稿', items: [itemA, itemB, ext1] }}
          navSnapshotStore={navStore}
          captureSnapshotStore={capStore}
          controllerRef={refOk}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('mobile-capture-error-banner')).toBeNull()
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', false)
    expect(refOk.current!.getState().itemIds).toEqual(['dup-a', 'ext-1', 'dup-b'])
    mOk.unmount()
  })

  test('20. REQ-N12-03 #3 (bidirectional file & version verification in runtime restoreSnapshot and cold mount): blocks item drop and v2->v1 downgrade, preserves both inputs, and passes empty-set / same-version / unsaved-edit / cross-account controls', async () => {
    const user = userEvent.setup()
    const port = createMockDraftPort({ deferSaves: false })
    const draftId = createDraftId()
    const fileA = createSyntheticPngFile('bi-a.png', 'bia')
    const fileB = createSyntheticPngFile('bi-b.png', 'bib')
    const itemA = {
      kind: 'file' as const,
      id: 'bi-a',
      file: fileA,
      name: fileA.name,
      bytes: fileA.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const itemB = {
      kind: 'file' as const,
      id: 'bi-b',
      file: fileB,
      name: fileB.name,
      bytes: fileB.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const scopeKeyA = buildSessionScopeKey(SESSION_A, 1)

    // 20a. Clean v1 [a, b] -> pause -> runtime restoreSnapshot with v1 snapshot having ONLY [a] -> REJECTED!
    const navStore1 = createMemoryNavStore()
    const capStore1 = createMemoryCaptureStore()
    const ref1 = createRef<MobileCaptureHandle>()
    const m1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v1 双文件正文', items: [itemA, itemB] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStore1}
          captureSnapshotStore={capStore1}
          controllerRef={ref1}
        />
      </StrictMode>,
    )
    let navSnap1: unknown
    act(() => {
      const eff = ref1.current!.pause('2026-12-24T19:10:00Z', 'bi-p1')
      if (eff.kind === 'paused') navSnap1 = eff.snapshot
    })
    const v1FullSnap = capStore1.load() as MobileCaptureSnapshot
    const v1OnlyASnap: MobileCaptureSnapshot = {
      ...v1FullSnap,
      managedFileIds: ['bi-a'],
      itemOrder: ['bi-a'],
      selectedItemId: 'bi-a',
    }
    const v1EmptySnap: MobileCaptureSnapshot = {
      format: 'eln-mobile-capture/1',
      sessionScopeKey: scopeKeyA,
      draftId,
      title: '',
      text: 'v1 空清单快照',
      activePanel: 'note',
      selectedItemId: null,
      externalItems: [],
      loadedBaseVersion: 1,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'local' },
      pendingNativeAction: null,
    }
    act(() => {
      expect(ref1.current!.restoreSnapshot(navSnap1, v1OnlyASnap)).toEqual({
        kind: 'rejected-snapshot',
        reason: 'active_state_protected',
      })
      expect(ref1.current!.restoreSnapshot(navSnap1, v1EmptySnap)).toEqual({
        kind: 'rejected-snapshot',
        reason: 'active_state_protected',
      })
    })
    expect(ref1.current!.getState().itemIds).toEqual(['bi-a', 'bi-b'])
    expect(ref1.current!.getState().committedVersion).toBe(1)

    // Positive: same-version complete [a, b] snapshot succeeds!
    act(() => {
      expect(ref1.current!.restoreSnapshot(navSnap1, v1FullSnap).kind).toBe('restored-snapshot')
    })
    expect(ref1.current!.getState().itemIds).toEqual(['bi-a', 'bi-b'])
    m1.unmount()

    // 20b & 20c. Clean v2 [a, b] -> pause -> runtime restoreSnapshot with (1) v1 [a] AND (2) v1 full [a, b] AND (3) v1 dirty [a, b] -> ALL REJECTED!
    const navStore2 = createMemoryNavStore()
    const capStore2 = createMemoryCaptureStore()
    const ref2 = createRef<MobileCaptureHandle>()
    const m2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v2 最新正文', items: [itemA, itemB] }}
          initialSnapshot={{ draftId, version: 2, state: { state: 'local' } }}
          navSnapshotStore={navStore2}
          captureSnapshotStore={capStore2}
          controllerRef={ref2}
        />
      </StrictMode>,
    )
    let navSnap2: unknown
    act(() => {
      const eff = ref2.current!.pause('2026-12-24T19:11:00Z', 'bi-p2')
      if (eff.kind === 'paused') navSnap2 = eff.snapshot
    })
    const v1DirtyFullSnap: MobileCaptureSnapshot = {
      ...v1FullSnap,
      text: 'v1 旧版未存补充',
      dirtySinceCommit: true,
    }
    act(() => {
      expect(ref2.current!.restoreSnapshot(navSnap2, v1OnlyASnap)).toEqual({
        kind: 'rejected-snapshot',
        reason: 'active_state_protected',
      })
      expect(ref2.current!.restoreSnapshot(navSnap2, v1FullSnap)).toEqual({
        kind: 'rejected-snapshot',
        reason: 'active_state_protected',
      })
      expect(ref2.current!.restoreSnapshot(navSnap2, v1DirtyFullSnap)).toEqual({
        kind: 'rejected-snapshot',
        reason: 'active_state_protected',
      })
    })
    expect(ref2.current!.getState().itemIds).toEqual(['bi-a', 'bi-b'])
    expect(ref2.current!.getState().committedVersion).toBe(2)
    expect(ref2.current!.getState().loadedBaseVersion).toBe(2)
    expect(ref2.current!.getState().text).toBe('v2 最新正文')

    // Cross-account runtime restoreSnapshot -> rejected with session_mismatch!
    const foreignSnap: MobileCaptureSnapshot = {
      ...v1FullSnap,
      sessionScopeKey: buildSessionScopeKey(SESSION_B, 1),
    }
    act(() => {
      expect(ref2.current!.restoreSnapshot(navSnap2, foreignSnap)).toEqual({
        kind: 'rejected-snapshot',
        reason: 'session_mismatch',
      })
    })
    m2.unmount()

    // 20d. Cold mount: saved v1 pause snapshot (clean AND dirty) vs explicit host v2 [a, b] -> BLOCKED at v2, preserves BOTH inputs!
    for (const [label, snapCandidate] of [
      ['clean-v1', v1FullSnap],
      ['dirty-v1', v1DirtyFullSnap],
    ] as const) {
      const capStoreCold = createMemoryCaptureStore()
      const navStoreCold = createMemoryNavStore()
      capStoreCold.save(snapCandidate)
      const refCold = createRef<MobileCaptureHandle>()
      const mCold = render(
        <StrictMode>
          <MobileCapturePage
            session={SESSION_A}
            draftPort={port.port}
            initialDraftId={draftId}
            initialDraft={{ text: `宿主 v2 正文 (${label})`, items: [itemA, itemB] }}
            initialSnapshot={{ draftId, version: 2, state: { state: 'local' } }}
            navSnapshotStore={navStoreCold}
            captureSnapshotStore={capStoreCold}
            controllerRef={refCold}
          />
        </StrictMode>,
      )
      expect(refCold.current!.getState().committedVersion).toBe(2)
      expect(refCold.current!.getState().loadedBaseVersion).toBe(2)
      expect(refCold.current!.getState().recoveredFromLifecycle).toBe(false)
      expect(refCold.current!.getState().text).toBe(`宿主 v2 正文 (${label})`)
      expect(refCold.current!.getState().itemIds).toEqual(['bi-a', 'bi-b'])
      expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('低于当前')
      expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)

      // Repeated pause while blocked preserves v1 snapshot intact (NEVER overwrites v1 unsaved edits!)
      act(() => {
        refCold.current!.pause('2026-12-24T19:12:00Z', `cold-v2-p-${label}`)
      })
      const persisted = capStoreCold.load() as MobileCaptureSnapshot
      expect(persisted.committedVersion).toBe(1)
      expect(persisted.text).toBe(snapCandidate.text)
      mCold.unmount()
    }

    // 20e. Positive controls:
    // (1) Empty set [] pause + runtime restore + cold remount all succeed cleanly
    const emptyDraftId = createDraftId()
    const navStoreEmpty = createMemoryNavStore()
    const capStoreEmpty = createMemoryCaptureStore()
    const refEmpty = createRef<MobileCaptureHandle>()
    const mEmpty1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={emptyDraftId}
          initialDraft={{ text: '纯文字无原件 v1', items: [] }}
          initialSnapshot={{ draftId: emptyDraftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStoreEmpty}
          captureSnapshotStore={capStoreEmpty}
          controllerRef={refEmpty}
        />
      </StrictMode>,
    )
    let navEmptySnap: unknown
    act(() => {
      const eff = refEmpty.current!.pause('2026-12-24T19:13:00Z', 'empty-p1')
      if (eff.kind === 'paused') navEmptySnap = eff.snapshot
    })
    act(() => {
      expect(refEmpty.current!.restoreSnapshot(navEmptySnap, capStoreEmpty.load()).kind).toBe(
        'restored-snapshot',
      )
    })
    mEmpty1.unmount()

    const refEmpty2 = createRef<MobileCaptureHandle>()
    const mEmpty2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={emptyDraftId}
          initialDraft={{ text: '纯文字无原件 v1', items: [] }}
          initialSnapshot={{ draftId: emptyDraftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStoreEmpty}
          captureSnapshotStore={capStoreEmpty}
          controllerRef={refEmpty2}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('mobile-capture-error-banner')).toBeNull()
    expect(refEmpty2.current!.getState().totalItemCount).toBe(0)
    expect(refEmpty2.current!.getState().text).toBe('纯文字无原件 v1')
    mEmpty2.unmount()

    // (2) Same-version v1 unsaved edits restore cleanly on cold remount, and live unsaved edits reject runtime restoreSnapshot!
    const capStoreDirtyV1 = createMemoryCaptureStore()
    const navStoreDirtyV1 = createMemoryNavStore()
    capStoreDirtyV1.save(v1DirtyFullSnap)
    const refDirtyV1 = createRef<MobileCaptureHandle>()
    const mDirtyV1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v1 旧正文', items: [itemA, itemB] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStoreDirtyV1}
          captureSnapshotStore={capStoreDirtyV1}
          controllerRef={refDirtyV1}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('mobile-capture-error-banner')).toBeNull()
    expect(refDirtyV1.current!.getState().text).toBe('v1 旧版未存补充')
    expect(refDirtyV1.current!.getState().dirtySinceCommit).toBe(true)
    expect(refDirtyV1.current!.getState().itemIds).toEqual(['bi-a', 'bi-b'])
    await user.type(screen.getByLabelText('实验快记正文'), ' + 继续输入')
    act(() => {
      expect(refDirtyV1.current!.restoreSnapshot(navSnap1, v1FullSnap)).toEqual({
        kind: 'rejected-snapshot',
        reason: 'active_state_protected',
      })
    })
    expect(refDirtyV1.current!.getState().text).toBe('v1 旧版未存补充 + 继续输入')
    mDirtyV1.unmount()

    // (3) Cross-account cold mount ignores A's snapshot cleanly
    const refCrossAcc = createRef<MobileCaptureHandle>()
    const mCrossAcc = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_B}
          draftPort={port.port}
          captureSnapshotStore={capStoreDirtyV1}
          controllerRef={refCrossAcc}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('mobile-capture-error-banner')).toBeNull()
    expect(refCrossAcc.current!.getState().text).toBe('')
    expect(refCrossAcc.current!.getState().totalItemCount).toBe(0)
    mCrossAcc.unmount()
  })

  test('21. REQ-N12-03 adversarial hardening: cold mount blocks dropped/altered host externals; SESSION_EXPIRED persists across runtime restoreSnapshot & cold mount pause; workbench surfaces quota notice; nav-only restore checks draftId', () => {
    const port = createMockDraftPort({ deferSaves: false })
    const draftId = createDraftId()
    const fileA = createSyntheticPngFile('h21-a.png', 'h21a')
    const itemA = {
      kind: 'file' as const,
      id: 'h21-a',
      file: fileA,
      name: fileA.name,
      bytes: fileA.size,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const ext1 = { kind: 'external' as const, id: 'ext-h1', locator: 'LC/r1.raw', device: 'LC-01', note: 'n1' }
    const ext2 = { kind: 'external' as const, id: 'ext-h2', locator: 'LC/r2.raw' }
    const scopeKeyA = buildSessionScopeKey(SESSION_A, 1)

    // P1-1: Cold mount with explicit host [a, ext1, ext2] vs clean v1 snapshot having only [a, ext1] -> BLOCKED!
    const capStoreExt = createMemoryCaptureStore()
    capStoreExt.save({
      format: 'eln-mobile-capture/1',
      sessionScopeKey: scopeKeyA,
      draftId,
      title: '',
      text: 'v1 含外链',
      activePanel: 'note',
      selectedItemId: 'h21-a',
      externalItems: [{ id: ext1.id, locator: ext1.locator, device: ext1.device, note: ext1.note }],
      managedFileIds: ['h21-a'],
      itemOrder: ['h21-a', 'ext-h1'],
      loadedBaseVersion: 1,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'local' },
      pendingNativeAction: null,
    })
    const mDropExt = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v1 含外链', items: [itemA, ext1, ext2] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          captureSnapshotStore={capStoreExt}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('mobile-capture-error-banner').textContent).toContain('外链项')
    expect(screen.getByTestId('mobile-capture-save-btn')).toHaveProperty('disabled', true)
    mDropExt.unmount()

    // P1-2a: Runtime restoreSnapshot with SESSION_EXPIRED snapshot locks session & suppresses capture!
    const navStoreExp = createMemoryNavStore()
    const capStoreExp = createMemoryCaptureStore()
    const refExp = createRef<MobileCaptureHandle>()
    const mExp = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v1', items: [] }}
          initialSnapshot={{ draftId, version: 1, state: { state: 'local' } }}
          navSnapshotStore={navStoreExp}
          captureSnapshotStore={capStoreExp}
          controllerRef={refExp}
        />
      </StrictMode>,
    )
    let navSnapExp: unknown
    act(() => {
      const eff = refExp.current!.pause('2026-12-24T19:25:00Z', 'exp-rt-p')
      if (eff.kind === 'paused') navSnapExp = eff.snapshot
    })
    const expiredSnap: MobileCaptureSnapshot = {
      ...(capStoreExp.load() as MobileCaptureSnapshot),
      saveState: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: true },
    }
    act(() => {
      expect(refExp.current!.restoreSnapshot(navSnapExp, expiredSnap).kind).toBe(
        'restored-snapshot',
      )
    })
    expect(refExp.current!.getState().sessionLocked).toBe(true)
    expect(screen.getByTestId('mobile-capture-shoot-btn')).toHaveProperty('disabled', true)
    mExp.unmount()

    // P1-2b: Cold mount with local store snapshot + explicit SESSION_EXPIRED initialSnapshot persists SESSION_EXPIRED on pause -> remount stays locked!
    const capStoreColdExp = createMemoryCaptureStore()
    const navStoreColdExp = createMemoryNavStore()
    capStoreColdExp.save({
      format: 'eln-mobile-capture/1',
      sessionScopeKey: scopeKeyA,
      draftId,
      title: '',
      text: 'v1 本地快照',
      activePanel: 'note',
      selectedItemId: null,
      externalItems: [],
      loadedBaseVersion: 1,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'local' },
      pendingNativeAction: null,
    })
    const refColdExp1 = createRef<MobileCaptureHandle>()
    const mColdExp1 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          initialDraftId={draftId}
          initialDraft={{ text: 'v1 本地快照', items: [] }}
          initialSnapshot={{
            draftId,
            version: 1,
            state: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: true },
          }}
          navSnapshotStore={navStoreColdExp}
          captureSnapshotStore={capStoreColdExp}
          controllerRef={refColdExp1}
        />
      </StrictMode>,
    )
    expect(refColdExp1.current!.getState().sessionLocked).toBe(true)
    act(() => {
      refColdExp1.current!.pause('2026-12-24T19:26:00Z', 'exp-cold-p')
    })
    expect((capStoreColdExp.load() as MobileCaptureSnapshot).saveState).toEqual({
      state: 'failed',
      code: 'SESSION_EXPIRED',
      localCopy: true,
    })
    mColdExp1.unmount()

    const refColdExp2 = createRef<MobileCaptureHandle>()
    const mColdExp2 = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          navSnapshotStore={navStoreColdExp}
          captureSnapshotStore={capStoreColdExp}
          controllerRef={refColdExp2}
        />
      </StrictMode>,
    )
    expect(refColdExp2.current!.getState().sessionLocked).toBe(true)
    mColdExp2.unmount()

    // P2-1 & P2-2: Workbench renders unpersisted notice on QuotaExceededError; nav-only restoreSnapshot rejects mismatched draftId!
    const throwingStore: MobileCaptureSnapshotStore = {
      save: () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      },
      load: () => null,
      clear: () => {},
    }
    const refWb = createRef<MobileCaptureHandle>()
    const mWb = render(
      <StrictMode>
        <MobileCapturePage
          session={SESSION_A}
          draftPort={port.port}
          startOnWorkbench={true}
          captureSnapshotStore={throwingStore}
          controllerRef={refWb}
        />
      </StrictMode>,
    )
    act(() => {
      refWb.current!.pause('2026-12-24T19:27:00Z', 'wb-quota-p')
    })
    expect(screen.getByTestId('mobile-capture-notice-banner').textContent).toContain('未能持久化')
    act(() => {
      expect(
        refWb.current!.restoreSnapshot({
          format: 'eln-mobile-nav/1',
          sessionKey: scopeKeyA,
          routeStack: [
            { id: 'mobile-workbench-root', kind: 'workbench', label: '移动工作台', dirty: false },
            {
              id: 'mobile-quick-capture',
              kind: 'quick-capture',
              label: '手机快记与拍照',
              draftId: createDraftId(),
              dirty: false,
            },
          ],
          pendingCaptureIntent: null,
        }),
      ).toEqual({ kind: 'rejected-snapshot', reason: 'active_state_protected' })
    })
    mWb.unmount()
  })
})
