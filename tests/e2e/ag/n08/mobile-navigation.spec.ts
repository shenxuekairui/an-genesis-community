import { expect, test, type Page } from '@playwright/test'
import type * as MobileNavHarnessModule from '../../../../web/src/features/mobile-navigation/harness.ts'
import type {
  BackHandlingEffect,
  CaptureIntentOutcome,
  CaptureIntentResolutionEffect,
  LifecycleEffect,
  MobileNavigationState,
  SafeAreaInsets,
} from '../../../../web/src/features/mobile-navigation/types.ts'

type MobileNavHarnessApi = typeof MobileNavHarnessModule
type MobileNavHarnessController = ReturnType<MobileNavHarnessApi['mountMobileNavigationHarness']>
type SerializableMountOptions = Omit<
  MobileNavHarnessModule.MountMobileNavigationHarnessOptions,
  'snapshotStore'
>

type HarnessWindow = Window & {
  __n08MobileNav?: MobileNavHarnessController | undefined
}

const MOBILE_NAV_HARNESS_PATH = '/src/features/mobile-navigation/harness.ts'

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

async function unmountMobileNavHarness(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__n08MobileNav) {
      win.__n08MobileNav.unmount()
      win.__n08MobileNav = undefined
    }
  })
}

async function remountMobileNavHarness(
  page: Page,
  options: SerializableMountOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__n08MobileNav) {
        win.__n08MobileNav.unmount()
        win.__n08MobileNav = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as MobileNavHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__n08MobileNav = mod.mountMobileNavigationHarness(freshRoot, opts)
    },
    { modulePath: MOBILE_NAV_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('mobile-navigation-shell')).toBeVisible()
  await expect(page.getByTestId('mobile-nav-harness-status')).toBeVisible()
  await expect(page.getByTestId('harness-session-key')).toBeVisible()
}

async function mountMobileNavHarness(
  page: Page,
  options: SerializableMountOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountMobileNavHarness(page, options)
  return guards
}

async function readMobileNavLog(
  page: Page,
): Promise<MobileNavHarnessModule.MobileNavigationHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__n08MobileNav
    if (!handle) throw new Error('Missing window.__n08MobileNav handle')
    return JSON.parse(
      JSON.stringify(handle.log),
    ) as MobileNavHarnessModule.MobileNavigationHarnessEventLog
  })
}

async function readMobileNavState(page: Page): Promise<MobileNavigationState> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__n08MobileNav
    if (!handle) throw new Error('Missing window.__n08MobileNav handle')
    return JSON.parse(JSON.stringify(handle.getState())) as MobileNavigationState
  })
}

async function dispatchBack(page: Page, eventId?: string): Promise<BackHandlingEffect> {
  return page.evaluate((id) => {
    const handle = (window as HarnessWindow).__n08MobileNav
    if (!handle) throw new Error('Missing window.__n08MobileNav handle')
    return handle.dispatchBack(id)
  }, eventId)
}

async function dispatchPause(
  page: Page,
  pausedAt?: string,
  eventId?: string,
): Promise<LifecycleEffect> {
  return page.evaluate(
    ({ ts, id }) => {
      const handle = (window as HarnessWindow).__n08MobileNav
      if (!handle) throw new Error('Missing window.__n08MobileNav handle')
      return handle.dispatchPause(ts, id)
    },
    { ts: pausedAt, id: eventId },
  )
}

async function recreateWithSession(page: Page, nextSessionKey?: string): Promise<void> {
  await page.evaluate((nextKey) => {
    const handle = (window as HarnessWindow).__n08MobileNav
    if (!handle) throw new Error('Missing window.__n08MobileNav handle')
    handle.recreateWithSession(nextKey)
  }, nextSessionKey)
  await expect(page.getByTestId('mobile-navigation-shell')).toBeVisible()
  if (nextSessionKey !== undefined) {
    await expect(page.getByTestId('harness-session-key')).toHaveText(nextSessionKey)
  }
}

async function resolveCaptureIntent(
  page: Page,
  intentId: string,
  sessionKey: string,
  outcome: CaptureIntentOutcome,
): Promise<CaptureIntentResolutionEffect> {
  return page.evaluate(
    ({ id, key, out }) => {
      const handle = (window as HarnessWindow).__n08MobileNav
      if (!handle) throw new Error('Missing window.__n08MobileNav handle')
      return handle.resolveCaptureIntent(id, key, out)
    },
    { id: intentId, key: sessionKey, out: outcome },
  )
}

