import type { SaveState } from '../../../../contracts/core.ts'

export type QuickNoteValue = {
  text: string
  title?: string | undefined
}

export type QuickNoteSubmission = {
  text: string
  title?: string | undefined
}

export type ForbiddenUnicodeKind = 'nul' | 'lone_surrogate'

export type QuickNoteValidationField = 'text' | 'title'

export type QuickNoteValidationCode =
  | 'EMPTY_TEXT'
  | 'FORBIDDEN_NUL'
  | 'FORBIDDEN_SURROGATE'
  | 'TITLE_TOO_LONG'

export type QuickNoteValidationError = {
  field: QuickNoteValidationField
  code: QuickNoteValidationCode
  message: string
}

export type QuickNoteValidationResult =
  | {
      ok: true
      submission: QuickNoteSubmission
      textCodePoints: number
      titleCodePoints: number
    }
  | {
      ok: false
      error: QuickNoteValidationError
      errors: readonly QuickNoteValidationError[]
    }

export type QuickNoteValidateOptions = {
  allowEmptyText?: boolean | undefined
}

export type ImeKeyEventLike = {
  key: string
  isComposing?: boolean | undefined
  keyCode?: number | undefined
  timeStamp?: number | undefined
}

export type NormalizedPasteResult = {
  text: string
  lineCount: number
  hasForbiddenUnicode: boolean
}

export type SelectionInsertionResult = {
  nextText: string
  nextCaret: number
}

export type DomSelectionInsertionResult = {
  nextText: string
  nextCaret: number
  nextDomCaret: number
}

export type HasUnpersistedQuickNoteOptions = {
  dirtySinceSaved?: boolean | undefined
  hasOtherContent?: boolean | undefined
}

export type VisualViewportLike = {
  height: number
  offsetTop?: number | undefined
}

export const MAX_QUICK_NOTE_TITLE_LENGTH = 255

export const SCIENTIFIC_SYMBOLS = ['−', '±', '℃', 'μL', '°', '→'] as const

export type ScientificSymbol = (typeof SCIENTIFIC_SYMBOLS)[number]

export const SCIENTIFIC_SYMBOL_LABELS: Readonly<Record<ScientificSymbol, string>> = {
  '−': '插入负号 −',
  '±': '插入正负号 ±',
  '℃': '插入摄氏度 ℃',
  'μL': '插入微升 μL',
  '°': '插入度数符号 °',
  '→': '插入反应箭头 →',
}

export const QUICK_NOTE_FALLBACK_ERROR_MESSAGE =
  '写入本机草稿未完成，输入内容已保留，请重试或复制另存。'

export const ALLOWED_QUICK_NOTE_ERROR_CODES = [
  'STORAGE_FULL',
  'LOCAL_QUOTA',
  'LOCAL_WRITE_FAILED',
  'STORAGE_UNAVAILABLE',
  'INVALID_DRAFT',
  'INVALID_INPUT',
  'SESSION_EXPIRED',
  'STALE_SESSION',
  'VERSION_CONFLICT',
  'NETWORK_INTERRUPTED',
  'TEMPORARY_FAILURE',
  'RATE_LIMITED',
  'FORBIDDEN',
] as const

export type QuickNoteErrorCode = (typeof ALLOWED_QUICK_NOTE_ERROR_CODES)[number]

const QUICK_NOTE_ERROR_MESSAGES: Readonly<Record<QuickNoteErrorCode, string>> = {
  STORAGE_FULL: '本机存储空间已满，输入内容已保留在当前页面，请清理空间后重试或复制另存。',
  LOCAL_QUOTA: '本机草稿存储配额不足，输入内容已保留在当前页面，请清理空间后重试或复制另存。',
  LOCAL_WRITE_FAILED: '写入本机草稿失败，输入内容已保留在当前页面，请重试或复制另存。',
  STORAGE_UNAVAILABLE: '当前无法访问本机存储，输入内容已保留在当前页面，请稍后重试或复制另存。',
  INVALID_DRAFT: '草稿内容校验未通过，输入内容已保留，请检查字符格式后重试。',
  INVALID_INPUT: '输入参数不符合要求，输入内容已保留，请检查后重试。',
  SESSION_EXPIRED: '当前登录会话已失效，输入内容已保留，请重新登录原账号后再保存。',
  STALE_SESSION: '当前会话状态已过期，输入内容已保留，请刷新确认账号会话后再保存。',
  VERSION_CONFLICT: '草稿存在版本冲突，输入内容已保留，请先查看差异后再处理。',
  NETWORK_INTERRUPTED: '网络连接中断，输入内容已保留，恢复连接后可继续重试。',
  TEMPORARY_FAILURE: '保存服务暂不可用，输入内容已保留，请稍后重试。',
  RATE_LIMITED: '保存操作过于频繁，输入内容已保留，请稍后重试。',
  FORBIDDEN: '当前账号无权写入此空间的草稿，输入内容已保留，请确认账号权限。',
}

