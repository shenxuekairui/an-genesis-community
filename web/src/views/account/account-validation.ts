import type { Static } from '@sinclair/typebox'
import type {
  Claim,
  Credentials,
  InvitationReceipt,
  SessionList,
  change,
  invitation,
  reset,
} from '../../../../contracts/identity.ts'

export type { Claim, Credentials, InvitationReceipt, SessionList }

export type CreateInvitationInput = Static<typeof invitation>
export type ChangePasswordInput = Static<typeof change>
export type ResetPasswordInput = Static<typeof reset>
export type SessionItem = SessionList['items'][number]

export type AccountAuthMode = 'login' | 'claim' | 'reset'
export type LogoutChoice = 'keep-local' | 'clear-local'
export type ManagedInvitationStatus = 'active' | 'claimed' | 'revoked' | 'expired'

export type ManagedInvitationSummary = {
  id: string
  status: ManagedInvitationStatus
  expiresAt: string
}

export type ValidationResult =
  | { valid: true }
  | { valid: false, message: string }

export type DaysValidationResult =
  | { valid: true, value: number }
  | { valid: false, message: string }

export type AccountErrorContext =
  | 'login'
  | 'claim'
  | 'reset'
  | 'change-password'
  | 'invite'
  | 'revoke-invitation'
  | 'revoke-session'
  | 'refresh-sessions'
  | 'logout'

export const LOGIN_MIN_LENGTH = 3
export const LOGIN_MAX_LENGTH = 80
export const PASSWORD_MIN_CODE_POINTS = 12
export const PASSWORD_MAX_CODE_POINTS = 256
export const TOKEN_EXACT_LENGTH = 43
export const DEFAULT_INVITE_EXPIRES_DAYS = 7
export const MIN_INVITE_EXPIRES_DAYS = 1
export const MAX_INVITE_EXPIRES_DAYS = 30

const LOGIN_PATTERN = /^[a-zA-Z0-9._@-]+$/
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const INTEGER_STRING_PATTERN = /^\d+$/
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/

export function countCodePoints(value: string): number {
  return Array.from(value).length
}

/**
 * Checks whether a JS UTF-16 string contains any unpaired high (0xD800..0xDBFF)
 * or lone low (0xDC00..0xDFFF) surrogate code unit.
 * Valid surrogate pairs (e.g. astral Unicode emoji such as U+1F9EA) return false.
 */
export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
      } else {
        return true
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

export function validateLogin(value: string): ValidationResult {
  if (value.length === 0) {
    return { valid: false, message: '请输入账号名。' }
  }
  if (/\s/.test(value)) {
    return {
      valid: false,
      message: '账号名不能包含空格或换行，仅支持 3–80 位英文字母、数字及 . _ @ -。',
    }
  }
  if (!LOGIN_PATTERN.test(value)) {
    return {
      valid: false,
      message: '账号名仅支持 ASCII 英文字母、数字及 . _ @ -。',
    }
  }
  if (value.length < LOGIN_MIN_LENGTH || value.length > LOGIN_MAX_LENGTH) {
    return {
      valid: false,
      message: '账号名长度需为 3–80 个字符。',
    }
  }
  return { valid: true }
}

/**
 * Validates a password strictly against contract + Postgres + A02 rules:
 * - 12..256 Unicode code points (Array.from(value).length, never UTF-16 .length)
 * - Preserves intentional leading/trailing whitespace (never trims)
 * - Accepts astral Unicode (e.g. emoji)
 * - Rejects NUL (\u0000) and unpaired UTF-16 surrogates
 * - Never echoes raw input
 */
export function validatePassword(value: string, label = '口令'): ValidationResult {
  if (value.length === 0) {
    return { valid: false, message: `请输入${label}。` }
  }
  if (value.includes('\u0000')) {
    return { valid: false, message: `${label}不能包含空字符，请重新输入。` }
  }
  if (hasLoneSurrogate(value)) {
    return { valid: false, message: `${label}包含无效字符编码，请重新输入。` }
  }
  const codePointLength = countCodePoints(value)
  if (codePointLength < PASSWORD_MIN_CODE_POINTS || codePointLength > PASSWORD_MAX_CODE_POINTS) {
    return {
      valid: false,
      message: `${label}长度需为 12–256 个字符（保留首尾空格，支持 Unicode 字符）。`,
    }
  }
  return { valid: true }
}

export function validateToken(value: string, label = '一次性令牌'): ValidationResult {
  if (value.length === 0) {
    return { valid: false, message: `请输入${label}。` }
  }
  if (!TOKEN_PATTERN.test(value)) {
    return {
      valid: false,
      message: `${label}格式不正确，请粘贴完整的 43 位令牌且不要包含多余空格。`,
    }
  }
  return { valid: true }
}

export function validateExpiresInDays(raw: string | number): DaysValidationResult {
  if (typeof raw === 'number') {
    if (
      !Number.isSafeInteger(raw) ||
      raw < MIN_INVITE_EXPIRES_DAYS ||
      raw > MAX_INVITE_EXPIRES_DAYS
    ) {
      return { valid: false, message: '邀请有效期需为 1–30 之间的整数天数。' }
    }
    return { valid: true, value: raw }
  }

  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return { valid: false, message: '请输入 1–30 之间的整数天数。' }
  }
  if (!INTEGER_STRING_PATTERN.test(trimmed)) {
    return { valid: false, message: '邀请有效期需为 1–30 之间的整数天数。' }
  }
  const parsed = Number(trimmed)
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_INVITE_EXPIRES_DAYS ||
    parsed > MAX_INVITE_EXPIRES_DAYS
  ) {
    return { valid: false, message: '邀请有效期需为 1–30 之间的整数天数。' }
  }
  return { valid: true, value: parsed }
}