async function setSafeAreaInsets(page: Page, insets: Partial<SafeAreaInsets>): Promise<void> {
  await page.evaluate((nextInsets) => {
    const handle = (window as HarnessWindow).__n08MobileNav
    if (!handle) throw new Error('Missing window.__n08MobileNav handle')
    handle.setSafeAreaInsets(nextInsets)
  }, insets)
}

async function switchSession(page: Page, nextSessionKey: string): Promise<void> {
  await page.evaluate((nextKey) => {
    const handle = (window as HarnessWindow).__n08MobileNav
    if (!handle) throw new Error('Missing window.__n08MobileNav handle')
    handle.switchSession(nextKey)
  }, nextSessionKey)
}

async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(width)
}

async function expectTapTargetsAndInputs(page: Page): Promise<void> {
  const audit = await page.evaluate(() => {
    const failures: string[] = []
    let buttonCount = 0
    let inputCount = 0
    let foundTopBarBack = false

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

    for (const btn of Array.from(document.querySelectorAll('button'))) {
      if (!isVisible(btn)) continue
      buttonCount += 1
      const label = btn.getAttribute('aria-label') ?? btn.textContent?.trim() ?? ''
      const rect = btn.getBoundingClientRect()
      if (label === '返回上一层') {
        foundTopBarBack = true
        if (rect.width < 44) {
          failures.push(`topBar back button width=${rect.width.toFixed(1)}px`)
        }
      }
      if (rect.height < 44) {
        failures.push(`button "${label}" height=${rect.height.toFixed(1)}px`)
      }
    }

    for (const field of Array.from(document.querySelectorAll<HTMLInputElement>('input'))) {
      if (!isVisible(field)) continue
      inputCount += 1
      const rect = field.getBoundingClientRect()
      const fontSize = parseFloat(window.getComputedStyle(field).fontSize)
      if (rect.height < 44) {
        failures.push(`input#${field.id} height=${rect.height.toFixed(1)}px`)
      }
      if (Number.isNaN(fontSize) || fontSize < 16) {
        failures.push(`input#${field.id} fontSize=${fontSize}px`)
      }
    }

    return { failures, buttonCount, inputCount, foundTopBarBack }
  })

  expect(audit.foundTopBarBack).toBe(true)
  expect(audit.buttonCount).toBeGreaterThanOrEqual(9)
  expect(audit.inputCount).toBe(1)
  expect(audit.failures).toEqual([])
}

