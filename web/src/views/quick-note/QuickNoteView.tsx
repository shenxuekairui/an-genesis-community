import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type { SaveState } from '../../../../contracts/core.ts'
import { Dialog, PasteIcon, SaveStatus } from '../../ui/index.ts'
import {
  MAX_QUICK_NOTE_TITLE_LENGTH,
  SCIENTIFIC_SYMBOLS,
  SCIENTIFIC_SYMBOL_LABELS,
  computeKeyboardInset,
  countCodePoints,
  countTextLines,
  hasUnpersistedQuickNoteContent,
  insertTextAtDomSelection,
  isImeProtectedKeyEvent,
  mapQuickNoteError,
  mapRawOffsetToDomOffset,
  normalizePastedText,
  sanitizeQuickNoteSaveState,
  validateQuickNote,
  type QuickNoteSubmission,
  type QuickNoteValidationError,
  type QuickNoteValue,
  type ScientificSymbol,
} from './quick-note-state.ts'
import styles from './quick-note.module.css'

export type QuickNoteViewProps = {
  value: QuickNoteValue
  onChange: (next: QuickNoteValue) => void
  saveState: SaveState
  saveDetail?: string | undefined
  draftKey?: string | number | undefined
  hasOtherContent?: boolean | undefined
  dirtySinceSaved?: boolean | undefined
  offline?: boolean | undefined
  disabled?: boolean | undefined
  heading?: string | undefined
  /** The surrounding editor supplies its own save status and primary action. */
  embedded?: boolean | undefined
  captureTools?: ReactNode
  submitLabel?: string | undefined
  showTitleByDefault?: boolean | undefined
  onSubmit?: ((submission: QuickNoteSubmission) => Promise<void> | void) | undefined
  onCancel?: ((current: QuickNoteValue) => void) | undefined
  onDiscard?: ((current: QuickNoteValue) => void) | undefined
  onRetry?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
  onPasteImageFiles?: ((files: readonly File[]) => void) | undefined
  enableBeforeUnloadGuard?: boolean | undefined
}

type PasteNoticeState = {
  tone: 'info' | 'warn'
  text: string
}

function shouldExpandTitleInitially(
  showTitleByDefault: boolean,
  title: string | undefined,
): boolean {
  return showTitleByDefault || Boolean(title && title.length > 0)
}