// Count Unicode code points (each supplementary character such as emoji counts as 1).
export function countCodePoints(str: string): number {
  return Array.from(str).length
}

export function countTextLines(str: string): number {
  if (str.length === 0) return 0
  return str.split('\n').length
}

// Reject NUL (U+0000) and unpaired UTF-16 surrogates, matching web/src/platform/draft-validation.ts.
export function findForbiddenUnicode(str: string): ForbiddenUnicodeKind | null {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code === 0x0000) return 'nul'
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return 'lone_surrogate'
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return 'lone_surrogate'
    }
  }
  return null
}

export function validateQuickNote(
  value: QuickNoteValue,
  options: QuickNoteValidateOptions = {},
): QuickNoteValidationResult {
  const { allowEmptyText = false } = options
  const errors: QuickNoteValidationError[] = []

  const textForbidden = findForbiddenUnicode(value.text)
  if (textForbidden === 'nul') {
    errors.push({
      field: 'text',
      code: 'FORBIDDEN_NUL',
      message: '正文不能包含空字符（U+0000），原输入已保留请修正后再保存。',
    })
  } else if (textForbidden === 'lone_surrogate') {
    errors.push({
      field: 'text',
      code: 'FORBIDDEN_SURROGATE',
      message: '正文包含无效的孤立代理码元，原输入已保留请修正后再保存。',
    })
  } else if (!allowEmptyText && value.text.trim().length === 0) {
    errors.push({
      field: 'text',
      code: 'EMPTY_TEXT',
      message: '请先输入或粘贴文字记录后再保存草稿。',
    })
  }

  let normalizedTitle: string | undefined
  let titleCodePoints = 0

  if (value.title !== undefined) {
    const titleForbidden = findForbiddenUnicode(value.title)
    if (titleForbidden === 'nul') {
      errors.push({
        field: 'title',
        code: 'FORBIDDEN_NUL',
        message: '标题不能包含空字符（U+0000），原输入已保留请修正后再保存。',
      })
    } else if (titleForbidden === 'lone_surrogate') {
      errors.push({
        field: 'title',
        code: 'FORBIDDEN_SURROGATE',
        message: '标题包含无效的孤立代理码元，原输入已保留请修正后再保存。',
      })
    } else if (value.title.trim().length > 0) {
      titleCodePoints = countCodePoints(value.title)
      if (titleCodePoints > MAX_QUICK_NOTE_TITLE_LENGTH) {
        errors.push({
          field: 'title',
          code: 'TITLE_TOO_LONG',
          message: `标题不能超过 ${MAX_QUICK_NOTE_TITLE_LENGTH} 个字符（当前 ${titleCodePoints} 个），原输入已保留。`,
        })
      } else {
        normalizedTitle = value.title
      }
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      error: errors[0]!,
      errors,
    }
  }

  const submission: QuickNoteSubmission =
    normalizedTitle !== undefined
      ? { text: value.text, title: normalizedTitle }
      : { text: value.text }

  return {
    ok: true,
    submission,
    textCodePoints: countCodePoints(value.text),
    titleCodePoints,
  }
}

// Modern Web Guidance (ime-safe-enter-submit): protect against premature submit across
// Chrome/Firefox (isComposing), Safari/WebKit (keyCode === 229 & inverted compositionend
// event.timeStamp delivery order within windowMs).
export function isImeProtectedKeyEvent(
  event: ImeKeyEventLike,
  lastCompositionEndAt: number | null,
  windowMs = 50,
): boolean {
  if (event.isComposing === true) return true
  if (event.keyCode === 229) return true
  if (event.key === 'Process') return true
  if (
    lastCompositionEndAt !== null &&
    Number.isFinite(lastCompositionEndAt) &&
    lastCompositionEndAt > 0 &&
    typeof event.timeStamp === 'number' &&
    Number.isFinite(event.timeStamp) &&
    event.timeStamp > 0 &&
    Number.isFinite(windowMs) &&
    windowMs > 0 &&
    Math.abs(event.timeStamp - lastCompositionEndAt) < windowMs
  ) {
    return true
  }
  return false
}

export function normalizePastedText(raw: string): NormalizedPasteResult {
  const text = raw.replace(/\r\n?/g, '\n')
  return {
    text,
    lineCount: countTextLines(text),
    hasForbiddenUnicode: findForbiddenUnicode(text) !== null,
  }
}

function isInsideSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false
  const prev = text.charCodeAt(index - 1)
  const curr = text.charCodeAt(index)
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff
}

export function insertTextAtSelection(
  current: string,
  selectionStart: number,
  selectionEnd: number,
  insertion: string,
): SelectionInsertionResult {
  const len = current.length
  const rawStart = Number.isFinite(selectionStart)
    ? Math.max(0, Math.min(len, Math.trunc(selectionStart)))
    : len
  const rawEnd = Number.isFinite(selectionEnd)
    ? Math.max(0, Math.min(len, Math.trunc(selectionEnd)))
    : rawStart

  let start = Math.min(rawStart, rawEnd)
  let end = Math.max(rawStart, rawEnd)

  if (start === end) {
    if (isInsideSurrogatePair(current, start)) {
      start += 1
      end = start
    }
  } else {
    if (isInsideSurrogatePair(current, start)) {
      start -= 1
    }
    if (isInsideSurrogatePair(current, end)) {
      end += 1
    }
  }

  const nextText = current.slice(0, start) + insertion + current.slice(end)
  const nextCaret = start + insertion.length
  return { nextText, nextCaret }
}

// Map HTML <textarea> DOM selection offset (where every \r\n pair and standalone \r is 1 \n char)
// to the exact UTF-16 index in rawText.
export function mapDomOffsetToRawOffset(rawText: string, domOffset: number): number {
  if (Number.isNaN(domOffset)) return rawText.length
  if (domOffset <= 0) return 0
  if (!Number.isFinite(domOffset)) return rawText.length

  const targetDom = Math.trunc(domOffset)
  let rawIdx = 0
  let domIdx = 0
  while (rawIdx < rawText.length && domIdx < targetDom) {
    if (
      rawText.charCodeAt(rawIdx) === 0x0d &&
      rawIdx + 1 < rawText.length &&
      rawText.charCodeAt(rawIdx + 1) === 0x0a
    ) {
      rawIdx += 2
      domIdx += 1
    } else {
      rawIdx += 1
      domIdx += 1
    }
  }
  return rawIdx
}

// Exact inverse of mapDomOffsetToRawOffset: map a raw UTF-16 index in rawText back to
// the HTML <textarea> DOM LF offset for setSelectionRange.
export function mapRawOffsetToDomOffset(rawText: string, rawOffset: number): number {
  if (Number.isNaN(rawOffset)) return mapRawOffsetToDomOffset(rawText, rawText.length)
  const target =
    rawOffset <= 0
      ? 0
      : rawOffset >= rawText.length
        ? rawText.length
        : Math.trunc(rawOffset)

  let rawIdx = 0
  let domIdx = 0
  while (rawIdx < target) {
    if (
      rawText.charCodeAt(rawIdx) === 0x0d &&
      rawIdx + 1 < rawText.length &&
      rawText.charCodeAt(rawIdx + 1) === 0x0a
    ) {
      rawIdx += 2
      domIdx += 1
    } else {
      rawIdx += 1
      domIdx += 1
    }
  }
  return domIdx
}

export function insertTextAtDomSelection(
  rawText: string,
  domSelectionStart: number,
  domSelectionEnd: number,
  insertion: string,
): DomSelectionInsertionResult {
  const rawStart = mapDomOffsetToRawOffset(rawText, domSelectionStart)
  const rawEnd = mapDomOffsetToRawOffset(rawText, domSelectionEnd)
  const { nextText, nextCaret } = insertTextAtSelection(rawText, rawStart, rawEnd, insertion)
  const nextDomCaret = mapRawOffsetToDomOffset(nextText, nextCaret)
  return { nextText, nextCaret, nextDomCaret }
}

export function computeKeyboardInset(
  viewport: VisualViewportLike | null | undefined,
  windowInnerHeight: number,
): number {
  if (
    !viewport ||
    !Number.isFinite(viewport.height) ||
    !Number.isFinite(windowInnerHeight) ||
    windowInnerHeight <= 0
  ) {
    return 0
  }
  const offsetTop =
    typeof viewport.offsetTop === 'number' && Number.isFinite(viewport.offsetTop)
      ? Math.max(0, viewport.offsetTop)
      : 0
  const maxInset = Math.max(0, Math.round(windowInnerHeight - 120))
  const rawInset = Math.round(windowInnerHeight - viewport.height - offsetTop)
  return Math.max(0, Math.min(maxInset, rawInset))
}

