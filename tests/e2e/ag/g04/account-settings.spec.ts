import { expect, test, type Locator, type Page } from '@playwright/test'
import type * as AccountHarnessModule from '../../../../web/src/views/account/harness.ts'
import type * as SettingsHarnessModule from '../../../../web/src/views/settings/harness.ts'
import type { Session } from '../../../../contracts/core.ts'
import type { Preferences } from '../../../../contracts/identity.ts'
import type { ModelOption } from '../../../../web/src/views/settings/settings-validation.ts'

type AccountHarnessApi = typeof AccountHarnessModule
type AccountHarnessHandle = ReturnType<AccountHarnessApi['mountAccountViewHarness']>
type SettingsHarnessApi = typeof SettingsHarnessModule
type SettingsHarnessHandle = ReturnType<SettingsHarnessApi['mountSettingsViewHarness']>

type HarnessWindow = Window & {
  __g04Account?: AccountHarnessHandle | undefined
  __g04Settings?: SettingsHarnessHandle | undefined
}

const ACCOUNT_HARNESS_PATH = '/src/views/account/harness.ts'
const SETTINGS_HARNESS_PATH = '/src/views/settings/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

const CONFIGURED_MODELS: readonly ModelOption[] = [
  {
    id: 'managed-text-v1',
    label: '受管文本模型 V1',
    capability: 'text',
    providerLabel: '院内托管',
  },
  {
    id: 'managed-vision-v1',
    label: '受管视觉模型 V1',
    capability: 'vision',
    providerLabel: '院内托管',
  },
]

const ACCOUNT_B_SESSION: Session = {
  userId: '99999999-9999-4999-8999-999999999999',
  spaceId: '88888888-8888-4888-8888-888888888888',
  canInvite: false,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

const ACCOUNT_B_PREFERENCES: Preferences = {
  version: 4,
  home: 'find',
  pins: ['files'],
  aiEnabled: false,
  textModelId: null,
  visionModelId: null,
}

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
      for (const secret of secrets) {
        if (!secret) continue
        for (const entry of consoleMessages) {
          expect(entry, `Secret marker leaked to console: ${entry}`).not.toContain(secret)
        }
      }
    },
  }
}

async function unmountAllHarnesses(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__g04Account) {
      win.__g04Account.unmount()
      win.__g04Account = undefined
    }
    if (win.__g04Settings) {
      win.__g04Settings.unmount()
      win.__g04Settings = undefined
    }
  })
}

async function remountAccountHarness(
  page: Page,
  options: AccountHarnessModule.MountAccountHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g04Account) {
        win.__g04Account.unmount()
        win.__g04Account = undefined
      }
      if (win.__g04Settings) {
        win.__g04Settings.unmount()
        win.__g04Settings = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as AccountHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g04Account = mod.mountAccountViewHarness(freshRoot, opts)
    },
    { modulePath: ACCOUNT_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('account-harness-status')).toBeVisible()
}

async function mountAccountHarness(
  page: Page,
  options: AccountHarnessModule.MountAccountHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountAccountHarness(page, options)
  return guards
}

async function remountSettingsHarness(
  page: Page,
  options: SettingsHarnessModule.MountSettingsHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g04Account) {
        win.__g04Account.unmount()
        win.__g04Account = undefined
      }
      if (win.__g04Settings) {
        win.__g04Settings.unmount()
        win.__g04Settings = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as SettingsHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g04Settings = mod.mountSettingsViewHarness(freshRoot, opts)
    },
    { modulePath: SETTINGS_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('settings-view')).toBeVisible()
}

async function mountSettingsHarness(
  page: Page,
  options: SettingsHarnessModule.MountSettingsHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountSettingsHarness(page, options)
  return guards
}

async function readAccountLog(
  page: Page,
): Promise<AccountHarnessModule.AccountHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g04Account
    if (!handle) throw new Error('Missing window.__g04Account handle')
    return JSON.parse(
      JSON.stringify(handle.log),
    ) as AccountHarnessModule.AccountHarnessEventLog
  })
}

async function readSettingsLog(
  page: Page,
): Promise<SettingsHarnessModule.SettingsHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g04Settings
    if (!handle) throw new Error('Missing window.__g04Settings handle')
    return JSON.parse(
      JSON.stringify(handle.log),
    ) as SettingsHarnessModule.SettingsHarnessEventLog
  })
}

async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(width)
}

async function expectTouchTargetsAndInputFonts(
  page: Page,
  options: { expectChoiceCards?: boolean | undefined } = {},
): Promise<void> {
  const audit = await page.evaluate(() => {
    const failures: string[] = []
    let buttonCount = 0
    let textInputOrSelectCount = 0
    let choiceCardCount = 0

    const isVisible = (el: HTMLElement): boolean => {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }

    for (const btn of Array.from(document.querySelectorAll('button'))) {
      if (!isVisible(btn)) continue
      buttonCount += 1
      const rect = btn.getBoundingClientRect()
      if (rect.height < 44) {
        failures.push(`button "${btn.textContent?.trim() ?? ''}" height=${rect.height.toFixed(1)}px`)
      }
    }

    for (const label of Array.from(document.querySelectorAll('label'))) {
      if (!label.querySelector('input[type="radio"], input[type="checkbox"]')) continue
      if (!isVisible(label)) continue
      choiceCardCount += 1
      const rect = label.getBoundingClientRect()
      if (rect.height < 44) {
        failures.push(`choice label "${label.textContent?.trim().slice(0, 20) ?? ''}" height=${rect.height.toFixed(1)}px`)
      }
    }

    for (const field of Array.from(
      document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        'input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), select, textarea',
      ),
    )) {
      if (!isVisible(field)) continue
      textInputOrSelectCount += 1
      const rect = field.getBoundingClientRect()
      const fontSize = parseFloat(window.getComputedStyle(field).fontSize)
      if (rect.height < 44) {
        failures.push(`field ${field.tagName}#${field.id} height=${rect.height.toFixed(1)}px`)
      }
      if (Number.isNaN(fontSize) || fontSize < 16) {
        failures.push(`field ${field.tagName}#${field.id} fontSize=${fontSize}px`)
      }
    }

    return { failures, buttonCount, textInputOrSelectCount, choiceCardCount }
  })

  expect(audit.buttonCount).toBeGreaterThan(0)
  expect(audit.textInputOrSelectCount).toBeGreaterThan(0)
  if (options.expectChoiceCards) {
    expect(audit.choiceCardCount).toBeGreaterThanOrEqual(4)
  }
  expect(audit.failures).toEqual([])
}

