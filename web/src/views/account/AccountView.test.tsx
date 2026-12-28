// @vitest-environment jsdom
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import {
  AccountView,
  LogoutSplitDialog,
  countCodePoints,
  extractSafeErrorCode,
  formatByteLimit,
  hasLoneSurrogate,
  mapAccountError,
  validateExpiresInDays,
  validateLogin,
  validatePassword,
  validateToken,
  type InvitationReceipt,
  type ManagedInvitationSummary,
  type SessionList,
} from './index.ts'
import {
  HARNESS_ADMIN_SESSION,
  HARNESS_ORDINARY_SESSION,
  mountAccountViewHarness,
} from './harness.ts'

const VALID_TOKEN_43 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const INVITE_RECEIPT_TOKEN = 'ZzYyXxWwVvUuTtSsRrQqPpOoNnMmLlKkJjIiHhGg_-1'

const ADMIN_SESSION: Session = {
  userId: '11111111-1111-4111-8111-111111111111',
  spaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  canInvite: true,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

const ORDINARY_SESSION: Session = {
  userId: '22222222-2222-4222-8222-222222222222',
  spaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  canInvite: false,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

const SAMPLE_SESSIONS: SessionList = {
  items: [
    {
      id: '33333333-3333-4333-8333-333333333331',
      current: true,
      kind: 'web',
      expiresAt: '2026-12-30T12:00:00.000Z',
    },
    {
      id: '33333333-3333-4333-8333-333333333332',
      current: false,
      kind: 'device',
      expiresAt: '2026-12-29T08:30:00.000Z',
    },
  ],
}

const SAMPLE_INVITATIONS: readonly ManagedInvitationSummary[] = [
  {
    id: '44444444-4444-4444-8444-444444444441',
    status: 'active',
    expiresAt: '2026-12-30T12:00:00.000Z',
  },
  {
    id: '44444444-4444-4444-8444-444444444442',
    status: 'claimed',
    expiresAt: '2026-12-28T12:00:00.000Z',
  },
  {
    id: '44444444-4444-4444-8444-444444444443',
    status: 'revoked',
    expiresAt: '2026-12-27T12:00:00.000Z',
  },
  {
    id: '44444444-4444-4444-8444-444444444444',
    status: 'expired',
    expiresAt: '2026-12-20T12:00:00.000Z',
  },
]

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function spyOnConsole() {
  return {
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  }
}

describe('account-validation rules and zero-echo error mapping', () => {
  test('validateLogin enforces 3..80 ASCII without silent trimming or echoing raw input', () => {
    expect(validateLogin('abc')).toEqual({ valid: true })
    expect(validateLogin('researcher.01_lab@uni-edu')).toEqual({ valid: true })
    expect(validateLogin('a'.repeat(80))).toEqual({ valid: true })

    for (const bad of ['', 'ab', 'a'.repeat(81), ' alice', 'alice ', 'al ice', '研究员01', 'bad/name']) {
      const res = validateLogin(bad)
      expect(res.valid).toBe(false)
      if (!res.valid && bad.trim().length > 0) {
        expect(res.message).not.toContain(bad)
      }
    }
  })

  test('validatePassword uses Unicode code points, preserves whitespace, accepts emoji, rejects NUL and lone surrogates', () => {
    const emoji12 = '🧪'.repeat(12)
    const emoji11 = '🧪'.repeat(11)
    const emoji256 = '🧪'.repeat(256)
    const emoji257 = '🧪'.repeat(257)

    expect(emoji11.length).toBe(22)
    expect(countCodePoints(emoji11)).toBe(11)
    expect(countCodePoints(emoji12)).toBe(12)
    expect(hasLoneSurrogate(emoji12)).toBe(false)

    expect(validatePassword(emoji12)).toEqual({ valid: true })
    expect(validatePassword(emoji256)).toEqual({ valid: true })
    expect(validatePassword('  spaced pass  ')).toEqual({ valid: true })
    expect(validatePassword('   123456   ')).toEqual({ valid: true })

    expect(validatePassword(emoji11).valid).toBe(false)
    expect(validatePassword(emoji257).valid).toBe(false)

    const withNul = 'validPass123\u0000!'
    const nulRes = validatePassword(withNul)
    expect(nulRes.valid).toBe(false)
    if (!nulRes.valid) expect(nulRes.message).not.toContain('validPass123')

    const loneHigh = 'validPass123\uD800'
    const loneHighMid = 'validPass12\uD800z'
    const loneLow = 'validPass123\uDC00'
    const reversedPair = 'validPass12\uDC00\uD800'

    for (const bad of [loneHigh, loneHighMid, loneLow, reversedPair]) {
      expect(hasLoneSurrogate(bad)).toBe(true)
      const res = validatePassword(bad)
      expect(res.valid).toBe(false)
      if (!res.valid) expect(res.message).not.toContain('validPass')
    }
  })

  test('validateToken enforces exact 43 base64url chars and never echoes raw token or URL', () => {
    expect(validateToken(VALID_TOKEN_43)).toEqual({ valid: true })

    const leakedUrl = 'https://secret.example.test/claim?token=SECRET_XYZ_1234567890'
    const badInputs = [
      '',
      VALID_TOKEN_43.slice(0, 42),
      `${VALID_TOKEN_43}A`,
      ` ${VALID_TOKEN_43}`,
      `${VALID_TOKEN_43} `,
      'bad!token@with#invalid$chars%12345678901234',
      leakedUrl,
    ]

    for (const bad of badInputs) {
      const res = validateToken(bad)
      expect(res.valid).toBe(false)
      if (!res.valid && bad.length > 0) {
        expect(res.message).not.toContain(bad)
        expect(res.message).not.toContain('SECRET_XYZ')
        expect(res.message).not.toContain('https://')
      }
    }
  })

  test('validateExpiresInDays enforces integer 1..30', () => {
    expect(validateExpiresInDays(1)).toEqual({ valid: true, value: 1 })
    expect(validateExpiresInDays('7')).toEqual({ valid: true, value: 7 })
    expect(validateExpiresInDays('30')).toEqual({ valid: true, value: 30 })

    for (const bad of [0, 31, -5, 7.5, Number.NaN, '', '0', '31', '7.5', 'abc', '1e2']) {
      expect(validateExpiresInDays(bad).valid).toBe(false)
    }
  })

  test('mapAccountError maps all A02 and session-client codes safely with zero raw payload echo', () => {
    const knownCodes = [
      'SESSION_EXPIRED',
      'INVALID_INPUT',
      'FORBIDDEN',
      'NOT_FOUND',
      'RATE_LIMITED',
      'TEMPORARY_FAILURE',
      'NETWORK_INTERRUPTED',
      'SESSION_BUSY',
      'SESSION_LOCKED',
      'STALE_SESSION',
      'INVALID_RESPONSE',
    ]

    for (const code of knownCodes) {
      const mapped = mapAccountError({ code })
      expect(mapped.length).toBeGreaterThan(4)
      expect(mapped).not.toContain(code)
    }

    expect(mapAccountError(new Error('SESSION_EXPIRED'), 'login')).toContain('账号名或口令')
    expect(mapAccountError({ code: 'FORBIDDEN' }, 'change-password')).toContain('当前口令')
    expect(mapAccountError({ code: 'INVALID_INPUT' }, 'claim')).toContain('邀请令牌')
    expect(mapAccountError({ code: 'INVALID_INPUT' }, 'reset')).toContain('重置令牌')

    const dangerousErrors = [
      new Error('password=SuperSecret123! leaked at https://internal.local/api'),
      { code: 'RAW_SECRET_TOKEN_LEAK', message: 'token=AbCdEf' },
      'https://evil.test/?secret=12345',
      null,
      undefined,
    ]
    for (const err of dangerousErrors) {
      const mapped = mapAccountError(err)
      expect(mapped).toBe('操作未能完成，请稍后重试。')
      expect(mapped).not.toContain('SuperSecret123')
      expect(mapped).not.toContain('RAW_SECRET')
      expect(mapped).not.toContain('https://')
    }
  })

  test('extractSafeErrorCode and mapAccountError unwrap Fastify nested { error: { code } } cleanly with zero secret echo', () => {
    const nestedRateLimited = {
      error: {
        code: 'RATE_LIMITED',
        requestId: 'req-secret-999',
        retryable: true,
        message: 'leaked password=TopSecretValue!',
      },
    }
    expect(extractSafeErrorCode(nestedRateLimited)).toBe('RATE_LIMITED')
    const mapped = mapAccountError(nestedRateLimited, 'login')
    expect(mapped).toBe('操作过于频繁，请稍后再试。')
    expect(mapped).not.toContain('RATE_LIMITED')
    expect(mapped).not.toContain('TopSecretValue')
    expect(mapped).not.toContain('req-secret-999')

    expect(
      mapAccountError(
        { error: { code: 'FORBIDDEN', details: { secret: 'my-old-pwd' } } },
        'change-password',
      ),
    ).toBe('当前口令核验未通过，请重新输入当前口令。')

    for (const badNested of [
      { error: { code: 'RAW_SECRET_999', message: 'secret=xyz' } },
      { error: { code: 'constructor' } },
      { error: { code: '__proto__' } },
      { error: null },
      { error: 'RATE_LIMITED' },
    ]) {
      expect(extractSafeErrorCode(badNested)).toBeNull()
      const res = mapAccountError(badNested)
      expect(res).toBe('操作未能完成，请稍后重试。')
      expect(res).not.toContain('RAW_SECRET')
      expect(res).not.toContain('xyz')
    }
  })

  test('formatByteLimit formats MiB and exact bytes clearly', () => {
    expect(formatByteLimit(25 * 1024 * 1024)).toBe('25 MiB（26,214,400 B）')
    expect(formatByteLimit(100 * 1024 * 1024)).toBe('100 MiB（104,857,600 B）')
    expect(formatByteLimit(0)).toBe('0 B')
  })
})

describe('AccountView signed-out flows', () => {
  test('shows invite-only private space banner with zero public registration link or button and offline notice', () => {
    render(<AccountView session={null} offline />)

    expect(screen.getByText(/本系统仅限受邀个人使用，无公开注册入口/)).toBeTruthy()
    expect(screen.getByText(/当前处于离线状态/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /注册/ })).toBeNull()
    expect(screen.queryByRole('link', { name: /注册/ })).toBeNull()
  })

  test('login form validates after interaction/submit, focuses first invalid field, toggles password, preserves whitespace & emoji, and preserves input on error', async () => {
    const user = userEvent.setup()
    const consoleSpy = spyOnConsole()
    const secretPassword = '  🧪passphrase🧪  '
    const onLogin = vi
      .fn()
      .mockRejectedValueOnce({ code: 'SESSION_EXPIRED', message: secretPassword })
      .mockResolvedValueOnce(undefined)

    render(<AccountView session={null} onLogin={onLogin} />)

    const usernameInput = screen.getByLabelText(/账号名/) as HTMLInputElement
    const passwordInput = screen.getByLabelText(/^口令/) as HTMLInputElement

    // Verify autofill / semantic attributes & initial aria-invalid="false"
    expect(usernameInput.getAttribute('autocomplete')).toBe('username')
    expect(usernameInput.getAttribute('spellcheck')).toBe('false')
    expect(usernameInput.getAttribute('autocapitalize')).toBe('none')
    expect(usernameInput.getAttribute('autocorrect')).toBe('off')
    expect(usernameInput.getAttribute('enterkeyhint')).toBe('next')
    expect(usernameInput.getAttribute('aria-invalid')).toBe('false')
    expect(usernameInput.getAttribute('aria-describedby')).toBe('account-login-username-hint')

    expect(passwordInput.type).toBe('password')
    expect(passwordInput.getAttribute('autocomplete')).toBe('current-password')
    expect(passwordInput.getAttribute('enterkeyhint')).toBe('done')
    expect(passwordInput.getAttribute('aria-invalid')).toBe('false')
    expect(passwordInput.getAttribute('aria-describedby')).toBe('account-login-password-hint')

    // Format hint is placed ABOVE input in DOM order
    const hint = document.getElementById('account-login-username-hint')
    expect(hint).not.toBeNull()
    expect(hint!.compareDocumentPosition(usernameInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Tabbing out without editing does NOT trigger premature validation error
    await user.click(usernameInput)
    await user.tab()
    expect(usernameInput.getAttribute('aria-invalid')).toBe('false')

    // Failed submit sets aria-invalid="true", links error in aria-describedby, and focuses first invalid field
    const submitBtn = screen.getByRole('button', { name: '登录私人空间' })
    await user.click(submitBtn)
    expect(onLogin).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(usernameInput)
    expect(usernameInput.getAttribute('aria-invalid')).toBe('true')
    expect(usernameInput.getAttribute('aria-describedby')).toContain('account-login-username-error')
    expect(passwordInput.getAttribute('aria-invalid')).toBe('true')

    // Editing username clears its field error; blurring an invalid edited value shows error
    await user.type(usernameInput, 'ab')
    expect(usernameInput.getAttribute('aria-invalid')).toBe('false')
    fireEvent.blur(usernameInput)
    expect(usernameInput.getAttribute('aria-invalid')).toBe('true')

    fireEvent.change(usernameInput, { target: { value: 'alice.lab' } })
    expect(usernameInput.getAttribute('aria-invalid')).toBe('false')
    expect(usernameInput.getAttribute('aria-describedby')).toBe('account-login-username-hint')

    // Toggle password visibility and verify pasting is allowed
    const toggleBtn = screen.getByRole('button', { name: '显示登录口令' })
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false')
    await user.click(toggleBtn)
    expect(passwordInput.type).toBe('text')
    expect(screen.getByRole('button', { name: '隐藏登录口令' }).getAttribute('aria-pressed')).toBe('true')

    // Paste whitespace + emoji password verbatim
    await user.click(passwordInput)
    await user.paste(secretPassword)
    expect(passwordInput.value).toBe(secretPassword)
    expect(passwordInput.getAttribute('aria-invalid')).toBe('false')

    // First submit fails with SESSION_EXPIRED -> error shown without echoing password, inputs preserved!
    await user.click(submitBtn)

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy()
    })
    expect(onLogin).toHaveBeenNthCalledWith(1, {
      login: 'alice.lab',
      password: secretPassword,
    })
    expect(screen.getByRole('alert').textContent).not.toContain(secretPassword)
    expect(usernameInput.value).toBe('alice.lab')
    expect(passwordInput.value).toBe(secretPassword)

    // Second submit succeeds -> secret password input immediately wiped
    await user.click(submitBtn)
    await waitFor(() => {
      expect(onLogin).toHaveBeenCalledTimes(2)
    })
    expect(passwordInput.value).toBe('')
    expect(passwordInput.type).toBe('password')

    expect(consoleSpy.log).not.toHaveBeenCalled()
    expect(consoleSpy.warn).not.toHaveBeenCalled()
    expect(consoleSpy.error).not.toHaveBeenCalled()
  })

  test('mode switching immediately wipes password/token inputs and transient error messages', async () => {
    const user = userEvent.setup()
    const onLogin = vi.fn().mockRejectedValue({ code: 'RATE_LIMITED' })
    render(<AccountView session={null} onLogin={onLogin} />)

    const usernameInput = screen.getByLabelText(/账号名/) as HTMLInputElement
    const passwordInput = screen.getByLabelText(/^口令/) as HTMLInputElement
    fireEvent.change(usernameInput, { target: { value: 'alice.lab' } })
    fireEvent.change(passwordInput, { target: { value: 'secret-password-1234' } })

    const submitBtn = screen.getByRole('button', { name: '登录私人空间' })
    await user.click(submitBtn)
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy()
    })

    // Switch to claim mode -> transient error cleared
    await user.click(screen.getByRole('button', { name: '领取邀请' }))
    expect(screen.queryByRole('alert')).toBeNull()

    const claimTokenInput = screen.getByLabelText(/一次性邀请令牌/) as HTMLInputElement
    const claimPwdInput = screen.getByLabelText(/设置口令/) as HTMLInputElement
    expect(claimTokenInput.getAttribute('autocomplete')).toBe('off')
    expect(claimPwdInput.getAttribute('autocomplete')).toBe('new-password')

    fireEvent.change(claimTokenInput, { target: { value: VALID_TOKEN_43 } })
    fireEvent.change(claimPwdInput, { target: { value: 'claim-secret-12345' } })

    // Switch to reset mode -> claim secrets cleared
    await user.click(screen.getByRole('button', { name: '口令重置' }))
    const resetTokenInput = screen.getByLabelText(/一次性重置令牌/) as HTMLInputElement
    expect(resetTokenInput.value).toBe('')
    expect(resetTokenInput.getAttribute('autocomplete')).toBe('off')

    // Switch back to login -> loginPassword was wiped!
    await user.click(screen.getByRole('button', { name: '登录账号', pressed: false }))
    expect((screen.getByLabelText(/^口令/) as HTMLInputElement).value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('claim and reset flows reject bad token/lone surrogate without echoing secrets and clear secrets on success', async () => {
    const user = userEvent.setup()
    const onClaim = vi.fn().mockResolvedValue(undefined)
    const onReset = vi.fn().mockResolvedValue(undefined)

    render(
      <AccountView
        session={null}
        initialMode="claim"
        onClaimInvitation={onClaim}
        onResetPassword={onReset}
      />,
    )

    const tokenInput = screen.getByLabelText(/一次性邀请令牌/) as HTMLInputElement
    const loginInput = screen.getByLabelText(/设置账号名/) as HTMLInputElement
    const pwdInput = screen.getByLabelText(/设置口令/) as HTMLInputElement

    const badSecretToken = 'BAD_TOKEN_SHOULD_NEVER_ECHO_123456'
    fireEvent.change(tokenInput, { target: { value: badSecretToken } })
    fireEvent.change(loginInput, { target: { value: 'new_member' } })
    fireEvent.change(pwdInput, { target: { value: 'validPass123\uD800' } })

    await user.click(screen.getByRole('button', { name: '领取邀请并登录' }))
    expect(onClaim).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(tokenInput)
    expect(document.body.textContent).not.toContain(badSecretToken)

    // Fix with valid token + emoji password
    const validEmojiPwd = '🧪'.repeat(12)
    fireEvent.change(tokenInput, { target: { value: VALID_TOKEN_43 } })
    fireEvent.change(pwdInput, { target: { value: validEmojiPwd } })
    await user.click(screen.getByRole('button', { name: '领取邀请并登录' }))

    await waitFor(() => {
      expect(onClaim).toHaveBeenCalledWith({
        token: VALID_TOKEN_43,
        login: 'new_member',
        password: validEmojiPwd,
      })
    })
    expect(tokenInput.value).toBe('')
    expect(pwdInput.value).toBe('')

    // Switch to reset mode
    await user.click(screen.getByRole('button', { name: '口令重置' }))
    const resetTokenInput = screen.getByLabelText(/一次性重置令牌/) as HTMLInputElement
    const resetPwdInput = screen.getByLabelText(/设置新口令/) as HTMLInputElement
    const spacedPwd = '  reset pass 2026  '

    fireEvent.change(resetTokenInput, { target: { value: VALID_TOKEN_43 } })
    fireEvent.change(resetPwdInput, { target: { value: spacedPwd } })
    await user.click(screen.getByRole('button', { name: '确认重置口令' }))

    await waitFor(() => {
      expect(onReset).toHaveBeenCalledWith({
        token: VALID_TOKEN_43,
        newPassword: spacedPwd,
      })
    })
    expect(resetTokenInput.value).toBe('')
    expect(resetPwdInput.value).toBe('')
    expect(screen.getByRole('status').textContent).toContain('口令已重置')
  })
})

describe('AccountView signed-in role isolation, invitations, sessions, and password change', () => {
  test('ordinary member renders zero invite controls and displays overview, limits, SaveStatus, and offline scope', () => {
    const saveState: SaveState = { state: 'partial', pendingCount: 2 }
    render(
      <AccountView
        session={ORDINARY_SESSION}
        invitations={SAMPLE_INVITATIONS}
        sessions={SAMPLE_SESSIONS}
        saveState={saveState}
      />,
    )

    expect(screen.getByText('普通成员')).toBeTruthy()
    expect(screen.getByText('AI 已关闭')).toBeTruthy()
    expect(screen.getByText('25 MiB（26,214,400 B）')).toBeTruthy()
    expect(screen.getByText('100 MiB（104,857,600 B）')).toBeTruthy()
    expect(screen.getByText('离线可用范围')).toBeTruthy()
    expect(screen.getByText('附件待传 2 项')).toBeTruthy()

    // Strict admin-only boundary: zero invite creation or revocation controls
    expect(screen.queryByLabelText(/邀请有效期/)).toBeNull()
    expect(screen.queryByRole('button', { name: /签发一次性邀请/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /撤销邀请/ })).toBeNull()
    expect(screen.getByText(/当前为普通成员账号/)).toBeTruthy()
  })

  test('admin can issue single-reveal invitation, copy & clear token with zero data-* or console leak, and revoke active invitation via Dialog with Escape focus restore', async () => {
    const user = userEvent.setup()
    const consoleSpy = spyOnConsole()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const receipt: InvitationReceipt = {
      invitationId: '99999999-9999-4999-8999-999999999999',
      token: INVITE_RECEIPT_TOKEN,
      expiresAt: '2026-12-31T12:00:00.000Z',
    }
    const onCreateInvitation = vi.fn().mockResolvedValue(receipt)
    const onRevokeInvitation = vi.fn().mockResolvedValue(undefined)

    const { container } = render(
      <AccountView
        session={ADMIN_SESSION}
        invitations={SAMPLE_INVITATIONS}
        onCreateInvitation={onCreateInvitation}
        onRevokeInvitation={onRevokeInvitation}
      />,
    )

    expect(screen.getByText('邀请管理员')).toBeTruthy()

    const daysInput = screen.getByLabelText(/邀请有效期/) as HTMLInputElement
    expect(daysInput.value).toBe('7')

    // Reject out-of-range days
    fireEvent.change(daysInput, { target: { value: '31' } })
    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    expect(onCreateInvitation).not.toHaveBeenCalled()
    expect(daysInput.getAttribute('aria-invalid')).toBe('true')

    // Issue valid 14-day invite
    fireEvent.change(daysInput, { target: { value: '14' } })
    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))

    await waitFor(() => {
      expect(onCreateInvitation).toHaveBeenCalledWith({ expiresInDays: 14 })
    })

    // Single-reveal token box appears
    const receiptRegion = screen.getByRole('region', { name: '一次性邀请令牌明文回执' })
    expect(within(receiptRegion).getByText(INVITE_RECEIPT_TOKEN)).toBeTruthy()
    expect(within(receiptRegion).getByText(/仅展示这一次/)).toBeTruthy()

    // Ensure token NEVER appears in any data-* attribute or invitation list item
    const allWithData = container.querySelectorAll('*')
    for (const el of allWithData) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.name.startsWith('data-')) {
          expect(attr.value).not.toContain(INVITE_RECEIPT_TOKEN)
        }
      }
    }

    // Copy token
    await user.click(screen.getByRole('button', { name: '复制邀请令牌' }))
    expect(writeText).toHaveBeenCalledWith(INVITE_RECEIPT_TOKEN)

    // Clear plaintext reveal
    await user.click(screen.getByRole('button', { name: '我已保存，清除明文显示' }))
    expect(screen.queryByText(INVITE_RECEIPT_TOKEN)).toBeNull()

    // Managed invitation list: only active item has revoke button; statuses shown
    expect(screen.getByText('有效')).toBeTruthy()
    expect(screen.getByText('已领取')).toBeTruthy()
    expect(screen.getByText('已撤销')).toBeTruthy()
    expect(screen.getByText('已过期')).toBeTruthy()
    const revokeButtons = screen.getAllByRole('button', { name: '撤销邀请' })
    expect(revokeButtons).toHaveLength(1)

    // Open revoke confirmation Dialog, cancel via Escape -> restores focus to trigger
    const revokeTrigger = revokeButtons[0]!
    await user.click(revokeTrigger)
    expect(screen.getByRole('heading', { name: '确认撤销该邀请' })).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(onRevokeInvitation).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(revokeTrigger)

    // Reopen and confirm revoke
    await user.click(revokeTrigger)
    await user.click(screen.getByRole('button', { name: '确认撤销邀请' }))
    await waitFor(() => {
      expect(onRevokeInvitation).toHaveBeenCalledWith('44444444-4444-4444-8444-444444444441')
    })
    expect(screen.getByText(/已撤销所选邀请/)).toBeTruthy()

    expect(consoleSpy.log).not.toHaveBeenCalled()
    expect(consoleSpy.warn).not.toHaveBeenCalled()
    expect(consoleSpy.error).not.toHaveBeenCalled()
  })

  test('session list protects current session and revokes other session via Dialog with Escape focus restore', async () => {
    const user = userEvent.setup()
    const onRevokeSession = vi.fn().mockResolvedValue(undefined)
    const onRefreshSessions = vi.fn().mockResolvedValue(undefined)

    render(
      <AccountView
        session={ORDINARY_SESSION}
        sessions={SAMPLE_SESSIONS}
        onRefreshSessions={onRefreshSessions}
        onRevokeSession={onRevokeSession}
      />,
    )

    expect(screen.getByText('网页端')).toBeTruthy()
    expect(screen.getByText('移动设备')).toBeTruthy()
    expect(screen.getByText('当前会话')).toBeTruthy()

    // Only the non-current session has a revoke button
    const revokeBtns = screen.getAllByRole('button', { name: '撤销会话' })
    expect(revokeBtns).toHaveLength(1)

    const currentLi = screen.getByText('当前会话').closest('li')!
    expect(within(currentLi).queryByRole('button', { name: '撤销会话' })).toBeNull()

    // Open confirm dialog -> Escape restores focus to exact revoke button
    const triggerBtn = revokeBtns[0]!
    await user.click(triggerBtn)
    expect(screen.getByRole('heading', { name: '确认撤销该设备会话' })).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(onRevokeSession).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(triggerBtn)

    // Reopen and confirm
    await user.click(triggerBtn)
    await user.click(screen.getByRole('button', { name: '确认撤销会话' }))
    await waitFor(() => {
      expect(onRevokeSession).toHaveBeenCalledWith('33333333-3333-4333-8333-333333333332')
    })
    expect(screen.getByText(/已撤销选定会话/)).toBeTruthy()

    // Refresh sessions
    await user.click(screen.getByRole('button', { name: '刷新会话列表' }))
    await waitFor(() => {
      expect(onRefreshSessions).toHaveBeenCalledTimes(1)
    })
  })

  test('change password validates, warns about global session revocation, confirms via Dialog, preserves whitespace, and clears both inputs on success', async () => {
    const user = userEvent.setup()
    const consoleSpy = spyOnConsole()
    const oldPwd = '  old secret 123  '
    const newPwd = '  🧪new secret🧪  '
    const onChangePassword = vi
      .fn()
      .mockRejectedValueOnce({ code: 'FORBIDDEN' })
      .mockResolvedValueOnce(undefined)

    render(
      <AccountView
        session={ORDINARY_SESSION}
        onChangePassword={onChangePassword}
      />,
    )

    expect(screen.getByText(/所有网页端与移动设备上的会话立即失效/)).toBeTruthy()

    const oldInput = screen.getByLabelText(/^当前口令/) as HTMLInputElement
    const newInput = screen.getByLabelText(/^新口令/) as HTMLInputElement

    // Invalid short emoji password (11 code points, 22 UTF-16 units) does not open dialog
    fireEvent.change(oldInput, { target: { value: oldPwd } })
    fireEvent.change(newInput, { target: { value: '🧪'.repeat(11) } })
    await user.click(screen.getByRole('button', { name: '修改口令' }))
    expect(screen.queryByRole('heading', { name: '确认修改口令并使全部会话失效' })).toBeNull()
    expect(document.activeElement).toBe(newInput)

    // Valid new password opens confirmation Dialog
    fireEvent.change(newInput, { target: { value: newPwd } })
    await user.click(screen.getByRole('button', { name: '修改口令' }))
    expect(screen.getByRole('heading', { name: '确认修改口令并使全部会话失效' })).toBeTruthy()

    // First confirm fails with FORBIDDEN -> safe alert shown, inputs preserved
    await user.click(screen.getByRole('button', { name: '确认修改口令并使全部会话失效' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('当前口令核验未通过')
    })
    expect(oldInput.value).toBe(oldPwd)
    expect(newInput.value).toBe(newPwd)

    // Second attempt succeeds -> clears both inputs and announces status
    await user.click(screen.getByRole('button', { name: '修改口令' }))
    await user.click(screen.getByRole('button', { name: '确认修改口令并使全部会话失效' }))
    await waitFor(() => {
      expect(onChangePassword).toHaveBeenNthCalledWith(2, {
        oldPassword: oldPwd,
        newPassword: newPwd,
      })
    })
    expect(oldInput.value).toBe('')
    expect(newInput.value).toBe('')
    expect(screen.getByRole('status').textContent).toContain('口令已修改成功')

    expect(consoleSpy.log).not.toHaveBeenCalled()
    expect(consoleSpy.warn).not.toHaveBeenCalled()
    expect(consoleSpy.error).not.toHaveBeenCalled()
  })
})

