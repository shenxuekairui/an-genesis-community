// Smoke-safe Playwright Microsoft Edge E2E suite for G12 (FilesView + SamplesView + modules/paths).
// Compatible with `npm run smoke`: NO PostgreSQL, NO hardcoded port, uses Playwright baseURL `/`
// and dynamic ES module import of dev harnesses.
import { expect, test, type Page } from '@playwright/test'
import type * as FilesHarnessModule from '../../../../web/src/views/files/harness.ts'
import type * as SamplesHarnessModule from '../../../../web/src/views/samples/harness.ts'

type FilesHarnessApi = typeof FilesHarnessModule
type SamplesHarnessApi = typeof SamplesHarnessModule

type G12HarnessWindow = Window & {
  __g12Files?: ReturnType<FilesHarnessApi['mountFilesViewHarness']> | undefined
  __g12Samples?: ReturnType<SamplesHarnessApi['mountSamplesViewHarness']> | undefined
}

const FILES_HARNESS_PATH = '/src/views/files/harness.ts'
const SAMPLES_HARNESS_PATH = '/src/views/samples/harness.ts'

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

async function mountFilesHarness(
  page: Page,
  options: FilesHarnessModule.MountFilesHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as G12HarnessWindow
      win.__g12Files?.unmount()
      win.__g12Files = undefined
      win.__g12Samples?.unmount()
      win.__g12Samples = undefined
      const mod = (await import(new URL(modulePath, window.location.origin).href)) as FilesHarnessApi
      const existing = document.getElementById('root')
      const fresh = document.createElement('div')
      fresh.id = 'root'
      if (existing) existing.replaceWith(fresh)
      else document.body.replaceChildren(fresh)
      win.__g12Files = mod.mountFilesViewHarness(fresh, opts)
    },
    { modulePath: FILES_HARNESS_PATH, opts: options },
  )
}

async function mountSamplesHarness(
  page: Page,
  options: SamplesHarnessModule.MountSamplesHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as G12HarnessWindow
      win.__g12Files?.unmount()
      win.__g12Files = undefined
      win.__g12Samples?.unmount()
      win.__g12Samples = undefined
      const mod = (await import(new URL(modulePath, window.location.origin).href)) as SamplesHarnessApi
      const existing = document.getElementById('root')
      const fresh = document.createElement('div')
      fresh.id = 'root'
      if (existing) existing.replaceWith(fresh)
      else document.body.replaceChildren(fresh)
      win.__g12Samples = mod.mountSamplesViewHarness(fresh, opts)
    },
    { modulePath: SAMPLES_HARNESS_PATH, opts: options },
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

