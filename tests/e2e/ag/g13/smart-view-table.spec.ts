import { expect, test, type Locator, type Page } from '@playwright/test'
import type * as FindHarnessModule from '../../../../web/src/views/find/harness.ts'
import type * as LibraryHarnessModule from '../../../../web/src/views/library/harness.ts'

type FindHarnessApi = typeof FindHarnessModule
type FindHarnessHandle = ReturnType<FindHarnessApi['mountFindViewHarness']>
type LibraryHarnessApi = typeof LibraryHarnessModule
type LibraryHarnessHandle = ReturnType<LibraryHarnessApi['mountLibraryViewHarness']>

type G13Window = Window & {
  __g13Find?: FindHarnessHandle | undefined
  __g13Library?: LibraryHarnessHandle | undefined
}

const FIND_HARNESS_PATH = '/src/views/find/harness.ts'
const LIBRARY_HARNESS_PATH = '/src/views/library/harness.ts'

const VIEWPORTS = [
  { width: 360, height: 640, narrow: true },
  { width: 390, height: 844, narrow: true },
  { width: 768, height: 900, narrow: false },
  { width: 1366, height: 900, narrow: false },
] as const

const HARNESS_FOLDER_IDS = {
  malicProject: '11111111-1111-4111-8111-111111111101',
} as const

const HARNESS_RECORD_IDS = {
  e017: '22222222-2222-4222-8222-222222222201',
  e018: '22222222-2222-4222-8222-222222222202',
  e019: '22222222-2222-4222-8222-222222222203',
} as const

const HARNESS_SMART_VIEW_IDS = {
  malicPh25: 'sv-malic-ph25',
  malicSeriesAll: 'sv-malic-series-all',
} as const

const CONSOLE_SECRET_PATTERNS = [
  /bearer\s+[a-z0-9._-]+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\./,
  /\btoken\s*[:=]\s*\S+/i,
  /\bpassword\s*[:=]\s*\S+/i,
  /\bsecret\s*[:=]\s*\S+/i,
] as const

type PageGuards = {
  assertClean: () => void
}

function attachPageGuards(page: Page): PageGuards {
  const apiWrites: string[] = []
  const consoleMessages: string[] = []
  const pageErrors: string[] = []

  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname
    if (pathname.startsWith('/api/')) {
      apiWrites.push(`${request.method().toUpperCase()} ${pathname}`)
    }
  })

  page.on('console', (msg) => {
    consoleMessages.push(`[${msg.type()}] ${msg.text()}`)
  })

  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
  })

  return {
    assertClean() {
      expect(apiWrites, 'Expected zero write requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      for (const entry of consoleMessages) {
        for (const pattern of CONSOLE_SECRET_PATTERNS) {
          expect(entry, `Potential secret leaked to console: ${entry}`).not.toMatch(pattern)
        }
      }
    },
  }
}

async function mountFindG13Harness(
  page: Page,
  options: FindHarnessModule.MountFindHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as G13Window
      if (win.__g13Find) {
        win.__g13Find.unmount()
        win.__g13Find = undefined
      }
      if (win.__g13Library) {
        win.__g13Library.unmount()
        win.__g13Library = undefined
      }
      const mod = (await import(new URL(modulePath, window.location.origin).href)) as FindHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g13Find = mod.mountFindViewHarness(freshRoot, opts)
    },
    { modulePath: FIND_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('find-view')).toBeVisible()
}

async function mountLibraryG13Harness(
  page: Page,
  config: {
    readonly libraryKey?: string
    readonly selectedSmartViewId?: string | null
    readonly initialPresentation?: 'cards' | 'table'
    readonly enableExperimentTable?: boolean
  } = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, cfg }) => {
      const win = window as G13Window
      if (win.__g13Find) {
        win.__g13Find.unmount()
        win.__g13Find = undefined
      }
      if (win.__g13Library) {
        win.__g13Library.unmount()
        win.__g13Library = undefined
      }
      const mod = (await import(
        new URL(modulePath, window.location.origin).href
      )) as LibraryHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g13Library = mod.mountLibraryViewHarness(freshRoot, {
        libraryKey: cfg.libraryKey ?? 'acct-alpha',
        records: mod.createG13HarnessRecords(),
        experimentColumns: mod.createG13HarnessExperimentColumns(),
        smartViews: mod.createG13HarnessSmartViews(),
        enableExperimentTable: cfg.enableExperimentTable ?? true,
        ...(cfg.selectedSmartViewId !== undefined
          ? { selectedSmartViewId: cfg.selectedSmartViewId }
          : {}),
        ...(cfg.initialPresentation !== undefined
          ? { initialPresentation: cfg.initialPresentation }
          : {}),
      })
    },
    { modulePath: LIBRARY_HARNESS_PATH, cfg: config },
  )
  await expect(page.getByRole('heading', { name: '实验库与多目录整理' })).toBeVisible()
}

