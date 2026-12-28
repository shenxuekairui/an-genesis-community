// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type {
  CaptureIntentKind,
  DiscardPromptState,
  PendingCaptureIntent,
} from './types.ts'
import {
  DEFAULT_SAFE_AREA_INSETS,
  buildSafeAreaCssVars,
  computeVisualViewportKeyboardInset,
  isKeyboardElementFocused,
  normalizeInsetPx,
  normalizeSafeAreaInsets,
} from './safe-area.ts'
import { DiscardConfirmDialog } from './DiscardConfirmDialog.tsx'
import { CaptureRecoveryBanner } from './CaptureRecoveryBanner.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makePendingIntent(
  kind: CaptureIntentKind,
  overrides: Partial<PendingCaptureIntent> = {},
): PendingCaptureIntent {
  return {
    intentId: 'intent-secret-9f8a7b6c',
    kind,
    sessionKey: 'sess-token-xyz-private',
    draftId: 'draft-local-path-001',
    targetSlotId: 'slot-raw-002',
    routeId: 'route-capture-003',
    startedAt: '2026-12-23T18:00:00Z',
    status: 'pending',
    ...overrides,
  }
}

describe('safe-area utilities', () => {
  test('DEFAULT_SAFE_AREA_INSETS initializes all inset values to 0', () => {
    expect(DEFAULT_SAFE_AREA_INSETS).toEqual({
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      keyboardBottom: 0,
    })
  })

  test('normalizeInsetPx clamps finite non-negative numbers and rejects invalid values', () => {
    expect(normalizeInsetPx(0)).toBe(0)
    expect(normalizeInsetPx(-0)).toBe(0)
    expect(normalizeInsetPx(-12)).toBe(0)
    expect(normalizeInsetPx(Number.NaN)).toBe(0)
    expect(normalizeInsetPx(Number.POSITIVE_INFINITY)).toBe(0)
    expect(normalizeInsetPx(Number.NEGATIVE_INFINITY)).toBe(0)
    expect(normalizeInsetPx('24')).toBe(0)
    expect(normalizeInsetPx(null)).toBe(0)
    expect(normalizeInsetPx(undefined)).toBe(0)
    expect(normalizeInsetPx({})).toBe(0)

    expect(normalizeInsetPx(24)).toBe(24)
    expect(normalizeInsetPx(33.6)).toBe(34)
    expect(normalizeInsetPx(600)).toBe(600)
    expect(normalizeInsetPx(950)).toBe(600)
    expect(normalizeInsetPx(450, 300)).toBe(300)
    expect(normalizeInsetPx(120, 0)).toBe(0)
    expect(normalizeInsetPx(120, -20)).toBe(0)
    expect(normalizeInsetPx(120, Number.NaN)).toBe(0)
    expect(normalizeInsetPx(120, Number.POSITIVE_INFINITY)).toBe(0)
  })

  test('normalizeSafeAreaInsets normalizes nullish and partial inputs', () => {
    expect(normalizeSafeAreaInsets()).toEqual(DEFAULT_SAFE_AREA_INSETS)
    expect(normalizeSafeAreaInsets(null)).toEqual(DEFAULT_SAFE_AREA_INSETS)
    expect(
      normalizeSafeAreaInsets({
        top: 44,
        right: -8,
        bottom: Number.NaN,
        left: 999,
        keyboardBottom: 312.4,
      }),
    ).toEqual({
      top: 44,
      right: 0,
      bottom: 0,
      left: 600,
      keyboardBottom: 312,
    })
  })

  test('computeVisualViewportKeyboardInset computes occluded height and clamps to [0, max(0, innerHeight - 120)]', () => {
    expect(computeVisualViewportKeyboardInset(null, 844)).toBe(0)
    expect(computeVisualViewportKeyboardInset(undefined, 844)).toBe(0)
    expect(computeVisualViewportKeyboardInset({ height: Number.NaN }, 844)).toBe(0)
    expect(computeVisualViewportKeyboardInset({ height: -10 }, 844)).toBe(0)
    expect(computeVisualViewportKeyboardInset({ height: 500, offsetTop: Number.NaN }, 844)).toBe(0)
    expect(computeVisualViewportKeyboardInset({ height: 500 }, 0)).toBe(0)
    expect(computeVisualViewportKeyboardInset({ height: 500 }, -800)).toBe(0)
    expect(computeVisualViewportKeyboardInset({ height: 500 }, Number.POSITIVE_INFINITY)).toBe(0)

    // Keyboard closed
    expect(computeVisualViewportKeyboardInset({ height: 844, offsetTop: 0 }, 844)).toBe(0)
    // Viewport taller than layout window -> clamped to 0
    expect(computeVisualViewportKeyboardInset({ height: 900 }, 844)).toBe(0)
    // Keyboard open 300px without offset
    expect(computeVisualViewportKeyboardInset({ height: 544 }, 844)).toBe(300)
    // Keyboard open with visual viewport offsetTop
    expect(computeVisualViewportKeyboardInset({ height: 544, offsetTop: 40 }, 844)).toBe(260)
    // Negative overscroll offsetTop treated as 0
    expect(computeVisualViewportKeyboardInset({ height: 544, offsetTop: -12 }, 844)).toBe(300)
    // Clamped to windowInnerHeight - 120 (800 - 120 = 680)
    expect(computeVisualViewportKeyboardInset({ height: 40, offsetTop: 0 }, 800)).toBe(680)
    // Very short window where windowInnerHeight <= 120 -> max inset is 0
    expect(computeVisualViewportKeyboardInset({ height: 20 }, 120)).toBe(0)
    expect(computeVisualViewportKeyboardInset({ height: 20 }, 100)).toBe(0)
  })

  test('buildSafeAreaCssVars formats CSS custom properties cleanly and sanitizes invalid values', () => {
    expect(
      buildSafeAreaCssVars({
        top: 44,
        right: 12,
        bottom: 34,
        left: 0,
        keyboardBottom: 296,
      }),
    ).toEqual({
      '--eln-safe-top': '44px',
      '--eln-safe-right': '12px',
      '--eln-safe-bottom': '34px',
      '--eln-safe-left': '0px',
      '--eln-mobile-kb-inset': '296px',
    })

    expect(
      buildSafeAreaCssVars({
        top: -20,
        right: Number.NaN,
        bottom: Number.POSITIVE_INFINITY,
        left: 888,
        keyboardBottom: -5,
      }),
    ).toEqual({
      '--eln-safe-top': '0px',
      '--eln-safe-right': '0px',
      '--eln-safe-bottom': '0px',
      '--eln-safe-left': '600px',
      '--eln-mobile-kb-inset': '0px',
    })
  })

  test('isKeyboardElementFocused detects text-like INPUT, TEXTAREA, and contenteditable elements', () => {
    expect(isKeyboardElementFocused(null)).toBe(false)
    expect(isKeyboardElementFocused(undefined)).toBe(false)

    const button = document.createElement('button')
    const div = document.createElement('div')
    const select = document.createElement('select')
    expect(isKeyboardElementFocused(button)).toBe(false)
    expect(isKeyboardElementFocused(div)).toBe(false)
    expect(isKeyboardElementFocused(select)).toBe(false)

    // Default <input> without type attribute defaults to text
    const defaultInput = document.createElement('input')
    expect(isKeyboardElementFocused(defaultInput)).toBe(true)

    for (const type of ['text', 'search', 'password', 'email', 'tel', 'url', 'number']) {
      const input = document.createElement('input')
      input.setAttribute('type', type)
      expect(isKeyboardElementFocused(input)).toBe(true)
    }

    for (const type of ['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color', 'hidden', 'date']) {
      const input = document.createElement('input')
      input.setAttribute('type', type)
      expect(isKeyboardElementFocused(input)).toBe(false)
    }

    const disabledInput = document.createElement('input')
    disabledInput.setAttribute('type', 'text')
    disabledInput.setAttribute('disabled', '')
    expect(isKeyboardElementFocused(disabledInput)).toBe(false)

    const readonlyInput = document.createElement('input')
    readonlyInput.setAttribute('type', 'text')
    readonlyInput.setAttribute('readonly', '')
    expect(isKeyboardElementFocused(readonlyInput)).toBe(false)

    const textarea = document.createElement('textarea')
    expect(isKeyboardElementFocused(textarea)).toBe(true)

    const readonlyTextarea = document.createElement('textarea')
    readonlyTextarea.setAttribute('readonly', '')
    expect(isKeyboardElementFocused(readonlyTextarea)).toBe(false)

    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    const innerSpan = document.createElement('span')
    editable.appendChild(innerSpan)
    expect(isKeyboardElementFocused(editable)).toBe(true)
    expect(isKeyboardElementFocused(innerSpan)).toBe(true)

    const plainEditable = document.createElement('div')
    plainEditable.setAttribute('contenteditable', '')
    expect(isKeyboardElementFocused(plainEditable)).toBe(true)

    const nonEditable = document.createElement('div')
    nonEditable.setAttribute('contenteditable', 'false')
    expect(isKeyboardElementFocused(nonEditable)).toBe(false)

    const nestedNonEditable = document.createElement('div')
    nestedNonEditable.setAttribute('contenteditable', 'false')
    const nestedChild = document.createElement('span')
    nestedNonEditable.appendChild(nestedChild)
    editable.appendChild(nestedNonEditable)
    expect(isKeyboardElementFocused(nestedChild)).toBe(false)
  })
})

