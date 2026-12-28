import { expect, test, type Page } from '@playwright/test'
import type * as QuickNoteHarnessModule from '../../../../web/src/views/quick-note/harness.ts'

type QuickNoteHarnessApi = typeof QuickNoteHarnessModule
type QuickNoteHarnessHandle = ReturnType<QuickNoteHarnessApi['mountQuickNoteHarness']>

type HarnessWindow = Window & {
  __n05QuickNote?: QuickNoteHarnessHandle | undefined
}

const QUICK_NOTE_HARNESS_PATH = '/src/views/quick-note/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

type PageGuards = {
  apiWrites: string[]
  pageErrors: string[]
  assertClean: () => void
}

function attachPageGuards(page: Page): PageGuards {
  const apiWrites: string[] = []
  const pageErrors: string[] = []

  page.on('request', (request) => {
    const rawUrl = request.url()
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return
    }

    const method = request.method().toUpperCase()
    if (
      (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') &&
      parsed.pathname.startsWith('/api/')
    ) {
      apiWrites.push(`${method} ${parsed.pathname}`)
    }
  })

  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
  })

  return {
    apiWrites,
    pageErrors,
    assertClean() {
      expect(apiWrites, 'Expected zero write requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
    },
  }
}

async function unmountQuickNoteHarness(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__n05QuickNote) {
      win.__n05QuickNote.unmount()
      win.__n05QuickNote = undefined
    }
  })
}

async function remountQuickNoteHarness(
  page: Page,
  options: QuickNoteHarnessModule.MountQuickNoteHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__n05QuickNote) {
        win.__n05QuickNote.unmount()
        win.__n05QuickNote = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as QuickNoteHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__n05QuickNote = mod.mountQuickNoteHarness(freshRoot, opts)
    },
    { modulePath: QUICK_NOTE_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('quick-note-view')).toBeVisible()
  await expect(page.getByTestId('harness-status')).toBeVisible()
}

async function mountQuickNoteHarness(
  page: Page,
  options: QuickNoteHarnessModule.MountQuickNoteHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountQuickNoteHarness(page, options)
  return guards
}

async function readQuickNoteLog(
  page: Page,
): Promise<QuickNoteHarnessModule.QuickNoteHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__n05QuickNote
    if (!handle) throw new Error('Missing window.__n05QuickNote handle')
    return JSON.parse(
      JSON.stringify(handle.log),
    ) as QuickNoteHarnessModule.QuickNoteHarnessEventLog
  })
}

async function setQuickNoteHarnessState(
  page: Page,
  patch: Partial<QuickNoteHarnessModule.QuickNoteHarnessState>,
): Promise<void> {
  await page.evaluate((nextPatch) => {
    const handle = (window as HarnessWindow).__n05QuickNote
    if (!handle) throw new Error('Missing window.__n05QuickNote handle')
    handle.setState(nextPatch)
  }, patch)
}

async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(width)
}

