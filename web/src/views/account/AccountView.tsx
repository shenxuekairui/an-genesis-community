import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import { Dialog, SaveStatus } from '../../ui/index.ts'
import {
  DEFAULT_INVITE_EXPIRES_DAYS,
  formatByteLimit,
  formatExpiryTimestamp,
  formatShortId,
  mapAccountError,
  validateExpiresInDays,
  validateLogin,
  validatePassword,
  validateToken,
  type AccountAuthMode,
  type ChangePasswordInput,
  type Claim,
  type CreateInvitationInput,
  type Credentials,
  type InvitationReceipt,
  type LogoutChoice,
  type ManagedInvitationStatus,
  type ManagedInvitationSummary,
  type ResetPasswordInput,
  type SessionItem,
  type SessionList,
} from './account-validation.ts'
import { InvitationRefresh } from './InvitationRefresh.tsx'
import { LogoutSplitDialog } from './LogoutSplitDialog.tsx'
import styles from './account.module.css'

export type AccountViewProps = {
  session: Session | null
  sessionGeneration?: number | undefined
  initialMode?: AccountAuthMode | undefined
  sessions?: SessionList | null | undefined
  sessionsLoading?: boolean | undefined
  invitations?: readonly ManagedInvitationSummary[] | undefined
  unsyncedCount?: number | undefined
  offline?: boolean | undefined
  saveState?: SaveState | undefined
  saveStateDetail?: string | undefined
  onRetrySave?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined

  onLogin?: ((input: Credentials) => void | Promise<void>) | undefined
  onClaimInvitation?: ((input: Claim) => void | Promise<void>) | undefined
  onResetPassword?: ((input: ResetPasswordInput) => void | Promise<void>) | undefined

  onRefreshInvitations?: (() => Promise<void>) | undefined
  onCreateInvitation?:
    | ((input: CreateInvitationInput) => InvitationReceipt | Promise<InvitationReceipt>)
    | undefined
  onRevokeInvitation?: ((invitationId: string) => void | Promise<void>) | undefined
  onRefreshSessions?: (() => void | Promise<void>) | undefined
  onRevokeSession?: ((sessionId: string) => void | Promise<void>) | undefined
  onChangePassword?: ((input: ChangePasswordInput) => void | Promise<void>) | undefined
  onLogout?: ((choice: LogoutChoice) => void | Promise<void>) | undefined
  onGoToSync?: (() => void) | undefined
}

type AuthFieldKey =
  | 'loginName'
  | 'loginPassword'
  | 'claimToken'
  | 'claimLogin'
  | 'claimPassword'
  | 'resetToken'
  | 'resetNewPassword'

type PasswordFieldKey = 'oldPassword' | 'newPassword'

const INVITATION_STATUS_LABELS: Record<ManagedInvitationStatus, string> = {
  active: '有效',
  claimed: '已领取',
  revoked: '已撤销',
  expired: '已过期',
}

function isValidReceipt(value: unknown): value is InvitationReceipt {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.invitationId === 'string' &&
    candidate.invitationId.length > 0 &&
    typeof candidate.token === 'string' &&
    validateToken(candidate.token).valid &&
    typeof candidate.expiresAt === 'string' &&
    candidate.expiresAt.length > 0
  )
}