async function getPinnedIds(page: Page): Promise<string[]> {
  return page.locator('ol li[data-pin-id]').evaluateAll((elements) =>
    elements
      .map((el) => el.getAttribute('data-pin-id'))
      .filter((id): id is string => id !== null),
  )
}

async function expectElementNotInDataAttributes(page: Page, secret: string): Promise<void> {
  const leakedAt = await page.evaluate((needle) => {
    for (const el of Array.from(document.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.name.startsWith('data-') && attr.value.includes(needle)) {
          return `${el.tagName}[${attr.name}]`
        }
      }
    }
    return null
  }, secret)
  expect(leakedAt).toBeNull()
}

async function expectDialogHidden(dialog: Locator): Promise<void> {
  await expect(dialog).toBeHidden()
}

test.describe('G04 responsive layout, touch targets, and 16px input typography across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`renders AccountView (signed-out & signed-in admin) and SettingsView with zero horizontal overflow at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountAccountHarness(page, { scenario: 'signed-out' })

      // 1. AccountView signed-out
      await expect(page.getByRole('heading', { level: 2, name: '登录私人空间' })).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page)

      // 2. AccountView signed-in admin
      await remountAccountHarness(page, { scenario: 'admin' })
      await expect(page.getByRole('heading', { level: 2, name: '账号与私人空间概览' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 2, name: '邀请管理' })).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page)

      // 3. SettingsView signed-in
      await remountSettingsHarness(page, { availableModels: CONFIGURED_MODELS })
      await expect(page.getByRole('heading', { level: 2, name: '设置与隐私' })).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, { expectChoiceCards: true })

      await unmountAllHarnesses(page)
      guards.assertClean()
    })
  }
})