const GENERIC_ERROR_MESSAGES: Record<string, string> = {
  SESSION_EXPIRED: '会话已失效，请重新登录原账号后继续。',
  INVALID_INPUT: '输入内容不符合要求或凭证已失效，请核对后重试。',
  FORBIDDEN: '当前账号无权执行此操作，或身份核验未通过。',
  NOT_FOUND: '目标记录不存在、已被使用或已撤销。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。',
  TEMPORARY_FAILURE: '服务暂不可用，请稍后重试。',
  ACTIVE_IN_ANOTHER_TAB: '此浏览器的其他页面已登录。请先在原页面保存草稿并退出，再回来操作。',
  LOCAL_COPY_REQUIRED: '请先保存当前输入并等待正在进行的操作完成。',
  UNSAVED_BATCH: '批量预检的原始表格只保留在本页。请先复制所需内容，回到批量预检放弃草稿后再退出。',
  UNSAVED_SAMPLES: '请先回到样品台账处理未保存的修改，再退出。',
  UNSAVED_RUNS: '请回到运行与测量处理草稿或核对保存结果，再退出。',
  UNSAVED_PLANS: '请先回到实验计划处理未保存的修改，再退出。',
  UNSAVED_TEMPLATES: '请回到记录模板完成修改或核对待处理的保存结果，再退出。',
  UNSAVED_PREFERENCES: '请回到首页设置保存或放弃修改，等待操作完成后再退出。',
  UNSAVED_REPORT: '简报正文还没有保存。请回到比较与简报，复制您要保留的文字后清空草稿，再退出。',
  UNSAVED_WORKFLOW: '请回到工作流处理未保存的修改，再退出。',
  PEER_NOT_READY: '其他页面可能还有未保存的输入，请先保存或关闭这些页面再退出。',
  LOGOUT_FAILED: '本机退出未完成，请核对草稿状态后重试。',
  DRAFT_CHANGED: '本机内容有变化或未核实，尚未清除。请重新打开页面核对后再试。',
  UNSAVED_CHANGES: '请先保存编辑并关闭本浏览器中本应用的其他页面，再修改口令。',
  NETWORK_INTERRUPTED: '网络连接中断，请检查网络后重试。',
  SESSION_BUSY: '正在处理账号状态切换，请稍候重试。',
  SESSION_LOCKED: '当前会话已锁定，请重新核验或登录原账号。',
  STALE_SESSION: '账号状态已变更，请以当前登录账号为准重新操作。',
  INVALID_RESPONSE: '服务响应异常，请刷新状态后重试。',
}