test.describe('G12 FilesView & SamplesView Microsoft Edge verification (AC14, AC15, AC19, AC20)', () => {
  test('FilesView: same-name hierarchy, permission denied, no-real-path/fakepath refusal, paste fallback, ambiguity staging, and external relocation', async ({
    page,
  }) => {
    const guards = attachPageGuards(page)
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')
    await mountFilesHarness(page)

    await expect(page.getByTestId('files-view')).toBeVisible()
    await expect(page.getByTestId('summary-total')).toHaveText('6')
    await expect(page.getByTestId('summary-same-name')).toHaveText('1')
    await expect(page.getByTestId('summary-permission-denied')).toHaveText('1')
    await expect(page.getByTestId('summary-needs-manual')).toHaveText('1')
    await expect(page.getByTestId('summary-ambiguous')).toHaveText('2')

    // 1. Same-name files in distinct directories (NMR_L18/1/fid vs NMR_L18/2/fid) preserved in flat and tree views
    const card1 = page.locator('[data-entry-id="g12-nmr-1"]')
    const card2 = page.locator('[data-entry-id="g12-nmr-2"]')
    await expect(card1).toContainText('NMR_L18/1/fid')
    await expect(card2).toContainText('NMR_L18/2/fid')

    await page.getByRole('button', { name: '目录层级' }).click()
    const tree = page.getByTestId('files-tree-view')
    await expect(tree.locator('[data-tree-file="NMR_L18/1/fid"]')).toBeVisible()
    await expect(tree.locator('[data-tree-file="NMR_L18/2/fid"]')).toBeVisible()
    await page.getByRole('button', { name: '平面列表' }).click()

    // 2. Permission-denied and C:\fakepath\ never fabricate absolute paths; inline recovery validates input
    const fakeCard = page.locator('[data-entry-id="g12-fakepath"]')
    await expect(fakeCard).toContainText('未取得真实本机路径（未编造绝对路径）')
    const fakeInput = page.getByTestId('manual-locator-input-g12-fakepath')
    await fakeInput.fill('../illegal/path.tif')
    await fakeCard.getByRole('button', { name: /保存手工位置/ }).click()
    await expect(fakeCard.getByRole('alert')).toContainText('..')

    await fakeInput.fill('D:/Imaging/2026/gel_scan_raw.tif')
    await fakeCard.getByRole('button', { name: /保存手工位置/ }).click()
    await expect(page.getByTestId('summary-needs-manual')).toHaveText('0')

    // 3. Ambiguity staging resolves explicitly by (targetKind, targetId) without auto-merging
    const ambCard1 = page.locator('[data-ambiguity-id="g12-nmr-1"]')
    await expect(ambCard1).toContainText('待裁决（未自动合并）')
    await ambCard1.getByRole('button', { name: '选定归属：样品 · L-18（B 组苹果酸电解）' }).click()
    await expect(page.getByTestId('summary-ambiguous')).toHaveText('1')
    await expect(page.getByTestId('harness-status')).toContainText('select_candidate:sample:run-e018-l18')

    const ambCard2 = page.locator('[data-ambiguity-id="g12-nmr-2"]')
    await ambCard2.getByRole('button', { name: /暂存为未关联/ }).click()
    await expect(page.getByTestId('summary-ambiguous')).toHaveText('0')

    // 4. Manual path paste fallback isolates bad lines (../ and ./C:/fakepath/) while keeping valid pasted path
    await page.getByLabel('粘贴文件或目录路径列表').fill('NMR_L18/3/fid\n../bad/escape.raw\n./C:/fakepath/disguised.raw')
    await page.getByRole('button', { name: '解析粘贴路径' }).click()
    await expect(page.getByTestId('summary-total')).toHaveText('9')
    await page.getByRole('button', { name: '无效条目' }).click()
    await expect(page.locator('[data-entry-id]')).toHaveCount(2)
    await expect(page.locator('[data-entry-id]').nth(1)).toContainText('fakepath')
    await page.getByRole('button', { name: '全部' }).first().click()

    // 5. External other-device notice, reverse trace, and missing-link relocation dialog preserving history & expectedVersion
    const otherDevice = page.locator('[data-existing-file-id="ext-bruker-other-device"]')
    await expect(otherDevice).toContainText('需在原设备打开')
    await otherDevice.getByRole('button', { name: /反向追溯/ }).click()
    await expect(page.getByTestId('harness-status')).toContainText('trace:ext-bruker-other-device')

    const missingCard = page.locator('[data-existing-file-id="ext-missing-nas"]')
    await missingCard.getByRole('button', { name: /重新定位/ }).click()
    const relocateDialog = page.getByRole('dialog')
    const newLoc = relocateDialog.getByLabel('新文件位置（必填）')
    await newLoc.fill('//lab-nas/../escape/T18.tif')
    await relocateDialog.getByRole('button', { name: '确认重新定位' }).click()
    await expect(relocateDialog.getByRole('alert')).toContainText('..')

    await newLoc.fill('//lab-nas/archive/2026/T18_surface_50kx.tif')
    await relocateDialog.getByRole('button', { name: '确认重新定位' }).click()
    await expect(missingCard).toContainText('位置变更历史（2 条）')
    await expect(page.getByTestId('harness-status')).toContainText('relocated:ext-missing-nas:v2:')

    // 6. AC20 multi-photo order & TWO distinct observation dates separate from capture and sync dates
    await expect(page.getByTestId('entry-g12-ac20-photo-1-captured')).toContainText('2026-12-20T08:15:00+08:00')
    await expect(page.getByTestId('entry-g12-ac20-photo-1-occurred')).toContainText('2026-12-19')
    await expect(page.getByTestId('entry-g12-ac20-photo-1-synced')).toContainText('2026-12-21T19:40:00+08:00')
    await expect(page.getByTestId('entry-g12-ac20-photo-2-occurred')).toContainText('2026-12-20')
    await expect(page.getByTestId('entry-g12-ac20-photo-2-synced')).toContainText('2026-12-21T19:42:00+08:00')

    guards.assertClean()
  })

  test('SamplesView: historical state pinning, repeated sample usages, analysis version selection, multi-path reverse trace, and no-sample AC19/AC20', async ({
    page,
  }) => {
    const guards = attachPageGuards(page)
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')
    await mountSamplesHarness(page, { initialMode: 'sample' })

    // 1. Same sample used twice across two runs with distinct historical states
    await expect(page.getByTestId('repeated-usage-badge')).toContainText('同样品多次输入')
    const usage1 = page.getByTestId('usage-item-use-e018')
    await usage1.getByRole('button', { name: /回到当时状态/ }).click()
    await expect(page.getByTestId('historical-pin-banner')).toContainText('正在查看历史状态：v2 · 取样后')
    await page.getByTestId('historical-pin-banner').getByRole('button', { name: '返回当前状态' }).click()
    await expect(page.getByTestId('historical-pin-banner')).toHaveCount(0)

    // 2. Consumption confirmation dialog guard (R09): cancel & Escape leave sample unconfirmed, confirm marks confirmed
    await expect(page.getByTestId('sample-consumed-badge')).toHaveCount(0)
    await page.getByRole('button', { name: '确认消耗' }).click()
    const consumeDialog = page.getByRole('dialog')
    await expect(consumeDialog).toBeVisible()
    await consumeDialog.getByRole('button', { name: '取消' }).click()
    await expect(page.getByTestId('sample-consumed-badge')).toHaveCount(0)

    await page.getByRole('button', { name: '确认消耗' }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('sample-consumed-badge')).toHaveCount(0)

    await page.getByRole('button', { name: '确认消耗' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '确认已消耗' }).click()
    await expect(page.getByTestId('sample-consumed-badge')).toContainText('已确认消耗')

    // 3. Measurements: 初测 vs 重测 & explicit analysis version choice (never auto-select latest)
    const firstMeas = page.getByTestId('measurement-item-00000000-0000-4000-b000-000000000003')
    await expect(firstMeas).toContainText('未选定采用版本')
    await firstMeas.getByRole('button', { name: /v1 处理/ }).click()
    await expect(firstMeas).toContainText('存在更新版本 v2')
    await firstMeas.getByRole('button', { name: /v2 重新处理/ }).click()
    await expect(firstMeas).toContainText('已选定采用版本：v2 · 重新处理')

    // 4. Real-root separated reverse trace: source/1 (fid) does NOT mix file/101 blend paths;
    // switching to file/101 shows both split/blend branches cleanly.
    const mainPath = page.getByTestId('trace-path-path-l18-main')
    await expect(mainPath).toContainText('L-18')
    await expect(mainPath).toContainText('E-018')
    await expect(mainPath).toContainText('T-18')
    await expect(mainPath).toContainText('P-06')
    await expect(page.getByTestId('trace-path-path-blend-a')).toHaveCount(0)
    await expect(page.getByTestId('trace-path-path-blend-b')).toHaveCount(0)

    await page.getByRole('button', { name: '溯源起点：合批同名原件（file/101）' }).click()
    await expect(page.getByTestId('trace-path-path-l18-main')).toHaveCount(0)
    await expect(page.getByTestId('trace-path-path-blend-a')).toContainText('分装 A')
    await expect(page.getByTestId('trace-path-path-blend-b')).toContainText('分装 B')

    // 5. Switch to no-sample task mode (AC19 compute & AC20 TWO distinct observation days)
    await page.getByRole('button', { name: '切换至无样品任务（AC19/AC20）' }).click()
    await expect(page.getByTestId('no-sample-context-banner')).toContainText('不补造样品节点')
    await expect(page.getByTestId('reverse-trace-truncated-banner')).toContainText('部分追溯结果')
    await expect(page.getByTestId('reverse-trace-section')).not.toContainText('完整链路')
    await expect(page.getByTestId('reverse-trace-downstream-section')).toContainText('站点计算')
    await expect(page.getByTestId('reverse-trace-downstream-section')).toContainText('计算结果')

    // Day 1 (2026-04-11) & Day 2 (2026-04-12) ordered AC20 photos both distinct from 2026-04-13 sync date
    const day1Photos = page.getByTestId('ordered-photos-obs-ac20-field').getByRole('listitem')
    await expect(day1Photos).toHaveCount(2)
    await expect(day1Photos.nth(0)).toContainText('site-s04-sensor-01.jpg')
    await expect(day1Photos.nth(1)).toContainText('site-s04-panel-02.jpg')
    await expect(day1Photos.nth(0)).toContainText('2026-04-11')
    await expect(day1Photos.nth(0)).toContainText('2026-04-13')

    const day2Photos = page.getByTestId('ordered-photos-obs-ac20-field-day2').getByRole('listitem')
    await expect(day2Photos).toHaveCount(2)
    await expect(day2Photos.nth(0)).toContainText('site-s04-day2-gauge-01.jpg')
    await expect(day2Photos.nth(1)).toContainText('site-s04-day2-sky-02.jpg')
    await expect(day2Photos.nth(0)).toContainText('2026-04-12')
    await expect(day2Photos.nth(0)).toContainText('2026-04-13')

    // Zero sample nodes in reverse trace
    await expect(page.locator('[data-trace-kind="sample"]')).toHaveCount(0)

    guards.assertClean()
  })

  test('Responsive 360 / 390 / 768 / 1366 viewports have zero horizontal overflow on both FilesView and SamplesView', async ({
    page,
  }) => {
    const guards = attachPageGuards(page)
    await page.goto('/')

    for (const vp of RESPONSIVE_VIEWPORTS) {
      await page.setViewportSize(vp)

      await mountFilesHarness(page)
      await expect(page.getByTestId('files-view')).toBeVisible()
      await assertNoHorizontalOverflow(page, `FilesView@${vp.width}x${vp.height}`)

      await mountSamplesHarness(page, { initialMode: 'sample' })
      await expect(page.getByTestId('samples-view')).toBeVisible()
      await assertNoHorizontalOverflow(page, `SamplesView(sample)@${vp.width}x${vp.height}`)

      await mountSamplesHarness(page, { initialMode: 'no_sample' })
      await expect(page.getByTestId('samples-view')).toBeVisible()
      await expect(page.getByTestId('no-sample-context-banner')).toBeVisible()
      await assertNoHorizontalOverflow(page, `SamplesView(no_sample)@${vp.width}x${vp.height}`)
    }

    guards.assertClean()
  })
})
