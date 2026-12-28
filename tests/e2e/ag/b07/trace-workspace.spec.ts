// Smoke-safe Playwright Microsoft Edge E2E suite for B07 (TraceWorkspace + reverse trace service).
// Compatible with `npm run smoke`: NO PostgreSQL, NO hardcoded port, uses Playwright baseURL `/`
// and dynamic ES module import of the dev harness.
import { expect, test, type Page } from '@playwright/test'
import type * as TraceHarnessModule from '../../../../web/src/features/trace/harness.ts'

type TraceHarnessApi = typeof TraceHarnessModule

type B07HarnessWindow = Window & {
  __b07Trace?: ReturnType<TraceHarnessApi['mountTraceWorkspaceHarness']> | undefined
}

const TRACE_HARNESS_PATH = '/src/features/trace/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

const CONSOLE_SECRET_PATTERNS = [
  /bearer\s+[a-z0-9._-]+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\./,
  /\btoken\s*[:=]\s*\S+/i,
  /\bpassword\s*[:=]\s*\S+/i,
  /\bsecret\s*[:=]\s*\S+/i,
] as const

const ID = (n: number) => '00000000-0000-4000-b000-' + String(n).padStart(12, '0')
const FID_1_KEY = `source/${ID(1)}/1`
const FID_2_KEY = `source/${ID(2)}/1`
const BLEND_KEY = `file/${ID(101)}/1`
const STATION_KEY = `file/${ID(301)}/1`
const CROSS_SPACE_KEY = `source/${ID(999)}/1`
const CORRUPT_KEY = `source/${ID(998)}/1`
const DUAL_ANALYSIS_KEY = `sample/${ID(701)}/1`
const TRUNCATED_DEPTH_KEY = `sample/${ID(801)}/26`
const ANALYSIS_ID = ID(9)
const SAMPLE_L18_ID = ID(5)

function attachPageGuards(page: Page) {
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
    assertClean() {
      expect(apiWrites, 'Expected zero write requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      for (const entry of consoleMessages) {
        for (const pattern of CONSOLE_SECRET_PATTERNS) {
          expect(entry, `Unexpected secret pattern in console: ${entry}`).not.toMatch(pattern)
        }
      }
    },
  }
}

