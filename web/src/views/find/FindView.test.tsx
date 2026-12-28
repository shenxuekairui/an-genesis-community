// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  ALLOWED_FIND_ERROR_CODES,
  FindView,
  buildFindIdentity,
  clearAllFilters,
  deriveActiveFilterChips,
  extractSafeFindErrorCode,
  findForbiddenUnicode,
  formatFindOccurred,
  isImeProtectedKeyEvent,
  mapFindError,
  removeAutoParsedFilters,
  removeFilterChip,
  sortAndGroupFindItems,
  validateFindQuery,
  validateSafePreviewUrl,
  type FindFilters,
  type FindMode,
  type FindResultItem,
  type FindSearchRequest,
  type FindViewProps,
  type FindViewReturnState,
} from './index.ts'
import {
  DEFAULT_HARNESS_FIND_FILTERS,
  DEFAULT_HARNESS_FIND_ITEMS,
  SYNTHETIC_GEL_THUMBNAIL_DATA_URL,
  mountFindViewHarness,
} from './harness.ts'

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (originalMatchMedia) {
    Object.defineProperty(window, 'matchMedia', originalMatchMedia)
  } else {
    delete (window as { matchMedia?: unknown }).matchMedia
  }
})

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function renderFindView(props: FindViewProps) {
  return render(
    <StrictMode>
      <FindView {...props} />
    </StrictMode>,
  )
}

function mockMatchMedia(narrow: boolean) {
  const listeners = new Set<() => void>()
  let matches = narrow
  const mql = {
    get matches() {
      return matches
    },
    media: '(max-width: 767.98px)',
    onchange: null,
    addEventListener: (_type: string, cb: () => void) => {
      listeners.add(cb)
    },
    removeEventListener: (_type: string, cb: () => void) => {
      listeners.delete(cb)
    },
    addListener: (cb: () => void) => {
      listeners.add(cb)
    },
    removeListener: (cb: () => void) => {
      listeners.delete(cb)
    },
    dispatchEvent: () => true,
  }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn(() => mql as unknown as MediaQueryList),
  })
  return {
    setNarrow(next: boolean) {
      matches = next
      for (const cb of listeners) cb()
    },
  }
}

function createKeyDownEvent(init: {
  key: string
  isComposing?: boolean
  keyCode?: number
  timeStamp?: number
}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: init.key,
    bubbles: true,
    cancelable: true,
  })
  if (init.isComposing !== undefined) {
    Object.defineProperty(event, 'isComposing', { configurable: true, value: init.isComposing })
  }
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { configurable: true, value: init.keyCode })
  }
  if (init.timeStamp !== undefined) {
    Object.defineProperty(event, 'timeStamp', { configurable: true, value: init.timeStamp })
  }
  return event
}