const CONTEXT_ERROR_OVERRIDES: Partial<Record<AccountErrorContext, Record<string, string>>> = {
  login: {
    SESSION_EXPIRED: '账号名或口令不正确，请核对后重试。',
    INVALID_INPUT: '账号名或口令格式不符合要求，请核对后重试。',
  },
  claim: {
    INVALID_INPUT: '邀请令牌无效、已过期，或账号名已被占用，请核对后重试。',
  },
  reset: {
    INVALID_INPUT: '重置令牌无效、已使用或已过期，请向管理员重新获取。',
  },
  'change-password': {
    FORBIDDEN: '当前口令核验未通过，请重新输入当前口令。',
    SESSION_EXPIRED: '当前会话已失效，请重新登录后再修改口令。',
  },
  invite: {
    FORBIDDEN: '当前账号无权签发邀请，仅邀请管理员可执行此操作。',
  },
  'revoke-invitation': {
    FORBIDDEN: '当前账号无权撤销邀请，仅邀请管理员可执行此操作。',
    NOT_FOUND: '该邀请不存在、已被领取或已撤销。',
  },
  'revoke-session': {
    NOT_FOUND: '该会话不存在或已失效。',
  },
}

const FALLBACK_SAFE_ERROR = '操作未能完成，请稍后重试。'

function normalizeSafeErrorCode(candidate: unknown): string | null {
  if (
    typeof candidate === 'string' &&
    ERROR_CODE_PATTERN.test(candidate) &&
    Object.hasOwn(GENERIC_ERROR_MESSAGES, candidate)
  ) {
    return candidate
  }
  return null
}

export function extractSafeErrorCode(error: unknown): string | null {
  if (typeof error === 'string') {
    return normalizeSafeErrorCode(error)
  }
  if (typeof error === 'object' && error !== null) {
    const obj = error as { code?: unknown, error?: unknown }
    const directCode = normalizeSafeErrorCode(obj.code)
    if (directCode) {
      return directCode
    }
    if (typeof obj.error === 'object' && obj.error !== null) {
      const nestedCode = normalizeSafeErrorCode((obj.error as { code?: unknown }).code)
      if (nestedCode) {
        return nestedCode
      }
    }
    if (error instanceof Error) {
      return normalizeSafeErrorCode(error.message)
    }
  }
  return null
}

// Storage failures must not masquerade as an unrelated account or editor error.
export function logoutFailureCode(error: unknown) {
  const code = extractSafeErrorCode(error)
  return code === 'DRAFT_CHANGED' || code === 'STALE_SESSION' ? code : 'LOGOUT_FAILED'
}

/**
 * Maps known A02 / session-client error codes to safe Chinese messages.
 * NEVER echoes raw error payloads, tokens, passwords, URLs, or unknown messages.
 */
export function mapAccountError(error: unknown, context?: AccountErrorContext): string {
  const code = extractSafeErrorCode(error)
  if (!code) {
    return FALLBACK_SAFE_ERROR
  }
  if (context) {
    const override = CONTEXT_ERROR_OVERRIDES[context]?.[code]
    if (override) {
      return override
    }
  }
  return GENERIC_ERROR_MESSAGES[code] ?? FALLBACK_SAFE_ERROR
}

export function formatByteLimit(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B'
  }
  const exact = Math.trunc(bytes)
  const mib = 1024 * 1024
  const kib = 1024
  if (exact >= mib) {
    const value = exact / mib
    const label = Number.isInteger(value) ? String(value) : value.toFixed(1)
    return `${label} MiB（${exact.toLocaleString('en-US')} B）`
  }
  if (exact >= kib) {
    const value = exact / kib
    const label = Number.isInteger(value) ? String(value) : value.toFixed(1)
    return `${label} KiB（${exact.toLocaleString('en-US')} B）`
  }
  return `${exact} B`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function formatExpiryTimestamp(iso: string): string {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) {
    return '时间未知'
  }
  const d = new Date(parsed)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatShortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id
}