test.describe('G04 signed-out invite-only flow, zero registration shortcut, invalid token zero-echo, and offline notice', () => {
  test('enforces invite-only modes, wipes inputs on switch, never echoes invalid tokens, toggles secret masking, submits valid reset/login, and displays offline notice', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountAccountHarness(page, { scenario: 'signed-out' })

    const loginSecret = 'LoginSecretPass_2026_Keep!'
    const invalidTokenMarker = 'BAD-TOKEN-SECRET-MARKER-999'
    const claimSecret = 'ClaimSecretPass_2026_Keep!'
    const validResetToken = 'RstToken_0123456789_abcdefghijklmnopqrstuvw'
    const resetNewPassword = '  ResetPass🧪2026_Valid  '
    const secrets = [
      loginSecret,
      invalidTokenMarker,
      claimSecret,
      validResetToken,
      resetNewPassword,
    ]
    expect(validResetToken).toHaveLength(43)

    // Zero public registration buttons or links
    await expect(page.getByText('无公开注册入口')).toBeVisible()
    await expect(page.getByRole('button', { name: /注册|免费注册|创建账号/ })).toHaveCount(0)
    await expect(page.getByRole('link', { name: /注册|免费注册|创建账号/ })).toHaveCount(0)

    // Mode 1: 登录账号 -> fill password & reveal it
    const loginTab = page.getByRole('button', { name: '登录账号', exact: true })
    const claimTab = page.getByRole('button', { name: '领取邀请', exact: true })
    const resetTab = page.getByRole('button', { name: '口令重置', exact: true })

    await expect(loginTab).toHaveAttribute('aria-pressed', 'true')
    const loginPwdInput = page.locator('#account-login-password')
    const loginToggleBtn = page.getByRole('button', { name: '显示登录口令', exact: true })
    await expect(loginPwdInput).toHaveAttribute('type', 'password')
    await expect(loginToggleBtn).toHaveAttribute('aria-pressed', 'false')

    await page.locator('#account-login-username').fill('researcher.alpha')
    await loginPwdInput.fill(loginSecret)
    await loginToggleBtn.click()
    await expect(loginPwdInput).toHaveAttribute('type', 'text')
    await expect(page.getByRole('button', { name: '隐藏登录口令', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    // Switch to 领取邀请 -> test invalid token zero-echo while input stays masked
    await claimTab.click()
    await expect(claimTab).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('heading', { level: 2, name: '领取一次性邀请' })).toBeVisible()

    const claimTokenInput = page.locator('#account-claim-token')
    const claimPwdInput = page.locator('#account-claim-password')
    await expect(claimTokenInput).toHaveAttribute('type', 'password')
    await claimTokenInput.fill(invalidTokenMarker)
    await page.locator('#account-claim-username').fill('invited.user')
    await claimPwdInput.fill(claimSecret)

    await page.getByRole('button', { name: '领取邀请并登录', exact: true }).click()

    const claimTokenError = page.locator('#account-claim-token-error')
    await expect(claimTokenError).toBeVisible()
    await expect(claimTokenInput).toHaveAttribute('aria-invalid', 'true')
    await expect(claimTokenError).not.toContainText(invalidTokenMarker)

    const bodyTextAfterInvalid = await page.evaluate(() => document.body.innerText)
    expect(bodyTextAfterInvalid).not.toContain(invalidTokenMarker)
    expect(bodyTextAfterInvalid).not.toContain(claimSecret)
    expect((await readAccountLog(page)).claims).toHaveLength(0)

    // Toggle token visibility (password <-> text) via aria-pressed
    const claimTokenToggle = page.getByRole('button', { name: '显示邀请令牌', exact: true })
    await expect(claimTokenToggle).toHaveAttribute('aria-pressed', 'false')
    await claimTokenToggle.click()
    await expect(claimTokenInput).toHaveAttribute('type', 'text')
    const hideClaimTokenToggle = page.getByRole('button', { name: '隐藏邀请令牌', exact: true })
    await expect(hideClaimTokenToggle).toHaveAttribute('aria-pressed', 'true')
    await hideClaimTokenToggle.click()
    await expect(claimTokenInput).toHaveAttribute('type', 'password')
    await expect(claimTokenToggle).toHaveAttribute('aria-pressed', 'false')

    // Switch to 口令重置 -> verify previous mode secrets are wiped when switching back
    await resetTab.click()
    await expect(resetTab).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('heading', { level: 2, name: '使用一次性令牌重置口令' })).toBeVisible()

    await loginTab.click()
    await expect(page.locator('#account-login-password')).toHaveValue('')
    await expect(page.locator('#account-login-password')).toHaveAttribute('type', 'password')
    await expect(page.getByRole('button', { name: '显示登录口令', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
    )

    await claimTab.click()
    await expect(page.locator('#account-claim-token')).toHaveValue('')
    await expect(page.locator('#account-claim-password')).toHaveValue('')

    // Valid submit in 口令重置 triggers callback and clears secret inputs
    await resetTab.click()
    const resetTokenInput = page.locator('#account-reset-token')
    const resetPwdInput = page.locator('#account-reset-password')
    await resetTokenInput.fill(validResetToken)
    await resetPwdInput.fill(resetNewPassword)

    const resetToggle = page.getByRole('button', { name: '显示重置令牌', exact: true })
    await resetToggle.click()
    await expect(resetTokenInput).toHaveAttribute('type', 'text')
    await page.getByRole('button', { name: '隐藏重置令牌', exact: true }).click()
    await expect(resetTokenInput).toHaveAttribute('type', 'password')

    await page.getByRole('button', { name: '确认重置口令', exact: true }).click()
    await expect(
      page.getByRole('region', { name: '使用一次性令牌重置口令' }).getByRole('status'),
    ).toContainText('口令已重置')
    await expect(resetTokenInput).toHaveValue('')
    await expect(resetPwdInput).toHaveValue('')
    await expect(resetTokenInput).toHaveAttribute('type', 'password')
    await expect(resetPwdInput).toHaveAttribute('type', 'password')

    const logAfterReset = await readAccountLog(page)
    expect(logAfterReset.resets).toEqual([
      {
        tokenLength: 43,
        newPasswordCodePoints: Array.from(resetNewPassword).length,
      },
    ])

    // Offline notice renders clearly when offline: true
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g04Account?.update({ offline: true })
    })
    const offlineBanner = page.locator('[role="status"]').filter({ hasText: '当前处于离线状态' })
    await expect(offlineBanner).toBeVisible()
    await expect(offlineBanner).toContainText('登录账号、领取邀请和口令重置均需要联网与服务器核验')

    // Valid login submit triggers callback and enters signed-in state
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g04Account?.update({ offline: false })
    })
    await loginTab.click()
    await page.locator('#account-login-username').fill('researcher.alpha')
    await page.locator('#account-login-password').fill(loginSecret)
    await page.getByRole('button', { name: '登录私人空间', exact: true }).click()

    await expect(page.locator('[data-account-state="signed-in"]')).toBeVisible()
    const logAfterLogin = await readAccountLog(page)
    expect(logAfterLogin.logins).toEqual([
      {
        login: 'researcher.alpha',
        passwordCodePoints: Array.from(loginSecret).length,
      },
    ])
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(loginSecret)

    guards.assertClean(secrets)
  })
})