describe('DiscardConfirmDialog', () => {
  test('remains closed when prompt is null and never fires callbacks', () => {
    const onKeepEditing = vi.fn()
    const onConfirmDiscard = vi.fn()

    const { container } = render(
      <StrictMode>
        <DiscardConfirmDialog
          prompt={null}
          onKeepEditing={onKeepEditing}
          onConfirmDiscard={onConfirmDiscard}
        />
      </StrictMode>,
    )

    const dialog = container.querySelector('dialog')
    expect(dialog).toBeTruthy()
    expect(dialog?.hasAttribute('open')).toBe(false)
    expect(screen.queryByRole('heading', { name: '离开前确认未保存内容' })).toBeNull()
    expect(onKeepEditing).not.toHaveBeenCalled()
    expect(onConfirmDiscard).not.toHaveBeenCalled()
  })

  test('opens with 继续编辑 focused by default, Escape calls onKeepEditing only, and focus returns to trigger', async () => {
    const user = userEvent.setup()
    const onKeepEditing = vi.fn()
    const onConfirmDiscard = vi.fn()

    const backPrompt: DiscardPromptState = {
      routeId: 'route-quick-1',
      routeLabel: '快速记录',
      reason: 'back',
    }

    function Harness() {
      const [prompt, setPrompt] = useState<DiscardPromptState | null>(null)
      return (
        <div>
          <button type="button" onClick={() => setPrompt(backPrompt)}>
            返回上一页
          </button>
          <DiscardConfirmDialog
            prompt={prompt}
            onKeepEditing={() => {
              onKeepEditing()
              setPrompt(null)
            }}
            onConfirmDiscard={() => {
              onConfirmDiscard()
              setPrompt(null)
            }}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    )

    const trigger = screen.getByRole('button', { name: '返回上一页' })
    await user.click(trigger)

    expect(screen.getByRole('heading', { name: '离开前确认未保存内容' })).toBeTruthy()
    expect(
      screen.getByText('「快速记录」有尚未写入本机草稿的内容，直接离开将放弃当前未保存编辑。'),
    ).toBeTruthy()
    expect(screen.queryByText(/即将切换至/)).toBeNull()

    const keepBtn = screen.getByRole('button', { name: '继续编辑' })
    expect(document.activeElement).toBe(keepBtn)

    // Escape triggers safe keep-editing action, never discard, and restores focus
    await user.keyboard('{Escape}')
    expect(onKeepEditing).toHaveBeenCalledTimes(1)
    expect(onConfirmDiscard).toHaveBeenCalledTimes(0)
    expect(document.activeElement).toBe(trigger)

    // Reopen and click header close button -> also calls onKeepEditing only
    await user.click(trigger)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '继续编辑' }))
    await user.click(screen.getByRole('button', { name: '关闭对话框' }))
    expect(onKeepEditing).toHaveBeenCalledTimes(2)
    expect(onConfirmDiscard).toHaveBeenCalledTimes(0)
    expect(document.activeElement).toBe(trigger)

    // Reopen and click 继续编辑 -> calls onKeepEditing only and restores focus
    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: '继续编辑' }))
    expect(onKeepEditing).toHaveBeenCalledTimes(3)
    expect(onConfirmDiscard).toHaveBeenCalledTimes(0)
    expect(document.activeElement).toBe(trigger)

    // Reopen and click outside dialog (backdrop light-dismiss) -> calls onKeepEditing only
    await user.click(trigger)
    const dialogEl = document.querySelector('dialog') as HTMLDialogElement
    fireEvent.pointerDown(dialogEl, { clientX: -10, clientY: -10 })
    fireEvent.pointerUp(dialogEl, { clientX: -10, clientY: -10 })
    expect(onKeepEditing).toHaveBeenCalledTimes(4)
    expect(onConfirmDiscard).toHaveBeenCalledTimes(0)
    expect(document.activeElement).toBe(trigger)
  })

  test('restores focus to fallback target when original trigger becomes hidden', async () => {
    const user = userEvent.setup()
    const backPrompt: DiscardPromptState = {
      routeId: 'route-quick-fallback',
      routeLabel: '快速记录',
      reason: 'back',
    }

    function FallbackHarness() {
      const [prompt, setPrompt] = useState<DiscardPromptState | null>(null)
      const [hideTrigger, setHideTrigger] = useState(false)
      return (
        <div>
          <button
            type="button"
            style={hideTrigger ? { display: 'none' } : undefined}
            onClick={() => setPrompt(backPrompt)}
          >
            原返回按钮
          </button>
          <button type="button" data-mobile-fallback="true">
            兜底返回入口
          </button>
          <button type="button" onClick={() => setHideTrigger(true)}>
            隐藏原按钮
          </button>
          <DiscardConfirmDialog
            prompt={prompt}
            getFallbackFocusTarget={() =>
              document.querySelector('[data-mobile-fallback="true"]') as HTMLElement | null
            }
            onKeepEditing={() => setPrompt(null)}
            onConfirmDiscard={() => setPrompt(null)}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <FallbackHarness />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '原返回按钮' }))
    await user.click(screen.getByRole('button', { name: '隐藏原按钮' }))
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '兜底返回入口' }))
  })

  test('displays target route label for navigate reason and triggers onConfirmDiscard when confirmed', async () => {
    const user = userEvent.setup()
    const onKeepEditing = vi.fn()
    const onConfirmDiscard = vi.fn()

    const navigatePrompt: DiscardPromptState = {
      routeId: 'route-quick-2',
      routeLabel: '快速记录',
      reason: 'navigate',
      targetRoute: {
        id: 'route-workbench',
        kind: 'workbench',
        label: '实验工作台',
      },
    }

    render(
      <StrictMode>
        <DiscardConfirmDialog
          prompt={navigatePrompt}
          onKeepEditing={onKeepEditing}
          onConfirmDiscard={onConfirmDiscard}
        />
      </StrictMode>,
    )

    expect(screen.getByText('即将切换至「实验工作台」')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '继续编辑' }))

    await user.click(screen.getByRole('button', { name: '放弃并离开' }))
    expect(onConfirmDiscard).toHaveBeenCalledTimes(1)
    expect(onKeepEditing).toHaveBeenCalledTimes(0)
  })

  test('blocks both buttons and dismiss actions while busy is true', async () => {
    const user = userEvent.setup()
    const onKeepEditing = vi.fn()
    const onConfirmDiscard = vi.fn()

    const prompt: DiscardPromptState = {
      routeId: 'route-capture-1',
      routeLabel: '快拍录入',
      reason: 'close-route',
    }

    const { container } = render(
      <StrictMode>
        <DiscardConfirmDialog
          prompt={prompt}
          busy
          onKeepEditing={onKeepEditing}
          onConfirmDiscard={onConfirmDiscard}
        />
      </StrictMode>,
    )

    const dialog = container.querySelector('dialog')
    expect(dialog?.getAttribute('closedby')).toBe('closerequest')

    const keepBtn = screen.getByRole('button', { name: '继续编辑' }) as HTMLButtonElement
    const discardBtn = screen.getByRole('button', { name: '放弃并离开' }) as HTMLButtonElement
    expect(keepBtn.disabled).toBe(true)
    expect(discardBtn.disabled).toBe(true)

    fireEvent.click(keepBtn)
    fireEvent.click(discardBtn)
    if (dialog) {
      fireEvent.pointerDown(dialog, { clientX: -10, clientY: -10 })
      fireEvent.pointerUp(dialog, { clientX: -10, clientY: -10 })
    }
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: '关闭对话框' }))

    expect(onKeepEditing).not.toHaveBeenCalled()
    expect(onConfirmDiscard).not.toHaveBeenCalled()
  })
})

