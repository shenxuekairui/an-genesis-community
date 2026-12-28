import { expect, test, type Page } from '@playwright/test'
import type * as MobileHistoryHarnessModule from '../../../../web/src/features/mobile-history/harness.ts'
import type {
  MobileHistoryStateSnapshot,
  MobileHistorySurface,
} from '../../../../web/src/features/mobile-history/types.ts'
import type { QueueFilter } from '../../../../web/src/views/queue/index.ts'

type HarnessApi = typeof MobileHistoryHarnessModule
type HarnessController = ReturnType<HarnessApi['mountMobileHistoryHarness']>

type HarnessWindow = Window & {
  __n09History?: HarnessController | undefined
  __n09HarnessModule?: HarnessApi | undefined
}

const HARNESS_PATH = '/src/features/mobile-history/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

const FORBIDDEN_SECRET_MARKERS = [
  'Bearer ',
  'Authorization:',
  'x-session-token',
  'SECRET_',
] as const

type PageGuards = {
  apiWrites: string[]
  pageErrors: string[]
  consoleMessages: string[]
  assertClean: () => void
}

function attachPageGuards(page: Page): PageGuards {
  const apiWrites: string[] = []
  const pageErrors: string[] = []
  const consoleMessages: string[] = []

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
    consoleMessages.push(`[${msg.type()}] ${msg.text()}`)
  })

  return {
    apiWrites,
    pageErrors,
    consoleMessages,
    assertClean() {
      expect(apiWrites, 'Expected zero POST/PUT/PATCH/DELETE requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      for (const entry of consoleMessages) {
        for (const marker of FORBIDDEN_SECRET_MARKERS) {
          expect(entry, `Forbidden marker leaked to console: ${entry}`).not.toContain(marker)
        }
      }
    },
  }
}

async function unmountHarness(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__n09History) {
      win.__n09History.unmount()
      win.__n09History = undefined
    }
  })
}

async function mountHarness(
  page: Page,
  options: {
    readonly initialSurface?: MobileHistorySurface
    readonly initialQueueFilter?: QueueFilter
  } = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__n09History) {
        win.__n09History.unmount()
        win.__n09History = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as HarnessApi
      win.__n09HarnessModule = mod
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__n09History = mod.mountMobileHistoryHarness(freshRoot, opts)
    },
    { modulePath: HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('mobile-history-page')).toBeVisible()
  return guards
}

async function readState(page: Page): Promise<MobileHistoryStateSnapshot> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__n09History
    if (!handle) throw new Error('Missing window.__n09History')
    return JSON.parse(JSON.stringify(handle.getState())) as MobileHistoryStateSnapshot
  })
}

async function inspectViewportControls(page: Page, viewportWidth: number): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(overflow).toBeLessThanOrEqual(viewportWidth)

  const issues = await page.evaluate(() => {
    const problems: string[] = []
    const isVisible = (el: HTMLElement): boolean => {
      if (el.getAttribute('aria-hidden') === 'true') return false
      let cur: HTMLElement | null = el
      while (cur) {
        if (cur.hasAttribute('hidden')) return false
        const style = window.getComputedStyle(cur)
        if (style.display === 'none' || style.visibility === 'hidden') return false
        cur = cur.parentElement
      }
      const rect = el.getBoundingClientRect()
      return rect.width > 1 && rect.height > 1
    }

    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('button'))) {
      if (!isVisible(btn)) continue
      const rect = btn.getBoundingClientRect()
      if (rect.height < 43.5) {
        problems.push(`button "${btn.textContent?.trim()}" height=${rect.height.toFixed(1)}px`)
      }
    }

    for (const field of Array.from(
      document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
        'input, textarea, select',
      ),
    )) {
      if (field instanceof HTMLInputElement && field.type === 'checkbox') continue
      if (!isVisible(field)) continue
      const fontSize = Number.parseFloat(window.getComputedStyle(field).fontSize)
      if (Number.isNaN(fontSize) || fontSize < 16) {
        problems.push(`${field.tagName.toLowerCase()} fontSize=${fontSize}px`)
      }
    }

    return problems
  })

  expect(issues).toEqual([])
}

test.describe('N09 responsive layout, touch targets, and input font-size across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`MobileHistoryPage across history, queue, and detail at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountHarness(page, { initialSurface: 'history' })

      try {
        await expect(page.getByTestId('mobile-history-queue-strip')).toBeVisible()
        await inspectViewportControls(page, viewport.width)

        await page.getByTestId('mobile-history-tab-queue').click()
        await expect(page.getByTestId('mobile-history-panel-queue')).toBeVisible()
        await inspectViewportControls(page, viewport.width)

        await page.getByRole('button', { name: /打开条目：E-020/ }).click()
        await expect(page.getByTestId('mobile-detail-consistency-card')).toBeVisible()
        await inspectViewportControls(page, viewport.width)
      } finally {
        await unmountHarness(page)
        guards.assertClean()
      }
    })
  }
})

