import { expect, test, type Page } from '@playwright/test'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

const MOBILE_NAV_LABELS = ['工作台', '实验库', '添加', '查找', '更多'] as const

const PRIMARY_NAV_LABELS = [
  '工作台',
  '每日记录',
  '实验库',
  '工作流',
  '样品与文件',
  '待整理',
] as const

const CAPTURE_ACTIONS = [
  { id: 'camera', label: '拍照或选图' },
  { id: 'paste', label: '粘贴资料' },
  { id: 'manual', label: '手动记录' },
  { id: 'file', label: '导入文件' },
] as const

const ALL_SAVE_STATES = [
  { state: 'unsaved', label: '未保存' },
  { state: 'local', label: '仅本机' },
  { state: 'syncing', label: '同步中' },
  { state: 'partial', label: '附件待传 1 项' },
  { state: 'synced', label: '已同步' },
  { state: 'failed', label: '失败' },
  { state: 'conflict', label: '版本冲突' },
] as const

async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(width)
}

async function expectMainScrollClearsBottomNav(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' })
  })

  const clearance = await page.evaluate(() => {
    const bottomNav = document.querySelector('nav[aria-label="移动端主导航"]')
    const mainInner = document.querySelector('main > div')
    if (!bottomNav || !mainInner) return null

    const bottomNavTop = bottomNav.getBoundingClientRect().top
    const mainInnerBottom = mainInner.getBoundingClientRect().bottom
    const lastChild = mainInner.lastElementChild
    const lastChildBottom = lastChild
      ? lastChild.getBoundingClientRect().bottom
      : mainInnerBottom

    return { bottomNavTop, mainInnerBottom, lastChildBottom }
  })

  expect(clearance).not.toBeNull()
  if (!clearance) throw new Error('Expected mobile bottom navigation and main content wrapper')

  expect(clearance.mainInnerBottom).toBeLessThanOrEqual(clearance.bottomNavTop)
  expect(clearance.lastChildBottom).toBeLessThanOrEqual(clearance.bottomNavTop)
}

