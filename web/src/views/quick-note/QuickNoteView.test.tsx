// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { SaveState } from '../../../../contracts/core.ts'
import {
  ALLOWED_QUICK_NOTE_ERROR_CODES,
  MAX_QUICK_NOTE_TITLE_LENGTH,
  QUICK_NOTE_FALLBACK_ERROR_MESSAGE,
  QuickNoteView,
  SCIENTIFIC_SYMBOLS,
  computeKeyboardInset,
  countCodePoints,
  countTextLines,
  extractSafeQuickNoteErrorCode,
  findForbiddenUnicode,
  hasUnpersistedQuickNoteContent,
  insertTextAtDomSelection,
  insertTextAtSelection,
  isImeProtectedKeyEvent,
  mapDomOffsetToRawOffset,
  mapQuickNoteError,
  mapRawOffsetToDomOffset,
  normalizePastedText,
  sanitizeQuickNoteSaveState,
  validateQuickNote,
  type QuickNoteSubmission,
  type QuickNoteValue,
  type QuickNoteViewProps,
} from './index.ts'
import { mountQuickNoteHarness } from './harness.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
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

function dispatchTimedEvent(target: Element | Node | Window | Document, event: Event, timeStamp: number) {
  Object.defineProperty(event, 'timeStamp', {
    configurable: true,
    value: timeStamp,
  })
  fireEvent(target, event)
}

function createKeyDownWithProps(init: {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  isComposing?: boolean
  keyCode?: number
}): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key: init.key,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    isComposing: init.isComposing ?? false,
    bubbles: true,
    cancelable: true,
  })
  if (init.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', {
      configurable: true,
      value: init.keyCode,
    })
  }
  return ev
}

type ControlledProps = Omit<QuickNoteViewProps, 'value' | 'onChange' | 'saveState'> & {
  initialValue?: QuickNoteValue
  saveState?: SaveState
  onChangeSpy?: (next: QuickNoteValue) => void
}

function renderControlledQuickNote(options: ControlledProps = {}) {
  const user = userEvent.setup()
  const onChangeSpy = vi.fn<(next: QuickNoteValue) => void>(options.onChangeSpy)
  const onSubmitSpy =
    options.onSubmit === undefined
      ? vi.fn<(submission: QuickNoteSubmission) => Promise<void> | void>()
      : options.onSubmit
  const onCancelSpy =
    options.onCancel === undefined
      ? vi.fn<(current: QuickNoteValue) => void>()
      : options.onCancel
  const onDiscardSpy =
    options.onDiscard === undefined
      ? vi.fn<(current: QuickNoteValue) => void>()
      : options.onDiscard

  let latestValue: QuickNoteValue = options.initialValue ?? { text: '' }

  function Host(hostProps: {
    saveState: SaveState
    draftKey?: string | number | undefined
    dirtySinceSaved?: boolean | undefined
    hasOtherContent?: boolean | undefined
    offline?: boolean | undefined
    disabled?: boolean | undefined
    omitOnSubmit?: boolean | undefined
    valueOverride?: QuickNoteValue | undefined
    onChangeOverride?: ((next: QuickNoteValue) => void) | undefined
    enableBeforeUnloadGuard?: boolean | undefined
  }) {
    const [val, setVal] = useState<QuickNoteValue>(latestValue)
    const activeVal = hostProps.valueOverride ?? val

    return (
      <StrictMode>
        <QuickNoteView
          value={activeVal}
          onChange={
            hostProps.onChangeOverride ??
            ((next) => {
              latestValue = next
              setVal(next)
              onChangeSpy(next)
            })
          }
          saveState={hostProps.saveState}
          saveDetail={options.saveDetail}
          draftKey={hostProps.draftKey}
          hasOtherContent={hostProps.hasOtherContent ?? options.hasOtherContent}
          dirtySinceSaved={hostProps.dirtySinceSaved ?? options.dirtySinceSaved}
          offline={hostProps.offline ?? options.offline}
          disabled={hostProps.disabled ?? options.disabled}
          heading={options.heading}
          submitLabel={options.submitLabel}
          showTitleByDefault={options.showTitleByDefault}
          onSubmit={hostProps.omitOnSubmit ? undefined : onSubmitSpy}
          onCancel={onCancelSpy}
          onDiscard={onDiscardSpy}
          onRetry={options.onRetry}
          onInspectConflict={options.onInspectConflict}
          onPasteImageFiles={options.onPasteImageFiles}
          enableBeforeUnloadGuard={
            hostProps.enableBeforeUnloadGuard ?? options.enableBeforeUnloadGuard
          }
        />
      </StrictMode>
    )
  }

  const initialSaveState: SaveState = options.saveState ?? { state: 'unsaved' }
  const utils = render(
    <Host
      saveState={initialSaveState}
      draftKey={options.draftKey}
      dirtySinceSaved={options.dirtySinceSaved}
      hasOtherContent={options.hasOtherContent}
      offline={options.offline}
      disabled={options.disabled}
      enableBeforeUnloadGuard={options.enableBeforeUnloadGuard}
    />,
  )

  return {
    ...utils,
    user,
    Host,
    onChangeSpy,
    onSubmitSpy,
    onCancelSpy,
    onDiscardSpy,
    getLatestValue: () => latestValue,
  }
}