test.describe('N09 real mobile history editing, 409 conflict, queue retry, orientation & account isolation in Edge', () => {
  test('full mobile chain: search & same-ID locate, 409 two-device merge, exact origin return & filter reset, failed slot retry consistency, offline/expired guards, rotation & Beta isolation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountHarness(page, { initialSurface: 'history' })

    try {
      const ids = await page.evaluate(() => (window as HarnessWindow).__n09HarnessModule!.MOBILE_HISTORY_ALPHA_IDS)

      // 0. Non-double-counted queue badge & direct UUID locating
      await expect(page.getByTestId('mobile-queue-pending-badge')).toHaveText('2')
      await page.getByTestId('mobile-history-id-input').fill(ids.recE019)
      await page.getByTestId('mobile-history-id-locate-btn').click()
      await expect(page.getByTestId('mobile-detail-record-id')).toContainText(ids.recE019)
      await page.getByTestId('mobile-detail-back-origin-btn').click()
      await expect(page.getByTestId('mobile-history-panel-history')).toBeVisible()

      // 1. Search E-018, open detail, trigger two-device 409 conflict preserving both sides, resolve via merge
      const searchBox = page.getByRole('searchbox')
      await searchBox.fill('E-018')
      await searchBox.press('Enter')
      await expect(page.locator(`[data-result-id="${ids.recE018}"]`)).toBeVisible()
      await page.locator(`[data-result-id="${ids.recE018}"] button`).first().click()

      await expect(page.getByTestId('mobile-detail-record-id')).toContainText(ids.recE018)
      await expect(page.getByTestId('mobile-detail-consistency-card')).toHaveAttribute(
        'data-consistency-status',
        'aligned',
      )

      await page.evaluate((recordId) => {
        ;(window as HarnessWindow).__n09History?.triggerRemoteConflictOnNextSave(
          recordId,
          'E-018 桌面端并发修订（Edge 真测）',
        )
      }, ids.recE018)

      const bodyArea = page.locator('[data-testid="mobile-detail-subpanel-editor"] textarea').first()
      await bodyArea.fill('E-018 手机端离线前后补记（Edge 真测）')
      await page.getByTestId('save-record-btn').click()

      await expect(page.getByTestId('mobile-history-error-alert')).toContainText('VERSION_CONFLICT')
      await expect(page.locator('[data-panel="revision-diff"]')).toContainText('桌面端并发修订')
      await expect(page.locator('[data-panel="revision-diff"]')).toContainText('手机端离线前后补记')

      // Rotate portrait 390x844 -> landscape 844x390 -> portrait 390x844 while conflict diff is active!
      await page.setViewportSize({ width: 844, height: 390 })
      await inspectViewportControls(page, 844)
      await page.setViewportSize({ width: 390, height: 844 })
      await inspectViewportControls(page, 390)

      await page.locator('[data-choice-btn="body:local"]').click()
      await page.getByTestId('submit-merge-btn').click()
      await expect(page.getByTestId('mobile-detail-heading')).toContainText('v3')

      // 2. Return to exact Find origin -> restores "E-018" query -> reset history filters clears query
      await page.getByTestId('mobile-detail-back-origin-btn').click()
      await expect(page.getByTestId('mobile-history-panel-history')).toBeVisible()
      expect((await readState(page)).searchQuery).toBe('E-018')
      await page.getByTestId('reset-history-filters-btn').click()
      await expect.poll(async () => (await readState(page)).searchQuery).toBe('')

      // 3. Failed attachment queue filter -> inspect E-020 pending_local -> return to failed queue -> retry -> aligned -> reset queue filter
      await page.getByTestId('jump-queue-failed-btn').click()
      await expect(page.getByTestId('mobile-queue-active-filter')).toContainText('failed')
      await page.getByRole('button', { name: /打开条目：E-020/ }).click()
      await expect(page.getByTestId('mobile-detail-consistency-card')).toHaveAttribute(
        'data-consistency-status',
        'pending_local',
      )
      await page.getByTestId('mobile-detail-back-origin-btn').click()
      await expect(page.getByTestId('mobile-queue-active-filter')).toContainText('failed')

      await page.getByRole('button', { name: /重试：E-020/ }).click()
      await expect(page.getByTestId('mobile-history-status-notice')).toContainText('已刷新同步状态')
      await page.getByTestId('reset-queue-filter-btn').click()
      await expect(page.getByTestId('mobile-queue-active-filter')).toContainText('all')

      await page.getByRole('button', { name: /打开条目：E-020/ }).click()
      await expect(page.getByTestId('mobile-detail-consistency-card')).toHaveAttribute(
        'data-consistency-status',
        'aligned',
      )

      // 4. Offline & Session-expired guards
      await page.evaluate(() => {
        ;(window as HarnessWindow).__n09History?.setOffline(true)
      })
      await expect(page.getByTestId('mobile-history-offline-banner')).toBeVisible()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__n09History?.setOffline(false)
        ;(window as HarnessWindow).__n09History?.setSessionExpired(true)
      })
      await expect(page.getByTestId('mobile-history-session-expired-banner')).toBeVisible()
      await page.getByTestId('mobile-history-relogin-btn').click()
      await expect(page.getByTestId('mobile-history-session-expired-banner')).toHaveCount(0)

      // 5. Live Alpha -> Beta -> Alpha switch isolation: zero Alpha data/IDs visible in Beta and zero Beta data visible after returning to Alpha
      await page.evaluate(() => {
        ;(window as HarnessWindow).__n09History?.switchAccount('beta')
      })
      await expect.poll(async () => (await readState(page)).queueItemCount).toBe(1)
      await expect(page.getByText(/E-018/)).toHaveCount(0)
      await expect(page.getByText(/E-020/)).toHaveCount(0)
      await page.getByTestId('mobile-history-tab-queue').click()
      await expect(page.getByText(/B-901/)).toBeVisible()

      await page.evaluate(() => {
        ;(window as HarnessWindow).__n09History?.switchAccount('alpha')
      })
      await expect.poll(async () => (await readState(page)).queueItemCount).toBe(3)
      await expect(page.getByText(/B-901/)).toHaveCount(0)
    } finally {
      await unmountHarness(page)
      guards.assertClean()
    }
  })
})
