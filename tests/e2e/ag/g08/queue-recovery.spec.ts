import { expect, test, type Locator, type Page } from '@playwright/test'
import type * as QueueHarnessModule from '../../../../web/src/views/queue/harness.ts'
import type * as RecoveryHarnessModule from '../../../../web/src/views/recovery/harness.ts'

type QueueHarnessApi = typeof QueueHarnessModule
type QueueHarnessHandle = ReturnType<QueueHarnessApi['mountQueueViewHarness']>
type RecoveryHarnessApi = typeof RecoveryHarnessModule
type RecoveryHarnessHandle = ReturnType<RecoveryHarnessApi['mountRecoveryViewHarness']>

type HarnessWindow = Window & {
  __g08Queue?: QueueHarnessHandle | undefined
  __g08Recovery?: RecoveryHarnessHandle | undefined
}

const QUEUE_HARNESS_PATH = '/src/views/queue/harness.ts'
const RECOVERY_HARNESS_PATH = '/src/views/recovery/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640, narrow: true },
  { width: 390, height: 844, narrow: true },
  { width: 768, height: 900, narrow: false },
  { width: 1366, height: 900, narrow: false },
] as const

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
    if (win.__g08Queue) {
      win.__g08Queue.unmount()
      win.__g08Queue = undefined
    }
    if (win.__g08Recovery) {
      win.__g08Recovery.unmount()
      win.__g08Recovery = undefined
    }
  })
}

async function remountQueueHarness(
  page: Page,
  options: QueueHarnessModule.MountQueueHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g08Queue) {
        win.__g08Queue.unmount()
        win.__g08Queue = undefined
      }
      if (win.__g08Recovery) {
        win.__g08Recovery.unmount()
        win.__g08Recovery = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as QueueHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g08Queue = mod.mountQueueViewHarness(freshRoot, opts)
    },
    { modulePath: QUEUE_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('queue-view')).toBeVisible()
}

async function mountQueueHarness(
  page: Page,
  options: QueueHarnessModule.MountQueueHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountQueueHarness(page, options)
  return guards
}

async function remountRecoveryHarness(
  page: Page,
  options: RecoveryHarnessModule.MountRecoveryHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g08Queue) {
        win.__g08Queue.unmount()
        win.__g08Queue = undefined
      }
      if (win.__g08Recovery) {
        win.__g08Recovery.unmount()
        win.__g08Recovery = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as RecoveryHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g08Recovery = mod.mountRecoveryViewHarness(freshRoot, opts)
    },
    { modulePath: RECOVERY_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('recovery-view')).toBeVisible()
}

async function mountRecoveryHarness(
  page: Page,
  options: RecoveryHarnessModule.MountRecoveryHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountRecoveryHarness(page, options)
  return guards
}

async function readQueueLog(page: Page): Promise<QueueHarnessModule.QueueHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g08Queue
    if (!handle) throw new Error('Missing window.__g08Queue handle')
    return JSON.parse(JSON.stringify(handle.log)) as QueueHarnessModule.QueueHarnessEventLog
  })
}