describe('LogoutSplitDialog and logout split flow', () => {
  test('clean logout (unsyncedCount=0) confirms keep-local and Escape restores focus', async () => {
    const user = userEvent.setup()
    const onLogout = vi.fn().mockResolvedValue(undefined)

    render(<AccountView session={ORDINARY_SESSION} unsyncedCount={0} onLogout={onLogout} />)

    const logoutBtn = screen.getByRole('button', { name: '退出登录' })
    await user.click(logoutBtn)
    expect(screen.getByRole('heading', { name: '确认退出当前账号' })).toBeTruthy()

    await user.keyboard('{Escape}')
    expect(onLogout).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(logoutBtn)

    await user.click(logoutBtn)
    await user.click(screen.getByRole('button', { name: '确认退出登录' }))
    await waitFor(() => {
      expect(onLogout).toHaveBeenCalledWith('keep-local')
    })
  })

  test('unsynced logout offers sync-first, keep-local, and 2-step explicit clear-local confirmation (Escape resets step)', async () => {
    const user = userEvent.setup()
    const onLogout = vi.fn().mockResolvedValue(undefined)
    const onGoToSync = vi.fn()

    render(
      <AccountView
        session={ORDINARY_SESSION}
        unsyncedCount={3}
        offline
        onLogout={onLogout}
        onGoToSync={onGoToSync}
      />,
    )

    const logoutBtn = screen.getByRole('button', { name: /退出登录.*未同步 3 项/ })
    await user.click(logoutBtn)

    expect(screen.getByRole('heading', { name: '退出前请处理本机未同步项' })).toBeTruthy()
    expect(screen.getByText(/当前处于离线状态，如需先同步请待恢复网络连接/)).toBeTruthy()
    expect(screen.getByText(/对其他登录账号完全不可见/)).toBeTruthy()

    // Action 1: sync first
    await user.click(screen.getByRole('button', { name: '先去同步' }))
    expect(onGoToSync).toHaveBeenCalledTimes(1)
    expect(onLogout).not.toHaveBeenCalled()

    // Action 2: keep-local
    await user.click(logoutBtn)
    await user.click(screen.getByRole('button', { name: '保留本机未传项并退出' }))
    await waitFor(() => {
      expect(onLogout).toHaveBeenNthCalledWith(1, 'keep-local')
    })

    // Action 3: clear-local requires 2-step confirmation; Escape resets back to step 1 without calling onLogout
    await user.click(logoutBtn)
    await user.click(screen.getByRole('button', { name: '清空本机未传项并退出' }))
    expect(onLogout).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('heading', { name: '二次确认：清空本机未传项并退出' })).toBeTruthy()
    expect(screen.getByText(/即将永久清空本机 3 项未同步草稿或待传原件/)).toBeTruthy()

    // Back to step 1
    await user.click(screen.getByRole('button', { name: '返回上一步' }))
    expect(screen.getByRole('heading', { name: '退出前请处理本机未同步项' })).toBeTruthy()

    // Advance to step 2 again, then press Escape -> closes and resets to step 1
    await user.click(screen.getByRole('button', { name: '清空本机未传项并退出' }))
    expect(screen.getByRole('heading', { name: '二次确认：清空本机未传项并退出' })).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(onLogout).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(logoutBtn)

    // Reopen -> must start on step 1 again!
    await user.click(logoutBtn)
    expect(screen.getByRole('heading', { name: '退出前请处理本机未同步项' })).toBeTruthy()

    // Now complete 2-step clear-local
    await user.click(screen.getByRole('button', { name: '清空本机未传项并退出' }))
    await user.click(screen.getByRole('button', { name: '确认清空并退出' }))
    await waitFor(() => {
      expect(onLogout).toHaveBeenNthCalledWith(2, 'clear-local')
    })
  })

  test('LogoutSplitDialog treats negative or undefined unsyncedCount as unknown (never claims zero unsynced) and enforces conservative split + 2-step clear confirmation', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onGoToSync = vi.fn()
    const onLogout = vi.fn().mockResolvedValue(undefined)

    const { rerender } = render(
      <LogoutSplitDialog
        open
        unsyncedCount={-1}
        onClose={onClose}
        onGoToSync={onGoToSync}
        onLogout={onLogout}
      />,
    )

    expect(screen.getByRole('heading', { name: '退出前请核对本机未同步状态' })).toBeTruthy()
    expect(screen.queryByText(/当前设备没有未同步草稿/)).toBeNull()
    expect(screen.getAllByText(/暂无法确认本机是否存在未同步草稿或待传原件/).length).toBeGreaterThan(0)

    // Rerender with undefined unsyncedCount -> same conservative split dialog
    rerender(
      <LogoutSplitDialog
        open
        unsyncedCount={undefined}
        onClose={onClose}
        onGoToSync={onGoToSync}
        onLogout={onLogout}
      />,
    )
    expect(screen.getByRole('heading', { name: '退出前请核对本机未同步状态' })).toBeTruthy()
    expect(screen.queryByText(/当前设备没有未同步草稿/)).toBeNull()

    // Safe default: keep-local
    await user.click(screen.getByRole('button', { name: '保留本机数据并退出' }))
    expect(onLogout).toHaveBeenNthCalledWith(1, 'keep-local')

    // Destructive clear-local requires 2-step confirmation warning about unverified local drafts
    await user.click(screen.getByRole('button', { name: '清空本机数据并退出' }))
    expect(onLogout).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('heading', { name: '二次确认：清空本机数据并退出' })).toBeTruthy()
    expect(screen.getByText(/永久清空本机可能存在的未核实草稿或待传原件/)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '确认清空并退出' }))
    expect(onLogout).toHaveBeenNthCalledWith(2, 'clear-local')

    // Also verify AccountView omitting unsyncedCount shows honest badge and opens conservative split dialog
    cleanup()
    const onAccountLogout = vi.fn().mockResolvedValue(undefined)
    const onAccountGoToSync = vi.fn()
    render(
      <AccountView
        session={ORDINARY_SESSION}
        onLogout={onAccountLogout}
        onGoToSync={onAccountGoToSync}
      />,
    )

    expect(screen.getByText('待同步数量未核实')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '退出登录' }))
    expect(screen.getByRole('heading', { name: '退出前请核对本机未同步状态' })).toBeTruthy()
    expect(screen.queryByText(/当前设备没有未同步草稿/)).toBeNull()
    await user.click(screen.getByRole('button', { name: '先去同步' }))
    expect(onAccountGoToSync).toHaveBeenCalledTimes(1)
    expect(onAccountLogout).not.toHaveBeenCalled()
  })

  test('offline logout with unsyncedCount=0 and unknown/positive never claims remote server revocation and clearly explains local lock', async () => {
    const user = userEvent.setup()
    const onLogout = vi.fn().mockResolvedValue(undefined)

    const { rerender } = render(
      <AccountView
        session={ORDINARY_SESSION}
        unsyncedCount={0}
        offline
        onLogout={onLogout}
      />,
    )

    // Explicit unsyncedCount=0 does not show unknown badge
    expect(screen.queryByText('待同步数量未核实')).toBeNull()

    await user.click(screen.getByRole('button', { name: '退出登录' }))
    expect(screen.queryByText(/退出后将撤销当前会话/)).toBeNull()
    expect(
      screen.getAllByText(
        /当前处于离线状态：退出后将立即锁定并清理本机登录态，暂无法通知服务器撤销远端会话；恢复联网后可在其他已登录设备撤销旧会话或重新登录。/,
      ).length,
    ).toBeGreaterThan(0)

    const lockConfirmBtn = screen.getByRole('button', { name: '锁定本机并退出' })
    await user.click(lockConfirmBtn)
    await waitFor(() => {
      expect(onLogout).toHaveBeenNthCalledWith(1, 'keep-local')
    })

    // Offline + unknown unsyncedCount also clarifies local lock vs remote revocation
    rerender(
      <AccountView
        session={ORDINARY_SESSION}
        unsyncedCount={undefined}
        offline
        onLogout={onLogout}
      />,
    )
    expect(screen.getByText('待同步数量未核实')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '退出登录' }))
    expect(screen.queryByText(/退出后将撤销当前会话/)).toBeNull()
    expect(screen.queryByText(/当前设备没有未同步草稿/)).toBeNull()
    expect(screen.getAllByText(/离线退出仅锁定本机登录态，无法通知服务器确认撤销远端会话/).length).toBeGreaterThan(0)

    await user.click(screen.getByRole('button', { name: '清空本机数据并退出' }))
    expect(screen.getByText(/本次退出仅锁定并清理本机登录态，无法通知服务器确认撤销远端会话/)).toBeTruthy()
  })

  test('LogoutSplitDialog resets from step 2 to step 1 when unsyncedCount increases or sessionKey changes while open, and standalone 先去同步 closes cleanly', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onGoToSync = vi.fn()
    const onLogout = vi.fn()

    const { rerender } = render(
      <LogoutSplitDialog
        open
        unsyncedCount={1}
        sessionKey="user-a:0"
        onClose={onClose}
        onGoToSync={onGoToSync}
        onLogout={onLogout}
      />,
    )

    // Advance to destructive step 2 for 1 unsynced item
    await user.click(screen.getByRole('button', { name: '清空本机未传项并退出' }))
    expect(screen.getByRole('heading', { name: '二次确认：清空本机未传项并退出' })).toBeTruthy()
    expect(screen.getByText(/即将永久清空本机 1 项未同步草稿或待传原件/)).toBeTruthy()

    // While dialog stays open, unsyncedCount increases 1 -> 3: must reset back to step 1!
    rerender(
      <LogoutSplitDialog
        open
        unsyncedCount={3}
        sessionKey="user-a:0"
        onClose={onClose}
        onGoToSync={onGoToSync}
        onLogout={onLogout}
      />,
    )
    expect(screen.getByRole('heading', { name: '退出前请处理本机未同步项' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '确认清空并退出' })).toBeNull()
    expect(screen.getByText(/先前往同步入口处理这 3 项未上传内容/)).toBeTruthy()

    // Advance to step 2 again, then switch sessionKey while open -> must also reset to step 1
    await user.click(screen.getByRole('button', { name: '清空本机未传项并退出' }))
    expect(screen.getByRole('heading', { name: '二次确认：清空本机未传项并退出' })).toBeTruthy()
    rerender(
      <LogoutSplitDialog
        open
        unsyncedCount={3}
        sessionKey="user-b:1"
        onClose={onClose}
        onGoToSync={onGoToSync}
        onLogout={onLogout}
      />,
    )
    expect(screen.getByRole('heading', { name: '退出前请处理本机未同步项' })).toBeTruthy()

    // Standalone 先去同步 invokes onGoToSync AND onClose('action') once each
    await user.click(screen.getByRole('button', { name: '先去同步' }))
    expect(onGoToSync).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith('action')
    expect(onLogout).not.toHaveBeenCalled()
  })

  test('LogoutSplitDialog omits dead 先去同步 button and shows explanatory note when onGoToSync is not provided', () => {
    const onClose = vi.fn()
    const onLogout = vi.fn()

    render(
      <LogoutSplitDialog
        open
        unsyncedCount={2}
        onClose={onClose}
        onLogout={onLogout}
      />,
    )

    expect(screen.queryByRole('button', { name: '先去同步' })).toBeNull()
    expect(screen.getByText(/当前视图未提供直达同步跳转/)).toBeTruthy()
  })
})