test.describe('G04 ordinary vs admin isolation and single-reveal invitation lifecycle', () => {
  test('hides all invite management controls for ordinary members and enforces single-reveal + Dialog Escape/keyboard revoke for admins', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountAccountHarness(page, { scenario: 'ordinary' })

    // Ordinary member (canInvite: false): zero invite creation/revocation controls
    await expect(page.locator('[data-account-state="signed-in"][data-can-invite="false"]')).toBeVisible()
    await expect(page.getByText('普通成员', { exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: '私人空间权限说明' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: '邀请管理' })).toHaveCount(0)
    await expect(page.locator('#account-invite-days')).toHaveCount(0)
    await expect(
      page.getByRole('button', { name: /签发一次性邀请|撤销邀请|复制邀请令牌|我已保存，清除明文显示/ }),
    ).toHaveCount(0)
    await expect(page.getByRole('region', { name: '一次性邀请令牌明文回执' })).toHaveCount(0)

    // Admin member (canInvite: true): single-reveal invitation + revoke dialog Escape & keyboard confirm
    await remountAccountHarness(page, { scenario: 'admin' })
    await expect(page.locator('[data-account-state="signed-in"][data-can-invite="true"]')).toBeVisible()
    await expect(page.getByText('邀请管理员', { exact: true })).toBeVisible()

    await page.locator('#account-invite-days').fill('14')
    await page.getByRole('button', { name: '签发一次性邀请', exact: true }).click()

    const receiptRegion = page.getByRole('region', { name: '一次性邀请令牌明文回执' })
    await expect(receiptRegion).toBeVisible()

    const tokenText = (await receiptRegion.locator('code').textContent())?.trim() ?? ''
    expect(tokenText).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(tokenText).toHaveLength(43)

    // Token must NOT exist in any data-* attribute or console output
    await expectElementNotInDataAttributes(page, tokenText)
    guards.assertClean([tokenText])

    // Click "我已保存，清除明文显示" -> token disappears from entire DOM
    await page.getByRole('button', { name: '我已保存，清除明文显示', exact: true }).click()
    await expect(receiptRegion).toHaveCount(0)
    const htmlAfterClear = await page.evaluate(() => document.documentElement.innerHTML)
    expect(htmlAfterClear).not.toContain(tokenText)
    const inviteSection = page.getByRole('region', { name: '邀请管理' })
    await expect(inviteSection.getByRole('status')).toContainText(
      '已清除本次一次性邀请令牌的明文显示',
    )

    // Revoke invitation Dialog -> Escape cancels, restores focus, and does NOT revoke
    const activeInviteItems = page.locator('li[data-invitation-status="active"]')
    const activeCountBefore = await activeInviteItems.count()
    expect(activeCountBefore).toBeGreaterThanOrEqual(2)

    const firstRevokeBtn = activeInviteItems.first().getByRole('button', { name: '撤销邀请', exact: true })
    await firstRevokeBtn.click()

    const revokeDialog = page.getByRole('dialog', { name: '确认撤销该邀请' })
    await expect(revokeDialog).toBeVisible()

    await page.keyboard.press('Escape')
    await expectDialogHidden(revokeDialog)
    await expect(firstRevokeBtn).toBeFocused()
    expect((await readAccountLog(page)).revokedInvitations).toEqual([])
    await expect(activeInviteItems).toHaveCount(activeCountBefore)

    // Reopen and confirm via keyboard Enter
    await page.keyboard.press('Enter')
    await expect(revokeDialog).toBeVisible()
    const confirmRevokeBtn = revokeDialog.getByRole('button', { name: '确认撤销邀请', exact: true })
    await confirmRevokeBtn.focus()
    await page.keyboard.press('Enter')

    await expectDialogHidden(revokeDialog)
    const logAfterRevoke = await readAccountLog(page)
    expect(logAfterRevoke.createdInvitations).toHaveLength(1)
    expect(logAfterRevoke.createdInvitations[0]?.expiresInDays).toBe(14)
    expect(logAfterRevoke.revokedInvitations).toEqual([
      logAfterRevoke.createdInvitations[0]?.invitationId,
    ])
    await expect(
      inviteSection.getByRole('status').filter({ hasText: '已撤销所选邀请，对应令牌已失效' }),
    ).toBeVisible()
    await expect(activeInviteItems).toHaveCount(activeCountBefore - 1)

    guards.assertClean([tokenText])
  })
})

test.describe('G04 session management and change password confirmation', () => {
  test('protects current session from revocation, handles Escape/confirm for other session, and confirms password change cleanly', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 768, height: 900 })
    const guards = await mountAccountHarness(page, { scenario: 'ordinary' })

    const oldSecret = 'OldPassword_Secret_2026!'
    const newSecret = '  NewPassword🧪Secret_2026!  '

    // Current session badge & zero revoke button
    const currentSessionRow = page.locator('li[data-session-current="true"]')
    await expect(currentSessionRow).toHaveCount(1)
    await expect(currentSessionRow).toContainText('当前会话')
    await expect(currentSessionRow.getByRole('button')).toHaveCount(0)

    // Other session revoke: Escape cancels & restores focus; confirming revokes with status feedback
    const otherSessionRow = page.locator('li[data-session-current="false"]')
    await expect(otherSessionRow).toHaveCount(1)
    const revokeSessionBtn = otherSessionRow.getByRole('button', { name: '撤销会话', exact: true })
    await revokeSessionBtn.click()

    const revokeSessionDialog = page.getByRole('dialog', { name: '确认撤销该设备会话' })
    await expect(revokeSessionDialog).toBeVisible()

    await page.keyboard.press('Escape')
    await expectDialogHidden(revokeSessionDialog)
    await expect(revokeSessionBtn).toBeFocused()
    expect((await readAccountLog(page)).revokedSessions).toEqual([])
    await expect(otherSessionRow).toHaveCount(1)

    await revokeSessionBtn.click()
    await expect(revokeSessionDialog).toBeVisible()
    await revokeSessionDialog.getByRole('button', { name: '确认撤销会话', exact: true }).click()

    await expectDialogHidden(revokeSessionDialog)
    await expect(otherSessionRow).toHaveCount(0)
    await expect(
      page.getByRole('region', { name: '登录会话与设备' }).getByRole('status'),
    ).toContainText('已撤销选定会话，该端需重新登录')
    expect((await readAccountLog(page)).revokedSessions).toEqual([
      '33333333-3333-4333-8333-333333333332',
    ])

    // Change password opens confirmation dialog, clears inputs, and never leaks secrets
    const oldPwdInput = page.locator('#account-change-old-password')
    const newPwdInput = page.locator('#account-change-new-password')
    await oldPwdInput.fill(oldSecret)
    await newPwdInput.fill(newSecret)

    const changePwdBtn = page.getByRole('button', { name: '修改口令', exact: true })
    await changePwdBtn.click()

    const pwdDialog = page.getByRole('dialog', { name: '确认修改口令并使全部会话失效' })
    await expect(pwdDialog).toBeVisible()
    expect((await readAccountLog(page)).passwordChanges).toEqual([])

    // Escape cancels without invoking callback and restores focus
    await page.keyboard.press('Escape')
    await expectDialogHidden(pwdDialog)
    await expect(changePwdBtn).toBeFocused()
    expect((await readAccountLog(page)).passwordChanges).toEqual([])

    // Reopen and confirm
    await changePwdBtn.click()
    await expect(pwdDialog).toBeVisible()
    await pwdDialog
      .getByRole('button', { name: '确认修改口令并使全部会话失效', exact: true })
      .click()

    await expectDialogHidden(pwdDialog)
    await expect(oldPwdInput).toHaveValue('')
    await expect(newPwdInput).toHaveValue('')
    await expect(oldPwdInput).toHaveAttribute('type', 'password')
    await expect(newPwdInput).toHaveAttribute('type', 'password')
    await expect(
      page.getByRole('region', { name: '修改登录口令' }).getByRole('status'),
    ).toContainText('口令已修改成功')

    const log = await readAccountLog(page)
    expect(log.passwordChanges).toEqual([
      {
        oldPasswordCodePoints: Array.from(oldSecret).length,
        newPasswordCodePoints: Array.from(newSecret).length,
      },
    ])
    const pageText = await page.evaluate(() => document.body.innerText)
    expect(pageText).not.toContain(oldSecret)
    expect(pageText).not.toContain(newSecret)

    guards.assertClean([oldSecret, newSecret])
  })
})