describe('find-state pure helpers', () => {
  test('buildFindIdentity isolates types, NaN stability, and -0 vs 0', () => {
    expect(buildFindIdentity(0)).not.toBe(buildFindIdentity(-0))
    expect(buildFindIdentity(0)).not.toBe(buildFindIdentity('0'))
    expect(buildFindIdentity(undefined)).not.toBe(buildFindIdentity('undefined'))
    expect(buildFindIdentity(Number.NaN)).toBe(buildFindIdentity(Number.NaN))
    expect(buildFindIdentity(Number.NaN)).not.toBe(buildFindIdentity('NaN'))
    expect(buildFindIdentity('acct-a')).not.toBe(buildFindIdentity('acct-b'))
  })

  test('sortAndGroupFindItems prioritizes exact_code and filename without dropping items', () => {
    const unordered: FindResultItem[] = [
      { kind: 'discussion', id: 'rel-1', label: '关联讨论', matchKind: 'related' },
      { kind: 'file', id: 'img-1', label: '凝胶图', matchKind: 'thumbnail_visual', unTranscribed: true },
      { kind: 'unfiled_source', id: 'raw-1', label: '未整理文字', matchKind: 'unfiled_raw' },
      { kind: 'experiment', id: 'body-1', label: '正文命中实验', matchKind: 'body' },
      { kind: 'file', id: 'file-1', label: 'NMR 文件', filename: 'NMR_L18/1/fid', matchKind: 'filename' },
      { kind: 'experiment', id: 'code-1', code: 'E-018', label: '精确编号实验', matchKind: 'exact_code' },
    ]
    const { sorted, groups } = sortAndGroupFindItems(unordered)
    expect(sorted.map((item) => item.id)).toEqual([
      'code-1',
      'file-1',
      'body-1',
      'raw-1',
      'img-1',
      'rel-1',
    ])
    expect(sorted).toHaveLength(unordered.length)
    expect(groups.map((g) => g.id)).toEqual([
      'exact_and_filename',
      'content_and_metadata',
      'unfiled_and_visual',
      'related',
    ])
  })

  test('validateSafePreviewUrl allows blob:, strict raster base64 data:image/, and single-slash relative paths, and blocks ALL SVG and unsafe URLs', () => {
    expect(validateSafePreviewUrl('/api/v1/files/f1/thumbnail')).toBe('/api/v1/files/f1/thumbnail')
    expect(validateSafePreviewUrl('blob:https://eln.local/550e8400-e29b-41d4-a716-446655440000')).toBe(
      'blob:https://eln.local/550e8400-e29b-41d4-a716-446655440000',
    )
    expect(validateSafePreviewUrl('blob:null/abc-123')).toBe('blob:null/abc-123')
    expect(
      validateSafePreviewUrl('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'),
    ).toBe('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB')
    expect(validateSafePreviewUrl('data:image/jpeg;base64,/9j/4AAQSkZJRg==')).toBe(
      'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    )
    expect(validateSafePreviewUrl('data:image/webp;base64,UklGRh4AAABXRUJQ')).toBe(
      'data:image/webp;base64,UklGRh4AAABXRUJQ',
    )
    expect(validateSafePreviewUrl('data:image/gif;base64,R0lGODlhAQABAAAAACw=')).toBe(
      'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    )
    expect(validateSafePreviewUrl('data:image/avif;base64,AAAAIGZ0eXBhdmlm')).toBe(
      'data:image/avif;base64,AAAAIGZ0eXBhdmlm',
    )

    // Harness synthetic thumbnail is a genuine 160x160 raster PNG
    expect(SYNTHETIC_GEL_THUMBNAIL_DATA_URL.startsWith('data:image/png;base64,')).toBe(true)
    expect(validateSafePreviewUrl(SYNTHETIC_GEL_THUMBNAIL_DATA_URL)).toBe(
      SYNTHETIC_GEL_THUMBNAIL_DATA_URL,
    )
    const pngBytes = Buffer.from(
      SYNTHETIC_GEL_THUMBNAIL_DATA_URL.slice('data:image/png;base64,'.length),
      'base64',
    )
    expect(pngBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true)
    expect(pngBytes.readUInt32BE(16)).toBe(160)
    expect(pngBytes.readUInt32BE(20)).toBe(160)

    // EVERY data:image/svg+xml payload MUST be rejected (plain, base64, namespaced, entity, @import, DOCTYPE)
    const svgPayloads = [
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
      'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3C%2Fsvg%3E',
      'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==',
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><rect width="10" height="10"/></a></svg>',
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.test/x.css");</style></svg>',
      'data:image/svg+xml,<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>',
      'DATA:IMAGE/SVG+XML;BASE64,PHN2Zy8+',
    ]
    for (const payload of svgPayloads) {
      expect(validateSafePreviewUrl(payload), `Expected SVG payload rejected: ${payload}`).toBeNull()
    }

    // Blocked non-strict raster, dangerous, or tracking URLs
    expect(validateSafePreviewUrl('data:image/png;base64,iVBORw 0KGgo=')).toBeNull()
    expect(validateSafePreviewUrl('data:image/png,raw-non-base64')).toBeNull()
    expect(validateSafePreviewUrl('javascript:alert(1)')).toBeNull()
    expect(validateSafePreviewUrl('JAVASCRIPT:alert(1)')).toBeNull()
    expect(validateSafePreviewUrl('http://tracker.evil.test/pixel.png')).toBeNull()
    expect(validateSafePreviewUrl('https://tracker.evil.test/pixel.png')).toBeNull()
    expect(validateSafePreviewUrl('//evil.test/pixel.png')).toBeNull()
    expect(validateSafePreviewUrl('/\\evil.test/pixel.png')).toBeNull()
    expect(validateSafePreviewUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(validateSafePreviewUrl('file:///etc/passwd')).toBeNull()
    expect(validateSafePreviewUrl('relative/no-leading-slash.png')).toBeNull()
  })

  test('validateFindQuery rejects NUL and lone surrogates while accepting valid scientific text & emoji', () => {
    expect(findForbiddenUnicode('苹果酸 pH 2.5 −1.40 V 🧪')).toBeNull()
    expect(validateFindQuery('苹果酸 pH 2.5 −1.40 V 🧪').ok).toBe(true)

    const nulResult = validateFindQuery('E-018\u0000')
    expect(nulResult.ok).toBe(false)
    if (!nulResult.ok) expect(nulResult.error.code).toBe('FORBIDDEN_NUL')

    const highSurrogate = validateFindQuery('bad\uD800query')
    expect(highSurrogate.ok).toBe(false)
    if (!highSurrogate.ok) expect(highSurrogate.error.code).toBe('FORBIDDEN_SURROGATE')

    const lowSurrogate = validateFindQuery('bad\uDC00query')
    expect(lowSurrogate.ok).toBe(false)
    if (!lowSurrogate.ok) expect(lowSurrogate.error.code).toBe('FORBIDDEN_SURROGATE')
  })

  test('mapFindError maps only allowlisted codes and never echoes raw messages, URLs, or secrets', () => {
    for (const code of ALLOWED_FIND_ERROR_CODES) {
      expect(extractSafeFindErrorCode(code)).toBe(code)
      const mapped = mapFindError({ code })
      expect(mapped.code).toBe(code)
      expect(mapped.message.length).toBeGreaterThan(0)
    }

    const secretError = new Error(
      'GET https://secret.internal.corp/api?token=ghp_SECRET123 failed at C:\\Users\\admin\\db.pg',
    )
    const mappedSecret = mapFindError(secretError)
    expect(mappedSecret.code).toBe('UNKNOWN_FAILURE')
    expect(mappedSecret.message).not.toContain('secret.internal.corp')
    expect(mappedSecret.message).not.toContain('ghp_SECRET123')
    expect(mappedSecret.message).not.toContain('C:\\Users')

    const nested = mapFindError({ error: { code: 'SESSION_EXPIRED', message: 'raw token xyz' } })
    expect(nested.code).toBe('SESSION_EXPIRED')
    expect(nested.message).not.toContain('xyz')
  })

  test('filter chip derivation, removal, and auto-parsed stripping are pure', () => {
    const initial: FindFilters = {
      folderLabel: '电催化筛选',
      dateFrom: '2026-12-22',
      dateTo: '2026-12-23',
      unfiledOnly: true,
      untranscribedImagesOnly: true,
      chips: DEFAULT_HARNESS_FIND_FILTERS.chips,
    }
    const chips = deriveActiveFilterChips(initial)
    expect(chips.map((c) => c.label)).toEqual([
      '底物 苹果酸',
      'pH 2.5',
      '目录：电催化筛选',
      '日期：2026-12-22 至 2026-12-23',
      '未整理原件',
      '无转写图片',
    ])

    const afterRemoveOne = removeFilterChip(initial, 'auto:substrate')
    expect(deriveActiveFilterChips(afterRemoveOne).map((c) => c.label)).not.toContain('底物 苹果酸')
    expect(initial.chips).toHaveLength(2) // original untouched

    const afterLiteral = removeAutoParsedFilters(initial)
    expect(deriveActiveFilterChips(afterLiteral).map((c) => c.label)).toEqual([
      '目录：电催化筛选',
      '日期：2026-12-22 至 2026-12-23',
      '未整理原件',
      '无转写图片',
    ])

    expect(deriveActiveFilterChips(clearAllFilters())).toEqual([])
  })

  test('formatFindOccurred respects precision without fabricating time or date', () => {
    expect(formatFindOccurred({ localDate: null, precision: 'unknown' })).toContain('日期待补')
    expect(formatFindOccurred({ localDate: '2026-12-22', precision: 'day' })).toBe('2026-12-22')
    expect(
      formatFindOccurred({
        localDate: '2026-12-22',
        localTime: '14:20',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      }),
    ).toBe('2026-12-22 14:20（Asia/Shanghai）')
  })

  test('isImeProtectedKeyEvent guards isComposing, keyCode 229, Process, and Safari timestamp window', () => {
    expect(isImeProtectedKeyEvent({ key: 'Enter', isComposing: true }, null)).toBe(true)
    expect(isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 229 }, null)).toBe(true)
    expect(isImeProtectedKeyEvent({ key: 'Process', isComposing: false }, null)).toBe(true)
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, timeStamp: 1020 }, 1000, 50),
    ).toBe(true)
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, timeStamp: 1200 }, 1000, 50),
    ).toBe(false)
  })
})