describe('CaptureRecoveryBanner', () => {
  test('renders nothing when intent is null', () => {
    const { container } = render(
      <StrictMode>
        <CaptureRecoveryBanner intent={null} recoveredFromLifecycle={false} />
      </StrictMode>,
    )

    expect(container.firstChild).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  const kindCases: readonly { readonly kind: CaptureIntentKind; readonly label: string }[] = [
    { kind: 'camera-append', label: '连续拍摄' },
    { kind: 'camera-retake', label: '重拍单页' },
    { kind: 'album-pick', label: '相册多选' },
    { kind: 'file-import', label: '文件导入' },
  ]

  test.each(kindCases)(
    'renders honest waiting and recoveredFromLifecycle copy for $kind ($label) without claiming saved or echoing internal identifiers',
    ({ kind, label }) => {
      const intent = makePendingIntent(kind)

      const { rerender } = render(
        <StrictMode>
          <CaptureRecoveryBanner intent={intent} recoveredFromLifecycle={false} />
        </StrictMode>,
      )

      const waitingBanner = screen.getByRole('status')
      expect(waitingBanner.getAttribute('aria-live')).toBe('polite')
      expect(waitingBanner.textContent).toContain(
        `正在等待「${label}」原生采集返回，返回前已保留当前草稿与上下文。`,
      )
      expect(waitingBanner.textContent).not.toContain('已保存')
      expect(waitingBanner.textContent).not.toContain('已同步')
      expect(waitingBanner.textContent).not.toContain('已上传')
      expect(waitingBanner.textContent).not.toContain(intent.intentId)
      expect(waitingBanner.textContent).not.toContain(intent.sessionKey)
      expect(waitingBanner.textContent).not.toContain(intent.draftId)
      expect(waitingBanner.textContent).not.toContain(intent.targetSlotId ?? '')

      rerender(
        <StrictMode>
          <CaptureRecoveryBanner intent={intent} recoveredFromLifecycle />
        </StrictMode>,
      )

      const recoveredBanner = screen.getByRole('status')
      expect(recoveredBanner.getAttribute('aria-live')).toBe('polite')
      expect(recoveredBanner.textContent).toContain(
        `已从后台恢复未完成的「${label}」采集任务，正在等待原生采集回执，不会重复创建记录。`,
      )
      expect(recoveredBanner.textContent).not.toContain('已保存')
      expect(recoveredBanner.textContent).not.toContain('已同步')
      expect(recoveredBanner.textContent).not.toContain('已上传')
      expect(recoveredBanner.textContent).not.toContain(intent.intentId)
      expect(recoveredBanner.textContent).not.toContain(intent.sessionKey)
      expect(recoveredBanner.textContent).not.toContain(intent.draftId)
      expect(recoveredBanner.textContent).not.toContain(intent.targetSlotId ?? '')
    },
  )

  test('wires optional resume and cancel callbacks and respects disabled state', async () => {
    const user = userEvent.setup()
    const onResumeWaiting = vi.fn()
    const onCancelIntent = vi.fn()
    const intent = makePendingIntent('camera-append', { intentId: 'intent-abc-42' })

    const { rerender } = render(
      <StrictMode>
        <CaptureRecoveryBanner
          intent={intent}
          recoveredFromLifecycle
          onResumeWaiting={onResumeWaiting}
          onCancelIntent={onCancelIntent}
        />
      </StrictMode>,
    )

    const banner = screen.getByRole('status')
    const resumeBtn = within(banner).getByRole('button', { name: '继续等待' }) as HTMLButtonElement
    const cancelBtn = within(banner).getByRole('button', {
      name: '取消本次采集等待',
    }) as HTMLButtonElement

    expect(resumeBtn.disabled).toBe(false)
    expect(cancelBtn.disabled).toBe(false)

    await user.click(resumeBtn)
    expect(onResumeWaiting).toHaveBeenCalledTimes(1)

    await user.click(cancelBtn)
    expect(onCancelIntent).toHaveBeenCalledTimes(1)
    expect(onCancelIntent).toHaveBeenCalledWith('intent-abc-42')

    // Disabled state blocks both buttons
    rerender(
      <StrictMode>
        <CaptureRecoveryBanner
          intent={intent}
          recoveredFromLifecycle
          disabled
          onResumeWaiting={onResumeWaiting}
          onCancelIntent={onCancelIntent}
        />
      </StrictMode>,
    )

    const disabledResumeBtn = within(banner).getByRole('button', {
      name: '继续等待',
    }) as HTMLButtonElement
    const disabledCancelBtn = within(banner).getByRole('button', {
      name: '取消本次采集等待',
    }) as HTMLButtonElement
    expect(disabledResumeBtn.disabled).toBe(true)
    expect(disabledCancelBtn.disabled).toBe(true)

    fireEvent.click(disabledResumeBtn)
    fireEvent.click(disabledCancelBtn)
    expect(onResumeWaiting).toHaveBeenCalledTimes(1)
    expect(onCancelIntent).toHaveBeenCalledTimes(1)
  })
})