test.describe('G04 logout split flow (clean vs unsynced)', () => {
  test('confirms clean keep-local logout when unsyncedCount === 0 and enforces 3-branch + 2-step clear-local with Escape reset when unsyncedCount === 3', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountAccountHarness(page, { scenario: 'admin', unsyncedCount: 0 })

    // 1. Clean logout (unsyncedCount === 0)
    await page.getByRole('button', { name: '退出登录', exact: true }).click()
    const cleanDialog = page.getByRole('dialog', { name: '确认退出当前账号' })
    await expect(cleanDialog).toBeVisible()
    await expect(cleanDialog).toContainText('没有未同步草稿')
    await cleanDialog.getByRole('button', { name: '确认退出登录', exact: true }).click()

    await expectDialogHidden(cleanDialog)
    await expect(page.locator('[data-account-state="signed-out"]')).toBeVisible()
    expect((await readAccountLog(page)).logouts).toEqual(['keep-local'])

    // 2. Unsynced logout (unsyncedCount === 3, offline: true)
    await remountAccountHarness(page, {
      scenario: 'admin-unsynced',
      unsyncedCount: 3,
      offline: true,
    })

    const logoutTrigger = page.getByRole('button', { name: /退出登录/ })
    await expect(logoutTrigger).toContainText('未同步 3 项')
    await logoutTrigger.click()

    const splitDialog = page.getByRole('dialog', { name: '退出前请处理本机未同步项' })
    await expect(splitDialog).toBeVisible()
    await expect(splitDialog).toContainText('3 项未同步草稿或待传原件')
    await expect(splitDialog).toContainText('当前处于离线状态')

    // Branch A: 先去同步 -> triggers sync callback without logging out
    await splitDialog.getByRole('button', { name: '先去同步', exact: true }).click()
    await expectDialogHidden(splitDialog)
    await expect(page.locator('[data-account-state="signed-in"]')).toBeVisible()
    const logAfterSync = await readAccountLog(page)
    expect(logAfterSync.goToSyncCount).toBe(1)
    expect(logAfterSync.logouts).toEqual([])

    // Branch B: 清空本机未传项并退出 -> 2-step confirmation + Escape reset & focus restoration
    await logoutTrigger.click()
    await expect(splitDialog).toBeVisible()
    await splitDialog.getByRole('button', { name: '清空本机未传项并退出', exact: true }).click()

    // First click must NOT call onLogout
    expect((await readAccountLog(page)).logouts).toEqual([])
    const confirmClearDialog = page.getByRole('dialog', { name: '二次确认：清空本机未传项并退出' })
    await expect(confirmClearDialog).toBeVisible()
    await expect(confirmClearDialog).toContainText('永久丢失提醒')

    // Escape closes dialog, resets step, restores focus, and does NOT call onLogout
    await page.keyboard.press('Escape')
    await expectDialogHidden(confirmClearDialog)
    await expect(logoutTrigger).toBeFocused()
    expect((await readAccountLog(page)).logouts).toEqual([])
    await expect(page.locator('[data-account-state="signed-in"]')).toBeVisible()

    // Reopen -> verify dialog reset back to step 1, then complete step 2 clear-local
    await logoutTrigger.click()
    await expect(splitDialog).toBeVisible()
    await splitDialog.getByRole('button', { name: '清空本机未传项并退出', exact: true }).click()
    await expect(confirmClearDialog).toBeVisible()
    await confirmClearDialog.getByRole('button', { name: '确认清空并退出', exact: true }).click()

    await expectDialogHidden(confirmClearDialog)
    await expect(page.locator('[data-account-state="signed-out"]')).toBeVisible()
    expect((await readAccountLog(page)).logouts).toEqual(['clear-local'])

    // Branch C: 保留本机未传项并退出 -> triggers keep-local
    await remountAccountHarness(page, { scenario: 'admin-unsynced', unsyncedCount: 3 })
    await page.getByRole('button', { name: /退出登录/ }).click()
    const splitDialog2 = page.getByRole('dialog', { name: '退出前请处理本机未同步项' })
    await expect(splitDialog2).toBeVisible()
    await splitDialog2.getByRole('button', { name: '保留本机未传项并退出', exact: true }).click()

    await expectDialogHidden(splitDialog2)
    await expect(page.locator('[data-account-state="signed-out"]')).toBeVisible()
    expect((await readAccountLog(page)).logouts).toEqual(['keep-local'])

    guards.assertClean()
  })
})