async function readRecoveryLog(
  page: Page,
): Promise<RecoveryHarnessModule.RecoveryHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g08Recovery
    if (!handle) throw new Error('Missing window.__g08Recovery handle')
    return JSON.parse(
      JSON.stringify(handle.log),
    ) as RecoveryHarnessModule.RecoveryHarnessEventLog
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
      const dialogAncestor = el.closest('dialog')
      if (dialogAncestor && !dialogAncestor.open) return false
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
  if (options.expectInputs) {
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

test.describe('G08 responsive layout, touch targets, and 16px input typography across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`QueueView meets responsive layout, touch targets, and zero-overflow invariants at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountQueueHarness(page)

      await expect(page.getByTestId('queue-scope-summary')).toBeVisible()
      await expect(page.getByTestId('queue-filter-bar')).toBeVisible()
      await expect(page.getByTestId('queue-item-list')).toBeVisible()

      // Verify scope contrast grid layout: stacked on narrow (<768px), side-by-side on wide (>=768px)
      const localCardBox = await page.getByTestId('scope-card-local').boundingBox()
      const cloudCardBox = await page.getByTestId('scope-card-cloud').boundingBox()
      expect(localCardBox).not.toBeNull()
      expect(cloudCardBox).not.toBeNull()
      if (viewport.narrow) {
        expect(cloudCardBox!.y).toBeGreaterThanOrEqual(localCardBox!.y + localCardBox!.height - 2)
      } else {
        expect(cloudCardBox!.x).toBeGreaterThanOrEqual(localCardBox!.x + localCardBox!.width - 2)
        expect(Math.abs(cloudCardBox!.y - localCardBox!.y)).toBeLessThanOrEqual(4)
      }

      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="queue-view"]', {
        expectInputs: false,
      })

      // Open destructive discard dialog and audit dialog touch targets & zero overflow
      await page
        .getByRole('button', { name: '放弃本机未传项：E-019 离线现场快记（pH 4.2 对照）' })
        .click()
      await expectDialogOpen(page, '确认放弃本机未传项')
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="queue-view"]', {
        expectInputs: false,
      })
      await page.keyboard.press('Escape')
      await expect(page.locator('dialog[open]')).toHaveCount(0)

      await unmountAllHarnesses(page)
      guards.assertClean()
    })

    test(`RecoveryView (all 3 tabs: Trash, Backup, Restore Preflight) meets responsive layout, touch targets, and 16px input font invariants at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountRecoveryHarness(page)

      const tablist = page.getByRole('tablist', { name: '回收、备份与恢复功能区' })
      await expect(tablist).toBeVisible()

      // Tab 1: Trash & Delete Impact Protection
      await expect(page.getByTestId('recovery-panel-trash')).toBeVisible()
      await expect(page.getByTestId('delete-impact-preview')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="recovery-view"]', {
        expectInputs: false,
      })

      // Tab 2: Private Space Backup
      await tablist.getByRole('tab', { name: /私有空间备份/ }).click()
      await expect(page.getByTestId('recovery-panel-backup')).toBeVisible()
      await expect(page.getByTestId('local-unsynced-gap')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="recovery-view"]', {
        expectInputs: false,
      })

      // Tab 3: Empty-Space Restore Preflight (includes file input >= 44px height & >= 16px font)
      await tablist.getByRole('tab', { name: /空空间恢复预检/ }).click()
      await expect(page.getByTestId('recovery-panel-restore')).toBeVisible()
      await expect(page.getByTestId('restore-preflight-card')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="recovery-view"]', {
        expectInputs: true,
      })

      await unmountAllHarnesses(page)
      guards.assertClean()
    })
  }
})

test.describe('G08 QueueView AC04 honest partial/failure sync queue, discard Dialog, offline/session lockout, and queueKey reset', () => {
  test('distinguishes local-pending vs cloud-confirmed scope, renders honest partial progress without claiming synced, filters items, fires retry & external switch, and guards local discard via Dialog', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountQueueHarness(page)

    // 1. Scope summary contrast: 5 local unsynced vs 1 cloud confirmed
    const localCard = page.getByTestId('scope-card-local')
    const cloudCard = page.getByTestId('scope-card-cloud')
    await expect(localCard).toContainText('本机待传（不在云端备份内）')
    await expect(page.getByTestId('local-unsynced-count')).toHaveText('5')
    await expect(cloudCard).toContainText('已同步至云端（纳入云端备份）')
    await expect(page.getByTestId('cloud-confirmed-count')).toHaveText('1')

    // 2. Partial upload item displays slot breakdown & <progress> and NEVER claims "已完成" or "已同步"
    const partialCard = page.getByTestId('queue-item-q-partial-e018')
    await expect(partialCard).toBeVisible()
    await expect(partialCard).toHaveAttribute('data-save-state', 'partial')
    await expect(partialCard).toHaveAttribute('data-actually-complete', 'false')
    await expect(partialCard).toContainText('仅本机待传 · 未入云端备份')
    await expect(partialCard).toContainText('附件待传 1 项')
    await expect(partialCard).toContainText('附件核验进度：已核验 2 / 3 项（待传 1，失败 0）')

    const partialProgress = partialCard.locator('progress')
    await expect(partialProgress).toBeVisible()
    await expect(partialProgress).toHaveAttribute('value', '2')
    await expect(partialProgress).toHaveAttribute('max', '3')
    await expect(partialProgress).toHaveAttribute('data-tone', 'amber')

    await expect(partialCard.getByTestId('queue-slot-slot-e018-1')).toHaveAttribute(
      'data-slot-status',
      'verified',
    )
    await expect(partialCard.getByTestId('queue-slot-slot-e018-2')).toHaveAttribute(
      'data-slot-status',
      'verified',
    )
    await expect(partialCard.getByTestId('queue-slot-slot-e018-3')).toHaveAttribute(
      'data-slot-status',
      'pending',
    )

    const partialCardText = await partialCard.innerText()
    expect(partialCardText).not.toContain('已完成')
    expect(partialCardText).not.toContain('已同步')

    // 3. Filter buttons accurately filter items and counts
    const filterBar = page.getByTestId('queue-filter-bar')

    await filterBar.locator('[data-filter-id="partial"]').click()
    await expect(filterBar.locator('[data-filter-id="partial"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(page.locator('[data-testid="queue-item-list"] > li')).toHaveCount(1)
    await expect(partialCard).toBeVisible()

    await filterBar.locator('[data-filter-id="failed"]').click()
    await expect(page.locator('[data-testid="queue-item-list"] > li')).toHaveCount(2)
    await expect(page.getByTestId('queue-item-q-failed-net')).toBeVisible()
    await expect(page.getByTestId('queue-item-q-failed-quota')).toBeVisible()

    await filterBar.locator('[data-filter-id="conflict"]').click()
    await expect(page.locator('[data-testid="queue-item-list"] > li')).toHaveCount(1)
    await expect(page.getByTestId('queue-item-q-conflict-e018')).toBeVisible()
    await page.getByRole('button', { name: '查看差异：E-018 B 组电位核对修订（−1.40 V）' }).click()

    await filterBar.locator('[data-filter-id="synced"]').click()
    await expect(page.locator('[data-testid="queue-item-list"] > li')).toHaveCount(1)
    const syncedCard = page.getByTestId('queue-item-q-synced-p06')
    await expect(syncedCard).toHaveAttribute('data-actually-complete', 'true')
    await expect(syncedCard.getByRole('button', { name: /放弃本机未传项/ })).toHaveCount(0)

    await filterBar.locator('[data-filter-id="all"]').click()
    await expect(page.locator('[data-testid="queue-item-list"] > li')).toHaveCount(6)

    // 4. Single-item retry callback fires cleanly on network-interrupted item
    await page.getByRole('button', { name: '重试：E-017 电解采样补录与电极拍照' }).click()
    await expect(page.getByTestId('queue-item-q-failed-net')).toHaveAttribute(
      'data-actually-complete',
      'true',
    )
    await expect(page.getByTestId('local-unsynced-count')).toHaveText('4')
    await expect(page.getByTestId('cloud-confirmed-count')).toHaveText('2')

    // 5. Quota switch-to-external callback fires cleanly without losing local original metadata
    const quotaCard = page.getByTestId('queue-item-q-failed-quota')
    await expect(quotaCard).toContainText('服务器剩余空间不足')
    await expect(quotaCard).toContainText('改为仅登记位置')
    await page.getByRole('button', { name: '改为仅登记位置：L-18 核磁原始采集包（NMR_L18）' }).click()

    await expect(quotaCard).toContainText('共 2 项附件仅登记外部位置（不上传文件字节）')
    await expect(quotaCard.getByTestId('queue-slot-slot-nmr-1')).toHaveAttribute(
      'data-slot-status',
      'external_only',
    )
    await expect(quotaCard.getByTestId('queue-slot-slot-nmr-2')).toHaveAttribute(
      'data-slot-status',
      'external_only',
    )
    await expect(page.getByTestId('local-unsynced-count')).toHaveText('3')
    await expect(page.getByTestId('cloud-confirmed-count')).toHaveText('3')

    // 6. "放弃本机未传项" <dialog open>: safe initial focus on "取消", Escape restores focus without discarding, confirm discards cleanly
    const discardTrigger = page.getByRole('button', {
      name: '放弃本机未传项：E-019 离线现场快记（pH 4.2 对照）',
    })
    await discardTrigger.click()

    const discardDialog = await expectDialogOpen(page, '确认放弃本机未传项')
    const cancelBtn = discardDialog.getByRole('button', { name: '取消', exact: true })
    await expect(cancelBtn).toBeFocused()
    await expect(discardDialog).toContainText('永久丢失警告')
    await expect(discardDialog).toContainText('不会进入回收站')
    await expect(discardDialog).toContainText('云端已确认的历史记录不受此操作影响')

    // Escape closes without discarding and returns focus to trigger
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(discardTrigger).toBeFocused()
    await expect(page.getByTestId('queue-item-q-local-e019')).toBeVisible()
    expect((await readQueueLog(page)).discards).toEqual([])

    // Reopen and confirm discard
    await discardTrigger.click()
    const reopenedDialog = await expectDialogOpen(page, '确认放弃本机未传项')
    await expect(reopenedDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await reopenedDialog.getByTestId('confirm-discard-local-btn').click()

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByTestId('queue-item-q-local-e019')).toHaveCount(0)
    await expectFocusNotOnBody(page)
    await expect(page.getByTestId('local-unsynced-count')).toHaveText('2')

    const log = await readQueueLog(page)
    expect(log.conflictInspections).toEqual(['q-conflict-e018'])
    expect(log.retries).toEqual([{ itemId: 'q-failed-net' }])
    expect(log.externalSwitches).toEqual([{ itemId: 'q-failed-quota' }])
    expect(log.discards).toEqual(['q-local-e019'])

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('pauses sync actions honestly when offline or sessionExpired, never echoes raw secrets, and synchronously resets open dialogs/errors on queueKey switch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const rawSecretMarker = 'sk-queue-raw-secret-do-not-echo-9981'
    const guards = await mountQueueHarness(page, {
      queueKey: 'space-synthetic-a',
      offline: true,
    })

    // 1. Offline mode pauses batch retry, single-item retry, and per-slot retry honestly
    await expect(page.getByTestId('queue-view')).toHaveAttribute('data-queue-offline', 'true')
    await expect(page.getByTestId('queue-offline-banner')).toBeVisible()
    await expect(page.getByTestId('queue-offline-banner')).toContainText('已暂停联网重试与附件上传')
    await expect(page.getByTestId('queue-retry-all-btn')).toBeDisabled()
    await expect(
      page.getByRole('button', { name: '重试：E-017 电解采样补录与电极拍照' }),
    ).toBeDisabled()
    await expect(
      page.getByRole('button', { name: '重试此附件：E018_cv_screen.png' }),
    ).toBeDisabled()

    // 2. Session-expired mode locks sync & external switch, displays re-login action without cross-account transfer
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Queue?.setState({
        offline: false,
        sessionExpired: true,
      })
    })

    await expect(page.getByTestId('queue-view')).toHaveAttribute(
      'data-queue-session-locked',
      'true',
    )
    const sessionBanner = page.getByTestId('queue-session-expired-banner')
    await expect(sessionBanner).toBeVisible()
    await expect(sessionBanner).toContainText('会话已失效，队列同步已暂停')
    await expect(sessionBanner).toContainText('不支持跨账号转移')
    await expect(page.getByTestId('queue-retry-all-btn')).toBeDisabled()
    await expect(
      page.getByRole('button', { name: '重试：E-017 电解采样补录与电极拍照' }),
    ).toBeDisabled()
    await expect(
      page.getByRole('button', { name: '改为仅登记位置：L-18 核磁原始采集包（NMR_L18）' }),
    ).toBeDisabled()

    await sessionBanner.getByRole('button', { name: '重新登录原账号', exact: true }).click()
    expect((await readQueueLog(page)).accountOpens).toBe(1)

    // 3. Raw error containing a secret maps strictly via allowlist (zero raw echo) + open discard dialog resets synchronously on queueKey switch
    await page.evaluate((secret) => {
      ;(window as HarnessWindow).__g08Queue?.setState({
        sessionExpired: false,
        error: { message: `Bearer ${secret}` },
      })
    }, rawSecretMarker)

    const errorAlert = page.getByTestId('queue-error-alert')
    await expect(errorAlert).toBeVisible()
    await expect(errorAlert).toContainText('同步或队列操作未完成')
    const fullBodyText = await page.locator('body').innerText()
    expect(fullBodyText).not.toContain(rawSecretMarker)
    expect(fullBodyText).not.toContain('Bearer')

    // Open discard dialog before synchronous queueKey switch
    await page
      .getByRole('button', { name: '放弃本机未传项：E-018 纸本记录与三张过程照片' })
      .click()
    await expectDialogOpen(page, '确认放弃本机未传项')

    // Switch queueKey synchronously -> dialog closes immediately without discarding
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Queue?.setState({
        queueKey: 'space-synthetic-b',
        error: undefined,
      })
    })

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByTestId('queue-error-alert')).toHaveCount(0)
    await expect(page.getByTestId('queue-item-q-partial-e018')).toBeVisible()
    expect((await readQueueLog(page)).discards).toEqual([])

    await unmountAllHarnesses(page)
    guards.assertClean([rawSecretMarker])
  })
})

test.describe('G08 RecoveryView AC10 trash protection, private backup gap, restore preflight hard gates, tablist keyboard nav, and recoveryKey isolation', () => {
  test('Trash tab: blocks destruction on active references with impact list, restores referenced item cleanly, and gates 2-step permanent purge Dialog with safe focus & boundary notice', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountRecoveryHarness(page, { activeTab: 'trash' })

    // 1. Delete impact preview blocks silent destruction when active references exist
    const impactCard = page.getByTestId('delete-impact-preview')
    await expect(impactCard).toBeVisible()
    await expect(impactCard).toContainText('存在 2 条活动引用，已阻止静默销毁')
    await expect(impactCard).toContainText('E-018')
    await expect(impactCard).toContainText('E-019')
    await expect(
      impactCard.getByRole('button', { name: '确认移入回收站', exact: true }),
    ).toBeDisabled()
    await impactCard.getByRole('button', { name: '去解除引用', exact: true }).first().click()

    // 2. Trash item with active references (S2) blocks permanent purge with impact list, but restores cleanly
    const blockedTrashCard = page.getByTestId('trash-item-trash-src-s2')
    await expect(blockedTrashCard).toBeVisible()
    await expect(blockedTrashCard).toContainText('活动引用 2 条（禁止清除）')
    await expect(blockedTrashCard).toContainText('存在 2 条活动引用，已阻止永久删除')
    await expect(blockedTrashCard).toContainText('E-018')
    await expect(blockedTrashCard).toContainText('WF-01')

    const blockedPurgeBtn = blockedTrashCard.getByRole('button', {
      name: '永久删除',
      exact: true,
    })
    await expect(blockedPurgeBtn).toBeDisabled()
    await expect(blockedPurgeBtn).toHaveAttribute('aria-describedby', /.+/)

    await blockedTrashCard
      .getByRole('button', { name: '恢复并还原关联', exact: true })
      .click()
    await expect(blockedTrashCard).toHaveCount(0)
    await expect(page.getByTestId('recovery-panel-trash')).toContainText(
      '已恢复「2026-12-22 苹果酸电解纸本记录原图」，并还原其保留的 3 条关联。',
    )

    // 3. Unreferenced trash item (N-04) 2-step permanent purge <dialog open>
    const purgeableCard = page.getByTestId('trash-item-trash-note-04')
    await expect(purgeableCard).toBeVisible()
    const purgeTrigger = purgeableCard.getByRole('button', { name: '永久删除', exact: true })
    await expect(purgeTrigger).toBeEnabled()
    await purgeTrigger.click()

    // Step 1: initial focus on safe "取消" + boundary explanation
    const step1Dialog = await expectDialogOpen(page, '永久删除确认（第 1 步 / 共 2 步）')
    await expect(step1Dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await expect(step1Dialog).toContainText(
      '已导出的离线文件与历史备份不会因本次永久删除而自动销毁。',
    )

    // Advance to Step 2 -> safe focus on "返回上一步", confirm button gated on checkbox
    await step1Dialog.getByRole('button', { name: '下一步：最终确认', exact: true }).click()
    const step2Dialog = await expectDialogOpen(page, '永久删除最终确认（第 2 步 / 共 2 步）')
    await expect(step2Dialog.getByRole('button', { name: '返回上一步', exact: true })).toBeFocused()
    await expect(
      step2Dialog.getByRole('button', { name: '确认永久删除', exact: true }),
    ).toBeDisabled()

    // Escape cancels, restores focus to trigger, does not purge, and resets back to Step 1
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(purgeTrigger).toBeFocused()
    await expect(purgeableCard).toBeVisible()
    expect((await readRecoveryLog(page)).purgedTrashIds).toEqual([])

    // Reopen -> verified reset to Step 1 with safe focus on "取消"
    await purgeTrigger.click()
    const reopenedStep1 = await expectDialogOpen(page, '永久删除确认（第 1 步 / 共 2 步）')
    await expect(reopenedStep1.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await reopenedStep1.getByRole('button', { name: '下一步：最终确认', exact: true }).click()

    const reopenedStep2 = await expectDialogOpen(page, '永久删除最终确认（第 2 步 / 共 2 步）')
    await expect(reopenedStep2).toContainText(
      '已导出的离线文件与历史备份不会因本次永久删除而自动销毁。',
    )
    const confirmPurgeBtn = reopenedStep2.getByRole('button', {
      name: '确认永久删除',
      exact: true,
    })
    await expect(confirmPurgeBtn).toBeDisabled()

    await reopenedStep2
      .getByLabel('我已了解永久删除无法恢复，且不影响已生成的历史备份与导出文件')
      .check()
    await expect(confirmPurgeBtn).toBeEnabled()
    await confirmPurgeBtn.click()

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(purgeableCard).toHaveCount(0)
    await expect(page.getByTestId('recovery-panel-trash')).toContainText('回收站当前为空')
    await expect(page.getByTestId('recovery-panel-trash')).toContainText(
      '已导出的离线文件与历史备份不会因本次永久删除而自动销毁。',
    )
    await expectFocusNotOnBody(page)

    const log = await readRecoveryLog(page)
    expect(log.resolvedReferenceIds).toEqual(['ref-e018'])
    expect(log.restoredTrashIds).toEqual(['trash-src-s2'])
    expect(log.purgedTrashIds).toEqual(['trash-note-04'])

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('Backup tab: displays cloud scope, excluded secrets, prominent local-unsynced gap warning, and honest job lifecycle (download enabled only when succeeded & downloadReady)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountRecoveryHarness(page, {
      activeTab: 'backup',
      simulateBackupOutcome: 'failed',
    })

    const backupPanel = page.getByTestId('recovery-panel-backup')
    await expect(backupPanel).toBeVisible()

    // 1. Prominent local-unsynced gap warning
    const gapBanner = page.getByTestId('local-unsynced-gap')
    await expect(gapBanner).toBeVisible()
    await expect(gapBanner).toContainText('本机尚未同步项（2 项）')
    await expect(gapBanner).toContainText('不含在云端备份中')
    await expect(gapBanner).toContainText(
      '以下本机未传项不会包含在本次云端备份中，如需一并备份请先完成同步。',
    )
    await expect(gapBanner).toContainText('离线拍照草稿：B 组搅拌转速补充说明')
    await expect(gapBanner).toContainText('待传附件：L-18_cv_scan_02.csv')
    await gapBanner.getByRole('button', { name: '前往同步队列', exact: true }).click()

    // 2. Cloud scope & explicitly excluded secrets
    await expect(backupPanel).toContainText('云端已同步备份范围')
    await expect(backupPanel).toContainText('格式：eln-backup/1')
    await expect(backupPanel).toContainText('明确排除项（绝不写入备份包）')
    await expect(backupPanel).toContainText('账号登录凭据、口令哈希与重置令牌')
    await expect(backupPanel).toContainText('一次性邀请链接与未领取邀请令牌')
    await expect(backupPanel).toContainText('活跃设备会话与防伪令牌')
    await expect(backupPanel).toContainText('临时下载令牌与短时签名链接')
    await expect(backupPanel).toContainText('部署方模型服务密钥与运维凭据')
    await expect(backupPanel).toContainText('待运行后台任务队列与本机离线缓存')

    const startBackupBtn = backupPanel.getByRole('button', {
      name: '生成私有空间备份',
      exact: true,
    })
    const downloadBackupBtn = backupPanel.getByRole('button', {
      name: '下载备份包',
      exact: true,
    })

    // Initially download is disabled
    await expect(downloadBackupBtn).toBeDisabled()

    // 3. Failed backup job: never claims completion & download remains disabled
    await startBackupBtn.click()
    const jobStatus = page.getByTestId('backup-job-status')
    await expect(jobStatus).toBeVisible()
    await expect(jobStatus).toContainText('备份任务失败，未生成完整可下载备份包')
    const failedJobText = await jobStatus.innerText()
    expect(failedJobText).not.toContain('私有空间备份已生成')
    expect(failedJobText).not.toContain('已完成')
    await expect(downloadBackupBtn).toBeDisabled()

    // 4. Running backup job -> progress visible, start & download disabled, cancel works cleanly
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        backupJob: {
          jobId: 'backup-job-live',
          state: 'running',
          progress: 45,
          stage: '正在核验托管附件完整性…',
          downloadReady: false,
        },
      })
    })
    const progressEl = backupPanel.locator('progress[aria-label="私有空间备份进度"]')
    await expect(progressEl).toBeVisible()
    await expect(progressEl).toHaveAttribute('value', '45')
    await expect(startBackupBtn).toBeDisabled()
    await expect(downloadBackupBtn).toBeDisabled()

    await backupPanel.getByRole('button', { name: '取消备份任务', exact: true }).click()
    await expect(jobStatus).toContainText('备份任务已取消')
    await expect(downloadBackupBtn).toBeDisabled()

    // 5. Succeeded backup job -> download enabled and triggers callback
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        simulateBackupOutcome: 'succeeded',
      })
    })
    await startBackupBtn.click()
    await expect(jobStatus).toContainText('私有空间备份已生成')
    await expect(downloadBackupBtn).toBeEnabled()
    await downloadBackupBtn.click()

    // 6. Succeeded without downloadReady=true keeps download disabled honestly
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        backupJob: {
          jobId: 'backup-job-not-ready',
          state: 'succeeded',
          progress: 100,
          bytes: 18_450_000,
          downloadReady: false,
        },
      })
    })
    await expect(downloadBackupBtn).toBeDisabled()
    await expect(jobStatus).toContainText('受控下载通道尚未就绪，暂不可下载')

    const log = await readRecoveryLog(page)
    expect(log.syncQueueOpens).toBe(1)
    expect(log.backupStarts).toBe(2)
    expect(log.backupCancels).toEqual(['backup-job-live'])
    expect(log.backupDownloads).toEqual(['backup-job-2'])

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('Restore Preflight tab: enforces all 4 hard blocking presets with unchanged-data notice, then executes valid-empty 2-step confirmEmpty Dialog and renders externalToCheck completion report', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountRecoveryHarness(page, {
      activeTab: 'restore',
      restorePreset: 'corrupt-backup',
    })

    const restorePanel = page.getByTestId('recovery-panel-restore')
    const preflightCard = page.getByTestId('restore-preflight-card')
    const blockedAlert = page.getByTestId('restore-preflight-blocked')
    const startRestoreBtn = restorePanel.getByRole('button', {
      name: '确认开始恢复',
      exact: true,
    })

    // Exercise ALL 4 hard blocking presets
    const blockingCases: ReadonlyArray<{
      preset: RecoveryHarnessModule.RestorePreflightPresetName
      expectedReason: string
      expectedMeta: string
    }> = [
      {
        preset: 'corrupt-backup',
        expectedReason: 'SHA-256',
        expectedMeta: 'eln-broken-archive.zip',
      },
      {
        preset: 'unknown-version',
        expectedReason: '仅支持 eln-backup/1',
        expectedMeta: 'eln-backup/99',
      },
      {
        preset: 'non-empty-target',
        expectedReason: '目标空间并非空空间',
        expectedMeta: '现有 7 项数据',
      },
      {
        preset: 'handoff-rejected',
        expectedReason: '交接包（eln-handoff）不可作为空间恢复包导入',
        expectedMeta: 'eln-handoff/1',
      },
    ]

    for (const testCase of blockingCases) {
      await page.evaluate((preset) => {
        ;(window as HarnessWindow).__g08Recovery?.setRestorePreset(preset)
      }, testCase.preset)

      await expect(preflightCard).toContainText('预检未通过（已阻止恢复）')
      await expect(preflightCard).toContainText(testCase.expectedMeta)
      await expect(blockedAlert).toBeVisible()
      await expect(blockedAlert).toContainText(testCase.expectedReason)
      await expect(blockedAlert).toContainText('校验未通过，目标空间数据保持不变。')
      await expect(startRestoreBtn).toBeDisabled()
    }

    expect((await readRecoveryLog(page)).restoreStarts).toEqual([])

    // Switch to valid-empty preset -> preflight passes, 2-step confirmation <dialog open> requires confirmEmpty checkbox
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setRestorePreset('valid-empty')
    })

    await expect(blockedAlert).toHaveCount(0)
    await expect(preflightCard).toContainText('预检通过（允许确认恢复）')
    await expect(preflightCard).toContainText('已认证空空间（允许恢复）')
    await expect(preflightCard).toContainText('本次备份含 2 条外部位置引用')
    await expect(startRestoreBtn).toBeEnabled()

    // Open confirm dialog: initial focus on safe "取消", confirm button disabled until confirmEmpty checked
    await startRestoreBtn.click()
    const restoreDialog = await expectDialogOpen(page, '确认空空间恢复')
    await expect(restoreDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await expect(restoreDialog).toContainText(
      '旧账号会话、邀请与凭据不会被恢复；全部外链将在恢复后标为待复核。',
    )
    const confirmStartBtn = restoreDialog.getByRole('button', {
      name: '确认并开始恢复',
      exact: true,
    })
    await expect(confirmStartBtn).toBeDisabled()

    // Escape closes dialog and restores focus without starting restore
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(startRestoreBtn).toBeFocused()
    expect((await readRecoveryLog(page)).restoreStarts).toEqual([])

    // Reopen, check confirmEmpty, and submit restore
    await startRestoreBtn.click()
    const reopenedDialog = await expectDialogOpen(page, '确认空空间恢复')
    const reopenedConfirmBtn = reopenedDialog.getByRole('button', {
      name: '确认并开始恢复',
      exact: true,
    })
    await expect(reopenedConfirmBtn).toBeDisabled()

    await reopenedDialog
      .getByLabel('我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）')
      .check()
    await expect(reopenedConfirmBtn).toBeEnabled()
    await reopenedConfirmBtn.click()

    await expect(page.locator('dialog[open]')).toHaveCount(0)

    // Verify completion report with remapped, verifiedFiles, and externalToCheck
    const jobSummary = page.getByTestId('restore-job-summary')
    await expect(jobSummary).toBeVisible()
    await expect(jobSummary).toContainText('空空间恢复已完成并校验通过')
    await expect(jobSummary).toContainText('27')
    await expect(jobSummary).toContainText('9')

    const externalToCheckBox = page.getByTestId('restore-external-to-check')
    await expect(externalToCheckBox).toBeVisible()
    await expect(externalToCheckBox).toContainText('待复核外部文件（2 项）')
    await expect(externalToCheckBox).toContainText('NMR_L18/1/fid')
    await expect(externalToCheckBox).toContainText('NMR_L18/1/acqus')
    await expect(externalToCheckBox).toContainText('原登记设备：核磁工作站-02')

    await externalToCheckBox.getByRole('button', { name: '前往复核外部文件', exact: true }).click()

    const log = await readRecoveryLog(page)
    expect(log.restoreStarts).toEqual([{ validationId: 'val-empty-0001', confirmEmpty: true }])
    expect(log.externalReviewOpens).toBe(1)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('supports ArrowLeft/ArrowRight/Home/End keyboard navigation across 3 tabs and synchronously isolates open dialogs, errors, and confirmation checkboxes on recoveryKey switch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountRecoveryHarness(page, {
      recoveryKey: 'space-harness-1',
      activeTab: 'trash',
      restorePreset: 'valid-empty',
    })

    const tablist = page.getByRole('tablist', { name: '回收、备份与恢复功能区' })
    const trashTab = tablist.getByRole('tab', { name: /回收站与删除保护/ })
    const backupTab = tablist.getByRole('tab', { name: /私有空间备份/ })
    const restoreTab = tablist.getByRole('tab', { name: /空空间恢复预检/ })

    // 1. Keyboard navigation: ArrowRight, ArrowRight, wrap-around ArrowRight, ArrowLeft wrap-around, Home, End, ArrowLeft
    await trashTab.focus()
    await expect(trashTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('recovery-panel-trash')).toBeVisible()

    await page.keyboard.press('ArrowRight')
    await expect(backupTab).toBeFocused()
    await expect(backupTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('recovery-panel-backup')).toBeVisible()
    await expect(page.getByTestId('recovery-panel-trash')).toBeHidden()

    await page.keyboard.press('ArrowRight')
    await expect(restoreTab).toBeFocused()
    await expect(restoreTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('recovery-panel-restore')).toBeVisible()

    // Wrap around from last tab to first
    await page.keyboard.press('ArrowRight')
    await expect(trashTab).toBeFocused()
    await expect(trashTab).toHaveAttribute('aria-selected', 'true')

    // Wrap around backward from first tab to last
    await page.keyboard.press('ArrowLeft')
    await expect(restoreTab).toBeFocused()
    await expect(restoreTab).toHaveAttribute('aria-selected', 'true')

    // Home -> first tab; End -> last tab; ArrowLeft -> middle tab
    await page.keyboard.press('Home')
    await expect(trashTab).toBeFocused()
    await expect(trashTab).toHaveAttribute('aria-selected', 'true')

    await page.keyboard.press('End')
    await expect(restoreTab).toBeFocused()
    await expect(restoreTab).toHaveAttribute('aria-selected', 'true')

    await page.keyboard.press('ArrowLeft')
    await expect(backupTab).toBeFocused()
    await expect(backupTab).toHaveAttribute('aria-selected', 'true')

    // 2. Synchronous recoveryKey switch isolation on Restore tab (open Dialog + checked checkbox + file validation error)
    await restoreTab.click()
    await page.getByRole('button', { name: '执行预检校验', exact: true }).click()
    await expect(
      page.getByText('请先选择需要预检的私有备份包（eln-backup/1）文件。'),
    ).toBeVisible()

    await page.getByRole('button', { name: '确认开始恢复', exact: true }).click()
    const restoreDialog = await expectDialogOpen(page, '确认空空间恢复')
    await restoreDialog
      .getByLabel('我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）')
      .check()
    await expect(
      restoreDialog.getByRole('button', { name: '确认并开始恢复', exact: true }),
    ).toBeEnabled()

    // Switch recoveryKey synchronously
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        recoveryKey: 'space-harness-2',
        activeTab: 'restore',
      })
    })

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(
      page.getByText('请先选择需要预检的私有备份包（eln-backup/1）文件。'),
    ).toHaveCount(0)

    // Reopening confirm dialog must show clean unchecked confirmEmpty
    await page.getByRole('button', { name: '确认开始恢复', exact: true }).click()
    const freshRestoreDialog = await expectDialogOpen(page, '确认空空间恢复')
    await expect(
      freshRestoreDialog.getByLabel(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    ).not.toBeChecked()
    await expect(
      freshRestoreDialog.getByRole('button', { name: '确认并开始恢复', exact: true }),
    ).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)

    // 3. Synchronous recoveryKey switch isolation on Trash tab (notice + Step 2 purge Dialog + checked checkbox)
    await trashTab.click()
    await page
      .getByTestId('trash-item-trash-src-s2')
      .getByRole('button', { name: '恢复并还原关联', exact: true })
      .click()
    await expect(page.getByTestId('recovery-panel-trash')).toContainText('已恢复「2026-12-22')

    const purgeTrigger = page
      .getByTestId('trash-item-trash-note-04')
      .getByRole('button', { name: '永久删除', exact: true })
    await purgeTrigger.click()
    const step1 = await expectDialogOpen(page, '永久删除确认（第 1 步 / 共 2 步）')
    await step1.getByRole('button', { name: '下一步：最终确认', exact: true }).click()
    const step2 = await expectDialogOpen(page, '永久删除最终确认（第 2 步 / 共 2 步）')
    await step2
      .getByLabel('我已了解永久删除无法恢复，且不影响已生成的历史备份与导出文件')
      .check()

    // Switch recoveryKey synchronously
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        recoveryKey: 'space-harness-3',
        activeTab: 'trash',
      })
    })

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByTestId('recovery-panel-trash')).not.toContainText('已恢复「2026-12-22')

    // Reopening purge dialog must start cleanly at Step 1 with safe focus on "取消"
    await page
      .getByTestId('trash-item-trash-note-04')
      .getByRole('button', { name: '永久删除', exact: true })
      .click()
    const freshPurgeStep1 = await expectDialogOpen(page, '永久删除确认（第 1 步 / 共 2 步）')
    await expect(freshPurgeStep1.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G08 REQ-G08-01 confirmation binding, slot-set honesty, async races, and in-flight Escape/close guards in Edge', () => {
  test('QueueView: rejects duplicate localFileId and verifiedSlots=3 on q-synced-p06 while keeping valid 2-slot confirmed, binds discard target mutations vs structuredClone, and guards in-flight Escape/close', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountQueueHarness(page)

    // 1. Positive control: valid 2-slot q-synced-p06 is cloud-confirmed
    await expect(page.getByTestId('cloud-confirmed-count')).toHaveText('1')
    await expect(page.getByTestId('queue-item-q-synced-p06')).toHaveAttribute(
      'data-actually-complete',
      'true',
    )

    // 2. Duplicate localFileId on q-synced-p06 MUST NOT be counted as cloud-confirmed
    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Queue!
      const items = structuredClone(handle.getState().items) as QueueHarnessModule.QueueHarnessState['items'][number][]
      const synced = items.find((entry) => entry.id === 'q-synced-p06')!
      synced.slots = [
        { ...synced.slots![0]!, localFileId: 'slot-p06-1' },
        { ...synced.slots![1]!, localFileId: 'slot-p06-1' },
      ]
      handle.setState({ items })
    })
    await expect(page.getByTestId('cloud-confirmed-count')).toHaveText('0')
    await expect(page.getByTestId('queue-item-q-synced-p06')).toHaveAttribute(
      'data-actually-complete',
      'false',
    )
    await expect(page.getByTestId('queue-inconsistency-q-synced-p06')).toBeVisible()

    // 3. verifiedSlots=3 on 2-slot q-synced-p06 MUST NOT be counted as cloud-confirmed
    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Queue!
      const items = structuredClone(handle.getState().items) as QueueHarnessModule.QueueHarnessState['items'][number][]
      const synced = items.find((entry) => entry.id === 'q-synced-p06')!
      synced.slots = [
        { ...synced.slots![0]!, localFileId: 'slot-p06-1' },
        { ...synced.slots![1]!, localFileId: 'slot-p06-2' },
      ]
      synced.verifiedSlots = 3
      handle.setState({ items })
    })
    await expect(page.getByTestId('cloud-confirmed-count')).toHaveText('0')
    await expect(page.getByTestId('queue-item-q-synced-p06')).toHaveAttribute(
      'data-actually-complete',
      'false',
    )

    // 4. Discard confirmation on q-local-e019: identical structuredClone keeps dialog open; changing draftId/updatedAt/title/operationKeyShort closes it
    await page
      .getByRole('button', { name: '放弃本机未传项：E-019 离线现场快记（pH 4.2 对照）' })
      .click()
    await expectDialogOpen(page, '确认放弃本机未传项')

    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Queue!
      handle.setState({ items: structuredClone(handle.getState().items) })
    })
    await expectDialogOpen(page, '确认放弃本机未传项')

    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Queue!
      const items = structuredClone(handle.getState().items) as QueueHarnessModule.QueueHarnessState['items'][number][]
      const localItem = items.find((entry) => entry.id === 'q-local-e019')!
      localItem.draftId = 'draft-e019-mutated'
      localItem.operationKeyShort = 'op-mutated'
      handle.setState({ items })
    })
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    expect((await readQueueLog(page)).discards).toEqual([])

    // 5. In-flight discard: repeated Escape, header close button, and repeated clicks do NOT close or duplicate submit
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Queue?.armDeferredDiscard()
    })
    await page
      .getByRole('button', { name: '放弃本机未传项：E-019 离线现场快记（pH 4.2 对照）' })
      .click()
    const inFlightDialog = await expectDialogOpen(page, '确认放弃本机未传项')
    const confirmBtn = inFlightDialog.getByTestId('confirm-discard-local-btn')
    await confirmBtn.click()
    await expect(confirmBtn).toBeDisabled()

    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await inFlightDialog.getByRole('button', { name: '关闭对话框' }).click()
    await expect(inFlightDialog).toBeVisible()
    expect((await readQueueLog(page)).discards).toEqual(['q-local-e019'])

    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Queue?.resolveDeferredDiscard()
    })
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByTestId('queue-item-q-local-e019')).toHaveCount(0)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('RecoveryView: blocks stale valid-empty resurrection on new.zip, invalidates restore/purge on mutation vs structuredClone, guards pending preflight/backup races, and protects in-flight Escape/close in Edge', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountRecoveryHarness(page, {
      activeTab: 'restore',
      restorePreset: 'valid-empty',
    })

    // 1. Select new.zip then push structuredClone(valid-empty) -> MUST NOT resurrect old validationId
    const fileInput = page.getByLabel('选择私有备份包文件（eln-backup/1）')
    await fileInput.setInputFiles({
      name: 'new.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('synthetic-new-zip'),
    })
    await expect(page.getByTestId('restore-preflight-card')).toHaveCount(0)

    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Recovery!
      handle.setState({
        restoreValidation: structuredClone(handle.getState().restoreValidation),
      })
    })
    await expect(page.getByTestId('restore-preflight-card')).toHaveCount(0)

    // 2. Pending preflight race: parent pushes non-empty (11 items) while validate is pending; stale empty resolution MUST NOT overwrite block
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
    })
    await page.getByRole('button', { name: '执行预检校验', exact: true }).click()

    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Recovery!
      const base = structuredClone(handle.getState().restoreValidation!)
      handle.setState({
        restoreValidation: {
          ...base,
          validationId: 'val-nonempty-11',
          valid: false,
          targetSpaceEmpty: false,
          targetExistingCount: 11,
          errors: ['TARGET_NOT_EMPTY'],
        },
      })
    })
    await expect(page.getByTestId('restore-preflight-blocked')).toContainText('当前已有 11 项数据')

    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Recovery!
      handle.resolveDeferredValidate({
        validationId: 'val-stale-empty',
        packageName: 'new.zip',
        packageBytes: 17,
        formatVersion: 'eln-backup/1',
        valid: true,
        supportedFormat: true,
        isHandoffPackage: false,
        targetSpaceEmpty: true,
        targetExistingCount: 0,
        counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
        externalCount: 2,
        warnings: [],
        errors: [],
      })
    })
    await expect(page.getByTestId('restore-preflight-blocked')).toContainText('当前已有 11 项数据')
    await expect(page.getByRole('button', { name: '确认开始恢复', exact: true })).toBeDisabled()

    // 3. Same-ID file count mutation and running/succeeded job invalidate checked restore dialog; structuredClone keeps it open
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setRestorePreset('valid-empty')
    })
    // Re-validate selected new.zip so package generation is validly bound
    await page.getByRole('button', { name: '执行预检校验', exact: true }).click()
    const startRestoreBtn = page.getByRole('button', { name: '确认开始恢复', exact: true })
    await expect(startRestoreBtn).toBeEnabled()
    await startRestoreBtn.click()
    const restoreDialog = await expectDialogOpen(page, '确认空空间恢复')
    await restoreDialog
      .getByLabel('我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）')
      .check()

    // structuredClone keeps dialog open & checked
    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Recovery!
      handle.setState({
        restoreValidation: structuredClone(handle.getState().restoreValidation),
      })
    })
    await expectDialogOpen(page, '确认空空间恢复')

    // Mutating counts.files with same validationId closes dialog synchronously
    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Recovery!
      const next = structuredClone(handle.getState().restoreValidation!)
      next.counts.files = 15
      handle.setState({ restoreValidation: next })
    })
    await expect(page.locator('dialog[open]')).toHaveCount(0)

    // 4. Backup pending race: parent pushes same jobId failed, stale succeeded+downloadReady resolution MUST NOT unlock download
    const tablist = page.getByRole('tablist', { name: '回收、备份与恢复功能区' })
    await tablist.getByRole('tab', { name: /私有空间备份/ }).click()
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.armDeferredBackupStart()
    })
    await page.getByRole('button', { name: '生成私有空间备份', exact: true }).click()

    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        backupJob: {
          jobId: 'backup-job-1',
          state: 'failed',
          downloadReady: false,
          failureCode: 'TEMPORARY_FAILURE',
        },
      })
    })
    await expect(page.getByTestId('backup-job-status')).toContainText('备份任务失败')

    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.resolveDeferredBackupStart({
        jobId: 'backup-job-1',
        state: 'succeeded',
        progress: 100,
        bytes: 18_450_000,
        downloadReady: true,
      })
    })
    await expect(page.getByTestId('backup-job-status')).toContainText('备份任务失败')
    await expect(page.getByRole('button', { name: '下载备份包', exact: true })).toBeDisabled()

    // 5. Trash permanent purge Step 2: structuredClone stays open; mutating preservedLinkCount closes; in-flight double-Escape & close button stay protected
    await tablist.getByRole('tab', { name: /回收站与删除保护/ }).click()
    const purgeCard = page.getByTestId('trash-item-trash-note-04')
    await purgeCard.getByRole('button', { name: '永久删除', exact: true }).click()
    const step1 = await expectDialogOpen(page, '永久删除确认（第 1 步 / 共 2 步）')
    await step1.getByRole('button', { name: '下一步：最终确认', exact: true }).click()
    const step2 = await expectDialogOpen(page, '永久删除最终确认（第 2 步 / 共 2 步）')
    await step2
      .getByLabel('我已了解永久删除无法恢复，且不影响已生成的历史备份与导出文件')
      .check()

    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Recovery!
      handle.setState({ trashItems: structuredClone(handle.getState().trashItems) })
    })
    await expectDialogOpen(page, '永久删除最终确认（第 2 步 / 共 2 步）')

    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g08Recovery!
      const items = structuredClone(handle.getState().trashItems) as RecoveryHarnessModule.RecoveryHarnessState['trashItems'][number][]
      const note = items.find((entry) => entry.id === 'trash-note-04')!
      note.preservedLinkCount = 6
      handle.setState({ trashItems: items })
    })
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    expect((await readRecoveryLog(page)).purgedTrashIds).toEqual([])

    // Reopen, enter in-flight purge, press Escape twice & click close button -> dialog remains open & single submission
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.armDeferredPurge()
    })
    await purgeCard.getByRole('button', { name: '永久删除', exact: true }).click()
    await (await expectDialogOpen(page, '永久删除确认（第 1 步 / 共 2 步）'))
      .getByRole('button', { name: '下一步：最终确认', exact: true })
      .click()
    const inFlightPurgeDialog = await expectDialogOpen(
      page,
      '永久删除最终确认（第 2 步 / 共 2 步）',
    )
    await inFlightPurgeDialog
      .getByLabel('我已了解永久删除无法恢复，且不影响已生成的历史备份与导出文件')
      .check()
    const purgeConfirmBtn = inFlightPurgeDialog.getByRole('button', {
      name: '确认永久删除',
      exact: true,
    })
    await purgeConfirmBtn.click()
    await expect(
      inFlightPurgeDialog.getByRole('button', { name: '正在永久删除…', exact: true }),
    ).toBeDisabled()

    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await inFlightPurgeDialog.getByRole('button', { name: '关闭对话框' }).click()
    await expect(inFlightPurgeDialog).toBeVisible()
    expect((await readRecoveryLog(page)).purgedTrashIds).toEqual(['trash-note-04'])

    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.resolveDeferredPurge()
    })
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByTestId('trash-item-trash-note-04')).toHaveCount(0)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('RecoveryView [REQ-G08-02]: enforces preflight receipt binding, blocks late foreign prop A/C, blocks parent-empty vs callback-nonempty (11 items) and wrong name/size, while preserving real-byte B and structuredClone(B)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountRecoveryHarness(page, {
      activeTab: 'restore',
      restoreValidation: null,
    })

    const fileInput = page.getByLabel('选择私有备份包文件（eln-backup/1）')
    const validateBtn = page.getByRole('button', { name: '执行预检校验', exact: true })
    const startRestoreBtn = page.getByRole('button', { name: '确认开始恢复', exact: true })

    // Select real 3-byte synthetic new.zip
    await fileInput.setInputFiles({
      name: 'new.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from([0x50, 0x4b, 0x03]),
    })

    // 1. Case ①: Promise returns B (val-B, new.zip, 3), then parent pushes foreign A (val-A, old.zip, 20) -> MUST block val-A
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
    })
    await validateBtn.click()
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidate({
        validationId: 'val-B',
        packageName: 'new.zip',
        packageBytes: 3,
        formatVersion: 'eln-backup/1',
        valid: true,
        supportedFormat: true,
        isHandoffPackage: false,
        targetSpaceEmpty: true,
        targetExistingCount: 0,
        counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
        externalCount: 2,
        warnings: [],
        errors: [],
      })
    })
    await expect(startRestoreBtn).toBeEnabled()

    // Identical structuredClone(B) keeps startRestoreBtn enabled
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        restoreValidation: {
          validationId: 'val-B',
          packageName: 'new.zip',
          packageBytes: 3,
          formatVersion: 'eln-backup/1',
          valid: true,
          supportedFormat: true,
          isHandoffPackage: false,
          targetSpaceEmpty: true,
          targetExistingCount: 0,
          counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
          externalCount: 2,
          warnings: [],
          errors: [],
        },
      })
    })
    await expect(startRestoreBtn).toBeEnabled()

    // Parent pushes foreign A (val-A, old.zip, 20) -> blocks immediately
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        restoreValidation: {
          validationId: 'val-A',
          packageName: 'old.zip',
          packageBytes: 20,
          formatVersion: 'eln-backup/1',
          valid: true,
          supportedFormat: true,
          isHandoffPackage: false,
          targetSpaceEmpty: true,
          targetExistingCount: 0,
          counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
          externalCount: 2,
          warnings: [],
          errors: [],
        },
      })
    })
    await expect(page.getByTestId('restore-preflight-blocked')).toBeVisible()
    await expect(startRestoreBtn).toBeDisabled()

    // 2. Case ②: Parent pushes empty B while preflight is pending, then Promise resolves non-empty B (11 items) -> blocks with 11 items
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({ restoreValidation: null })
      ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
    })
    await validateBtn.click()
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({
        restoreValidation: {
          validationId: 'val-B',
          packageName: 'new.zip',
          packageBytes: 3,
          formatVersion: 'eln-backup/1',
          valid: true,
          supportedFormat: true,
          isHandoffPackage: false,
          targetSpaceEmpty: true,
          targetExistingCount: 0,
          counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
          externalCount: 2,
          warnings: [],
          errors: [],
        },
      })
    })
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidate({
        validationId: 'val-B',
        packageName: 'new.zip',
        packageBytes: 3,
        formatVersion: 'eln-backup/1',
        valid: false,
        supportedFormat: true,
        isHandoffPackage: false,
        targetSpaceEmpty: false,
        targetExistingCount: 11,
        counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
        externalCount: 2,
        warnings: [],
        errors: ['TARGET_NOT_EMPTY'],
      })
    })
    await expect(page.getByTestId('restore-preflight-blocked')).toContainText('当前已有 11 项数据')
    await expect(startRestoreBtn).toBeDisabled()

    // 3. Case ③: Promise directly returns wrong name/size A -> blocks restore
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({ restoreValidation: null })
      ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
    })
    await validateBtn.click()
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidate({
        validationId: 'val-A',
        packageName: 'old.zip',
        packageBytes: 20,
        formatVersion: 'eln-backup/1',
        valid: true,
        supportedFormat: true,
        isHandoffPackage: false,
        targetSpaceEmpty: true,
        targetExistingCount: 0,
        counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
        externalCount: 2,
        warnings: [],
        errors: [],
      })
    })
    await expect(page.getByTestId('restore-preflight-blocked')).toContainText('备份包名称与当前所选文件不一致')
    await expect(startRestoreBtn).toBeDisabled()
    expect((await readRecoveryLog(page)).restoreStarts).toEqual([])

    // 4. Positive control: re-validate 3-byte new.zip with matching B -> confirms val-B cleanly
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.setState({ restoreValidation: null })
      ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
    })
    await validateBtn.click()
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidate({
        validationId: 'val-B',
        packageName: 'new.zip',
        packageBytes: 3,
        formatVersion: 'eln-backup/1',
        valid: true,
        supportedFormat: true,
        isHandoffPackage: false,
        targetSpaceEmpty: true,
        targetExistingCount: 0,
        counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
        externalCount: 2,
        warnings: [],
        errors: [],
      })
    })
    await expect(startRestoreBtn).toBeEnabled()
    await startRestoreBtn.click()
    const confirmDialog = await expectDialogOpen(page, '确认空空间恢复')
    await confirmDialog
      .getByLabel('我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）')
      .check()
    await confirmDialog.getByRole('button', { name: '确认并开始恢复', exact: true }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    expect((await readRecoveryLog(page)).restoreStarts).toEqual([
      { validationId: 'val-B', confirmEmpty: true },
    ])

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('RecoveryView [REQ-G08-03]: blocks switched-package void-preflight late A props (same name/size & omitted metadata), blocks in-place controlled val-B mutation without rerender, latches non-empty during pending preflight until re-validated, and preserves controlled val-B positive path', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })

    // --- Part A: Scenarios ①a, ①b & ③ in local file selection flow ---
    {
      const guards = await mountRecoveryHarness(page, {
        activeTab: 'restore',
        restoreValidation: null,
      })

      const fileInput = page.getByLabel('选择私有备份包文件（eln-backup/1）')
      const validateBtn = page.getByRole('button', { name: '执行预检校验', exact: true })
      const startRestoreBtn = page.getByRole('button', { name: '确认开始恢复', exact: true })

      // 1a. Select A ('aaa', backup.zip) void -> Select B ('bbb', backup.zip) void -> late valid-empty A prop MUST block
      await fileInput.setInputFiles({
        name: 'backup.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('aaa'),
      })
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
      })
      await validateBtn.click()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidateVoid()
      })

      await fileInput.setInputFiles({
        name: 'backup.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('bbb'),
      })
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
      })
      await validateBtn.click()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidateVoid()
      })

      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.setState({
          restoreValidation: {
            validationId: 'val-A',
            packageName: 'backup.zip',
            packageBytes: 3,
            formatVersion: 'eln-backup/1',
            valid: true,
            supportedFormat: true,
            isHandoffPackage: false,
            targetSpaceEmpty: true,
            targetExistingCount: 0,
            counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
            externalCount: 2,
            warnings: [],
            errors: [],
          },
        })
      })
      await expect(page.getByTestId('restore-preflight-blocked')).toBeVisible()
      await expect(startRestoreBtn).toBeDisabled()

      // 1b. Switch A ('aaa', old.zip) void -> B ('bbb', backup.zip) void -> late A prop omitting packageName/packageBytes MUST block
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.setState({ restoreValidation: null })
      })
      await fileInput.setInputFiles({
        name: 'old.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('aaa'),
      })
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
      })
      await validateBtn.click()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidateVoid()
      })

      await fileInput.setInputFiles({
        name: 'backup.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('bbb'),
      })
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
      })
      await validateBtn.click()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidateVoid()
      })

      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.setState({
          restoreValidation: {
            validationId: 'val-A-omitted',
            formatVersion: 'eln-backup/1',
            valid: true,
            supportedFormat: true,
            isHandoffPackage: false,
            targetSpaceEmpty: true,
            targetExistingCount: 0,
            counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
            externalCount: 2,
            warnings: [],
            errors: [],
          },
        })
      })
      await expect(page.getByTestId('restore-preflight-blocked')).toBeVisible()
      await expect(startRestoreBtn).toBeDisabled()

      // 3. Pending preflight sees parent B non-empty (11) then empty (0), then Promise resolves B empty -> MUST stay blocked until fresh preflight
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.setState({ restoreValidation: null })
        ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
      })
      await validateBtn.click()

      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.setState({
          restoreValidation: {
            validationId: 'val-B',
            packageName: 'backup.zip',
            packageBytes: 3,
            formatVersion: 'eln-backup/1',
            valid: false,
            supportedFormat: true,
            isHandoffPackage: false,
            targetSpaceEmpty: false,
            targetExistingCount: 11,
            counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
            externalCount: 2,
            warnings: [],
            errors: ['TARGET_NOT_EMPTY'],
          },
        })
      })
      await expect(page.getByTestId('restore-preflight-blocked')).toContainText('当前已有 11 项数据')

      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.setState({
          restoreValidation: {
            validationId: 'val-B',
            packageName: 'backup.zip',
            packageBytes: 3,
            formatVersion: 'eln-backup/1',
            valid: true,
            supportedFormat: true,
            isHandoffPackage: false,
            targetSpaceEmpty: true,
            targetExistingCount: 0,
            counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
            externalCount: 2,
            warnings: [],
            errors: [],
          },
        })
      })
      await expect(page.getByTestId('restore-preflight-blocked')).toContainText('当前已有 11 项数据')

      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidate({
          validationId: 'val-B',
          packageName: 'backup.zip',
          packageBytes: 3,
          formatVersion: 'eln-backup/1',
          valid: true,
          supportedFormat: true,
          isHandoffPackage: false,
          targetSpaceEmpty: true,
          targetExistingCount: 0,
          counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
          externalCount: 2,
          warnings: [],
          errors: [],
        })
      })
      await expect(page.getByTestId('restore-preflight-blocked')).toContainText('当前已有 11 项数据')
      await expect(page.getByTestId('restore-preflight-blocked')).toContainText(
        '本次预检期间曾观测到目标空间非空',
      )
      await expect(startRestoreBtn).toBeDisabled()
      expect((await readRecoveryLog(page)).restoreStarts).toEqual([])

      // Fresh explicit preflight on B after space cleared unlocks & confirms val-B cleanly
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.armDeferredValidate()
      })
      await validateBtn.click()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__g08Recovery?.resolveDeferredValidate({
          validationId: 'val-B',
          packageName: 'backup.zip',
          packageBytes: 3,
          formatVersion: 'eln-backup/1',
          valid: true,
          supportedFormat: true,
          isHandoffPackage: false,
          targetSpaceEmpty: true,
          targetExistingCount: 0,
          counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
          externalCount: 2,
          warnings: [],
          errors: [],
        })
      })
      await expect(startRestoreBtn).toBeEnabled()
      await startRestoreBtn.click()
      const freshDialog = await expectDialogOpen(page, '确认空空间恢复')
      await freshDialog
        .getByLabel('我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）')
        .check()
      await freshDialog.getByRole('button', { name: '确认并开始恢复', exact: true }).click()
      await expect(page.locator('dialog[open]')).toHaveCount(0)
      expect((await readRecoveryLog(page)).restoreStarts).toEqual([
        { validationId: 'val-B', confirmEmpty: true },
      ])

      await unmountAllHarnesses(page)
      guards.assertClean()
    }

    // --- Part B: Scenario ② (controlled val-B in-place prop mutation without rerender -> 0 calls) ---
    {
      const guards = await mountRecoveryHarness(page, {
        activeTab: 'restore',
        restoreValidation: {
          validationId: 'val-B',
          packageName: 'backup.zip',
          packageBytes: 3,
          formatVersion: 'eln-backup/1',
          valid: true,
          supportedFormat: true,
          isHandoffPackage: false,
          targetSpaceEmpty: true,
          targetExistingCount: 0,
          counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
          externalCount: 2,
          warnings: [],
          errors: [],
        },
      })

      await page.getByRole('button', { name: '确认开始恢复', exact: true }).click()
      const controlledDialog = await expectDialogOpen(page, '确认空空间恢复')
      await controlledDialog
        .getByLabel('我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）')
        .check()

      // Mutate the live restoreValidation prop object IN-PLACE without calling setState (zero rerender)
      await page.evaluate(() => {
        const liveVal = (window as HarnessWindow).__g08Recovery!.getState().restoreValidation!
        liveVal.validationId = 'val-A'
        liveVal.valid = false
        liveVal.targetSpaceEmpty = false
        liveVal.targetExistingCount = 11
        liveVal.errors = ['TARGET_NOT_EMPTY']
      })

      await controlledDialog.getByRole('button', { name: '确认并开始恢复', exact: true }).click()
      await expect(page.locator('dialog[open]')).toHaveCount(0)
      await expect(page.getByTestId('restore-preflight-blocked')).toContainText('当前已有 11 项数据')
      await expect(page.getByRole('button', { name: '确认开始恢复', exact: true })).toBeDisabled()
      expect((await readRecoveryLog(page)).restoreStarts).toEqual([])

      await unmountAllHarnesses(page)
      guards.assertClean()
    }

    // --- Part C: Positive control (valid controlled val-B executes exactly once) ---
    {
      const guards = await mountRecoveryHarness(page, {
        activeTab: 'restore',
        restoreValidation: {
          validationId: 'val-B',
          packageName: 'backup.zip',
          packageBytes: 3,
          formatVersion: 'eln-backup/1',
          valid: true,
          supportedFormat: true,
          isHandoffPackage: false,
          targetSpaceEmpty: true,
          targetExistingCount: 0,
          counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
          externalCount: 2,
          warnings: [],
          errors: [],
        },
      })

      await page.getByRole('button', { name: '确认开始恢复', exact: true }).click()
      const okDialog = await expectDialogOpen(page, '确认空空间恢复')
      await okDialog
        .getByLabel('我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）')
        .check()
      await okDialog.getByRole('button', { name: '确认并开始恢复', exact: true }).click()
      await expect(page.locator('dialog[open]')).toHaveCount(0)
      expect((await readRecoveryLog(page)).restoreStarts).toEqual([
        { validationId: 'val-B', confirmEmpty: true },
      ])

      await unmountAllHarnesses(page)
      guards.assertClean()
    }
  })
})
