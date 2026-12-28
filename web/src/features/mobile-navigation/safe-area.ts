import type { SafeAreaInsets } from './types.ts'

export type VisualViewportLike = {
  readonly height: number
  readonly offsetTop?: number | undefined
}

export const DEFAULT_SAFE_AREA_INSETS: SafeAreaInsets = Object.freeze({
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  keyboardBottom: 0,
})

const MIN_VISIBLE_VIEWPORT_HEIGHT_PX = 120

const KEYBOARD_INPUT_TYPES = new Set([
  'text',
  'search',
  'password',
  'email',
  'tel',
  'url',
  'number',
])

export function normalizeInsetPx(value: unknown, maxPx = 600): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  if (typeof maxPx !== 'number' || !Number.isFinite(maxPx) || maxPx <= 0) {
    return 0
  }
  const safeMax = Math.floor(maxPx)
  if (safeMax <= 0) {
    return 0
  }
  return Math.min(Math.round(value), safeMax)
}

export function normalizeSafeAreaInsets(
  raw?: Partial<SafeAreaInsets> | null | undefined,
): SafeAreaInsets {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SAFE_AREA_INSETS }
  }
  return {
    top: normalizeInsetPx(raw.top),
    right: normalizeInsetPx(raw.right),
    bottom: normalizeInsetPx(raw.bottom),
    left: normalizeInsetPx(raw.left),
    keyboardBottom: normalizeInsetPx(raw.keyboardBottom),
  }
}

export function computeVisualViewportKeyboardInset(
  viewport: VisualViewportLike | null | undefined,
  windowInnerHeight: number,
): number {
  if (!viewport || typeof viewport !== 'object') {
    return 0
  }
  if (
    typeof windowInnerHeight !== 'number' ||
    !Number.isFinite(windowInnerHeight) ||
    windowInnerHeight <= 0
  ) {
    return 0
  }
  if (
    typeof viewport.height !== 'number' ||
    !Number.isFinite(viewport.height) ||
    viewport.height < 0
  ) {
    return 0
  }

  let offsetTop = 0
  if (viewport.offsetTop !== undefined) {
    if (typeof viewport.offsetTop !== 'number' || !Number.isFinite(viewport.offsetTop)) {
      return 0
    }
    offsetTop = Math.max(0, viewport.offsetTop)
  }

  const maxInset = Math.max(0, windowInnerHeight - MIN_VISIBLE_VIEWPORT_HEIGHT_PX)
  if (maxInset <= 0) {
    return 0
  }

  const rawInset = windowInnerHeight - viewport.height - offsetTop
  return normalizeInsetPx(rawInset, maxInset)
}

export function buildSafeAreaCssVars(insets: SafeAreaInsets): Record<string, string> {
  const normalized = normalizeSafeAreaInsets(insets)
  return {
    '--eln-safe-top': `${normalized.top}px`,
    '--eln-safe-right': `${normalized.right}px`,
    '--eln-safe-bottom': `${normalized.bottom}px`,
    '--eln-safe-left': `${normalized.left}px`,
    '--eln-mobile-kb-inset': `${normalized.keyboardBottom}px`,
  }
}

export function isKeyboardElementFocused(
  activeElement: Element | null | undefined,
): boolean {
  if (!activeElement || typeof activeElement.tagName !== 'string') {
    return false
  }
  if (
    typeof activeElement.hasAttribute === 'function' &&
    activeElement.hasAttribute('disabled')
  ) {
    return false
  }

  const tagName = activeElement.tagName.toUpperCase()
  const isReadOnly =
    typeof activeElement.hasAttribute === 'function' &&
    activeElement.hasAttribute('readonly')

  if (tagName === 'TEXTAREA') {
    return !isReadOnly
  }

  if (tagName === 'INPUT') {
    if (isReadOnly) {
      return false
    }
    const rawType =
      typeof activeElement.getAttribute === 'function'
        ? activeElement.getAttribute('type')
        : null
    if (rawType === null || rawType.trim() === '') {
      return true
    }
    return KEYBOARD_INPUT_TYPES.has(rawType.trim().toLowerCase())
  }

  const editableHost =
    typeof activeElement.closest === 'function'
      ? activeElement.closest('[contenteditable]')
      : typeof activeElement.getAttribute === 'function' &&
          activeElement.getAttribute('contenteditable') !== null
        ? activeElement
        : null

  if (editableHost && typeof editableHost.getAttribute === 'function') {
    const rawEditable = editableHost.getAttribute('contenteditable')
    if (rawEditable !== null) {
      const normalized = rawEditable.trim().toLowerCase()
      return normalized === '' || normalized === 'true' || normalized === 'plaintext-only'
    }
  }

  return false
}