async function mountTraceHarness(
  page: Page,
  options: TraceHarnessModule.MountTraceHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as B07HarnessWindow
      win.__b07Trace?.unmount()
      win.__b07Trace = undefined
      const mod = (await import(new URL(modulePath, window.location.origin).href)) as TraceHarnessApi
      const existing = document.getElementById('root')
      const fresh = document.createElement('div')
      fresh.id = 'root'
      if (existing) existing.replaceWith(fresh)
      else document.body.replaceChildren(fresh)
      win.__b07Trace = mod.mountTraceWorkspaceHarness(fresh, opts)
    },
    { modulePath: TRACE_HARNESS_PATH, opts: options },
  )
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  expect(
    overflow.scrollWidth,
    `Horizontal overflow at ${label}: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
  ).toBeLessThanOrEqual(overflow.clientWidth + 1)
}

test.describe('B07 Reverse Trace Workspace Microsoft Edge verification (AC14, AC15, AC19)', () => {
  test('fid #1 vs same-name fid #2, sample state-at-use pinning, analysis explicit selection, split+blend dual paths, and no-sample truncated station', async ({
    page,
  }) => {
    const guards = attachPageGuards(page)
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')
    await mountTraceHarness(page, { initialAccount: 'account-a', initialTargetKey: FID_1_KEY })

    // 1. fid #1 traces strictly back to L-18 v2 (取样后) -> E-018 -> T-18 (使用时) -> P-06 without substituting L-18 v3
    await expect(page.getByTestId('trace-workspace')).toBeVisible()
    const path0 = page.locator('[data-trace-path-index="0"]')
    await expect(path0).toContainText('fid')
    await expect(path0).toContainText('初测')
    await expect(path0).toContainText('L-18')
    await expect(path0).toContainText('取样后')
    await expect(path0).toContainText('E-018')
    await expect(path0).toContainText('T-18')
    await expect(path0).toContainText('使用时')
    await expect(path0).toContainText('P-06')
    await expect(path0).not.toContainText('转移后')

    // Sample states distinguish onReversePath (v2 取样后) vs related later state (v3 转移后)
    await expect(page.getByTestId(`trace-sample-${SAMPLE_L18_ID}-v2`)).toHaveAttribute(
      'data-on-reverse-path',
      'true',
    )
    await expect(page.getByTestId(`trace-sample-${SAMPLE_L18_ID}-v3`)).toHaveAttribute(
      'data-on-reverse-path',
      'false',
    )

    // Same-name disambiguation panel separates both fid nodes
    const sameNamePanel = page.getByTestId('trace-same-name-panel')
    await expect(sameNamePanel).toContainText('同名标签：fid')
    await expect(sameNamePanel).toContainText('…0001/v1')
    await expect(sameNamePanel).toContainText('…0002/v1')

    // Analysis versions start unselected; user explicitly picks v1 (sees newer notice) then v2
    await expect(page.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`)).toContainText(
      '未选定采用版本',
    )
    await page.getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v1`).click()
    await expect(page.getByTestId(`trace-analysis-newer-notice-${ANALYSIS_ID}`)).toContainText(
      '存在更新版本 v2',
    )
    await page.getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`).click()
    await expect(page.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`)).toContainText(
      '已选定采用版本：v2',
    )

    // Clicking a node in the path opens the node inspector
    await path0.locator(`[data-trace-key="sample/${SAMPLE_L18_ID}/2"]`).click()
    await expect(page.getByTestId('trace-node-inspector')).toContainText('取样后')
    await expect(page.getByTestId('trace-harness-status')).toContainText('L-18')

    // 2. Same-name fid #2 (source/…0002/v1) traces through 重测 -> L-18 v3 (转移后) -> L-18 v2 (取样后) -> E-018 -> T-18 -> P-06
    await page.getByTestId(`trace-target-${FID_2_KEY}`).click()
    await expect(page.getByTestId('trace-root-summary')).toContainText('…0002')
    const fid2Path = page.locator('[data-trace-path-index="0"]')
    await expect(fid2Path).toContainText('重测')
    await expect(fid2Path).toContainText('转移后')
    await expect(fid2Path).toContainText('取样后')
    await expect(fid2Path).toContainText('E-018')
    await expect(fid2Path).toContainText('P-06')

    // 3. Split + blend diamond preserves BOTH valid reverse paths back to 母液 v4 -> 合成批次
    await page.getByTestId(`trace-target-${BLEND_KEY}`).click()
    await expect(page.getByTestId('trace-paths-section')).toContainText('共 2 条有效反向路径')
    const blendPath0 = page.locator('[data-trace-path-index="0"]')
    const blendPath1 = page.locator('[data-trace-path-index="1"]')
    await expect(blendPath0).toContainText('分装 A')
    await expect(blendPath0).toContainText('母液')
    await expect(blendPath0).toContainText('合成批次')
    await expect(blendPath1).toContainText('分装 B')
    await expect(blendPath1).toContainText('母液')
    await expect(blendPath1).toContainText('合成批次')

    // 4. Station no-sample partial trace: truncated banner, snapshot boundary (never 已追溯至起点 / 已达下游末端), no-sample banner, missing badge, downstream context, ZERO sample nodes
    await page.getByTestId(`trace-target-${STATION_KEY}`).click()
    await expect(page.getByTestId('trace-truncated-banner')).toBeVisible()
    await expect(page.getByTestId('trace-no-sample-banner')).toBeVisible()
    await expect(page.getByTestId('trace-root-summary')).toContainText('原件缺失')
    await expect(page.getByTestId('trace-paths-section')).toContainText('快照内边界')
    await expect(page.getByTestId('trace-paths-section')).not.toContainText('已追溯至起点')
    await expect(page.getByTestId('trace-downstream-section')).toContainText('站点计算')
    await expect(page.getByTestId('trace-downstream-section')).toContainText('计算结果')
    await expect(page.getByTestId('trace-downstream-section')).toContainText('快照内边界')
    await expect(page.getByTestId('trace-downstream-section')).not.toContainText('已达下游末端')
    await expect(page.locator('[data-trace-kind="sample"]')).toHaveCount(0)

    // 5. Dual same-label, same-version, same-last-4-UUID analyses show full UUIDs & distinct input measurements
    await page.getByTestId(`trace-target-${DUAL_ANALYSIS_KEY}`).click()
    const a1Id = '11111111-1111-4000-8000-000000001234'
    const a2Id = '22222222-2222-4000-8000-000000001234'
    await expect(page.getByTestId(`trace-analysis-full-id-${a1Id}`)).toHaveText(a1Id)
    await expect(page.getByTestId(`trace-analysis-full-id-${a2Id}`)).toHaveText(a2Id)
    await expect(page.getByTestId(`trace-analysis-inputs-${a1Id}`)).toContainText('初测')
    await expect(page.getByTestId(`trace-analysis-inputs-${a2Id}`)).toContainText('重测')

    // 6. Depth-24 truncated chain S@2..S@26 (root v26, truncated=true) shows 快照内边界 and NEVER 已追溯至起点
    await page.getByTestId(`trace-target-${TRUNCATED_DEPTH_KEY}`).click()
    await expect(page.getByTestId('trace-truncated-banner')).toBeVisible()
    await expect(page.getByTestId('trace-paths-section')).toContainText('快照内边界')
    await expect(page.getByTestId('trace-paths-section')).not.toContainText('已追溯至起点')

    guards.assertClean()
  })

  test('Cross-space 404, corrupt INVALID_GRAPH guard, and account-switch stale-reply race protection', async ({
    page,
  }) => {
    const guards = attachPageGuards(page)
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')
    await mountTraceHarness(page, {
      initialAccount: 'account-a',
      initialTargetKey: FID_1_KEY,
      slowDelayMs: 450,
      initialSlowMode: false,
    })

    await expect(page.locator('[data-trace-path-index="0"]')).toContainText('P-06')

    // 1. Cross-space / absent ref -> safe 404 without leaking other spaces
    await page.getByTestId(`trace-target-${CROSS_SPACE_KEY}`).click()
    await expect(page.getByTestId('trace-not-found')).toBeVisible()
    await expect(page.getByTestId('trace-paths-section')).toHaveCount(0)

    // 2. Corrupt/malformed snapshot -> safe INVALID_GRAPH error without rendering corrupt nodes
    await page.getByTestId(`trace-target-${CORRUPT_KEY}`).click()
    await expect(page.getByTestId('trace-error')).toBeVisible()
    await expect(page.getByTestId('trace-paths-section')).toHaveCount(0)

    // 3. Stale-reply race: start slow load under account-a, immediately switch to account-b
    await page.getByTestId('trace-harness-slow-toggle').click()
    await page.getByTestId(`trace-target-${BLEND_KEY}`).click()
    await expect(page.getByTestId('trace-loading')).toBeVisible()
    await page.getByTestId('trace-harness-account-b').click()

    // Wait for account-b to settle AND exceed the old 450ms delay so any uncancelled stale response would have arrived
    await expect(page.getByTestId('trace-workspace')).toHaveAttribute('data-scope-id', 'account-b')
    await expect(page.getByTestId('trace-workspace')).toContainText('账号 B 独立配置原件')
    await page.waitForTimeout(650)

    // Account A's blend data must NEVER contaminate Account B
    await expect(page.getByTestId('trace-workspace')).toContainText('账号 B 独立配置原件')
    await expect(page.getByTestId('trace-workspace')).not.toContainText('分装 A')
    await expect(page.getByTestId('trace-workspace')).not.toContainText('合批后测量')
    await expect(page.getByTestId('trace-workspace')).not.toContainText('L-18')

    // Account B explicitly requesting Account A's fid #1 receives 404 NOT_FOUND
    await page.getByTestId(`trace-target-${FID_1_KEY}`).click()
    await expect(page.getByTestId('trace-not-found')).toBeVisible()

    guards.assertClean()
  })

  test('Responsive 360 / 390 / 768 / 1366 viewports have zero horizontal overflow across sample, blend, and station traces', async ({
    page,
  }) => {
    const guards = attachPageGuards(page)
    await page.goto('/')

    for (const vp of RESPONSIVE_VIEWPORTS) {
      await page.setViewportSize(vp)

      await mountTraceHarness(page, { initialAccount: 'account-a', initialTargetKey: FID_1_KEY })
      await expect(page.locator('[data-trace-path-index="0"]')).toContainText('P-06')
      await assertNoHorizontalOverflow(page, `TraceWorkspace(fid1)@${vp.width}x${vp.height}`)

      await page.getByTestId(`trace-target-${BLEND_KEY}`).click()
      await expect(page.getByTestId('trace-paths-section')).toContainText('共 2 条有效反向路径')
      await assertNoHorizontalOverflow(page, `TraceWorkspace(blend)@${vp.width}x${vp.height}`)

      await page.getByTestId(`trace-target-${STATION_KEY}`).click()
      await expect(page.getByTestId('trace-no-sample-banner')).toBeVisible()
      await assertNoHorizontalOverflow(page, `TraceWorkspace(station)@${vp.width}x${vp.height}`)

      await page.getByTestId(`trace-target-${DUAL_ANALYSIS_KEY}`).click()
      await expect(
        page.getByTestId('trace-analysis-full-id-11111111-1111-4000-8000-000000001234'),
      ).toBeVisible()
      await assertNoHorizontalOverflow(page, `TraceWorkspace(dualAnalysis)@${vp.width}x${vp.height}`)
    }

    guards.assertClean()
  })
})
