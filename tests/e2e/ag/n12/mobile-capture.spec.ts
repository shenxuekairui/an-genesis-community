import { expect, test, type Page } from '@playwright/test'
import type * as MobileCaptureHarnessModule from '../../../../web/src/features/mobile-capture/harness.ts'
import type {
  BackHandlingEffect,
  LifecycleEffect,
} from '../../../../web/src/features/mobile-navigation/types.ts'
import type { MobileCaptureStateSnapshot } from '../../../../web/src/features/mobile-capture/types.ts'

type HarnessApi = typeof MobileCaptureHarnessModule
type HarnessController = ReturnType<HarnessApi['mountMobileCaptureHarness']>
type MountOptions = MobileCaptureHarnessModule.MountMobileCaptureHarnessOptions

type HarnessWindow = Window & {
  __n12MobileCapture?: HarnessController | undefined
}

const HARNESS_MODULE_PATH = '/src/features/mobile-capture/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

type PageGuards = {
  apiWrites: string[]
  pageErrors: string[]
  secretLogs: string[]
  duplicateRootWarnings: string[]
  assertClean: () => void
}

function attachPageGuards(page: Page): PageGuards {
  const apiWrites: string[] = []
  const pageErrors: string[] = []
  const secretLogs: string[] = []
  const duplicateRootWarnings: string[] = []

  page.on('request', (request) => {
    let parsed: URL
    try {
      parsed = new URL(request.url())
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

  page.on('console', (msg) => {
    const text = msg.text()
    if (/(?:Bearer\s+|token=|password=|secret=)/i.test(text)) {
      secretLogs.push(text)
    }
    if (/createRoot\(\).*already/i.test(text)) {
      duplicateRootWarnings.push(text)
    }
  })

  return {
    apiWrites,
    pageErrors,
    secretLogs,
    duplicateRootWarnings,
    assertClean() {
      expect(apiWrites, 'Expected zero write requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      expect(secretLogs, 'Expected zero secret patterns in console').toEqual([])
      expect(
        duplicateRootWarnings,
        'Expected zero duplicate React createRoot warnings in console',
      ).toEqual([])
    },
  }
}

async function mountHarness(page: Page, options: MountOptions = {}): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__n12MobileCapture) {
        win.__n12MobileCapture.unmount()
        win.__n12MobileCapture = undefined
      }
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root element')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      const mod = (await import(
        /* @vite-ignore */ new URL(modulePath, window.location.origin).href
      )) as HarnessApi
      win.__n12MobileCapture = mod.mountMobileCaptureHarness(freshRoot, opts)
    },
    { modulePath: HARNESS_MODULE_PATH, opts: options },
  )
  await expect(page.locator('[data-mobile-capture-view]')).toBeVisible()
  return guards
}

async function unmountHarness(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__n12MobileCapture) {
      win.__n12MobileCapture.unmount()
      win.__n12MobileCapture = undefined
    }
  })
}

async function getHarnessState(page: Page): Promise<MobileCaptureStateSnapshot> {
  return page.evaluate(() => {
    const ctrl = (window as HarnessWindow).__n12MobileCapture
    if (!ctrl) throw new Error('Missing N12 harness controller')
    return ctrl.getState()
  })
}

async function assertLayoutAndTargets(page: Page, expectedWidth: number): Promise<void> {
  const metrics = await page.evaluate(() => {
    const scrollWidth = document.documentElement.scrollWidth
    const clientWidth = document.documentElement.clientWidth

    const smallButtons: Array<{ text: string; height: number }> = []
    for (const btn of Array.from(document.querySelectorAll('button'))) {
      const rect = btn.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      const style = window.getComputedStyle(btn)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      if (rect.height < 43.5) {
        smallButtons.push({ text: btn.textContent?.trim() ?? '', height: rect.height })
      }
    }

    const badInputs: Array<{ tag: string; height: number; fontSize: number }> = []
    for (const field of Array.from(document.querySelectorAll('input, textarea, select'))) {
      const rect = field.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      const style = window.getComputedStyle(field)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const fontSize = Number.parseFloat(style.fontSize)
      if (rect.height < 43.5 || fontSize < 15.5) {
        badInputs.push({ tag: field.tagName, height: rect.height, fontSize })
      }
    }

    return { scrollWidth, clientWidth, smallButtons, badInputs }
  })

  expect(metrics.scrollWidth).toBeLessThanOrEqual(expectedWidth)
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth)
  expect(metrics.smallButtons).toEqual([])
  expect(metrics.badInputs).toEqual([])
}