describe('quick-note-state pure helpers', () => {
  test('countCodePoints, countTextLines, and findForbiddenUnicode handle emoji, symbols, NUL, and surrogates', () => {
    expect(countCodePoints('')).toBe(0)
    expect(countCodePoints('−1.40 V pH 2.5 🧪')).toBe(16)
    expect(countCodePoints('🧪'.repeat(255))).toBe(255)
    expect(countTextLines('')).toBe(0)
    expect(countTextLines('第一行')).toBe(1)
    expect(countTextLines('第一行\n第二行\n')).toBe(3)

    expect(findForbiddenUnicode('中文 −1.40 V ±0.02 ℃ 50 μL 90° → 🧪')).toBeNull()
    expect(findForbiddenUnicode('abc\u0000def')).toBe('nul')
    expect(findForbiddenUnicode('abc\uD800def')).toBe('lone_surrogate')
    expect(findForbiddenUnicode('abc\uDC00def')).toBe('lone_surrogate')
    expect(findForbiddenUnicode('trailing\uDBFF')).toBe('lone_surrogate')
    expect(findForbiddenUnicode('\uDC00\uD800')).toBe('lone_surrogate')
  })

  test('validateQuickNote preserves exact text/title, omits blank title, checks 255 code points, and rejects forbidden Unicode', () => {
    const preserved = validateQuickNote({
      text: '  首行 −1.40 V\n第二行 pH 2.5 🧪  ',
      title: '  CV 曲线首圈  ',
    })
    expect(preserved.ok).toBe(true)
    if (preserved.ok) {
      expect(preserved.submission).toEqual({
        text: '  首行 −1.40 V\n第二行 pH 2.5 🧪  ',
        title: '  CV 曲线首圈  ',
      })
    }

    const blankTitle = validateQuickNote({ text: '有效记录', title: '   \t  ' })
    expect(blankTitle.ok).toBe(true)
    if (blankTitle.ok) {
      expect(blankTitle.submission).toEqual({ text: '有效记录' })
      expect('title' in blankTitle.submission).toBe(false)
    }

    const emptyRejected = validateQuickNote({ text: '  \n\t  ' })
    expect(emptyRejected.ok).toBe(false)
    if (!emptyRejected.ok) {
      expect(emptyRejected.error.field).toBe('text')
      expect(emptyRejected.error.code).toBe('EMPTY_TEXT')
    }

    const emptyAllowedWithOther = validateQuickNote({ text: '   ' }, { allowEmptyText: true })
    expect(emptyAllowedWithOther.ok).toBe(true)
    if (emptyAllowedWithOther.ok) {
      expect(emptyAllowedWithOther.submission.text).toBe('   ')
    }

    const exact255Emoji = validateQuickNote({
      text: 'ok',
      title: '🧪'.repeat(MAX_QUICK_NOTE_TITLE_LENGTH),
    })
    expect(exact255Emoji.ok).toBe(true)

    const tooLongTitle = validateQuickNote({
      text: 'ok',
      title: '🧪'.repeat(MAX_QUICK_NOTE_TITLE_LENGTH + 1),
    })
    expect(tooLongTitle.ok).toBe(false)
    if (!tooLongTitle.ok) {
      expect(tooLongTitle.error.field).toBe('title')
      expect(tooLongTitle.error.code).toBe('TITLE_TOO_LONG')
    }

    const nulText = validateQuickNote({ text: 'ok\u0000' })
    expect(nulText.ok).toBe(false)
    if (!nulText.ok) expect(nulText.error.code).toBe('FORBIDDEN_NUL')

    const surrogateTitle = validateQuickNote({ text: 'ok', title: 'bad\uD800' })
    expect(surrogateTitle.ok).toBe(false)
    if (!surrogateTitle.ok) {
      expect(surrogateTitle.error.field).toBe('title')
      expect(surrogateTitle.error.code).toBe('FORBIDDEN_SURROGATE')
    }
  })

  test('isImeProtectedKeyEvent covers isComposing, keyCode 229, and Safari <50ms timeStamp window', () => {
    expect(isImeProtectedKeyEvent({ key: 'Enter', isComposing: true, keyCode: 13 }, null)).toBe(true)
    expect(isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 229 }, null)).toBe(true)
    expect(isImeProtectedKeyEvent({ key: 'Process', isComposing: false, keyCode: 13 }, null)).toBe(true)
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 1049 }, 1000),
    ).toBe(true)
    // Safari inverted event delivery order (keydown timestamp slightly earlier than compositionend)
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 995 }, 1000),
    ).toBe(true)
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 1050 }, 1000),
    ).toBe(false)
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 1200 }, null),
    ).toBe(false)
  })

  test('normalizePastedText and insertTextAtSelection handle CRLF/CR, caret clamping, and surrogate pairs', () => {
    const pasted = normalizePastedText('电位: −1.40 V\r\n温度: 25 ± 0.5 ℃\r体积:\t50 μL 🧪')
    expect(pasted).toEqual({
      text: '电位: −1.40 V\n温度: 25 ± 0.5 ℃\n体积:\t50 μL 🧪',
      lineCount: 3,
      hasForbiddenUnicode: false,
    })

    expect(normalizePastedText('bad\u0000').hasForbiddenUnicode).toBe(true)

    expect(insertTextAtSelection('pH 7.0', 3, 3, '±')).toEqual({
      nextText: 'pH ±7.0',
      nextCaret: 4,
    })
    expect(insertTextAtSelection('100 uL', 4, 6, 'μL')).toEqual({
      nextText: '100 μL',
      nextCaret: 6,
    })
    // Out-of-bounds & reversed indices
    expect(insertTextAtSelection('abc', 99, -3, '℃')).toEqual({
      nextText: '℃',
      nextCaret: 1,
    })
    // Surrogate pair boundary protection: never split 🧪 into lone surrogates
    const splitCollapsed = insertTextAtSelection('🧪a', 1, 1, '℃')
    expect(findForbiddenUnicode(splitCollapsed.nextText)).toBeNull()
    expect(splitCollapsed).toEqual({ nextText: '🧪℃a', nextCaret: 3 })

    const splitRange = insertTextAtSelection('🧪a', 1, 3, '℃')
    expect(findForbiddenUnicode(splitRange.nextText)).toBeNull()
    expect(splitRange).toEqual({ nextText: '℃', nextCaret: 1 })
  })

  test('computeKeyboardInset and hasUnpersistedQuickNoteContent follow exact boundaries', () => {
    expect(computeKeyboardInset(null, 844)).toBe(0)
    expect(computeKeyboardInset(undefined, 844)).toBe(0)
    expect(computeKeyboardInset({ height: 524, offsetTop: 0 }, 844)).toBe(320)
    expect(computeKeyboardInset({ height: 524, offsetTop: 20 }, 844)).toBe(300)
    expect(computeKeyboardInset({ height: 900, offsetTop: 0 }, 844)).toBe(0)
    expect(computeKeyboardInset({ height: 20, offsetTop: 0 }, 844)).toBe(724)
    expect(computeKeyboardInset({ height: 20, offsetTop: 0 }, 100)).toBe(0)

    expect(hasUnpersistedQuickNoteContent({ text: '' }, { state: 'unsaved' })).toBe(false)
    expect(hasUnpersistedQuickNoteContent({ text: 'a' }, { state: 'unsaved' })).toBe(true)
    expect(hasUnpersistedQuickNoteContent({ text: '', title: 't' }, { state: 'unsaved' })).toBe(true)
    expect(hasUnpersistedQuickNoteContent({ text: 'a' }, { state: 'local' })).toBe(false)
    expect(hasUnpersistedQuickNoteContent({ text: 'a' }, { state: 'local' }, true)).toBe(true)
    expect(
      hasUnpersistedQuickNoteContent(
        { text: 'a' },
        { state: 'failed', code: 'STORAGE_FULL', localCopy: false },
      ),
    ).toBe(true)
    expect(
      hasUnpersistedQuickNoteContent(
        { text: 'a' },
        { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true },
      ),
    ).toBe(false)
    expect(hasUnpersistedQuickNoteContent({ text: 'a' }, { state: 'synced' })).toBe(false)

    // Object options: empty text/title with hasOtherContent or dirtySinceSaved
    expect(
      hasUnpersistedQuickNoteContent(
        { text: '', title: '' },
        { state: 'unsaved' },
        { hasOtherContent: true },
      ),
    ).toBe(true)
    expect(
      hasUnpersistedQuickNoteContent(
        { text: '', title: '' },
        { state: 'failed', code: 'STORAGE_FULL', localCopy: false },
        { hasOtherContent: true },
      ),
    ).toBe(true)
    expect(
      hasUnpersistedQuickNoteContent(
        { text: '', title: '' },
        { state: 'local' },
        { dirtySinceSaved: true },
      ),
    ).toBe(true)
    expect(
      hasUnpersistedQuickNoteContent(
        { text: '', title: '' },
        { state: 'local' },
        true,
      ),
    ).toBe(true)
    expect(
      hasUnpersistedQuickNoteContent(
        { text: '', title: '' },
        { state: 'unsaved' },
        { hasOtherContent: false, dirtySinceSaved: false },
      ),
    ).toBe(false)
    expect(
      hasUnpersistedQuickNoteContent(
        { text: '', title: '' },
        { state: 'local' },
        { hasOtherContent: true, dirtySinceSaved: false },
      ),
    ).toBe(false)
    expect(
      hasUnpersistedQuickNoteContent(
        { text: '', title: '' },
        { state: 'synced' },
        { hasOtherContent: true, dirtySinceSaved: false },
      ),
    ).toBe(false)
  })

  test('mapDomOffsetToRawOffset, mapRawOffsetToDomOffset, and insertTextAtDomSelection align CRLF/CR and surrogate pairs', () => {
    const crlf = '甲\r\n乙'
    expect(mapDomOffsetToRawOffset(crlf, -2)).toBe(0)
    expect(mapDomOffsetToRawOffset(crlf, 0)).toBe(0)
    expect(mapDomOffsetToRawOffset(crlf, 1)).toBe(1)
    expect(mapDomOffsetToRawOffset(crlf, 2)).toBe(3)
    expect(mapDomOffsetToRawOffset(crlf, 3)).toBe(4)
    expect(mapDomOffsetToRawOffset(crlf, 99)).toBe(4)

    expect(mapRawOffsetToDomOffset(crlf, -2)).toBe(0)
    expect(mapRawOffsetToDomOffset(crlf, 0)).toBe(0)
    expect(mapRawOffsetToDomOffset(crlf, 1)).toBe(1)
    expect(mapRawOffsetToDomOffset(crlf, 3)).toBe(2)
    expect(mapRawOffsetToDomOffset(crlf, 4)).toBe(3)
    expect(mapRawOffsetToDomOffset(crlf, 99)).toBe(3)

    // Standalone CR maps 1:1 with DOM LF
    expect(mapDomOffsetToRawOffset('甲\r乙', 2)).toBe(2)
    expect(mapRawOffsetToDomOffset('甲\r乙', 2)).toBe(2)

    // Select all [0, 3] on '甲\r\n乙' and paste '丙'
    expect(insertTextAtDomSelection(crlf, 0, 3, '丙')).toEqual({
      nextText: '丙',
      nextCaret: 1,
      nextDomCaret: 1,
    })
    // Select '乙' [2, 3] and paste '丙' preserves untouched '甲\r\n'
    expect(insertTextAtDomSelection(crlf, 2, 3, '丙')).toEqual({
      nextText: '甲\r\n丙',
      nextCaret: 4,
      nextDomCaret: 3,
    })
    // Insert symbol after '甲' [1, 1]
    expect(insertTextAtDomSelection(crlf, 1, 1, '℃')).toEqual({
      nextText: '甲℃\r\n乙',
      nextCaret: 2,
      nextDomCaret: 2,
    })
    // Insert symbol before '乙' [2, 2]
    expect(insertTextAtDomSelection(crlf, 2, 2, '℃')).toEqual({
      nextText: '甲\r\n℃乙',
      nextCaret: 4,
      nextDomCaret: 3,
    })
    // Surrogate pair boundary protection + CRLF
    const emojiCrlf = '甲🧪\r\n乙'
    const emojiSplit = insertTextAtDomSelection(emojiCrlf, 2, 2, '℃')
    expect(findForbiddenUnicode(emojiSplit.nextText)).toBeNull()
    expect(emojiSplit).toEqual({
      nextText: '甲🧪℃\r\n乙',
      nextCaret: 4,
      nextDomCaret: 4,
    })
  })

  test('extractSafeQuickNoteErrorCode and mapQuickNoteError enforce strict allowlist with zero raw echo', () => {
    for (const code of ALLOWED_QUICK_NOTE_ERROR_CODES) {
      expect(extractSafeQuickNoteErrorCode({ code })).toBe(code)
      expect(extractSafeQuickNoteErrorCode({ error: { code } })).toBe(code)
      expect(extractSafeQuickNoteErrorCode(new Error(code))).toBe(code)
      const mapped = mapQuickNoteError({ code })
      expect(mapped.code).toBe(code)
      expect(mapped.message).not.toBe(QUICK_NOTE_FALLBACK_ERROR_MESSAGE)
    }

    const secretError = new Error(
      'Bearer tok_live_12345 failed at https://internal.lab/api/v1 /var/db/secret.sqlite',
    )
    expect(extractSafeQuickNoteErrorCode(secretError)).toBeNull()
    expect(extractSafeQuickNoteErrorCode({ code: 'toString' })).toBeNull()
    expect(extractSafeQuickNoteErrorCode({ code: 'https://evil.example/leak' })).toBeNull()

    const mappedSecret = mapQuickNoteError(secretError)
    expect(mappedSecret).toEqual({
      code: 'UNKNOWN_ERROR',
      message: QUICK_NOTE_FALLBACK_ERROR_MESSAGE,
    })
    expect(mappedSecret.message).not.toContain('Bearer')
    expect(mappedSecret.message).not.toContain('https://')
    expect(mappedSecret.message).not.toContain('secret.sqlite')
  })
})