async function assertNoHorizontalOverflowAndControlsAccessible(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth
    const bodyOverflow = document.body.scrollWidth - window.innerWidth

    const smallButtons: string[] = []
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('button'))) {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      if (rect.height < 43.5 || rect.width < 43.5) {
        smallButtons.push(
          `${el.textContent?.trim() || el.getAttribute('aria-label') || 'button'}(${Math.round(rect.width)}x${Math.round(rect.height)})`,
        )
      }
    }

    const smallInputs: string[] = []
    for (const el of Array.from(
      document.querySelectorAll<HTMLElement>('input:not([type="checkbox"]):not([type="radio"]), select, textarea'),
    )) {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      const fontSize = Number.parseFloat(style.fontSize)
      if (Number.isFinite(fontSize) && fontSize < 15.5) {
        smallInputs.push(`${el.tagName}:${fontSize}px`)
      }
    }

    return { docOverflow, bodyOverflow, smallButtons, smallInputs }
  })

  expect(metrics.docOverflow, 'Expected zero horizontal page overflow (documentElement)').toBeLessThanOrEqual(1)
  expect(metrics.bodyOverflow, 'Expected zero horizontal page overflow (body)').toBeLessThanOrEqual(1)
  expect(metrics.smallButtons, 'Expected all visible buttons >= 44px touch target').toEqual([])
  expect(metrics.smallInputs, 'Expected all visible text inputs/selects >= 16px font size').toEqual([])
}

async function expectFocused(locator: Locator): Promise<void> {
  await expect(locator).toBeFocused()
}