test.describe('N12 MobileCapturePage real-browser responsive & orientation E2E', () => {
  for (const vp of RESPONSIVE_VIEWPORTS) {
    test(`meets zero-overflow, >=44px tap targets, and >=16px inputs at ${vp.width}x${vp.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(vp)
      const guards = await mountHarness(page, {
        safeAreaInsets: { top: 24, bottom: 16, left: 0, right: 0 },
      })

      await assertLayoutAndTargets(page, vp.width)

      // On narrow viewports, verify tab switch to attachments panel also keeps zero overflow & >=44px targets
      if (vp.width < 720) {
        await page.getByTestId('mobile-capture-tab-attachments').click()
        await assertLayoutAndTargets(page, vp.width)
      }

      await unmountHarness(page)
      guards.assertClean()
    })
  }

  test('typing -> continuous capture & cancel -> rapid double-click single forwarding -> portrait/landscape rotation & recreation recovery', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountHarness(page, {
      safeAreaInsets: { top: 24, bottom: 20, left: 0, right: 0 },
    })

    // 1. Type text in portrait 390x844
    await page.getByLabel('实验快记正文').fill('合成纸本第 12 页：−1.40 V 气泡观测')

    // 2. Rapid multi-click on 拍照连拍 MUST forward STRICTLY ONCE
    await page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="mobile-capture-shoot-btn"]')
      btn?.click()
      btn?.click()
      btn?.click()
    })
    const reqCount1 = await page.evaluate(
      () => (window as HarnessWindow).__n12MobileCapture!.log.nativeCaptureRequests.length,
    )
    expect(reqCount1).toBe(1)

    // Complete shot #1 and verify replay is rejected
    const shot1Result = await page.evaluate(() => {
      const ctrl = (window as HarnessWindow).__n12MobileCapture!
      const first = ctrl.completeLastNativeCapture(['notebook-p1.png'])
      const dup = ctrl.completeLastNativeCapture(['notebook-p1-dup.png'])
      return { first, dup }
    })
    expect(shot1Result).toEqual({ first: true, dup: false })

    // Shot #2
    await page.getByTestId('mobile-capture-shoot-btn').click()
    const shot2Ok = await page.evaluate(() =>
      (window as HarnessWindow).__n12MobileCapture!.completeLastNativeCapture(['notebook-p2.png']),
    )
    expect(shot2Ok).toBe(true)

    // Select page #2 in selection strip
    const stateAfter2 = await getHarnessState(page)
    expect(stateAfter2.managedItemCount).toBe(2)
    const secondId = stateAfter2.itemIds[1]!
    await page.getByTestId(`mobile-capture-select-item-${secondId}`).click()
    await expect(page.getByTestId(`mobile-capture-select-item-${secondId}`)).toHaveAttribute(
      'data-selected',
      'true',
    )

    // Shot #3 -> cancelled -> text, 2 pages & selection remain intact
    await page.getByTestId('mobile-capture-shoot-btn').click()
    const cancel3Ok = await page.evaluate(() =>
      (window as HarnessWindow).__n12MobileCapture!.cancelLastNativeCapture(),
    )
    expect(cancel3Ok).toBe(true)
    const stateAfterCancel = await getHarnessState(page)
    expect(stateAfterCancel.text).toBe('合成纸本第 12 页：−1.40 V 气泡观测')
    expect(stateAfterCancel.itemIds).toEqual(stateAfter2.itemIds)
    expect(stateAfterCancel.selectedItemId).toBe(secondId)

    // 3. Live viewport rotation 390x844 -> 844x390 (landscape) -> both panels visible, zero overflow, text & selection intact!
    await page.setViewportSize({ width: 844, height: 390 })
    await assertLayoutAndTargets(page, 844)
    await expect(page.getByTestId('mobile-capture-note-panel')).toBeVisible()
    await expect(page.getByTestId('mobile-capture-attachments-panel')).toBeVisible()
    await expect(page.getByLabel('实验快记正文')).toHaveValue('合成纸本第 12 页：−1.40 V 气泡观测')
    await expect(page.getByTestId(`mobile-capture-select-item-${secondId}`)).toHaveAttribute(
      'data-selected',
      'true',
    )

    // 4. Activity rotation recreation (pause + unmount + remount) while shot #4 is pending!
    await page.getByTestId('mobile-capture-shoot-btn').click()
    await page.evaluate(() => {
      ;(window as HarnessWindow).__n12MobileCapture!.simulateRotationRecreate()
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByLabel('实验快记正文')).toHaveValue('合成纸本第 12 页：−1.40 V 气泡观测')

    const recreatedState = await getHarnessState(page)
    expect(recreatedState.recoveredFromLifecycle).toBe(true)
    expect(recreatedState.selectedItemId).toBe(secondId)
    expect(recreatedState.pendingNativeAction?.kind).toBe('camera-append')

    // Complete shot #4 after recreation -> 3 ordered pages, text & selection still preserved!
    const shot4Ok = await page.evaluate(() =>
      (window as HarnessWindow).__n12MobileCapture!.completeLastNativeCapture(['notebook-p3.png']),
    )
    expect(shot4Ok).toBe(true)
    const finalState = await getHarnessState(page)
    expect(finalState.managedItemCount).toBe(3)
    expect(finalState.selectedItemId).toBe(secondId)
    expect(finalState.text).toBe('合成纸本第 12 页：−1.40 V 气泡观测')

    await unmountHarness(page)
    guards.assertClean()
  })

  test('late save receipts, single save forwarding on double-click, Back cascade, and cross-session isolation in Edge', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountHarness(page, { deferSaves: true })

    await page.getByLabel('实验快记正文').fill('迟到回执与返回链实测')

    // Rapid double-click on save forwards strictly ONCE
    await page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="mobile-capture-save-btn"]')
      btn?.click()
      btn?.click()
      btn?.click()
    })
    await expect.poll(async () =>
      page.evaluate(() => (window as HarnessWindow).__n12MobileCapture!.getPendingSaveCount()),
    ).toBe(1)

    // Real-browser N08 Back cascade: 1st Back dismisses focused textarea keyboard, 2nd Back is blocked while saving
    const kbBack = await page.evaluate(
      (): BackHandlingEffect => (window as HarnessWindow).__n12MobileCapture!.dispatchBack('eb-1a'),
    )
    expect(kbBack.kind).toBe('dismiss-keyboard')
    const busyBack = await page.evaluate(
      (): BackHandlingEffect => (window as HarnessWindow).__n12MobileCapture!.dispatchBack('eb-1b'),
    )
    expect(busyBack.kind).toBe('blocked-busy')

    // Edit text while v1 save is in flight -> resolving v1 keeps dirtySinceCommit=true!
    await page.getByLabel('实验快记正文').fill('迟到回执与返回链实测（保存中追加）')
    await page.evaluate(() => {
      ;(window as HarnessWindow).__n12MobileCapture!.resolveNextSave({
        version: 1,
        state: { state: 'local' },
      })
    })
    await expect(page.getByTestId('mobile-capture-version-badge')).toContainText('基线 v1')
    const afterMidEditSave = await getHarnessState(page)
    expect(afterMidEditSave.dirtySinceCommit).toBe(true)
    expect(afterMidEditSave.text).toBe('迟到回执与返回链实测（保存中追加）')

    // Save v2, then switch session A -> B BEFORE v2 resolves -> late v2 receipt is discarded & B stays clean!
    await page.getByTestId('mobile-capture-save-btn').click()
    await expect.poll(async () =>
      page.evaluate(() => (window as HarnessWindow).__n12MobileCapture!.getPendingSaveCount()),
    ).toBe(1)

    await page.evaluate(() => {
      const ctrl = (window as HarnessWindow).__n12MobileCapture!
      ctrl.switchSession(
        {
          userId: '00000000-0000-4000-8000-000000000081',
          spaceId: '00000000-0000-4000-8000-000000000082',
          canInvite: false,
          aiEnabled: false,
          promptBytes: 26214400,
          maxFileBytes: 104857600,
        },
        2,
      )
      // Resolve stale A save after switch -> MUST be ignored!
      ctrl.resolveNextSave({ version: 2, state: { state: 'synced' } })
    })

    await expect(page.getByLabel('实验快记正文')).toHaveValue('')
    const stateB = await getHarnessState(page)
    expect(stateB.text).toBe('')
    expect(stateB.loadedBaseVersion).toBe(0)
    expect(stateB.committedVersion).toBe(0)
    expect(stateB.saveState.state).toBe('unsaved')

    // Back on dirty B draft: 1st Back dismisses soft keyboard, 2nd Back opens N08 DiscardConfirmDialog
    await page.getByLabel('实验快记正文').fill('乙账号未存新稿')
    const kbBackB = await page.evaluate(
      (): BackHandlingEffect => (window as HarnessWindow).__n12MobileCapture!.dispatchBack('eb-2a'),
    )
    expect(kbBackB.kind).toBe('dismiss-keyboard')
    const backPrompt = await page.evaluate(
      (): BackHandlingEffect => (window as HarnessWindow).__n12MobileCapture!.dispatchBack('eb-2b'),
    )
    expect(backPrompt.kind).toBe('open-discard-prompt')
    await expect(page.locator('dialog[open]')).toBeVisible()
    await page.getByRole('button', { name: '继续编辑' }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByLabel('实验快记正文')).toHaveValue('乙账号未存新稿')

    const pauseEff = await page.evaluate(
      (): LifecycleEffect => (window as HarnessWindow).__n12MobileCapture!.dispatchPause('2026-12-24T08:42:00Z', 'el-1'),
    )
    expect(pauseEff.kind).toBe('paused')
    const resumeEff = await page.evaluate(
      (): LifecycleEffect => (window as HarnessWindow).__n12MobileCapture!.dispatchResume('el-2'),
    )
    expect(resumeEff.kind).toBe('resumed')

    await unmountHarness(page)
    guards.assertClean()
  })
})
