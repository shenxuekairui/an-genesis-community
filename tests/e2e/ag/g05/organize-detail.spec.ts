import { expect, test, type Locator, type Page } from '@playwright/test'
import type * as OrganizeHarnessModule from '../../../../web/src/views/organize/harness.ts'
import type * as DetailHarnessModule from '../../../../web/src/views/detail/harness.ts'
import type { DomainClaimDispute } from '../../../../web/src/views/detail/types.ts'

type OrganizeHarnessApi = typeof OrganizeHarnessModule
type OrganizeHarnessHandle = ReturnType<OrganizeHarnessApi['mountOrganizeViewHarness']>
type DetailHarnessApi = typeof DetailHarnessModule
type DetailHarnessHandle = ReturnType<DetailHarnessApi['mountRecordDetailHarness']>

type HarnessWindow = Window & {
  __g05Organize?: OrganizeHarnessHandle | undefined
  __g05Detail?: DetailHarnessHandle | undefined
}

const ORGANIZE_HARNESS_PATH = '/src/views/organize/harness.ts'
const DETAIL_HARNESS_PATH = '/src/views/detail/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640, narrow: true },
  { width: 390, height: 844, narrow: true },
  { width: 768, height: 900, narrow: false },
  { width: 1366, height: 900, narrow: false },
] as const

const HARNESS_SOURCE_ID = '11111111-1111-4111-8111-111111111111'
const HARNESS_PARENT_RECORD_ID = '44444444-4444-4444-8444-444444444444'
const HARNESS_RECORD_B_ID = '55555555-5555-4555-8555-555555555555'
const HARNESS_RECORD_C_ID = '66666666-6666-4666-8666-666666666666'
const HARNESS_REV_COMPENSATION_ID = '77777777-7777-4777-8777-777777777777'
const HARNESS_PREVIEW_DIGEST_COMP =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const DETAIL_SOURCE_TEXT_ID = '10000000-0000-4000-a000-000000000001'
const DETAIL_SOURCE_EXTERNAL_ID = '10000000-0000-4000-a000-000000000003'
const DETAIL_REV_1_ID = '30000000-0000-4000-a000-000000000001'

const SECOND_OPEN_DISPUTE: DomainClaimDispute = {
  id: 'dispute-cell-temp',
  fieldLabel: 'B组电解池温度',
  status: 'open',
  positions: [
    {
      id: 'pos-temp-notebook',
      label: '来源 A：实验本记录',
      value: '25.0 ℃',
      sourceLabel: 'S-01 手写实验本摘录（E-018）',
      sourceRef: {
        sourceId: DETAIL_SOURCE_TEXT_ID,
        version: 1,
        locator: { kind: 'text', start: 0, end: 24 },
      },
      excerpt: '室温恒温水浴设定 25.0 ℃。',
    },
    {
      id: 'pos-temp-sensor',
      label: '来源 B：热电偶探头日志',
      value: '26.5 ℃',
      sourceLabel: 'S-03 电化学工作站原始导出日志',
      sourceRef: { sourceId: DETAIL_SOURCE_EXTERNAL_ID, version: 1 },
      excerpt: '工作站外接探头实测电解池温度 26.5 ℃。',
    },
  ],
}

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
    if (win.__g05Organize) {
      win.__g05Organize.unmount()
      win.__g05Organize = undefined
    }
    if (win.__g05Detail) {
      win.__g05Detail.unmount()
      win.__g05Detail = undefined
    }
  })
}

async function remountOrganizeHarness(
  page: Page,
  options: OrganizeHarnessModule.MountOrganizeHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g05Organize) {
        win.__g05Organize.unmount()
        win.__g05Organize = undefined
      }
      if (win.__g05Detail) {
        win.__g05Detail.unmount()
        win.__g05Detail = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as OrganizeHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g05Organize = mod.mountOrganizeViewHarness(freshRoot, opts)
    },
    { modulePath: ORGANIZE_HARNESS_PATH, opts: options },
  )
  await expect(page.getByRole('heading', { level: 1, name: '人工整理与归类' })).toBeVisible()
}

async function mountOrganizeHarness(
  page: Page,
  options: OrganizeHarnessModule.MountOrganizeHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountOrganizeHarness(page, options)
  return guards
}

async function remountDetailHarness(
  page: Page,
  options: DetailHarnessModule.MountRecordDetailHarnessOptions & {
    withDefaultConflict?: boolean
    extraDisputes?: readonly DomainClaimDispute[]
  } = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g05Organize) {
        win.__g05Organize.unmount()
        win.__g05Organize = undefined
      }
      if (win.__g05Detail) {
        win.__g05Detail.unmount()
        win.__g05Detail = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as DetailHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)

      const { withDefaultConflict, extraDisputes, ...rest } = opts
      const mountOptions: DetailHarnessModule.MountRecordDetailHarnessOptions = {
        ...rest,
        ...(withDefaultConflict
          ? {
              versionConflict: mod.DEFAULT_HARNESS_VERSION_CONFLICT,
              saveState: { state: 'conflict', baseVersion: 2, currentVersion: 3 },
            }
          : {}),
        ...(extraDisputes
          ? {
              disputes: [...mod.DEFAULT_HARNESS_DISPUTES, ...extraDisputes],
            }
          : {}),
      }
      win.__g05Detail = mod.mountRecordDetailHarness(freshRoot, mountOptions)
    },
    { modulePath: DETAIL_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('record-detail-view')).toBeVisible()
}