test.describe('G04 synchronous account-switch isolation across AccountView and SettingsView', () => {
  test('wipes receipts, open dialogs, draft passwords, and dirty settings/conflicts synchronously when switching from Account A to Account B', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountAccountHarness(page, { scenario: 'admin' })

    const accountADraftSecret = 'AccountA_UnsavedPassword_999!'

    // Populate Account A transient state: one-time invite receipt + draft password + open revoke dialog
    await page.getByRole('button', { name: '签发一次性邀请', exact: true }).click()
    const receiptRegion = page.getByRole('region', { name: '一次性邀请令牌明文回执' })
    await expect(receiptRegion).toBeVisible()
    const tokenA = (await receiptRegion.locator('code').textContent())?.trim() ?? ''
    expect(tokenA).toHaveLength(43)

    await page.locator('#account-change-old-password').fill(accountADraftSecret)
    await page
      .locator('li[data-invitation-status="active"]')
      .first()
      .getByRole('button', { name: '撤销邀请', exact: true })
      .click()
    await expect(page.getByRole('dialog', { name: '确认撤销该邀请' })).toBeVisible()

    // Switch synchronously to Account B (ordinary member)
    await page.evaluate((nextSession) => {
      ;(window as HarnessWindow).__g04Account?.switchAccount(nextSession)
    }, ACCOUNT_B_SESSION)

    await expect(page.locator('[data-account-state="signed-in"][data-can-invite="false"]')).toBeVisible()
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.getByRole('region', { name: '一次性邀请令牌明文回执' })).toHaveCount(0)
    await expect(page.locator('#account-change-old-password')).toHaveValue('')
    await expect(page.getByRole('button', { name: /签发一次性邀请|撤销邀请/ })).toHaveCount(0)

    const accountDomAfterSwitch = await page.evaluate(() => document.documentElement.innerHTML)
    expect(accountDomAfterSwitch).not.toContain(tokenA)
    expect(accountDomAfterSwitch).not.toContain(accountADraftSecret)

    // Now test SettingsView synchronous switch from Account A (dirty + conflict) to Account B
    await remountSettingsHarness(page, {
      availableModels: CONFIGURED_MODELS,
      simulateNextConflict: {
        version: 2,
        home: 'find',
        pins: ['daily', 'files'],
        aiEnabled: false,
        textModelId: null,
        visionModelId: null,
      },
    })

    // Create dirty edits and trigger conflict banner on Account A
    await page.getByRole('radio', { name: /实验库/ }).check()
    await page.getByRole('button', { name: '固定「待整理」', exact: true }).click()
    await page.getByRole('button', { name: '保存设置', exact: true }).click()
    await expect(page.getByTestId('settings-conflict-banner')).toBeVisible()

    // Switch synchronously to Account B via setState
    await page.evaluate(
      ({ nextSession, nextPrefs }) => {
        ;(window as HarnessWindow).__g04Settings?.setState({
          session: nextSession,
          sessionGeneration: 2,
          preferences: nextPrefs,
          availableModels: [],
          conflict: null,
          saveState: { state: 'synced' },
        })
      },
      { nextSession: ACCOUNT_B_SESSION, nextPrefs: ACCOUNT_B_PREFERENCES },
    )

    const settingsRoot = page.getByTestId('settings-view')
    await expect(settingsRoot).toHaveAttribute('data-session-user', ACCOUNT_B_SESSION.userId)
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v4')
    await expect(page.getByTestId('settings-conflict-banner')).toHaveCount(0)
    await expect(page.getByRole('radio', { name: /全局查找/ })).toBeChecked()
    await expect(page.getByRole('radio', { name: /实验库/ })).not.toBeChecked()
    expect(await getPinnedIds(page)).toEqual(['files'])
    await expect(page.locator('input[name="aiEnabled"]')).toBeDisabled()
    await expect(page.locator('input[name="aiEnabled"]')).not.toBeChecked()
    await expect(page.getByRole('button', { name: '保存设置', exact: true })).toBeDisabled()

    guards.assertClean([tokenA, accountADraftSecret])
  })
})