test.describe('N08 MobileNavigationShell real-browser E2E', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`responsive layout, >=44px tap targets, >=16px inputs & safe-area insets at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountMobileNavHarness(page, {
        sessionKey: `session-resp-${viewport.width}`,
      })

      try {
        await expectNoHorizontalOverflow(page, viewport.width)

        // Push a dirty subpage so topBar 返回 button, editable <input>, and action buttons are visible
        await page.getByRole('button', { name: '进入快记子页（未保存）' }).click()
        await expect(page.getByRole('button', { name: '返回上一层' })).toBeVisible()
        await expect(page.getByTestId('harness-subpage-input')).toBeVisible()
        await expect(page.getByTestId('mobile-nav-dirty-badge')).toBeVisible()

        await expectNoHorizontalOverflow(page, viewport.width)
        await expectTapTargetsAndInputs(page)

        if (viewport.width === 360 && viewport.height === 640) {
          const baseline = await page.evaluate(() => {
            const shell = document.querySelector<HTMLElement>(
              '[data-testid="mobile-navigation-shell"]',
            )
            const topBar = document.querySelector<HTMLElement>(
              '[data-testid="mobile-nav-top-bar"]',
            )
            if (!shell || !topBar) throw new Error('Missing shell or topBar')
            const shellStyle = window.getComputedStyle(shell)
            const topBarStyle = window.getComputedStyle(topBar)
            return {
              shellPaddingLeft: parseFloat(shellStyle.paddingLeft),
              shellPaddingRight: parseFloat(shellStyle.paddingRight),
              shellPaddingBottom: parseFloat(shellStyle.paddingBottom),
              topBarPaddingTop: parseFloat(topBarStyle.paddingTop),
            }
          })

          await setSafeAreaInsets(page, {
            top: 28,
            right: 12,
            bottom: 24,
            left: 12,
            keyboardBottom: 240,
          })

          await expect
            .poll(async () =>
              page.evaluate(() => {
                const shell = document.querySelector<HTMLElement>(
                  '[data-testid="mobile-navigation-shell"]',
                )
                return shell ? window.getComputedStyle(shell).getPropertyValue('--eln-mobile-kb-inset').trim() : ''
              }),
            )
            .toBe('240px')

          const insetMetrics = await page.evaluate(() => {
            const shell = document.querySelector<HTMLElement>(
              '[data-testid="mobile-navigation-shell"]',
            )
            const topBar = document.querySelector<HTMLElement>(
              '[data-testid="mobile-nav-top-bar"]',
            )
            if (!shell || !topBar) throw new Error('Missing shell or topBar')
            const shellStyle = window.getComputedStyle(shell)
            const topBarStyle = window.getComputedStyle(topBar)
            return {
              cssSafeTop: shellStyle.getPropertyValue('--eln-safe-top').trim(),
              cssSafeRight: shellStyle.getPropertyValue('--eln-safe-right').trim(),
              cssSafeBottom: shellStyle.getPropertyValue('--eln-safe-bottom').trim(),
              cssSafeLeft: shellStyle.getPropertyValue('--eln-safe-left').trim(),
              cssKbInset: shellStyle.getPropertyValue('--eln-mobile-kb-inset').trim(),
              shellPaddingLeft: parseFloat(shellStyle.paddingLeft),
              shellPaddingRight: parseFloat(shellStyle.paddingRight),
              shellPaddingBottom: parseFloat(shellStyle.paddingBottom),
              topBarPaddingTop: parseFloat(topBarStyle.paddingTop),
              scrollWidth: document.documentElement.scrollWidth,
            }
          })

          expect(insetMetrics.cssSafeTop).toBe('28px')
          expect(insetMetrics.cssSafeRight).toBe('12px')
          expect(insetMetrics.cssSafeBottom).toBe('24px')
          expect(insetMetrics.cssSafeLeft).toBe('12px')
          expect(insetMetrics.cssKbInset).toBe('240px')

          expect(insetMetrics.shellPaddingLeft).toBeCloseTo(baseline.shellPaddingLeft + 12, 1)
          expect(insetMetrics.shellPaddingRight).toBeCloseTo(baseline.shellPaddingRight + 12, 1)
          expect(insetMetrics.shellPaddingBottom).toBeCloseTo(
            baseline.shellPaddingBottom + 24 + 240,
            1,
          )
          expect(insetMetrics.topBarPaddingTop).toBeCloseTo(baseline.topBarPaddingTop + 28, 1)
          expect(insetMetrics.scrollWidth).toBeLessThanOrEqual(viewport.width)

          await expectTapTargetsAndInputs(page)
        }
      } finally {
        await unmountMobileNavHarness(page)
      }

      guards.assertClean()
    })
  }

  test('strict single-layer back cascade from keyboard through overlays, discard dialog and root exit', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountMobileNavHarness(page, {
      sessionKey: 'session-cascade',
    })

    try {
      const draftValue = '电化学快记草稿：−1.40 V ± 0.02（25.0 ℃）'

      // Push dirty quick-capture subpage and enter draft content
      await page.getByRole('button', { name: '进入快记子页（未保存）' }).click()
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('dirty')

      const draftInput = page.getByTestId('harness-subpage-input')
      await draftInput.fill(draftValue)
      await expect(draftInput).toHaveValue(draftValue)

      // Open overlay 1 and overlay 2
      await page.getByRole('button', { name: '打开弹层 1' }).click()
      await expect(page.getByTestId('harness-overlay-overlay-1')).toBeVisible()
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('1')

      // Trigger overlay 2 via DOM click since overlay 1's fixed backdrop covers the panel
      await page.getByRole('button', { name: '打开弹层 2' }).evaluate((el) => {
        ;(el as HTMLButtonElement).click()
      })
      await expect(page.getByTestId('harness-overlay-overlay-2')).toBeVisible()
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('2')

      // Focus editable <input> so keyboardOpen becomes true while both overlays & dirty subpage remain open
      await draftInput.focus()
      await expect(draftInput).toBeFocused()
      await expect(page.getByTestId('harness-keyboard-open')).toHaveText('open')

      // Back #1: ONLY blurs input (keyboardOpen -> false); both overlays and dirty subpage remain open
      const back1 = await dispatchBack(page, 'cascade-back-1')
      expect(back1).toEqual({ kind: 'dismiss-keyboard' })
      await expect(draftInput).not.toBeFocused()
      await expect(page.getByTestId('harness-keyboard-open')).toHaveText('closed')
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('2')
      await expect(page.getByTestId('harness-overlay-overlay-2')).toBeVisible()
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('dirty')

      // Back #2: ONLY closes overlay 2; overlay 1 becomes visible and dirty subpage stays open
      const back2 = await dispatchBack(page, 'cascade-back-2')
      expect(back2).toEqual({ kind: 'close-overlay', overlayId: 'overlay-2', blocked: false })
      await expect(page.getByTestId('harness-overlay-overlay-2')).toHaveCount(0)
      await expect(page.getByTestId('harness-overlay-overlay-1')).toBeVisible()
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('1')
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')

      // Back #3: ONLY closes overlay 1; dirty subpage still open with draft intact
      const back3 = await dispatchBack(page, 'cascade-back-3')
      expect(back3).toEqual({ kind: 'close-overlay', overlayId: 'overlay-1', blocked: false })
      await expect(page.getByTestId('harness-overlay-overlay-1')).toHaveCount(0)
      await expect(page.getByTestId('harness-overlay-backdrop')).toHaveCount(0)
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('0')
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('dirty')
      await expect(draftInput).toHaveValue(draftValue)

      // Back #4: does NOT pop dirty subpage; opens DiscardConfirmDialog with default focus on 继续编辑
      const back4 = await dispatchBack(page, 'cascade-back-4')
      expect(back4).toEqual({
        kind: 'open-discard-prompt',
        routeId: 'quick-capture-1',
        routeLabel: '快速记录',
      })
      const openDialog = page.locator('dialog[open]')
      await expect(openDialog).toHaveCount(1)
      await expect(openDialog.getByRole('heading', { name: '离开前确认未保存内容' })).toBeVisible()
      await expect(openDialog.getByRole('button', { name: '继续编辑' })).toBeFocused()
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')

      // Back #5: closes DiscardConfirmDialog and preserves dirty subpage & draft input value
      const back5 = await dispatchBack(page, 'cascade-back-5')
      expect(back5).toEqual({
        kind: 'close-discard-prompt',
        routeId: 'quick-capture-1',
        blocked: false,
      })
      await expect(openDialog).toHaveCount(0)
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('dirty')
      await expect(draftInput).toHaveValue(draftValue)

      // Click topBar 返回 button -> reopens DiscardConfirmDialog -> Escape closes keeping draft
      await page.getByRole('button', { name: '返回上一层' }).click()
      await expect(openDialog).toHaveCount(1)
      await expect(openDialog.getByRole('button', { name: '继续编辑' })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(openDialog).toHaveCount(0)
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')
      await expect(draftInput).toHaveValue(draftValue)

      // Click UI 返回 button -> reopens DiscardConfirmDialog -> click 放弃并离开 -> pops back to root 工作台
      await page.getByRole('button', { name: '返回上一层' }).click()
      await expect(openDialog).toHaveCount(1)
      await openDialog.getByRole('button', { name: '放弃并离开' }).click()

      await expect(openDialog).toHaveCount(0)
      await expect(page.getByTestId('harness-stack-length')).toHaveText('1')
      await expect(page.getByTestId('harness-active-route-id')).toHaveText('root-workbench')
      await expect(page.getByTestId('harness-active-route-label')).toHaveText('工作台')
      await expect(page.getByTestId('mobile-nav-route-title')).toHaveText('工作台')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('clean')

      let log = await readMobileNavLog(page)
      expect(log.overlaysClosed).toEqual(['overlay-2', 'overlay-1'])
      expect(log.discardsConfirmed).toHaveLength(1)
      expect(log.discardsConfirmed[0]?.id).toBe('quick-capture-1')
      expect(log.routesPopped).toHaveLength(1)
      expect(log.routesPopped[0]?.popped.id).toBe('quick-capture-1')
      expect(log.routesPopped[0]?.nextActive.id).toBe('root-workbench')
      expect(log.rootExits).toHaveLength(0)

      // Back #6 on clean root: emits exit-root (onRootExit count = 1) while root stays intact
      const back6 = await dispatchBack(page, 'cascade-back-6')
      expect(back6).toEqual({
        kind: 'exit-root',
        root: { id: 'root-workbench', kind: 'workbench', label: '工作台' },
      })
      await expect(page.getByTestId('harness-stack-length')).toHaveText('1')
      await expect(page.getByTestId('harness-active-route-id')).toHaveText('root-workbench')
      await expect(page.getByTestId('mobile-nav-route-title')).toHaveText('工作台')

      log = await readMobileNavLog(page)
      expect(log.rootExits).toHaveLength(1)
      expect(log.rootExits[0]?.id).toBe('root-workbench')
    } finally {
      await unmountMobileNavHarness(page)
    }

    guards.assertClean()
  })

  test('duplicate host callback deduplication for back, pause, resume and capture intent resolution', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountMobileNavHarness(page, {
      sessionKey: 'session-dedup',
    })

    try {
      // Push dirty subpage and start pending camera capture intent
      await page.getByRole('button', { name: '进入快记子页（未保存）' }).click()
      await page.getByRole('button', { name: '发起连拍意图' }).click()
      await expect(page.getByTestId('harness-pending-intent')).toHaveText(
        'intent-cam-1:camera-append',
      )

      // Open overlay 1 and overlay 2 so two poppable layers exist
      await page.getByRole('button', { name: '打开弹层 1' }).click()
      await page.getByRole('button', { name: '打开弹层 2' }).evaluate((el) => {
        ;(el as HTMLButtonElement).click()
      })
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('2')

      // 1. Duplicate dispatchBack('dup-back-1') in the same evaluate -> ONLY 1 layer popped
      const dupBack = await page.evaluate(() => {
        const handle = (window as HarnessWindow).__n08MobileNav
        if (!handle) throw new Error('Missing window.__n08MobileNav handle')
        const first = handle.dispatchBack('dup-back-1')
        const second = handle.dispatchBack('dup-back-1')
        return { first, second }
      })
      expect(dupBack.first).toEqual({
        kind: 'close-overlay',
        overlayId: 'overlay-2',
        blocked: false,
      })
      expect(dupBack.second).toEqual({ kind: 'ignored-duplicate', eventId: 'dup-back-1' })

      await expect(page.getByTestId('harness-overlay-count')).toHaveText('1')
      await expect(page.getByTestId('harness-overlay-overlay-1')).toBeVisible()
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')

      // 2. Duplicate dispatchPause('...', 'dup-pause-1') in the same evaluate -> strictly 1 pause effect
      const dupPause = await page.evaluate(() => {
        const handle = (window as HarnessWindow).__n08MobileNav
        if (!handle) throw new Error('Missing window.__n08MobileNav handle')
        const first = handle.dispatchPause('2026-12-23T18:31:00Z', 'dup-pause-1')
        const second = handle.dispatchPause('2026-12-23T18:31:00Z', 'dup-pause-1')
        return { first, second }
      })
      expect(dupPause.first.kind).toBe('paused')
      expect(dupPause.second).toEqual({ kind: 'ignored-duplicate', eventId: 'dup-pause-1' })
      await expect(page.getByTestId('harness-lifecycle-phase')).toHaveText('paused')
      await expect(page.getByTestId('mobile-navigation-shell')).toHaveAttribute(
        'data-lifecycle-phase',
        'paused',
      )

      // 3. Duplicate dispatchResume('dup-resume-1') in the same evaluate -> strictly 1 resume effect
      const dupResume = await page.evaluate(() => {
        const handle = (window as HarnessWindow).__n08MobileNav
        if (!handle) throw new Error('Missing window.__n08MobileNav handle')
        const first = handle.dispatchResume('dup-resume-1')
        const second = handle.dispatchResume('dup-resume-1')
        return { first, second }
      })
      expect(dupResume.first.kind).toBe('resumed')
      expect(dupResume.second).toEqual({ kind: 'ignored-duplicate', eventId: 'dup-resume-1' })
      await expect(page.getByTestId('harness-lifecycle-phase')).toHaveText('active')
      await expect(page.getByTestId('harness-recovered-flag')).toHaveText('true')

      // 4. Duplicate resolveCaptureIntent with same intentId -> onCaptureIntentResolved fires strictly ONCE
      const dupResolve = await page.evaluate(() => {
        const handle = (window as HarnessWindow).__n08MobileNav
        if (!handle) throw new Error('Missing window.__n08MobileNav handle')
        const first = handle.resolveCaptureIntent('intent-cam-1', 'session-dedup', {
          status: 'completed',
          receiptCount: 3,
        })
        const second = handle.resolveCaptureIntent('intent-cam-1', 'session-dedup', {
          status: 'completed',
          receiptCount: 3,
        })
        return { first, second }
      })
      expect(dupResolve.first.accepted).toBe(true)
      if (dupResolve.first.accepted) {
        expect(dupResolve.first.intent.intentId).toBe('intent-cam-1')
        expect(dupResolve.first.outcome).toEqual({ status: 'completed', receiptCount: 3 })
      }
      expect(dupResolve.second).toEqual({ accepted: false, reason: 'duplicate' })

      await expect(page.getByTestId('harness-pending-intent')).toHaveText('none')
      await expect(page.locator('[data-capture-kind]')).toHaveCount(0)

      const log = await readMobileNavLog(page)
      expect(log.backEffects).toHaveLength(1)
      expect(log.overlaysClosed).toEqual(['overlay-2'])
      expect(log.lifecycleEffects.map((e) => e.kind)).toEqual(['paused', 'resumed'])
      expect(log.captureIntentsResolved).toHaveLength(1)
      expect(log.captureIntentsResolved[0]?.intent.intentId).toBe('intent-cam-1')
    } finally {
      await unmountMobileNavHarness(page)
    }

    guards.assertClean()
  })

  test('pause to process recreation capture intent recovery and cross-session snapshot rejection', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountMobileNavHarness(page, {
      sessionKey: 'session-a',
    })

    try {
      // Part 1: On session-a, push dirty subpage, start camera-append intent, pause, recreate with session-a
      await page.getByRole('button', { name: '进入快记子页（未保存）' }).click()
      await page.getByRole('button', { name: '发起连拍意图' }).click()
      await expect(page.getByTestId('harness-pending-intent')).toHaveText(
        'intent-cam-1:camera-append',
      )

      const pauseA1 = await dispatchPause(page, '2026-12-23T18:32:00Z', 'pause-a-1')
      expect(pauseA1.kind).toBe('paused')
      await expect(page.getByTestId('harness-lifecycle-phase')).toHaveText('paused')

      await recreateWithSession(page, 'session-a')

      // Assert dirty subpage AND CaptureRecoveryBanner restored with 0 duplicate creation
      await expect(page.getByTestId('harness-session-key')).toHaveText('session-a')
      await expect(page.getByTestId('harness-active-route-id')).toHaveText('quick-capture-1')
      await expect(page.getByTestId('harness-active-route-label')).toHaveText('快速记录')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('dirty')
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')
      await expect(page.getByTestId('harness-pending-intent')).toHaveText(
        'intent-cam-1:camera-append',
      )
      await expect(page.getByTestId('harness-recovered-flag')).toHaveText('true')
      await expect(page.getByTestId('mobile-nav-dirty-badge')).toBeVisible()

      const recoveryBanner = page.locator('[data-capture-kind="camera-append"]')
      await expect(recoveryBanner).toBeVisible()
      await expect(recoveryBanner).toHaveAttribute('data-recovered-from-lifecycle', 'true')
      await expect(recoveryBanner).toContainText('已从后台恢复未完成的「连续拍摄」采集任务')
      await expect(recoveryBanner).toContainText('不会重复创建记录')

      let log = await readMobileNavLog(page)
      const restoredEffects = log.lifecycleEffects.filter((e) => e.kind === 'restored-snapshot')
      expect(restoredEffects).toHaveLength(1)
      expect(restoredEffects[0]).toMatchObject({
        kind: 'restored-snapshot',
        routeCount: 2,
      })

      // Resolve recovered capture intent -> banner clears & onCaptureIntentResolved fires once
      const resolveA1 = await resolveCaptureIntent(page, 'intent-cam-1', 'session-a', {
        status: 'completed',
        receiptCount: 2,
      })
      expect(resolveA1.accepted).toBe(true)
      await expect(recoveryBanner).toHaveCount(0)
      await expect(page.getByTestId('harness-pending-intent')).toHaveText('none')
      await expect(page.getByTestId('harness-recovered-flag')).toHaveText('false')

      log = await readMobileNavLog(page)
      expect(log.captureIntentsResolved).toHaveLength(1)
      expect(log.captureIntentsResolved[0]?.intent.intentId).toBe('intent-cam-1')
      expect(log.captureIntentsResolved[0]?.outcome).toEqual({
        status: 'completed',
        receiptCount: 2,
      })

      // Part 2: Start another capture intent on session-a, pause, then recreateWithSession('session-b')
      await page.getByRole('button', { name: '发起连拍意图' }).click()
      await expect(page.getByTestId('harness-pending-intent')).toHaveText(
        'intent-cam-2:camera-append',
      )
      const stateBeforePause = await readMobileNavState(page)
      const sessionAIntentId = stateBeforePause.pendingCaptureIntent?.intentId
      expect(sessionAIntentId).toBe('intent-cam-2')

      const pauseA2 = await dispatchPause(page, '2026-12-23T18:33:00Z', 'pause-a-2')
      expect(pauseA2.kind).toBe('paused')

      await recreateWithSession(page, 'session-b')

      // Assert Account A's snapshot is REJECTED (session_mismatch) and Account B starts clean at root 工作台
      await expect(page.getByTestId('harness-session-key')).toHaveText('session-b')
      await expect(page.getByTestId('harness-active-route-id')).toHaveText('root-workbench')
      await expect(page.getByTestId('harness-active-route-label')).toHaveText('工作台')
      await expect(page.getByTestId('mobile-nav-route-title')).toHaveText('工作台')
      await expect(page.getByTestId('harness-stack-length')).toHaveText('1')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('clean')
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('0')
      await expect(page.getByTestId('harness-overlay-backdrop')).toHaveCount(0)
      await expect(page.locator('[data-capture-kind]')).toHaveCount(0)
      await expect(page.getByTestId('harness-pending-intent')).toHaveText('none')
      await expect(page.getByTestId('harness-recovered-flag')).toHaveText('false')

      await expect
        .poll(async () => {
          const currentLog = await readMobileNavLog(page)
          return currentLog.lifecycleEffects.filter(
            (e) => e.kind === 'rejected-snapshot' && e.reason === 'session_mismatch',
          ).length
        })
        .toBe(1)

      // Late callback for session-a's intent must be rejected as stale_session
      const lateCallback = await resolveCaptureIntent(page, 'intent-cam-2', 'session-a', {
        status: 'completed',
        receiptCount: 1,
      })
      expect(lateCallback).toEqual({ accepted: false, reason: 'stale_session' })

      log = await readMobileNavLog(page)
      expect(log.captureIntentsResolved).toHaveLength(1)
      expect(log.captureIntentsResolved[0]?.intent.sessionKey).toBe('session-a')
      expect(log.captureIntentsResolved[0]?.intent.intentId).toBe('intent-cam-1')
    } finally {
      await unmountMobileNavHarness(page)
    }

    guards.assertClean()
  })

  test('live switchSession synchronous isolation clears dialog, overlay, capture intent and route state', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountMobileNavHarness(page, {
      sessionKey: 'session-a',
    })

    try {
      const secretDraftA = '账号 A 专属草稿：不可泄露至账号 B（−1.40 V）'

      // On session-a: dirty subpage + typed draft + pending capture intent + open DiscardConfirmDialog + open overlay
      await page.getByRole('button', { name: '进入快记子页（未保存）' }).click()
      await page.getByTestId('harness-subpage-input').fill(secretDraftA)
      await page.getByRole('button', { name: '发起连拍意图' }).click()
      await expect(page.locator('[data-capture-kind="camera-append"]')).toBeVisible()

      // Click topBar 返回 to open DiscardConfirmDialog
      await page.getByRole('button', { name: '返回上一层' }).click()
      const openDialog = page.locator('dialog[open]')
      await expect(openDialog).toHaveCount(1)
      await expect(openDialog.getByRole('heading', { name: '离开前确认未保存内容' })).toBeVisible()

      // Open overlay 1 via DOM click (avoids native <dialog closedby="any"> light-dismiss)
      await page.getByRole('button', { name: '打开弹层 1' }).evaluate((el) => {
        ;(el as HTMLButtonElement).click()
      })
      await expect(openDialog).toHaveCount(1)
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('1')
      await expect(page.getByTestId('harness-overlay-overlay-1')).toHaveCount(1)
      await expect(page.getByTestId('harness-pending-intent')).toHaveText(
        'intent-cam-1:camera-append',
      )

      // Live synchronous session switch from session-a to session-b
      await switchSession(page, 'session-b')

      // Assert 0 open <dialog>, 0 overlays, 0 recovery banner, route reset to root 工作台, zero state leaked
      await expect(page.getByTestId('harness-session-key')).toHaveText('session-b')
      await expect(openDialog).toHaveCount(0)
      await expect(page.getByTestId('harness-overlay-count')).toHaveText('0')
      await expect(page.getByTestId('harness-overlay-backdrop')).toHaveCount(0)
      await expect(page.getByTestId('harness-overlay-overlay-1')).toHaveCount(0)
      await expect(page.locator('[data-capture-kind]')).toHaveCount(0)
      await expect(page.getByTestId('harness-pending-intent')).toHaveText('none')
      await expect(page.getByTestId('harness-recovered-flag')).toHaveText('false')
      await expect(page.getByTestId('harness-stack-length')).toHaveText('1')
      await expect(page.getByTestId('harness-active-route-id')).toHaveText('root-workbench')
      await expect(page.getByTestId('harness-active-route-label')).toHaveText('工作台')
      await expect(page.getByTestId('mobile-nav-route-title')).toHaveText('工作台')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('clean')
      await expect(page.getByTestId('mobile-nav-dirty-badge')).toHaveCount(0)
      await expect(page.getByTestId('harness-subpage-input')).toHaveCount(0)

      const shellText = (await page.getByTestId('mobile-navigation-shell').textContent()) ?? ''
      expect(shellText).not.toContain('账号 A')
      expect(shellText).not.toContain('quick-capture-1')
      expect(shellText).not.toContain('intent-cam-1')
      expect(shellText).not.toContain('session-a')

      const stateAfterSwitch = await readMobileNavState(page)
      expect(stateAfterSwitch.sessionKey).toBe('session-b')
      expect(stateAfterSwitch.routeStack).toHaveLength(1)
      expect(stateAfterSwitch.overlays).toHaveLength(0)
      expect(stateAfterSwitch.discardPrompt).toBeNull()
      expect(stateAfterSwitch.pendingCaptureIntent).toBeNull()

      const log = await readMobileNavLog(page)
      expect(log.lifecycleEffects).toContainEqual({
        kind: 'session-reset',
        sessionKey: 'session-b',
      })

      // Late capture callback from session-a is also rejected after live switch
      const staleAfterSwitch = await resolveCaptureIntent(page, 'intent-cam-1', 'session-a', {
        status: 'completed',
        receiptCount: 1,
      })
      expect(staleAfterSwitch).toEqual({ accepted: false, reason: 'stale_session' })
      expect((await readMobileNavLog(page)).captureIntentsResolved).toHaveLength(0)

      // Pushing a fresh subpage on session-b starts with an empty draft input (no draft leaked from session-a)
      await page.getByRole('button', { name: '进入快记子页（未保存）' }).click()
      await expect(page.getByTestId('harness-subpage-input')).toHaveValue('')
    } finally {
      await unmountMobileNavHarness(page)
    }

    guards.assertClean()
  })

  test('REQ-N08-01 real-browser regression: multi-dirty cascade keeps parent draft with safe refocus and runtime invalid snapshot preserves live state', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountMobileNavHarness(page, {
      sessionKey: 'session-req-n08',
    })

    try {
      // Push two dirty layers (parent quick-capture + child quick-capture)
      await page.getByRole('button', { name: '进入快记子页（未保存）' }).click()
      await page.getByRole('button', { name: '进入快记子页（未保存）' }).click()
      await expect(page.getByTestId('harness-stack-length')).toHaveText('3')
      await page.getByRole('button', { name: '发起连拍意图' }).click()
      await expect(page.getByTestId('harness-pending-intent')).toHaveText(
        'intent-cam-1:camera-append',
      )

      // Runtime invalid snapshot ({}) is rejected WITHOUT wiping dirty layers or active intent
      const badRestore = await page.evaluate(() => {
        const handle = (window as HarnessWindow).__n08MobileNav
        if (!handle) throw new Error('Missing window.__n08MobileNav handle')
        return handle.restoreSnapshot({})
      })
      expect(badRestore).toEqual({ kind: 'rejected-snapshot', reason: 'invalid_format' })
      await expect(page.getByTestId('harness-stack-length')).toHaveText('3')
      await expect(page.getByTestId('harness-pending-intent')).toHaveText(
        'intent-cam-1:camera-append',
      )

      // Request navigating to library root with 2 dirty layers -> prompts child first
      await page.evaluate(() => {
        const handle = (window as HarnessWindow).__n08MobileNav
        if (!handle) throw new Error('Missing window.__n08MobileNav handle')
        handle.requestNavigate({ id: 'root-library', kind: 'library', label: '实验库' })
      })

      const openDialog = page.locator('dialog[open]')
      await expect(openDialog).toHaveCount(1)
      await expect(openDialog.getByRole('button', { name: '继续编辑' })).toBeFocused()

      // Confirm discarding child ONCE -> parent dirty layer stays intact AND dialog stays open with safe refocus on 继续编辑
      await openDialog.getByRole('button', { name: '放弃并离开' }).click()
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('dirty')
      await expect(openDialog).toHaveCount(1)
      await expect(openDialog.getByRole('button', { name: '继续编辑' })).toBeFocused()

      // Click 继续编辑 -> parent dirty layer preserved on screen
      await openDialog.getByRole('button', { name: '继续编辑' }).click()
      await expect(openDialog).toHaveCount(0)
      await expect(page.getByTestId('harness-stack-length')).toHaveText('2')
      await expect(page.getByTestId('harness-active-route-dirty')).toHaveText('dirty')
    } finally {
      await unmountMobileNavHarness(page)
    }

    guards.assertClean()
  })
})