async function mountDetailHarness(
  page: Page,
  options: DetailHarnessModule.MountRecordDetailHarnessOptions & {
    withDefaultConflict?: boolean
    extraDisputes?: readonly DomainClaimDispute[]
  } = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountDetailHarness(page, options)
  return guards
}

async function readOrganizeLog(
  page: Page,
): Promise<OrganizeHarnessModule.OrganizeHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g05Organize
    if (!handle) throw new Error('Missing window.__g05Organize handle')
    return JSON.parse(JSON.stringify(handle.log)) as OrganizeHarnessModule.OrganizeHarnessEventLog
  })
}

async function readDetailLog(page: Page): Promise<DetailHarnessModule.RecordDetailHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g05Detail
    if (!handle) throw new Error('Missing window.__g05Detail handle')
    return JSON.parse(
      JSON.stringify(handle.log),
    ) as DetailHarnessModule.RecordDetailHarnessEventLog
  })
}

async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth, `Horizontal overflow: scrollWidth=${scrollWidth} > width=${width}`).toBeLessThanOrEqual(
    width,
  )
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
        failures.push(
          `field ${field.tagName}#${field.id} height=${rect.height.toFixed(1)}px`,
        )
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

async function getVisibleSectionKeys(page: Page): Promise<string[]> {
  return page
    .locator('[data-testid="expanded-modules-list"] [data-section-key]')
    .evaluateAll((elements) =>
      elements
        .map((el) => el.getAttribute('data-section-key'))
        .filter((key): key is string => key !== null),
    )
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

test.describe('G05 responsive layout, touch targets, and 16px input typography across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`OrganizeView meets responsive layout, touch targets, and 16px input font invariants at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountOrganizeHarness(page)

      const organizeRoot = 'section[aria-label="人工整理视图"]'
      const mobileTablist = page.getByTestId('organize-mobile-tablist')
      const sourcePane = page.locator('[data-mobile-pane="source"]')
      const workspacePane = page.locator('[data-mobile-pane="workspace"]')

      await expectNoHorizontalOverflow(page, viewport.width)

      if (viewport.narrow) {
        // Narrow viewport (360 / 390): single-row tablist visible, ArrowRight/ArrowLeft preserves unsaved split edits
        await expect(mobileTablist).toBeVisible()
        const sourceTab = mobileTablist.getByRole('tab', { name: /原件与依据/ })
        const workspaceTab = mobileTablist.getByRole('tab', { name: '整理与操作', exact: true })

        await expect(sourceTab).toHaveAttribute('aria-selected', 'true')
        await expect(sourcePane).toBeVisible()
        await expect(workspacePane).toBeHidden()
        await expectTouchTargetsAndInputFonts(page, organizeRoot, { expectInputs: false })

        // Keyboard ArrowRight switches to workspace tab
        await sourceTab.focus()
        await page.keyboard.press('ArrowRight')
        await expect(workspaceTab).toHaveAttribute('aria-selected', 'true')
        await expect(workspaceTab).toBeFocused()
        await expect(workspacePane).toBeVisible()
        await expect(sourcePane).toBeHidden()
        await expectNoHorizontalOverflow(page, viewport.width)
        await expectTouchTargetsAndInputFonts(page, organizeRoot, { expectInputs: true })

        // Enter unsaved split edits on workspace pane
        const part1Body = page.getByLabel('正文内容（条目 #1，必填）')
        const splitReasonInput = page.getByLabel('拆分说明（选填）')
        const unsavedBody = `窄屏 ${viewport.width}px 未保存草稿内容`
        const unsavedReason = `窄屏 ${viewport.width}px 拆分草稿说明`
        await part1Body.fill(unsavedBody)
        await splitReasonInput.fill(unsavedReason)

        // ArrowLeft back to source pane, then ArrowRight back to workspace pane -> unsaved edits preserved
        await workspaceTab.focus()
        await page.keyboard.press('ArrowLeft')
        await expect(sourceTab).toHaveAttribute('aria-selected', 'true')
        await expect(sourcePane).toBeVisible()
        await expect(workspacePane).toBeHidden()

        await page.keyboard.press('ArrowRight')
        await expect(workspaceTab).toHaveAttribute('aria-selected', 'true')
        await expect(workspacePane).toBeVisible()
        await expect(part1Body).toHaveValue(unsavedBody)
        await expect(splitReasonInput).toHaveValue(unsavedReason)
      } else {
        // Wide viewport (768 / 1366): mobile tablist hidden, both panes visible side-by-side
        await expect(mobileTablist).toBeHidden()
        await expect(sourcePane).toBeVisible()
        await expect(workspacePane).toBeVisible()

        const [sourceBox, workspaceBox] = await Promise.all([
          sourcePane.boundingBox(),
          workspacePane.boundingBox(),
        ])
        expect(sourceBox, 'Source pane bounding box missing').not.toBeNull()
        expect(workspaceBox, 'Workspace pane bounding box missing').not.toBeNull()
        expect(
          workspaceBox!.x,
          `Expected side-by-side two-column layout at ${viewport.width}px: source.x=${sourceBox!.x}, source.right=${sourceBox!.x + sourceBox!.width}, workspace.x=${workspaceBox!.x}`,
        ).toBeGreaterThanOrEqual(sourceBox!.x + sourceBox!.width - 2)
        expect(Math.abs(workspaceBox!.y - sourceBox!.y)).toBeLessThanOrEqual(4)

        await expectTouchTargetsAndInputFonts(page, organizeRoot, { expectInputs: true })
      }

      await unmountAllHarnesses(page)
      guards.assertClean()
    })

    test(`RecordDetailView (with 3-way VERSION_CONFLICT + open dispute) meets responsive layout, touch targets, and 16px input font invariants at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountDetailHarness(page, { withDefaultConflict: true })

      await expect(page.locator('[data-conflict-panel="version-conflict"]')).toBeVisible()
      await expect(page.locator('[data-testid="version-conflict-three-way"]')).toBeVisible()
      await expect(page.locator('[data-dispute-panel="claim-dispute"]')).toBeVisible()

      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="record-detail-view"]', {
        expectInputs: true,
      })

      await unmountAllHarnesses(page)
      guards.assertClean()
    })
  }
})

test.describe('G05 OrganizeView AC06 split, remaining segments, merge, multi-reference, and undo Dialog', () => {
  test('completes AC06 2-topic / 4-item split with confirmExecution gating and strictly 2 counted runs', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountOrganizeHarness(page)

    // Seed all 4 segments from source pane into 4 split parts
    await page.getByRole('button', { name: '加入拆分：片段 1 · 主题 A 实验（Ni-Fe 500 ℃）' }).click()
    await page.getByRole('button', { name: '加入拆分：片段 2 · 主题 B 实验（Cu 电极析氢）' }).click()
    await page.getByRole('button', { name: '加入拆分：片段 3 · 仪器预约（XRD 2 号机）' }).click()
    await page.getByRole('button', { name: '加入拆分：片段 4 · 组会讨论（550 ℃ 对照建议）' }).click()

    await expect(page.getByTestId('split-total-count')).toHaveText('4')
    await expect(page.getByTestId('split-counted-runs')).toHaveText('0')

    // Part #1: Topic A Experiment (ended) - intentionally leave confirmExecution unchecked first
    await page.getByLabel('记录类型（条目 #1）').selectOption('experiment')
    await page.getByLabel('执行状态（条目 #1）').selectOption('ended')
    await page.getByLabel('发生时间精度（条目 #1）').selectOption('day')
    await page.getByLabel('发生日期 YYYY-MM-DD（条目 #1）').fill('2026-04-14')

    // Part #2: Topic B Experiment (running) - check confirmExecution
    await page.getByLabel('记录类型（条目 #2）').selectOption('experiment')
    await page.getByLabel('执行状态（条目 #2）').selectOption('running')
    await page.getByLabel('发生时间精度（条目 #2）').selectOption('day')
    await page.getByLabel('发生日期 YYYY-MM-DD（条目 #2）').fill('2026-04-14')
    await page.getByText('确认条目 #2 已实际执行（计入运行次数）').click()

    // Part #3: Reservation -> execution locked to draft, never counted as run
    await page.getByLabel('记录类型（条目 #3）').selectOption('reservation')
    await expect(page.getByLabel('执行状态（条目 #3）')).toHaveValue('draft')
    await expect(page.getByLabel('执行状态（条目 #3）')).toBeDisabled()

    // Part #4: Discussion -> execution locked to draft, never counted as run
    await page.getByLabel('记录类型（条目 #4）').selectOption('discussion')
    await expect(page.getByLabel('执行状态（条目 #4）')).toHaveValue('draft')
    await expect(page.getByLabel('执行状态（条目 #4）')).toBeDisabled()

    // Counted runs must strictly be 2 (reservation & discussion excluded)
    await expect(page.getByTestId('split-total-count')).toHaveText('4')
    await expect(page.getByTestId('split-counted-runs')).toHaveText('2')

    // confirmExecution gating: submitting without checking Part #1 confirmation is blocked
    await page.getByRole('button', { name: '执行拆分', exact: true }).click()
    const validationAlert = page.getByTestId('organize-validation-alert')
    await expect(validationAlert).toBeVisible()
    await expect(validationAlert).toContainText('确认已实际执行')
    expect((await readOrganizeLog(page)).commands).toHaveLength(0)

    // Check Part #1 confirmExecution, add split reason, and submit
    await page.getByText('确认条目 #1 已实际执行（计入运行次数）').click()
    await page
      .getByLabel('拆分说明（选填）')
      .fill('AC06：单页合记按双课题拆分为 2 项实验 + 1 项预约 + 1 项讨论')
    await page.getByRole('button', { name: '执行拆分', exact: true }).click()

    await expect(validationAlert).toBeHidden()
    const log = await readOrganizeLog(page)
    expect(log.commands).toHaveLength(1)
    const cmd = log.commands[0]!
    expect(cmd.action).toBe('split')
    expect(cmd.targets).toEqual([{ id: HARNESS_PARENT_RECORD_ID, baseVersion: 2 }])
    expect(cmd.reason).toBe('AC06：单页合记按双课题拆分为 2 项实验 + 1 项预约 + 1 项讨论')
    expect(cmd.parts).toHaveLength(4)

    const parts = cmd.parts!
    expect(parts[0]!.kind).toBe('experiment')
    expect(parts[0]!.execution).toBe('ended')
    expect(parts[0]!.confirmExecution).toBe(true)

    expect(parts[1]!.kind).toBe('experiment')
    expect(parts[1]!.execution).toBe('running')
    expect(parts[1]!.confirmExecution).toBe(true)

    expect(parts[2]!.kind).toBe('reservation')
    expect(parts[2]!.execution).toBe('draft')
    expect(parts[2]!.confirmExecution).toBeUndefined()

    expect(parts[3]!.kind).toBe('discussion')
    expect(parts[3]!.execution).toBe('draft')
    expect(parts[3]!.confirmExecution).toBeUndefined()

    const countedRuns = parts.filter(
      (part) =>
        (part.kind === 'experiment' || part.kind === 'plan') &&
        (part.execution === 'running' ||
          part.execution === 'ended' ||
          part.execution === 'aborted'),
    )
    expect(countedRuns).toHaveLength(2)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('preserves remaining unfiled segments (余段续办), supports merge keyboard primary reorder, multi-reference, and undo impact/compensation Dialog', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountOrganizeHarness(page)

    // 1. Partial split of segment 1 only -> remaining unfiled segments stay visible (待续办余段)
    await page.getByRole('button', { name: '加入拆分：片段 1 · 主题 A 实验（Ni-Fe 500 ℃）' }).click()
    await page.getByLabel('拆分说明（选填）').fill('先拆分主题 A 片段，其余余段留待续办')
    await page.getByRole('button', { name: '执行拆分', exact: true }).click()

    await expect(page.locator('[data-segment-id="seg-exp-a"]')).toHaveAttribute(
      'data-segment-status',
      'handled',
    )
    const remainingBanner = page.getByTestId('organize-remaining-segments-banner')
    await expect(remainingBanner).toBeVisible()
    await expect(remainingBanner).toContainText('待续办余段（剩余 3 段未处理）')
    await expect(remainingBanner).toContainText('未静默丢弃')

    // Defer segment 4 without losing progress on handled segment 1
    await page.getByRole('button', { name: '保留为部分整理', exact: true }).click()
    await expect(page.getByTestId('organize-kept-partial-note')).toBeVisible()
    await page
      .getByRole('button', { name: '稍后处理：片段 4 · 组会讨论（550 ℃ 对照建议）' })
      .click()

    await expect(page.locator('[data-segment-id="seg-disc-group"]')).toHaveAttribute(
      'data-segment-status',
      'deferred',
    )
    await expect(page.locator('[data-segment-id="seg-exp-a"]')).toHaveAttribute(
      'data-segment-status',
      'handled',
    )
    await expect(remainingBanner).toContainText('待续办余段（剩余 2 段未处理）')
    expect((await readOrganizeLog(page)).deferredSegments).toEqual(['seg-disc-group'])

    // 2. Switch to Merge mode: select 2 targets, reorder primary target via keyboard, enter reason, submit merge
    const modeTablist = page.getByTestId('organize-mode-tablist')
    await modeTablist.getByRole('tab', { name: '合并记录', exact: true }).click()

    await page
      .locator('[role="tabpanel"]:not([hidden])')
      .getByLabel(/IN-2026-0414-01/)
      .check()
    await page
      .locator('[role="tabpanel"]:not([hidden])')
      .getByLabel(/E-2026-0412-01/)
      .check()

    const orderedList = page.getByTestId('merge-ordered-targets')
    await expect(orderedList.locator('li').nth(0)).toContainText('IN-2026-0414-01')
    await expect(orderedList.locator('li').nth(0)).toHaveAttribute('data-primary-target', 'true')

    // Keyboard reorder: focus 上移 on second item (E-2026-0412-01) and press Enter
    const moveUpPrimaryBtn = orderedList.getByRole('button', { name: '上移：E-2026-0412-01' })
    await moveUpPrimaryBtn.focus()
    await page.keyboard.press('Enter')

    await expect(orderedList.locator('li').nth(0)).toContainText('E-2026-0412-01')
    await expect(orderedList.locator('li').nth(0)).toHaveAttribute('data-primary-target', 'true')
    await expect(orderedList.locator('li').nth(1)).toContainText('IN-2026-0414-01')

    await page.getByLabel('合并原因（必填）').fill('以基准实验 E-2026-0412-01 为主记录建立逻辑合并')
    await page.getByRole('button', { name: '执行合并', exact: true }).click()

    // 3. Switch to Reference mode and submit reference command
    await modeTablist.getByRole('tab', { name: '多项引用', exact: true }).click()
    const refPanel = page.locator('[role="tabpanel"]:not([hidden])')
    await refPanel.getByLabel(/E-2026-0412-01/).check()
    await refPanel.getByLabel(/E-2026-0413-02/).check()
    await refPanel.getByLabel(/片段 3 · 仪器预约/).check()
    await page.getByLabel('引用说明（选填）').fill('关联同一原件中的 XRD 预约片段至双实验记录')
    await page.getByRole('button', { name: '建立多项引用', exact: true }).click()

    const commandsAfterRef = (await readOrganizeLog(page)).commands
    expect(commandsAfterRef.map((c) => c.action)).toEqual(['split', 'merge', 'reference'])

    const mergeCmd = commandsAfterRef[1]!
    expect(mergeCmd.targets).toEqual([
      { id: HARNESS_RECORD_B_ID, baseVersion: 3 },
      { id: HARNESS_PARENT_RECORD_ID, baseVersion: 2 },
    ])
    expect(mergeCmd.reason).toBe('以基准实验 E-2026-0412-01 为主记录建立逻辑合并')

    const refCmd = commandsAfterRef[2]!
    expect(refCmd.targets).toEqual([
      { id: HARNESS_RECORD_B_ID, baseVersion: 3 },
      { id: HARNESS_RECORD_C_ID, baseVersion: 1 },
    ])
    expect(refCmd.sourceRefs).toHaveLength(1)
    expect(refCmd.sourceRefs![0]!.sourceId).toBe(HARNESS_SOURCE_ID)
    expect(refCmd.sourceRefs![0]!.locator?.kind).toBe('region')

    // 4. Undo impact <Dialog>: blocked revision disables confirm with alert
    const blockedTrigger = page.getByRole('button', {
      name: '查看撤销影响：拆分早期测试草稿（已有运行记录阻塞撤销）',
    })
    await blockedTrigger.click()
    const blockedDialog = await expectDialogOpen(page, '撤销影响预览与确认')
    await expect(blockedDialog.getByTestId('undo-blocked-alert')).toBeVisible()
    await expect(blockedDialog.getByTestId('undo-blocked-alert')).toContainText(
      '该记录已产生正式运行记录，不可直接撤销',
    )
    await expect(blockedDialog.getByRole('button', { name: '确认撤销', exact: true })).toBeDisabled()

    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(blockedTrigger).toBeFocused()

    // 5. Undo impact <Dialog>: compensationRequired revision -> Escape restores focus -> reopen & confirm
    const compTrigger = page.getByRole('button', {
      name: '查看撤销影响：合并 IN-2026-0414-01 与 E-2026-0412-01（存在后续依赖，需补偿确认）',
    })
    await compTrigger.click()
    const compDialog = await expectDialogOpen(page, '撤销影响预览与确认')
    await expect(compDialog).toContainText('需要执行补偿撤销')
    const confirmUndoBtn = compDialog.getByRole('button', { name: '确认撤销', exact: true })
    await expect(confirmUndoBtn).toBeDisabled()

    // Escape closes and restores focus to trigger
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(compTrigger).toBeFocused()

    // Reopen, check compensation checkbox, enter reason, submit Undo with confirmCompensation: true
    await compTrigger.click()
    const reopenedDialog = await expectDialogOpen(page, '撤销影响预览与确认')
    const reopenedConfirmBtn = reopenedDialog.getByRole('button', {
      name: '确认撤销',
      exact: true,
    })
    await expect(reopenedConfirmBtn).toBeDisabled()

    await reopenedDialog.getByLabel('我已核对后续影响，确认执行补偿撤销').check()
    await expect(reopenedConfirmBtn).toBeEnabled()

    await reopenedDialog.getByLabel('撤销原因（必填）').fill('核对后续依赖后执行补偿撤销并保留审计痕迹')
    await reopenedConfirmBtn.click()

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    const finalLog = await readOrganizeLog(page)
    expect(finalLog.undoConfirmations).toEqual([
      {
        revisionId: HARNESS_REV_COMPENSATION_ID,
        payload: {
          baseVersion: 2,
          reason: '核对后续依赖后执行补偿撤销并保留审计痕迹',
          preview: HARNESS_PREVIEW_DIGEST_COMP,
          confirmCompensation: true,
        },
      },
    ])

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G05 RecordDetailView AC05 editor, append event, 3-way VERSION_CONFLICT vs Domain Dispute, restore Dialog & identity switch', () => {
  test('edits free body, expands & keyboard-reorders optional modules without losing focus, inspects source, appends event, and restores revision via Dialog', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountDetailHarness(page)

    // Edit free body
    const bodyInput = page.getByLabel('自由正文', { exact: true })
    const editedBody =
      'E-018 B组电解预活化与阻抗测试：已完成二次核对。\n补充说明：保持电极间距 15 mm，未更换电解液。'
    await bodyInput.fill(editedBody)
    await expect(bodyInput).toHaveValue(editedBody)

    // Verify initially expanded modules (purpose, result) and expand empty optional module (observation)
    expect(await getVisibleSectionKeys(page)).toEqual(['purpose', 'result'])
    const addObservationChip = page.locator('[data-add-section="observation"]')
    await expect(addObservationChip).toBeVisible()
    await addObservationChip.click()

    expect(await getVisibleSectionKeys(page)).toEqual(['purpose', 'observation', 'result'])
    const observationTextarea = page.getByLabel('过程观察', { exact: true })
    await expect(observationTextarea).toBeFocused()
    await observationTextarea.fill('电极表面析气均匀，未见明显气泡附着。')

    // Keyboard reorder visible modules (上移 / 下移) verifying focus never falls to document.body
    const moveUpObservation = page.getByRole('button', { name: '上移过程观察', exact: true })
    const moveDownObservation = page.getByRole('button', { name: '下移过程观察', exact: true })

    // Move observation from index 1 -> 0: 上移 becomes disabled, focus must transition to 下移过程观察 (not body)
    await moveUpObservation.focus()
    await page.keyboard.press('Enter')
    expect(await getVisibleSectionKeys(page)).toEqual(['observation', 'purpose', 'result'])
    await expectFocusNotOnBody(page)
    await expect(moveDownObservation).toBeFocused()

    // Move down from index 0 -> 1: focus stays on 下移过程观察 (not body)
    await page.keyboard.press('Enter')
    expect(await getVisibleSectionKeys(page)).toEqual(['purpose', 'observation', 'result'])
    await expectFocusNotOnBody(page)
    await expect(moveDownObservation).toBeFocused()

    // Move down from index 1 -> 2 (last): 下移 becomes disabled, focus transitions to 上移过程观察 (not body)
    await page.keyboard.press('Enter')
    expect(await getVisibleSectionKeys(page)).toEqual(['purpose', 'result', 'observation'])
    await expectFocusNotOnBody(page)
    await expect(moveUpObservation).toBeFocused()

    // Click 查看原文 on S-01
    await page.getByRole('button', { name: '查看原文：S-01 手写实验本摘录（E-018）' }).click()
    const logAfterSource = await readDetailLog(page)
    expect(logAfterSource.inspectedSources).toEqual([
      {
        sourceId: DETAIL_SOURCE_TEXT_ID,
        version: 1,
        locator: { kind: 'text', start: 0, end: 24 },
      },
    ])

    // Append an event (verifying notice that events do not add runs)
    await expect(page.getByTestId('append-event-policy')).toContainText('不增加运行次数')
    await page.getByRole('button', { name: '追加事件', exact: true }).click()

    const eventForm = page.getByRole('form', { name: '追加事件表单' })
    await eventForm.getByText('测定', { exact: true }).click()
    await eventForm.getByText('精确到分', { exact: true }).click()
    await eventForm.getByLabel('事件日期（YYYY-MM-DD）').fill('2026-04-13')
    await eventForm.getByLabel('事件时间（HH:MM）').fill('09:30')
    await eventForm.getByLabel('事件内容（必填）').fill('EIS 高频截距补测 1.82 Ω，电极稳定性良好。')
    await eventForm.getByLabel('追加说明（可选）').fill('阻抗补测回传')
    await eventForm.getByRole('button', { name: '提交追加事件', exact: true }).click()

    await expect(page.getByTestId('event-notice')).toContainText('不增加运行次数')
    await expect(page.getByTestId('detail-events-section')).toContainText(
      'EIS 高频截距补测 1.82 Ω，电极稳定性良好。',
    )
    // Unsaved body edit remains preserved after appending event
    await expect(bodyInput).toHaveValue(editedBody)

    const logAfterEvent = await readDetailLog(page)
    expect(logAfterEvent.saves).toHaveLength(1)
    expect(logAfterEvent.saves[0]!.changes.event?.kind).toBe('measurement')
    expect(logAfterEvent.saves[0]!.changes.event?.body).toBe(
      'EIS 高频截距补测 1.82 Ω，电极稳定性良好。',
    )

    // Open revision restore <Dialog>: Escape restores focus; confirm with reason emits Restore payload
    const restoreTrigger = page.getByRole('button', { name: '恢复到此版本 v1', exact: true })
    await restoreTrigger.click()
    await expectDialogOpen(page, '恢复至历史版本 v1')

    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(restoreTrigger).toBeFocused()

    await restoreTrigger.click()
    const restoreDialog = await expectDialogOpen(page, '恢复至历史版本 v1')
    // REQ-G05-01 #6: dirty unsaved body edit requires explicit discard confirmation before enabling confirm
    await expect(restoreDialog.getByTestId('restore-unsaved-warning')).toBeVisible()
    await restoreDialog
      .getByLabel('恢复原因（必填，1 至 4096 个字符）')
      .fill('对照手写原始实验本，恢复至 v1 基线重新整理')
    const confirmRestoreBtn = restoreDialog.getByRole('button', {
      name: '确认恢复此版本',
      exact: true,
    })
    await expect(confirmRestoreBtn).toBeDisabled()
    await restoreDialog.getByLabel('确认放弃当前未保存修改并恢复至 v1').check()
    await expect(confirmRestoreBtn).toBeEnabled()
    await confirmRestoreBtn.click()

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    const finalLog = await readDetailLog(page)
    expect(finalLog.restores).toEqual([
      {
        revisionId: DETAIL_REV_1_ID,
        payload: {
          baseVersion: 3,
          reason: '对照手写原始实验本，恢复至 v1 基线重新整理',
        },
      },
    ])

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('keeps 3-way VERSION_CONFLICT (save_as_new & merge_fields) strictly independent from Domain Claim Disputes without wiping local edits or hiding disputes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountDetailHarness(page, {
      extraDisputes: [SECOND_OPEN_DISPUTE],
    })

    // Edit local body and result module before version conflict arrives
    const localBody =
      'E-018 B组电解预活化与阻抗测试（本机编辑）：已记录双来源电位差异，待核对参比校准。'
    const localResult = '10 mA/cm² 处本机复核过电位 245 mV（未扣偏差）。'

    const bodyInput = page.getByLabel('自由正文', { exact: true })
    const resultInput = page.getByLabel('实测结果', { exact: true })
    await bodyInput.fill(localBody)
    await resultInput.fill(localResult)

    // Inject 3-way VERSION_CONFLICT while open disputes (-1.40 V vs -1.50 V & temp) are active
    await page.getByRole('button', { name: '注入三方版本冲突', exact: true }).click()

    const conflictPanel = page.locator('[data-conflict-panel="version-conflict"]')
    const disputePanel = page.locator('[data-dispute-panel="claim-dispute"]')

    await expect(conflictPanel).toBeVisible()
    await expect(disputePanel).toBeVisible()
    await expect(conflictPanel).toContainText('版本冲突（技术并发保存冲突）')
    await expect(conflictPanel).toContainText('共同基线 v2')
    await expect(conflictPanel).toContainText('服务器最新版 v3')
    await expect(disputePanel).toContainText('说法争议（不同来源的科学分歧）')
    await expect(disputePanel).toContainText('-1.40 V')
    await expect(disputePanel).toContainText('-1.50 V')

    // Verify visually & semantically distinct non-nested regions
    const panelsDistinct = await page.evaluate(() => {
      const c = document.querySelector('[data-conflict-panel="version-conflict"]')
      const d = document.querySelector('[data-dispute-panel="claim-dispute"]')
      if (!c || !d) return false
      return c !== d && !c.contains(d) && !d.contains(c)
    })
    expect(panelsDistinct).toBe(true)

    // Verify main save and append-event buttons are gated while VERSION_CONFLICT is active
    await expect(page.getByTestId('save-record-btn')).toBeDisabled()
    await expect(page.getByRole('button', { name: '追加事件', exact: true })).toBeDisabled()

    // 1. Defer the potential dispute (-1.40 V vs -1.50 V) -> VERSION_CONFLICT stays intact & local edits NOT wiped
    const potentialDisputeCard = disputePanel.locator('[data-dispute-id="dispute-b-potential"]')
    await expect(potentialDisputeCard).toHaveAttribute('data-dispute-status', 'open')
    await potentialDisputeCard.getByText('稍后核对', { exact: true }).click()
    await potentialDisputeCard.getByLabel('暂缓说明（可选）').fill('待工作站校准单复核后再定')
    await potentialDisputeCard.getByRole('button', { name: '标记为稍后核对', exact: true }).click()

    await expect(potentialDisputeCard).toHaveAttribute('data-dispute-status', 'deferred')
    await expect(conflictPanel).toBeVisible()
    await expect(bodyInput).toHaveValue(localBody)
    await expect(resultInput).toHaveValue(localResult)

    const tempDisputeCard = disputePanel.locator('[data-dispute-id="dispute-cell-temp"]')
    await expect(tempDisputeCard).toHaveAttribute('data-dispute-status', 'open')

    // 2. Exercise 另存为新记录 (save_as_new)
    await conflictPanel.getByRole('button', { name: '另存为新记录', exact: true }).click()
    await expect(conflictPanel).toContainText('已将本机完整内容另存为独立新记录')

    const logAfterSaveAsNew = await readDetailLog(page)
    expect(logAfterSaveAsNew.saveAsNew).toHaveLength(1)
    expect(logAfterSaveAsNew.saveAsNew[0]!.body).toBe(localBody)
    expect(logAfterSaveAsNew.versionConflictResolutions[0]?.strategy).toBe('save_as_new')

    // 3. Exercise 逐字段合并后保存 (merge_fields)
    await conflictPanel.getByRole('button', { name: '逐字段合并后保存', exact: true }).click()

    // Keep local body, adopt server result and observation
    const bodyDiffCard = conflictPanel.locator('[data-diff-field="body"]')
    await bodyDiffCard.getByText('保留本机', { exact: true }).click()

    const resultDiffCard = conflictPanel.locator('[data-diff-field="section:result"]')
    await resultDiffCard.getByText('采用最新', { exact: true }).click()

    const observationDiffCard = conflictPanel.locator('[data-diff-field="section:observation"]')
    await observationDiffCard.getByText('采用最新', { exact: true }).click()

    await conflictPanel.getByRole('button', { name: '确认合并并保存', exact: true }).click()

    // VERSION_CONFLICT resolves cleanly to v4
    await expect(conflictPanel).toBeHidden()
    await expect(page.getByTestId('detail-code-badge')).toContainText('E-018 · v4')
    await expect(page.getByTestId('detail-save-notice')).toContainText('逐字段合并并保存至 v4')

    const finalLog = await readDetailLog(page)
    expect(finalLog.versionConflictResolutions.map((r) => r.strategy)).toEqual([
      'save_as_new',
      'merge_fields',
    ])
    expect(finalLog.saves).toHaveLength(1)
    expect(finalLog.saves[0]!.baseVersion).toBe(3)
    expect(finalLog.saves[0]!.changes.body).toBe(localBody)
    expect(finalLog.disputeResolutions).toHaveLength(1)
    expect(finalLog.disputeResolutions[0]!.action).toBe('defer')

    // Remaining disputes MUST NOT be silently auto-resolved or hidden!
    await expect(disputePanel).toBeVisible()
    await expect(potentialDisputeCard).toBeVisible()
    await expect(potentialDisputeCard).toHaveAttribute('data-dispute-status', 'deferred')
    await expect(potentialDisputeCard).toContainText('-1.40 V')
    await expect(potentialDisputeCard).toContainText('-1.50 V')
    await expect(tempDisputeCard).toBeVisible()
    await expect(tempDisputeCard).toHaveAttribute('data-dispute-status', 'open')
    await expect(tempDisputeCard).toContainText('未决争议（不参与汇总比较）')

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('synchronously wipes stale edits, validation errors, conflicts, and open dialogs on organizeKey and recordKey switches', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountOrganizeHarness(page, { organizeKey: 'org-scope-a' })

    // 1. OrganizeView: create dirty edits, trigger validation error, and open Undo Dialog
    const part1Body = page.getByLabel('正文内容（条目 #1，必填）')
    const splitReasonInput = page.getByLabel('拆分说明（选填）')
    await splitReasonInput.fill('旧 organizeKey 未提交拆分说明')
    await page.getByRole('button', { name: '执行拆分', exact: true }).click()
    await expect(page.getByTestId('organize-validation-alert')).toBeVisible()

    await part1Body.fill('旧 organizeKey 未提交正文草稿')
    await page
      .getByRole('button', {
        name: '查看撤销影响：合并 IN-2026-0414-01 与 E-2026-0412-01（存在后续依赖，需补偿确认）',
      })
      .click()
    await expectDialogOpen(page, '撤销影响预览与确认')

    // Synchronous organizeKey switch
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g05Organize?.setState({ organizeKey: 'org-scope-b' })
    })

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByTestId('organize-validation-alert')).toHaveCount(0)
    await expect(page.getByLabel('正文内容（条目 #1，必填）')).toHaveValue('')
    await expect(page.getByLabel('拆分说明（选填）')).toHaveValue('')
    await expect(page.locator('section[aria-label="人工整理视图"]')).toHaveAttribute(
      'data-organize-identity',
      /org-scope-b/,
    )

    // 2. RecordDetailView: create dirty edit, open event composer with validation error, inject conflict, open restore Dialog
    await remountDetailHarness(page, { recordKey: 'detail-e018' })

    await page.getByLabel('自由正文', { exact: true }).fill('旧 recordKey E-018 脏编辑内容')
    await page.getByRole('button', { name: '追加事件', exact: true }).click()
    await page.getByRole('button', { name: '提交追加事件', exact: true }).click()
    await expect(
      page.getByTestId('detail-events-section').getByText('请填写追加事件的说明或回传内容。'),
    ).toBeVisible()

    await page.getByRole('button', { name: '注入三方版本冲突', exact: true }).click()
    await expect(page.locator('[data-conflict-panel="version-conflict"]')).toBeVisible()

    await page.getByRole('button', { name: '恢复到此版本 v1', exact: true }).click()
    const restoreDialog = await expectDialogOpen(page, '恢复至历史版本 v1')
    await restoreDialog
      .getByLabel('恢复原因（必填，1 至 4096 个字符）')
      .fill('旧 recordKey 打开中对话框草稿')

    // Synchronous recordKey switch via harness toolbar button (switches to R-004)
    // Also verify switching synchronously via setState even if parent left stale versionConflict reference
    await page.evaluate(async () => {
      const modUrl = new URL('/src/views/detail/harness.ts', window.location.origin).href
      const mod = (await import(modUrl)) as DetailHarnessApi
      ;(window as HarnessWindow).__g05Detail?.setState({
        record: mod.DEFAULT_HARNESS_RECORD_R004,
        recordKey: 'detail-r004',
        displayCode: 'R-004',
        title: 'R-004 电化学工作站-2号机预约',
        sources: [],
        revisions: [],
        disputes: [],
        // Intentionally omit versionConflict override so same stale object reference stays in props!
      })
    })

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.locator('[data-conflict-panel="version-conflict"]')).toHaveCount(0)
    await expect(page.getByRole('form', { name: '追加事件表单' })).toHaveCount(0)
    await expect(page.getByTestId('detail-code-badge')).toContainText('R-004 · v1')
    await expect(page.getByTestId('detail-non-runnable-notice')).toBeVisible()
    await expect(page.getByTestId('occurred-unknown-display')).toBeVisible()
    await expect(page.getByLabel('自由正文', { exact: true })).toHaveValue(
      '预约电化学工作站-2号机用于下周 B组补充扫描（尚未确定实际实验日）。',
    )
    await expect(page.getByTestId('save-record-btn')).toBeDisabled()

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})