function normalizeDomTextareaValue(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function extractClipboardImageFiles(clipboard: DataTransfer): File[] {
  const images: File[] = []
  if (clipboard.files && clipboard.files.length > 0) {
    for (const file of Array.from(clipboard.files)) {
      if (file.type.startsWith('image/')) {
        images.push(file)
      }
    }
    return images
  }
  if (clipboard.items && clipboard.items.length > 0) {
    for (const item of Array.from(clipboard.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile()
        if (file) images.push(file)
      }
    }
  }
  return images
}

export function QuickNoteView({
  value,
  onChange,
  saveState,
  saveDetail,
  draftKey,
  hasOtherContent = false,
  dirtySinceSaved,
  offline = false,
  disabled = false,
  heading = '快速文字记录',
  embedded = false,
  captureTools,
  submitLabel = '保存草稿',
  showTitleByDefault = false,
  onSubmit,
  onCancel,
  onDiscard,
  onRetry,
  onInspectConflict,
  onPasteImageFiles,
  enableBeforeUnloadGuard = false,
}: QuickNoteViewProps) {
  const [trackedDraftKey, setTrackedDraftKey] = useState(draftKey)
  const [showTitle, setShowTitle] = useState<boolean>(() =>
    shouldExpandTitleInitially(showTitleByDefault, value.title),
  )
  const [validationError, setValidationError] = useState<QuickNoteValidationError | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitNotice, setSubmitNotice] = useState<string | null>(null)
  const [pasteNotice, setPasteNotice] = useState<PasteNoticeState | null>(null)
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [readingClipboard, setReadingClipboard] = useState(false)
  const [imeComposing, setImeComposing] = useState(false)
  const [keyboardInsetPx, setKeyboardInsetPx] = useState(0)
  const [announcement, setAnnouncement] = useState<{ text: string, seq: number }>({
    text: '',
    seq: 0,
  })

  // Strictly mirrored inside useLayoutEffect / event handlers — zero render-phase ref writes.
  const activeDraftKeyRef = useRef(draftKey)
  const epochRef = useRef(0)
  const clipboardOpSeqRef = useRef(0)
  const submittingRef = useRef(false)
  const readingClipboardRef = useRef(false)
  const disabledRef = useRef(disabled)
  const onChangeRef = useRef(onChange)
  const mountedRef = useRef(true)
  const latestValueRef = useRef(value)
  const imeComposingRef = useRef(false)
  const lastCompositionEndAtRef = useRef<number | null>(null)
  const pendingCaretRef = useRef<{
    caret: number
    expectedDomText: string
    expectedRawText: string
  } | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const errorAlertRef = useRef<HTMLDivElement>(null)
  const cancelBtnRef = useRef<HTMLButtonElement>(null)
  const keepEditingBtnRef = useRef<HTMLButtonElement>(null)

  const headingId = useId()
  const textareaId = useId()
  const textareaHintId = useId()
  const textErrorId = useId()
  const titleInputId = useId()
  const titleHintId = useId()
  const titleErrorId = useId()
  const missingPortHintId = useId()

  const hasTextOrTitle = value.text.length > 0 || (value.title ?? '').length > 0
  const isUnpersistedState =
    saveState.state === 'unsaved' || (saveState.state === 'failed' && !saveState.localCopy)
  const hasUnpersisted = hasUnpersistedQuickNoteContent(value, saveState, {
    dirtySinceSaved,
    hasOtherContent,
  })

  // Synchronous render-phase reset on draftKey switch (StrictMode-pure: state updates only).
  if (!Object.is(trackedDraftKey, draftKey)) {
    setTrackedDraftKey(draftKey)
    setShowTitle(shouldExpandTitleInitially(showTitleByDefault, value.title))
    setValidationError(null)
    setSubmitError(null)
    setSubmitNotice(null)
    setPasteNotice(null)
    setLeaveDialogOpen(false)
    setSubmitting(false)
    setReadingClipboard(false)
    setImeComposing(false)
    setAnnouncement({ text: '', seq: 0 })
  } else if (leaveDialogOpen && (!hasUnpersisted || disabled || submitting)) {
    setLeaveDialogOpen(false)
  }

  useLayoutEffect(() => {
    latestValueRef.current = value
  }, [value])

  useLayoutEffect(() => {
    disabledRef.current = disabled
    if (disabled) {
      clipboardOpSeqRef.current += 1
      if (readingClipboardRef.current) {
        readingClipboardRef.current = false
        setReadingClipboard(false)
      }
    }
  }, [disabled])

  useLayoutEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  useLayoutEffect(() => {
    if (!Object.is(activeDraftKeyRef.current, draftKey)) {
      activeDraftKeyRef.current = draftKey
      epochRef.current += 1
      clipboardOpSeqRef.current += 1
      submittingRef.current = false
      readingClipboardRef.current = false
      imeComposingRef.current = false
      lastCompositionEndAtRef.current = null
      pendingCaretRef.current = null
    }
  }, [draftKey])

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current += 1
      clipboardOpSeqRef.current += 1
      submittingRef.current = false
      readingClipboardRef.current = false
      pendingCaretRef.current = null
    }
  }, [])

  // Restore caret synchronously right after React commits inserted symbol / pasted text.
  useLayoutEffect(() => {
    const pending = pendingCaretRef.current
    if (pending === null) return
    pendingCaretRef.current = null
    const node = textareaRef.current
    if (
      !node ||
      !node.isConnected ||
      (node.value !== pending.expectedDomText && node.value !== pending.expectedRawText)
    ) {
      return
    }
    node.focus()
    const clamped = Math.max(0, Math.min(node.value.length, pending.caret))
    if (typeof node.setSelectionRange === 'function') {
      node.setSelectionRange(clamped, clamped)
    }
  }, [value.text])

  // Subscribe to visualViewport for mobile virtual keyboard avoidance.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const vv = window.visualViewport
    if (!vv) {
      setKeyboardInsetPx(0)
      return
    }

    const updateInset = () => {
      const nextInset = computeKeyboardInset(
        { height: vv.height, offsetTop: vv.offsetTop },
        window.innerHeight,
      )
      setKeyboardInsetPx((prev) => (prev === nextInset ? prev : nextInset))
    }

    updateInset()
    vv.addEventListener('resize', updateInset)
    vv.addEventListener('scroll', updateInset)
    window.addEventListener('resize', updateInset)

    return () => {
      vv.removeEventListener('resize', updateInset)
      vv.removeEventListener('scroll', updateInset)
      window.removeEventListener('resize', updateInset)
    }
  }, [])

  useEffect(() => {
    if (!enableBeforeUnloadGuard || !hasUnpersisted || typeof window === 'undefined') return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [enableBeforeUnloadGuard, hasUnpersisted])

  const sanitizedSaveState = sanitizeQuickNoteSaveState(saveState, saveDetail)
  const textCodePoints = countCodePoints(value.text)
  const textLineCount = countTextLines(value.text)
  const titleText = value.title ?? ''
  const titleCodePoints = countCodePoints(titleText)
  const isReadOnly = submitting || disabled
  const hasSubmitPort = typeof onSubmit === 'function'
  const hasCancelPort = Boolean(onCancel || onDiscard)
  const currentValidation = validateQuickNote(value, { allowEmptyText: hasOtherContent })
  const canSaveFromDialog = hasSubmitPort && !disabled && !submitting && currentValidation.ok
  const showSubmitNotice =
    submitNotice !== null &&
    saveState.state !== 'failed' &&
    saveState.state !== 'conflict' &&
    dirtySinceSaved !== true
  const showUnsavedEditsNotice = hasUnpersisted && !isUnpersistedState
  const showOtherContentUnsavedNotice =
    hasOtherContent && !hasTextOrTitle && isUnpersistedState

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function clearTransientFeedback() {
    setValidationError(null)
    setSubmitError(null)
    setSubmitNotice(null)
  }

  function invalidatePendingClipboardRead() {
    clipboardOpSeqRef.current += 1
    if (readingClipboardRef.current) {
      readingClipboardRef.current = false
      setReadingClipboard(false)
    }
  }

  function scheduleOrApplyCaret(
    node: HTMLTextAreaElement | null,
    currentText: string,
    nextText: string,
    nextDomCaret: number,
  ) {
    if (nextText === currentText) {
      pendingCaretRef.current = null
      if (node && node.isConnected) {
        node.focus()
        const clamped = Math.max(0, Math.min(node.value.length, nextDomCaret))
        if (typeof node.setSelectionRange === 'function') {
          node.setSelectionRange(clamped, clamped)
        }
      }
      return
    }
    pendingCaretRef.current = {
      caret: nextDomCaret,
      expectedDomText: normalizeDomTextareaValue(nextText),
      expectedRawText: nextText,
    }
  }

  function handleCompositionStart() {
    imeComposingRef.current = true
    setImeComposing(true)
  }

  function handleCompositionEnd(
    event: CompositionEvent<HTMLTextAreaElement | HTMLInputElement>,
  ) {
    imeComposingRef.current = false
    setImeComposing(false)
    // Modern Web Guidance: always record event.timeStamp, never Date.now().
    lastCompositionEndAtRef.current = event.nativeEvent.timeStamp
  }

  function handleInputBlur() {
    imeComposingRef.current = false
    setImeComposing(false)
  }

  function isKeyEventImeProtected(
    event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>,
  ): boolean {
    const native = event.nativeEvent
    return isImeProtectedKeyEvent(
      {
        key: event.key,
        isComposing: Boolean(native.isComposing || imeComposingRef.current),
        keyCode: native.keyCode,
        timeStamp: native.timeStamp,
      },
      lastCompositionEndAtRef.current,
    )
  }

  async function performSubmit() {
    if (disabled || !onSubmit || submittingRef.current) return

    const validation = validateQuickNote(value, { allowEmptyText: hasOtherContent })
    if (!validation.ok) {
      setValidationError(validation.error)
      setSubmitError(null)
      setSubmitNotice(null)

      if (validation.error.field === 'title') {
        if (!showTitle) {
          const epochAtStart = epochRef.current
          setShowTitle(true)
          if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => {
              if (!mountedRef.current || epochRef.current !== epochAtStart) return
              titleInputRef.current?.focus()
            })
          }
        } else {
          titleInputRef.current?.focus()
        }
      } else {
        textareaRef.current?.focus()
      }
      return
    }

    invalidatePendingClipboardRead()

    const scopeAtStart = activeDraftKeyRef.current
    const epochAtStart = epochRef.current

    submittingRef.current = true
    setSubmitting(true)
    setValidationError(null)
    setSubmitError(null)
    setSubmitNotice(null)

    try {
      await onSubmit(validation.submission)
      if (
        !mountedRef.current ||
        !Object.is(activeDraftKeyRef.current, scopeAtStart) ||
        epochRef.current !== epochAtStart
      ) {
        return
      }
      const confirmation = '已提交至草稿端口，请以保存状态为准。'
      setSubmitNotice(confirmation)
    } catch (error) {
      if (
        !mountedRef.current ||
        !Object.is(activeDraftKeyRef.current, scopeAtStart) ||
        epochRef.current !== epochAtStart
      ) {
        return
      }
      const mapped = mapQuickNoteError(error)
      setSubmitError(mapped.message)
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
          if (!mountedRef.current || epochRef.current !== epochAtStart) return
          if (errorAlertRef.current && errorAlertRef.current.isConnected) {
            errorAlertRef.current.focus()
          } else {
            textareaRef.current?.focus()
          }
        })
      } else {
        errorAlertRef.current?.focus()
      }
    } finally {
      if (
        mountedRef.current &&
        Object.is(activeDraftKeyRef.current, scopeAtStart) &&
        epochRef.current === epochAtStart
      ) {
        submittingRef.current = false
        setSubmitting(false)
      }
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void performSubmit()
  }

  function handleTextareaKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter') return
    // Plain Enter ALWAYS inserts a newline in the multiline textarea.
    if (!event.ctrlKey && !event.metaKey) return

    event.preventDefault()
    if (isKeyEventImeProtected(event)) return
    if (disabled || submittingRef.current || !onSubmit) return
    void performSubmit()
  }

  function handleTitleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (isKeyEventImeProtected(event)) return
    textareaRef.current?.focus()
  }

  function handleTextChange(nextText: string) {
    if (isReadOnly || submittingRef.current) return
    invalidatePendingClipboardRead()
    pendingCaretRef.current = null
    clearTransientFeedback()
    setPasteNotice(null)
    const nextValue: QuickNoteValue =
      value.title !== undefined ? { text: nextText, title: value.title } : { text: nextText }
    onChange(nextValue)
  }

  function handleTitleChange(nextTitle: string) {
    if (isReadOnly || submittingRef.current) return
    clearTransientFeedback()
    onChange({ text: value.text, title: nextTitle })
  }

  function handleInsertSymbol(symbol: ScientificSymbol) {
    if (isReadOnly || submittingRef.current) return
    invalidatePendingClipboardRead()
    const node = textareaRef.current
    const fallbackEnd = mapRawOffsetToDomOffset(value.text, value.text.length)
    const domStart = node?.selectionStart ?? fallbackEnd
    const domEnd = node?.selectionEnd ?? fallbackEnd
    const { nextText, nextDomCaret } = insertTextAtDomSelection(
      value.text,
      domStart,
      domEnd,
      symbol,
    )

    clearTransientFeedback()
    scheduleOrApplyCaret(node, value.text, nextText, nextDomCaret)
    if (nextText !== value.text) {
      node?.focus()
    }

    const nextValue: QuickNoteValue =
      value.title !== undefined ? { text: nextText, title: value.title } : { text: nextText }
    onChange(nextValue)
    announce(`已插入符号 ${symbol}`)
  }

  function handleTextareaPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (isReadOnly || submittingRef.current) {
      event.preventDefault()
      return
    }
    const clipboard = event.clipboardData
    if (!clipboard) return

    const imageFiles = extractClipboardImageFiles(clipboard)
    const rawText = clipboard.getData('text/plain')

    if (imageFiles.length > 0 && onPasteImageFiles) {
      onPasteImageFiles(imageFiles)
      const imageNotice = `已将剪贴板中的 ${imageFiles.length} 张图片交由附件区处理，文字内容已保留。`
      setPasteNotice({ tone: 'info', text: imageNotice })
      if (!rawText) {
        event.preventDefault()
        return
      }
    }

    if (!rawText) return

    event.preventDefault()
    invalidatePendingClipboardRead()
    const normalized = normalizePastedText(rawText)
    const node = event.currentTarget
    const fallbackEnd = mapRawOffsetToDomOffset(value.text, value.text.length)
    const domStart = node.selectionStart ?? fallbackEnd
    const domEnd = node.selectionEnd ?? fallbackEnd
    const { nextText, nextDomCaret } = insertTextAtDomSelection(
      value.text,
      domStart,
      domEnd,
      normalized.text,
    )

    clearTransientFeedback()
    scheduleOrApplyCaret(node, value.text, nextText, nextDomCaret)

    const nextValue: QuickNoteValue =
      value.title !== undefined ? { text: nextText, title: value.title } : { text: nextText }
    onChange(nextValue)

    if (normalized.hasForbiddenUnicode) {
      const warnText = '已粘贴文字，但检测到无效控制字符，原内容已保留，保存前请修正。'
      setPasteNotice({ tone: 'warn', text: warnText })
    } else if (imageFiles.length === 0 || !onPasteImageFiles) {
      const infoText = `已粘贴 ${countCodePoints(normalized.text)} 字符（${normalized.lineCount} 行）。`
      setPasteNotice({ tone: 'info', text: infoText })
    }
  }

  async function handleClipboardButtonClick() {
    if (isReadOnly || submittingRef.current || disabledRef.current || readingClipboardRef.current) {
      return
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.clipboard ||
      typeof navigator.clipboard.readText !== 'function'
    ) {
      const fallbackText =
        '当前环境不支持一键读取剪贴板，原输入已保留，请长按输入框或使用系统粘贴。'
      setPasteNotice({ tone: 'warn', text: fallbackText })
      textareaRef.current?.focus()
      return
    }

    const keyAtStart = activeDraftKeyRef.current
    const epochAtStart = epochRef.current
    const startedClipSeq = ++clipboardOpSeqRef.current
    const textAtStart = latestValueRef.current.text
    const nodeAtStart = textareaRef.current
    const capturedDomStart = nodeAtStart ? nodeAtStart.selectionStart : null
    const capturedDomEnd = nodeAtStart ? nodeAtStart.selectionEnd : null

    readingClipboardRef.current = true
    setReadingClipboard(true)

    try {
      const raw = await navigator.clipboard.readText()
      if (
        !mountedRef.current ||
        !Object.is(activeDraftKeyRef.current, keyAtStart) ||
        epochRef.current !== epochAtStart ||
        clipboardOpSeqRef.current !== startedClipSeq ||
        submittingRef.current ||
        disabledRef.current
      ) {
        return
      }

      if (!raw) {
        const emptyText = '剪贴板中暂无可粘贴的文字，当前输入已保留。'
        setPasteNotice({ tone: 'info', text: emptyText })
        textareaRef.current?.focus()
        return
      }

      const normalized = normalizePastedText(raw)
      const latest = latestValueRef.current
      const node = textareaRef.current
      const fallbackEnd = mapRawOffsetToDomOffset(latest.text, latest.text.length)
      const useCapturedSelection = latest.text === textAtStart && capturedDomStart !== null && capturedDomEnd !== null
      const domStart = useCapturedSelection
        ? capturedDomStart
        : (node?.selectionStart ?? fallbackEnd)
      const domEnd = useCapturedSelection
        ? capturedDomEnd
        : (node?.selectionEnd ?? fallbackEnd)
      const { nextText, nextDomCaret } = insertTextAtDomSelection(
        latest.text,
        domStart,
        domEnd,
        normalized.text,
      )

      clearTransientFeedback()
      scheduleOrApplyCaret(node, latest.text, nextText, nextDomCaret)

      const nextValue: QuickNoteValue =
        latest.title !== undefined ? { text: nextText, title: latest.title } : { text: nextText }
      onChangeRef.current(nextValue)

      if (normalized.hasForbiddenUnicode) {
        const warnText = '已粘贴剪贴板文字，但检测到无效控制字符，原内容已保留，保存前请修正。'
        setPasteNotice({ tone: 'warn', text: warnText })
      } else {
        const infoText = `已粘贴 ${countCodePoints(normalized.text)} 字符（${normalized.lineCount} 行）。`
        setPasteNotice({ tone: 'info', text: infoText })
      }
    } catch {
      if (
        !mountedRef.current ||
        !Object.is(activeDraftKeyRef.current, keyAtStart) ||
        epochRef.current !== epochAtStart ||
        clipboardOpSeqRef.current !== startedClipSeq ||
        submittingRef.current ||
        disabledRef.current
      ) {
        return
      }
      const deniedText =
        '未能读取剪贴板（可能未授予权限），原输入已保留，请长按输入框或使用系统粘贴。'
      setPasteNotice({ tone: 'warn', text: deniedText })
      textareaRef.current?.focus()
    } finally {
      if (
        mountedRef.current &&
        Object.is(activeDraftKeyRef.current, keyAtStart) &&
        epochRef.current === epochAtStart &&
        clipboardOpSeqRef.current === startedClipSeq
      ) {
        readingClipboardRef.current = false
        setReadingClipboard(false)
      }
    }
  }

  function handleCancelClick() {
    if (!hasCancelPort || disabled || submitting || submittingRef.current) return
    invalidatePendingClipboardRead()
    if (hasUnpersisted) {
      if (
        typeof document !== 'undefined' &&
        (document.activeElement === document.body ||
          !(document.activeElement instanceof HTMLElement))
      ) {
        cancelBtnRef.current?.focus()
      }
      setLeaveDialogOpen(true)
      return
    }
    onCancel?.(value)
  }

  function handleDialogClose() {
    setLeaveDialogOpen(false)
  }

  function handleKeepEditing() {
    setLeaveDialogOpen(false)
  }

  function handleSaveFromDialog() {
    if (disabled || submitting || submittingRef.current || !hasUnpersisted) return
    setLeaveDialogOpen(false)
    void performSubmit()
  }

  function handleConfirmDiscard() {
    if (disabled || submitting || submittingRef.current || !hasUnpersisted) return
    invalidatePendingClipboardRead()
    setLeaveDialogOpen(false)
    onDiscard?.(value)
    onCancel?.(value)
  }

  const textareaDescribedBy = [
    textareaHintId,
    validationError?.field === 'text' ? textErrorId : null,
  ]
    .filter((id): id is string => id !== null)
    .join(' ')

  const titleDescribedBy = [
    titleHintId,
    validationError?.field === 'title' ? titleErrorId : null,
  ]
    .filter((id): id is string => id !== null)
    .join(' ')

  const rootStyle = {
    '--eln-kb-inset': `${keyboardInsetPx}px`,
  } as CSSProperties

  return (
    <section
      className={styles.root}
      aria-labelledby={embedded ? undefined : headingId}
      aria-label={embedded ? heading : undefined}
      data-embedded={embedded ? 'true' : undefined}
      style={rootStyle}
      data-testid="quick-note-view"
      data-keyboard-inset={String(keyboardInsetPx)}
    >
      <form className={styles.panel} onSubmit={handleFormSubmit} noValidate>
        <div className={styles.panelBody}>
          <header className={styles.header}>
            <div className={styles.headerTop}>
              {embedded ? (
                <label htmlFor={textareaId} className={styles.fieldLabel}>实验快记正文</label>
              ) : (
                <h2 id={headingId} className={styles.title}>{heading}</h2>
              )}
              <button
                type="button"
                className={styles.titleToggleBtn}
                aria-expanded={showTitle}
                aria-label={embedded && !showTitle && !titleText.trim() ? '添加标题' : undefined}
                disabled={disabled || submitting}
                onClick={() => {
                  setShowTitle((prev) => !prev)
                }}
              >
                {showTitle
                  ? '收起标题'
                  : titleText.trim().length > 0
                    ? '展开已填标题'
                    : embedded ? '＋ 添加标题' : '添加可选标题'}
              </button>
            </div>

            {!embedded && (
              <SaveStatus
                value={sanitizedSaveState.value}
                detail={sanitizedSaveState.detail}
                onRetry={onRetry}
                onInspectConflict={onInspectConflict}
              />
            )}

            {showUnsavedEditsNotice ? (
              <div
                className={styles.warnNotice}
                role="status"
                data-testid="quick-note-unsaved-edits-notice"
              >
                {embedded ? '有新修改，请重新保存。' : '当前有尚未写入本机草稿的新修改，离开前请重新保存。'}
              </div>
            ) : null}

            {showOtherContentUnsavedNotice ? (
              <div
                className={styles.warnNotice}
                role="status"
                data-testid="quick-note-other-content-unsaved-notice"
              >
                {embedded ? '原件尚未保存。' : '当前快记关联的附件或照片尚未写入本机草稿，离开前请先保存。'}
              </div>
            ) : null}

            {offline ? (
              <div className={styles.offlineBanner} role="status">
                离线状态：可继续编写并写入本机草稿，联网后同步。
              </div>
            ) : null}
          </header>

          {showTitle ? (
            <div className={styles.fieldGroup}>
              <div className={styles.labelRow}>
                <label htmlFor={titleInputId} className={styles.fieldLabel}>
                  可选标题
                </label>
                <span className={styles.counter} data-testid="quick-note-title-counter">
                  {titleCodePoints} / {MAX_QUICK_NOTE_TITLE_LENGTH}
                </span>
              </div>
              <input
                ref={titleInputRef}
                id={titleInputId}
                type="text"
                className={styles.titleInput}
                value={titleText}
                readOnly={isReadOnly}
                enterKeyHint="next"
                autoComplete="off"
                placeholder={embedded ? '例如 Cu 催化剂' : '可选，例如：Cu 催化剂 CV 首圈现象（不超过 255 字）'}
                aria-invalid={validationError?.field === 'title' ? 'true' : undefined}
                aria-describedby={titleDescribedBy}
                data-ime-composing={imeComposing ? 'true' : 'false'}
                onChange={(event) => handleTitleChange(event.target.value)}
                onKeyDown={handleTitleKeyDown}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={handleCompositionEnd}
                onBlur={handleInputBlur}
              />
              <p id={titleHintId} className={styles.fieldHint}>
                标题为可选项，留空也可直接保存；按回车将移至正文输入区。
              </p>
              {validationError?.field === 'title' ? (
                <p id={titleErrorId} className={styles.fieldError} role="alert">
                  {validationError.message}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className={styles.fieldGroup}>
            {!embedded && (
              <div className={styles.labelRow}>
                <label htmlFor={textareaId} className={styles.fieldLabel}>
                  实验快记正文
                </label>
                <span className={styles.counter} data-testid="quick-note-counter">
                  {textCodePoints} 字符 · {textLineCount} 行
                </span>
              </div>
            )}

            <textarea
              ref={textareaRef}
              id={textareaId}
              className={styles.textarea}
              value={normalizeDomTextareaValue(value.text)}
              readOnly={isReadOnly}
              enterKeyHint="enter"
              spellCheck={true}
              autoCapitalize="sentences"
              placeholder={embedded ? '记下实验现象、样品编号或读数…' : '记下实验现象、样品编号、温度/电位读数，或直接粘贴多行文字…'}
              aria-invalid={validationError?.field === 'text' ? 'true' : undefined}
              aria-describedby={textareaDescribedBy}
              data-ime-composing={imeComposing ? 'true' : 'false'}
              onChange={(event) => handleTextChange(event.target.value)}
              onKeyDown={handleTextareaKeyDown}
              onPaste={handleTextareaPaste}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onBlur={handleInputBlur}
            />

            <p id={textareaHintId} className={styles.fieldHint}>
              支持多行文字、中文输入与科学符号；回车换行，Ctrl/Cmd+Enter 快速提交。
            </p>

            {validationError?.field === 'text' ? (
              <p id={textErrorId} className={styles.fieldError} role="alert">
                {validationError.message}
              </p>
            ) : null}
          </div>

          {captureTools}

          <div className={styles.assistBar}>
            <div className={styles.symbolGroup} role="group" aria-label="常用实验符号">
              {SCIENTIFIC_SYMBOLS.map((symbol) => (
                <button
                  key={symbol}
                  type="button"
                  className={styles.symbolBtn}
                  aria-label={SCIENTIFIC_SYMBOL_LABELS[symbol]}
                  disabled={isReadOnly}
                  onMouseDown={(event) => {
                    event.preventDefault()
                  }}
                  onClick={() => handleInsertSymbol(symbol)}
                >
                  {symbol}
                </button>
              ))}
            </div>

            <button
              type="button"
              className={styles.pasteBtn}
              disabled={isReadOnly || readingClipboard}
              aria-busy={readingClipboard ? 'true' : undefined}
              onMouseDown={(event) => {
                event.preventDefault()
              }}
              onClick={() => {
                void handleClipboardButtonClick()
              }}
            >
              <PasteIcon size={16} />
              <span>粘贴剪贴板</span>
            </button>
            {embedded && (
              <span className={styles.counter} data-testid="quick-note-counter">
                {textCodePoints} 字符 · {textLineCount} 行
              </span>
            )}
          </div>

          {pasteNotice ? (
            <div
              className={
                pasteNotice.tone === 'warn' ? styles.warnNotice : styles.infoNotice
              }
              role="status"
            >
              {pasteNotice.text}
            </div>
          ) : null}

          {submitError ? (
            <div
              ref={errorAlertRef}
              tabIndex={-1}
              className={styles.errorAlert}
              role="alert"
            >
              {submitError}
            </div>
          ) : null}

          {showSubmitNotice ? (
            <div className={styles.infoNotice} role="status">
              {submitNotice}
            </div>
          ) : null}

          {!hasSubmitPort ? (
            <p id={missingPortHintId} className={styles.portHint} role="status">
              未接入草稿保存端口，当前仅保留页面输入。
            </p>
          ) : null}
        </div>

        <footer className={styles.stickyFooter} data-testid="quick-note-footer">
          <div className={styles.footerActions}>
            {hasCancelPort ? (
              <button
                ref={cancelBtnRef}
                type="button"
                className={styles.secondaryBtn}
                disabled={disabled || submitting}
                onClick={handleCancelClick}
              >
                取消
              </button>
            ) : null}
            {!embedded && (
              <button
                type="submit"
                className={styles.primaryBtn}
                disabled={disabled || submitting || !hasSubmitPort}
                aria-describedby={!hasSubmitPort ? missingPortHintId : undefined}
              >
                {submitting ? '写入本机草稿中…' : submitLabel}
              </button>
            )}
          </div>
        </footer>
      </form>

      <Dialog
        open={leaveDialogOpen}
        title="离开前确认未保存的快记"
        description={
          hasOtherContent && !hasTextOrTitle
            ? '当前快记关联的附件或照片尚未写入本机草稿，直接离开将放弃本次未保存内容。'
            : dirtySinceSaved && !hasTextOrTitle
              ? '您已修改或清空原有快记内容且尚未重新保存，直接离开将放弃本次更改。'
              : '当前文字尚未写入本机草稿，直接离开将丢失本次输入。'
        }
        onClose={handleDialogClose}
        initialFocusRef={keepEditingBtnRef}
        getFallbackFocusTarget={() => textareaRef.current ?? cancelBtnRef.current}
        footer={
          <div className={styles.dialogFooterActions}>
            <button
              ref={keepEditingBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={disabled || submitting}
              onClick={handleKeepEditing}
            >
              继续编辑
            </button>
            {canSaveFromDialog ? (
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={disabled || submitting}
                onClick={handleSaveFromDialog}
              >
                先保存草稿
              </button>
            ) : null}
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={disabled || submitting}
              onClick={handleConfirmDiscard}
            >
              放弃未保存内容
            </button>
          </div>
        }
      >
        <p className={styles.dialogBodyText}>
          {hasOtherContent && !hasTextOrTitle
            ? '当前正文与标题为空，但关联的附件或照片尚未保存。'
            : dirtySinceSaved && !hasTextOrTitle
              ? '当前正文与标题已清空。'
              : titleCodePoints > 0 && textCodePoints === 0
                ? `已输入标题 ${titleCodePoints} 个字符（正文为空）。`
                : `已输入 ${textCodePoints} 个字符（${textLineCount} 行）。`}
          {canSaveFromDialog
            ? '您可以返回继续编辑、先保存为本机草稿，或确认放弃本次未保存内容。'
            : '您可以返回继续编辑，或确认放弃本次未保存内容。'}
        </p>
      </Dialog>

      <div className="eln-visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {announcement.seq > 0 ? announcement.text : ''}
      </div>
    </section>
  )
}