describe('FindView component', () => {
  test('1. renders exact code & filename priority first with match reason badges, snippets, and honest distinctRunCount', () => {
    const unsortedItems: FindResultItem[] = [
      DEFAULT_HARNESS_FIND_ITEMS[3]!, // thumbnail_visual
      DEFAULT_HARNESS_FIND_ITEMS[2]!, // unfiled_raw
      DEFAULT_HARNESS_FIND_ITEMS[1]!, // filename
      DEFAULT_HARNESS_FIND_ITEMS[0]!, // exact_code
    ]

    renderFindView({
      query: '苹果酸 pH 2.5',
      items: unsortedItems,
      distinctRunCount: 1,
      asOf: '2026-12-23 18:30 UTC',
      scopeLabel: '电催化筛选空间',
      onSearch: vi.fn(),
    })

    const cards = Array.from(document.querySelectorAll('[data-result-id]'))
    expect(cards.map((el) => el.getAttribute('data-result-id'))).toEqual([
      'rec-e018',
      'ext-nmr-l18-fid',
      'src-unfiled-malate-01',
      'img-page34-gel',
    ])

    // Exact code & filename match reason badges + snippets
    expect(screen.getByText('精确编号命中')).toBeTruthy()
    expect(screen.getByText('文件名命中')).toBeTruthy()
    expect(screen.getByText('未整理原文命中')).toBeTruthy()
    expect(screen.getByText('无转写图片（文件名/缩略图）')).toBeTruthy()
    expect(screen.getByText(/苹果酸 0.1 M，pH 2.5/)).toBeTruthy()
    expect(screen.getByText(/命中依据：编号 E-018/)).toBeTruthy()

    // Honest distinctRunCount (1 distinct run, NOT inflated to 4 items!)
    expect(screen.getByTestId('find-distinct-run-count').textContent).toContain('独立运行 1 次')
    expect(screen.getByTestId('find-summary-bar').textContent).toContain('电催化筛选空间')
    expect(screen.getByTestId('find-summary-bar').textContent).toContain('2026-12-23 18:30 UTC')
    expect(screen.getByTestId('find-live-region').textContent).toContain('找到 4 项匹配结果')
  })

  test('2. displays untranscribed image thumbnail/filename/date/inspect action and external file location-only badge', async () => {
    const user = userEvent.setup()
    const onInspectSource = vi.fn()

    renderFindView({
      query: 'page34-gel.png',
      items: [DEFAULT_HARNESS_FIND_ITEMS[3]!, DEFAULT_HARNESS_FIND_ITEMS[1]!],
      onSearch: vi.fn(),
      onInspectSource,
    })

    // Untranscribed image thumbnail, filename, date, badge
    const thumb = screen.getByRole('img', {
      name: '实验记录本第 34 页凝胶拍照缩略图（page34-gel.png）',
    }) as HTMLImageElement
    expect(thumb.getAttribute('src')).toBe(SYNTHETIC_GEL_THUMBNAIL_DATA_URL)
    expect(screen.getByText('未转写图片 · 按文件名/缩略图命中')).toBeTruthy()
    expect(screen.getByText(/文件：page34-gel\.png/)).toBeTruthy()
    expect(screen.getByText(/日期：2026-12-22 17:05/)).toBeTruthy()

    // Inspect action calls onInspectSource with item & returnState
    const inspectBtn = screen.getByRole('button', { name: '查看原图：page34-gel.png' })
    await user.click(inspectBtn)
    expect(onInspectSource).toHaveBeenCalledTimes(1)
    expect(onInspectSource.mock.calls[0]?.[0]?.id).toBe('img-page34-gel')
    expect(onInspectSource.mock.calls[0]?.[1]?.activeResultId).toBe('img-page34-gel')

    // External file clearly marked as location-only ("需在原设备打开")
    expect(screen.getAllByText(/仅外部位置引用（需在原设备打开）/).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/核磁工作站-400MHz/)).toBeTruthy()
    expect(screen.getByText(/文件：NMR_L18\/1\/fid/)).toBeTruthy()
  })

  test('2b. opens accessible Dialog lightbox for untranscribed image when onInspectSource is omitted and restores focus on Escape', async () => {
    const user = userEvent.setup()
    renderFindView({
      query: 'page34-gel.png',
      items: [DEFAULT_HARNESS_FIND_ITEMS[3]!],
      onSearch: vi.fn(),
    })

    const inspectBtn = screen.getByRole('button', { name: '查看原图：page34-gel.png' })
    await user.click(inspectBtn)

    const closeBtn = screen.getByRole('button', { name: '关闭预览' })
    expect(closeBtn).toBeTruthy()
    expect(document.activeElement).toBe(closeBtn)

    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(inspectBtn)
  })

  test('3. IME-safe Enter (isComposing / keyCode 229 / Safari window) blocks premature submit; normal Enter, submit button, and / shortcut work', async () => {
    const user = userEvent.setup()
    const onSearch = vi.fn()

    renderFindView({
      query: '',
      items: [],
      onSearch,
    })

    const input = screen.getByRole('searchbox', { name: /关键词、实验编号或文件名/ }) as HTMLInputElement
    expect(input.getAttribute('aria-invalid')).toBe('false')

    // `/` focuses search input when focus is elsewhere
    document.body.focus()
    fireEvent.keyDown(window, { key: '/' })
    expect(document.activeElement).toBe(input)

    // Typing `/` inside another input does NOT hijack focus
    const externalInput = document.createElement('input')
    document.body.appendChild(externalInput)
    externalInput.focus()
    fireEvent.keyDown(externalInput, { key: '/' })
    expect(document.activeElement).toBe(externalInput)
    externalInput.remove()

    await user.type(input, '苹果酸')

    // IME Enter with isComposing: true -> MUST NOT submit
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: true, keyCode: 13 }))
    expect(onSearch).not.toHaveBeenCalled()

    // IME Enter with keyCode: 229 -> MUST NOT submit
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 229 }))
    expect(onSearch).not.toHaveBeenCalled()

    // Safari inverted compositionend -> Enter within 50ms -> MUST NOT submit
    const compEnd = new Event('compositionend', { bubbles: true })
    Object.defineProperty(compEnd, 'timeStamp', { configurable: true, value: 500 })
    fireEvent(input, compEnd)
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 515 }))
    expect(onSearch).not.toHaveBeenCalled()

    // Normal Enter outside IME window submits!
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 700 }))
    expect(onSearch).toHaveBeenCalledTimes(1)
    expect(onSearch).toHaveBeenLastCalledWith({
      query: '苹果酸',
      filters: {},
      mode: 'smart',
    })

    // Explicit submit button also works
    await user.click(screen.getByRole('button', { name: '查找' }))
    expect(onSearch).toHaveBeenCalledTimes(2)
  })

  test('4. removable filter chips, "改为搜索原话", "清除筛选", and pagination onLoadMore with cursor', async () => {
    const user = userEvent.setup()
    const onFilterChange = vi.fn()
    const onSearch = vi.fn()
    const onLoadMore = vi.fn()

    const filters: FindFilters = {
      unfiledOnly: true,
      chips: DEFAULT_HARNESS_FIND_FILTERS.chips,
    }

    renderFindView({
      query: '苹果酸 pH 2.5',
      filters,
      items: DEFAULT_HARNESS_FIND_ITEMS,
      nextCursor: 'cursor-page-2',
      onFilterChange,
      onSearch,
      onLoadMore,
    })

    // Remove a single chip
    const removeSubstrateBtn = screen.getByRole('button', { name: '移除筛选条件：底物 苹果酸' })
    await user.click(removeSubstrateBtn)
    expect(onFilterChange).toHaveBeenCalledTimes(1)
    const afterRemoveFilters = onFilterChange.mock.calls[0]?.[0] as FindFilters
    expect(deriveActiveFilterChips(afterRemoveFilters).map((c) => c.label)).not.toContain('底物 苹果酸')
    expect(afterRemoveFilters.unfiledOnly).toBe(true)

    // Switch to literal query ("改为搜索原话") strips auto-parsed chips & calls literal search
    await user.click(screen.getByRole('button', { name: '改为搜索原话' }))
    expect(onFilterChange).toHaveBeenCalledTimes(2)
    expect(onFilterChange.mock.calls[1]?.[1]).toBe('literal')
    expect((onFilterChange.mock.calls[1]?.[0] as FindFilters).chips).toBeUndefined()
    expect(onSearch).toHaveBeenCalledWith({
      query: '苹果酸 pH 2.5',
      filters: { unfiledOnly: true },
      mode: 'literal',
    })

    // Clear all filters
    await user.click(screen.getByRole('button', { name: '清除筛选' }))
    expect(onFilterChange).toHaveBeenLastCalledWith({}, 'literal')

    // Pagination button invokes onLoadMore with exact cursor
    const loadMoreBtn = screen.getByTestId('find-load-more-btn')
    await user.click(loadMoreBtn)
    expect(onLoadMore).toHaveBeenCalledTimes(1)
    expect(onLoadMore.mock.calls[0]?.[0]).toBe('cursor-page-2')
    expect((onLoadMore.mock.calls[0]?.[1] as FindSearchRequest).cursor).toBe('cursor-page-2')
  })

  test('5. list -> open item / detail preview -> return preserves filters, selection, focus, and scroll position + arrow key navigation', async () => {
    const user = userEvent.setup()
    mockMatchMedia(true) // narrow mobile viewport to test list <-> detail pane switch
    const onOpenItem = vi.fn()
    const onSaveReturnState = vi.fn()

    renderFindView({
      query: '苹果酸 pH 2.5',
      filters: DEFAULT_HARNESS_FIND_FILTERS,
      items: DEFAULT_HARNESS_FIND_ITEMS,
      onSearch: vi.fn(),
      onFilterChange: vi.fn(),
      onOpenItem,
      onSaveReturnState,
    })

    // Keyboard navigation across result cards (ArrowDown / End / Home)
    const firstCardBtn = within(
      document.querySelector('[data-result-id="rec-e018"]') as HTMLElement,
    ).getByRole('button', { name: /B 组电解实验/ })
    const secondCardBtn = within(
      document.querySelector('[data-result-id="ext-nmr-l18-fid"]') as HTMLElement,
    ).getByRole('button', { name: /L-18 核磁原始 FID/ })
    const lastCardBtn = within(
      document.querySelector('[data-result-id="img-page34-gel"]') as HTMLElement,
    ).getByRole('button', { name: /实验记录本第 34 页凝胶原图/ })

    firstCardBtn.focus()
    fireEvent.keyDown(firstCardBtn, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(secondCardBtn)
    fireEvent.keyDown(secondCardBtn, { key: 'End' })
    expect(document.activeElement).toBe(lastCardBtn)
    fireEvent.keyDown(lastCardBtn, { key: 'Home' })
    expect(document.activeElement).toBe(firstCardBtn)

    // Scroll results container, then open the 3rd item (unfiled raw snippet)
    const scrollContainer = screen.getByTestId('find-results-scroll')
    Object.defineProperty(scrollContainer, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 240,
    })
    fireEvent.scroll(scrollContainer)

    const thirdCardBtn = within(
      document.querySelector('[data-result-id="src-unfiled-malate-01"]') as HTMLElement,
    ).getByRole('button', { name: /未整理现场快记/ })
    await user.click(thirdCardBtn)

    expect(onOpenItem).toHaveBeenCalledTimes(1)
    const capturedState = onOpenItem.mock.calls[0]?.[1] as FindViewReturnState
    expect(capturedState.activeResultId).toBe('src-unfiled-malate-01')
    expect(capturedState.selectedId).toBe('src-unfiled-malate-01')
    expect(capturedState.scrollTop).toBe(240)
    expect(capturedState.query).toBe('苹果酸 pH 2.5')
    expect(deriveActiveFilterChips(capturedState.filters).map((c) => c.label)).toEqual([
      '底物 苹果酸',
      'pH 2.5',
    ])
    expect(onSaveReturnState).toHaveBeenCalledWith(capturedState)

    // Narrow preview pane is active; click "返回查找结果"
    const returnBtn = screen.getByTestId('find-return-to-list-btn')
    await user.click(returnBtn)

    // Filters preserved, selection highlighted, scrollTop restored, focus returned to 3rd card!
    expect(screen.getByRole('button', { name: '移除筛选条件：底物 苹果酸' })).toBeTruthy()
    expect(
      document.querySelector('[data-result-id="src-unfiled-malate-01"]')?.getAttribute('data-selected'),
    ).toBe('true')
    expect(screen.getByTestId('find-results-scroll').scrollTop).toBe(240)
    expect(document.activeElement).toBe(thirdCardBtn)
  })

  test('5b. remounting FindView with returnState restores query, filters, selected item, and scrollTop', () => {
    const saved: FindViewReturnState = {
      query: '苹果酸 pH 2.5',
      mode: 'literal',
      filters: { unfiledOnly: true },
      activeResultId: 'src-unfiled-malate-01',
      selectedId: 'src-unfiled-malate-01',
      scrollTop: 315,
    }

    renderFindView({
      query: saved.query,
      mode: saved.mode,
      filters: saved.filters,
      items: DEFAULT_HARNESS_FIND_ITEMS,
      returnState: saved,
      onSearch: vi.fn(),
    })

    expect(screen.getByTestId('find-view').getAttribute('data-find-mode')).toBe('literal')
    expect(
      document.querySelector('[data-result-id="src-unfiled-malate-01"]')?.getAttribute('data-selected'),
    ).toBe('true')
    expect(screen.getByTestId('find-results-scroll').scrollTop).toBe(315)
    expect(screen.getByRole('button', { name: '移除筛选条件：未整理原件' })).toBeTruthy()
  })

  test('6. stale async search rejection and synchronous findKey switch hard-reset prevent cross-account leakage', async () => {
    const user = userEvent.setup()
    const firstDeferred = createDeferred<void>()
    const secondDeferred = createDeferred<void>()

    let callIndex = 0
    const onSearch = vi.fn(() => {
      callIndex += 1
      return callIndex === 1 ? firstDeferred.promise : secondDeferred.promise
    })

    function Host() {
      const [findKey, setFindKey] = useState<string | number>('account-a')
      const [items, setItems] = useState<readonly FindResultItem[]>(DEFAULT_HARNESS_FIND_ITEMS)
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              setFindKey('account-b')
              setItems([])
            }}
          >
            切换账号B
          </button>
          <button type="button" onClick={() => setFindKey(-0)}>
            切换负零
          </button>
          <button type="button" onClick={() => setFindKey(0)}>
            切换正零
          </button>
          <button type="button" onClick={() => setFindKey(Number.NaN)}>
            切换NaN
          </button>
          <FindView
            findKey={findKey}
            query={findKey === 'account-a' ? '苹果酸' : ''}
            items={items}
            onSearch={onSearch}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <Host />
      </StrictMode>,
    )

    // Trigger search #1 on account-a (stays pending)
    await user.click(screen.getByRole('button', { name: '查找' }))
    expect(onSearch).toHaveBeenCalledTimes(1)

    // Switch account immediately before search #1 finishes
    await user.click(screen.getByRole('button', { name: '切换账号B' }))
    const input = screen.getByRole('searchbox') as HTMLInputElement
    expect(input.value).toBe('')
    expect(screen.queryByTestId('find-error-banner')).toBeNull()

    // Reject late search #1 from account-a with raw secret error -> MUST BE DISCARDED!
    await act(async () => {
      firstDeferred.reject(new Error('SESSION_EXPIRED'))
      await Promise.resolve()
    })
    expect(screen.queryByTestId('find-error-banner')).toBeNull()

    // Verify NaN / -0 / 0 identity transitions do not loop or leak
    await user.click(screen.getByRole('button', { name: '切换负零' }))
    await user.type(input, 'neg-zero-draft')
    await user.click(screen.getByRole('button', { name: '切换正零' }))
    expect(input.value).toBe('') // hard reset between -0 and 0!
    await user.click(screen.getByRole('button', { name: '切换NaN' }))
    expect(input.value).toBe('')

    // Verify stale search superseded by newer search within same account discards older error
    const thirdDeferred = createDeferred<void>()
    const fourthDeferred = createDeferred<void>()
    let subCall = 0
    const onSubSearch = vi.fn(() => {
      subCall += 1
      return subCall === 1 ? thirdDeferred.promise : fourthDeferred.promise
    })

    cleanup()
    renderFindView({
      findKey: 'same-account',
      query: 'first',
      items: [],
      onSearch: onSubSearch,
    })

    const sameInput = screen.getByRole('searchbox') as HTMLInputElement
    fireEvent(sameInput, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSubSearch).toHaveBeenCalledTimes(1)

    // Start newer search before first settles
    fireEvent.change(sameInput, { target: { value: 'second' } })
    fireEvent(sameInput, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSubSearch).toHaveBeenCalledTimes(2)

    await act(async () => {
      fourthDeferred.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      thirdDeferred.reject({ code: 'NETWORK_INTERRUPTED' })
      await Promise.resolve()
    })
    // Stale first rejection must NOT display an error banner after newer search succeeded!
    expect(screen.queryByTestId('find-error-banner')).toBeNull()
  })

  test('6b. stale async onLoadMore error is discarded after a newer search starts, and quick filter buttons + SaveStatus work', async () => {
    const user = userEvent.setup()
    const loadMoreDeferred = createDeferred<void>()
    const onLoadMore = vi.fn(() => loadMoreDeferred.promise)
    const onSearch = vi.fn()
    const onFilterChange = vi.fn()

    renderFindView({
      findKey: 'acct-loadmore',
      query: '苹果酸',
      filters: {},
      items: DEFAULT_HARNESS_FIND_ITEMS,
      nextCursor: 'cursor-2',
      saveState: { state: 'synced' },
      onLoadMore,
      onSearch,
      onFilterChange,
    })

    // SaveStatus rendered honestly via shared UI component
    expect(screen.getByText('已同步')).toBeTruthy()

    // Click load more -> stays pending
    await user.click(screen.getByTestId('find-load-more-btn'))
    expect(onLoadMore).toHaveBeenCalledTimes(1)

    // Launch a newer search before loadMore settles
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'E-018' } })
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSearch).toHaveBeenCalledTimes(1)

    // Reject stale loadMore -> MUST BE DISCARDED!
    await act(async () => {
      loadMoreDeferred.reject({ code: 'TEMPORARY_FAILURE' })
      await Promise.resolve()
    })
    expect(screen.queryByTestId('find-error-banner')).toBeNull()

    // Quick filter toggles
    await user.click(screen.getByRole('button', { name: '未整理原件' }))
    expect(onFilterChange).toHaveBeenCalledWith({ unfiledOnly: true }, 'smart')
    await user.click(screen.getByRole('button', { name: '无转写图片' }))
    expect(onFilterChange).toHaveBeenCalledWith({ untranscribedImagesOnly: true }, 'smart')
  })

  test('7. rejects forbidden Unicode (NUL / lone surrogate) preserving input, blocks raw error echoes, and blocks javascript:/http: thumbnails', async () => {
    const user = userEvent.setup()
    const onSearch = vi.fn()

    const unsafeItems: FindResultItem[] = [
      {
        kind: 'file',
        id: 'unsafe-js-thumb',
        label: '危险脚本缩略图测试项',
        filename: 'xss.png',
        matchKind: 'thumbnail_visual',
        availability: 'untranscribed_image',
        unTranscribed: true,
        thumbnailUrl: 'javascript:alert(document.cookie)',
      },
      {
        kind: 'file',
        id: 'unsafe-http-thumb',
        label: '外链追踪像素测试项',
        filename: 'pixel.png',
        matchKind: 'thumbnail_visual',
        availability: 'untranscribed_image',
        unTranscribed: true,
        thumbnailUrl: 'https://evil.tracker.example/beacon.png',
      },
    ]

    renderFindView({
      query: '',
      items: unsafeItems,
      error: new Error('Bearer eyJhbGciOiJIUzI1NiJ9 https://internal.host:5432/secret'),
      onSearch,
    })

    // Zero raw error/URL/token echo
    const banner = screen.getByTestId('find-error-banner')
    expect(banner.textContent).not.toContain('eyJhbGci')
    expect(banner.textContent).not.toContain('internal.host')
    expect(banner.textContent).not.toContain('Bearer')
    expect(banner.textContent).toContain('检索未能完成')

    // Zero unsafe <img> rendered for javascript: or https:// external tracking URLs
    expect(document.querySelectorAll('img')).toHaveLength(0)
    expect(screen.getAllByText('无安全缩略图')).toHaveLength(2)

    // Forbidden Unicode NUL rejected without mutating input; aria-invalid toggles false -> true -> false
    const input = screen.getByRole('searchbox') as HTMLInputElement
    expect(input.getAttribute('aria-invalid')).toBe('false')

    fireEvent.change(input, { target: { value: 'E-018\u0000bad' } })
    await user.click(screen.getByRole('button', { name: '查找' }))

    expect(onSearch).not.toHaveBeenCalled()
    expect(input.value).toBe('E-018\u0000bad') // preserved verbatim!
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const errorEl = screen.getByTestId('find-query-error')
    expect(input.getAttribute('aria-describedby')).toContain(errorEl.id)

    // Lone surrogate rejected too
    fireEvent.change(input, { target: { value: 'malate\uD800' } })
    expect(input.getAttribute('aria-invalid')).toBe('false') // cleared on edit
    await user.click(screen.getByRole('button', { name: '查找' }))
    expect(onSearch).not.toHaveBeenCalled()
    expect(input.value).toBe('malate\uD800')
    expect(input.getAttribute('aria-invalid')).toBe('true')

    // Fixing input clears error and succeeds
    fireEvent.change(input, { target: { value: 'E-018' } })
    expect(input.getAttribute('aria-invalid')).toBe('false')
    await user.click(screen.getByRole('button', { name: '查找' }))
    expect(onSearch).toHaveBeenCalledTimes(1)
  })

  test('7b. offline banner and honest empty state with recovery actions', async () => {
    const user = userEvent.setup()
    const onOpenNewRecord = vi.fn()
    const onFilterChange = vi.fn()

    renderFindView({
      query: '不存在的样品XYZ',
      filters: { unfiledOnly: true },
      items: [],
      offline: true,
      onSearch: vi.fn(),
      onFilterChange,
      onOpenNewRecord,
    })

    expect(screen.getByText(/当前处于离线状态/)).toBeTruthy()
    expect(
      screen.getByText('未找到匹配记录，可移除筛选条件或改用文件名/原话重试。'),
    ).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '新建实验或快记' }))
    expect(onOpenNewRecord).toHaveBeenCalledTimes(1)
  })

  test('8. StrictMode harness smoke test: AC08 search, filter removal, pagination, detail->back restoration, and findKey switch', async () => {
    const user = userEvent.setup()
    const container = document.createElement('div')
    document.body.appendChild(container)

    let harness!: ReturnType<typeof mountFindViewHarness>
    await act(async () => {
      harness = mountFindViewHarness(container, {
        simulateDetailNavigation: true,
      })
    })

    try {
      await waitFor(() => {
        expect(within(container).getByTestId('find-view')).toBeTruthy()
      })

      // Initial AC08 dataset rendered: E-018, NMR_L18/1/fid, unfiled raw text, page34-gel.png
      expect(within(container).getByText('E-018')).toBeTruthy()
      expect(within(container).getByText(/文件：page34-gel\.png/)).toBeTruthy()
      expect(within(container).getByText(/文件：NMR_L18\/1\/fid/)).toBeTruthy()

      // Load page 2 via cursor
      await user.click(within(container).getByTestId('find-load-more-btn'))
      await waitFor(() => {
        expect(within(container).getByText('E-017')).toBeTruthy()
      })
      expect(harness.log.loadMores).toHaveLength(1)

      // Open an item -> simulated detail screen -> click "返回查找" restores returnState!
      const scrollEl = within(container).getByTestId('find-results-scroll')
      Object.defineProperty(scrollEl, 'scrollTop', {
        configurable: true,
        writable: true,
        value: 180,
      })
      fireEvent.scroll(scrollEl)

      const unfiledBtn = within(
        container.querySelector('[data-result-id="src-unfiled-malate-01"]') as HTMLElement,
      ).getByRole('button', { name: /未整理原文命中/ })
      await user.click(unfiledBtn)

      await waitFor(() => {
        expect(within(container).getByTestId('harness-detail-screen')).toBeTruthy()
      })

      await user.click(within(container).getByTestId('harness-back-to-find'))
      await waitFor(() => {
        expect(within(container).getByTestId('find-view')).toBeTruthy()
      })
      expect(
        container
          .querySelector('[data-result-id="src-unfiled-malate-01"]')
          ?.getAttribute('data-selected'),
      ).toBe('true')
      expect(within(container).getByTestId('find-results-scroll').scrollTop).toBe(180)
      expect(
        within(container).getByRole('button', { name: '移除筛选条件：底物 苹果酸' }),
      ).toBeTruthy()

      // Switch findKey cleanly
      await act(async () => {
        harness.setState({
          findKey: 'account-b-space',
          query: '',
          filters: {},
          items: [],
          distinctRunCount: 0,
          nextCursor: null,
          returnState: null,
        })
      })
      await waitFor(() => {
        expect(within(container).getByTestId('find-empty-state')).toBeTruthy()
      })
      expect(within(container).queryByText('E-018')).toBeNull()
    } finally {
      await act(async () => {
        harness.unmount()
      })
      container.remove()
    }
  })

  test('9. superseding an in-flight async search with sync return or sync throw never deadlocks pendingSearch, and Clear button disables while searching', async () => {
    const firstAsync = createDeferred<void>()
    const thirdAsync = createDeferred<void>()
    let callNum = 0
    const onSearch = vi.fn(() => {
      callNum += 1
      if (callNum === 1) return firstAsync.promise
      if (callNum === 2) return undefined // synchronous non-Promise return
      if (callNum === 3) return thirdAsync.promise
      throw { code: 'TEMPORARY_FAILURE' } // synchronous throw
    })

    renderFindView({
      findKey: 'deadlock-guard',
      query: '苹果酸',
      items: DEFAULT_HARNESS_FIND_ITEMS,
      onSearch,
    })

    const input = screen.getByRole('searchbox') as HTMLInputElement
    const submitBtn = screen.getByRole('button', { name: '查找' }) as HTMLButtonElement
    const clearBtn = screen.getByRole('button', { name: '清空搜索词' }) as HTMLButtonElement

    // 1) Start async search #1 -> submit & clear buttons become disabled
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSearch).toHaveBeenCalledTimes(1)
    expect(submitBtn.disabled).toBe(true)
    expect(clearBtn.disabled).toBe(true)

    // 2) Supersede async search #1 with synchronous non-Promise search #2
    fireEvent.change(input, { target: { value: 'E-018' } })
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSearch).toHaveBeenCalledTimes(2)
    expect(submitBtn.disabled).toBe(false)
    expect(clearBtn.disabled).toBe(false)

    // Late settlement of superseded search #1 must not corrupt state
    await act(async () => {
      firstAsync.resolve()
      await Promise.resolve()
    })
    expect(submitBtn.disabled).toBe(false)
    expect(clearBtn.disabled).toBe(false)

    // 3) Start async search #3 -> busy again
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSearch).toHaveBeenCalledTimes(3)
    expect(submitBtn.disabled).toBe(true)
    expect(clearBtn.disabled).toBe(true)

    // 4) Supersede async search #3 with synchronous throw in search #4
    fireEvent.change(input, { target: { value: 'L-18' } })
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSearch).toHaveBeenCalledTimes(4)
    expect(submitBtn.disabled).toBe(false)
    expect(clearBtn.disabled).toBe(false)
    expect(screen.getByTestId('find-error-banner').textContent).toContain('检索服务暂时不可用')

    await act(async () => {
      thirdAsync.resolve()
      await Promise.resolve()
    })
    expect(submitBtn.disabled).toBe(false)

    // 5) Superseding an in-flight async onFilterChange with sync return & sync throw in executeSearch also never deadlocks
    cleanup()
    const filterAsync1 = createDeferred<void>()
    const filterAsync2 = createDeferred<void>()
    let filterCall = 0
    const onFilterChange = vi.fn(() => {
      filterCall += 1
      return filterCall === 1 ? filterAsync1.promise : filterAsync2.promise
    })
    let searchAfterFilterCall = 0
    const onSearchAfterFilter = vi.fn(() => {
      searchAfterFilterCall += 1
      if (searchAfterFilterCall === 1) return undefined
      throw { code: 'RATE_LIMITED' }
    })

    const user = userEvent.setup()
    renderFindView({
      findKey: 'filter-deadlock-guard',
      query: '苹果酸',
      items: DEFAULT_HARNESS_FIND_ITEMS,
      onFilterChange,
      onSearch: onSearchAfterFilter,
    })

    const input2 = screen.getByRole('searchbox') as HTMLInputElement
    const submitBtn2 = screen.getByRole('button', { name: '查找' }) as HTMLButtonElement
    const clearBtn2 = screen.getByRole('button', { name: '清空搜索词' }) as HTMLButtonElement

    await user.click(screen.getByRole('button', { name: '未整理原件' }))
    expect(onFilterChange).toHaveBeenCalledTimes(1)
    expect(submitBtn2.disabled).toBe(true)
    expect(clearBtn2.disabled).toBe(true)

    // Supersede async onFilterChange #1 with sync onSearch
    fireEvent(input2, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(submitBtn2.disabled).toBe(false)
    expect(clearBtn2.disabled).toBe(false)

    await user.click(screen.getByRole('button', { name: '无转写图片' }))
    expect(onFilterChange).toHaveBeenCalledTimes(2)
    expect(submitBtn2.disabled).toBe(true)

    // Supersede async onFilterChange #2 with throwing onSearch
    fireEvent(input2, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(submitBtn2.disabled).toBe(false)
    expect(clearBtn2.disabled).toBe(false)
    expect(screen.getByTestId('find-error-banner').textContent).toContain('过于频繁')

    await act(async () => {
      filterAsync1.resolve()
      filterAsync2.resolve()
      await Promise.resolve()
    })
    expect(submitBtn2.disabled).toBe(false)
  })

  test('10. cross-findKey late filter-search completion never leaks stale filter announcement into Scope B, and rejected filter-search never announces success', async () => {
    const user = userEvent.setup()
    const scopeADeferred = createDeferred<void>()
    const rejectDeferred = createDeferred<void>()
    let modeRun = 0
    const onSearch = vi.fn(() => {
      modeRun += 1
      return modeRun === 1 ? scopeADeferred.promise : rejectDeferred.promise
    })

    function ScopeHost() {
      const [findKey, setFindKey] = useState('scope-a')
      const [items, setItems] = useState<readonly FindResultItem[]>(DEFAULT_HARNESS_FIND_ITEMS)
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              setFindKey('scope-b')
              setItems([])
            }}
          >
            切到范围B
          </button>
          <FindView
            findKey={findKey}
            query={findKey === 'scope-a' ? '苹果酸' : ''}
            items={items}
            onSearch={onSearch}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <ScopeHost />
      </StrictMode>,
    )

    // Trigger filter change (via onSearch fallback, no onFilterChange) on Scope A
    await user.click(screen.getByRole('button', { name: '未整理原件' }))
    expect(onSearch).toHaveBeenCalledTimes(1)

    // Immediately switch to Scope B before Scope A's search finishes
    await user.click(screen.getByRole('button', { name: '切到范围B' }))
    expect(screen.getByTestId('find-live-region').textContent).not.toContain('已启用筛选：未整理原件')

    // Resolve Scope A's late promise -> MUST NOT leak Scope A's announcement into Scope B!
    await act(async () => {
      scopeADeferred.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('find-live-region').textContent).not.toContain('已启用筛选：未整理原件')

    // Trigger filter search on Scope B that rejects -> MUST NOT fire success announcement!
    await user.click(screen.getByRole('button', { name: '无转写图片' }))
    expect(onSearch).toHaveBeenCalledTimes(2)
    await act(async () => {
      rejectDeferred.reject({ code: 'NETWORK_INTERRUPTED' })
      await Promise.resolve()
    })
    expect(screen.getByTestId('find-error-banner').textContent).toContain('网络连接中断')
    expect(screen.getByTestId('find-live-region').textContent).not.toContain('已启用筛选：无转写图片')
  })

  test('11. lightbox fallback focus skips hidden mobile resultsColumn buttons and never strands on document.body', async () => {
    const user = userEvent.setup()
    mockMatchMedia(true)

    function MobileLightboxHost() {
      const [items, setItems] = useState<readonly FindResultItem[]>([
        DEFAULT_HARNESS_FIND_ITEMS[3]!, // img-page34-gel (untranscribed image)
      ])
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              setItems([
                {
                  kind: 'experiment',
                  id: 'img-page34-gel',
                  label: '已转写为正式实验的记录',
                  matchKind: 'title',
                  availability: 'managed',
                },
              ])
            }
          >
            移除原图操作按钮
          </button>
          <FindView
            findKey="mobile-lightbox"
            query="page34-gel.png"
            items={items}
            onSearch={vi.fn()}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <MobileLightboxHost />
      </StrictMode>,
    )

    // 1) Open image card to enter mobile detail pane (resultsColumn is now hidden!)
    const cardBtn = within(
      document.querySelector('[data-result-id="img-page34-gel"]') as HTMLElement,
    ).getByRole('button', { name: /实验记录本第 34 页凝胶原图/ })
    await user.click(cardBtn)

    const resultsCol = screen.getByTestId('find-results-column')
    const detailPane = screen.getByTestId('find-detail-preview')
    expect(resultsCol.hasAttribute('hidden')).toBe(true)
    expect(detailPane.hasAttribute('hidden')).toBe(false)

    // 2) Open lightbox from detail pane's "查看原图" button
    const detailInspectBtn = within(detailPane).getByRole('button', { name: '查看原图' })
    await user.click(detailInspectBtn)
    expect(screen.getByRole('button', { name: '关闭预览' })).toBeTruthy()

    // 3) Detach the original trigger button while lightbox is open
    await user.click(screen.getByRole('button', { name: '移除原图操作按钮' }))

    // 4) Close lightbox via Escape -> trigger is gone & resultsColumn is hidden -> focus MUST land on detail heading (not hidden resultsColumn button or body!)
    await user.keyboard('{Escape}')
    const detailHeading = within(detailPane).getByRole('heading', { level: 2 })
    expect(document.activeElement).toBe(detailHeading)
    expect(document.activeElement).not.toBe(cardBtn)
    expect(document.activeElement).not.toBe(document.body)

    // 5) Test connected selectedResultBtn inside CSS display:none / visibility:hidden resultsColumn -> fallback MUST skip it and land on searchbox
    cleanup()
    mockMatchMedia(false)
    renderFindView({
      findKey: 'css-hidden-fallback',
      query: 'page34-gel.png',
      items: [DEFAULT_HARNESS_FIND_ITEMS[3]!],
      onSearch: vi.fn(),
    })

    const connectedCardBtn = within(
      document.querySelector('[data-result-id="img-page34-gel"]') as HTMLElement,
    ).getByRole('button', { name: /实验记录本第 34 页凝胶原图/ })
    const inspectBtn = screen.getByRole('button', { name: '查看原图：page34-gel.png' })
    await user.click(inspectBtn)
    expect(screen.getByRole('button', { name: '关闭预览' })).toBeTruthy()

    // Keep item & selectedResultBtn connected in DOM, hide resultsColumn with display: none
    const desktopResultsCol = screen.getByTestId('find-results-column')
    desktopResultsCol.style.display = 'none'
    await user.keyboard('{Escape}')

    expect(connectedCardBtn.isConnected).toBe(true)
    expect(document.activeElement).toBe(screen.getByRole('searchbox'))
    expect(document.activeElement).not.toBe(connectedCardBtn)
    expect(document.activeElement).not.toBe(document.body)

    // Repeat with visibility: hidden on resultsColumn
    desktopResultsCol.style.display = ''
    await user.click(inspectBtn)
    expect(screen.getByRole('button', { name: '关闭预览' })).toBeTruthy()
    desktopResultsCol.style.visibility = 'hidden'
    await user.keyboard('{Escape}')

    expect(document.activeElement).toBe(screen.getByRole('searchbox'))
    expect(document.activeElement).not.toBe(connectedCardBtn)
    expect(document.activeElement).not.toBe(document.body)
  })

  test('12. same-findKey returnState syncs draftQuery, scroll restores after async loading finishes, and detail pane guards forbidden Unicode in matchReason', async () => {
    const user = userEvent.setup()

    // (a) Same-findKey returnState update syncs draftQuery + restores scrollTop after async loading completes
    function ReturnRestoreHost() {
      const [loading, setLoading] = useState(true)
      const [items, setItems] = useState<readonly FindResultItem[]>([])
      const [returnState, setReturnState] = useState<FindViewReturnState | null>(null)
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              setReturnState({
                query: '恢复后的关键词 E-018',
                mode: 'literal',
                filters: {},
                activeResultId: null,
                scrollTop: 275,
              })
            }
          >
            应用返回态
          </button>
          <button
            type="button"
            onClick={() => {
              setLoading(false)
              setItems(DEFAULT_HARNESS_FIND_ITEMS)
            }}
          >
            加载完成
          </button>
          <FindView
            findKey="same-scope-restore"
            query="初始词"
            loading={loading}
            items={items}
            returnState={returnState}
            onSearch={vi.fn()}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <ReturnRestoreHost />
      </StrictMode>,
    )

    // Apply returnState while still loading (resultsScrollRef is null!)
    await user.click(screen.getByRole('button', { name: '应用返回态' }))
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('恢复后的关键词 E-018')

    // Finish loading -> resultsScrollRef mounts -> scrollTop MUST restore to 275!
    await user.click(screen.getByRole('button', { name: '加载完成' }))
    expect(screen.getByTestId('find-results-scroll').scrollTop).toBe(275)

    // (b) Forbidden Unicode in selectedItem.matchReason is suppressed in BOTH result cards AND detail pane
    cleanup()
    renderFindView({
      findKey: 'unicode-match-reason',
      query: 'E-018',
      selectedId: 'bad-reason-item',
      items: [
        {
          kind: 'experiment',
          id: 'bad-reason-item',
          code: 'E-999',
          label: '异常命中说明测试项',
          matchKind: 'exact_code',
          matchReason: '危险说明\u0000截断',
        },
      ],
      onSearch: vi.fn(),
    })

    expect(screen.queryByText(/命中依据：/)).toBeNull()
  })

  test('13. stale search resolution in same scope and A -> B -> A revisit discards late completions and rejections', async () => {
    const user = userEvent.setup()
    const firstVisitA = createDeferred<void>()
    const firstSearchSameScope = createDeferred<void>()
    const secondSearchSameScope = createDeferred<void>()

    let callCount = 0
    const onSearch = vi.fn(() => {
      callCount += 1
      if (callCount === 1) return firstVisitA.promise
      if (callCount === 2) return firstSearchSameScope.promise
      return secondSearchSameScope.promise
    })

    function RevisitHost() {
      const [findKey, setFindKey] = useState('account-a')
      const [queryText, setQueryText] = useState('苹果酸')
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              setFindKey('account-b')
              setQueryText('')
            }}
          >
            to-b
          </button>
          <button
            type="button"
            onClick={() => {
              setFindKey('account-a')
              setQueryText('E-018')
            }}
          >
            back-to-a
          </button>
          <FindView
            findKey={findKey}
            query={queryText}
            items={DEFAULT_HARNESS_FIND_ITEMS}
            onSearch={onSearch}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <RevisitHost />
      </StrictMode>,
    )

    // 1) Start pending search on account-a, switch A -> B -> A, then reject original A promise -> MUST be ignored!
    await user.click(screen.getByRole('button', { name: '查找' }))
    expect(onSearch).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'to-b' }))
    await user.click(screen.getByRole('button', { name: 'back-to-a' }))

    await act(async () => {
      firstVisitA.reject({ code: 'SESSION_EXPIRED' })
      await Promise.resolve()
    })
    expect(screen.queryByTestId('find-error-banner')).toBeNull()

    // 2) Same scope: search #2 (pending) superseded by search #3 (resolves) -> late search #2 resolve MUST NOT re-lock or overwrite state
    const input = screen.getByRole('searchbox') as HTMLInputElement
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSearch).toHaveBeenCalledTimes(2)
    expect((screen.getByRole('button', { name: '查找中…' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(input, { target: { value: 'L-18' } })
    fireEvent(input, createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 13 }))
    expect(onSearch).toHaveBeenCalledTimes(3)

    await act(async () => {
      secondSearchSameScope.resolve()
      await Promise.resolve()
    })
    expect((screen.getByRole('button', { name: '查找' }) as HTMLButtonElement).disabled).toBe(false)

    // Late resolution of superseded search #2 leaves UI clean and ready
    await act(async () => {
      firstSearchSameScope.resolve()
      await Promise.resolve()
    })
    expect((screen.getByRole('button', { name: '查找' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByTestId('find-error-banner')).toBeNull()
  })

  test('14. P2-1 regression: async filter-chip removal waits until busy state clears and restores focus to remaining chip instead of document.body', async () => {
    const user = userEvent.setup()
    const deferred = createDeferred<void>()

    function AsyncChipHost() {
      const [filters, setFilters] = useState<FindFilters>(DEFAULT_HARNESS_FIND_FILTERS)
      return (
        <FindView
          findKey="async-chip-focus"
          query="苹果酸 pH 2.5"
          filters={filters}
          items={DEFAULT_HARNESS_FIND_ITEMS}
          onFilterChange={async (nextFilters) => {
            await deferred.promise
            setFilters(nextFilters)
          }}
        />
      )
    }

    render(
      <StrictMode>
        <AsyncChipHost />
      </StrictMode>,
    )

    const substrateChipBtn = screen.getByRole('button', { name: '移除筛选条件：底物 苹果酸' })
    const phChipBtn = screen.getByRole('button', { name: '移除筛选条件：pH 2.5' })

    await user.click(substrateChipBtn)
    expect((phChipBtn as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      deferred.resolve()
      await Promise.resolve()
    })

    const remainingPhBtn = screen.getByRole('button', { name: '移除筛选条件：pH 2.5' })
    expect((remainingPhBtn as HTMLButtonElement).disabled).toBe(false)
    expect(document.activeElement).toBe(remainingPhBtn)
    expect(document.activeElement).not.toBe(document.body)
  })
})