export function hasUnpersistedQuickNoteContent(
  value: QuickNoteValue,
  saveState: SaveState,
  optionsOrDirty?: boolean | HasUnpersistedQuickNoteOptions | undefined,
): boolean {
  const dirtySinceSaved =
    typeof optionsOrDirty === 'boolean'
      ? optionsOrDirty
      : optionsOrDirty?.dirtySinceSaved === true
  const hasOtherContent =
    typeof optionsOrDirty === 'object' && optionsOrDirty !== null
      ? optionsOrDirty.hasOtherContent === true
      : false

  const hasTextOrTitle = value.text.length > 0 || (value.title ?? '').length > 0
  const hasAnyContent = hasTextOrTitle || hasOtherContent
  const isUnpersistedState =
    saveState.state === 'unsaved' || (saveState.state === 'failed' && !saveState.localCopy)

  return dirtySinceSaved || (hasAnyContent && isUnpersistedState)
}

const SAVE_STATUS_NATIVE_ERROR_CODES = new Set<string>([
  'SESSION_EXPIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'NETWORK_INTERRUPTED',
  'LOCAL_QUOTA',
  'LOCAL_WRITE_FAILED',
  'QUOTA_EXCEEDED',
  'FILE_TOO_LARGE',
  'RATE_LIMITED',
  'TEMPORARY_FAILURE',
])

const EXTRA_SAFE_SAVE_STATUS_CODES = new Set<string>([
  'NOT_FOUND',
  'QUOTA_EXCEEDED',
  'FILE_TOO_LARGE',
  'OPERATION_REUSED',
])

const EXTRA_SAVE_STATUS_FALLBACK_DETAILS: Readonly<Record<string, string>> = {
  OPERATION_REUSED: '操作标识已被复用，请刷新状态后重试',
}

const SANITIZED_FAILED_FALLBACK_DETAIL = '写入本机草稿未完成，输入内容已保留，请重试或复制另存'

function isAllowlistedErrorCode(candidate: unknown): candidate is QuickNoteErrorCode {
  return (
    typeof candidate === 'string' &&
    Object.prototype.hasOwnProperty.call(QUICK_NOTE_ERROR_MESSAGES, candidate)
  )
}

export function extractSafeQuickNoteErrorCode(error: unknown): QuickNoteErrorCode | null {
  if (!error) return null
  if (typeof error === 'object') {
    const direct = (error as { code?: unknown }).code
    if (isAllowlistedErrorCode(direct)) return direct

    const nested = (error as { error?: unknown }).error
    if (nested && typeof nested === 'object') {
      const nestedCode = (nested as { code?: unknown }).code
      if (isAllowlistedErrorCode(nestedCode)) return nestedCode
    }
  }
  if (error instanceof Error && isAllowlistedErrorCode(error.message)) {
    return error.message
  }
  return null
}

export function mapQuickNoteError(error: unknown): { code: string, message: string } {
  const code = extractSafeQuickNoteErrorCode(error)
  if (code) {
    return { code, message: QUICK_NOTE_ERROR_MESSAGES[code] }
  }
  return { code: 'UNKNOWN_ERROR', message: QUICK_NOTE_FALLBACK_ERROR_MESSAGE }
}

export type SanitizedQuickNoteSaveState = {
  value: SaveState
  detail?: string | undefined
}

export function sanitizeQuickNoteSaveState(
  saveState: SaveState,
  detail?: string,
): SanitizedQuickNoteSaveState {
  if (saveState.state !== 'failed') {
    return detail !== undefined ? { value: saveState, detail } : { value: saveState }
  }

  const normalizedDetail = detail !== undefined && detail.trim().length > 0 ? detail : undefined
  const { code, localCopy } = saveState

  if (isAllowlistedErrorCode(code)) {
    if (SAVE_STATUS_NATIVE_ERROR_CODES.has(code)) {
      return normalizedDetail !== undefined
        ? { value: saveState, detail: normalizedDetail }
        : { value: saveState }
    }
    return {
      value: saveState,
      detail: normalizedDetail ?? QUICK_NOTE_ERROR_MESSAGES[code].replace(/。+$/, ''),
    }
  }

  if (EXTRA_SAFE_SAVE_STATUS_CODES.has(code)) {
    if (SAVE_STATUS_NATIVE_ERROR_CODES.has(code)) {
      return normalizedDetail !== undefined
        ? { value: saveState, detail: normalizedDetail }
        : { value: saveState }
    }
    return {
      value: saveState,
      detail:
        normalizedDetail ??
        EXTRA_SAVE_STATUS_FALLBACK_DETAILS[code] ??
        SANITIZED_FAILED_FALLBACK_DETAIL,
    }
  }

  return {
    value: {
      state: 'failed',
      code: 'LOCAL_WRITE_FAILED',
      localCopy,
    },
    detail: normalizedDetail ?? SANITIZED_FAILED_FALLBACK_DETAIL,
  }
}