describe('Synchronous account-switch reset & stale async protection', () => {
  test('switching account/space/role/generation synchronously wipes invite token, passwords, and open dialogs with zero 1-frame leak', async () => {
    const user = userEvent.setup()
    const receipt: InvitationReceipt = {
      invitationId: '99999999-9999-4999-8999-999999999999',
      token: INVITE_RECEIPT_TOKEN,
      expiresAt: '2026-12-31T12:00:00.000Z',
    }
    const onCreateInvitation = vi.fn().mockResolvedValue(receipt)

    const { rerender, container } = render(
      <AccountView
        session={ADMIN_SESSION}
        sessionGeneration={1}
        unsyncedCount={2}
        invitations={SAMPLE_INVITATIONS}
        onCreateInvitation={onCreateInvitation}
      />,
    )

    // Admin A reveals a one-time invitation token, types passwords, and opens logout dialog
    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    await waitFor(() => {
      expect(screen.getByText(INVITE_RECEIPT_TOKEN)).toBeTruthy()
    })

    const oldInput = screen.getByLabelText(/^当前口令/) as HTMLInputElement
    const newInput = screen.getByLabelText(/^新口令/) as HTMLInputElement
    fireEvent.change(oldInput, { target: { value: 'admin-old-secret-1234' } })
    fireEvent.change(newInput, { target: { value: 'admin-new-secret-5678' } })
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    expect(screen.getByRole('heading', { name: '退出前请处理本机未同步项' })).toBeTruthy()

    // Record every DOM mutation during account switch to assert ZERO 1-frame cross-account leak
    const leakedDuringCommit: string[] = []
    let observedMutations = 0
    const inspectMutationBatch = (records: MutationRecord[]) => {
      observedMutations += records.length
      const root = container.querySelector('[data-account-state="signed-in"]')
      if (root?.getAttribute('data-can-invite') === 'false') {
        const text = container.textContent ?? ''
        if (text.includes(INVITE_RECEIPT_TOKEN)) {
          leakedDuringCommit.push('token-leaked-on-ordinary-commit')
        }
      }
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if ((node.textContent ?? '').includes(INVITE_RECEIPT_TOKEN)) {
            leakedDuringCommit.push('token-added-during-switch')
          }
        }
      }
    }
    const observer = new MutationObserver((records) => {
      inspectMutationBatch(records)
    })
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })

    // Switch to Ordinary Member B
    rerender(
      <AccountView
        session={ORDINARY_SESSION}
        sessionGeneration={2}
        unsyncedCount={0}
        invitations={[]}
        onCreateInvitation={onCreateInvitation}
      />,
    )

    // Drain queued mutation records from the real committed Account B frame before disconnecting
    const pendingRecords = observer.takeRecords()
    if (pendingRecords.length > 0) {
      inspectMutationBatch(pendingRecords)
    }
    await Promise.resolve()
    expect(observedMutations).toBeGreaterThan(0)
    observer.disconnect()

    expect(leakedDuringCommit).toEqual([])
    expect(
      container.querySelector('[data-account-state="signed-in"]')?.getAttribute('data-can-invite'),
    ).toBe('false')
    expect(container.textContent).not.toContain(INVITE_RECEIPT_TOKEN)
    expect((screen.getByLabelText(/^当前口令/) as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText(/^新口令/) as HTMLInputElement).value).toBe('')
    expect(screen.queryByRole('heading', { name: '退出前请处理本机未同步项' })).toBeNull()

    // Same user with incremented sessionGeneration also wipes newly typed password synchronously
    fireEvent.change(screen.getByLabelText(/^当前口令/), { target: { value: 'member-temp-secret' } })
    rerender(
      <AccountView
        session={ORDINARY_SESSION}
        sessionGeneration={3}
        unsyncedCount={0}
        invitations={[]}
        onCreateInvitation={onCreateInvitation}
      />,
    )
    expect((screen.getByLabelText(/^当前口令/) as HTMLInputElement).value).toBe('')
  })

  test('in-flight invitation creation from Account A does not leak into Account B after switch', async () => {
    const user = userEvent.setup()
    let resolveInvite!: (value: InvitationReceipt) => void
    const pendingInvite = new Promise<InvitationReceipt>((resolve) => {
      resolveInvite = resolve
    })
    const onCreateInvitation = vi.fn().mockReturnValue(pendingInvite)

    const { rerender } = render(
      <AccountView
        session={ADMIN_SESSION}
        sessionGeneration={1}
        onCreateInvitation={onCreateInvitation}
      />,
    )

    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    expect(onCreateInvitation).toHaveBeenCalledTimes(1)

    // Switch to another admin account before the promise resolves
    const adminB: Session = {
      ...ADMIN_SESSION,
      userId: '77777777-7777-4777-8777-777777777777',
      spaceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    }
    rerender(
      <AccountView
        session={adminB}
        sessionGeneration={2}
        onCreateInvitation={onCreateInvitation}
      />,
    )

    await act(async () => {
      resolveInvite({
        invitationId: '99999999-9999-4999-8999-999999999999',
        token: INVITE_RECEIPT_TOKEN,
        expiresAt: '2026-12-31T12:00:00.000Z',
      })
      await Promise.resolve()
    })

    expect(screen.queryByText(INVITE_RECEIPT_TOKEN)).toBeNull()
  })

  test('mode buttons are disabled during in-flight login and stale auth promise cannot write onto switched mode or clear newer authSubmitting', async () => {
    const user = userEvent.setup()
    let rejectLogin!: (reason?: unknown) => void
    const pendingLogin = new Promise<void>((_resolve, reject) => {
      rejectLogin = reject
    })
    let resolveClaim!: () => void
    const pendingClaim = new Promise<void>((resolve) => {
      resolveClaim = resolve
    })
    const onLogin = vi.fn().mockReturnValue(pendingLogin)
    const onClaimInvitation = vi.fn().mockReturnValue(pendingClaim)

    const { rerender } = render(
      <StrictMode>
        <AccountView
          session={null}
          onLogin={onLogin}
          onClaimInvitation={onClaimInvitation}
        />
      </StrictMode>,
    )

    fireEvent.change(screen.getByLabelText(/账号名/), { target: { value: 'alice.lab' } })
    fireEvent.change(screen.getByLabelText(/^口令/), { target: { value: 'valid-secret-password-123' } })
    await user.click(screen.getByRole('button', { name: '登录私人空间' }))

    expect(onLogin).toHaveBeenCalledTimes(1)

    // All 3 mode-switch buttons MUST be disabled while authSubmitting is true
    const loginModeBtn = screen.getByRole('button', { name: '登录账号' }) as HTMLButtonElement
    const claimModeBtn = screen.getByRole('button', { name: '领取邀请' }) as HTMLButtonElement
    const resetModeBtn = screen.getByRole('button', { name: '口令重置' }) as HTMLButtonElement
    expect(loginModeBtn.disabled).toBe(true)
    expect(claimModeBtn.disabled).toBe(true)
    expect(resetModeBtn.disabled).toBe(true)

    // Round-trip null -> ADMIN_SESSION -> null (same omitted sessionGeneration) switching to claim mode
    rerender(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          onLogin={onLogin}
          onClaimInvitation={onClaimInvitation}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <AccountView
          session={null}
          initialMode="claim"
          onLogin={onLogin}
          onClaimInvitation={onClaimInvitation}
        />
      </StrictMode>,
    )

    expect(screen.getByRole('heading', { name: '领取一次性邀请' })).toBeTruthy()

    // Start a new in-flight claim submission on the switched mode
    fireEvent.change(screen.getByLabelText(/一次性邀请令牌/), { target: { value: VALID_TOKEN_43 } })
    fireEvent.change(screen.getByLabelText(/设置账号名/), { target: { value: 'bob.lab' } })
    fireEvent.change(screen.getByLabelText(/设置口令/), { target: { value: 'new-valid-secret-pass-456' } })
    await user.click(screen.getByRole('button', { name: '领取邀请并登录' }))
    expect(onClaimInvitation).toHaveBeenCalledTimes(1)

    // Stale login promise rejects now: MUST NOT show error on claim mode or clear claim's authSubmitting!
    await act(async () => {
      rejectLogin({ error: { code: 'RATE_LIMITED' } })
      await Promise.resolve()
    })

    expect(screen.queryByRole('alert')).toBeNull()
    const claimSubmitBtn = screen.getByRole('button', { name: '正在领取邀请…' }) as HTMLButtonElement
    expect(claimSubmitBtn.disabled).toBe(true)
    expect((screen.getByRole('button', { name: '登录账号' }) as HTMLButtonElement).disabled).toBe(true)

    // Complete the active claim request cleanly
    await act(async () => {
      resolveClaim()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('邀请已领取')
    })
  })

  test('round-trip A -> null -> A with unchanged sessionGeneration drops pre-logout in-flight onCreateInvitation receipt', async () => {
    const user = userEvent.setup()
    let resolveInvite!: (value: InvitationReceipt) => void
    const pendingInvite = new Promise<InvitationReceipt>((resolve) => {
      resolveInvite = resolve
    })
    const onCreateInvitation = vi.fn().mockReturnValue(pendingInvite)

    // Intentionally omit sessionGeneration (remains default 0 across the entire A -> null -> A round-trip)
    const { rerender } = render(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          onCreateInvitation={onCreateInvitation}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    expect(onCreateInvitation).toHaveBeenCalledTimes(1)

    // A -> null -> A without bumping sessionGeneration
    rerender(
      <StrictMode>
        <AccountView
          session={null}
          onCreateInvitation={onCreateInvitation}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          onCreateInvitation={onCreateInvitation}
        />
      </StrictMode>,
    )

    expect(screen.getByRole('button', { name: '签发一次性邀请' })).toBeTruthy()

    await act(async () => {
      resolveInvite({
        invitationId: '99999999-9999-4999-8999-999999999999',
        token: INVITE_RECEIPT_TOKEN,
        expiresAt: '2026-12-31T12:00:00.000Z',
      })
      await Promise.resolve()
    })

    expect(screen.queryByText(INVITE_RECEIPT_TOKEN)).toBeNull()
    expect(screen.queryByRole('region', { name: '一次性邀请令牌明文回执' })).toBeNull()
    expect(screen.queryByText(/已生成一次性邀请令牌/)).toBeNull()
  })

  test('stale clipboard copy resolution after clearing and re-issuing receipt does not mark the new receipt as copied', async () => {
    const user = userEvent.setup()
    const SECOND_RECEIPT_TOKEN = 'AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTt_-2'

    let resolveCopy1!: () => void
    let rejectCopy2!: (reason?: unknown) => void
    const writeText = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveCopy1 = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectCopy2 = reject
          }),
      )

    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const onCreateInvitation = vi
      .fn()
      .mockResolvedValueOnce({
        invitationId: '99999999-9999-4999-8999-999999999991',
        token: INVITE_RECEIPT_TOKEN,
        expiresAt: '2026-12-31T12:00:00.000Z',
      })
      .mockResolvedValueOnce({
        invitationId: '99999999-9999-4999-8999-999999999992',
        token: SECOND_RECEIPT_TOKEN,
        expiresAt: '2026-12-31T12:00:00.000Z',
      })
      .mockResolvedValueOnce({
        invitationId: '99999999-9999-4999-8999-999999999993',
        token: VALID_TOKEN_43,
        expiresAt: '2026-12-31T12:00:00.000Z',
      })

    render(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          onCreateInvitation={onCreateInvitation}
        />
      </StrictMode>,
    )

    // 1. Issue receipt #1 and start async clipboard copy
    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    await waitFor(() => {
      expect(screen.getByText(INVITE_RECEIPT_TOKEN)).toBeTruthy()
    })
    await user.click(screen.getByRole('button', { name: '复制邀请令牌' }))
    expect(writeText).toHaveBeenNthCalledWith(1, INVITE_RECEIPT_TOKEN)

    // 2. Clear receipt #1, then issue receipt #2
    await user.click(screen.getByRole('button', { name: '我已保存，清除明文显示' }))
    expect(screen.queryByText(INVITE_RECEIPT_TOKEN)).toBeNull()

    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    await waitFor(() => {
      expect(screen.getByText(SECOND_RECEIPT_TOKEN)).toBeTruthy()
    })

    // 3. Stale copy #1 resolves now -> MUST NOT mark receipt #2 as copied!
    await act(async () => {
      resolveCopy1()
      await Promise.resolve()
    })
    const receiptRegion2 = screen.getByRole('region', { name: '一次性邀请令牌明文回执' })
    expect(within(receiptRegion2).queryByRole('status')).toBeNull()
    expect(within(receiptRegion2).queryByText(/已复制一次性邀请令牌/)).toBeNull()

    // 4. Start copy #2, immediately re-issue receipt #3 without clearing first, then reject copy #2
    await user.click(screen.getByRole('button', { name: '复制邀请令牌' }))
    expect(writeText).toHaveBeenNthCalledWith(2, SECOND_RECEIPT_TOKEN)
    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    await waitFor(() => {
      expect(screen.getByText(VALID_TOKEN_43)).toBeTruthy()
    })

    await act(async () => {
      rejectCopy2(new Error('Clipboard denied'))
      await Promise.resolve()
    })
    const receiptRegion3 = screen.getByRole('region', { name: '一次性邀请令牌明文回执' })
    expect(within(receiptRegion3).queryByRole('status')).toBeNull()
    expect(within(receiptRegion3).queryByText(/自动复制未成功/)).toBeNull()
  })

  test('REQ-G04-01 Probe #3a: stale session-revoke confirmation synchronously invalidates when target becomes current=true in same sessionGeneration', async () => {
    const user = userEvent.setup()
    const onRevokeSession = vi.fn().mockResolvedValue(undefined)

    const { rerender } = render(
      <StrictMode>
        <AccountView
          session={ORDINARY_SESSION}
          sessionGeneration={1}
          sessions={SAMPLE_SESSIONS}
          unsyncedCount={0}
          onRevokeSession={onRevokeSession}
        />
      </StrictMode>,
    )

    // Open revoke confirmation dialog for non-current session X
    await user.click(screen.getByRole('button', { name: '撤销会话' }))
    expect(screen.getByRole('heading', { name: '确认撤销该设备会话' })).toBeTruthy()
    const confirmBtn = screen.getByRole('button', { name: '确认撤销会话' }) as HTMLButtonElement

    // Within the SAME sessionGeneration, target session X becomes current: true
    const promotedSessions: SessionList = {
      items: [
        {
          id: '33333333-3333-4333-8333-333333333331',
          current: false,
          kind: 'web',
          expiresAt: '2026-12-30T12:00:00.000Z',
        },
        {
          id: '33333333-3333-4333-8333-333333333332',
          current: true,
          kind: 'device',
          expiresAt: '2026-12-29T08:30:00.000Z',
        },
      ],
    }

    rerender(
      <StrictMode>
        <AccountView
          session={ORDINARY_SESSION}
          sessionGeneration={1}
          sessions={promotedSessions}
          unsyncedCount={0}
          onRevokeSession={onRevokeSession}
        />
      </StrictMode>,
    )

    // Dialog closes synchronously and announces stale target; even firing click on captured confirm button does NOT invoke onRevokeSession
    expect(screen.queryByRole('heading', { name: '确认撤销该设备会话' })).toBeNull()
    expect(screen.getByText(/所选会话已变更为当前会话或已不在活跃列表中，已取消旧撤销确认/)).toBeTruthy()
    expect(confirmBtn.disabled).toBe(true)
    fireEvent.click(confirmBtn)
    expect(onRevokeSession).not.toHaveBeenCalled()
  })

  test('REQ-G04-01 Probe #3b: stale session-revoke confirmation synchronously invalidates when target is removed from sessions in same sessionGeneration', async () => {
    const user = userEvent.setup()
    const onRevokeSession = vi.fn().mockResolvedValue(undefined)

    const { rerender } = render(
      <StrictMode>
        <AccountView
          session={ORDINARY_SESSION}
          sessionGeneration={1}
          sessions={SAMPLE_SESSIONS}
          unsyncedCount={0}
          onRevokeSession={onRevokeSession}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '撤销会话' }))
    expect(screen.getByRole('heading', { name: '确认撤销该设备会话' })).toBeTruthy()
    const confirmBtn = screen.getByRole('button', { name: '确认撤销会话' }) as HTMLButtonElement

    // Target session X disappears from sessions.items in the SAME sessionGeneration
    const prunedSessions: SessionList = {
      items: [SAMPLE_SESSIONS.items[0]!],
    }
    rerender(
      <StrictMode>
        <AccountView
          session={ORDINARY_SESSION}
          sessionGeneration={1}
          sessions={prunedSessions}
          unsyncedCount={0}
          onRevokeSession={onRevokeSession}
        />
      </StrictMode>,
    )

    expect(screen.queryByRole('heading', { name: '确认撤销该设备会话' })).toBeNull()
    expect(screen.getByText(/所选会话已变更为当前会话或已不在活跃列表中，已取消旧撤销确认/)).toBeTruthy()
    expect(confirmBtn.disabled).toBe(true)
    fireEvent.click(confirmBtn)
    expect(onRevokeSession).not.toHaveBeenCalled()
  })

  test('REQ-G04-01 Probe #3c: stale invitation-revoke confirmation synchronously invalidates when target is revoked or removed in same sessionGeneration', async () => {
    const user = userEvent.setup()
    const onRevokeInvitation = vi.fn().mockResolvedValue(undefined)

    const { rerender } = render(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          sessionGeneration={1}
          invitations={SAMPLE_INVITATIONS}
          unsyncedCount={0}
          onRevokeInvitation={onRevokeInvitation}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '撤销邀请' }))
    expect(screen.getByRole('heading', { name: '确认撤销该邀请' })).toBeTruthy()
    const confirmBtn = screen.getByRole('button', { name: '确认撤销邀请' }) as HTMLButtonElement

    // Target invitation transitions from active -> claimed in the same sessionGeneration
    const claimedInvitations: readonly ManagedInvitationSummary[] = SAMPLE_INVITATIONS.map((item) =>
      item.id === '44444444-4444-4444-8444-444444444441'
        ? { ...item, status: 'claimed' as const }
        : item,
    )
    rerender(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          sessionGeneration={1}
          invitations={claimedInvitations}
          unsyncedCount={0}
          onRevokeInvitation={onRevokeInvitation}
        />
      </StrictMode>,
    )

    expect(screen.queryByRole('heading', { name: '确认撤销该邀请' })).toBeNull()
    expect(screen.getByText(/所选邀请状态已变更或已不在有效列表中，已取消旧撤销确认/)).toBeTruthy()
    expect(confirmBtn.disabled).toBe(true)
    fireEvent.click(confirmBtn)
    expect(onRevokeInvitation).not.toHaveBeenCalled()

    // Reopen on active invitation and remove it completely from invitations list
    rerender(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          sessionGeneration={1}
          invitations={SAMPLE_INVITATIONS}
          unsyncedCount={0}
          onRevokeInvitation={onRevokeInvitation}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '撤销邀请' }))
    expect(screen.getByRole('heading', { name: '确认撤销该邀请' })).toBeTruthy()
    const confirmBtn2 = screen.getByRole('button', { name: '确认撤销邀请' }) as HTMLButtonElement

    rerender(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          sessionGeneration={1}
          invitations={SAMPLE_INVITATIONS.slice(1)}
          unsyncedCount={0}
          onRevokeInvitation={onRevokeInvitation}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('heading', { name: '确认撤销该邀请' })).toBeNull()
    expect(confirmBtn2.disabled).toBe(true)
    fireEvent.click(confirmBtn2)
    expect(onRevokeInvitation).not.toHaveBeenCalled()
  })

  test('REQ-G04-01 Probe #4: mutual exclusion disables cross-mutation controls AND overlapping create(B)/revoke(A) never clears B plaintext token or overwrites B notice', async () => {
    const user = userEvent.setup()
    const INVITE_A_ID = '44444444-4444-4444-8444-444444444441'
    const INVITE_B_ID = '99999999-9999-4999-8999-999999999992'
    const TOKEN_A = INVITE_RECEIPT_TOKEN
    const TOKEN_B = 'BbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUu_-B'

    let resolveCreateB!: (receipt: InvitationReceipt) => void
    let resolveRevokeA!: () => void

    const onCreateInvitation = vi
      .fn()
      // 1st call: reveal A
      .mockResolvedValueOnce({
        invitationId: INVITE_A_ID,
        token: TOKEN_A,
        expiresAt: '2026-12-30T12:00:00.000Z',
      })
      // 2nd call: in-flight create for mutual exclusion check
      .mockImplementationOnce(
        () =>
          new Promise<InvitationReceipt>((resolve) => {
            resolveCreateB = resolve
          }),
      )
      // 3rd call: same-tick overlapping create(B)
      .mockImplementationOnce(
        () =>
          new Promise<InvitationReceipt>((resolve) => {
            resolveCreateB = resolve
          }),
      )

    const onRevokeInvitation = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRevokeA = resolve
        }),
    )

    render(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          sessionGeneration={1}
          invitations={SAMPLE_INVITATIONS}
          unsyncedCount={0}
          onCreateInvitation={onCreateInvitation}
          onRevokeInvitation={onRevokeInvitation}
        />
      </StrictMode>,
    )

    // Step 1: Reveal receipt A first
    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    await waitFor(() => {
      expect(screen.getByText(TOKEN_A)).toBeTruthy()
    })

    // Step 2: Start in-flight createInvitation -> all row 撤销邀请 buttons MUST be disabled (mutual exclusion)
    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    expect(onCreateInvitation).toHaveBeenCalledTimes(2)
    const rowRevokeBtn = screen.getByRole('button', { name: '撤销邀请' }) as HTMLButtonElement
    expect(rowRevokeBtn.disabled).toBe(true)
    fireEvent.click(rowRevokeBtn)
    expect(screen.queryByRole('heading', { name: '确认撤销该邀请' })).toBeNull()

    // Resolve call #2 back to A so A is the currently revealed receipt for the overlap stress test
    await act(async () => {
      resolveCreateB({
        invitationId: INVITE_A_ID,
        token: TOKEN_A,
        expiresAt: '2026-12-30T12:00:00.000Z',
      })
      await Promise.resolve()
    })
    expect(screen.getByText(TOKEN_A)).toBeTruthy()
    expect(rowRevokeBtn.disabled).toBe(false)

    // Step 3: Open revoke confirmation for A, then simulate same-tick async overlap of create(B) + revoke(A)
    await user.click(rowRevokeBtn)
    expect(screen.getByRole('heading', { name: '确认撤销该邀请' })).toBeTruthy()
    const createBtn = screen.getByRole('button', { name: '签发一次性邀请' })
    const createForm = createBtn.closest('form')!
    const confirmRevokeBtn = screen.getByRole('button', { name: '确认撤销邀请' })

    // Trigger both in the same tick before React commits disabled state (exercises defense-in-depth receipt ownership guard)
    act(() => {
      fireEvent.submit(createForm)
      fireEvent.click(confirmRevokeBtn)
    })
    expect(onCreateInvitation).toHaveBeenCalledTimes(3)
    expect(onRevokeInvitation).toHaveBeenCalledTimes(1)
    expect(onRevokeInvitation).toHaveBeenCalledWith(INVITE_A_ID)

    // While both are in-flight, cross-mutation controls are disabled
    expect((screen.getByRole('button', { name: '正在生成邀请…' }) as HTMLButtonElement).disabled).toBe(true)

    // B resolves FIRST -> B's unique 43-char plaintext token and one-time warning notice appear
    await act(async () => {
      resolveCreateB({
        invitationId: INVITE_B_ID,
        token: TOKEN_B,
        expiresAt: '2026-12-31T12:00:00.000Z',
      })
      await Promise.resolve()
    })
    expect(screen.getByText(TOKEN_B)).toBeTruthy()
    expect(
      screen.getByText('已生成一次性邀请令牌，请立即保存并通过安全渠道交付受邀者。'),
    ).toBeTruthy()

    // While revoke(A) is still pending after B finished, create button remains disabled (mutual exclusion)
    expect((screen.getByRole('button', { name: '签发一次性邀请' }) as HTMLButtonElement).disabled).toBe(true)

    // Now revoke(A) resolves SECOND -> B's plaintext token AND B's warning notice MUST remain 100% intact!
    await act(async () => {
      resolveRevokeA()
      await Promise.resolve()
    })

    const receiptRegion = screen.getByRole('region', { name: '一次性邀请令牌明文回执' })
    expect(within(receiptRegion).getByText(TOKEN_B)).toBeTruthy()
    expect(
      screen.getByText('已生成一次性邀请令牌，请立即保存并通过安全渠道交付受邀者。'),
    ).toBeTruthy()
    expect(screen.getByText('已撤销所选邀请，对应令牌已失效。')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: '确认撤销该邀请' })).toBeNull()
  })

  test('revoking an active invitation that is still the latest revealed receipt clears its plaintext token and create notice cleanly', async () => {
    const user = userEvent.setup()
    const INVITE_A_ID = '44444444-4444-4444-8444-444444444441'
    const onCreateInvitation = vi.fn().mockResolvedValue({
      invitationId: INVITE_A_ID,
      token: INVITE_RECEIPT_TOKEN,
      expiresAt: '2026-12-30T12:00:00.000Z',
    })
    const onRevokeInvitation = vi.fn().mockResolvedValue(undefined)

    render(
      <StrictMode>
        <AccountView
          session={ADMIN_SESSION}
          sessionGeneration={1}
          invitations={SAMPLE_INVITATIONS}
          unsyncedCount={0}
          onCreateInvitation={onCreateInvitation}
          onRevokeInvitation={onRevokeInvitation}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '签发一次性邀请' }))
    await waitFor(() => {
      expect(screen.getByText(INVITE_RECEIPT_TOKEN)).toBeTruthy()
    })

    await user.click(screen.getByRole('button', { name: '撤销邀请' }))
    await user.click(screen.getByRole('button', { name: '确认撤销邀请' }))
    await waitFor(() => {
      expect(onRevokeInvitation).toHaveBeenCalledWith(INVITE_A_ID)
    })

    expect(screen.queryByText(INVITE_RECEIPT_TOKEN)).toBeNull()
    expect(screen.queryByRole('region', { name: '一次性邀请令牌明文回执' })).toBeNull()
    expect(
      screen.queryByText('已生成一次性邀请令牌，请立即保存并通过安全渠道交付受邀者。'),
    ).toBeNull()
    expect(screen.getByText('已撤销所选邀请，对应令牌已失效。')).toBeTruthy()
  })
})

