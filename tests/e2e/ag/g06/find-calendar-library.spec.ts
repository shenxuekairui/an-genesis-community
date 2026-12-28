import { expect, test, type Locator, type Page } from '@playwright/test'
import type * as FindHarnessModule from '../../../../web/src/views/find/harness.ts'
import type * as CalendarHarnessModule from '../../../../web/src/views/calendar/harness.ts'
import type * as LibraryHarnessModule from '../../../../web/src/views/library/harness.ts'

type FindHarnessApi = typeof FindHarnessModule
type FindHarnessHandle = ReturnType<FindHarnessApi['mountFindViewHarness']>
type CalendarHarnessApi = typeof CalendarHarnessModule
type CalendarHarnessHandle = ReturnType<CalendarHarnessApi['mountCalendarViewHarness']>
type LibraryHarnessApi = typeof LibraryHarnessModule
type LibraryHarnessHandle = ReturnType<LibraryHarnessApi['mountLibraryViewHarness']>

type HarnessWindow = Window & {
  __g06Find?: FindHarnessHandle | undefined
  __g06Calendar?: CalendarHarnessHandle | undefined
  __g06Library?: LibraryHarnessHandle | undefined
}

const FIND_HARNESS_PATH = '/src/views/find/harness.ts'
const CALENDAR_HARNESS_PATH = '/src/views/calendar/harness.ts'
const LIBRARY_HARNESS_PATH = '/src/views/library/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640, narrow: true },
  { width: 390, height: 844, narrow: true },
  { width: 768, height: 900, narrow: false },
  { width: 1366, height: 900, narrow: false },
] as const

const HARNESS_FOLDER_IDS = {
  malicProject: '11111111-1111-4111-8111-111111111101',
  weeklyFolder: '11111111-1111-4111-8111-111111111102',
  electrolysisSeries: '11111111-1111-4111-8111-111111111103',
  pendingQuantTag: '11111111-1111-4111-8111-111111111104',
} as const

const HARNESS_RECORD_IDS = {
  e017: '22222222-2222-4222-8222-222222222201',
  e018: '22222222-2222-4222-8222-222222222202',
  e019: '22222222-2222-4222-8222-222222222203',
  n004: '22222222-2222-4222-8222-222222222204',
  r001: '22222222-2222-4222-8222-222222222205',
} as const

const CONSOLE_SECRET_PATTERNS = [
  /bearer\s+[a-z0-9._-]+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\./,
  /\btoken\s*[:=]\s*\S+/i,
  /\bpassword\s*[:=]\s*\S+/i,
  /\bsecret\s*[:=]\s*\S+/i,
] as const

type PageGuards = {
  apiWrites: string[]
  consoleMessages: string[]
  pageErrors: string[]
  assertClean: (secrets?: readonly string[]) => void
}

function attachPageGuards(page: Page): PageGuards {
  const apiWrites: string[] = []
  const consoleMessages: string[] = []
  const pageErrors: string[] = []

  page.on('request', (request) => {
    const method = request.method().toUpperCase()
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') return
    const pathname = new URL(request.url()).pathname
    if (pathname.startsWith('/api/')) {
      apiWrites.push(`${method} ${pathname}`)
    }
  })

  page.on('console', (msg) => {
    consoleMessages.push(`[${msg.type()}] ${msg.text()}`)
  })

  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
  })

  return {
    apiWrites,
    consoleMessages,
    pageErrors,
    assertClean(secrets: readonly string[] = []) {
      expect(apiWrites, 'Expected zero write requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      for (const entry of consoleMessages) {
        for (const pattern of CONSOLE_SECRET_PATTERNS) {
          expect(entry, `Potential secret/token leaked to console: ${entry}`).not.toMatch(pattern)
        }
        for (const secret of secrets) {
          if (!secret) continue
          expect(entry, `Secret marker leaked to console: ${entry}`).not.toContain(secret)
        }
      }
    },
  }
}

async function unmountAllHarnesses(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__g06Find) {
      win.__g06Find.unmount()
      win.__g06Find = undefined
    }
    if (win.__g06Calendar) {
      win.__g06Calendar.unmount()
      win.__g06Calendar = undefined
    }
    if (win.__g06Library) {
      win.__g06Library.unmount()
      win.__g06Library = undefined
    }
  })
}

async function remountFindHarness(
  page: Page,
  options: FindHarnessModule.MountFindHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g06Find) {
        win.__g06Find.unmount()
        win.__g06Find = undefined
      }
      if (win.__g06Calendar) {
        win.__g06Calendar.unmount()
        win.__g06Calendar = undefined
      }
      if (win.__g06Library) {
        win.__g06Library.unmount()
        win.__g06Library = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as FindHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g06Find = mod.mountFindViewHarness(freshRoot, opts)
    },
    { modulePath: FIND_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('find-view')).toBeVisible()
}

async function mountFindHarness(
  page: Page,
  options: FindHarnessModule.MountFindHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountFindHarness(page, options)
  return guards
}

async function remountCalendarHarness(
  page: Page,
  options: CalendarHarnessModule.MountCalendarHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g06Find) {
        win.__g06Find.unmount()
        win.__g06Find = undefined
      }
      if (win.__g06Calendar) {
        win.__g06Calendar.unmount()
        win.__g06Calendar = undefined
      }
      if (win.__g06Library) {
        win.__g06Library.unmount()
        win.__g06Library = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as CalendarHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g06Calendar = mod.mountCalendarViewHarness(freshRoot, opts)
    },
    { modulePath: CALENDAR_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('calendar-view')).toBeVisible()
}

async function mountCalendarHarness(
  page: Page,
  options: CalendarHarnessModule.MountCalendarHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountCalendarHarness(page, options)
  return guards
}

async function remountLibraryHarness(
  page: Page,
  options: LibraryHarnessModule.MountLibraryHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g06Find) {
        win.__g06Find.unmount()
        win.__g06Find = undefined
      }
      if (win.__g06Calendar) {
        win.__g06Calendar.unmount()
        win.__g06Calendar = undefined
      }
      if (win.__g06Library) {
        win.__g06Library.unmount()
        win.__g06Library = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as LibraryHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g06Library = mod.mountLibraryViewHarness(freshRoot, opts)
    },
    { modulePath: LIBRARY_HARNESS_PATH, opts: options },
  )
  await expect(page.locator('[data-library-identity]')).toBeVisible()
}

async function mountLibraryHarness(
  page: Page,
  options: LibraryHarnessModule.MountLibraryHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountLibraryHarness(page, options)
  return guards
}

async function readFindLog(page: Page): Promise<FindHarnessModule.FindHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g06Find
    if (!handle) throw new Error('Missing window.__g06Find handle')
    return JSON.parse(JSON.stringify(handle.log)) as FindHarnessModule.FindHarnessEventLog
  })
}