export function AccountView({
  session,
  sessionGeneration = 0,
  initialMode = 'login',
  sessions = null,
  sessionsLoading = false,
  invitations,
  unsyncedCount,
  offline = false,
  saveState,
  saveStateDetail,
  onRetrySave,
  onInspectConflict,
  onLogin,
  onClaimInvitation,
  onResetPassword,
  onRefreshInvitations,
  onCreateInvitation,
  onRevokeInvitation,
  onRefreshSessions,
  onRevokeSession,
  onChangePassword,
  onLogout,
  onGoToSync,
}: AccountViewProps) {
  const identityKey = session
    ? `${session.userId}:${session.spaceId}:${session.canInvite ? '1' : '0'}:${sessionGeneration}`
    : `signed-out:${sessionGeneration}`

  const [prevIdentityKey, setPrevIdentityKey] = useState(identityKey)
  const [scopeEpoch, setScopeEpoch] = useState(0)

  // Signed-out state
  const [authMode, setAuthMode] = useState<AccountAuthMode>(initialMode)
  const [loginName, setLoginName] = useState('')
  const [loginPassword, setLoginPassword] = useState('')
  const [showLoginPassword, setShowLoginPassword] = useState(false)

  const [claimToken, setClaimToken] = useState('')
  const [showClaimToken, setShowClaimToken] = useState(false)
  const [claimLogin, setClaimLogin] = useState('')
  const [claimPassword, setClaimPassword] = useState('')
  const [showClaimPassword, setShowClaimPassword] = useState(false)

  const [resetToken, setResetToken] = useState('')
  const [showResetToken, setShowResetToken] = useState(false)
  const [resetNewPassword, setResetNewPassword] = useState('')
  const [showResetNewPassword, setShowResetNewPassword] = useState(false)

  const [authFieldErrors, setAuthFieldErrors] = useState<Partial<Record<AuthFieldKey, string>>>({})
  const [authDirty, setAuthDirty] = useState<Partial<Record<AuthFieldKey, boolean>>>({})
  const [authError, setAuthError] = useState<string | null>(null)
  const [authNotice, setAuthNotice] = useState<string | null>(null)
  const [authSubmitting, setAuthSubmitting] = useState(false)

  // Signed-in invitation management state (admin only)
  const [inviteDaysInput, setInviteDaysInput] = useState(String(DEFAULT_INVITE_EXPIRES_DAYS))
  const [inviteDaysError, setInviteDaysError] = useState<string | null>(null)
  const [inviteDaysDirty, setInviteDaysDirty] = useState(false)
  const [inviteSubmitting, setInviteSubmitting] = useState(false)
  const [inviteError, setInviteError] = useState<string | null>(null)
  const [inviteNotice, setInviteNotice] = useState<string | null>(null)
  const [revealedReceipt, setRevealedReceipt] = useState<InvitationReceipt | null>(null)
  const [copyStatus, setCopyStatus] = useState<string | null>(null)
  const [pendingRevokeInvite, setPendingRevokeInvite] = useState<{
    item: ManagedInvitationSummary
    trigger: HTMLButtonElement
  } | null>(null)
  const [revokeInviteSubmitting, setRevokeInviteSubmitting] = useState(false)
  const [revokeInviteError, setRevokeInviteError] = useState<string | null>(null)
  const [revokeInviteNotice, setRevokeInviteNotice] = useState<string | null>(null)

  // Signed-in sessions state
  const [sessionsRefreshing, setSessionsRefreshing] = useState(false)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [sessionsNotice, setSessionsNotice] = useState<string | null>(null)
  const [pendingRevokeSession, setPendingRevokeSession] = useState<{
    item: SessionItem
    trigger: HTMLButtonElement
  } | null>(null)
  const [revokeSessionSubmitting, setRevokeSessionSubmitting] = useState(false)
  const [revokeSessionError, setRevokeSessionError] = useState<string | null>(null)

  // Signed-in change password state
  const [oldPassword, setOldPassword] = useState('')
  const [showOldPassword, setShowOldPassword] = useState(false)
  const [newPassword, setNewPassword] = useState('')
  const [showNewPassword, setShowNewPassword] = useState(false)
  const [passwordFieldErrors, setPasswordFieldErrors] = useState<
    Partial<Record<PasswordFieldKey, string>>
  >({})
  const [passwordDirty, setPasswordDirty] = useState<Partial<Record<PasswordFieldKey, boolean>>>({})
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [passwordNotice, setPasswordNotice] = useState<string | null>(null)
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false)
  const [passwordSubmitting, setPasswordSubmitting] = useState(false)

  // Signed-in logout split flow state
  const [logoutDialogOpen, setLogoutDialogOpen] = useState(false)
  const [logoutSubmitting, setLogoutSubmitting] = useState(false)
  const [logoutError, setLogoutError] = useState<string | null>(null)

  // Synchronous render-phase reset on account/space/role/generation transition:
  // guarantees zero 1-frame cross-account leak of secrets, receipts, dialogs, or errors,
  // and increments monotonic scopeEpoch to invalidate round-trip (A -> null -> A) async completions.
  const identityChanged = prevIdentityKey !== identityKey
  if (identityChanged) {
    setPrevIdentityKey(identityKey)
    setScopeEpoch(scopeEpoch + 1)

    setAuthMode(initialMode)
    setLoginName('')
    setLoginPassword('')
    setShowLoginPassword(false)
    setClaimToken('')
    setShowClaimToken(false)
    setClaimLogin('')
    setClaimPassword('')
    setShowClaimPassword(false)
    setResetToken('')
    setShowResetToken(false)
    setResetNewPassword('')
    setShowResetNewPassword(false)
    setAuthFieldErrors({})
    setAuthDirty({})
    setAuthError(null)
    setAuthNotice(null)
    setAuthSubmitting(false)

    setInviteDaysInput(String(DEFAULT_INVITE_EXPIRES_DAYS))
    setInviteDaysError(null)
    setInviteDaysDirty(false)
    setInviteSubmitting(false)
    setInviteError(null)
    setInviteNotice(null)
    setRevealedReceipt(null)
    setCopyStatus(null)
    setPendingRevokeInvite(null)
    setRevokeInviteSubmitting(false)
    setRevokeInviteError(null)
    setRevokeInviteNotice(null)

    setSessionsRefreshing(false)
    setSessionsError(null)
    setSessionsNotice(null)
    setPendingRevokeSession(null)
    setRevokeSessionSubmitting(false)
    setRevokeSessionError(null)

    setOldPassword('')
    setShowOldPassword(false)
    setNewPassword('')
    setShowNewPassword(false)
    setPasswordFieldErrors({})
    setPasswordDirty({})
    setPasswordError(null)
    setPasswordNotice(null)
    setPasswordDialogOpen(false)
    setPasswordSubmitting(false)

    setLogoutDialogOpen(false)
    setLogoutSubmitting(false)
    setLogoutError(null)
  } else {
    // Synchronous render-phase invalidation when a pending revoke target disappears
    // or transitions to a non-revocable state within the same sessionGeneration.
    if (pendingRevokeSession !== null && !revokeSessionSubmitting) {
      const liveSession = sessions?.items.find(
        (item) => item.id === pendingRevokeSession.item.id,
      )
      if (!liveSession || liveSession.current) {
        setPendingRevokeSession(null)
        setRevokeSessionError(null)
        setSessionsNotice('所选会话已变更为当前会话或已不在活跃列表中，已取消旧撤销确认。')
      }
    }
    if (pendingRevokeInvite !== null && !revokeInviteSubmitting) {
      const liveInvite = invitations?.find(
        (item) => item.id === pendingRevokeInvite.item.id,
      )
      if (!liveInvite || liveInvite.status !== 'active') {
        setPendingRevokeInvite(null)
        setRevokeInviteError(null)
        setRevokeInviteNotice('所选邀请状态已变更或已不在有效列表中，已取消旧撤销确认。')
      }
    }
  }

  // Track committed scope epoch, identity, mount status, live lists, receipt ownership,
  // and per-action monotonic sequence numbers without mutating refs during render (React 19 StrictMode-clean).
  const isMountedRef = useRef(true)
  const committedEpochRef = useRef(scopeEpoch)
  const liveIdentityKeyRef = useRef(identityKey)
  const liveSessionsRef = useRef(sessions)
  const liveInvitationsRef = useRef(invitations)
  const revealedReceiptRef = useRef(revealedReceipt)
  const authRequestSeqRef = useRef(0)
  const inviteRequestSeqRef = useRef(0)
  const receiptSeqRef = useRef(0)
  const revokeInviteSeqRef = useRef(0)
  const refreshSessionsSeqRef = useRef(0)
  const revokeSessionSeqRef = useRef(0)
  const changePasswordSeqRef = useRef(0)
  const logoutSeqRef = useRef(0)

  useLayoutEffect(() => {
    liveSessionsRef.current = sessions
  }, [sessions])

  useLayoutEffect(() => {
    liveInvitationsRef.current = invitations
  }, [invitations])

  useLayoutEffect(() => {
    revealedReceiptRef.current = revealedReceipt
  }, [revealedReceipt])

  useLayoutEffect(() => {
    isMountedRef.current = true
    committedEpochRef.current = scopeEpoch
    liveIdentityKeyRef.current = identityKey
    authRequestSeqRef.current += 1
    inviteRequestSeqRef.current += 1
    receiptSeqRef.current += 1
    revokeInviteSeqRef.current += 1
    refreshSessionsSeqRef.current += 1
    revokeSessionSeqRef.current += 1
    changePasswordSeqRef.current += 1
    logoutSeqRef.current += 1
    return () => {
      isMountedRef.current = false
    }
  }, [scopeEpoch, identityKey])

  function isActiveScope(startedEpoch: number, startedIdentity: string): boolean {
    return (
      isMountedRef.current &&
      committedEpochRef.current === startedEpoch &&
      liveIdentityKeyRef.current === startedIdentity
    )
  }

  function isActiveAuthRequest(
    startedEpoch: number,
    startedIdentity: string,
    startedAuthSeq: number,
  ): boolean {
    return (
      isActiveScope(startedEpoch, startedIdentity) &&
      authRequestSeqRef.current === startedAuthSeq
    )
  }

  // Field refs for focus-on-first-invalid-field
  const loginNameRef = useRef<HTMLInputElement>(null)
  const loginPasswordRef = useRef<HTMLInputElement>(null)
  const claimTokenRef = useRef<HTMLInputElement>(null)
  const claimLoginRef = useRef<HTMLInputElement>(null)
  const claimPasswordRef = useRef<HTMLInputElement>(null)
  const resetTokenRef = useRef<HTMLInputElement>(null)
  const resetNewPasswordRef = useRef<HTMLInputElement>(null)
  const inviteDaysRef = useRef<HTMLInputElement>(null)
  const oldPasswordRef = useRef<HTMLInputElement>(null)
  const newPasswordRef = useRef<HTMLInputElement>(null)

  // Focus restoration refs
  const inviteHeadingRef = useRef<HTMLHeadingElement>(null)
  const sessionsHeadingRef = useRef<HTMLHeadingElement>(null)
  const changePasswordSubmitRef = useRef<HTMLButtonElement>(null)
  const logoutTriggerRef = useRef<HTMLButtonElement>(null)

  // Section heading IDs
  const authFormHeadingId = useId()
  const overviewHeadingId = useId()
  const inviteHeadingId = useId()
  const privacyHeadingId = useId()
  const sessionsHeadingId = useId()
  const passwordHeadingId = useId()

  const unsyncedKind: 'zero' | 'positive' | 'unknown' =
    typeof unsyncedCount === 'number' && Number.isSafeInteger(unsyncedCount)
      ? unsyncedCount === 0
        ? 'zero'
        : unsyncedCount > 0
          ? 'positive'
          : 'unknown'
      : 'unknown'
  const confirmedUnsyncedCount = unsyncedKind === 'positive' ? (unsyncedCount as number) : 0

  function switchAuthMode(nextMode: AccountAuthMode) {
    if (authSubmitting || nextMode === authMode) return
    authRequestSeqRef.current += 1
    setAuthMode(nextMode)
    // Immediately wipe all secret inputs, visibility toggles, and transient messages
    setLoginPassword('')
    setShowLoginPassword(false)
    setClaimToken('')
    setShowClaimToken(false)
    setClaimPassword('')
    setShowClaimPassword(false)
    setResetToken('')
    setShowResetToken(false)
    setResetNewPassword('')
    setShowResetNewPassword(false)
    setAuthFieldErrors({})
    setAuthDirty({})
    setAuthError(null)
    setAuthNotice(null)
  }

  function clearAuthFieldError(key: AuthFieldKey) {
    setAuthFieldErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  function setSingleAuthFieldError(key: AuthFieldKey, message: string | null) {
    setAuthFieldErrors((prev) => {
      if (!message) {
        if (!prev[key]) return prev
        const next = { ...prev }
        delete next[key]
        return next
      }
      return { ...prev, [key]: message }
    })
  }

  function validateAuthFieldOnBlur(key: AuthFieldKey, value: string) {
    if (!authDirty[key]) return
    let result = { valid: true as boolean, message: '' }
    switch (key) {
      case 'loginName':
      case 'claimLogin': {
        const res = validateLogin(value)
        result = res.valid ? { valid: true, message: '' } : res
        break
      }
      case 'loginPassword': {
        const res = validatePassword(value, '口令')
        result = res.valid ? { valid: true, message: '' } : res
        break
      }
      case 'claimPassword':
      case 'resetNewPassword': {
        const res = validatePassword(value, '新口令')
        result = res.valid ? { valid: true, message: '' } : res
        break
      }
      case 'claimToken': {
        const res = validateToken(value, '一次性邀请令牌')
        result = res.valid ? { valid: true, message: '' } : res
        break
      }
      case 'resetToken': {
        const res = validateToken(value, '一次性重置令牌')
        result = res.valid ? { valid: true, message: '' } : res
        break
      }
    }
    setSingleAuthFieldError(key, result.valid ? null : result.message)
  }

  async function handleLoginSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (authSubmitting) return
    setAuthError(null)
    setAuthNotice(null)

    const nextErrors: Partial<Record<AuthFieldKey, string>> = {}
    const loginRes = validateLogin(loginName)
    if (!loginRes.valid) nextErrors.loginName = loginRes.message
    const pwdRes = validatePassword(loginPassword, '口令')
    if (!pwdRes.valid) nextErrors.loginPassword = pwdRes.message

    if (nextErrors.loginName || nextErrors.loginPassword) {
      setAuthFieldErrors(nextErrors)
      setAuthDirty((prev) => ({ ...prev, loginName: true, loginPassword: true }))
      if (nextErrors.loginName) {
        loginNameRef.current?.focus()
      } else {
        loginPasswordRef.current?.focus()
      }
      return
    }

    setAuthFieldErrors({})
    if (!onLogin) return

    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    authRequestSeqRef.current += 1
    const startedAuthSeq = authRequestSeqRef.current
    setAuthSubmitting(true)
    try {
      await onLogin({ login: loginName, password: loginPassword })
      if (!isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) return
      setLoginPassword('')
      setShowLoginPassword(false)
      setAuthNotice('登录请求已提交。')
    } catch (error) {
      if (!isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) return
      setAuthError(mapAccountError(error, 'login'))
    } finally {
      if (isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) {
        setAuthSubmitting(false)
      }
    }
  }

  async function handleClaimSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (authSubmitting) return
    setAuthError(null)
    setAuthNotice(null)

    const nextErrors: Partial<Record<AuthFieldKey, string>> = {}
    const tokenRes = validateToken(claimToken, '一次性邀请令牌')
    if (!tokenRes.valid) nextErrors.claimToken = tokenRes.message
    const loginRes = validateLogin(claimLogin)
    if (!loginRes.valid) nextErrors.claimLogin = loginRes.message
    const pwdRes = validatePassword(claimPassword, '新口令')
    if (!pwdRes.valid) nextErrors.claimPassword = pwdRes.message

    if (nextErrors.claimToken || nextErrors.claimLogin || nextErrors.claimPassword) {
      setAuthFieldErrors(nextErrors)
      setAuthDirty((prev) => ({
        ...prev,
        claimToken: true,
        claimLogin: true,
        claimPassword: true,
      }))
      if (nextErrors.claimToken) {
        claimTokenRef.current?.focus()
      } else if (nextErrors.claimLogin) {
        claimLoginRef.current?.focus()
      } else {
        claimPasswordRef.current?.focus()
      }
      return
    }

    setAuthFieldErrors({})
    if (!onClaimInvitation) return

    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    authRequestSeqRef.current += 1
    const startedAuthSeq = authRequestSeqRef.current
    setAuthSubmitting(true)
    try {
      await onClaimInvitation({
        token: claimToken,
        login: claimLogin,
        password: claimPassword,
      })
      if (!isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) return
      setClaimToken('')
      setShowClaimToken(false)
      setClaimPassword('')
      setShowClaimPassword(false)
      setAuthNotice('邀请已领取，正在进入私人空间。')
    } catch (error) {
      if (!isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) return
      setAuthError(mapAccountError(error, 'claim'))
    } finally {
      if (isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) {
        setAuthSubmitting(false)
      }
    }
  }

  async function handleResetSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (authSubmitting) return
    setAuthError(null)
    setAuthNotice(null)

    const nextErrors: Partial<Record<AuthFieldKey, string>> = {}
    const tokenRes = validateToken(resetToken, '一次性重置令牌')
    if (!tokenRes.valid) nextErrors.resetToken = tokenRes.message
    const pwdRes = validatePassword(resetNewPassword, '新口令')
    if (!pwdRes.valid) nextErrors.resetNewPassword = pwdRes.message

    if (nextErrors.resetToken || nextErrors.resetNewPassword) {
      setAuthFieldErrors(nextErrors)
      setAuthDirty((prev) => ({
        ...prev,
        resetToken: true,
        resetNewPassword: true,
      }))
      if (nextErrors.resetToken) {
        resetTokenRef.current?.focus()
      } else {
        resetNewPasswordRef.current?.focus()
      }
      return
    }

    setAuthFieldErrors({})
    if (!onResetPassword) return

    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    authRequestSeqRef.current += 1
    const startedAuthSeq = authRequestSeqRef.current
    setAuthSubmitting(true)
    try {
      await onResetPassword({
        token: resetToken,
        newPassword: resetNewPassword,
      })
      if (!isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) return
      setResetToken('')
      setShowResetToken(false)
      setResetNewPassword('')
      setShowResetNewPassword(false)
      setAuthDirty({})
      setAuthNotice('口令已重置，原账号的全部旧会话已失效，请切换到“登录账号”使用新口令登录。')
    } catch (error) {
      if (!isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) return
      setAuthError(mapAccountError(error, 'reset'))
    } finally {
      if (isActiveAuthRequest(startedEpoch, startedIdentity, startedAuthSeq)) {
        setAuthSubmitting(false)
      }
    }
  }

  // Admin invitation handlers
  async function handleCreateInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!session?.canInvite || inviteSubmitting || revokeInviteSubmitting) return
    setInviteError(null)
    setInviteNotice(null)

    const daysRes = validateExpiresInDays(inviteDaysInput)
    if (!daysRes.valid) {
      setInviteDaysError(daysRes.message)
      setInviteDaysDirty(true)
      inviteDaysRef.current?.focus()
      return
    }

    setInviteDaysError(null)
    if (!onCreateInvitation || offline) {
      setInviteError(offline ? '请联网后签发邀请。' : '当前入口暂不支持签发邀请。')
      return
    }

    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    inviteRequestSeqRef.current += 1
    const startedReqSeq = inviteRequestSeqRef.current
    setInviteSubmitting(true)
    try {
      const receipt = await onCreateInvitation({ expiresInDays: daysRes.value })
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        inviteRequestSeqRef.current !== startedReqSeq
      ) {
        return
      }
      if (!isValidReceipt(receipt)) {
        setInviteError(mapAccountError('INVALID_RESPONSE', 'invite'))
        return
      }
      receiptSeqRef.current += 1
      revealedReceiptRef.current = receipt
      setRevealedReceipt(receipt)
      setCopyStatus(null)
      setInviteNotice('已生成一次性邀请令牌，请立即保存并通过安全渠道交付受邀者。')
    } catch (error) {
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        inviteRequestSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setInviteError(mapAccountError(error, 'invite'))
    } finally {
      if (
        isActiveScope(startedEpoch, startedIdentity) &&
        inviteRequestSeqRef.current === startedReqSeq
      ) {
        setInviteSubmitting(false)
      }
    }
  }

  async function handleCopyInvitationToken() {
    if (!revealedReceipt) return
    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    const startedReceiptSeq = receiptSeqRef.current
    const tokenToCopy = revealedReceipt.token
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(tokenToCopy)
        if (
          !isActiveScope(startedEpoch, startedIdentity) ||
          receiptSeqRef.current !== startedReceiptSeq
        ) {
          return
        }
        setCopyStatus('已复制一次性邀请令牌，请及时交付并清除页面明文显示。')
      } else {
        setCopyStatus('当前环境不支持自动复制，请手动选中上方令牌复制。')
      }
    } catch {
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        receiptSeqRef.current !== startedReceiptSeq
      ) {
        return
      }
      setCopyStatus('自动复制未成功，请手动选中上方令牌复制。')
    }
  }

  function handleClearRevealedReceipt() {
    receiptSeqRef.current += 1
    revealedReceiptRef.current = null
    setRevealedReceipt(null)
    setCopyStatus(null)
    setInviteNotice('已清除本次一次性邀请令牌的明文显示。')
  }

  async function handleConfirmRevokeInvite() {
    if (
      !pendingRevokeInvite ||
      revokeInviteSubmitting ||
      inviteSubmitting ||
      !onRevokeInvitation
    ) {
      return
    }
    const targetId = pendingRevokeInvite.item.id
    const liveFromRef = liveInvitationsRef.current?.find((item) => item.id === targetId)
    const liveFromProp = invitations?.find((item) => item.id === targetId)
    if (
      !liveFromRef ||
      liveFromRef.status !== 'active' ||
      !liveFromProp ||
      liveFromProp.status !== 'active'
    ) {
      revokeInviteSeqRef.current += 1
      setPendingRevokeInvite(null)
      setRevokeInviteError(null)
      setRevokeInviteNotice('所选邀请状态已变更或已不在有效列表中，已取消旧撤销确认。')
      return
    }
    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    const startedReceiptSeq = receiptSeqRef.current
    revokeInviteSeqRef.current += 1
    const startedReqSeq = revokeInviteSeqRef.current
    setRevokeInviteSubmitting(true)
    setRevokeInviteError(null)
    setRevokeInviteNotice(null)
    try {
      await onRevokeInvitation(targetId)
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        revokeInviteSeqRef.current !== startedReqSeq
      ) {
        return
      }
      const isNewerReceiptActive =
        receiptSeqRef.current !== startedReceiptSeq ||
        (revealedReceiptRef.current !== null &&
          revealedReceiptRef.current.invitationId !== targetId)
      const currentReceiptMatchesTarget =
        !isNewerReceiptActive &&
        revealedReceiptRef.current?.invitationId === targetId
      if (currentReceiptMatchesTarget) {
        receiptSeqRef.current += 1
        revealedReceiptRef.current = null
        setCopyStatus(null)
        setInviteNotice(null)
      }
      setRevealedReceipt((current) =>
        current?.invitationId === targetId && !isNewerReceiptActive ? null : current,
      )
      setPendingRevokeInvite(null)
      setInviteError(null)
      setRevokeInviteNotice('已撤销所选邀请，对应令牌已失效。')
    } catch (error) {
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        revokeInviteSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setRevokeInviteError(mapAccountError(error, 'revoke-invitation'))
    } finally {
      if (
        isActiveScope(startedEpoch, startedIdentity) &&
        revokeInviteSeqRef.current === startedReqSeq
      ) {
        setRevokeInviteSubmitting(false)
      }
    }
  }

  // Session management handlers
  async function handleRefreshSessions() {
    if (!onRefreshSessions || sessionsRefreshing) return
    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    refreshSessionsSeqRef.current += 1
    const startedReqSeq = refreshSessionsSeqRef.current
    setSessionsRefreshing(true)
    setSessionsError(null)
    setSessionsNotice(null)
    try {
      await onRefreshSessions()
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        refreshSessionsSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setSessionsNotice('已刷新活跃会话列表。')
    } catch (error) {
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        refreshSessionsSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setSessionsError(mapAccountError(error, 'refresh-sessions'))
    } finally {
      if (
        isActiveScope(startedEpoch, startedIdentity) &&
        refreshSessionsSeqRef.current === startedReqSeq
      ) {
        setSessionsRefreshing(false)
      }
    }
  }

  async function handleConfirmRevokeSession() {
    if (!pendingRevokeSession || revokeSessionSubmitting || !onRevokeSession) return
    const targetId = pendingRevokeSession.item.id
    const liveFromRef = liveSessionsRef.current?.items.find((item) => item.id === targetId)
    const liveFromProp = sessions?.items.find((item) => item.id === targetId)
    if (!liveFromRef || liveFromRef.current || !liveFromProp || liveFromProp.current) {
      revokeSessionSeqRef.current += 1
      setPendingRevokeSession(null)
      setRevokeSessionError(null)
      setSessionsNotice('所选会话已变更为当前会话或已不在活跃列表中，已取消旧撤销确认。')
      return
    }
    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    revokeSessionSeqRef.current += 1
    const startedReqSeq = revokeSessionSeqRef.current
    setRevokeSessionSubmitting(true)
    setRevokeSessionError(null)
    setSessionsNotice(null)
    try {
      await onRevokeSession(targetId)
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        revokeSessionSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setPendingRevokeSession(null)
      setSessionsError(null)
      setSessionsNotice('已撤销选定会话，该端需重新登录。')
    } catch (error) {
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        revokeSessionSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setRevokeSessionError(mapAccountError(error, 'revoke-session'))
    } finally {
      if (
        isActiveScope(startedEpoch, startedIdentity) &&
        revokeSessionSeqRef.current === startedReqSeq
      ) {
        setRevokeSessionSubmitting(false)
      }
    }
  }

  // Change password handlers
  function clearPasswordFieldError(key: PasswordFieldKey) {
    setPasswordFieldErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  function validatePasswordFieldOnBlur(key: PasswordFieldKey, value: string) {
    if (!passwordDirty[key]) return
    const label = key === 'oldPassword' ? '当前口令' : '新口令'
    const res = validatePassword(value, label)
    setPasswordFieldErrors((prev) => {
      if (res.valid) {
        if (!prev[key]) return prev
        const next = { ...prev }
        delete next[key]
        return next
      }
      return { ...prev, [key]: res.message }
    })
  }

  function handleChangePasswordFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (passwordSubmitting) return
    setPasswordError(null)
    setPasswordNotice(null)

    const nextErrors: Partial<Record<PasswordFieldKey, string>> = {}
    const oldRes = validatePassword(oldPassword, '当前口令')
    if (!oldRes.valid) nextErrors.oldPassword = oldRes.message
    const newRes = validatePassword(newPassword, '新口令')
    if (!newRes.valid) nextErrors.newPassword = newRes.message

    if (nextErrors.oldPassword || nextErrors.newPassword) {
      setPasswordFieldErrors(nextErrors)
      setPasswordDirty({ oldPassword: true, newPassword: true })
      if (nextErrors.oldPassword) {
        oldPasswordRef.current?.focus()
      } else {
        newPasswordRef.current?.focus()
      }
      return
    }

    setPasswordFieldErrors({})
    setPasswordDialogOpen(true)
  }

  async function handleConfirmChangePassword() {
    if (passwordSubmitting || !onChangePassword) return
    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    changePasswordSeqRef.current += 1
    const startedReqSeq = changePasswordSeqRef.current
    setPasswordSubmitting(true)
    setPasswordError(null)
    try {
      await onChangePassword({ oldPassword, newPassword })
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        changePasswordSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setPasswordDialogOpen(false)
      setOldPassword('')
      setShowOldPassword(false)
      setNewPassword('')
      setShowNewPassword(false)
      setPasswordDirty({})
      setPasswordFieldErrors({})
      setPasswordNotice('口令已修改成功，全部活跃会话已失效，请使用新口令重新登录。')
    } catch (error) {
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        changePasswordSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setPasswordDialogOpen(false)
      setPasswordError(mapAccountError(error, 'change-password'))
    } finally {
      if (
        isActiveScope(startedEpoch, startedIdentity) &&
        changePasswordSeqRef.current === startedReqSeq
      ) {
        setPasswordSubmitting(false)
      }
    }
  }

  // Logout split flow handlers
  function handleGoToSync() {
    setLogoutDialogOpen(false)
    setLogoutError(null)
    onGoToSync?.()
  }

  async function handleLogoutConfirm(choice: LogoutChoice) {
    if (logoutSubmitting) return
    if (!onLogout) {
      setLogoutDialogOpen(false)
      return
    }
    const startedEpoch = scopeEpoch
    const startedIdentity = identityKey
    logoutSeqRef.current += 1
    const startedReqSeq = logoutSeqRef.current
    setLogoutSubmitting(true)
    setLogoutError(null)
    try {
      await onLogout(choice)
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        logoutSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setLogoutDialogOpen(false)
    } catch (error) {
      if (
        !isActiveScope(startedEpoch, startedIdentity) ||
        logoutSeqRef.current !== startedReqSeq
      ) {
        return
      }
      setLogoutError(mapAccountError(error, 'logout'))
    } finally {
      if (
        isActiveScope(startedEpoch, startedIdentity) &&
        logoutSeqRef.current === startedReqSeq
      ) {
        setLogoutSubmitting(false)
      }
    }
  }

  // Signed-out view
  if (!session) {
    const loginNameErr = authFieldErrors.loginName
    const loginPasswordErr = authFieldErrors.loginPassword
    const claimTokenErr = authFieldErrors.claimToken
    const claimLoginErr = authFieldErrors.claimLogin
    const claimPasswordErr = authFieldErrors.claimPassword
    const resetTokenErr = authFieldErrors.resetToken
    const resetNewPasswordErr = authFieldErrors.resetNewPassword

    return (
      <div
        className={styles.root}
        data-account-state="signed-out"
        data-auth-mode={authMode}
      >
        <div className={styles.bannerPrivate} role="note">
          <p className={styles.bannerTitle}>受邀私人空间入口</p>
          <p className={styles.bannerText}>
            本系统仅限受邀个人使用，无公开注册入口。每位账号的数据与实验原件均严格隔离在个人私人空间内。
          </p>
        </div>

        {offline ? (
          <div className={styles.bannerOffline} role="status">
            <p className={styles.bannerTitle}>当前处于离线状态</p>
            <p className={styles.bannerText}>
              登录账号、领取邀请和口令重置均需要联网与服务器核验，请恢复网络连接后再提交。
            </p>
          </div>
        ) : null}

        <section className={styles.card} aria-labelledby={authFormHeadingId}>
          <div role="group" aria-label="账号入口方式" className={styles.modeGroup}>
            <button
              type="button"
              className={`${styles.modeBtn} ${authMode === 'login' ? styles.modeBtnActive : ''}`}
              aria-pressed={authMode === 'login'}
              disabled={authSubmitting}
              onClick={() => switchAuthMode('login')}
            >
              登录账号
            </button>
            <button
              type="button"
              className={`${styles.modeBtn} ${authMode === 'claim' ? styles.modeBtnActive : ''}`}
              aria-pressed={authMode === 'claim'}
              disabled={authSubmitting}
              onClick={() => switchAuthMode('claim')}
            >
              领取邀请
            </button>
            <button
              type="button"
              className={`${styles.modeBtn} ${authMode === 'reset' ? styles.modeBtnActive : ''}`}
              aria-pressed={authMode === 'reset'}
              disabled={authSubmitting}
              onClick={() => switchAuthMode('reset')}
            >
              口令重置
            </button>
          </div>

          {authError ? (
            <div role="alert" className={styles.alertError}>
              {authError}
            </div>
          ) : null}

          {authNotice ? (
            <div role="status" className={styles.statusNotice}>
              {authNotice}
            </div>
          ) : null}

          {authMode === 'login' ? (
            <form
              noValidate
              method="post"
              aria-labelledby={authFormHeadingId}
              className={styles.form}
              onSubmit={handleLoginSubmit}
            >
              <div className={styles.cardHeadingGroup}>
                <h2 id={authFormHeadingId} className={styles.cardTitle}>
                  登录私人空间
                </h2>
                <p className={styles.cardSubtitle}>
                  使用管理员签发并已领取的账号名与口令登录。
                </p>
              </div>

              <div className={styles.field}>
                <label htmlFor="account-login-username" className={styles.label}>
                  账号名
                  <span aria-hidden="true" className={styles.requiredMark}>
                    *
                  </span>
                </label>
                <p id="account-login-username-hint" className={styles.hint}>
                  3–80 位英文字母、数字及 . _ @ -（不支持空格）。
                </p>
                <input
                  ref={loginNameRef}
                  id="account-login-username"
                  name="username"
                  type="text"
                  required
                  autoComplete="username"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  enterKeyHint="next"
                  value={loginName}
                  aria-invalid={loginNameErr ? 'true' : 'false'}
                  aria-describedby={
                    loginNameErr
                      ? 'account-login-username-hint account-login-username-error'
                      : 'account-login-username-hint'
                  }
                  className={`${styles.input} ${loginNameErr ? styles.inputInvalid : ''}`}
                  onChange={(e) => {
                    setLoginName(e.target.value)
                    setAuthDirty((prev) => ({ ...prev, loginName: true }))
                    clearAuthFieldError('loginName')
                  }}
                  onBlur={() => validateAuthFieldOnBlur('loginName', loginName)}
                />
                {loginNameErr ? (
                  <p id="account-login-username-error" className={styles.fieldError}>
                    错误：{loginNameErr}
                  </p>
                ) : null}
              </div>

              <div className={styles.field}>
                <label htmlFor="account-login-password" className={styles.label}>
                  口令
                  <span aria-hidden="true" className={styles.requiredMark}>
                    *
                  </span>
                </label>
                <p id="account-login-password-hint" className={styles.hint}>
                  12–256 个字符，保留首尾空格并支持 Unicode 字符，可直接粘贴。
                </p>
                <div className={styles.secretRow}>
                  <input
                    ref={loginPasswordRef}
                    id="account-login-password"
                    name="password"
                    type={showLoginPassword ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    enterKeyHint="done"
                    value={loginPassword}
                    aria-invalid={loginPasswordErr ? 'true' : 'false'}
                    aria-describedby={
                      loginPasswordErr
                        ? 'account-login-password-hint account-login-password-error'
                        : 'account-login-password-hint'
                    }
                    className={`${styles.input} ${loginPasswordErr ? styles.inputInvalid : ''}`}
                    onChange={(e) => {
                      setLoginPassword(e.target.value)
                      setAuthDirty((prev) => ({ ...prev, loginPassword: true }))
                      clearAuthFieldError('loginPassword')
                    }}
                    onBlur={() => validateAuthFieldOnBlur('loginPassword', loginPassword)}
                  />
                  <button
                    type="button"
                    className={styles.toggleBtn}
                    aria-pressed={showLoginPassword}
                    aria-label={showLoginPassword ? '隐藏登录口令' : '显示登录口令'}
                    onClick={() => setShowLoginPassword((prev) => !prev)}
                  >
                    {showLoginPassword ? '隐藏' : '显示'}
                  </button>
                </div>
                {loginPasswordErr ? (
                  <p id="account-login-password-error" className={styles.fieldError}>
                    错误：{loginPasswordErr}
                  </p>
                ) : null}
              </div>

              <div className={styles.actionsRow}>
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={authSubmitting}
                >
                  {authSubmitting ? '正在登录…' : '登录私人空间'}
                </button>
              </div>
            </form>
          ) : null}

          {authMode === 'claim' ? (
            <form
              noValidate
              method="post"
              aria-labelledby={authFormHeadingId}
              className={styles.form}
              onSubmit={handleClaimSubmit}
            >
              <div className={styles.cardHeadingGroup}>
                <h2 id={authFormHeadingId} className={styles.cardTitle}>
                  领取一次性邀请
                </h2>
                <p className={styles.cardSubtitle}>
                  粘贴管理员提供的一次性邀请令牌，创建您的个人专属空间账号。
                </p>
              </div>

              <div className={styles.field}>
                <label htmlFor="account-claim-token" className={styles.label}>
                  一次性邀请令牌
                  <span aria-hidden="true" className={styles.requiredMark}>
                    *
                  </span>
                </label>
                <p id="account-claim-token-hint" className={styles.hint}>
                  完整 43 位邀请令牌（仅含英文字母、数字、- 或 _，不含空格）。
                </p>
                <div className={styles.secretRow}>
                  <input
                    ref={claimTokenRef}
                    id="account-claim-token"
                    name="invitationToken"
                    type={showClaimToken ? 'text' : 'password'}
                    required
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    enterKeyHint="next"
                    value={claimToken}
                    aria-invalid={claimTokenErr ? 'true' : 'false'}
                    aria-describedby={
                      claimTokenErr
                        ? 'account-claim-token-hint account-claim-token-error'
                        : 'account-claim-token-hint'
                    }
                    className={`${styles.input} ${claimTokenErr ? styles.inputInvalid : ''}`}
                    onChange={(e) => {
                      setClaimToken(e.target.value)
                      setAuthDirty((prev) => ({ ...prev, claimToken: true }))
                      clearAuthFieldError('claimToken')
                    }}
                    onBlur={() => validateAuthFieldOnBlur('claimToken', claimToken)}
                  />
                  <button
                    type="button"
                    className={styles.toggleBtn}
                    aria-pressed={showClaimToken}
                    aria-label={showClaimToken ? '隐藏邀请令牌' : '显示邀请令牌'}
                    onClick={() => setShowClaimToken((prev) => !prev)}
                  >
                    {showClaimToken ? '隐藏' : '显示'}
                  </button>
                </div>
                {claimTokenErr ? (
                  <p id="account-claim-token-error" className={styles.fieldError}>
                    错误：{claimTokenErr}
                  </p>
                ) : null}
              </div>

              <div className={styles.field}>
                <label htmlFor="account-claim-username" className={styles.label}>
                  设置账号名
                  <span aria-hidden="true" className={styles.requiredMark}>
                    *
                  </span>
                </label>
                <p id="account-claim-username-hint" className={styles.hint}>
                  3–80 位英文字母、数字及 . _ @ -（不支持空格）。
                </p>
                <input
                  ref={claimLoginRef}
                  id="account-claim-username"
                  name="username"
                  type="text"
                  required
                  autoComplete="username"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  enterKeyHint="next"
                  value={claimLogin}
                  aria-invalid={claimLoginErr ? 'true' : 'false'}
                  aria-describedby={
                    claimLoginErr
                      ? 'account-claim-username-hint account-claim-username-error'
                      : 'account-claim-username-hint'
                  }
                  className={`${styles.input} ${claimLoginErr ? styles.inputInvalid : ''}`}
                  onChange={(e) => {
                    setClaimLogin(e.target.value)
                    setAuthDirty((prev) => ({ ...prev, claimLogin: true }))
                    clearAuthFieldError('claimLogin')
                  }}
                  onBlur={() => validateAuthFieldOnBlur('claimLogin', claimLogin)}
                />
                {claimLoginErr ? (
                  <p id="account-claim-username-error" className={styles.fieldError}>
                    错误：{claimLoginErr}
                  </p>
                ) : null}
              </div>

              <div className={styles.field}>
                <label htmlFor="account-claim-password" className={styles.label}>
                  设置口令
                  <span aria-hidden="true" className={styles.requiredMark}>
                    *
                  </span>
                </label>
                <p id="account-claim-password-hint" className={styles.hint}>
                  12–256 个字符，保留首尾空格并支持 Unicode（如表情符号），不含空字符。
                </p>
                <div className={styles.secretRow}>
                  <input
                    ref={claimPasswordRef}
                    id="account-claim-password"
                    name="newPassword"
                    type={showClaimPassword ? 'text' : 'password'}
                    required
                    autoComplete="new-password"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    enterKeyHint="done"
                    value={claimPassword}
                    aria-invalid={claimPasswordErr ? 'true' : 'false'}
                    aria-describedby={
                      claimPasswordErr
                        ? 'account-claim-password-hint account-claim-password-error'
                        : 'account-claim-password-hint'
                    }
                    className={`${styles.input} ${claimPasswordErr ? styles.inputInvalid : ''}`}
                    onChange={(e) => {
                      setClaimPassword(e.target.value)
                      setAuthDirty((prev) => ({ ...prev, claimPassword: true }))
                      clearAuthFieldError('claimPassword')
                    }}
                    onBlur={() => validateAuthFieldOnBlur('claimPassword', claimPassword)}
                  />
                  <button
                    type="button"
                    className={styles.toggleBtn}
                    aria-pressed={showClaimPassword}
                    aria-label={showClaimPassword ? '隐藏新口令' : '显示新口令'}
                    onClick={() => setShowClaimPassword((prev) => !prev)}
                  >
                    {showClaimPassword ? '隐藏' : '显示'}
                  </button>
                </div>
                {claimPasswordErr ? (
                  <p id="account-claim-password-error" className={styles.fieldError}>
                    错误：{claimPasswordErr}
                  </p>
                ) : null}
              </div>

              <div className={styles.actionsRow}>
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={authSubmitting}
                >
                  {authSubmitting ? '正在领取邀请…' : '领取邀请并登录'}
                </button>
              </div>
            </form>
          ) : null}

          {authMode === 'reset' ? (
            <form
              noValidate
              method="post"
              aria-labelledby={authFormHeadingId}
              className={styles.form}
              onSubmit={handleResetSubmit}
            >
              <div className={styles.cardHeadingGroup}>
                <h2 id={authFormHeadingId} className={styles.cardTitle}>
                  使用一次性令牌重置口令
                </h2>
                <p className={styles.cardSubtitle}>
                  重置成功后该账号的全部已登录会话将立即失效，请使用新口令重新登录。
                </p>
              </div>

              <div className={styles.field}>
                <label htmlFor="account-reset-token" className={styles.label}>
                  一次性重置令牌
                  <span aria-hidden="true" className={styles.requiredMark}>
                    *
                  </span>
                </label>
                <p id="account-reset-token-hint" className={styles.hint}>
                  完整 43 位重置令牌（仅含英文字母、数字、- 或 _，不含空格）。
                </p>
                <div className={styles.secretRow}>
                  <input
                    ref={resetTokenRef}
                    id="account-reset-token"
                    name="resetToken"
                    type={showResetToken ? 'text' : 'password'}
                    required
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    enterKeyHint="next"
                    value={resetToken}
                    aria-invalid={resetTokenErr ? 'true' : 'false'}
                    aria-describedby={
                      resetTokenErr
                        ? 'account-reset-token-hint account-reset-token-error'
                        : 'account-reset-token-hint'
                    }
                    className={`${styles.input} ${resetTokenErr ? styles.inputInvalid : ''}`}
                    onChange={(e) => {
                      setResetToken(e.target.value)
                      setAuthDirty((prev) => ({ ...prev, resetToken: true }))
                      clearAuthFieldError('resetToken')
                    }}
                    onBlur={() => validateAuthFieldOnBlur('resetToken', resetToken)}
                  />
                  <button
                    type="button"
                    className={styles.toggleBtn}
                    aria-pressed={showResetToken}
                    aria-label={showResetToken ? '隐藏重置令牌' : '显示重置令牌'}
                    onClick={() => setShowResetToken((prev) => !prev)}
                  >
                    {showResetToken ? '隐藏' : '显示'}
                  </button>
                </div>
                {resetTokenErr ? (
                  <p id="account-reset-token-error" className={styles.fieldError}>
                    错误：{resetTokenErr}
                  </p>
                ) : null}
              </div>

              <div className={styles.field}>
                <label htmlFor="account-reset-password" className={styles.label}>
                  设置新口令
                  <span aria-hidden="true" className={styles.requiredMark}>
                    *
                  </span>
                </label>
                <p id="account-reset-password-hint" className={styles.hint}>
                  12–256 个字符，保留首尾空格并支持 Unicode（如表情符号），不含空字符。
                </p>
                <div className={styles.secretRow}>
                  <input
                    ref={resetNewPasswordRef}
                    id="account-reset-password"
                    name="newPassword"
                    type={showResetNewPassword ? 'text' : 'password'}
                    required
                    autoComplete="new-password"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    enterKeyHint="done"
                    value={resetNewPassword}
                    aria-invalid={resetNewPasswordErr ? 'true' : 'false'}
                    aria-describedby={
                      resetNewPasswordErr
                        ? 'account-reset-password-hint account-reset-password-error'
                        : 'account-reset-password-hint'
                    }
                    className={`${styles.input} ${resetNewPasswordErr ? styles.inputInvalid : ''}`}
                    onChange={(e) => {
                      setResetNewPassword(e.target.value)
                      setAuthDirty((prev) => ({ ...prev, resetNewPassword: true }))
                      clearAuthFieldError('resetNewPassword')
                    }}
                    onBlur={() => validateAuthFieldOnBlur('resetNewPassword', resetNewPassword)}
                  />
                  <button
                    type="button"
                    className={styles.toggleBtn}
                    aria-pressed={showResetNewPassword}
                    aria-label={showResetNewPassword ? '隐藏新口令' : '显示新口令'}
                    onClick={() => setShowResetNewPassword((prev) => !prev)}
                  >
                    {showResetNewPassword ? '隐藏' : '显示'}
                  </button>
                </div>
                {resetNewPasswordErr ? (
                  <p id="account-reset-password-error" className={styles.fieldError}>
                    错误：{resetNewPasswordErr}
                  </p>
                ) : null}
              </div>

              <div className={styles.actionsRow}>
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={authSubmitting}
                >
                  {authSubmitting ? '正在重置口令…' : '确认重置口令'}
                </button>
              </div>
            </form>
          ) : null}
        </section>
      </div>
    )
  }

  // Signed-in view
  const oldPwdErr = passwordFieldErrors.oldPassword
  const newPwdErr = passwordFieldErrors.newPassword

  return (
    <div
      className={styles.root}
      data-account-state="signed-in"
      data-can-invite={session.canInvite ? 'true' : 'false'}
    >
      {offline ? (
        <div className={styles.bannerOffline} role="status">
          <p className={styles.bannerTitle}>当前处于离线状态</p>
          <p className={styles.bannerText}>
            本机仍可访问已绑定当前账号的离线草稿；邀请管理、会话撤销与口令修改需联网后生效。
          </p>
        </div>
      ) : null}

      {/* 1. Account Overview Card */}
      <section className={styles.card} aria-labelledby={overviewHeadingId}>
        <div className={styles.cardHeader}>
          <div className={styles.cardHeadingGroup}>
            <h2 id={overviewHeadingId} className={styles.cardTitle}>
              账号与私人空间概览
            </h2>
            <div className={styles.badgeRow}>
              <span className={session.canInvite ? styles.badgeAdmin : styles.badgeMember}>
                {session.canInvite ? '邀请管理员' : '普通成员'}
              </span>
              <span className={session.aiEnabled ? styles.badgeAiOn : styles.badgeAiOff}>
                {session.aiEnabled ? 'AI 已启用' : 'AI 已关闭'}
              </span>
              {unsyncedKind === 'unknown' ? (
                <span className={styles.badgeStatusMuted}>待同步数量未核实</span>
              ) : null}
            </div>
          </div>

          <div className={styles.actionsRow}>
            <button
              ref={logoutTriggerRef}
              type="button"
              className={styles.dangerOutlineBtn}
              onClick={() => {
                setLogoutError(null)
                setLogoutDialogOpen(true)
              }}
            >
              <span>退出登录</span>
              {unsyncedKind === 'positive' ? (
                <span className={styles.badgeUnsynced}>
                  未同步 {confirmedUnsyncedCount} 项
                </span>
              ) : null}
            </button>
          </div>
        </div>

        <div className={styles.infoBox} role="note">
          私人空间严格隔离：您的记录、实验原件、偏好设置与本机未同步草稿仅绑定当前账号空间，对任何其他登录账号均不可见。
        </div>

        {saveState !== undefined ? (
          <SaveStatus
            value={saveState}
            detail={saveStateDetail}
            onRetry={onRetrySave}
            onInspectConflict={onInspectConflict}
          />
        ) : null}

        <dl className={styles.metaGrid}>
          <div className={styles.metaItem}>
            <dt className={styles.metaTerm}>账号标识</dt>
            <dd className={`${styles.metaDesc} ${styles.monoCode}`}>
              {formatShortId(session.userId)}
            </dd>
          </div>
          <div className={styles.metaItem}>
            <dt className={styles.metaTerm}>私人空间标识</dt>
            <dd className={`${styles.metaDesc} ${styles.monoCode}`}>
              {formatShortId(session.spaceId)}
            </dd>
          </div>
          <div className={styles.metaItem}>
            <dt className={styles.metaTerm}>大文件确认阈值</dt>
            <dd className={styles.metaDesc}>{formatByteLimit(session.promptBytes)}</dd>
          </div>
          <div className={styles.metaItem}>
            <dt className={styles.metaTerm}>单文件上传上限</dt>
            <dd className={styles.metaDesc}>{formatByteLimit(session.maxFileBytes)}</dd>
          </div>
        </dl>

        <div className={styles.offlineScope}>
          <h3 className={styles.offlineScopeTitle}>离线可用范围</h3>
          <ul className={styles.offlineList}>
            <li>
              可离线使用：查看当前账号已缓存的记录与原件摘要，在本机暂存新草稿或登记外部原件位置（仅归属当前账号空间）。
            </li>
            <li>
              需联网核验：登录、领取邀请、修改或重置口令、签发或撤销邀请、刷新或撤销远程会话，以及将待传原件上传至服务器。
            </li>
          </ul>
        </div>
      </section>

      {/* 2. Admin-only Invitation Management OR Ordinary Member Privacy Note */}
      {session.canInvite ? (
        <section className={styles.card} aria-labelledby={inviteHeadingId}>
          <div className={styles.cardHeadingGroup}>
            <h2
              ref={inviteHeadingRef}
              id={inviteHeadingId}
              tabIndex={-1}
              className={styles.cardTitle}
            >
              邀请管理
            </h2>
            <p className={styles.cardSubtitle}>
              仅邀请管理员可签发或撤销一次性邀请。邀请令牌仅在签发当次展示明文，系统不提供二次明文查询。
            </p>
          </div>

          {inviteError ? (
            <div role="alert" className={styles.alertError}>
              {inviteError}
            </div>
          ) : null}

          {inviteNotice ? (
            <div role="status" className={styles.statusNotice}>
              {inviteNotice}
            </div>
          ) : null}

          <form
            noValidate
            method="post"
            aria-labelledby={inviteHeadingId}
            className={styles.form}
            onSubmit={handleCreateInvitation}
          >
            <div className={styles.field}>
              <label htmlFor="account-invite-days" className={styles.label}>
                邀请有效期（天）
                <span aria-hidden="true" className={styles.requiredMark}>
                  *
                </span>
              </label>
              <p id="account-invite-days-hint" className={styles.hint}>
                请输入 1–30 之间的整数天数（默认 7 天）。
              </p>
              <input
                ref={inviteDaysRef}
                id="account-invite-days"
                name="expiresInDays"
                type="text"
                inputMode="numeric"
                required
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="done"
                value={inviteDaysInput}
                aria-invalid={inviteDaysError ? 'true' : 'false'}
                aria-describedby={
                  inviteDaysError
                    ? 'account-invite-days-hint account-invite-days-error'
                    : 'account-invite-days-hint'
                }
                className={`${styles.input} ${inviteDaysError ? styles.inputInvalid : ''}`}
                onChange={(e) => {
                  setInviteDaysInput(e.target.value)
                  setInviteDaysDirty(true)
                  if (inviteDaysError) setInviteDaysError(null)
                }}
                onBlur={() => {
                  if (!inviteDaysDirty) return
                  const res = validateExpiresInDays(inviteDaysInput)
                  setInviteDaysError(res.valid ? null : res.message)
                }}
              />
              {inviteDaysError ? (
                <p id="account-invite-days-error" className={styles.fieldError}>
                  错误：{inviteDaysError}
                </p>
              ) : null}
            </div>

            <div className={styles.actionsRow}>
              <button
                type="submit"
                className={styles.primaryBtn}
                disabled={inviteSubmitting || revokeInviteSubmitting}
              >
                {inviteSubmitting ? '正在生成邀请…' : '签发一次性邀请'}
              </button>
            </div>
          </form>

          {revealedReceipt ? (
            <div className={styles.receiptBox} role="region" aria-label="一次性邀请令牌明文回执">
              <p className={styles.receiptWarning}>
                一次性明文提示：该邀请令牌仅展示这一次，离开页面、切换账号或点击清除后将无法再次查看明文。
              </p>
              <code className={styles.tokenDisplay}>{revealedReceipt.token}</code>
              <p className={styles.receiptMeta}>
                邀请编号：{formatShortId(revealedReceipt.invitationId)} · 有效期至：
                {formatExpiryTimestamp(revealedReceipt.expiresAt)}
              </p>
              {copyStatus ? (
                <div role="status" className={styles.statusNotice}>
                  {copyStatus}
                </div>
              ) : null}
              <div className={styles.receiptActions}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => {
                    void handleCopyInvitationToken()
                  }}
                >
                  复制邀请令牌
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={handleClearRevealedReceipt}
                >
                  我已保存，清除明文显示
                </button>
              </div>
            </div>
          ) : null}

          <div className={styles.splitList}>
            <h3 className={styles.offlineScopeTitle}>已签发邀请元数据</h3>
            {onRefreshInvitations && <InvitationRefresh load={onRefreshInvitations} offline={offline} />}
            {revokeInviteNotice ? (
              <div role="status" className={styles.statusNotice}>
                {revokeInviteNotice}
              </div>
            ) : null}
            {!invitations && onRefreshInvitations ? null : invitations && invitations.length > 0 ? (
              <ul className={styles.itemList}>
                {invitations.map((item) => (
                  <li
                    key={item.id}
                    className={styles.listItem}
                    data-invitation-status={item.status}
                  >
                    <div className={styles.itemMain}>
                      <div className={styles.itemTitleRow}>
                        <span className={`${styles.itemTitle} ${styles.monoCode}`}>
                          邀请 {formatShortId(item.id)}
                        </span>
                        <span
                          className={
                            item.status === 'active'
                              ? styles.badgeStatusActive
                              : styles.badgeStatusMuted
                          }
                        >
                          {INVITATION_STATUS_LABELS[item.status]}
                        </span>
                      </div>
                      <p className={styles.itemMeta}>
                        有效期至：{formatExpiryTimestamp(item.expiresAt)}
                      </p>
                    </div>
                    {item.status === 'active' ? (
                      <div className={styles.itemActions}>
                        <button
                          type="button"
                          className={styles.dangerOutlineBtn}
                          disabled={inviteSubmitting || revokeInviteSubmitting}
                          onClick={(event) => {
                            if (inviteSubmitting || revokeInviteSubmitting) return
                            setRevokeInviteError(null)
                            setPendingRevokeInvite({
                              item,
                              trigger: event.currentTarget,
                            })
                          }}
                        >
                          撤销邀请
                        </button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.emptyText}>暂无已签发邀请记录。</p>
            )}
          </div>
        </section>
      ) : (
        <section className={styles.card} aria-labelledby={privacyHeadingId}>
          <h2 id={privacyHeadingId} className={styles.cardTitle}>
            私人空间权限说明
          </h2>
          <p className={styles.privacyNote}>
            当前为普通成员账号，仅管理您自己的私人空间、口令与登录会话，不包含管理员邀请管理功能。
          </p>
        </section>
      )}

      {/* 3. Sessions & Devices Card */}
      <section className={styles.card} aria-labelledby={sessionsHeadingId}>
        <div className={styles.cardHeader}>
          <div className={styles.cardHeadingGroup}>
            <h2
              ref={sessionsHeadingRef}
              id={sessionsHeadingId}
              tabIndex={-1}
              className={styles.cardTitle}
            >
              登录会话与设备
            </h2>
            <p className={styles.cardSubtitle}>
              查看当前账号已登录的网页端与移动设备，可随时撤销其他设备的会话。
            </p>
          </div>
          {onRefreshSessions ? (
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={sessionsRefreshing || sessionsLoading}
              onClick={() => {
                void handleRefreshSessions()
              }}
            >
              {sessionsRefreshing ? '正在刷新…' : '刷新会话列表'}
            </button>
          ) : null}
        </div>

        {sessionsError ? (
          <div role="alert" className={styles.alertError}>
            {sessionsError}
          </div>
        ) : null}

        {sessionsNotice ? (
          <div role="status" className={styles.statusNotice}>
            {sessionsNotice}
          </div>
        ) : null}

        {sessionsLoading ? (
          <p role="status" className={styles.emptyText}>
            正在加载当前账号的活跃会话…
          </p>
        ) : sessions && sessions.items.length > 0 ? (
          <ul className={styles.itemList}>
            {sessions.items.map((item) => {
              const kindLabel = item.kind === 'web' ? '网页端' : '移动设备'
              return (
                <li
                  key={item.id}
                  className={styles.listItem}
                  data-session-kind={item.kind}
                  data-session-current={item.current ? 'true' : 'false'}
                >
                  <div className={styles.itemMain}>
                    <div className={styles.itemTitleRow}>
                      <span className={styles.itemTitle}>{kindLabel}</span>
                      <span className={styles.monoCode}>{formatShortId(item.id)}</span>
                      {item.current ? (
                        <span className={styles.badgeCurrent}>当前会话</span>
                      ) : null}
                    </div>
                    <p className={styles.itemMeta}>
                      有效期至：{formatExpiryTimestamp(item.expiresAt)}
                      {item.current ? ' · 如需结束当前会话，请使用上方“退出登录”流程。' : ''}
                    </p>
                  </div>
                  {!item.current ? (
                    <div className={styles.itemActions}>
                      <button
                        type="button"
                        className={styles.dangerOutlineBtn}
                        disabled={revokeSessionSubmitting}
                        onClick={(event) => {
                          if (revokeSessionSubmitting) return
                          setRevokeSessionError(null)
                          setPendingRevokeSession({
                            item,
                            trigger: event.currentTarget,
                          })
                        }}
                      >
                        撤销会话
                      </button>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className={styles.emptyText}>暂未获取到活跃会话列表。</p>
        )}
      </section>

      {/* 4. Change Password Card */}
      <section className={styles.card} aria-labelledby={passwordHeadingId}>
        <div className={styles.cardHeadingGroup}>
          <h2 id={passwordHeadingId} className={styles.cardTitle}>
            修改登录口令
          </h2>
          <p className={styles.cardSubtitle}>
            修改成功后将强制撤销当前账号的所有活跃会话，并需使用新口令重新登录。
          </p>
        </div>

        <div className={styles.warningBox} role="note">
          安全提醒：修改口令会使当前账号在所有网页端与移动设备上的会话立即失效，修改完成后需重新登录。
        </div>

        {passwordError ? (
          <div role="alert" className={styles.alertError}>
            {passwordError}
          </div>
        ) : null}

        {passwordNotice ? (
          <div role="status" className={styles.statusNotice}>
            {passwordNotice}
          </div>
        ) : null}

        <form
          noValidate
          method="post"
          aria-labelledby={passwordHeadingId}
          className={styles.form}
          onSubmit={handleChangePasswordFormSubmit}
        >
          <div className={styles.field}>
            <label htmlFor="account-change-old-password" className={styles.label}>
              当前口令
              <span aria-hidden="true" className={styles.requiredMark}>
                *
              </span>
            </label>
            <p id="account-change-old-password-hint" className={styles.hint}>
              12–256 个字符，请按原样输入（保留首尾空格）。
            </p>
            <div className={styles.secretRow}>
              <input
                ref={oldPasswordRef}
                id="account-change-old-password"
                name="oldPassword"
                type={showOldPassword ? 'text' : 'password'}
                required
                autoComplete="current-password"
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                enterKeyHint="next"
                value={oldPassword}
                aria-invalid={oldPwdErr ? 'true' : 'false'}
                aria-describedby={
                  oldPwdErr
                    ? 'account-change-old-password-hint account-change-old-password-error'
                    : 'account-change-old-password-hint'
                }
                className={`${styles.input} ${oldPwdErr ? styles.inputInvalid : ''}`}
                onChange={(e) => {
                  setOldPassword(e.target.value)
                  setPasswordDirty((prev) => ({ ...prev, oldPassword: true }))
                  clearPasswordFieldError('oldPassword')
                }}
                onBlur={() => validatePasswordFieldOnBlur('oldPassword', oldPassword)}
              />
              <button
                type="button"
                className={styles.toggleBtn}
                aria-pressed={showOldPassword}
                aria-label={showOldPassword ? '隐藏当前口令' : '显示当前口令'}
                onClick={() => setShowOldPassword((prev) => !prev)}
              >
                {showOldPassword ? '隐藏' : '显示'}
              </button>
            </div>
            {oldPwdErr ? (
              <p id="account-change-old-password-error" className={styles.fieldError}>
                错误：{oldPwdErr}
              </p>
            ) : null}
          </div>

          <div className={styles.field}>
            <label htmlFor="account-change-new-password" className={styles.label}>
              新口令
              <span aria-hidden="true" className={styles.requiredMark}>
                *
              </span>
            </label>
            <p id="account-change-new-password-hint" className={styles.hint}>
              12–256 个字符，保留首尾空格并支持 Unicode（如表情符号），不含空字符。
            </p>
            <div className={styles.secretRow}>
              <input
                ref={newPasswordRef}
                id="account-change-new-password"
                name="newPassword"
                type={showNewPassword ? 'text' : 'password'}
                required
                autoComplete="new-password"
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                enterKeyHint="done"
                value={newPassword}
                aria-invalid={newPwdErr ? 'true' : 'false'}
                aria-describedby={
                  newPwdErr
                    ? 'account-change-new-password-hint account-change-new-password-error'
                    : 'account-change-new-password-hint'
                }
                className={`${styles.input} ${newPwdErr ? styles.inputInvalid : ''}`}
                onChange={(e) => {
                  setNewPassword(e.target.value)
                  setPasswordDirty((prev) => ({ ...prev, newPassword: true }))
                  clearPasswordFieldError('newPassword')
                }}
                onBlur={() => validatePasswordFieldOnBlur('newPassword', newPassword)}
              />
              <button
                type="button"
                className={styles.toggleBtn}
                aria-pressed={showNewPassword}
                aria-label={showNewPassword ? '隐藏新口令' : '显示新口令'}
                onClick={() => setShowNewPassword((prev) => !prev)}
              >
                {showNewPassword ? '隐藏' : '显示'}
              </button>
            </div>
            {newPwdErr ? (
              <p id="account-change-new-password-error" className={styles.fieldError}>
                错误：{newPwdErr}
              </p>
            ) : null}
          </div>

          <div className={styles.actionsRow}>
            <button
              ref={changePasswordSubmitRef}
              type="submit"
              className={styles.primaryBtn}
              disabled={passwordSubmitting}
            >
              {passwordSubmitting ? '正在提交…' : '修改口令'}
            </button>
          </div>
        </form>
      </section>

      {/* Dialog: Revoke Invitation Confirmation (Admin only) */}
      {session.canInvite ? (
        <Dialog
          open={pendingRevokeInvite !== null}
          title="确认撤销该邀请"
          description="撤销后，对应的一次性邀请令牌将立即失效且无法被领取。"
          dismissible={!revokeInviteSubmitting}
          returnFocusTo={pendingRevokeInvite?.trigger}
          getFallbackFocusTarget={() => inviteHeadingRef.current}
          onClose={() => {
            if (!revokeInviteSubmitting) {
              setPendingRevokeInvite(null)
              setRevokeInviteError(null)
            }
          }}
          footer={
            <div className={styles.dialogFooter}>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={revokeInviteSubmitting}
                onClick={() => {
                  setPendingRevokeInvite(null)
                  setRevokeInviteError(null)
                }}
              >
                取消
              </button>
              <button
                type="button"
                className={styles.dangerBtn}
                disabled={revokeInviteSubmitting || inviteSubmitting || !pendingRevokeInvite}
                onClick={() => {
                  void handleConfirmRevokeInvite()
                }}
              >
                {revokeInviteSubmitting ? '正在撤销…' : '确认撤销邀请'}
              </button>
            </div>
          }
        >
          <div className={styles.dialogContent}>
            {pendingRevokeInvite ? (
              <p className={styles.dialogMeta}>
                邀请编号：{formatShortId(pendingRevokeInvite.item.id)} · 原有效期至：
                {formatExpiryTimestamp(pendingRevokeInvite.item.expiresAt)}
              </p>
            ) : null}
            {revokeInviteError ? (
              <div role="alert" className={styles.alertError}>
                {revokeInviteError}
              </div>
            ) : null}
          </div>
        </Dialog>
      ) : null}

      {/* Dialog: Revoke Other Session Confirmation */}
      <Dialog
        open={pendingRevokeSession !== null}
        title="确认撤销该设备会话"
        description="撤销后，该端登录凭证将立即失效，需重新输入账号与口令才能访问私人空间。"
        dismissible={!revokeSessionSubmitting}
        returnFocusTo={pendingRevokeSession?.trigger}
        getFallbackFocusTarget={() => sessionsHeadingRef.current}
        onClose={() => {
          if (!revokeSessionSubmitting) {
            setPendingRevokeSession(null)
            setRevokeSessionError(null)
          }
        }}
        footer={
          <div className={styles.dialogFooter}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={revokeSessionSubmitting}
              onClick={() => {
                setPendingRevokeSession(null)
                setRevokeSessionError(null)
              }}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={revokeSessionSubmitting || !pendingRevokeSession}
              onClick={() => {
                void handleConfirmRevokeSession()
              }}
            >
              {revokeSessionSubmitting ? '正在撤销…' : '确认撤销会话'}
            </button>
          </div>
        }
      >
        <div className={styles.dialogContent}>
          {pendingRevokeSession ? (
            <p className={styles.dialogMeta}>
              设备类型：{pendingRevokeSession.item.kind === 'web' ? '网页端' : '移动设备'} · 会话标识：
              {formatShortId(pendingRevokeSession.item.id)} · 有效期至：
              {formatExpiryTimestamp(pendingRevokeSession.item.expiresAt)}
            </p>
          ) : null}
          {revokeSessionError ? (
            <div role="alert" className={styles.alertError}>
              {revokeSessionError}
            </div>
          ) : null}
        </div>
      </Dialog>

      {/* Dialog: Confirm Change Password */}
      <Dialog
        open={passwordDialogOpen}
        title="确认修改口令并使全部会话失效"
        description="确认后将更新您的账号口令，并立即撤销当前设备及其他所有已登录会话。"
        dismissible={!passwordSubmitting}
        returnFocusTo={changePasswordSubmitRef.current}
        onClose={() => {
          if (!passwordSubmitting) {
            setPasswordDialogOpen(false)
          }
        }}
        footer={
          <div className={styles.dialogFooter}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={passwordSubmitting}
              onClick={() => setPasswordDialogOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={passwordSubmitting}
              onClick={() => {
                void handleConfirmChangePassword()
              }}
            >
              {passwordSubmitting ? '正在修改…' : '确认修改口令并使全部会话失效'}
            </button>
          </div>
        }
      >
        <div className={styles.dialogContent}>
          <div className={styles.warningBox}>
            修改完成后，所有网页端与移动设备会话都会立即失效，您需要使用新口令重新登录原账号。
          </div>
        </div>
      </Dialog>

      {/* Dialog: Logout Split Flow */}
      <LogoutSplitDialog
        open={logoutDialogOpen}
        unsyncedCount={unsyncedCount}
        sessionKey={`${identityKey}:${scopeEpoch}`}
        offline={offline}
        busy={logoutSubmitting}
        errorMessage={logoutError ?? undefined}
        returnFocusTo={logoutTriggerRef.current}
        onClose={() => {
          if (!logoutSubmitting) {
            setLogoutDialogOpen(false)
            setLogoutError(null)
          }
        }}
        onGoToSync={onGoToSync ? handleGoToSync : undefined}
        onLogout={handleLogoutConfirm}
      />
    </div>
  )
}