test.describe('G04 SettingsView preferences patch, pins keyboard reorder, AI privacy guards, and VERSION_CONFLICT recovery', () => {
  test('submits minimal home patch via keyboard, adds/reorders/removes pins via keyboard, enforces unconfigured AI lock and configured whitelist with zero custom URL/key inputs, and resolves VERSION_CONFLICT via rebase and adopt', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountSettingsHarness(page, { availableModels: [] })

    // 1. Unconfigured AI (availableModels: []): toggle disabled & unchecked, selects disabled, ZERO URL/API-key inputs
    await expect(page.getByTestId('ai-privacy-boundary')).toContainText('默认关闭 AI')
    await expect(page.getByTestId('ai-status-badge')).toHaveText('AI 已关闭（未配置部署模型）')
    const aiToggle = page.locator('input[name="aiEnabled"]')
    const textSelect = page.locator('select[name="textModelId"]')
    const visionSelect = page.locator('select[name="visionModelId"]')

    await expect(aiToggle).toBeDisabled()
    await expect(aiToggle).not.toBeChecked()
    await expect(textSelect).toBeDisabled()
    await expect(visionSelect).toBeDisabled()
    await expect(
      page.locator(
        'input[type="text"], input[type="url"], input[type="password"], input[type="email"], textarea',
      ),
    ).toHaveCount(0)

    // 2. Default home change via keyboard -> minimal EditPreferences patch (baseVersion + home only)
    const saveBtn = page.getByRole('button', { name: '保存设置', exact: true })
    await expect(saveBtn).toBeDisabled()

    const workbenchRadio = page.getByRole('radio', { name: /工作台/ })
    const libraryRadio = page.getByRole('radio', { name: /实验库/ })
    await expect(workbenchRadio).toBeChecked()
    await workbenchRadio.focus()
    await page.keyboard.press('ArrowDown')
    await expect(libraryRadio).toBeChecked()
    await expect(saveBtn).toBeEnabled()

    await saveBtn.click()
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v2')
    await expect(page.getByTestId('settings-success-banner')).toContainText('设置已保存（v2）')

    const logAfterHome = await readSettingsLog(page)
    expect(logAfterHome.saves).toHaveLength(1)
    expect(logAfterHome.saves[0]).toEqual({ baseVersion: 1, home: 'library' })
    expect(Object.keys(logAfterHome.saves[0] ?? {})).toHaveLength(2)

    // 3. Pins: add, keyboard reorder up/down, remove -> verify exact submitted order
    expect(await getPinnedIds(page)).toEqual(['daily', 'workflow'])
    await page.getByRole('button', { name: '固定「待整理」', exact: true }).click()
    expect(await getPinnedIds(page)).toEqual(['daily', 'workflow', 'inbox'])
    await expect(page.getByTestId('pins-counter')).toHaveText('已固定 3 / 12')

    // Move "待整理" up twice via keyboard Enter to index 0, then down once to index 1
    const moveInboxUp = page.getByRole('button', { name: '上移「待整理」', exact: true })
    await moveInboxUp.focus()
    await page.keyboard.press('Enter')
    expect(await getPinnedIds(page)).toEqual(['daily', 'inbox', 'workflow'])
    await expect(moveInboxUp).toBeFocused()

    await page.keyboard.press('Enter')
    expect(await getPinnedIds(page)).toEqual(['inbox', 'daily', 'workflow'])
    const moveInboxDown = page.getByRole('button', { name: '下移「待整理」', exact: true })
    await expect(moveInboxDown).toBeFocused()

    await page.keyboard.press('Enter')
    expect(await getPinnedIds(page)).toEqual(['daily', 'inbox', 'workflow'])

    // Remove "工作流"
    await page.getByRole('button', { name: '移除「工作流」', exact: true }).click()
    expect(await getPinnedIds(page)).toEqual(['daily', 'inbox'])
    await expect(page.getByTestId('pins-counter')).toHaveText('已固定 2 / 12')

    await saveBtn.click()
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v3')
    const logAfterPins = await readSettingsLog(page)
    expect(logAfterPins.saves[1]).toEqual({
      baseVersion: 2,
      pins: ['daily', 'inbox'],
    })

    // 4. Configured AI whitelist (availableModels: [...]): enable AI + pick whitelisted model, zero free-text URL inputs
    await remountSettingsHarness(page, { availableModels: CONFIGURED_MODELS })
    await expect(
      page.locator(
        'input[type="text"], input[type="url"], input[type="password"], input[type="email"], textarea',
      ),
    ).toHaveCount(0)

    const aiToggleWhitelisted = page.locator('input[name="aiEnabled"]')
    const textSelectWhitelisted = page.locator('select[name="textModelId"]')
    const visionSelectWhitelisted = page.locator('select[name="visionModelId"]')

    await expect(aiToggleWhitelisted).toBeEnabled()
    await expect(aiToggleWhitelisted).not.toBeChecked()
    await aiToggleWhitelisted.check()

    // Enabling AI without choosing any model must be blocked with validation alert
    await page.getByRole('button', { name: '保存设置', exact: true }).click()
    await expect(page.getByTestId('settings-validation-summary')).toContainText(
      '启用 AI 前请至少选择一个受管文本模型或视觉模型',
    )
    expect((await readSettingsLog(page)).saves).toHaveLength(0)

    await textSelectWhitelisted.selectOption('managed-text-v1')
    await visionSelectWhitelisted.selectOption('managed-vision-v1')
    await page.getByRole('button', { name: '保存设置', exact: true }).click()

    await expect(page.getByTestId('ai-status-badge')).toHaveText('AI 已启用')
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v2')
    const logAfterAi = await readSettingsLog(page)
    expect(logAfterAi.saves[0]).toEqual({
      baseVersion: 1,
      aiEnabled: true,
      textModelId: 'managed-text-v1',
      visionModelId: 'managed-vision-v1',
    })

    // 5. VERSION_CONFLICT: preserve pending local edits, display version mismatch, rebase & re-save cleanly, then test adopt server latest
    await remountSettingsHarness(page, {
      simulateNextConflict: {
        version: 3,
        home: 'find',
        pins: ['daily', 'files'],
        aiEnabled: false,
        textModelId: null,
        visionModelId: null,
      },
    })

    await page.getByRole('radio', { name: /实验库/ }).check()
    await page.getByRole('button', { name: '固定「待整理」', exact: true }).click()
    await page.getByRole('button', { name: '保存设置', exact: true }).click()

    const conflictBanner = page.getByTestId('settings-conflict-banner')
    await expect(conflictBanner).toBeVisible()
    await expect(conflictBanner).toContainText('当前修改基于 v1，服务器最新为 v3')
    await expect(conflictBanner).toContainText('本地未提交修改已保留')

    // Pending local edits must remain intact while conflict is displayed
    await expect(page.getByRole('radio', { name: /实验库/ })).toBeChecked()
    expect(await getPinnedIds(page)).toEqual(['daily', 'workflow', 'inbox'])

    // Path A: rebase local edits on top of latest server version (v3) and re-save cleanly -> v4
    await conflictBanner
      .getByRole('button', { name: '保留本地修改并基于最新版保存', exact: true })
      .click()
    await expect(conflictBanner).toHaveCount(0)
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v3')
    await expect(page.getByRole('radio', { name: /实验库/ })).toBeChecked()
    expect(await getPinnedIds(page)).toEqual(['daily', 'workflow', 'inbox'])

    await page.getByRole('button', { name: '保存设置', exact: true }).click()
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v4')
    await expect(page.getByTestId('settings-success-banner')).toContainText('设置已保存（v4）')

    const logAfterRebase = await readSettingsLog(page)
    expect(logAfterRebase.conflictResolutions[0]).toEqual({
      action: 'rebase_local',
      serverVersion: 3,
    })
    expect(logAfterRebase.saves[1]).toEqual({
      baseVersion: 3,
      home: 'library',
      pins: ['daily', 'workflow', 'inbox'],
    })

    // Path B: simulate another VERSION_CONFLICT (v4 -> v6) and adopt server latest cleanly
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g04Settings?.setState({
        simulateNextConflict: {
          version: 6,
          home: 'find',
          pins: ['files'],
          aiEnabled: false,
          textModelId: null,
          visionModelId: null,
        },
      })
    })

    await page.getByRole('radio', { name: /工作台/ }).check()
    await page.getByRole('button', { name: '保存设置', exact: true }).click()

    await expect(conflictBanner).toBeVisible()
    await expect(conflictBanner).toContainText('当前修改基于 v4，服务器最新为 v6')
    await expect(page.getByRole('radio', { name: /工作台/ })).toBeChecked()

    await conflictBanner.getByRole('button', { name: '采用服务器最新设置', exact: true }).click()
    await expect(conflictBanner).toHaveCount(0)
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v6')
    await expect(page.getByRole('radio', { name: /全局查找/ })).toBeChecked()
    expect(await getPinnedIds(page)).toEqual(['files'])
    await expect(page.getByRole('button', { name: '保存设置', exact: true })).toBeDisabled()

    const logAfterAdopt = await readSettingsLog(page)
    expect(logAfterAdopt.conflictResolutions[1]).toEqual({
      action: 'adopt_server',
      serverVersion: 6,
    })

    guards.assertClean()
  })

  test('REQ-G04-01: enforces cross-account loading fence, 3-way conflict intent rebase, stale session-revoke invalidation, and offline local-lock honesty in real Edge', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })

    // 1. Cross-account loading fence: SESSION_A has private-A -> switch to SESSION_B with loading=true and stale prefs
    const stalePrivatePrefs = {
      version: 1,
      home: 'workbench' as const,
      pins: ['private-A'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    const guards = await mountSettingsHarness(page, {
      preferences: stalePrivatePrefs,
      loading: false,
    })
    await expect(page.getByTestId('settings-view')).toContainText('private-A')

    await page.evaluate(
      ({ nextSession, stalePrefs }) => {
        ;(window as HarnessWindow).__g04Settings?.setState({
          session: nextSession,
          sessionGeneration: 2,
          loading: true,
          preferences: stalePrefs,
        })
      },
      { nextSession: ACCOUNT_B_SESSION, stalePrefs: stalePrivatePrefs },
    )

    await expect(page.getByTestId('settings-view')).toHaveAttribute('data-settings-state', 'loading')
    expect(await page.evaluate(() => document.body.innerText)).not.toContain('private-A')
    await expect(page.getByRole('button', { name: '保存设置', exact: true })).toHaveCount(0)

    await page.evaluate((freshB) => {
      ;(window as HarnessWindow).__g04Settings?.setState({
        loading: false,
        preferences: freshB,
      })
    }, ACCOUNT_B_PREFERENCES)

    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v4')
    expect(await page.evaluate(() => document.body.innerText)).not.toContain('private-A')

    // 2. Three-way edit-intent rebase: v1 has AI enabled + managed text model + daily/workflow pins;
    //    user edits ONLY home -> library; conflict returns v2 with AI disabled, null model, inbox pin.
    //    Rebase + re-save MUST send strictly { baseVersion: 2, home: 'library' }.
    await remountSettingsHarness(page, {
      availableModels: CONFIGURED_MODELS,
      preferences: {
        version: 1,
        home: 'workbench',
        pins: ['daily', 'workflow'],
        aiEnabled: true,
        textModelId: 'managed-text-v1',
        visionModelId: null,
      },
      simulateNextConflict: {
        version: 2,
        home: 'workbench',
        pins: ['inbox'],
        aiEnabled: false,
        textModelId: null,
        visionModelId: null,
      },
    })

    await page.getByRole('radio', { name: /实验库/ }).check()
    await page.getByRole('button', { name: '保存设置', exact: true }).click()

    const conflictBanner = page.getByTestId('settings-conflict-banner')
    await expect(conflictBanner).toBeVisible()
    await conflictBanner
      .getByRole('button', { name: '保留本地修改并基于最新版保存', exact: true })
      .click()

    await expect(conflictBanner).toHaveCount(0)
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v2')
    await expect(page.getByRole('radio', { name: /实验库/ })).toBeChecked()
    await expect(page.locator('input[name="aiEnabled"]')).not.toBeChecked()
    await expect(page.locator('select[name="textModelId"]')).toHaveValue('')
    expect(await getPinnedIds(page)).toEqual(['inbox'])

    await page.getByRole('button', { name: '保存设置', exact: true }).click()
    await expect(page.getByTestId('settings-version-badge')).toHaveText('当前版本 v3')
    const rebaseLog = await readSettingsLog(page)
    expect(rebaseLog.saves[1]).toEqual({ baseVersion: 2, home: 'library' })

    // 3. Stale session-revoke dialog invalidation + offline zero-unsynced local-lock honesty
    await remountAccountHarness(page, {
      scenario: 'admin',
      offline: false,
      unsyncedCount: 0,
    })

    const otherSessionRevokeBtn = page
      .locator('li[data-session-current="false"]')
      .first()
      .getByRole('button', { name: '撤销会话', exact: true })
    await otherSessionRevokeBtn.click()
    const revokeSessionDialog = page.getByRole('dialog', { name: '确认撤销该设备会话' })
    await expect(revokeSessionDialog).toBeVisible()

    // Mutate same generation so the targeted session becomes current=true -> dialog MUST auto-close cleanly
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g04Account?.update({
        sessions: {
          items: [
            {
              id: '33333333-3333-4333-8333-333333333332',
              current: true,
              kind: 'device',
              expiresAt: '2026-12-29T08:30:00.000Z',
            },
          ],
        },
      })
    })
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    expect((await readAccountLog(page)).revokedSessions).toEqual([])

    // Flip offline=true with unsyncedCount=0 -> logout must clearly state local lock rather than promising remote revocation
    await page.evaluate(() => {
      ;(window as HarnessWindow).__g04Account?.update({ offline: true, unsyncedCount: 0 })
    })
    await page.getByRole('button', { name: '退出登录', exact: true }).click()
    const offlineLogoutDialog = page.getByRole('dialog', { name: '离线锁定本机并退出当前账号' })
    await expect(offlineLogoutDialog).toBeVisible()
    await expect(offlineLogoutDialog).toContainText('暂无法通知服务器撤销远端会话')
    await offlineLogoutDialog.getByRole('button', { name: '锁定本机并退出', exact: true }).click()
    expect((await readAccountLog(page)).logouts).toEqual(['keep-local'])

    guards.assertClean()
  })
})
