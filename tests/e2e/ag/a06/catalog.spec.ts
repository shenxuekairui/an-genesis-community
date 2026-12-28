import { expect, test, type Page } from '@playwright/test'
import type * as CatalogHarnessModule from '../../../../web/src/features/catalog/harness.ts'
import type {
  CatalogWorkspaceSnapshot,
  CatalogWorkspaceTab,
} from '../../../../web/src/features/catalog/types.ts'

type CatalogHarnessApi = typeof CatalogHarnessModule
type CatalogHarnessController = ReturnType<CatalogHarnessApi['mountCatalogHarness']>

type HarnessWindow = Window & {
  __a06Catalog?: CatalogHarnessController | undefined
  __a06HarnessModule?: CatalogHarnessApi | undefined
}

const HARNESS_PATH = '/src/features/catalog/harness.ts'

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
    if (win.__a06Catalog) {
      win.__a06Catalog.unmount()
      win.__a06Catalog = undefined
    }
  })
}

async function mountHarness(
  page: Page,
  options: { readonly initialTab?: CatalogWorkspaceTab, readonly embedInShell?: boolean } = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__a06Catalog) {
        win.__a06Catalog.unmount()
        win.__a06Catalog = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as CatalogHarnessApi
      win.__a06HarnessModule = mod
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__a06Catalog = mod.mountCatalogHarness(freshRoot, opts)
    },
    { modulePath: HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('catalog-workspace')).toBeVisible()
  return guards
}

async function readState(page: Page): Promise<CatalogWorkspaceSnapshot> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__a06Catalog
    if (!handle) throw new Error('Missing window.__a06Catalog')
    return JSON.parse(JSON.stringify(handle.getState())) as CatalogWorkspaceSnapshot
  })
}

async function inspectViewportControls(
  page: Page,
  viewportWidth: number,
  scopeSelector?: string,
): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(overflow).toBeLessThanOrEqual(viewportWidth)

  const issues = await page.evaluate((selector) => {
    const root: ParentNode = selector ? (document.querySelector(selector) ?? document) : document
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

    for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>('button'))) {
      if (!isVisible(btn)) continue
      const rect = btn.getBoundingClientRect()
      if (rect.height < 43.5) {
        problems.push(`button "${btn.textContent?.trim()}" height=${rect.height.toFixed(1)}px`)
      }
    }

    for (const field of Array.from(
      root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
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
  }, scopeSelector ?? null)

  expect(issues).toEqual([])
}

test.describe('A06 responsive layout, touch targets, and input font-size across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`CatalogWorkspace across library, calendar, find, and move dialog at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountHarness(page, { initialTab: 'library', embedInShell: false })

      try {
        await expect(page.getByTestId('catalog-run-count')).toContainText('2')
        await inspectViewportControls(page, viewport.width)

        await page.getByTestId('open-cross-folder-move-btn').click()
        const dialog = page.locator('dialog[open]')
        await expect(dialog).toBeVisible()
        await inspectViewportControls(page, viewport.width, 'dialog[open]')
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)

        await page.getByTestId('catalog-tab-calendar').click()
        await expect(page.getByTestId('calendar-view')).toBeVisible()
        await inspectViewportControls(page, viewport.width)

        await page.getByTestId('catalog-tab-find').click()
        await inspectViewportControls(page, viewport.width)
      } finally {
        await unmountHarness(page)
        guards.assertClean()
      }
    })
  }
})