async function expectTapTargetsAndTypography(
  page: Page,
  options: { expectTitleInput?: boolean | undefined } = {},
): Promise<void> {
  const audit = await page.evaluate(() => {
    const failures: string[] = []
    let buttonCount = 0
    let symbolButtonCount = 0
    let textareaCount = 0
    let textInputCount = 0

    const isVisible = (el: HTMLElement): boolean => {
      let cur: HTMLElement | null = el
      while (cur) {
        if (cur.hasAttribute('hidden')) return false
        const style = window.getComputedStyle(cur)
        if (style.display === 'none' || style.visibility === 'hidden') return false
        cur = cur.parentElement
      }
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }

    const symbolToolbar = document.querySelector('[role="group"][aria-label="常用实验符号"]')
    for (const btn of Array.from(document.querySelectorAll('button'))) {
      if (!isVisible(btn)) continue
      buttonCount += 1
      const inSymbolBar = Boolean(symbolToolbar && symbolToolbar.contains(btn))
      if (inSymbolBar) symbolButtonCount += 1
      const rect = btn.getBoundingClientRect()
      if (rect.height < 44) {
        failures.push(
          `button "${btn.getAttribute('aria-label') ?? btn.textContent?.trim() ?? ''}" height=${rect.height.toFixed(1)}px`,
        )
      }
      if (inSymbolBar && rect.width < 44) {
        failures.push(
          `symbol button "${btn.getAttribute('aria-label') ?? btn.textContent?.trim() ?? ''}" width=${rect.width.toFixed(1)}px`,
        )
      }
    }

    for (const field of Array.from(
      document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea'),
    )) {
      if (!isVisible(field)) continue
      if (field.tagName === 'TEXTAREA') textareaCount += 1
      if (field.tagName === 'INPUT') textInputCount += 1
      const rect = field.getBoundingClientRect()
      const fontSize = parseFloat(window.getComputedStyle(field).fontSize)
      if (rect.height < 44) {
        failures.push(`field ${field.tagName}#${field.id} height=${rect.height.toFixed(1)}px`)
      }
      if (Number.isNaN(fontSize) || fontSize < 16) {
        failures.push(`field ${field.tagName}#${field.id} fontSize=${fontSize}px`)
      }
    }

    return { failures, buttonCount, symbolButtonCount, textareaCount, textInputCount }
  })

  expect(audit.buttonCount).toBeGreaterThanOrEqual(9)
  expect(audit.symbolButtonCount).toBe(6)
  expect(audit.textareaCount).toBe(1)
  if (options.expectTitleInput) {
    expect(audit.textInputCount).toBe(1)
  }
  expect(audit.failures).toEqual([])
}