describe('QuickNoteView component under StrictMode', () => {
  test('protects Chinese IME composition across isComposing, keyCode 229, and Safari <50ms window', async () => {
    const { onSubmitSpy, user } = renderControlledQuickNote({
      initialValue: { text: '反应开始变蓝' },
    })

    const textarea = screen.getByLabelText('实验快记正文') as HTMLTextAreaElement
    expect(textarea.getAttribute('data-ime-composing')).toBe('false')

    // Plain Enter never submits
    fireEvent.keyDown(textarea, createKeyDownWithProps({ key: 'Enter', keyCode: 13 }))
    expect(onSubmitSpy).toHaveBeenCalledTimes(0)

    // 1. Native isComposing: true blocks Ctrl+Enter
    fireEvent.compositionStart(textarea)
    expect(textarea.getAttribute('data-ime-composing')).toBe('true')
    fireEvent(
      textarea,
      createKeyDownWithProps({ key: 'Enter', ctrlKey: true, isComposing: true, keyCode: 13 }),
    )
    expect(onSubmitSpy).toHaveBeenCalledTimes(0)

    // 2. End composition at t=1000 -> Safari <50ms window blocks Ctrl+Enter (including inverted timestamp)
    dispatchTimedEvent(textarea, new CompositionEvent('compositionend', { bubbles: true }), 1000)
    expect(textarea.getAttribute('data-ime-composing')).toBe('false')

    dispatchTimedEvent(
      textarea,
      createKeyDownWithProps({ key: 'Enter', ctrlKey: true, isComposing: false, keyCode: 13 }),
      1025,
    )
    dispatchTimedEvent(
      textarea,
      createKeyDownWithProps({ key: 'Enter', ctrlKey: true, isComposing: false, keyCode: 13 }),
      996,
    )
    expect(onSubmitSpy).toHaveBeenCalledTimes(0)

    // 3. keyCode === 229 blocks Ctrl+Enter even well after compositionend
    dispatchTimedEvent(
      textarea,
      createKeyDownWithProps({ key: 'Enter', ctrlKey: true, isComposing: false, keyCode: 229 }),
      1300,
    )
    expect(onSubmitSpy).toHaveBeenCalledTimes(0)

    // 4. Optional title Enter during IME does not jump focus or submit; after window moves focus to textarea
    await user.click(screen.getByRole('button', { name: '添加可选标题' }))
    const titleInput = screen.getByLabelText('可选标题') as HTMLInputElement
    titleInput.focus()
    expect(document.activeElement).toBe(titleInput)

    dispatchTimedEvent(titleInput, new CompositionEvent('compositionend', { bubbles: true }), 2000)
    dispatchTimedEvent(
      titleInput,
      createKeyDownWithProps({ key: 'Enter', isComposing: false, keyCode: 13 }),
      2020,
    )
    expect(document.activeElement).toBe(titleInput)
    expect(onSubmitSpy).toHaveBeenCalledTimes(0)

    dispatchTimedEvent(
      titleInput,
      createKeyDownWithProps({ key: 'Enter', isComposing: false, keyCode: 13 }),
      2100,
    )
    expect(document.activeElement).toBe(textarea)
    expect(onSubmitSpy).toHaveBeenCalledTimes(0)

    // 5. After >=50ms window, Ctrl+Enter submits cleanly
    dispatchTimedEvent(
      textarea,
      createKeyDownWithProps({ key: 'Enter', ctrlKey: true, isComposing: false, keyCode: 13 }),
      2200,
    )
    await waitFor(() => expect(onSubmitSpy).toHaveBeenCalledTimes(1))
    expect(onSubmitSpy).toHaveBeenCalledWith({ text: '反应开始变蓝' })
  })

  test('inserts scientific symbols at caret, updates code-point/line counter, handles paste and clipboard fallback', async () => {
    const onPasteImageFiles = vi.fn()
    const { user, getLatestValue } = renderControlledQuickNote({
      initialValue: { text: '1.40 V, 25 ' },
      onPasteImageFiles,
    })

    const textarea = screen.getByLabelText('实验快记正文') as HTMLTextAreaElement
    textarea.focus()
    textarea.setSelectionRange(0, 0)

    // Insert '−' at index 0
    await user.click(screen.getByRole('button', { name: '插入负号 −' }))
    expect(getLatestValue().text).toBe('−1.40 V, 25 ')
    expect(document.activeElement).toBe(textarea)
    expect(textarea.selectionStart).toBe(1)
    expect(textarea.selectionEnd).toBe(1)

    // Verify all scientific symbols are rendered
    for (const symbol of SCIENTIFIC_SYMBOLS) {
      expect(screen.getByText(symbol)).toBeTruthy()
    }

    // Move caret to end and insert ℃
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    await user.click(screen.getByRole('button', { name: '插入摄氏度 ℃' }))
    expect(getLatestValue().text).toBe('−1.40 V, 25 ℃')
    expect(textarea.selectionStart).toBe(getLatestValue().text.length)

    // Multiline paste normalizes CRLF/CR and preserves symbols + emoji
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    fireEvent.paste(textarea, {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? '\r\npH 2.5 ± 0.1\r50 μL 🧪' : ''),
      },
    })
    expect(getLatestValue().text).toBe('−1.40 V, 25 ℃\npH 2.5 ± 0.1\n50 μL 🧪')
    expect(screen.getByTestId('quick-note-counter').textContent).toBe(
      `${countCodePoints('−1.40 V, 25 ℃\npH 2.5 ± 0.1\n50 μL 🧪')} 字符 · 3 行`,
    )

    // Clipboard image forwarding preserves existing text
    const imgFile = new File([new Uint8Array([137, 80, 78, 71])], 'gel.png', { type: 'image/png' })
    fireEvent.paste(textarea, {
      clipboardData: {
        files: [imgFile],
        items: [],
        getData: () => '',
      },
    })
    expect(onPasteImageFiles).toHaveBeenCalledTimes(1)
    expect(onPasteImageFiles).toHaveBeenCalledWith([imgFile])
    expect(getLatestValue().text).toBe('−1.40 V, 25 ℃\npH 2.5 ± 0.1\n50 μL 🧪')

    // Explicit clipboard button: success path
    const readTextMock = vi.fn<() => Promise<string>>().mockResolvedValue('\r\n→ 完成')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: readTextMock },
    })
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    await user.click(screen.getByRole('button', { name: '粘贴剪贴板' }))
    await waitFor(() =>
      expect(getLatestValue().text).toBe('−1.40 V, 25 ℃\npH 2.5 ± 0.1\n50 μL 🧪\n→ 完成'),
    )

    // Explicit clipboard button: permission denied fallback preserves 100% of text
    const snapshotBeforeDenied = getLatestValue().text
    readTextMock.mockRejectedValueOnce(new Error('NotAllowedError: internal token xyz'))
    await user.click(screen.getByRole('button', { name: '粘贴剪贴板' }))
    await waitFor(() => expect(screen.getByText(/未能读取剪贴板/)).toBeTruthy())
    expect(getLatestValue().text).toBe(snapshotBeforeDenied)
    expect(document.body.textContent).not.toContain('internal token xyz')

    // Explicit clipboard button: unavailable clipboard API fallback preserves 100% of text
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    await user.click(screen.getByRole('button', { name: '粘贴剪贴板' }))
    await waitFor(() => expect(screen.getByText(/当前环境不支持一键读取剪贴板/)).toBeTruthy())
    expect(getLatestValue().text).toBe(snapshotBeforeDenied)
  })

  test('rejects forbidden Unicode, >255 code point title, and whitespace-only unless hasOtherContent is true', async () => {
    const { user, onSubmitSpy, rerender, Host } = renderControlledQuickNote({
      initialValue: { text: '   ' },
    })

    // Whitespace-only rejected by default
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(onSubmitSpy).toHaveBeenCalledTimes(0)
    expect(screen.getByRole('alert').textContent).toContain('请先输入或粘贴文字记录')

    // Whitespace-only accepted when hasOtherContent={true}
    rerender(<Host saveState={{ state: 'unsaved' }} hasOtherContent={true} />)
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => expect(onSubmitSpy).toHaveBeenCalledTimes(1))
    expect(onSubmitSpy).toHaveBeenLastCalledWith({ text: '   ' })

    // Forbidden NUL in text rejected while preserving text
    const badText = '样品\u0000A'
    rerender(
      <Host
        saveState={{ state: 'unsaved' }}
        hasOtherContent={false}
        valueOverride={{ text: badText }}
      />,
    )
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(onSubmitSpy).toHaveBeenCalledTimes(1)
    expect((screen.getByLabelText('实验快记正文') as HTMLTextAreaElement).value).toBe(badText)
    expect(screen.getByRole('alert').textContent).toContain('U+0000')

    // Lone surrogate in text rejected while preserving text
    const badSurrogate = '温度\uD80025℃'
    rerender(
      <Host
        saveState={{ state: 'unsaved' }}
        hasOtherContent={false}
        valueOverride={{ text: badSurrogate }}
      />,
    )
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(onSubmitSpy).toHaveBeenCalledTimes(1)
    expect((screen.getByLabelText('实验快记正文') as HTMLTextAreaElement).value).toBe(badSurrogate)
    expect(screen.getByRole('alert').textContent).toContain('孤立代理码元')

    // Title > 255 code points rejected (and auto-expands title field) while preserving input
    const longTitle = '🧪'.repeat(256)
    rerender(
      <Host
        saveState={{ state: 'unsaved' }}
        hasOtherContent={false}
        valueOverride={{ text: '正文有效', title: longTitle }}
      />,
    )
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(onSubmitSpy).toHaveBeenCalledTimes(1)
    const titleInput = screen.getByLabelText('可选标题') as HTMLInputElement
    expect(titleInput.value).toBe(longTitle)
    expect(screen.getByRole('alert').textContent).toContain('255')
  })

  test('enforces single-submit mutual exclusion, receipt-only status, missing onSubmit guard, and zero-echo error handling', async () => {
    const pending = createDeferred<void>()
    const onSubmit = vi.fn<() => Promise<void>>(() => pending.promise)

    const { user, rerender, Host } = renderControlledQuickNote({
      initialValue: { text: '电位 −1.40 V 析氢现象' },
      saveState: { state: 'unsaved' },
      onSubmit,
    })

    const textarea = screen.getByLabelText('实验快记正文') as HTMLTextAreaElement
    const saveBtn = screen.getByRole('button', { name: '保存草稿' }) as HTMLButtonElement
    const cancelBtn = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement

    // Rapid double-click + Ctrl+Enter invokes onSubmit strictly ONCE
    fireEvent.click(saveBtn)
    fireEvent.click(saveBtn)
    fireEvent(
      textarea,
      createKeyDownWithProps({ key: 'Enter', ctrlKey: true, isComposing: false, keyCode: 13 }),
    )

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '写入本机草稿中…' })).toBeTruthy()
    expect(textarea.readOnly).toBe(true)
    expect(cancelBtn.disabled).toBe(true)

    // Resolve submit -> SaveStatus MUST still reflect host prop ('unsaved'), NEVER fabricate 'local'/'synced'
    await act(async () => {
      pending.resolve()
      await pending.promise
    })

    const saveStatusEl = screen.getByTestId('quick-note-view').querySelector('[data-save-state]')
    expect(saveStatusEl?.getAttribute('data-save-state')).toBe('unsaved')
    expect(screen.getByText('已提交至草稿端口，请以保存状态为准。')).toBeTruthy()
    expect(textarea.value).toBe('电位 −1.40 V 析氢现象')

    // Host later delivers receipt -> SaveStatus reflects 'local'
    rerender(<Host saveState={{ state: 'local' }} />)
    expect(saveStatusEl?.getAttribute('data-save-state')).toBe('local')

    // Rejection with allowlisted STORAGE_FULL shows safe alert and preserves 100% of text
    onSubmit.mockRejectedValueOnce({ code: 'STORAGE_FULL' })
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('本机存储空间已满'))
    expect(textarea.value).toBe('电位 −1.40 V 析氢现象')

    // Rejection with raw secret Error shows zero-echo fallback and preserves 100% of text
    onSubmit.mockRejectedValueOnce(
      new Error('Authorization: Bearer secret_abc https://db.internal/sqlite C:\\secret\\key'),
    )
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(QUICK_NOTE_FALLBACK_ERROR_MESSAGE),
    )
    expect(document.body.textContent).not.toContain('secret_abc')
    expect(document.body.textContent).not.toContain('db.internal')
    expect(textarea.value).toBe('电位 −1.40 V 析氢现象')

    // Synchronous throw from onSubmit is also safely caught with zero echo
    onSubmit.mockImplementationOnce(() => {
      throw new Error('sync secret_sync_tok /etc/shadow')
    })
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(QUICK_NOTE_FALLBACK_ERROR_MESSAGE),
    )
    expect(document.body.textContent).not.toContain('secret_sync_tok')
    expect(textarea.value).toBe('电位 −1.40 V 析氢现象')

    // Omitting onSubmit disables save button with honest copy
    rerender(<Host saveState={{ state: 'unsaved' }} omitOnSubmit={true} />)
    const disabledSaveBtn = screen.getByRole('button', { name: '保存草稿' }) as HTMLButtonElement
    expect(disabledSaveBtn.disabled).toBe(true)
    expect(screen.getByText('未接入草稿保存端口，当前仅保留页面输入。')).toBeTruthy()
  })

  test('protects unsaved notes on cancel with Dialog, Escape/keep-editing focus restore, save-from-dialog, discard, and direct cancel when clean/local', async () => {
    const { user, onSubmitSpy, onCancelSpy, onDiscardSpy, rerender, Host } =
      renderControlledQuickNote({
        initialValue: { text: '未保存的实验观察' },
        saveState: { state: 'unsaved' },
      })

    const cancelBtn = screen.getByRole('button', { name: '取消' })
    await user.click(cancelBtn)

    // Dialog opens, does NOT call onCancel yet, focuses 继续编辑
    expect(onCancelSpy).toHaveBeenCalledTimes(0)
    expect(screen.getByText('离开前确认未保存的快记')).toBeTruthy()
    const keepEditingBtn = screen.getByRole('button', { name: '继续编辑' })
    expect(document.activeElement).toBe(keepEditingBtn)

    // Escape closes dialog, preserves text, restores focus, does not discard/cancel
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      const dialog = document.querySelector('dialog')
      expect(dialog?.hasAttribute('open')).toBe(false)
    })
    expect(onCancelSpy).toHaveBeenCalledTimes(0)
    expect(onDiscardSpy).toHaveBeenCalledTimes(0)
    expect((screen.getByLabelText('实验快记正文') as HTMLTextAreaElement).value).toBe(
      '未保存的实验观察',
    )
    expect(document.activeElement).toBe(cancelBtn)

    // Click 继续编辑 closes dialog, preserves text, restores focus
    await user.click(cancelBtn)
    await user.click(screen.getByRole('button', { name: '继续编辑' }))
    expect(onCancelSpy).toHaveBeenCalledTimes(0)
    expect(onDiscardSpy).toHaveBeenCalledTimes(0)
    expect(document.activeElement).toBe(cancelBtn)

    // Click 先保存草稿 closes dialog and calls onSubmit
    await user.click(cancelBtn)
    await user.click(screen.getByRole('button', { name: '先保存草稿' }))
    await waitFor(() => expect(onSubmitSpy).toHaveBeenCalledTimes(1))
    expect(onCancelSpy).toHaveBeenCalledTimes(0)

    // Click 放弃未保存内容 calls onDiscard + onCancel
    await user.click(cancelBtn)
    await user.click(screen.getByRole('button', { name: '放弃未保存内容' }))
    expect(onDiscardSpy).toHaveBeenCalledTimes(1)
    expect(onDiscardSpy).toHaveBeenCalledWith({ text: '未保存的实验观察' })
    expect(onCancelSpy).toHaveBeenCalledTimes(1)
    expect(onCancelSpy).toHaveBeenCalledWith({ text: '未保存的实验观察' })

    // Already 'local' without dirtySinceSaved calls onCancel directly
    rerender(<Host saveState={{ state: 'local' }} dirtySinceSaved={false} />)
    await user.click(cancelBtn)
    expect(onCancelSpy).toHaveBeenCalledTimes(2)
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)

    // 'local' WITH dirtySinceSaved={true} opens dialog again
    rerender(<Host saveState={{ state: 'local' }} dirtySinceSaved={true} />)
    await user.click(cancelBtn)
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(true)
    expect(onCancelSpy).toHaveBeenCalledTimes(2)

    // failed with localCopy: false opens dialog; failed with localCopy: true cancels directly
    rerender(
      <Host
        saveState={{ state: 'failed', code: 'STORAGE_FULL', localCopy: false }}
        dirtySinceSaved={false}
      />,
    )
    await user.click(cancelBtn)
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(true)
    await user.click(screen.getByRole('button', { name: '继续编辑' }))

    rerender(
      <Host
        saveState={{ state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true }}
        dirtySinceSaved={false}
      />,
    )
    await user.click(cancelBtn)
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)
    expect(onCancelSpy).toHaveBeenCalledTimes(3)

    // Empty unsaved note calls onCancel directly
    rerender(
      <Host
        saveState={{ state: 'unsaved' }}
        dirtySinceSaved={false}
        valueOverride={{ text: '' }}
        draftKey="empty-draft"
      />,
    )
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancelSpy).toHaveBeenCalledTimes(4)
  })

  test('synchronously resets transient state on draftKey switch and discards stale async onSubmit and clipboard resolutions', async () => {
    const staleSubmit = createDeferred<void>()
    const onSubmit = vi
      .fn<(sub: QuickNoteSubmission) => Promise<void>>()
      .mockImplementationOnce(() => staleSubmit.promise)
      .mockResolvedValueOnce(undefined)

    const { user, rerender, Host, onChangeSpy } = renderControlledQuickNote({
      draftKey: 'draft-a',
      initialValue: { text: '草稿 A 内容' },
      saveState: { state: 'unsaved' },
      onSubmit,
    })

    // Expand title and start submitting draft A
    await user.click(screen.getByRole('button', { name: '添加可选标题' }))
    expect(screen.getByLabelText('可选标题')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(screen.getByRole('button', { name: '写入本机草稿中…' })).toBeTruthy()

    // Switch synchronously to clean draft B while draft A's submit is still pending
    rerender(
      <Host
        draftKey="draft-b"
        saveState={{ state: 'unsaved' }}
        valueOverride={{ text: '草稿 B 内容' }}
      />,
    )

    // Transient UI from draft A is wiped synchronously (submitting cleared, clean title collapsed)
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeTruthy()
    expect(screen.queryByLabelText('可选标题')).toBeNull()

    // Now stale draft A rejects -> MUST be completely discarded and not pollute draft B!
    await act(async () => {
      staleSubmit.reject({ code: 'STORAGE_FULL' })
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()

    // Draft B can submit cleanly without being blocked by draft A
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit).toHaveBeenLastCalledWith({ text: '草稿 B 内容' })

    // Stale clipboard.readText() from draft B resolved after switching to draft C is ignored
    const staleClip = createDeferred<string>()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: () => staleClip.promise },
    })
    const callsBeforeSwitch = onChangeSpy.mock.calls.length
    await user.click(screen.getByRole('button', { name: '粘贴剪贴板' }))
    // Also open leave dialog on draft B, then verify draftKey switch closes it synchronously
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(true)

    rerender(
      <Host
        draftKey="draft-c"
        saveState={{ state: 'unsaved' }}
        valueOverride={{ text: '草稿 C' }}
      />,
    )
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)

    await act(async () => {
      staleClip.resolve('不应进入草稿 C')
      await staleClip.promise
    })
    expect(onChangeSpy).toHaveBeenCalledTimes(callsBeforeSwitch)
    expect((screen.getByLabelText('实验快记正文') as HTMLTextAreaElement).value).toBe('草稿 C')
  })

  test('tracks visualViewport keyboard inset, applies --eln-kb-inset CSS variable, and cleans up listeners on unmount', () => {
    const listeners = new Map<string, Set<EventListener>>()
    const addEventListener = vi.fn((type: string, cb: EventListener) => {
      const set = listeners.get(type) ?? new Set<EventListener>()
      set.add(cb)
      listeners.set(type, set)
    })
    const removeEventListener = vi.fn((type: string, cb: EventListener) => {
      listeners.get(type)?.delete(cb)
    })

    const mockViewport = {
      height: 844,
      offsetTop: 0,
      addEventListener,
      removeEventListener,
    }

    const originalInnerHeight = window.innerHeight
    const originalVisualViewport = window.visualViewport
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockViewport })

    try {
      const { unmount } = renderControlledQuickNote({
        initialValue: { text: '测试软键盘避让' },
      })

      const root = screen.getByTestId('quick-note-view')
      expect(root.style.getPropertyValue('--eln-kb-inset')).toBe('0px')
      expect(root.getAttribute('data-keyboard-inset')).toBe('0')

      // Simulate virtual keyboard opening (300px tall)
      act(() => {
        mockViewport.height = 544
        for (const cb of listeners.get('resize') ?? []) cb(new Event('resize'))
      })
      expect(root.style.getPropertyValue('--eln-kb-inset')).toBe('300px')
      expect(root.getAttribute('data-keyboard-inset')).toBe('300')

      // Simulate scroll offsetTop changing while keyboard open
      act(() => {
        mockViewport.offsetTop = 24
        for (const cb of listeners.get('scroll') ?? []) cb(new Event('scroll'))
      })
      expect(root.style.getPropertyValue('--eln-kb-inset')).toBe('276px')

      // Clean teardown on unmount
      unmount()
      expect(removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function))
      expect(removeEventListener).toHaveBeenCalledWith('scroll', expect.any(Function))
      expect(listeners.get('resize')?.size ?? 0).toBe(0)
      expect(listeners.get('scroll')?.size ?? 0).toBe(0)
    } finally {
      Object.defineProperty(window, 'innerHeight', {
        configurable: true,
        value: originalInnerHeight,
      })
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      })
    }
  })

  test('opt-in beforeunload guard prevents unload only when enabled and unsaved', () => {
    const { rerender, Host } = renderControlledQuickNote({
      initialValue: { text: '待保存内容' },
      saveState: { state: 'unsaved' },
      enableBeforeUnloadGuard: true,
    })

    const unloadEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unloadEvent)
    expect(unloadEvent.defaultPrevented).toBe(true)

    rerender(
      <Host
        saveState={{ state: 'local' }}
        dirtySinceSaved={false}
        enableBeforeUnloadGuard={true}
      />,
    )
    const cleanUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanUnload)
    expect(cleanUnload.defaultPrevented).toBe(false)
  })

  test('mountQuickNoteHarness supports state updates, simulated errors, keyboard inset, omitOnSubmit, and zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const user = userEvent.setup()

    const harness = mountQuickNoteHarness(container, {
      value: { text: '桌面快记测试' },
      offline: true,
      simulatedKeyboardInsetPx: 260,
      simulateNextErrorCode: 'STORAGE_FULL',
    })

    try {
      await waitFor(() => expect(within(container).getByLabelText('实验快记正文')).toBeTruthy())
      expect(
        container.querySelector('main')?.getAttribute('data-simulated-keyboard-inset'),
      ).toBe('260')
      expect(within(container).getByText(/离线状态：可继续编写并写入本机草稿/)).toBeTruthy()

      // First submit hits simulated STORAGE_FULL error
      await user.click(within(container).getByRole('button', { name: '保存草稿' }))
      await waitFor(() =>
        expect(within(container).getByTestId('harness-status').textContent).toBe(
          'error:STORAGE_FULL',
        ),
      )
      expect(harness.log.submits).toHaveLength(1)

      // Second submit succeeds and host sets saveState to 'local'
      await user.click(within(container).getByRole('button', { name: '保存草稿' }))
      await waitFor(() =>
        expect(harness.getState().saveState).toEqual({ state: 'local' }),
      )
      expect(harness.log.submits).toHaveLength(2)

      // omitOnSubmit disables save button
      act(() => {
        harness.setState({ omitOnSubmit: true })
      })
      await waitFor(() =>
        expect(
          (within(container).getByRole('button', { name: '保存草稿' }) as HTMLButtonElement)
            .disabled,
        ).toBe(true),
      )

      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      act(() => {
        harness.unmount()
      })
      container.remove()
    }
  })

  test('P0-1: sanitizes untrusted failed saveState codes with zero raw URL/secret echo and renders clean Chinese copy for STORAGE_FULL and harness errors', async () => {
    const rawUrlSecret = 'https://evil.invalid/?token=LEAK'

    // Pure helper checks
    const sanitizedUntrusted = sanitizeQuickNoteSaveState({
      state: 'failed',
      code: rawUrlSecret,
      localCopy: false,
    })
    expect(sanitizedUntrusted).toEqual({
      value: { state: 'failed', code: 'LOCAL_WRITE_FAILED', localCopy: false },
      detail: '写入本机草稿未完成，输入内容已保留，请重试或复制另存',
    })
    expect(JSON.stringify(sanitizedUntrusted)).not.toContain('evil.invalid')
    expect(JSON.stringify(sanitizedUntrusted)).not.toContain('LEAK')

    const sanitizedProto = sanitizeQuickNoteSaveState({
      state: 'failed',
      code: 'toString',
      localCopy: true,
    })
    expect(sanitizedProto.value).toEqual({
      state: 'failed',
      code: 'LOCAL_WRITE_FAILED',
      localCopy: true,
    })

    const sanitizedStorageFull = sanitizeQuickNoteSaveState({
      state: 'failed',
      code: 'STORAGE_FULL',
      localCopy: false,
    })
    expect(sanitizedStorageFull.value).toEqual({
      state: 'failed',
      code: 'STORAGE_FULL',
      localCopy: false,
    })
    expect(sanitizedStorageFull.detail).toContain('本机存储空间已满')
    expect(sanitizedStorageFull.detail?.endsWith('。')).toBe(false)

    // SaveStatus native extra safe codes preserved
    for (const code of ['NOT_FOUND', 'QUOTA_EXCEEDED', 'FILE_TOO_LARGE', 'OPERATION_REUSED']) {
      const res = sanitizeQuickNoteSaveState({ state: 'failed', code, localCopy: true })
      expect(res.value).toEqual({ state: 'failed', code, localCopy: true })
    }

    // Component rendering: untrusted URL/secret -> zero echo in DOM
    const { rerender, Host } = renderControlledQuickNote({
      initialValue: { text: '敏感错误防回显测试' },
      saveState: { state: 'failed', code: rawUrlSecret, localCopy: false },
    })
    expect(document.body.textContent).not.toContain('evil.invalid')
    expect(document.body.textContent).not.toContain('LEAK')
    expect(document.body.textContent).not.toContain('错误代码')
    expect(document.body.textContent).toContain('写入本机草稿未完成，输入内容已保留，请重试或复制另存')

    // Component rendering: STORAGE_FULL -> clean Chinese copy without "错误代码 STORAGE_FULL"
    rerender(<Host saveState={{ state: 'failed', code: 'STORAGE_FULL', localCopy: false }} />)
    expect(document.body.textContent).toContain('本机存储空间已满')
    expect(document.body.textContent).not.toContain('错误代码 STORAGE_FULL')
    expect(document.body.textContent).not.toContain('。。')

    // Harness with untrusted simulated error -> zero raw URL/secret in harness-status or DOM
    const container = document.createElement('div')
    document.body.appendChild(container)
    const user = userEvent.setup()
    const harness = mountQuickNoteHarness(container, {
      value: { text: 'Harness 零回显验证' },
      simulateNextErrorCode: rawUrlSecret,
    })
    try {
      await waitFor(() => expect(within(container).getByRole('button', { name: '保存草稿' })).toBeTruthy())
      await user.click(within(container).getByRole('button', { name: '保存草稿' }))
      await waitFor(() =>
        expect(within(container).getByTestId('harness-status').textContent).toBe(
          'error:UNKNOWN_ERROR',
        ),
      )
      expect(container.textContent).not.toContain('evil.invalid')
      expect(container.textContent).not.toContain('LEAK')
      expect(container.textContent).not.toContain('错误代码')
    } finally {
      act(() => {
        harness.unmount()
      })
      container.remove()
    }
  })

  test('P1-4 / ABA: draftKey round-trip A -> B -> A discards stale pending submit in both QuickNoteView and mountQuickNoteHarness', async () => {
    const firstSubmitA = createDeferred<void>()
    const secondSubmitA = createDeferred<void>()
    const onSubmit = vi
      .fn<(sub: QuickNoteSubmission) => Promise<void>>()
      .mockImplementationOnce(() => firstSubmitA.promise)
      .mockImplementationOnce(() => secondSubmitA.promise)

    const { user, rerender, Host } = renderControlledQuickNote({
      draftKey: 'draft-a',
      initialValue: { text: '草稿 A-1' },
      saveState: { state: 'unsaved' },
      onSubmit,
    })

    // Start first submit on draft A
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '写入本机草稿中…' })).toBeTruthy()

    // Switch A -> B -> A while firstSubmitA is still pending
    rerender(
      <Host
        draftKey="draft-b"
        saveState={{ state: 'unsaved' }}
        valueOverride={{ text: '草稿 B' }}
      />,
    )
    rerender(
      <Host
        draftKey="draft-a"
        saveState={{ state: 'unsaved' }}
        valueOverride={{ text: '草稿 A-2' }}
      />,
    )
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeTruthy()

    // Start a fresh second submit on draft A
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: '写入本机草稿中…' })).toBeTruthy()

    // Now stale firstSubmitA rejects -> MUST NOT show alert or unlock secondSubmitA!
    await act(async () => {
      firstSubmitA.reject({ code: 'STORAGE_FULL' })
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: '写入本机草稿中…' })).toBeTruthy()

    // Resolving secondSubmitA finishes cleanly
    await act(async () => {
      secondSubmitA.resolve()
      await secondSubmitA.promise
    })
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeTruthy()
    expect(screen.getByText('已提交至草稿端口，请以保存状态为准。')).toBeTruthy()

    // Same A -> B -> A round-trip protection in mountQuickNoteHarness
    const container = document.createElement('div')
    document.body.appendChild(container)
    const harness = mountQuickNoteHarness(container, {
      draftKey: 'A',
      value: { text: 'Harness A-1' },
      saveState: { state: 'unsaved' },
      simulatedSaveDelayMs: 40,
    })
    try {
      await waitFor(() => expect(within(container).getByRole('button', { name: '保存草稿' })).toBeTruthy())
      await user.click(within(container).getByRole('button', { name: '保存草稿' }))
      expect(harness.log.submits).toHaveLength(1)

      act(() => {
        harness.setState({ draftKey: 'B', value: { text: 'Harness B' }, saveState: { state: 'unsaved' } })
        harness.setState({ draftKey: 'A', value: { text: 'Harness A-2' }, saveState: { state: 'unsaved' } })
      })

      await new Promise((resolve) => setTimeout(resolve, 75))
      expect(harness.getState().saveState).toEqual({ state: 'unsaved' })
      expect(within(container).getByTestId('harness-status').textContent).toBe('ready')
    } finally {
      act(() => {
        harness.unmount()
      })
      container.remove()
    }
  })

  test('P1-1: guards concurrent clipboard reads, disabled flip during pending readText, latest onChangeRef, and stale-closure-free error clearing', async () => {
    const { user, rerender, Host, onChangeSpy, getLatestValue } = renderControlledQuickNote({
      initialValue: { text: '初始' },
      saveState: { state: 'unsaved' },
    })

    const clip1 = createDeferred<string>()
    const clip2 = createDeferred<string>()
    const clip3 = createDeferred<string>()
    const clip4 = createDeferred<string>()
    const readTextMock = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => clip1.promise)
      .mockImplementationOnce(() => clip2.promise)
      .mockImplementationOnce(() => clip3.promise)
      .mockImplementationOnce(() => clip4.promise)

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: readTextMock },
    })

    const initialTextarea = screen.getByLabelText('实验快记正文') as HTMLTextAreaElement
    initialTextarea.setSelectionRange(initialTextarea.value.length, initialTextarea.value.length)
    const pasteBtn = screen.getByRole('button', { name: '粘贴剪贴板' }) as HTMLButtonElement

    // 1. Concurrent double-click invokes readText strictly ONCE and disables button while in flight
    fireEvent.click(pasteBtn)
    fireEvent.click(pasteBtn)
    expect(readTextMock).toHaveBeenCalledTimes(1)
    expect(pasteBtn.disabled).toBe(true)

    await act(async () => {
      clip1.resolve(' 追加')
      await clip1.promise
    })
    expect(getLatestValue().text).toBe('初始 追加')
    expect(pasteBtn.disabled).toBe(false)

    // 2. disabled flipping false -> true during pending readText() discards result and re-enables on false
    const callsBeforeDisabled = onChangeSpy.mock.calls.length
    await user.click(pasteBtn)
    expect(readTextMock).toHaveBeenCalledTimes(2)
    expect(pasteBtn.disabled).toBe(true)

    rerender(<Host saveState={{ state: 'unsaved' }} disabled={true} />)
    await act(async () => {
      clip2.resolve('不应写入')
      await clip2.promise
    })
    expect(onChangeSpy).toHaveBeenCalledTimes(callsBeforeDisabled)
    expect(getLatestValue().text).toBe('初始 追加')

    rerender(<Host saveState={{ state: 'unsaved' }} disabled={false} />)
    expect(pasteBtn.disabled).toBe(false)

    // 3. Error appearing while readText() is pending is cleared by clearTransientFeedback() (zero stale closure)
    rerender(
      <Host
        saveState={{ state: 'unsaved' }}
        valueOverride={undefined}
        draftKey="clip-clear-err"
      />,
    )
    // Clear text so clicking 保存草稿 triggers EMPTY_TEXT validation error
    const textarea = screen.getByLabelText('实验快记正文') as HTMLTextAreaElement
    await user.clear(textarea)

    const pasteBtn2 = screen.getByRole('button', { name: '粘贴剪贴板' }) as HTMLButtonElement
    await user.click(pasteBtn2)
    expect(readTextMock).toHaveBeenCalledTimes(3)

    // Trigger validation error while clip3 is still pending
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(screen.getByRole('alert').textContent).toContain('请先输入或粘贴文字记录')

    // Now clip3 resolves -> must clear the alert that appeared mid-flight!
    await act(async () => {
      clip3.resolve('从剪贴板恢复的正文')
      await clip3.promise
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(getLatestValue().text).toBe('从剪贴板恢复的正文')

    // 4. Swapping onChange prop during pending readText invokes the LATEST onChangeRef callback
    const latestOnChange = vi.fn<(next: QuickNoteValue) => void>()
    const callsBeforeSwap = onChangeSpy.mock.calls.length
    await user.click(pasteBtn2)
    expect(readTextMock).toHaveBeenCalledTimes(4)

    rerender(
      <Host
        saveState={{ state: 'unsaved' }}
        draftKey="clip-clear-err"
        onChangeOverride={latestOnChange}
      />,
    )
    await act(async () => {
      clip4.resolve(' 回调已更新')
      await clip4.promise
    })
    expect(onChangeSpy).toHaveBeenCalledTimes(callsBeforeSwap)
    expect(latestOnChange).toHaveBeenCalledTimes(1)
    expect(latestOnChange).toHaveBeenCalledWith({ text: '从剪贴板恢复的正文 回调已更新' })
  })

  test('P1-2 & P2-1: Leave Confirm Dialog auto-closes when disabled flips true or saveState becomes local, and formats title-only / non-saveable copy cleanly', async () => {
    const { user, rerender, Host } = renderControlledQuickNote({
      initialValue: { text: '未保存观察' },
      saveState: { state: 'unsaved' },
    })

    // Open leave confirm dialog -> disabled={true} closes it synchronously
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(true)

    rerender(<Host saveState={{ state: 'unsaved' }} disabled={true} />)
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)

    // Re-enable, reopen dialog -> saveState becoming 'local' (hasUnpersisted -> false) auto-closes it
    rerender(<Host saveState={{ state: 'unsaved' }} disabled={false} />)
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(true)

    rerender(<Host saveState={{ state: 'local' }} dirtySinceSaved={false} disabled={false} />)
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)

    // P2-1: Title-only draft without submit port shows title count and omits "先保存为本机草稿"
    rerender(
      <Host
        draftKey="title-only-draft"
        saveState={{ state: 'unsaved' }}
        valueOverride={{ text: '', title: '标题五字长' }}
        omitOnSubmit={true}
      />,
    )
    await user.click(screen.getByRole('button', { name: '取消' }))
    const dialog = document.querySelector('dialog')!
    expect(dialog.hasAttribute('open')).toBe(true)
    expect(dialog.textContent).toContain('已输入标题 5 个字符（正文为空）')
    expect(dialog.textContent).not.toContain('先保存为本机草稿')
    expect(within(dialog).queryByRole('button', { name: '先保存草稿' })).toBeNull()
  })

  test('P1-3: displays amber unsaved-edits banner on local/synced + dirtySinceSaved and suppresses submitNotice on failed/conflict/dirty', async () => {
    const { user, rerender, Host } = renderControlledQuickNote({
      initialValue: { text: '已保存后继续修改的内容' },
      saveState: { state: 'unsaved' },
    })

    // Unsaved state does not duplicate the amber unsaved-edits banner
    expect(screen.queryByTestId('quick-note-unsaved-edits-notice')).toBeNull()

    // Submit resolves -> green submitNotice visible
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() =>
      expect(screen.getByText('已提交至草稿端口，请以保存状态为准。')).toBeTruthy(),
    )

    // saveState becomes 'failed' -> green submitNotice MUST be suppressed
    rerender(<Host saveState={{ state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true }} />)
    expect(screen.queryByText('已提交至草稿端口，请以保存状态为准。')).toBeNull()

    // saveState becomes 'conflict' -> green submitNotice MUST be suppressed
    rerender(<Host saveState={{ state: 'conflict', baseVersion: 1, currentVersion: 2 }} />)
    expect(screen.queryByText('已提交至草稿端口，请以保存状态为准。')).toBeNull()

    // saveState is 'local' + dirtySinceSaved={true} -> amber banner visible, submitNotice suppressed
    rerender(<Host saveState={{ state: 'local' }} dirtySinceSaved={true} />)
    const banner = screen.getByTestId('quick-note-unsaved-edits-notice')
    expect(banner.getAttribute('role')).toBe('status')
    expect(banner.textContent).toBe('当前有尚未写入本机草稿的新修改，离开前请重新保存。')
    expect(screen.queryByText('已提交至草稿端口，请以保存状态为准。')).toBeNull()

    // saveState is 'local' + dirtySinceSaved={false} -> amber banner disappears
    rerender(<Host saveState={{ state: 'local' }} dirtySinceSaved={false} />)
    expect(screen.queryByTestId('quick-note-unsaved-edits-notice')).toBeNull()
  })

  test('P2-4, P2-5, P2-6, P2-7: timeStamp=0 IME never locks submit, collapsed non-empty title says 展开已填标题, cancel hidden without ports, symbol group uses role=group, and no-op symbol replacement collapses selection', async () => {
    // P2-5 pure helper: timeStamp 0 does not permanently lock out submission
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 0 }, 0),
    ).toBe(false)
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 10 }, 0),
    ).toBe(false)
    expect(
      isImeProtectedKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 1010 }, 1000, 0),
    ).toBe(false)

    // P2-5 component test: compositionend(timeStamp=0) followed by Ctrl+Enter(timeStamp=0) still submits
    const onSubmitSpy = vi.fn()
    const user = userEvent.setup()

    function BareHost() {
      const [val, setVal] = useState<QuickNoteValue>({ text: '25 ℃', title: '催化剂首圈' })
      return (
        <StrictMode>
          <QuickNoteView
            value={val}
            onChange={setVal}
            saveState={{ state: 'unsaved' }}
            onSubmit={onSubmitSpy}
          />
        </StrictMode>
      )
    }

    render(<BareHost />)

    // P2-6: No onCancel/onDiscard -> 取消 button is NOT rendered
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()

    // P2-7: symbolGroup uses role="group" (not toolbar)
    const symbolGroup = screen.getByRole('group', { name: '常用实验符号' })
    expect(symbolGroup).toBeTruthy()
    expect(screen.queryByRole('toolbar', { name: '常用实验符号' })).toBeNull()

    // P2-6: Collapse non-empty title -> toggle button says "展开已填标题"
    await user.click(screen.getByRole('button', { name: '收起标题' }))
    expect(screen.getByRole('button', { name: '展开已填标题' })).toBeTruthy()

    // P2-4: Selecting '℃' and inserting '℃' (nextText === currentText) collapses selection cleanly
    const textarea = screen.getByLabelText('实验快记正文') as HTMLTextAreaElement
    textarea.focus()
    textarea.setSelectionRange(3, 4)
    expect(textarea.selectionStart).toBe(3)
    expect(textarea.selectionEnd).toBe(4)
    await user.click(screen.getByRole('button', { name: '插入摄氏度 ℃' }))
    expect(textarea.value).toBe('25 ℃')
    expect(textarea.selectionStart).toBe(4)
    expect(textarea.selectionEnd).toBe(4)

    // P2-5: synthetic timeStamp === 0 on compositionend & Ctrl+Enter does NOT lock out submission
    dispatchTimedEvent(textarea, new CompositionEvent('compositionend', { bubbles: true }), 0)
    dispatchTimedEvent(
      textarea,
      createKeyDownWithProps({ key: 'Enter', ctrlKey: true, isComposing: false, keyCode: 13 }),
      0,
    )
    await waitFor(() => expect(onSubmitSpy).toHaveBeenCalledTimes(1))
  })

  test('REQ-N05-01 #1: protects empty-text/empty-title drafts with unsaved attachments or dirtySinceSaved, while keeping truly empty and clean persisted drafts directly cancellable', async () => {
    // Probe 1: empty text/title + hasOtherContent=true + saveState='unsaved'
    const probe1 = renderControlledQuickNote({
      initialValue: { text: '', title: '' },
      saveState: { state: 'unsaved' },
      hasOtherContent: true,
      enableBeforeUnloadGuard: true,
    })

    expect(probe1.getByTestId('quick-note-other-content-unsaved-notice').textContent).toContain(
      '附件或照片尚未写入本机草稿',
    )

    const unload1 = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload1)
    expect(unload1.defaultPrevented).toBe(true)

    await probe1.user.click(probe1.getByRole('button', { name: '取消' }))
    expect(probe1.onCancelSpy).toHaveBeenCalledTimes(0)
    const dialog1 = document.querySelector('dialog')!
    expect(dialog1.hasAttribute('open')).toBe(true)
    expect(dialog1.textContent).toContain(
      '当前快记关联的附件或照片尚未写入本机草稿，直接离开将放弃本次未保存内容。',
    )

    await probe1.user.click(within(dialog1).getByRole('button', { name: '放弃未保存内容' }))
    expect(probe1.onDiscardSpy).toHaveBeenCalledTimes(1)
    expect(probe1.onDiscardSpy).toHaveBeenCalledWith({ text: '', title: '' })
    expect(probe1.onCancelSpy).toHaveBeenCalledTimes(1)
    expect(probe1.onCancelSpy).toHaveBeenCalledWith({ text: '', title: '' })

    // Probe 2: empty text/title + hasOtherContent=true + failed(localCopy=false)
    probe1.rerender(
      <probe1.Host
        saveState={{ state: 'failed', code: 'STORAGE_FULL', localCopy: false }}
        hasOtherContent={true}
        dirtySinceSaved={false}
        enableBeforeUnloadGuard={true}
        valueOverride={{ text: '', title: '' }}
      />,
    )
    expect(probe1.getByTestId('quick-note-other-content-unsaved-notice')).toBeTruthy()
    const unload2 = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload2)
    expect(unload2.defaultPrevented).toBe(true)

    await probe1.user.click(probe1.getByRole('button', { name: '取消' }))
    expect(probe1.onCancelSpy).toHaveBeenCalledTimes(1)
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(true)
    await probe1.user.click(screen.getByRole('button', { name: '继续编辑' }))

    // Probe 3: cleared old text (empty text/title) + dirtySinceSaved=true + saveState='local'
    probe1.rerender(
      <probe1.Host
        saveState={{ state: 'local' }}
        hasOtherContent={false}
        dirtySinceSaved={true}
        enableBeforeUnloadGuard={true}
        valueOverride={{ text: '', title: '' }}
      />,
    )
    const dirtyBanner = probe1.getByTestId('quick-note-unsaved-edits-notice')
    expect(dirtyBanner.getAttribute('role')).toBe('status')
    expect(dirtyBanner.textContent).toBe('当前有尚未写入本机草稿的新修改，离开前请重新保存。')

    const unload3 = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload3)
    expect(unload3.defaultPrevented).toBe(true)

    await probe1.user.click(probe1.getByRole('button', { name: '取消' }))
    expect(probe1.onCancelSpy).toHaveBeenCalledTimes(1)
    const dialog3 = document.querySelector('dialog')!
    expect(dialog3.hasAttribute('open')).toBe(true)
    expect(dialog3.textContent).toContain(
      '您已修改或清空原有快记内容且尚未重新保存，直接离开将放弃本次更改。',
    )
    await probe1.user.click(within(dialog3).getByRole('button', { name: '继续编辑' }))

    // Control 1: truly empty new draft -> direct onCancel with 0 dialogs and no beforeunload block
    probe1.rerender(
      <probe1.Host
        saveState={{ state: 'unsaved' }}
        hasOtherContent={false}
        dirtySinceSaved={false}
        enableBeforeUnloadGuard={true}
        valueOverride={{ text: '', title: '' }}
      />,
    )
    expect(probe1.queryByTestId('quick-note-unsaved-edits-notice')).toBeNull()
    expect(probe1.queryByTestId('quick-note-other-content-unsaved-notice')).toBeNull()
    const cleanUnload1 = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanUnload1)
    expect(cleanUnload1.defaultPrevented).toBe(false)

    await probe1.user.click(probe1.getByRole('button', { name: '取消' }))
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)
    expect(probe1.onCancelSpy).toHaveBeenCalledTimes(2)

    // Control 2: persisted unmodified draft ('local' and 'synced', dirtySinceSaved=false) -> direct onCancel
    probe1.rerender(
      <probe1.Host
        saveState={{ state: 'local' }}
        hasOtherContent={true}
        dirtySinceSaved={false}
        enableBeforeUnloadGuard={true}
        valueOverride={{ text: '已保存内容', title: '' }}
      />,
    )
    const cleanUnload2 = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanUnload2)
    expect(cleanUnload2.defaultPrevented).toBe(false)
    await probe1.user.click(probe1.getByRole('button', { name: '取消' }))
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)
    expect(probe1.onCancelSpy).toHaveBeenCalledTimes(3)

    probe1.rerender(
      <probe1.Host
        saveState={{ state: 'synced' }}
        hasOtherContent={true}
        dirtySinceSaved={false}
        enableBeforeUnloadGuard={true}
        valueOverride={{ text: '', title: '' }}
      />,
    )
    const cleanUnload3 = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanUnload3)
    expect(cleanUnload3.defaultPrevented).toBe(false)
    await probe1.user.click(probe1.getByRole('button', { name: '取消' }))
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)
    expect(probe1.onCancelSpy).toHaveBeenCalledTimes(4)
  })

  test('REQ-N05-01 #2: aligns CRLF raw text with DOM LF coordinates across native paste, clipboard paste, symbol insert, and caret restore', async () => {
    // 1. Native paste select-all [0, 3] on '甲\r\n乙' -> '丙' (NOT '丙乙')
    const p1 = renderControlledQuickNote({
      initialValue: { text: '甲\r\n乙' },
    })
    const ta1 = p1.getByLabelText('实验快记正文') as HTMLTextAreaElement
    expect(ta1.value).toBe('甲\n乙')
    expect(ta1.value.length).toBe(3)
    ta1.focus()
    ta1.setSelectionRange(0, 3)
    fireEvent.paste(ta1, {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? '丙' : ''),
      },
    })
    expect(p1.onChangeSpy).toHaveBeenLastCalledWith({ text: '丙' })
    expect(p1.getLatestValue().text).toBe('丙')
    expect(ta1.selectionStart).toBe(1)
    expect(ta1.selectionEnd).toBe(1)
    p1.unmount()

    // 2. Native paste partial selection [2, 3] ('乙') on '甲\r\n乙' -> preserves '甲\r\n' => '甲\r\n丙'
    const p2 = renderControlledQuickNote({
      initialValue: { text: '甲\r\n乙' },
    })
    const ta2 = p2.getByLabelText('实验快记正文') as HTMLTextAreaElement
    ta2.focus()
    ta2.setSelectionRange(2, 3)
    fireEvent.paste(ta2, {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? '丙' : ''),
      },
    })
    expect(p2.onChangeSpy).toHaveBeenLastCalledWith({ text: '甲\r\n丙' })
    expect(p2.getLatestValue().text).toBe('甲\r\n丙')
    expect(ta2.selectionStart).toBe(3)
    expect(ta2.selectionEnd).toBe(3)
    p2.unmount()

    // 3. Clipboard button paste select-all [0, 3] on '甲\r\n乙' -> '丙'
    const p3 = renderControlledQuickNote({
      initialValue: { text: '甲\r\n乙' },
    })
    const readTextMock = vi.fn<() => Promise<string>>().mockResolvedValue('丙')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: readTextMock },
    })
    const ta3 = p3.getByLabelText('实验快记正文') as HTMLTextAreaElement
    ta3.focus()
    ta3.setSelectionRange(0, 3)
    await p3.user.click(p3.getByRole('button', { name: '粘贴剪贴板' }))
    await waitFor(() => expect(p3.getLatestValue().text).toBe('丙'))
    expect(p3.onChangeSpy).toHaveBeenLastCalledWith({ text: '丙' })
    expect(ta3.selectionStart).toBe(1)
    expect(ta3.selectionEnd).toBe(1)
    p3.unmount()

    // 4. Scientific symbol '℃' insert at DOM offset 1 (after '甲') -> '甲℃\r\n乙' with DOM caret 2
    const p4 = renderControlledQuickNote({
      initialValue: { text: '甲\r\n乙' },
    })
    const ta4 = p4.getByLabelText('实验快记正文') as HTMLTextAreaElement
    ta4.focus()
    ta4.setSelectionRange(1, 1)
    await p4.user.click(p4.getByRole('button', { name: '插入摄氏度 ℃' }))
    expect(p4.onChangeSpy).toHaveBeenLastCalledWith({ text: '甲℃\r\n乙' })
    expect(p4.getLatestValue().text).toBe('甲℃\r\n乙')
    expect(ta4.selectionStart).toBe(2)
    expect(ta4.selectionEnd).toBe(2)
    p4.unmount()

    // 5. Scientific symbol '℃' insert at DOM offset 2 (before '乙') -> '甲\r\n℃乙' with DOM caret 3
    const p5 = renderControlledQuickNote({
      initialValue: { text: '甲\r\n乙' },
    })
    const ta5 = p5.getByLabelText('实验快记正文') as HTMLTextAreaElement
    ta5.focus()
    ta5.setSelectionRange(2, 2)
    await p5.user.click(p5.getByRole('button', { name: '插入摄氏度 ℃' }))
    expect(p5.onChangeSpy).toHaveBeenLastCalledWith({ text: '甲\r\n℃乙' })
    expect(p5.getLatestValue().text).toBe('甲\r\n℃乙')
    expect(ta5.selectionStart).toBe(3)
    expect(ta5.selectionEnd).toBe(3)
  })

  test('REQ-N05-01 #3: invalidates delayed clipboard.readText() on cancel/discard AND direct cancel while keeping the SAME draftKey mounted', async () => {
    const delayedClip1 = createDeferred<string>()
    const delayedClip2 = createDeferred<string>()
    const delayedClip3 = createDeferred<string>()
    const readTextMock = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => delayedClip1.promise)
      .mockImplementationOnce(() => delayedClip2.promise)
      .mockImplementationOnce(() => delayedClip3.promise)

    const onChangeSpy = vi.fn<(next: QuickNoteValue) => void>()
    const onDiscardSpy = vi.fn<(current: QuickNoteValue) => void>()
    const onCancelSpy = vi.fn<(current: QuickNoteValue) => void>()
    const user = userEvent.setup()

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: readTextMock },
    })

    function SameDraftKeyHost() {
      const [val, setVal] = useState<QuickNoteValue>({ text: '原有未保存内容' })
      const [saveState, setSaveState] = useState<SaveState>({ state: 'unsaved' })

      return (
        <StrictMode>
          <QuickNoteView
            draftKey="same-mounted-draft"
            value={val}
            onChange={(next) => {
              setVal(next)
              onChangeSpy(next)
            }}
            saveState={saveState}
            onDiscard={(cur) => {
              onDiscardSpy(cur)
              setVal({ text: '' })
              setSaveState({ state: 'unsaved' })
            }}
            onCancel={(cur) => {
              onCancelSpy(cur)
              setVal({ text: '' })
            }}
          />
        </StrictMode>
      )
    }

    render(<SameDraftKeyHost />)

    const pasteBtn = screen.getByRole('button', { name: '粘贴剪贴板' }) as HTMLButtonElement
    const textarea = screen.getByLabelText('实验快记正文') as HTMLTextAreaElement

    // Path A: pending readText() invalidated by 取消 -> 放弃未保存内容 on the SAME draftKey
    await user.click(pasteBtn)
    expect(readTextMock).toHaveBeenCalledTimes(1)
    expect(pasteBtn.disabled).toBe(true)

    await user.click(screen.getByRole('button', { name: '取消' }))
    await user.click(screen.getByRole('button', { name: '放弃未保存内容' }))
    expect(onDiscardSpy).toHaveBeenCalledTimes(1)
    expect(onCancelSpy).toHaveBeenCalledTimes(1)
    expect(textarea.value).toBe('')
    expect(pasteBtn.disabled).toBe(false)

    // Resolving delayed readText() afterwards MUST invoke onChange 0 times and never backfill
    await act(async () => {
      delayedClip1.resolve('迟到的剪贴板回填文本')
      await delayedClip1.promise
    })
    expect(onChangeSpy).toHaveBeenCalledTimes(0)
    expect(textarea.value).toBe('')
    expect(screen.queryByText(/已粘贴/)).toBeNull()

    // Path B: pending readText() invalidated by direct 取消 (empty draft, no dialog) on SAME draftKey
    await user.click(pasteBtn)
    expect(readTextMock).toHaveBeenCalledTimes(2)
    expect(pasteBtn.disabled).toBe(true)

    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false)
    expect(onCancelSpy).toHaveBeenCalledTimes(2)
    expect(pasteBtn.disabled).toBe(false)

    await act(async () => {
      delayedClip2.resolve('直接取消后不应回填')
      await delayedClip2.promise
    })
    expect(onChangeSpy).toHaveBeenCalledTimes(0)
    expect(textarea.value).toBe('')
    expect(screen.queryByText(/已粘贴/)).toBeNull()

    // Path C: rejected delayed readText() after direct 取消 also emits 0 error notices
    await user.click(pasteBtn)
    expect(readTextMock).toHaveBeenCalledTimes(3)
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancelSpy).toHaveBeenCalledTimes(3)

    await act(async () => {
      delayedClip3.reject(new Error('NotAllowedError'))
      await Promise.resolve()
    })
    expect(onChangeSpy).toHaveBeenCalledTimes(0)
    expect(screen.queryByText(/未能读取剪贴板/)).toBeNull()
  })
})