async function readCalendarLog(page: Page): Promise<CalendarHarnessModule.CalendarHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g06Calendar
    if (!handle) throw new Error('Missing window.__g06Calendar handle')
    return JSON.parse(JSON.stringify(handle.log)) as CalendarHarnessModule.CalendarHarnessEventLog
  })
}

async function readLibraryLog(page: Page): Promise<LibraryHarnessModule.LibraryHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g06Library
    if (!handle) throw new Error('Missing window.__g06Library handle')
    return JSON.parse(JSON.stringify(handle.log)) as LibraryHarnessModule.LibraryHarnessEventLog
  })
}

async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(
    scrollWidth,
    `Horizontal overflow: scrollWidth=${scrollWidth} > width=${width}`,
  ).toBeLessThanOrEqual(width)
}

async function expectTouchTargetsAndInputFonts(
  page: Page,
  rootSelector: string,
  options: { expectInputs?: boolean } = {},
): Promise<void> {
  const audit = await page.evaluate((selector) => {
    const root = document.querySelector(selector)
    if (!root) {
      return {
        failures: [`Missing view root: ${selector}`],
        buttonCount: 0,
        fieldCount: 0,
      }
    }

    const failures: string[] = []
    let buttonCount = 0
    let fieldCount = 0

    const isVisible = (el: HTMLElement): boolean => {
      if (el.closest('[hidden]')) return false
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }

    for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>('button'))) {
      if (!isVisible(btn)) continue
      buttonCount += 1
      const rect = btn.getBoundingClientRect()
      if (rect.height < 43.5) {
        failures.push(
          `button "${btn.getAttribute('aria-label') ?? btn.textContent?.trim() ?? ''}" height=${rect.height.toFixed(1)}px`,
        )
      }
    }

    for (const field of Array.from(
      root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        'input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), select, textarea',
      ),
    )) {
      if (!isVisible(field)) continue
      fieldCount += 1
      const rect = field.getBoundingClientRect()
      const fontSize = parseFloat(window.getComputedStyle(field).fontSize)
      if (rect.height < 43.5) {
        failures.push(`field ${field.tagName}#${field.id} height=${rect.height.toFixed(1)}px`)
      }
      if (Number.isNaN(fontSize) || fontSize < 16) {
        failures.push(`field ${field.tagName}#${field.id} fontSize=${fontSize}px`)
      }
    }

    return { failures, buttonCount, fieldCount }
  }, rootSelector)

  expect(audit.buttonCount).toBeGreaterThan(0)
  if (options.expectInputs !== false) {
    expect(audit.fieldCount).toBeGreaterThan(0)
  }
  expect(audit.failures).toEqual([])
}

async function expectFocusNotOnBody(page: Page): Promise<string> {
  const activeTag = await page.evaluate(() => {
    const el = document.activeElement
    if (!el) return 'NULL'
    return el.tagName
  })
  expect(activeTag).not.toBe('BODY')
  expect(activeTag).not.toBe('HTML')
  expect(activeTag).not.toBe('NULL')
  return activeTag
}

async function expectDialogOpen(page: Page, titleText: string): Promise<Locator> {
  const dialog = page.locator('dialog[open]').filter({ hasText: titleText })
  await expect(dialog).toBeVisible()
  return dialog
}

test.describe('G06 responsive layout, touch targets, and 16px input typography across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`FindView meets responsive layout, touch targets, and 16px input font invariants at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountFindHarness(page)

      const resultsCol = page.getByTestId('find-results-column')
      const detailPane = page.getByTestId('find-detail-preview')

      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="find-view"]', {
        expectInputs: true,
      })

      if (viewport.narrow) {
        await expect(resultsCol).toBeVisible()
        await expect(detailPane).toBeHidden()

        // Selecting a result switches to mobile detail preview without overflow
        await page.locator('[data-result-id="rec-e018"] > button').click()
        await expect(detailPane).toBeVisible()
        await expect(resultsCol).toBeHidden()
        await expectNoHorizontalOverflow(page, viewport.width)
        await expectTouchTargetsAndInputFonts(page, '[data-testid="find-view"]', {
          expectInputs: true,
        })

        // Returning to list restores result column cleanly
        await page.getByTestId('find-return-to-list-btn').click()
        await expect(resultsCol).toBeVisible()
        await expect(detailPane).toBeHidden()
      } else {
        await expect(resultsCol).toBeVisible()
        await expect(detailPane).toBeVisible()

        const [resultsBox, detailBox] = await Promise.all([
          resultsCol.boundingBox(),
          detailPane.boundingBox(),
        ])
        expect(resultsBox, 'Results column bounding box missing').not.toBeNull()
        expect(detailBox, 'Detail preview bounding box missing').not.toBeNull()
        expect(
          detailBox!.x,
          `Expected side-by-side two-column layout at ${viewport.width}px: results.right=${resultsBox!.x + resultsBox!.width}, detail.x=${detailBox!.x}`,
        ).toBeGreaterThanOrEqual(resultsBox!.x + resultsBox!.width - 2)
        expect(Math.abs(detailBox!.y - resultsBox!.y)).toBeLessThanOrEqual(4)
      }

      await unmountAllHarnesses(page)
      guards.assertClean()
    })

    test(`CalendarView meets responsive layout, touch targets, and 16px input font invariants at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountCalendarHarness(page)

      const calendarAside = page.locator('aside[aria-label="月份日历导航"]')
      const timelinePanel = page.getByTestId('daily-timeline-panel')

      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="calendar-view"]', {
        expectInputs: true,
      })

      if (!viewport.narrow) {
        const [calBox, timelineBox] = await Promise.all([
          calendarAside.boundingBox(),
          timelinePanel.boundingBox(),
        ])
        expect(calBox, 'Calendar grid aside bounding box missing').not.toBeNull()
        expect(timelineBox, 'Timeline panel bounding box missing').not.toBeNull()
        expect(
          timelineBox!.x,
          `Expected side-by-side calendar + timeline at ${viewport.width}px: cal.right=${calBox!.x + calBox!.width}, timeline.x=${timelineBox!.x}`,
        ).toBeGreaterThanOrEqual(calBox!.x + calBox!.width - 2)
        expect(Math.abs(timelineBox!.y - calBox!.y)).toBeLessThanOrEqual(4)
      }

      // Switch to 日期待补 tab and audit undated layout too
      await page.getByRole('tab', { name: /日期待补/ }).click()
      await expect(page.getByTestId('undated-panel')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="calendar-view"]', {
        expectInputs: true,
      })

      await unmountAllHarnesses(page)
      guards.assertClean()
    })

    test(`LibraryView meets responsive layout, touch targets, and 16px input font invariants at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountLibraryHarness(page)

      const sidebar = page.locator('aside[aria-label="目录、固定入口与最近位置"]')
      const mainPanel = page.locator('[data-library-identity] section')

      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-library-identity]', {
        expectInputs: true,
      })

      if (!viewport.narrow) {
        const [sidebarBox, mainBox] = await Promise.all([
          sidebar.boundingBox(),
          mainPanel.boundingBox(),
        ])
        expect(sidebarBox, 'Library sidebar bounding box missing').not.toBeNull()
        expect(mainBox, 'Library main panel bounding box missing').not.toBeNull()
        expect(
          mainBox!.x,
          `Expected side-by-side library sidebar + main panel at ${viewport.width}px: sidebar.right=${sidebarBox!.x + sidebarBox!.width}, main.x=${mainBox!.x}`,
        ).toBeGreaterThanOrEqual(sidebarBox!.x + sidebarBox!.width - 2)
        expect(Math.abs(mainBox!.y - sidebarBox!.y)).toBeLessThanOrEqual(4)
      }

      // Expand inline create-folder form and verify its inputs also meet 16px + 44px + zero overflow
      await page.getByRole('button', { name: '新建目录', exact: true }).click()
      await expect(page.getByLabel('目录名称')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-library-identity]', {
        expectInputs: true,
      })

      await unmountAllHarnesses(page)
      guards.assertClean()
    })
  }
})