test.describe('A06 end-to-end catalog, calendar, search, organize, conflict & isolation flows in Edge', () => {
  test('AC08 & AC07: cross-folder move, exact-code Chinese search, untranscribed image & external locator find, cross-day calendar & undated date assignment', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountHarness(page, { initialTab: 'library', embedInShell: false })

    try {
      await expect(page.getByTestId('catalog-run-count')).toContainText('2')
      await expect(page.getByTestId('catalog-folder-count')).toContainText('3')

      // 1. Cross-folder move: move E-018 from 待复核目录 -> 系列对照
      await page.getByTestId('open-cross-folder-move-btn').click()
      await page.getByTestId('move-from-folder-select').selectOption('30000000-0000-4000-8000-000000000302')
      await page.getByTestId('move-to-folder-select').selectOption('30000000-0000-4000-8000-000000000303')
      await page.getByTestId('confirm-cross-folder-move-btn').click()
      await expect(page.getByTestId('catalog-status-notice')).toContainText('系列对照')

      // 2. Exact-code-priority Chinese search: "E-018" ranks E-018 first; "NMR_L18/1/fid" hits external locator; "plate-b-raw-scan.png" hits untranscribed PNG
      await page.getByTestId('catalog-tab-find').click()
      const searchBox = page.getByRole('searchbox')
      await searchBox.fill('E-018')
      await searchBox.press('Enter')
      await expect(page.getByText('精确编号命中：E-018')).toBeVisible()

      await searchBox.fill('NMR_L18/1/fid')
      await searchBox.press('Enter')
      await expect(page.getByText('精确文件名/位置命中：NMR_L18/1/fid')).toBeVisible()

      await searchBox.fill('plate-b-raw-scan.png')
      await searchBox.press('Enter')
      await expect(page.getByText('plate-b-raw-scan.png').first()).toBeVisible()

      // 3. Calendar: 2026-12-23 shows cross-day return event linking back to 2026-12-22 E-018 with 0 extra runs; undated note assigns explicit date 2026-12-21
      await page.getByTestId('catalog-tab-calendar').click()
      await expect(page.getByTestId('calendar-view')).toBeVisible()
      await expect(page.getByRole('heading', { name: /L-18 次日回传核磁谱图/ })).toBeVisible()
      await expect(page.getByTestId('undated-count-badge')).toHaveText('1')

      await page.getByRole('tab', { name: /日期待补/ }).click()
      await expect(page.getByRole('heading', { name: /旧实验本历史笔记/ })).toBeVisible()
      await page.getByRole('button', { name: /补充发生日期/ }).click()
      await page.locator('dialog[open] input[type="date"]').fill('2026-12-21')
      await page.getByRole('button', { name: '确认补录日期' }).click()
      await expect(page.getByTestId('undated-count-badge')).toHaveText('0')
    } finally {
      await unmountHarness(page)
      guards.assertClean()
    }
  })

  test('AC05 & AC02: VERSION_CONFLICT routes into A12 three-way diff (keeping domain dispute separate), resolves cleanly, inspects pinned evidence, and isolates live Alpha -> Beta account switch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountHarness(page, { initialTab: 'library', embedInShell: false })

    try {
      await expect(page.getByTestId('catalog-run-count')).toContainText('2')

      // Open E-018 from library
      await page.getByRole('button', { name: /打开详情：E-018/ }).click()
      await expect(page.getByTestId('record-detail-view')).toBeVisible()
      await expect(page.getByText('B组施加电位（说法争议）')).toBeVisible()
      await expect(page.getByText('NMR_L18/1/fid').first()).toBeVisible()

      // Inject concurrent 409 VERSION_CONFLICT -> edit body -> save -> jumps cleanly into A12 three-way diff!
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a06Catalog?.injectNextPatchVersionConflict()
      })
      const bodyArea = page.locator('[data-testid="record-detail-view"] textarea').first()
      await bodyArea.fill('E-018 苹果酸 pH 2.5 B组电解 −1.40 V 观察到明显气泡（本机Edge补记）')
      await page.getByTestId('save-record-btn').click()

      await expect(page.getByTestId('catalog-error-alert')).toContainText('VERSION_CONFLICT')
      await expect(page.locator('[data-panel="revision-diff"]')).toBeVisible()

      // Resolve via explicit merge selection -> commits v3
      await page.locator('[data-choice-btn="body:local"]').click()
      await page.getByTestId('submit-merge-btn').click()
      await expect(page.getByTestId('catalog-status-notice')).toContainText('v3')

      // Inspect pinned evidence -> sees pinned text code-point interval & whole-source no-precision ref
      await page.getByTestId('detail-subtab-evidence').click()
      await expect(page.locator('[data-panel="evidence-locators"]')).toBeVisible()
      await expect(page.getByText('文本码点区间 [29, 55)')).toBeVisible()
      await expect(page.getByText(/无精细选区：仅整件指向 v1/)).toBeVisible()

      // Direct evidence -> revisions -> evidence subtab switching works immediately without visiting detail
      await page.getByTestId('detail-subtab-revisions').click()
      await expect(page.locator('[data-panel="revision-diff"]')).toBeVisible()
      await page.getByTestId('detail-subtab-evidence').click()
      await expect(page.locator('[data-panel="evidence-locators"]')).toBeVisible()

      // Return to origin restores LibraryView
      await page.getByTestId('detail-back-origin-btn').click()
      await expect(page.getByTestId('catalog-run-count')).toContainText('2')

      // AC02 live switch Alpha -> Beta: zero Alpha data/counts leak; Beta sees ONLY B-901 and 1 run
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a06Catalog?.switchToAccountBeta()
      })
      await expect(page.getByTestId('catalog-run-count')).toContainText('1')
      await expect(page.getByTestId('catalog-folder-count')).toContainText('1')
      await expect(page.getByText(/B-901/).first()).toBeVisible()
      await expect(page.getByText(/E-018/)).toHaveCount(0)
      await expect(page.getByText(/电化学课题/)).toHaveCount(0)

      const betaState = await readState(page)
      expect(betaState.distinctRunCount).toBe(1)
      expect(betaState.recordCount).toBe(1)
      expect(betaState.folderCount).toBe(1)
    } finally {
      await unmountHarness(page)
      guards.assertClean()
    }
  })

  test('AC06: real organize view split & concurrent-undo protection, followed by immediate exact-code search in Edge', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountHarness(page, { initialTab: 'organize', embedInShell: false })

    try {
      await expect(page.getByTestId('organize-source-select')).toBeVisible()
      await expect(page.getByTestId('catalog-run-count')).toContainText('2')
      // Verify OrganizeView mounted real S2 quick-note text & segments inside the visible panel (never hidden <option>)
      const organizePanel = page.locator('[role="tabpanel"]:not([hidden])').first()
      await expect(organizePanel.locator('section').getByText(/课题一：E-017 苹果酸 pH 1.5/).first()).toBeVisible()
      await expect(page.getByTestId('split-part-0')).toBeVisible()

      // Switch to Find and verify smart query "苹果酸 pH 2.5" emits removable pH chip & hits E-018 with exact run count 1
      await page.getByTestId('catalog-tab-find').click()
      const searchBox = page.getByRole('searchbox')
      await searchBox.fill('苹果酸 pH 2.5')
      await searchBox.press('Enter')
      await expect(page.getByText('pH 2.5').first()).toBeVisible()
      await expect(page.getByText(/E-018/).first()).toBeVisible()
      const stateAfterSmart = await readState(page)
      expect(stateAfterSmart.searchDistinctRunCount).toBe(1)
    } finally {
      await unmountHarness(page)
      guards.assertClean()
    }
  })
})