test.describe('N05 QuickNoteView real-browser E2E', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`responsive layout, >=44px tap targets & >=16px fonts at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountQuickNoteHarness(page, {
        offline: true,
        draftKey: `resp-${viewport.width}`,
      })

      try {
        await expectNoHorizontalOverflow(page, viewport.width)
        await expectTapTargetsAndTypography(page, { expectTitleInput: false })

        const titleToggle = page.getByRole('button', { name: '添加可选标题' })
        await titleToggle.click()
        await expect(page.getByRole('button', { name: '收起标题' })).toHaveAttribute(
          'aria-expanded',
          'true',
        )
        await expect(page.getByLabel('可选标题')).toBeVisible()

        await expectNoHorizontalOverflow(page, viewport.width)
        await expectTapTargetsAndTypography(page, { expectTitleInput: true })

        if (viewport.width === 360 && viewport.height === 640) {
          const footer = page.getByTestId('quick-note-footer')
          const baselinePaddingBottom = await footer.evaluate((el) =>
            parseFloat(window.getComputedStyle(el).paddingBottom),
          )

          await setQuickNoteHarnessState(page, { simulatedKeyboardInsetPx: 260 })
          await expect(page.locator('main[data-simulated-keyboard-inset="260"]')).toBeVisible()

          const keyboardLayout = await page.evaluate(() => {
            const footerEl = document.querySelector<HTMLElement>('[data-testid="quick-note-footer"]')
            if (!footerEl) throw new Error('Missing quick-note-footer')
            const paddingBottom = parseFloat(window.getComputedStyle(footerEl).paddingBottom)
            const actionButtons = Array.from(footerEl.querySelectorAll('button')).map((btn) => {
              const r = btn.getBoundingClientRect()
              return {
                label: btn.textContent?.trim() ?? '',
                top: r.top,
                bottom: r.bottom,
                left: r.left,
                right: r.right,
                height: r.height,
              }
            })
            return {
              paddingBottom,
              scrollWidth: document.documentElement.scrollWidth,
              actionButtons,
            }
          })

          expect(keyboardLayout.paddingBottom).toBeGreaterThanOrEqual(baselinePaddingBottom + 250)
          expect(keyboardLayout.scrollWidth).toBeLessThanOrEqual(viewport.width)
          expect(keyboardLayout.actionButtons).toHaveLength(2)
          for (const btn of keyboardLayout.actionButtons) {
            expect(btn.height, `Action button "${btn.label}" height`).toBeGreaterThanOrEqual(44)
            expect(btn.top, `Action button "${btn.label}" top inside viewport`).toBeGreaterThanOrEqual(0)
            expect(
              btn.bottom,
              `Action button "${btn.label}" visible above 260px simulated keyboard`,
            ).toBeLessThanOrEqual(viewport.height - 260 + 2)
            expect(btn.left, `Action button "${btn.label}" left inside viewport`).toBeGreaterThanOrEqual(0)
            expect(
              btn.right,
              `Action button "${btn.label}" right inside viewport`,
            ).toBeLessThanOrEqual(viewport.width)
          }
        }
      } finally {
        await unmountQuickNoteHarness(page)
      }

      guards.assertClean()
    })
  }

  test('Chinese IME composition protection, multiline Enter, scientific symbols at caret & multiline paste', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountQuickNoteHarness(page, {
      draftKey: 'ime-paste-draft',
    })

    try {
      const textarea = page.getByLabel('实验快记正文')
      await textarea.focus()
      await textarea.fill('初始电化学记录')

      // 1. IME compositionstart + Ctrl+Enter (isComposing: true) and immediate post-compositionend (<50ms)
      await textarea.evaluate((el) => {
        el.dispatchEvent(
          new CompositionEvent('compositionstart', {
            bubbles: true,
            data: 'shiyan',
          }),
        )
      })
      await expect(textarea).toHaveAttribute('data-ime-composing', 'true')

      const postEndDeltaMs = await textarea.evaluate((el) => {
        const ctrlEnterWhileComposing = new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        })
        el.dispatchEvent(ctrlEnterWhileComposing)

        const endEv = new CompositionEvent('compositionend', {
          bubbles: true,
          data: '实验',
        })
        el.dispatchEvent(endEv)

        // Dispatch immediately within <50ms of compositionend (Safari/WebKit guard)
        const ctrlEnterRightAfterEnd = new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          isComposing: false,
          bubbles: true,
          cancelable: true,
        })
        el.dispatchEvent(ctrlEnterRightAfterEnd)

        return Math.abs(ctrlEnterRightAfterEnd.timeStamp - endEv.timeStamp)
      })
      expect(postEndDeltaMs).toBeLessThan(50)
      await expect(textarea).toHaveAttribute('data-ime-composing', 'false')

      // Wait beyond 50ms window and verify keyCode === 229 guard independently
      await page.waitForTimeout(80)
      const dispatchedKeyCode = await textarea.evaluate((el) => {
        const keyCode229Ev = new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          isComposing: false,
          bubbles: true,
          cancelable: true,
        })
        Object.defineProperty(keyCode229Ev, 'keyCode', {
          configurable: true,
          value: 229,
        })
        el.dispatchEvent(keyCode229Ev)
        return keyCode229Ev.keyCode
      })
      expect(dispatchedKeyCode).toBe(229)

      let log = await readQuickNoteLog(page)
      expect(log.submits).toHaveLength(0)

      // 2. Plain Enter inserts newline in multiline Chinese input with 0 premature submissions
      const multilineExpected = '样品 Cu-01 恒电位测试\n第二行观察：气泡析出均匀'
      await textarea.fill('')
      await textarea.focus()
      await page.keyboard.insertText('样品 Cu-01 恒电位测试')
      await page.keyboard.press('Enter')
      await page.keyboard.insertText('第二行观察：气泡析出均匀')

      await expect(textarea).toHaveValue(multilineExpected)
      await expect(page.getByTestId('quick-note-counter')).toHaveText('27 字符 · 2 行')
      log = await readQuickNoteLog(page)
      expect(log.submits).toHaveLength(0)

      // 3. Scientific symbol buttons (−, ±, ℃, μL, →) insert at exact caret and keep focus on textarea
      await textarea.fill('1.40 V 0.02, 25, 100, A B')
      const symbolInsertions: ReadonlyArray<{
        ariaLabel: string
        caret: number
        expectedText: string
        expectedCaret: number
      }> = [
        {
          ariaLabel: '插入负号 −',
          caret: 0,
          expectedText: '−1.40 V 0.02, 25, 100, A B',
          expectedCaret: 1,
        },
        {
          ariaLabel: '插入正负号 ±',
          caret: 8,
          expectedText: '−1.40 V ±0.02, 25, 100, A B',
          expectedCaret: 9,
        },
        {
          ariaLabel: '插入摄氏度 ℃',
          caret: 17,
          expectedText: '−1.40 V ±0.02, 25℃, 100, A B',
          expectedCaret: 18,
        },
        {
          ariaLabel: '插入微升 μL',
          caret: 23,
          expectedText: '−1.40 V ±0.02, 25℃, 100μL, A B',
          expectedCaret: 25,
        },
        {
          ariaLabel: '插入反应箭头 →',
          caret: 29,
          expectedText: '−1.40 V ±0.02, 25℃, 100μL, A →B',
          expectedCaret: 30,
        },
      ]

      for (const step of symbolInsertions) {
        await textarea.evaluate((el, pos) => {
          const input = el as HTMLTextAreaElement
          input.focus()
          input.setSelectionRange(pos, pos)
        }, step.caret)

        await page.getByRole('button', { name: step.ariaLabel }).click()
        await expect(textarea).toHaveValue(step.expectedText)

        const caretState = await textarea.evaluate((el) => {
          const input = el as HTMLTextAreaElement
          return {
            isFocused: document.activeElement === input,
            selectionStart: input.selectionStart,
            selectionEnd: input.selectionEnd,
          }
        })
        expect(caretState.isFocused, `Focus should return to textarea after ${step.ariaLabel}`).toBe(
          true,
        )
        expect(caretState.selectionStart).toBe(step.expectedCaret)
        expect(caretState.selectionEnd).toBe(step.expectedCaret)
      }

      // 4. Multiline paste with CRLF + leading/trailing spaces + supplementary emoji
      const rawPaste = '  第一行：−1.40 V ± 0.02\r\n第二行：25.0 ℃ · 100 μL 🧪  '
      const expectedNormalized = '  第一行：−1.40 V ± 0.02\n第二行：25.0 ℃ · 100 μL 🧪  '
      const expectedCodePoints = Array.from(expectedNormalized).length

      await textarea.fill('')
      await textarea.focus()
      await textarea.evaluate((el, text) => {
        const dt = new DataTransfer()
        dt.setData('text/plain', text)
        const pasteEv = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        })
        el.dispatchEvent(pasteEv)
      }, rawPaste)

      await expect(textarea).toHaveValue(expectedNormalized)
      // Verify supplementary emoji counted as 1 Unicode code point (not 2 UTF-16 code units)
      expect(expectedCodePoints).toBe(expectedNormalized.length - 1)
      await expect(page.getByTestId('quick-note-counter')).toHaveText(
        `${expectedCodePoints} 字符 · 2 行`,
      )

      // 5. After IME composition settles (>50ms), Ctrl+Enter submits exactly once with exact text
      await page.waitForTimeout(80)
      await textarea.focus()
      await textarea.press('Control+Enter')

      await expect(page.locator('[data-save-state="local"]')).toBeVisible()
      log = await readQuickNoteLog(page)
      expect(log.submits).toHaveLength(1)
      expect(log.submits[0]).toEqual({ text: expectedNormalized })
    } finally {
      await unmountQuickNoteHarness(page)
    }

    guards.assertClean()
  })

  test('receipt-only status, single-submit mutual exclusion, STORAGE_FULL preservation & omitted onSubmit', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountQuickNoteHarness(page, {
      draftKey: 'receipt-mutex-draft',
      simulatedSaveDelayMs: 250,
    })

    try {
      const textarea = page.getByLabel('实验快记正文')
      const saveStatus = page.locator('[data-save-state]')
      await textarea.fill('电化学阻抗谱：−1.40 V ± 0.02，频率 100 kHz → 0.1 Hz')
      await expect(saveStatus).toHaveAttribute('data-save-state', 'unsaved')

      // Trigger two rapid clicks on 保存草稿 -> strictly 1 onSubmit call, in-flight label, status stays unsaved until receipt
      const submitBtn = page.getByRole('button', { name: '保存草稿' })
      await submitBtn.evaluate((el) => {
        const btn = el as HTMLButtonElement
        btn.click()
        btn.click()
      })

      const savingBtn = page.getByRole('button', { name: '写入本机草稿中…' })
      await expect(savingBtn).toBeDisabled()

      const inFlightSnapshot = await page.evaluate(() => {
        const handle = (window as HarnessWindow).__n05QuickNote
        const statusEl = document.querySelector('[data-save-state]')
        return {
          submitCount: handle?.log.submits.length ?? -1,
          saveState: statusEl?.getAttribute('data-save-state') ?? null,
        }
      })
      expect(inFlightSnapshot.submitCount).toBe(1)
      expect(inFlightSnapshot.saveState).toBe('unsaved')

      // Ctrl+Enter while in-flight must also remain mutually excluded
      await textarea.press('Control+Enter')
      const stillInFlightLog = await readQuickNoteLog(page)
      expect(stillInFlightLog.submits).toHaveLength(1)

      // Transitions to local ONLY once receipt arrives
      await expect(saveStatus).toHaveAttribute('data-save-state', 'local')
      await expect(page.getByRole('button', { name: '保存草稿' })).toBeEnabled()
      const settledLog = await readQuickNoteLog(page)
      expect(settledLog.submits).toHaveLength(1)

      // 2. Write failure (STORAGE_FULL): safe error alert, failed SaveStatus, 100% text & title preserved
      await remountQuickNoteHarness(page, {
        draftKey: 'storage-full-draft',
        showTitleByDefault: true,
        simulateNextErrorCode: 'STORAGE_FULL',
      })

      const scientificTitle = 'Cu 催化剂 CV 首圈记录'
      const scientificBody = '电位：−1.40 V ± 0.02\n温度：25.0 ℃ · 体积：100 μL 🧪'
      await page.getByLabel('可选标题').fill(scientificTitle)
      await page.getByLabel('实验快记正文').fill(scientificBody)
      await page.getByRole('button', { name: '保存草稿' }).click()

      const errorAlert = page.locator('[role="alert"]:not([data-save-state])')
      await expect(errorAlert).toBeVisible()
      const alertText = (await errorAlert.textContent()) ?? ''
      expect(alertText).toContain('本机存储空间已满')
      expect(alertText).toContain('输入内容已保留')
      expect(alertText).not.toMatch(/Bearer|token|secret|stack|Error:|TypeError/i)

      await expect(page.locator('[data-save-state="failed"]')).toBeVisible()
      await expect(page.getByLabel('可选标题')).toHaveValue(scientificTitle)
      await expect(page.getByLabel('实验快记正文')).toHaveValue(scientificBody)

      // 3. Omitted onSubmit: submit button disabled & honest hint visible (never claims saved)
      await remountQuickNoteHarness(page, {
        draftKey: 'omit-submit-draft',
        omitOnSubmit: true,
        value: { text: '未接入端口时的实验记录 −1.40 V' },
      })

      const disabledSubmitBtn = page.getByRole('button', { name: '保存草稿' })
      await expect(disabledSubmitBtn).toBeDisabled()
      await expect(
        page.getByText('未接入草稿保存端口，当前仅保留页面输入。'),
      ).toBeVisible()

      await page.getByLabel('实验快记正文').focus()
      await page.getByLabel('实验快记正文').press('Control+Enter')
      await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible()
      const omitLog = await readQuickNoteLog(page)
      expect(omitLog.submits).toHaveLength(0)
    } finally {
      await unmountQuickNoteHarness(page)
    }

    guards.assertClean()
  })

  test('leave/cancel dialog protection, clean local direct cancel & synchronous draftKey isolation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountQuickNoteHarness(page, {
      draftKey: 'draft-unsaved-cancel',
    })

    try {
      const textarea = page.getByLabel('实验快记正文')
      const cancelBtn = page.getByRole('button', { name: '取消' })
      const unsavedText = '未保存实验快记：25.0 ℃ · −1.40 V'

      // 1. Unsaved text -> Cancel opens leave-confirm Dialog
      await textarea.fill(unsavedText)
      await cancelBtn.click()

      const openDialog = page.locator('dialog[open]')
      await expect(openDialog).toHaveCount(1)
      await expect(openDialog.getByRole('heading', { name: '离开前确认未保存的快记' })).toBeVisible()
      await expect(openDialog.getByRole('button', { name: '继续编辑' })).toBeFocused()

      let log = await readQuickNoteLog(page)
      expect(log.cancels).toHaveLength(0)
      expect(log.discards).toHaveLength(0)

      // Escape closes dialog, returns focus, preserves 100% text, onCancel still 0
      await page.keyboard.press('Escape')
      await expect(openDialog).toHaveCount(0)
      await expect(cancelBtn).toBeFocused()
      await expect(textarea).toHaveValue(unsavedText)
      log = await readQuickNoteLog(page)
      expect(log.cancels).toHaveLength(0)
      expect(log.discards).toHaveLength(0)

      // Reopen and click 继续编辑 -> dialog closes, text 100% preserved, onCancel still 0
      await cancelBtn.click()
      await expect(openDialog).toHaveCount(1)
      await openDialog.getByRole('button', { name: '继续编辑' }).click()
      await expect(openDialog).toHaveCount(0)
      await expect(cancelBtn).toBeFocused()
      await expect(textarea).toHaveValue(unsavedText)
      log = await readQuickNoteLog(page)
      expect(log.cancels).toHaveLength(0)
      expect(log.discards).toHaveLength(0)

      // Reopen and click 放弃未保存内容 -> onDiscard and onCancel invoked
      await cancelBtn.click()
      await expect(openDialog).toHaveCount(1)
      await openDialog.getByRole('button', { name: '放弃未保存内容' }).click()
      await expect(openDialog).toHaveCount(0)
      log = await readQuickNoteLog(page)
      expect(log.discards).toHaveLength(1)
      expect(log.discards[0]).toEqual({ text: unsavedText })
      expect(log.cancels).toHaveLength(1)
      expect(log.cancels[0]).toEqual({ text: unsavedText })

      // 2. Clean local draft -> Cancel calls onCancel directly without discard dialog
      await remountQuickNoteHarness(page, {
        draftKey: 'draft-clean-local',
        value: { text: '已写入本机的干净快记' },
        saveState: { state: 'local' },
        dirtySinceSaved: false,
      })

      await expect(page.locator('[data-save-state="local"]')).toBeVisible()
      await page.getByRole('button', { name: '取消' }).click()
      await expect(page.locator('dialog[open]')).toHaveCount(0)
      log = await readQuickNoteLog(page)
      expect(log.discards).toHaveLength(0)
      expect(log.cancels).toHaveLength(1)
      expect(log.cancels[0]).toEqual({ text: '已写入本机的干净快记' })

      // 3. Synchronous draftKey cross-draft isolation (draft-a -> draft-b)
      const draftAText = '草稿 A 专属正文：不可泄露至草稿 B（−1.40 V）'
      const draftAOversizedTitle = '甲'.repeat(260)
      const draftBText = '草稿 B 独立正文：25.0 ℃ 空白对照'

      await remountQuickNoteHarness(page, {
        draftKey: 'draft-a',
        value: { text: draftAText, title: draftAOversizedTitle },
        saveState: { state: 'unsaved' },
      })

      // Trigger validation alert on draft-a (title > 255 code points)
      await page.getByRole('button', { name: '保存草稿' }).click()
      await expect(page.getByRole('alert')).toContainText('标题不能超过 255 个字符')

      // Open leave-confirm <dialog> while validation alert is still open on draft-a
      await page.getByRole('button', { name: '取消' }).click()
      await expect(page.locator('dialog[open]')).toHaveCount(1)
      await expect(page.locator('[role="alert"]')).toHaveCount(1)

      // Synchronously switch to draft-b via setState
      await setQuickNoteHarnessState(page, {
        draftKey: 'draft-b',
        value: { text: draftBText },
        saveState: { state: 'unsaved' },
        dirtySinceSaved: undefined,
      })

      await expect(page.locator('dialog[open]')).toHaveCount(0)
      await expect(page.locator('[role="alert"]')).toHaveCount(0)
      await expect(page.getByRole('alert')).toHaveCount(0)
      await expect(page.getByLabel('实验快记正文')).toHaveValue(draftBText)
      await expect(page.getByRole('button', { name: '添加可选标题' })).toHaveAttribute(
        'aria-expanded',
        'false',
      )

      const viewText = (await page.getByTestId('quick-note-view').textContent()) ?? ''
      expect(viewText).not.toContain('草稿 A')
      expect(viewText).not.toContain('甲甲甲')
      expect(viewText).not.toContain('标题不能超过')
    } finally {
      await unmountQuickNoteHarness(page)
    }

    guards.assertClean()
  })
})