test.describe('G06 FindView AC08 search, untranscribed thumbnail, external location-only, chips/literal mode, keyboard nav & findKey isolation', () => {
  test('renders match reasons, loads untranscribed image thumbnail, flags external location-only, toggles chip/literal mode, and preserves filters & selection across detail return', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountFindHarness(page, { simulateDetailNavigation: true })

    // 1. Verify match reasons & distinct run count on initial AC08 dataset
    await expect(page.getByTestId('find-distinct-run-count')).toHaveText('独立运行 1 次')

    const e018Card = page.locator('[data-result-id="rec-e018"]')
    await expect(e018Card).toBeVisible()
    await expect(e018Card).toContainText('精确编号命中')
    await expect(e018Card).toContainText(
      '命中依据：编号 E-018 与筛选条件“底物 苹果酸”“pH 2.5”精确命中',
    )

    const unfiledCard = page.locator('[data-result-id="src-unfiled-malate-01"]')
    await expect(unfiledCard).toContainText('未整理原文命中')
    await expect(unfiledCard).toContainText('命中依据：未整理原文命中“苹果酸”“pH 2.5”“气泡”')

    // 2. Verify untranscribed image thumbnail loads with naturalWidth > 0, filename, date, and badge
    const imageCard = page.locator('[data-result-id="img-page34-gel"]')
    await expect(imageCard).toBeVisible()
    await expect(imageCard).toContainText('page34-gel.png')
    await expect(imageCard).toContainText('2026-12-22 17:05（Asia/Shanghai）')
    await expect(imageCard).toContainText('未转写图片 · 按文件名/缩略图命中')
    await expect(imageCard).toContainText(
      '命中依据：无转写图片：按文件名 page34-gel.png、拍摄日期与缩略图找回',
    )

    const thumbImg = imageCard.locator('img')
    await expect(thumbImg).toBeVisible()
    await expect
      .poll(async () =>
        thumbImg.evaluate((img: HTMLImageElement) => ({
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        })),
      )
      .toEqual({ complete: true, naturalWidth: 160, naturalHeight: 160 })

    // 3. Verify external location-only badge and device/locator notice
    const externalCard = page.locator('[data-result-id="ext-nmr-l18-fid"]')
    await expect(externalCard).toBeVisible()
    await expect(externalCard).toContainText('仅外部位置引用（需在原设备打开）')
    await expect(externalCard).toContainText('设备：核磁工作站-400MHz')
    await expect(externalCard).toContainText('位置：NMR_L18/1/fid')
    await expect(externalCard).toContainText(
      '命中依据：文件名精确命中 NMR_L18/1/fid（关联 E-018 / L-18）',
    )

    // 4. Remove an auto-parsed filter chip and verify focus shifts cleanly to remaining chip (not body)
    const chipsRegion = page.getByTestId('find-active-chips')
    const removePhChipBtn = chipsRegion.getByRole('button', { name: '移除筛选条件：pH 2.5' })
    const removeSubstrateChipBtn = chipsRegion.getByRole('button', {
      name: '移除筛选条件：底物 苹果酸',
    })
    await expect(removePhChipBtn).toBeVisible()
    await expect(removeSubstrateChipBtn).toBeVisible()

    await removePhChipBtn.click()
    await expect(removePhChipBtn).toHaveCount(0)
    await expect(removeSubstrateChipBtn).toBeFocused()
    await expectFocusNotOnBody(page)

    // 5. Switch to literal mode (改为搜索原话) and verify literal query execution
    await expect(page.getByTestId('find-view')).toHaveAttribute('data-find-mode', 'smart')
    await page.getByRole('button', { name: '改为搜索原话', exact: true }).click()

    await expect(page.getByTestId('find-view')).toHaveAttribute('data-find-mode', 'literal')
    await expect(chipsRegion).toContainText('当前按原话检索')
    await expect(removeSubstrateChipBtn).toHaveCount(0)

    const searchInput = page.getByLabel('关键词、实验编号或文件名')
    await searchInput.fill('page34-gel.png')
    await page.getByRole('button', { name: '查找', exact: true }).click()

    await expect(page.locator('[data-result-id="img-page34-gel"]')).toBeVisible()
    await expect(page.locator('[data-result-id="rec-e018"]')).toHaveCount(0)
    await expect(page.locator('[data-result-id="img-page34-gel"] img')).toBeVisible()

    const logAfterLiteral = await readFindLog(page)
    expect(logAfterLiteral.filterChanges.length).toBeGreaterThanOrEqual(2)
    expect(logAfterLiteral.searches.some((req) => req.mode === 'literal')).toBe(true)
    expect(
      logAfterLiteral.searches.some(
        (req) => req.mode === 'literal' && req.query === 'page34-gel.png',
      ),
    ).toBe(true)

    // 6. Clear query, restore smart mode, apply quick filter "未整理原件" (yields 2 unfiled items),
    // navigate with ArrowDown, open detail, and return preserving active filter & selection
    await page.getByRole('button', { name: '清空搜索词', exact: true }).click()
    await page.getByRole('button', { name: '恢复智能解析', exact: true }).click()
    await expect(page.getByTestId('find-view')).toHaveAttribute('data-find-mode', 'smart')

    const unfiledQuickBtn = page.getByRole('button', { name: '未整理原件', exact: true })
    await unfiledQuickBtn.click()
    await expect(unfiledQuickBtn).toHaveAttribute('aria-pressed', 'true')
    await expect(
      page.getByTestId('find-active-chips').getByRole('button', {
        name: '移除筛选条件：未整理原件',
      }),
    ).toBeVisible()

    const firstResultBtn = page.locator('[data-result-id="src-unfiled-malate-01"] > button')
    const secondResultBtn = page.locator('[data-result-id="img-page34-gel"] > button')
    await expect(firstResultBtn).toBeVisible()
    await expect(secondResultBtn).toBeVisible()

    await firstResultBtn.focus()
    await expect(firstResultBtn).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(secondResultBtn).toBeFocused()

    // Open focused item into simulated detail screen
    await page.keyboard.press('Enter')
    const detailScreen = page.getByTestId('harness-detail-screen')
    await expect(detailScreen).toBeVisible()
    await expect(detailScreen).toContainText('实验记录本第 34 页凝胶原图')
    await expect(detailScreen).toContainText('activeResultId=img-page34-gel')

    const logAfterOpen = await readFindLog(page)
    expect(logAfterOpen.openedItems).toHaveLength(1)
    expect(logAfterOpen.openedItems[0]!.item.id).toBe('img-page34-gel')
    expect(logAfterOpen.openedItems[0]!.state.filters.unfiledOnly).toBe(true)
    expect(logAfterOpen.openedItems[0]!.state.activeResultId).toBe('img-page34-gel')

    // Return to FindView: filter chip, selected card, and focus MUST be preserved
    await page.getByTestId('harness-back-to-find').click()
    await expect(page.getByTestId('find-view')).toBeVisible()
    await expect(page.getByRole('button', { name: '未整理原件', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(
      page.getByTestId('find-active-chips').getByRole('button', {
        name: '移除筛选条件：未整理原件',
      }),
    ).toBeVisible()
    await expect(page.locator('[data-result-id="img-page34-gel"]')).toHaveAttribute(
      'data-selected',
      'true',
    )
    const restoredResultBtn = page.locator('[data-result-id="img-page34-gel"] > button')
    await expect(restoredResultBtn).toHaveAttribute('aria-current', 'true')
    await expect(restoredResultBtn).toBeFocused()
    await expectFocusNotOnBody(page)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('synchronously wipes dirty query, validation alert, mode, and results on findKey switch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountFindHarness(page, { findKey: 'account-a-space' })

    // Create validation error (over 512 code points) & switch selection on scope A
    const searchInput = page.getByLabel('关键词、实验编号或文件名')
    await searchInput.fill('x'.repeat(513))
    await page.getByRole('button', { name: '查找', exact: true }).click()
    await expect(page.getByTestId('find-query-error')).toBeVisible()
    await page.locator('[data-result-id="rec-e018"] > button').click()
    await expect(page.getByTestId('find-detail-preview')).toContainText('E-018')

    // Synchronously switch findKey to scope B
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g06Find?.setState({
        findKey: 'account-b-space',
        query: '',
        mode: 'smart',
        filters: {},
        items: [],
        page2Items: [],
        distinctRunCount: 0,
        nextCursor: null,
        scopeLabel: '账号 B 独立空间',
        error: null,
        selectedId: null,
        returnState: null,
      })
    })

    await expect(page.getByTestId('find-query-error')).toHaveCount(0)
    await expect(searchInput).toHaveValue('')
    await expect(page.getByTestId('find-view')).toHaveAttribute('data-find-mode', 'smart')
    await expect(page.getByTestId('find-empty-state')).toBeVisible()
    await expect(page.locator('[data-result-id="rec-e018"]')).toHaveCount(0)
    await expect(page.getByTestId('find-summary-bar')).toContainText('检索范围：账号 B 独立空间')
    await expect(page.getByTestId('find-distinct-run-count')).toHaveText('独立运行 0 次')

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G06 CalendarView AC07 cross-day return, origin jump, keyboard grid, chores-only day, undated tab & calendarKey isolation', () => {
  test('shows 2026-12-23 cross-day NMR return without inflating distinctRunCount, jumps to E-018 origin, navigates grid via ArrowLeft/ArrowRight, inspects chores-only day, and verifies undated tab semantics', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountCalendarHarness(page)

    // 1. Inspect 2026-12-23: cross-day NMR return linked to 2026-12-22 E-018 without inflating distinctRunCount
    await expect(page.getByTestId('calendar-view')).toHaveAttribute(
      'data-calendar-date',
      '2026-12-23',
    )
    await expect(page.getByTestId('selected-day-heading')).toHaveText('12 月 23 日 · 星期三')
    await expect(page.getByTestId('selected-day-summary')).toContainText(
      '4 条事项 / 1 次新实验 / 1 项待办 / 1 条跨日回传',
    )
    await expect(page.getByTestId('distinct-run-banner')).toContainText(
      '独立运行计数（按运行 ID 去重）：当日 1 次',
    )

    const nmrReturnCard = page.getByTestId('calendar-entry-ent-nmr-return-e018')
    await expect(nmrReturnCard).toBeVisible()
    await expect(nmrReturnCard).toHaveAttribute('data-cross-day', 'true')
    await expect(nmrReturnCard).toContainText('收到昨日 B 组的核磁数据')
    await expect(nmrReturnCard).toContainText('仅外部位置引用')
    await expect(page.getByTestId('cross-day-note-ent-nmr-return-e018')).toContainText(
      '关联 E-018，原实验日期仍为 2026-12-22（不增加运行次数）',
    )

    // 2. Click "打开原实验" callback and verify navigation to 2026-12-22 E-018
    await nmrReturnCard.getByRole('button', { name: '打开原实验 E-018' }).click()

    const logAfterOrigin = await readCalendarLog(page)
    expect(logAfterOrigin.openedOrigins).toHaveLength(1)
    expect(logAfterOrigin.openedOrigins[0]!.originRecordId).toBe('rec-e018')
    expect(logAfterOrigin.openedOrigins[0]!.originDate).toBe('2026-12-22')
    expect(logAfterOrigin.openedOrigins[0]!.returnState.selectedDate).toBe('2026-12-23')

    await expect(page.getByTestId('calendar-view')).toHaveAttribute(
      'data-calendar-date',
      '2026-12-22',
    )
    await expect(page.getByTestId('selected-day-heading')).toHaveText('12 月 22 日 · 星期二')
    await expect(page.getByTestId('distinct-run-banner')).toContainText('当日 3 次')
    await expect(page.getByTestId('calendar-entry-ent-e018')).toBeVisible()

    // 3. Navigate calendar grid using keyboard ArrowRight / ArrowLeft and select chores-only day 2026-12-24
    const day22Btn = page.locator('[role="grid"] button[data-date="2026-12-22"]')
    const day23Btn = page.locator('[role="grid"] button[data-date="2026-12-23"]')
    const day24Btn = page.locator('[role="grid"] button[data-date="2026-12-24"]')

    await day22Btn.focus()
    await expect(day22Btn).toBeFocused()

    await page.keyboard.press('ArrowRight')
    await expect(day23Btn).toBeFocused()

    await page.keyboard.press('ArrowRight')
    await expect(day24Btn).toBeFocused()

    await page.keyboard.press('ArrowLeft')
    await expect(day23Btn).toBeFocused()

    await page.keyboard.press('ArrowRight')
    await expect(day24Btn).toBeFocused()

    // Activate 2026-12-24 via keyboard Enter -> chores-only / file-append day (0 runs)
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('calendar-view')).toHaveAttribute(
      'data-calendar-date',
      '2026-12-24',
    )
    await expect(page.getByTestId('selected-day-heading')).toHaveText('12 月 24 日 · 星期四')
    await expect(page.getByTestId('distinct-run-banner')).toContainText('当日 0 次')
    await expect(page.getByTestId('chores-only-banner')).toBeVisible()
    await expect(page.getByTestId('chores-only-banner')).toContainText('当日无新增实验运行')
    await expect(page.getByTestId('calendar-entry-ent-file-append-1224')).toHaveAttribute(
      'data-cross-day',
      'true',
    )
    await expect(page.getByTestId('calendar-entry-ent-chore-1224')).toBeVisible()

    // 4. Switch to "日期待补" tab: unknown-date items never infer occurred date and show 录入时间 separately
    const undatedTab = page.getByRole('tab', { name: /日期待补/ })
    await expect(page.getByTestId('undated-count-badge')).toHaveText('2')
    await undatedTab.click()
    await expect(undatedTab).toHaveAttribute('aria-selected', 'true')

    const undatedPanel = page.getByTestId('undated-panel')
    await expect(undatedPanel).toBeVisible()
    await expect(undatedPanel).toContainText('发生日期未知（系统未根据录入或上传时间推断发生日）')

    const undatedCard1 = page.getByTestId('undated-entry-undated-hist-01')
    const undatedCard2 = page.getByTestId('undated-entry-undated-hist-02')
    await expect(undatedCard1).toBeVisible()
    await expect(undatedCard2).toBeVisible()

    await expect(undatedCard1).toContainText('发生日期待补（未推断发生日）')
    await expect(undatedCard1).toContainText('录入时间：2026-12-21 16:40:00 (+08:00)')
    await expect(undatedCard2).toContainText('发生日期待补（未推断发生日）')
    await expect(undatedCard2).toContainText('录入时间：2026-12-19 10:15:00 (+08:00)')

    // Open assign-date <dialog> and verify input is empty (never guessed from recordedAt), safe initial focus, Escape restores focus
    const assignBtn = undatedCard1.getByRole('button', {
      name: '补充发生日期 历史白板照片：pH 梯度筛选思路草图',
    })
    await assignBtn.click()
    const assignDialog = await expectDialogOpen(page, '补充发生日期：历史白板照片：pH 梯度筛选思路草图')
    await expect(assignDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await expect(assignDialog.getByLabel('实际发生日期（YYYY-MM-DD）')).toHaveValue('')
    await expect(assignDialog).toContainText('原录入时间：2026-12-21 16:40:00 (+08:00)')

    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(assignBtn).toBeFocused()

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('synchronously wipes open assign-date dialog, validation error, tab, topic filter, and date state on calendarKey switch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountCalendarHarness(page, { calendarKey: 'cal-scope-a' })

    // Switch to 日期待补, select topic filter, open assign-date Dialog, and trigger validation error
    await page.getByRole('tab', { name: /日期待补/ }).click()
    await page.getByLabel('课题筛选').selectOption('苹果酸筛选')
    await page
      .getByTestId('undated-entry-undated-hist-01')
      .getByRole('button', { name: '补充发生日期 历史白板照片：pH 梯度筛选思路草图' })
      .click()
    const assignDialog = await expectDialogOpen(page, '补充发生日期：历史白板照片：pH 梯度筛选思路草图')
    await assignDialog.getByRole('button', { name: '确认补录日期', exact: true }).click()
    await expect(assignDialog.getByRole('alert')).toContainText('请输入有效的公历日期')

    // Synchronously switch calendarKey to scope B
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g06Calendar?.setState({
        calendarKey: 'cal-scope-b',
        activeTab: 'daily',
        selectedMonth: '2026-11',
        selectedDate: '2026-11-10',
        todayDate: '2026-11-10',
        topicFilter: null,
        entriesByDate: {},
        undatedItems: [],
      })
    })

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByTestId('calendar-view')).toHaveAttribute(
      'data-calendar-date',
      '2026-11-10',
    )
    await expect(page.getByTestId('calendar-view')).toHaveAttribute(
      'data-calendar-month',
      '2026-11',
    )
    await expect(page.getByRole('tab', { name: '按日浏览' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await expect(page.getByTestId('undated-count-badge')).toHaveText('0')
    await expect(page.getByLabel('课题筛选')).toHaveValue('')
    await expect(page.getByTestId('daily-empty-state')).toBeVisible()
    await expect(page.getByTestId('daily-empty-state')).toContainText('11 月 10 日 暂无记录')

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('REQ-G06-01 #3: blocks stale undated assign-date when undatedItems clears or bumps version while preserving input, and succeeds after reopening on latest version', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountCalendarHarness(page, {
      calendarKey: 'cal-req-g06',
      activeTab: 'undated',
    })

    // 1) Open assign-date dialog for undated-hist-01 and enter date
    const undatedCard1 = page.getByTestId('undated-entry-undated-hist-01')
    await undatedCard1
      .getByRole('button', { name: '补充发生日期 历史白板照片：pH 梯度筛选思路草图' })
      .click()
    const assignDialog = await expectDialogOpen(
      page,
      '补充发生日期：历史白板照片：pH 梯度筛选思路草图',
    )
    const dateInput = assignDialog.getByLabel('实际发生日期（YYYY-MM-DD）')
    await dateInput.fill('2026-12-20')
    await expect(dateInput).toHaveValue('2026-12-20')

    // 2) Refresh undatedItems=[] via harness -> dialog stays open, input preserved, alert shown, confirm disabled
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g06Calendar?.setState({ undatedItems: [] })
    })
    await expect(assignDialog).toBeVisible()
    await expect(dateInput).toHaveValue('2026-12-20')
    await expect(assignDialog.getByRole('alert')).toContainText('已不在当前待补列表中')
    await expect(assignDialog.getByRole('button', { name: '确认补录日期', exact: true })).toBeDisabled()

    // Pressing Enter inside date input must NOT invoke onAssignDate
    await dateInput.focus()
    await page.keyboard.press('Enter')
    expect((await readCalendarLog(page)).assignedDates).toHaveLength(0)

    // Escape closes cleanly and focus restores to fallback without stranding on BODY
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expectFocusNotOnBody(page)

    // 3) Re-seed undated item at v1, open dialog, fill date, bump version to v2 -> blocked until reopened
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g06Calendar?.setState({
        undatedItems: [
          {
            entryId: 'undated-hist-01',
            recordId: 'rec-hist-01',
            version: 1,
            code: 'N-004',
            title: '历史白板照片：pH 梯度筛选思路草图',
            entryKind: 'note',
            topicLabel: '苹果酸筛选',
            occurred: { localDate: null, precision: 'unknown' },
            recordedAt: '2026-12-21T16:40:00+08:00',
            availability: 'managed',
          },
        ],
      })
    })
    await page
      .getByTestId('undated-entry-undated-hist-01')
      .getByRole('button', { name: '补充发生日期 历史白板照片：pH 梯度筛选思路草图' })
      .click()
    const v1Dialog = await expectDialogOpen(
      page,
      '补充发生日期：历史白板照片：pH 梯度筛选思路草图',
    )
    await v1Dialog.getByLabel('实际发生日期（YYYY-MM-DD）').fill('2026-12-20')

    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g06Calendar
      if (!handle) return
      const current = handle.getState().undatedItems
      handle.setState({
        undatedItems: current.map((item) => ({ ...item, version: 2 })),
      })
    })
    await expect(v1Dialog.getByRole('alert')).toContainText('版本已发生变化')
    await expect(v1Dialog.getByRole('button', { name: '确认补录日期', exact: true })).toBeDisabled()
    expect((await readCalendarLog(page)).assignedDates).toHaveLength(0)

    // Cancel, reopen on v2, fill date, and confirm -> succeeds!
    await v1Dialog.getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(0)

    await page
      .getByTestId('undated-entry-undated-hist-01')
      .getByRole('button', { name: '补充发生日期 历史白板照片：pH 梯度筛选思路草图' })
      .click()
    const v2Dialog = await expectDialogOpen(
      page,
      '补充发生日期：历史白板照片：pH 梯度筛选思路草图',
    )
    await v2Dialog.getByLabel('实际发生日期（YYYY-MM-DD）').fill('2026-12-20')
    await v2Dialog.getByRole('button', { name: '确认补录日期', exact: true }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(0)

    const calLog = await readCalendarLog(page)
    expect(calLog.assignedDates).toHaveLength(1)
    expect(calLog.assignedDates[0]!.isoDate).toBe('2026-12-20')
    expect(calLog.assignedDates[0]!.item.version).toBe(2)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G06 LibraryView AC08 multi-folder reference, non-destructive unlink/remove Dialogs, create folder, pinned/recent jump & libraryKey isolation', () => {
  test('verifies E-018 dual-folder reference, non-destructive unlink Dialog (Escape + confirm), remove folder Dialog listing affected members, create folder, and pinned/recent quick jumps', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountLibraryHarness(page)

    const root = page.locator('[data-library-identity]')
    const folderNav = page.getByRole('navigation', { name: '实验库目录树' })
    const sidebar = page.locator('aside[aria-label="目录、固定入口与最近位置"]')
    const pinnedCard = sidebar.locator('> div').filter({
      has: page.getByRole('heading', { level: 2, name: '固定入口', exact: true }),
    })
    const recentCard = sidebar.locator('> div').filter({
      has: page.getByRole('heading', { level: 2, name: '最近位置', exact: true }),
    })

    // 1. Inspect E-018 referenced in 2 folders (苹果酸筛选 + 本周复核), distinct runs = 3
    await expect(root).toContainText('全部记录 5 条')
    await expect(root).toContainText('独立运行 3 次')

    const e018Card = page.locator(`[data-record-id="${HARNESS_RECORD_IDS.e018}"]`)
    await expect(e018Card).toBeVisible()
    await expect(e018Card).toContainText('课题 · 苹果酸筛选')
    await expect(e018Card).toContainText('普通文件夹 · 本周复核')
    await expect(e018Card).toContainText('多目录引用 ×2')

    // 2. Open "本周复核" folder and click "移出目录" on E-018
    await folderNav.getByRole('button', { name: /^本周复核/ }).click()
    await expect(page.getByRole('heading', { level: 2, name: '普通文件夹：本周复核' })).toBeVisible()

    const unlinkTrigger = page.getByRole('button', {
      name: '移出目录：E-018 · 苹果酸 pH 2.5 电解（B 组）（本周复核）',
    })
    await unlinkTrigger.click()

    const unlinkDialog = await expectDialogOpen(page, '确认移出目录（不会删除记录）')
    await expect(unlinkDialog).toContainText('不会删除记录')
    await expect(unlinkDialog).toContainText('不会删除原始记录或实验原件')
    await expect(unlinkDialog).toContainText('苹果酸筛选')
    await expect(unlinkDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()

    // Escape cancels and restores focus to trigger button without issuing command
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(unlinkTrigger).toBeFocused()
    expect((await readLibraryLog(page)).commands).toHaveLength(0)

    // Reopen and confirm unlink
    await unlinkTrigger.click()
    const reopenedUnlinkDialog = await expectDialogOpen(page, '确认移出目录（不会删除记录）')
    await reopenedUnlinkDialog.getByRole('button', { name: '确认移出目录', exact: true }).click()

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(e018Card).toHaveCount(0)

    const logAfterUnlink = await readLibraryLog(page)
    expect(logAfterUnlink.commands).toEqual([
      {
        action: 'unlink',
        id: HARNESS_FOLDER_IDS.weeklyFolder,
        baseVersion: 1,
        recordIds: [HARNESS_RECORD_IDS.e018],
      },
    ])

    // Switch back to "全部记录": E-018 stays intact with remaining folder "苹果酸筛选"
    await folderNav.getByRole('button', { name: /^全部记录/ }).click()
    await expect(page.getByRole('heading', { level: 2, name: '全部记录', exact: true })).toBeVisible()
    await expect(root).toContainText('全部记录 5 条')
    await expect(root).toContainText('独立运行 3 次')
    await expect(e018Card).toBeVisible()
    await expect(e018Card).toContainText('课题 · 苹果酸筛选')
    await expect(e018Card).not.toContainText('普通文件夹 · 本周复核')
    await expect(e018Card).not.toContainText('多目录引用 ×2')

    // 3. Test "删除目录" <dialog open> listing affected members before confirm
    await folderNav.getByRole('button', { name: /^电解系列 A/ }).click()
    await expect(page.getByRole('heading', { level: 2, name: '系列：电解系列 A' })).toBeVisible()

    const removeFolderTrigger = page.getByRole('button', { name: '删除目录：电解系列 A' })
    await removeFolderTrigger.click()

    const removeDialog = await expectDialogOpen(page, '确认删除目录（记录仍保留在库中）')
    await expect(removeDialog).toContainText('受影响的成员记录（共 2 条，将解除本目录引用）')
    await expect(removeDialog).toContainText('E-017 · 苹果酸 pH 1.5 电解对照（A 组）')
    await expect(removeDialog).toContainText('E-019 · 苹果酸 pH 4.2 电解（C 组）')
    await expect(removeDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()

    // Escape cancels & restores focus
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(removeFolderTrigger).toBeFocused()

    // Reopen & confirm removal -> falls back to 全部记录, affected records remain intact, focus never strands on body
    await removeFolderTrigger.click()
    const reopenedRemoveDialog = await expectDialogOpen(page, '确认删除目录（记录仍保留在库中）')
    await reopenedRemoveDialog.getByRole('button', { name: '确认删除目录', exact: true }).click()

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expectFocusNotOnBody(page)
    await expect(page.getByRole('heading', { level: 2, name: '全部记录', exact: true })).toBeVisible()
    await expect(folderNav.getByRole('button', { name: /^电解系列 A/ })).toHaveCount(0)
    await expect(page.locator(`[data-record-id="${HARNESS_RECORD_IDS.e017}"]`)).toBeVisible()
    await expect(page.locator(`[data-record-id="${HARNESS_RECORD_IDS.e019}"]`)).toBeVisible()
    await expect(root).toContainText('全部记录 5 条')
    await expect(root).toContainText('独立运行 3 次')

    // 4. Test "新建目录"
    await page.getByRole('button', { name: '新建目录', exact: true }).click()
    await page.getByLabel('目录类型').selectOption('series')
    await page.getByLabel('目录名称').fill('高通量电催化系列')
    await page.getByRole('button', { name: '创建目录', exact: true }).click()

    await expect(folderNav.getByRole('button', { name: /^高通量电催化系列/ })).toBeVisible()

    // 5. Test pinned & recent quick jumps
    await pinnedCard.getByRole('button', { name: /苹果酸 pH 2\.5 筛选/ }).click()
    await pinnedCard.getByRole('button', { name: /苹果酸筛选/ }).click()
    await expect(page.getByRole('heading', { level: 2, name: '课题：苹果酸筛选' })).toBeVisible()

    await recentCard.getByRole('button', { name: /E-018 · 苹果酸 pH 2\.5 电解（B 组）/ }).click()

    const finalLog = await readLibraryLog(page)
    expect(finalLog.commands.map((cmd) => cmd.action)).toEqual(['unlink', 'remove', 'create'])
    expect(finalLog.commands[1]).toEqual({
      action: 'remove',
      id: HARNESS_FOLDER_IDS.electrolysisSeries,
      baseVersion: 3,
      recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e019],
    })
    expect(finalLog.commands[2]).toEqual({
      action: 'create',
      kind: 'series',
      label: '高通量电催化系列',
    })
    expect(finalLog.openedPinnedViews).toHaveLength(1)
    expect(finalLog.openedPinnedViews[0]!.viewId).toBe('view-malic-ph25')
    expect(finalLog.openedRecent).toHaveLength(1)
    expect(finalLog.openedRecent[0]!.item.id).toBe(HARNESS_RECORD_IDS.e018)
    expect(finalLog.openedRecent[0]!.item.kind).toBe('record')

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('synchronously wipes create-folder draft, search filter, and open unlink Dialog on libraryKey switch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountLibraryHarness(page, { libraryKey: 'lib-scope-a' })

    const folderNav = page.getByRole('navigation', { name: '实验库目录树' })

    // Select folder, fill filter, open create-folder draft, and open unlink Dialog
    await folderNav.getByRole('button', { name: /^本周复核/ }).click()
    await page.getByLabel('目录内筛选').fill('E-018')
    await page.getByRole('button', { name: '新建目录', exact: true }).click()
    await page.getByLabel('目录名称').fill('旧空间未提交目录草稿')
    await page
      .getByRole('button', {
        name: '移出目录：E-018 · 苹果酸 pH 2.5 电解（B 组）（本周复核）',
      })
      .click()
    await expectDialogOpen(page, '确认移出目录（不会删除记录）')

    // Synchronously switch libraryKey to scope B
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g06Library?.setState({
        libraryKey: 'lib-scope-b',
        folders: [],
        records: [],
        recentLocations: [],
        pinnedViews: [],
      })
    })

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByLabel('目录名称')).toHaveCount(0)
    await expect(page.getByLabel('目录内筛选')).toHaveValue('')
    await expect(page.locator('[data-library-identity]')).toHaveAttribute(
      'data-library-identity',
      /lib-scope-b/,
    )
    await expect(page.getByRole('heading', { level: 2, name: '全部记录', exact: true })).toBeVisible()
    await expect(page.locator('[data-library-identity]')).toContainText('全部记录 0 条')
    await expect(page.locator('[data-library-identity]')).toContainText('独立运行 0 次')
    await expect(page.locator('[data-library-identity]')).toContainText('实验库中暂时还没有记录')

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('REQ-G06-01 #1 & #2: blocks stale link fallback, blocks stale unlink baseline/membership, rejects mismatched remove receipt, and allows intentional re-selection', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountLibraryHarness(page, { libraryKey: 'lib-req-g06' })

    const folderNav = page.getByRole('navigation', { name: '实验库目录树' })

    // 1) Link E-018 to 「待定量」, then delete 「待定量」 before confirming -> MUST NOT fall back to 「电解系列 A」
    await page.getByRole('button', { name: /添加到目录：E-018/ }).click()
    const linkDialog = await expectDialogOpen(page, '添加到其他目录')
    const targetSelect = linkDialog.getByLabel('选择目标目录')
    await targetSelect.selectOption(HARNESS_FOLDER_IDS.pendingQuantTag)
    await expect(targetSelect).toHaveValue(HARNESS_FOLDER_IDS.pendingQuantTag)

    await page.evaluate((removedId) => {
      const handle = (window as HarnessWindow).__g06Library
      if (!handle) return
      handle.setState({
        folders: handle.getState().folders.filter((f) => f.id !== removedId),
      })
    }, HARNESS_FOLDER_IDS.pendingQuantTag)

    await expect(linkDialog).toBeVisible()
    await expect(targetSelect).not.toHaveValue(HARNESS_FOLDER_IDS.electrolysisSeries)
    await expect(linkDialog.getByRole('alert')).toContainText('待定量')
    await expect(linkDialog.getByRole('button', { name: '确认添加到目录', exact: true })).toBeDisabled()
    expect((await readLibraryLog(page)).commands).toHaveLength(0)

    // Explicitly re-selecting 「电解系列 A」 unlocks confirm and links intentionally
    await targetSelect.selectOption(HARNESS_FOLDER_IDS.electrolysisSeries)
    await expect(linkDialog.getByRole('alert')).toHaveCount(0)
    await linkDialog.getByRole('button', { name: '确认添加到目录', exact: true }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(0)

    const logAfterLink = await readLibraryLog(page)
    expect(logAfterLink.commands).toEqual([
      {
        action: 'link',
        id: HARNESS_FOLDER_IDS.electrolysisSeries,
        baseVersion: 3,
        recordIds: [HARNESS_RECORD_IDS.e018],
      },
    ])

    // 2) In 「苹果酸筛选」, open unlink E-018, refresh folder version & drop E-018 -> blocked, 0 unlink emitted
    await folderNav.getByRole('button', { name: /^苹果酸筛选/ }).click()
    await page
      .getByRole('button', { name: '移出目录：E-018 · 苹果酸 pH 2.5 电解（B 组）（苹果酸筛选）' })
      .click()
    const unlinkDialog = await expectDialogOpen(page, '确认移出目录（不会删除记录）')

    await page.evaluate(
      ({ malicId, e018Id }) => {
        const handle = (window as HarnessWindow).__g06Library
        if (!handle) return
        handle.setState({
          folders: handle.getState().folders.map((f) =>
            f.id === malicId
              ? { ...f, version: f.version + 1, recordIds: f.recordIds.filter((id) => id !== e018Id) }
              : f,
          ),
        })
      },
      { malicId: HARNESS_FOLDER_IDS.malicProject, e018Id: HARNESS_RECORD_IDS.e018 },
    )

    await expect(unlinkDialog).toBeVisible()
    await expect(unlinkDialog.getByRole('alert')).toContainText('已不在目录')
    await expect(unlinkDialog.getByRole('button', { name: '确认移出目录', exact: true })).toBeDisabled()
    expect((await readLibraryLog(page)).commands).toHaveLength(1)

    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expectFocusNotOnBody(page)

    // 3) Delete 「苹果酸筛选」 when onRemoveFolder returns another unremoved folder (「本周复核」) -> rejected, no false success
    await page.getByRole('button', { name: '删除目录：苹果酸筛选' }).click()
    const removeDialog = await expectDialogOpen(page, '确认删除目录（记录仍保留在库中）')

    await page.evaluate((weeklyId) => {
      const handle = (window as HarnessWindow).__g06Library
      if (!handle) return
      const otherUnremoved = handle.getState().folders.find((f) => f.id === weeklyId)
      handle.setState({
        simulateNextMutationResult: { hasValue: true, value: otherUnremoved },
      })
    }, HARNESS_FOLDER_IDS.weeklyFolder)

    await removeDialog.getByRole('button', { name: '确认删除目录', exact: true }).click()
    await expect(removeDialog).toBeVisible()
    await expect(removeDialog.getByRole('alert')).toContainText('与预期目标、版本或状态不一致')
    await expect(
      page.getByRole('heading', { level: 2, name: '课题：苹果酸筛选', includeHidden: true }),
    ).toBeVisible()
    await expect(page.locator('[role="status"]')).not.toContainText('已删除目录')

    // Confirming again with real mutation succeeds cleanly
    await removeDialog.getByRole('button', { name: '确认删除目录', exact: true }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByRole('heading', { level: 2, name: '全部记录', exact: true })).toBeVisible()
    await expect(page.locator('[role="status"]')).toContainText('已删除目录「苹果酸筛选」')

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('REQ-G06-02 #1, #2 & #3: rejects create returning existing folder ID, blocks in-place command mutation on remove, and live-updates other-folder membership in remove dialog', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountLibraryHarness(page, { libraryKey: 'lib-req-g06-02' })

    const folderNav = page.getByRole('navigation', { name: '实验库目录树' })

    // 1) Create 「实验袋」 when callback returns existing malicProject ID -> rejected, form & text retained
    await page.evaluate((existingId) => {
      const handle = (window as HarnessWindow).__g06Library
      if (!handle) return
      handle.setState({
        simulateNextMutationResult: {
          hasValue: true,
          value: {
            id: existingId,
            kind: 'folder',
            label: '实验袋',
            version: 1,
            recordIds: [],
            removed: false,
          },
        },
      })
    }, HARNESS_FOLDER_IDS.malicProject)

    await page.getByRole('button', { name: '新建目录', exact: true }).click()
    await page.getByLabel('目录名称').fill('实验袋')
    await page.getByRole('button', { name: '创建目录', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('与预期目标、版本或状态不一致')
    await expect(page.getByLabel('目录名称')).toHaveValue('实验袋')
    await expect(page.locator('[role="status"]')).not.toContainText('已创建')

    // Legitimate brand-new ID (harness also echoes new folder into folders before resolving) succeeds cleanly
    await page.getByRole('button', { name: '创建目录', exact: true }).click()
    await expect(page.getByLabel('目录名称')).toHaveCount(0)
    await expect(page.locator('[role="status"]')).toContainText('已创建普通文件夹「实验袋」')

    // 2) Delete 「苹果酸筛选」 when callback mutates cmd.id -> weeklyFolder in place -> rejected
    await folderNav.getByRole('button', { name: /^苹果酸筛选/ }).click()
    await page.getByRole('button', { name: '删除目录：苹果酸筛选' }).click()
    const removeDialog = await expectDialogOpen(page, '确认删除目录（记录仍保留在库中）')

    // Verify E-018 initially displays 仍在其他 1 个目录中
    const e018AffectedItem = removeDialog.locator('li', { hasText: 'E-018' })
    await expect(e018AffectedItem).toContainText('仍在其他 1 个目录中')

    await page.evaluate((weeklyId) => {
      const handle = (window as HarnessWindow).__g06Library
      if (!handle) return
      handle.setState({
        simulateNextCommandTamper: {
          mutateFields: { id: weeklyId },
          replaceRecordIds: [],
          returnValue: {
            id: weeklyId,
            kind: 'project',
            label: '苹果酸筛选',
            version: 3,
            recordIds: [],
            removed: true,
          },
        },
      })
    }, HARNESS_FOLDER_IDS.weeklyFolder)

    await removeDialog.getByRole('button', { name: '确认删除目录', exact: true }).click()
    await expect(removeDialog).toBeVisible()
    await expect(removeDialog.getByRole('alert')).toContainText('与预期目标、版本或状态不一致')
    await expect(page.locator('[role="status"]')).not.toContainText('已删除目录')

    // 3) While remove dialog stays open, 「本周复核」 removes E-018 -> badge updates truthfully to 保留在全部记录 & confirm succeeds non-destructively
    await page.evaluate(
      ({ weeklyId, n004Id }) => {
        const handle = (window as HarnessWindow).__g06Library
        if (!handle) return
        handle.setState({
          folders: handle.getState().folders.map((f) =>
            f.id === weeklyId ? { ...f, version: f.version + 1, recordIds: [n004Id] } : f,
          ),
        })
      },
      { weeklyId: HARNESS_FOLDER_IDS.weeklyFolder, n004Id: HARNESS_RECORD_IDS.n004 },
    )

    await expect(e018AffectedItem).toContainText('保留在全部记录')
    await expect(removeDialog.getByTestId('remove-other-folders-updated-note')).toBeVisible()
    await removeDialog.getByRole('button', { name: '确认删除目录', exact: true }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.locator('[role="status"]')).toContainText('已删除目录「苹果酸筛选」')
    await expect(
      page.getByRole('button', { name: '打开详情：E-018 · 苹果酸 pH 2.5 电解（B 组）', exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole('heading', { name: '苹果酸 pH 2.5 电解（B 组）', exact: true }),
    ).toBeVisible()

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})