test.describe('G01 default empty workbench across 4 responsive widths', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`renders honest empty workbench cleanly at ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await page.goto('/')

      const mains = page.getByRole('main')
      await expect(mains).toHaveCount(1)
      await expect(mains).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)

      await expect(page.getByText('暂无最近打开记录')).toBeVisible()
      await expect(page.getByText('空间里还没有记录')).toHaveCount(0)
      await expect(page.locator('[data-preview-banner="true"]')).toHaveCount(0)

      const saveStatuses = page.locator('[data-save-state]')
      await expect(saveStatuses).toHaveCount(1)
      await expect(saveStatuses).toHaveAttribute('data-save-state', 'unsaved')
      await expect(saveStatuses).toContainText('未保存')
      await expect(page.locator('[data-save-state="synced"]')).toHaveCount(0)
      await expect(page.getByText('已同步', { exact: true })).toHaveCount(0)

      const sidebar = page.locator('aside[aria-label="侧栏导航"]')
      const bottomNav = page.getByRole('navigation', { name: '移动端主导航' })

      if (viewport.width < 768) {
        await expect(sidebar).toBeHidden()
        await expect(bottomNav).toBeVisible()
        await expect(bottomNav.getByRole('button')).toHaveCount(MOBILE_NAV_LABELS.length)

        for (const label of MOBILE_NAV_LABELS) {
          const tabButton = bottomNav.getByRole('button', { name: label, exact: true })
          await expect(tabButton).toBeVisible()
          const box = await tabButton.boundingBox()
          expect(box).not.toBeNull()
          if (!box) throw new Error(`Missing bounding box for mobile tab "${label}"`)
          expect(box.height).toBeGreaterThanOrEqual(44)
        }

        await expectMainScrollClearsBottomNav(page)
      } else if (viewport.width === 768) {
        await expect(bottomNav).toBeHidden()
        await expect(sidebar).toBeVisible()
        await expect(sidebar).toHaveAttribute('data-collapsed', 'true')

        const expandButton = sidebar.getByRole('button', { name: '展开侧栏导航', exact: true })
        await expect(expandButton).toHaveAttribute('aria-expanded', 'false')
        await expandButton.click()

        await expect(sidebar).toHaveAttribute('data-collapsed', 'false')
        const collapseButton = sidebar.getByRole('button', { name: '收起侧栏导航', exact: true })
        await expect(collapseButton).toHaveAttribute('aria-expanded', 'true')
        await expectNoHorizontalOverflow(page, viewport.width)

        await collapseButton.click()
        await expect(sidebar).toHaveAttribute('data-collapsed', 'true')
        await expect(expandButton).toHaveAttribute('aria-expanded', 'false')
        await expectNoHorizontalOverflow(page, viewport.width)
      } else {
        await expect(bottomNav).toBeHidden()
        await expect(sidebar).toBeVisible()
        await expect(sidebar).toHaveAttribute('data-collapsed', 'false')

        const primaryNav = sidebar.getByRole('navigation', { name: '主导航' })
        await expect(primaryNav.getByRole('button')).toHaveCount(PRIMARY_NAV_LABELS.length)
        for (const label of PRIMARY_NAV_LABELS) {
          await expect(primaryNav.getByRole('button', { name: label, exact: true })).toBeVisible()
        }

        const collapseButton = sidebar.getByRole('button', { name: '收起侧栏导航', exact: true })
        await expect(collapseButton).toHaveAttribute('aria-expanded', 'true')
        await collapseButton.click()

        await expect(sidebar).toHaveAttribute('data-collapsed', 'true')
        const expandButton = sidebar.getByRole('button', { name: '展开侧栏导航', exact: true })
        await expect(expandButton).toHaveAttribute('aria-expanded', 'false')
        await expectNoHorizontalOverflow(page, viewport.width)

        await expandButton.click()
        await expect(sidebar).toHaveAttribute('data-collapsed', 'false')
        await expect(collapseButton).toHaveAttribute('aria-expanded', 'true')
        await expectNoHorizontalOverflow(page, viewport.width)
      }
    })
  }
})

test.describe('G01 capture entries, dialog cancellation, and focus restoration', () => {
  for (const viewport of [
    { name: 'desktop', width: 1366, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ] as const) {
    test(`all 4 capture entries open honest dialog and restore focus on ${viewport.name} (${viewport.width}px)`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.goto('/')

      const dialog = page.locator('dialog')

      for (const action of CAPTURE_ACTIONS) {
        const trigger = page.locator(`button[data-capture-action="${action.id}"]`)
        await expect(trigger).toBeVisible()
        await expect(trigger).toContainText(action.label)

        // Close via explicit cancel button and verify strict focus restoration.
        await trigger.click()
        await expect(dialog).toBeVisible()
        await expect(dialog).toHaveAttribute('open', '')
        await expect(dialog.getByRole('heading', { level: 2 })).toContainText(action.label)
        await expect(dialog).toContainText('暂未接入')
        await expect(page.locator('[data-save-state="unsaved"]')).toHaveCount(1)

        await dialog.getByRole('button', { name: '取消并返回', exact: true }).click()
        await expect(dialog).toBeHidden()
        await expect(trigger).toBeFocused()
        const restoredAfterClick = await page.evaluate(
          () => document.activeElement?.getAttribute('data-capture-action') ?? null,
        )
        expect(restoredAfterClick).toBe(action.id)

        // Close via Escape key and verify strict focus restoration.
        await trigger.click()
        await expect(dialog).toBeVisible()
        await expect(dialog).toContainText('暂未接入')

        await page.keyboard.press('Escape')
        await expect(dialog).toBeHidden()
        await expect(trigger).toBeFocused()
        const restoredAfterEscape = await page.evaluate(
          () => document.activeElement?.getAttribute('data-capture-action') ?? null,
        )
        expect(restoredAfterEscape).toBe(action.id)
      }
    })
  }

  test('supports Windows keyboard Tab -> Enter -> dialog focus -> Escape restoration', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')

    let reachedAction: string | null = null
    for (let step = 0; step < 35; step += 1) {
      await page.keyboard.press('Tab')
      reachedAction = await page.evaluate(
        () => document.activeElement?.getAttribute('data-capture-action') ?? null,
      )
      if (reachedAction !== null) break
    }

    expect(reachedAction).toBe('camera')
    const trigger = page.locator(`button[data-capture-action="${reachedAction}"]`)
    await expect(trigger).toBeFocused()

    await page.keyboard.press('Enter')

    const dialog = page.locator('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('暂未接入')

    const focusInsideDialog = await page.evaluate(() => {
      const openDialog = document.querySelector('dialog[open]')
      return Boolean(
        openDialog && document.activeElement && openDialog.contains(document.activeElement),
      )
    })
    expect(focusInsideDialog).toBe(true)

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(trigger).toBeFocused()

    const restoredAction = await page.evaluate(
      () => document.activeElement?.getAttribute('data-capture-action') ?? null,
    )
    expect(restoredAction).toBe(reachedAction)
  })

  test('REQ-G01-02: hands focus to visible operable control when invoker hides across desktop <-> mobile resize', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')
    const dialog = page.locator('dialog')

    // Run both directions twice to ensure zero flakiness after native Escape close + 400ms settle
    for (let round = 0; round < 2; round += 1) {
      await page.setViewportSize({ width: 1366, height: 900 })
      await page.getByRole('button', { name: '新建记录', exact: true }).click()
      await expect(dialog).toBeVisible()

      await page.setViewportSize({ width: 390, height: 844 })
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await page.waitForTimeout(400)

      const mobileActive = await page.evaluate(() => {
        const el = document.activeElement
        return el
          ? {
              tag: el.tagName,
              text: el.textContent?.trim() ?? '',
              visible: el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
            }
          : null
      })
      expect(mobileActive?.tag).toBe('BUTTON')
      expect(mobileActive?.text).toBe('添加')
      expect(mobileActive?.visible).toBe(true)

      // Reverse direction: 390x844 mobile 添加 -> expand to 1366x900 -> Escape -> focus desktop 新建记录
      const mobileAddBtn = page
        .getByRole('navigation', { name: '移动端主导航' })
        .getByRole('button', { name: '添加', exact: true })
      await mobileAddBtn.click()
      await expect(dialog).toBeVisible()

      await page.setViewportSize({ width: 1366, height: 900 })
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await page.waitForTimeout(400)

      const desktopActive = await page.evaluate(() => {
        const el = document.activeElement
        return el
          ? {
              tag: el.tagName,
              text: el.textContent?.trim() ?? '',
              visible: el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
            }
          : null
      })
      expect(desktopActive?.tag).toBe('BUTTON')
      expect(desktopActive?.text).toBe('新建记录')
      expect(desktopActive?.visible).toBe(true)
    }
  })
})

test.describe('G01 global search and back navigation', () => {
  test('retains search query with honest status notice and navigates back from 实验库 on desktop', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')

    const query = '苹果酸 pH 2.5'
    const searchForm = page.getByRole('search')
    const searchInput = searchForm.getByRole('searchbox', { name: '全局查找' })

    await searchInput.fill(query)
    await searchInput.press('Enter')

    await expect(searchInput).toHaveValue(query)
    const searchNotice = page.getByRole('status').filter({ hasText: query })
    await expect(searchNotice).toBeVisible()
    await expect(searchNotice).toContainText('尚未接入查询服务')

    // Re-submit via the 查找 button and verify query stays intact.
    await searchForm.getByRole('button', { name: '查找', exact: true }).click()
    await expect(searchInput).toHaveValue(query)
    await expect(searchNotice).toBeVisible()

    // Navigate to 实验库 via primary nav, then return via topbar 返回.
    await page
      .getByRole('navigation', { name: '主导航' })
      .getByRole('button', { name: '实验库', exact: true })
      .click()

    const heading = page.getByRole('heading', { level: 1 })
    await expect(heading).toHaveText('实验库')

    const backButton = page.getByRole('button', { name: '返回', exact: true })
    await expect(backButton).toBeVisible()
    await backButton.click()

    await expect(heading).toHaveText('工作台')
    await expect(page.locator('button[data-capture-action="camera"]')).toBeVisible()

    // REQ-G01-01 probe: 实验库 -> 工作流 -> 返回工作台 must land directly on 工作台 (not 实验库)
    const primaryNav = page.getByRole('navigation', { name: '主导航' })
    await primaryNav.getByRole('button', { name: '实验库', exact: true }).click()
    await primaryNav.getByRole('button', { name: '工作流', exact: true }).click()
    await expect(heading).toHaveText('工作流')
    await page.getByRole('button', { name: '返回上一页', exact: true }).click()
    await expect(heading).toHaveText('实验库')
    await primaryNav.getByRole('button', { name: '工作流', exact: true }).click()
    await page.getByRole('button', { name: '返回工作台', exact: true }).click()
    await expect(heading).toHaveText('工作台')
    await expect(page.getByRole('button', { name: '返回', exact: true })).toHaveCount(0)
  })

  test('navigates via mobile bottom nav 更多 -> 每日记录 and returns to 工作台 at 390px', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')

    const bottomNav = page.getByRole('navigation', { name: '移动端主导航' })
    await bottomNav.getByRole('button', { name: '更多', exact: true }).click()

    const dialog = page.locator('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('heading', { level: 2 })).toHaveText('更多入口')

    await dialog.getByRole('button', { name: /每日记录/ }).click()
    await expect(dialog).toBeHidden()

    const heading = page.getByRole('heading', { level: 1 })
    await expect(heading).toHaveText('每日记录')

    const backButton = page.getByRole('button', { name: '返回', exact: true })
    await expect(backButton).toBeVisible()
    await backButton.click()

    await expect(heading).toHaveText('工作台')
    await expect(page.locator('button[data-capture-action="camera"]')).toBeVisible()
  })
})

test.describe('G01 synthetic dev preview (/?preview=sample)', () => {
  for (const viewport of [
    { name: 'mobile', width: 360, height: 640 },
    { name: 'desktop', width: 1366, height: 900 },
  ] as const) {
    test(`displays synthetic banner, populated layout, all 7 save states, and honest event actions at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.goto('/?preview=sample')

      const banner = page.locator('[data-preview-banner="true"]')
      await expect(banner).toBeVisible()
      await expect(banner).toContainText('合成样例')
      await expect(banner).toContainText('不含真实科研数据')

      // Populated preview replaces the empty state with recent + pending cards.
      await expect(page.getByText('暂无最近打开记录')).toHaveCount(0)
      const recentSection = page.getByRole('region', { name: '最近打开' })
      const pendingSection = page.getByRole('region', { name: '需要判断' })
      await expect(recentSection).toBeVisible()
      await expect(pendingSection).toBeVisible()
      await expect(recentSection.getByRole('listitem')).toHaveCount(3)
      await expect(pendingSection.getByRole('listitem')).toHaveCount(2)

      const recentBox = await recentSection.boundingBox()
      const pendingBox = await pendingSection.boundingBox()
      expect(recentBox).not.toBeNull()
      expect(pendingBox).not.toBeNull()
      if (!recentBox || !pendingBox) {
        throw new Error('Expected bounding boxes for populated workbench cards')
      }

      if (viewport.width === 1366) {
        expect(pendingBox.x).toBeGreaterThan(recentBox.x)
        await expect(page.locator('aside[aria-label="侧栏导航"]')).toContainText('固定视图')
      } else {
        expect(pendingBox.y).toBeGreaterThanOrEqual(recentBox.y + recentBox.height)
      }

      // All 7 SaveState variants render with exact text labels and visible SVG icons.
      const gallery = page.getByRole('region', { name: '保存状态七态预览（仅开发样例）' })
      await expect(gallery).toBeVisible()

      for (const item of ALL_SAVE_STATES) {
        const statusRow = gallery.locator(`[data-save-state="${item.state}"]`)
        await expect(statusRow).toHaveCount(1)
        await expect(statusRow).toBeVisible()
        await expect(statusRow).toContainText(item.label)
        await expect(statusRow.locator('svg')).toHaveCount(1)
        await expect(statusRow.locator('svg')).toBeVisible()
      }

      // Partial upload status must never falsely claim 已同步.
      const partialStatus = gallery.locator('[data-save-state="partial"]')
      await expect(partialStatus).toContainText('附件待传 1 项')
      await expect(partialStatus).not.toContainText('已同步')

      // Retry and conflict actions dispatch honest event feedback.
      const eventBanner = gallery.locator('p[role="status"]')

      await gallery
        .locator('[data-save-state="failed"]')
        .getByRole('button', { name: '重试', exact: true })
        .click()
      await expect(eventBanner).toBeVisible()
      await expect(eventBanner).toContainText('已派发重试事件')

      await gallery
        .locator('[data-save-state="conflict"]')
        .getByRole('button', { name: '查看差异', exact: true })
        .click()
      await expect(eventBanner).toBeVisible()
      await expect(eventBanner).toContainText('已派发查看差异事件')

      await expectNoHorizontalOverflow(page, viewport.width)

      if (viewport.width === 360) {
        await expectMainScrollClearsBottomNav(page)
      }
    })
  }

  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`maintains zero horizontal overflow in /?preview=sample at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      await page.goto('/?preview=sample')

      await expect(page.locator('[data-preview-banner="true"]')).toBeVisible()
      await expect(
        page.getByRole('region', { name: '保存状态七态预览（仅开发样例）' }),
      ).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
    })
  }
})