describe('mountAccountViewHarness smoke & secret-free logging', () => {
  test('mounts, switches accounts, simulates errors, and never records raw passwords/tokens in log or DOM status', async () => {
    const user = userEvent.setup()
    const consoleSpy = spyOnConsole()
    const host = document.createElement('div')
    document.body.appendChild(host)

    const handle = mountAccountViewHarness(host, { scenario: 'signed-out' })
    try {
      await waitFor(() => {
        expect(within(host).getByText(/本系统仅限受邀个人使用/)).toBeTruthy()
      })

      const secretPwd = '  harness-secret-pass-999  '
      fireEvent.change(within(host).getByLabelText(/账号名/), { target: { value: 'dr.lin' } })
      fireEvent.change(within(host).getByLabelText(/^口令/), { target: { value: secretPwd } })

      handle.setFailNextCode('TEMPORARY_FAILURE')
      const submitBtn = within(host).getByRole('button', { name: '登录私人空间' })
      await user.click(submitBtn)

      await waitFor(() => {
        expect(within(host).getByRole('alert').textContent).toContain('服务暂不可用')
      })

      // Retry without simulated failure
      await user.click(submitBtn)
      await waitFor(() => {
        expect(within(host).getByText('邀请管理员')).toBeTruthy()
      })

      // Verify raw secret is never stored in event log or status output
      expect(JSON.stringify(handle.log)).not.toContain(secretPwd)
      expect(handle.log.logins).toEqual([
        { login: 'dr.lin', passwordCodePoints: countCodePoints(secretPwd) },
      ])
      expect(within(host).getByTestId('account-harness-status').textContent).toBe('logged-in')

      // Switch account programmatically
      act(() => {
        handle.switchAccount(HARNESS_ORDINARY_SESSION)
      })
      await waitFor(() => {
        expect(within(host).getByText('普通成员')).toBeTruthy()
      })

      act(() => {
        handle.switchAccount(HARNESS_ADMIN_SESSION)
      })
      await waitFor(() => {
        expect(within(host).getByText('邀请管理员')).toBeTruthy()
      })

      expect(consoleSpy.log).not.toHaveBeenCalled()
      expect(consoleSpy.warn).not.toHaveBeenCalled()
      expect(consoleSpy.error).not.toHaveBeenCalled()
    } finally {
      act(() => {
        handle.unmount()
      })
      host.remove()
    }
  })

  test('harness switchAccount and update(session) monotonically increment generation and never leak Account A sessions, invitations, unsyncedCount, saveState, or failNextCode into Account B', async () => {
    const user = userEvent.setup()
    const host = document.createElement('div')
    document.body.appendChild(host)

    const handle = mountAccountViewHarness(host, { scenario: 'admin-unsynced' })
    try {
      await waitFor(() => {
        expect(within(host).getByText('邀请管理员')).toBeTruthy()
      })

      // Account A starts with HARNESS_DEFAULT_SESSIONS (33333333…), HARNESS_DEFAULT_INVITATIONS (44444444…), unsynced=3, partial saveState
      expect(within(host).getAllByText('33333333…').length).toBeGreaterThan(0)
      expect(within(host).getAllByText(/44444444…/).length).toBeGreaterThan(0)
      expect(within(host).getByText('未同步 3 项')).toBeTruthy()
      expect(within(host).getByText('附件待传 3 项')).toBeTruthy()

      // Reveal an invitation token and arm a pending simulated error on Account A
      await user.click(within(host).getByRole('button', { name: '签发一次性邀请' }))
      await waitFor(() => {
        expect(within(host).getByRole('region', { name: '一次性邀请令牌明文回执' })).toBeTruthy()
      })
      handle.setFailNextCode('RATE_LIMITED')

      // Switch to Ordinary Account B via switchAccount
      act(() => {
        handle.switchAccount(HARNESS_ORDINARY_SESSION)
      })
      await waitFor(() => {
        expect(within(host).getByText('普通成员')).toBeTruthy()
      })

      // Account B must NOT inherit Account A's sessions, invitations, unsyncedCount, partial saveState, revealed receipt, or pendingFailCode
      expect(within(host).queryByText('33333333…')).toBeNull()
      expect(within(host).queryByText(/44444444…/)).toBeNull()
      expect(within(host).queryByText('未同步 3 项')).toBeNull()
      expect(within(host).queryByText('附件待传 3 项')).toBeNull()
      expect(within(host).queryByRole('region', { name: '一次性邀请令牌明文回执' })).toBeNull()
      // Fresh Account B scoped sessions (22220011… / 22220012…)
      expect(within(host).getByText('22220011…')).toBeTruthy()
      expect(within(host).getByText('22220012…')).toBeTruthy()

      // Pending failNextCode from Account A was cleared, so refreshing sessions on B succeeds cleanly
      await user.click(within(host).getByRole('button', { name: '刷新会话列表' }))
      await waitFor(() => {
        expect(within(host).getByText('已刷新活跃会话列表。')).toBeTruthy()
      })
      expect(within(host).queryByRole('alert')).toBeNull()

      // Switch to Admin via switchAccount -> generation increments monotonically (11110021…), invitations reset to empty
      act(() => {
        handle.switchAccount(HARNESS_ADMIN_SESSION)
      })
      await waitFor(() => {
        expect(within(host).getByText('邀请管理员')).toBeTruthy()
      })
      expect(within(host).getByText('11110021…')).toBeTruthy()
      expect(within(host).queryByText('22220011…')).toBeNull()
      expect(within(host).getByText('暂无已签发邀请记录。')).toBeTruthy()

      // Mutate Admin state, then switch via update({ session: HARNESS_ORDINARY_SESSION }) without passing sessionGeneration or lists
      act(() => {
        handle.update({ unsyncedCount: 4 })
      })
      await waitFor(() => {
        expect(within(host).getByText('未同步 4 项')).toBeTruthy()
      })
      act(() => {
        handle.update({ session: HARNESS_ORDINARY_SESSION })
      })
      await waitFor(() => {
        expect(within(host).getByText('普通成员')).toBeTruthy()
      })
      expect(within(host).queryByText('11110021…')).toBeNull()
      expect(within(host).queryByText('未同步 4 项')).toBeNull()
      expect(within(host).getByText('22220031…')).toBeTruthy()

      // switchAccount(null) resets cleanly to signed-out
      act(() => {
        handle.switchAccount(null)
      })
      await waitFor(() => {
        expect(within(host).getByText(/本系统仅限受邀个人使用/)).toBeTruthy()
      })
    } finally {
      act(() => {
        handle.unmount()
      })
      host.remove()
    }
  })
})