test.describe('G13 Smart Views & Experiment Table real-browser Edge E2E (AC16)', () => {
  test('AC16 FindView: explainable removable chips, raw-text fallback, measuredOnly separation & save-to-smart-view with pin', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = attachPageGuards(page)
    await page.goto('/')

    await mountFindG13Harness(page, {
      query: '苹果酸 pH 2.5',
      mode: 'smart',
      showMeasuredOnlyFilter: true,
      enableSmartViewSave: true,
      filters: {
        folderId: HARNESS_FOLDER_IDS.malicProject,
        folderLabel: '苹果酸筛选',
        chips: [
          {
            id: 'auto:substrate',
            kind: 'auto_parsed',
            label: '底物 苹果酸',
            value: '苹果酸',
            autoParsed: true,
            removable: true,
            role: 'result_threshold',
            explanation: '由“苹果酸 pH 2.5”自动解析为底物筛选条件，可单点移除或改按原文找回',
          },
          {
            id: 'auto:ph',
            kind: 'field_range',
            label: 'pH 2.5',
            value: '2.5',
            autoParsed: true,
            removable: true,
            role: 'result_threshold',
            explanation: '仅匹配已确认 pH = 2.5 的实测数据，新建记录不会继承此阈值',
          },
        ],
      },
      items: [
        {
          kind: 'experiment',
          id: 'rec-e018',
          code: 'E-018',
          label: 'B 组电解实验：苹果酸底物 pH 2.5 恒电位筛选',
          matchKind: 'exact_code',
          matchReason: '精确命中 B 组苹果酸 pH 2.5 实测条件',
          snippet: 'B 组：苹果酸 0.1 M，pH 2.5，−1.40 V 恒电位 3 h，取样 L-18。',
          availability: 'managed',
          valueStatus: 'confirmed',
          occurred: { localDate: '2026-12-22', precision: 'day' },
          filing: 'archived',
          execution: 'ended',
        },
        {
          kind: 'file',
          id: 'ext-nmr-l18-fid',
          code: 'F-01',
          label: 'L-18 核磁原始 FID 数据目录',
          filename: 'NMR_L18/1/fid',
          matchKind: 'filename',
          matchReason: '关联文件命中 E-018 / L-18',
          availability: 'external',
          valueStatus: 'confirmed',
          externalDevice: '核磁工作站-400MHz',
          externalLocator: 'NMR_L18/1/fid',
          occurred: { localDate: '2026-12-23', precision: 'day' },
          filing: 'archived',
        },
        {
          kind: 'discussion',
          id: 'disc-b-disputed',
          code: 'S-04',
          label: '晚间讨论：B 组争议电位 −1.50 V 与下次搅拌计划',
          matchKind: 'related',
          matchReason: '原文提及苹果酸 pH 2.5 争议记录',
          availability: 'managed',
          valueStatus: 'disputed',
          excludedFromMeasuredReason: '包含未裁决的电位争议说法，默认不计入已确认实测筛选',
          occurred: { localDate: '2026-12-22', precision: 'day' },
          filing: 'partial',
        },
        {
          kind: 'unfiled_source',
          id: 'src-unfiled-raw',
          label: '未整理现场快记：B 组持续微气泡观察',
          matchKind: 'unfiled_raw',
          matchReason: '未整理原文命中苹果酸 pH 2.5',
          availability: 'managed',
          valueStatus: 'raw_text_only',
          occurred: { localDate: '2026-12-22', precision: 'day' },
          filing: 'unfiled',
        },
        {
          kind: 'measurement',
          id: 'meas-pending-nmr',
          code: 'M-18',
          label: '待核对核磁积分读数（苹果酸 pH 2.5）',
          matchKind: 'body',
          matchReason: '正文命中苹果酸 pH 2.5（待核对）',
          availability: 'managed',
          valueStatus: 'pending',
          occurred: { localDate: '2026-12-23', precision: 'day' },
          filing: 'partial',
        },
      ],
    })

    // 1. Explainable filter chips box is visible & accessible.
    const explanations = page.getByTestId('find-filter-explanations')
    await expect(explanations).toBeVisible()
    await expect(explanations).toContainText('新建记录不会继承此阈值')

    // 2. Save current smart search (with auto-parsed pH 2.5 threshold) as Smart View pinned to Home, verifying threshold non-inheritance preview.
    await page.getByRole('button', { name: '保存为智能视图', exact: true }).click()
    const saveDialogForm = page.getByTestId('find-save-smart-view-dialog')
    await expect(saveDialogForm).toBeVisible()
    await expect(saveDialogForm).toContainText('以下条件属于结果/筛选阈值，后续基于此视图新建记录时不会自动继承')
    await expect(saveDialogForm).toContainText('pH 2.5')
    await saveDialogForm.getByLabel('智能视图名称').fill('苹果酸 pH 2.5 实测视图')
    await saveDialogForm.getByLabel('保存并固定到首页').check()
    await saveDialogForm.getByRole('button', { name: '确认保存', exact: true }).click()
    await expect(saveDialogForm).toBeHidden()

    const savedLog = await page.evaluate(() => (window as G13Window).__g13Find?.log.savedSmartViews ?? [])
    expect(savedLog).toHaveLength(1)
    expect(savedLog[0]?.command.label).toBe('苹果酸 pH 2.5 实测视图')
    expect(savedLog[0]?.command.pinToHome).toBe(true)

    // 3. Enable "仅看已确认实测" -> disputed, raw_text_only & pending items are excluded from confirmed list with explicit notice.
    const measuredOnlyBtn = page.getByRole('button', { name: '仅看已确认实测', exact: true })
    await measuredOnlyBtn.click()
    await expect(measuredOnlyBtn).toHaveAttribute('aria-pressed', 'true')
    const excludedNotice = page.getByTestId('find-measured-excluded-notice')
    await expect(excludedNotice).toBeVisible()
    await expect(excludedNotice).toContainText('3')
    await expect(page.locator('[data-result-id="rec-e018"]')).toBeVisible()
    await expect(page.locator('[data-result-id="disc-b-disputed"]')).toHaveCount(0)
    await expect(page.locator('[data-result-id="src-unfiled-raw"]')).toHaveCount(0)
    await expect(page.locator('[data-result-id="meas-pending-nmr"]')).toHaveCount(0)

    // 4. Click "按原文查看全部命中" -> switches to literal mode and shows all raw/disputed/pending items again.
    await page.getByRole('button', { name: '按原文查看全部命中', exact: true }).click()
    await expect(page.getByTestId('find-view')).toHaveAttribute('data-find-mode', 'literal')
    await expect(page.getByTestId('find-measured-excluded-notice')).toHaveCount(0)
    await expect(page.locator('[data-result-id="disc-b-disputed"]')).toBeVisible()
    await expect(page.locator('[data-result-id="src-unfiled-raw"]')).toBeVisible()
    await expect(page.locator('[data-result-id="meas-pending-nmr"]')).toBeVisible()
    await page.getByRole('button', { name: '恢复智能解析', exact: true }).click()
    await expect(page.getByTestId('find-view')).toHaveAttribute('data-find-mode', 'smart')

    // 5. Remove a filter chip by keyboard and verify focus stays inside chip bar / search input cleanly.
    const removeFolderChip = page.getByRole('button', { name: '移除筛选条件：目录：苹果酸筛选' })
    await removeFolderChip.focus()
    await expectFocused(removeFolderChip)
    await page.keyboard.press('Enter')
    await expect(removeFolderChip).toHaveCount(0)
    const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '')
    expect(['BUTTON', 'INPUT']).toContain(activeTag)

    await assertNoHorizontalOverflowAndControlsAccessible(page)
    guards.assertClean()
  })

  test('LibraryView Smart View: pin to Home, safe new-record preview excludes result thresholds, remove condition & literal Find link', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = attachPageGuards(page)
    await page.goto('/')
    await mountLibraryG13Harness(page, {
      selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicPh25,
      initialPresentation: 'table',
    })

    // 1. Active smart view filters strictly to E-018 (pH = 2.5).
    await expect(page.getByRole('heading', { name: '智能视图：苹果酸 pH 2.5 筛选' })).toBeVisible()
    await expect(page.getByTestId('smart-view-conditions')).toContainText('pH = 2.5')
    await expect(page.locator('[data-testid="experiment-table-scroll"] tbody tr')).toHaveCount(1)
    await expect(page.locator('[data-testid="experiment-table-scroll"] tbody')).toContainText('E-018')

    // 2. Pin Smart View to Home -> appears in 固定入口 with 智能视图 badge.
    const scopePinBtn = page.getByRole('button', { name: '固定到首页', exact: true })
    await scopePinBtn.click()
    await expect(page.getByRole('button', { name: '已固定首页', exact: true })).toBeVisible()
    const pinnedCard = page.locator('aside').getByRole('heading', { name: '固定入口' }).locator('..').locator('..')
    await expect(pinnedCard).toContainText('智能视图')
    await expect(pinnedCard).toContainText('苹果酸 pH 2.5 筛选')

    // 3. "基于此视图新建记录" preview shows unambiguous attribution ONLY and explicitly excludes pH = 2.5.
    await page.getByRole('button', { name: '基于此视图新建记录', exact: true }).click()
    const newRecDialog = page.getByTestId('smart-view-new-record-dialog')
    await expect(newRecDialog).toBeVisible()
    await expect(newRecDialog).toContainText('课题 · 苹果酸筛选')
    await expect(newRecDialog).toContainText('记录类型 · 实验')
    await expect(newRecDialog).toContainText('pH = 2.5')
    await expect(newRecDialog).toContainText('不会继承')

    await page.getByRole('button', { name: '确认新建记录', exact: true }).click()
    await expect(newRecDialog).toBeHidden()

    const createdCmds = await page.evaluate(
      () => (window as G13Window).__g13Library?.log.createdRecordsFromSmartView ?? [],
    )
    expect(createdCmds).toHaveLength(1)
    expect(createdCmds[0]).toEqual({
      viewId: HARNESS_SMART_VIEW_IDS.malicPh25,
      viewVersion: 2,
      folderIds: [HARNESS_FOLDER_IDS.malicProject],
      recordKind: 'experiment',
    })
    expect(Object.keys(createdCmds[0]!).sort()).toEqual([
      'folderIds',
      'recordKind',
      'viewId',
      'viewVersion',
    ])

    // 4. Click "按原文查找" -> invokes onOpenSmartViewInFind with mode 'literal'.
    await page.getByRole('button', { name: '按原文查找', exact: true }).click()
    const findOpens = await page.evaluate(
      () => (window as G13Window).__g13Library?.log.openedSmartViewsInFind ?? [],
    )
    expect(findOpens).toEqual([{ viewId: HARNESS_SMART_VIEW_IDS.malicPh25, mode: 'literal' }])

    // 5. Remove pH = 2.5 condition chip -> view broadens cleanly to include E-017, E-018, E-019 + newly created E-NEW-1.
    await page.getByRole('button', { name: '移除条件：pH = 2.5' }).click()
    await expect(page.getByRole('button', { name: '移除条件：pH = 2.5' })).toHaveCount(0)
    await expect(page.locator('[data-testid="experiment-table-scroll"] tbody tr')).toHaveCount(4)

    await assertNoHorizontalOverflowAndControlsAccessible(page)
    guards.assertClean()
  })

  test('Experiment Table: difference columns first, expandable common columns, column picker, cell statuses & 4-viewport zero page overflow', async ({
    page,
  }) => {
    const guards = attachPageGuards(page)
    await page.goto('/')

    // Desktop 1366: verify column ordering, collapsed common columns, cell values, column picker.
    await page.setViewportSize({ width: 1366, height: 900 })
    await mountLibraryG13Harness(page, {
      selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicSeriesAll,
      initialPresentation: 'table',
    })

    const tableRegion = page.getByTestId('experiment-table-scroll')
    await expect(tableRegion).toBeVisible()
    await expect(tableRegion).toHaveAttribute('tabindex', '0')
    await expect(tableRegion).toHaveAttribute('role', 'region')

    // Difference columns appear first; common columns (恒电位, 电解时长) collapsed by default.
    const initialHeaders = await tableRegion.locator('thead th[data-column-key]').evaluateAll((els) =>
      els.map((el) => ({
        key: el.getAttribute('data-column-key'),
        role: el.getAttribute('data-column-role'),
      })),
    )
    expect(initialHeaders.map((h) => h.key)).toEqual(['ph', 'byproduct_yield', 'faradaic_eff', 'electrode'])
    expect(initialHeaders.every((h) => h.role === 'difference')).toBe(true)

    // Common-column inline summary visible; expand brings common columns into table.
    await expect(page.getByTestId('experiment-common-summary')).toContainText('恒电位')
    await expect(page.getByTestId('experiment-common-summary')).toContainText('电解时长')
    await page.getByTestId('toggle-common-columns-btn').click()
    const expandedHeaders = await tableRegion.locator('thead th[data-column-key]').evaluateAll((els) =>
      els.map((el) => ({
        key: el.getAttribute('data-column-key'),
        role: el.getAttribute('data-column-role'),
      })),
    )
    expect(expandedHeaders.map((h) => h.key)).toEqual([
      'ph',
      'byproduct_yield',
      'faradaic_eff',
      'electrode',
      'potential',
      'duration',
    ])
    expect(expandedHeaders.slice(4).every((h) => h.role === 'common')).toBe(true)

    // Verify verbatim explicit zero vs not_detected vs below_loq vs disputed vs planned cells.
    const tbodyText = await tableRegion.locator('tbody').innerText()
    expect(tbodyText).toContain('0 %')
    expect(tbodyText).toContain('未检出')
    expect(tbodyText).toContain('低于定量限')
    expect(tbodyText).toContain('争议')
    expect(tbodyText).toContain('计划')

    // Column visibility picker hides and restores a column cleanly.
    await page.getByTestId('column-picker-toggle').click()
    await page.getByLabel('工作电极').uncheck()
    await expect(tableRegion.locator('thead th[data-column-key="electrode"]')).toHaveCount(0)
    await page.getByRole('button', { name: '恢复默认', exact: true }).click()
    await expect(tableRegion.locator('thead th[data-column-key="electrode"]')).toHaveCount(1)

    // Check all 4 responsive viewports (360, 390, 768, 1366) — zero horizontal page overflow!
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await mountLibraryG13Harness(page, {
        selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicSeriesAll,
      })

      if (vp.narrow) {
        // Narrow viewport defaults to per-item cards (逐条卡片).
        await expect(page.getByRole('button', { name: '逐条卡片', exact: true })).toHaveAttribute(
          'aria-pressed',
          'true',
        )
        await expect(page.getByTestId('library-record-scroll')).toBeVisible()
        await assertNoHorizontalOverflowAndControlsAccessible(page)

        // Explicitly switch to Experiment Table on mobile: horizontal scroll stays strictly inside tableWrapper!
        await page.getByRole('button', { name: '实验表', exact: true }).click()
        const mobileTable = page.getByTestId('experiment-table-scroll')
        await expect(mobileTable).toBeVisible()
        await assertNoHorizontalOverflowAndControlsAccessible(page)

        const scrollInfo = await mobileTable.evaluate((el) => {
          const before = el.scrollLeft
          el.focus()
          el.scrollLeft = 140
          return {
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            before,
            after: el.scrollLeft,
            focused: document.activeElement === el,
          }
        })
        expect(scrollInfo.focused).toBe(true)
        expect(scrollInfo.scrollWidth).toBeGreaterThan(scrollInfo.clientWidth)
        expect(scrollInfo.after).toBeGreaterThan(scrollInfo.before)
      } else {
        await expect(page.getByTestId('experiment-table-scroll')).toBeVisible()
        await assertNoHorizontalOverflowAndControlsAccessible(page)
      }
    }

    guards.assertClean()
  })

  test('Record edited to leave Smart View shows departure reason with direct return link + mobile Find return-state + cross-account libraryKey isolation', async ({
    page,
  }) => {
    const guards = attachPageGuards(page)
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')

    await mountLibraryG13Harness(page, {
      libraryKey: 'acct-alpha',
      selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicPh25,
      initialPresentation: 'table',
    })

    // 1. Open E-018 inside malicPh25 so it is the active selected record.
    await page.getByRole('button', { name: /打开详情：E-018/ }).click()
    await expect(page.getByTestId('smart-view-departure-banner')).toHaveCount(0)

    // 2. Edit E-018 pH from 2.5 -> 3.1 so it leaves the Smart View.
    await page.evaluate((e018Id) => {
      ;(window as G13Window).__g13Library?.editRecordField(e018Id, 'ph', {
        value: '3.1',
        status: 'confirmed',
      })
    }, HARNESS_RECORD_IDS.e018)

    const banner = page.getByTestId('smart-view-departure-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('E-018')
    await expect(banner).toContainText('pH = 2.5')
    await expect(banner).toContainText('记录未被删除')

    // 3. Click "回到原记录" -> opens exact E-018 even though it left the filtered Smart View.
    await page.getByTestId('departure-open-record-btn').click()
    const openedLog = await page.evaluate(
      () => (window as G13Window).__g13Library?.log.openedRecords ?? [],
    )
    expect(openedLog[openedLog.length - 1]?.recordId).toBe(HARNESS_RECORD_IDS.e018)

    // 3b. Click "在全部记录中查看" -> exits Smart View to All Records, shows E-018, and keeps focus off document.body.
    await page.getByTestId('departure-view-all-btn').click()
    await expect(page.getByTestId('smart-view-departure-banner')).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '全部记录', exact: true })).toBeVisible()
    await expect(page.locator('[data-testid="experiment-table-scroll"] tbody')).toContainText('E-018')
    const focusedAfterViewAll = await page.evaluate(() => document.activeElement?.tagName ?? '')
    expect(focusedAfterViewAll).not.toBe('BODY')

    // 4. Cross-account libraryKey switch synchronously clears open column picker, departure banner & smart-view state.
    await page.getByTestId('column-picker-toggle').click()
    await expect(page.getByLabel('工作电极')).toBeVisible()
    await page.evaluate(() => {
      ;(window as G13Window).__g13Library?.setState({
        libraryKey: 'acct-beta',
        selectedSmartViewId: null,
        smartViews: [],
        records: [],
        folders: [],
      })
    })
    await expect(page.getByTestId('smart-view-departure-banner')).toHaveCount(0)
    await expect(page.getByText('实验库中暂时还没有记录')).toBeVisible()

    // 5. Mobile (390x844) FindView return from detail restores query, active chips, selection, and scroll.
    await page.setViewportSize({ width: 390, height: 844 })
    await mountFindG13Harness(page, {
      query: '苹果酸 pH 2.5',
      mode: 'smart',
      simulateDetailNavigation: true,
    })
    const scrollBox = page.getByTestId('find-results-scroll')
    const scrolledBefore = await scrollBox.evaluate((el) => {
      el.scrollTop = 90
      return el.scrollTop
    })
    await page.locator('[data-result-id="ext-nmr-l18-fid"] button').first().click()
    await expect(page.getByTestId('harness-detail-screen')).toBeVisible()
    await page.getByTestId('harness-back-to-find').click()
    await expect(page.getByTestId('find-view')).toBeVisible()
    await expect(page.getByLabel('关键词、实验编号或文件名')).toHaveValue('苹果酸 pH 2.5')
    await expect(page.getByTestId('find-active-chips')).toContainText('pH 2.5')
    await expect(page.locator('[data-result-id="ext-nmr-l18-fid"]')).toHaveAttribute(
      'data-selected',
      'true',
    )
    if (scrolledBefore > 0) {
      const restoredScroll = await page.getByTestId('find-results-scroll').evaluate((el) => el.scrollTop)
      expect(restoredScroll).toBeGreaterThan(0)
    }
    await assertNoHorizontalOverflowAndControlsAccessible(page)

    guards.assertClean()
  })
})
