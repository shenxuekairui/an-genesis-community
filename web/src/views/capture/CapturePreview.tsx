import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import { validCaptureTime } from '../../../../contracts/directory.ts'
import { CaptureTimeField } from './CaptureTimeField.tsx'
import {
  appendExternalItem,
  appendFileItems,
  buildSubmissionPayload,
  countDuplicateFileNames,
  DEFAULT_CAPTURE_LIMITS,
  formatBytes,
  formatBytesWithExact,
  MAX_EXTERNAL_LOCATOR_LENGTH,
  reconcileItemsWithLimits,
  removeCaptureItem,
  reorderItems,
  replaceFileItem,
  updateFileDecision,
  validateCaptureLimits,
  validateExternalInput,
} from './capture-state.ts'
import type {
  CameraPermissionState,
  CaptureDraftState,
  CaptureEntryOrigin,
  CaptureFileItem,
  CaptureItem,
  CaptureLimits,
  CaptureSubmissionPayload,
  NativeCameraRequest,
} from './types.ts'
import styles from './capture-preview.module.css'
import { AllowDirectory, DirectoryPicker } from './DirectoryPicker.tsx'
import { directoryPath, rememberDirectory } from './directory-entry.ts'
import directoryStyles from './directory-picker.module.css'

export type CapturePreviewProps = {
  // The native notebook has one shared toolbar and stores original files only.
  notebookPreviews?: ReadonlyMap<string, string> | undefined
  onReviewOriginal?: ((id: string, remove?: boolean) => void) | undefined
  notebookFilesButton?: RefObject<HTMLButtonElement | null> | undefined
  value: CaptureDraftState
  onChange: (next: CaptureDraftState) => void
  onSubmit: (payload: CaptureSubmissionPayload) => void
  onCancel: (currentDraft: CaptureDraftState) => void
  limits?: CaptureLimits | undefined
  cameraPermission?: CameraPermissionState | undefined
  onRequestNativeCamera?: ((request: NativeCameraRequest) => void) | undefined
  onRequestNativeAlbum?: (() => void) | undefined
  onRequestNativeFiles?: (() => void) | undefined
  heading?: string | undefined
  submitLabel?: string | undefined
  saving?: boolean | undefined
  disabled?: boolean | undefined
  draftKey?: string | number | undefined
}

const ORIGIN_LABELS: Record<CaptureEntryOrigin, string> = {
  camera: '相机拍摄',
  album: '相册选择',
  file: '文件导入',
  drop: '拖放导入',
  paste: '剪贴板粘贴',
}

function isPreviewableImage(mediaType: string): boolean {
  return mediaType.startsWith('image/')
}

type ExternalErrorState = {
  field: 'locator' | 'device' | 'note'
  message: string
}

type InputSlot = 'camera' | 'album' | 'files' | 'directory' | 'retake'

type RetakeTarget = {
  id: string
  origin: CaptureEntryOrigin
}

type ActivePickBinding = {
  node: HTMLInputElement
  token: number
  draftKey: string | number | undefined
  retakeTarget?: RetakeTarget | null | undefined
}

type SlotGenState = Record<InputSlot, number>

function encodeDraftKeyScope(key: string | number | undefined): string {
  if (key === undefined) return 'u'
  return typeof key === 'number'
    ? `n:${Object.is(key, -0) ? '-0' : String(key)}`
    : `s:${key}`
}

export function CapturePreview({
  notebookFilesButton,
  notebookPreviews,
  onReviewOriginal,
  value,
  onChange,
  onSubmit,
  onCancel,
  limits = DEFAULT_CAPTURE_LIMITS,
  cameraPermission = 'available',
  onRequestNativeCamera,
  onRequestNativeAlbum,
  onRequestNativeFiles,
  heading = '添加到一批记录',
  submitLabel = '确认录入清单',
  saving = false,
  disabled = false,
  draftKey,
}: CapturePreviewProps) {
  const allowDirectory = useContext(AllowDirectory) && !onRequestNativeFiles && !notebookFilesButton
  const checkedLimits = useMemo(() => validateCaptureLimits(limits), [limits])
  const reconciledItems = useMemo(
    () => reconcileItemsWithLimits(value.items, checkedLimits),
    [value.items, checkedLimits],
  )

  const [dragOver, setDragOver] = useState(false)
  const [showExternalForm, setShowExternalForm] = useState(false)
  const [locatorDraft, setLocatorDraft] = useState('')
  const [deviceDraft, setDeviceDraft] = useState('')
  const [noteDraft, setNoteDraft] = useState('')
  const [externalError, setExternalError] = useState<ExternalErrorState | null>(null)
  const [pendingExternalWarning, setPendingExternalWarning] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState<{ text: string, seq: number }>({ text: '', seq: 0 })
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [previewUrls, setPreviewUrls] = useState<Map<string, string>>(() => new Map())
  const [slotGen, setSlotGen] = useState<SlotGenState>({
    camera: 0,
    album: 0,
    files: 0,
    directory: 0,
    retake: 0,
  })
  const [trackedDraftKey, setTrackedDraftKey] = useState(draftKey)
  const [trackedDisabled, setTrackedDisabled] = useState(disabled)

  const currentDraftKeyRef = useRef(draftKey)
  currentDraftKeyRef.current = draftKey
  const lastDraftKeyRef = useRef(draftKey)
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const lastDisabledRef = useRef(disabled)
  const pickTokenSeqRef = useRef(0)
  const activePicksRef = useRef<Record<InputSlot, ActivePickBinding | null>>({
    camera: null,
    album: null,
    files: null,
    directory: null,
    retake: null,
  })

  const cameraInputRef = useRef<HTMLInputElement>(null)
  const albumInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const directoryInputRef = useRef<HTMLInputElement>(null)
  const retakeInputRef = useRef<HTMLInputElement>(null)
  const externalToggleRef = useRef<HTMLButtonElement>(null)
  const filesBtnRef = useRef<HTMLButtonElement>(null)
  const locatorInputRef = useRef<HTMLInputElement>(null)
  const deviceInputRef = useRef<HTMLInputElement>(null)
  const noteInputRef = useRef<HTMLInputElement>(null)
  const buttonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const textId = useId()
  const textErrorId = useId()
  const locatorId = useId()
  const deviceId = useId()
  const noteId = useId()
  const externalErrorId = useId()
  const headingId = useId()
  const directoryHintId = useId()

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function getSlotInputRef(slot: InputSlot) {
    switch (slot) {
      case 'camera':
        return cameraInputRef
      case 'album':
        return albumInputRef
      case 'files':
        return fileInputRef
      case 'directory':
        return directoryInputRef
      case 'retake':
        return retakeInputRef
    }
  }

  function clearActivePicks() {
    activePicksRef.current.camera = null
    activePicksRef.current.album = null
    activePicksRef.current.files = null
    activePicksRef.current.directory = null
    activePicksRef.current.retake = null
  }

  function bumpAllSlotGens() {
    setSlotGen((prev) => ({
      camera: prev.camera + 1,
      album: prev.album + 1,
      files: prev.files + 1,
      directory: prev.directory + 1,
      retake: prev.retake + 1,
    }))
  }

  function invalidatePendingInputs() {
    clearActivePicks()
    bumpAllSlotGens()
  }

  // Synchronously isolate all local per-draft state and remount every hidden file input
  // during render when draftKey switches or disabled activates, so zero stale inputs or
  // fields from draft A can ever commit under draft B or consume draft B's active pick.
  let needsSlotRemount = false

  if (!Object.is(trackedDraftKey, draftKey)) {
    setTrackedDraftKey(draftKey)
    setDragOver(false)
    setShowExternalForm(false)
    setLocatorDraft('')
    setDeviceDraft('')
    setNoteDraft('')
    setExternalError(null)
    setPendingExternalWarning(null)
    setAnnouncement({ text: '', seq: 0 })
    setDraggingId(null)
    setPreviewUrls(new Map())
    needsSlotRemount = true
  }

  if (!Object.is(trackedDisabled, disabled)) {
    setTrackedDisabled(disabled)
    if (disabled) {
      needsSlotRemount = true
    }
  }

  if (needsSlotRemount) {
    bumpAllSlotGens()
  }

  if (!Object.is(lastDraftKeyRef.current, draftKey)) {
    lastDraftKeyRef.current = draftKey
    clearActivePicks()
  }

  if (!Object.is(lastDisabledRef.current, disabled)) {
    lastDisabledRef.current = disabled
    if (disabled) {
      clearActivePicks()
    }
  }

  useEffect(() => {
    return () => {
      clearActivePicks()
    }
  }, [])

  // Time edits and moving a photo leave its bytes untouched. Hold only
  // eligible previews and release them on replacement or draft changes.
  const originals = useRef(new Map<string, { file: File, url: string }>())
  useEffect(() => {
    const cache = originals.current
    return () => {
      for (const { url } of cache.values()) URL.revokeObjectURL?.(url)
      cache.clear()
    }
  }, [draftKey, notebookPreviews])

  // Strictly manage ObjectURL lifecycle inside useEffect for React 19 <StrictMode> safety.
  // NEVER pass non-managed, unconfirmed prompt-threshold, over-hard-limit, or switched-external Files to URL.createObjectURL.
  useEffect(() => {
    if (notebookPreviews) return
    const canCreate =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
    if (!canCreate) {
      setPreviewUrls(new Map())
      return
    }

    const cache = originals.current
    const nextUrls = new Map<string, string>()

    for (const item of reconciledItems) {
      if (
        item.kind !== 'file' ||
        !isPreviewableImage(item.mediaType) ||
        item.limitStatus === 'over_hard_limit' ||
        item.uploadDecision !== 'managed'
      ) {
        continue
      }
      const prior = cache.get(item.id)
      if (prior?.file === item.file) nextUrls.set(item.id, prior.url)
      else {
        if (prior) URL.revokeObjectURL?.(prior.url)
        const url = URL.createObjectURL(item.file)
        cache.set(item.id, { file: item.file, url })
        nextUrls.set(item.id, url)
      }
    }
    for (const [id, { url }] of cache) {
      if (nextUrls.has(id)) continue
      URL.revokeObjectURL?.(url)
      cache.delete(id)
    }
    setPreviewUrls(nextUrls)
  }, [reconciledItems, draftKey, notebookPreviews])

  const duplicateNames = useMemo(() => countDuplicateFileNames(reconciledItems), [reconciledItems])
  const submissionPlan = useMemo(
    () => buildSubmissionPayload(value, checkedLimits),
    [value, checkedLimits],
  )

  const hasPendingExternalDraft =
    locatorDraft.trim().length > 0 ||
    deviceDraft.trim().length > 0 ||
    noteDraft.trim().length > 0

  const textError =
    submissionPlan.invalidTextReason === 'nul'
      ? '正文不能包含空字符（U+0000），原输入已保留请修正后再提交。'
      : submissionPlan.invalidTextReason === 'lone_surrogate'
        ? '正文包含无效的孤立代理码元，原输入已保留请修正后再提交。'
        : null

  const hasContent = value.text.trim().length > 0 || reconciledItems.length > 0
  const hasUnresolvedBlockers =
    submissionPlan.managedFiles.some(file => file.capturedAt !== undefined && !validCaptureTime(file.capturedAt)) ||
    submissionPlan.blockedHardLimitIds.length > 0 ||
    submissionPlan.awaitingPromptIds.length > 0 ||
    submissionPlan.invalidExternalFallbackIds.length > 0 ||
    submissionPlan.invalidTextReason !== null
  const canSubmit = !disabled && hasContent && !hasUnresolvedBlockers
  // Native disabling drops keyboard focus onto the document during a save.
  // Keep the current focus only, without adding a tab stop or re-focusing
  // after the receipt. handleSubmitClick still rejects every busy submission.
  const pendingSave = disabled && saving
  const draftScopeKey = encodeDraftKeyScope(trackedDraftKey)

  function armInput(slot: InputSlot, retakeTarget: RetakeTarget | null = null) {
    if (disabledRef.current || disabled) return

    const inputRef = getSlotInputRef(slot)
    const existingNode = inputRef.current
    const needsFreshNode =
      activePicksRef.current[slot] !== null ||
      (existingNode !== null && existingNode.dataset.pickToken !== undefined)

    if (needsFreshNode) {
      activePicksRef.current[slot] = null
      flushSync(() => {
        setSlotGen((prev) => ({ ...prev, [slot]: prev[slot] + 1 }))
      })
    }

    const node = inputRef.current
    if (!node || !node.isConnected) return

    const token = ++pickTokenSeqRef.current
    activePicksRef.current[slot] = {
      node,
      token,
      draftKey: currentDraftKeyRef.current,
      retakeTarget,
    }
    node.dataset.pickToken = String(token)
    if (slot === 'directory') {
      node.addEventListener('cancel', () => {
        if (activePicksRef.current.directory?.token === token) activePicksRef.current.directory = null
      }, { once: true })
    }
    node.click()
  }

  function addFiles(files: readonly File[], origin: CaptureEntryOrigin) {
    if (disabledRef.current || disabled || files.length === 0) return
    const nextItems = appendFileItems(reconciledItems, files, origin, checkedLimits)
    onChange({ ...value, items: nextItems })
    announce(`已添加 ${files.length} 个文件，当前共 ${nextItems.length} 项。`)
  }

  function handleFileInputChange(
    slot: Exclude<InputSlot, 'retake'>,
    event: ChangeEvent<HTMLInputElement>,
    origin: CaptureEntryOrigin,
    mountedDraftKey: string | number | undefined,
  ) {
    const input = event.currentTarget
    const selected = input.files ? Array.from(input.files) : []
    input.value = ''

    if (disabledRef.current || disabled) return
    if (!Object.is(mountedDraftKey, currentDraftKeyRef.current)) return

    const binding = activePicksRef.current[slot]
    // Only an explicit folder pick can authorize reading relative paths.
    if (slot === 'directory' && (!allowDirectory || !binding)) return
    if (binding !== null) {
      if (
        input !== binding.node ||
        !input.isConnected ||
        input.dataset.pickToken !== String(binding.token) ||
        !Object.is(binding.draftKey, currentDraftKeyRef.current)
      ) {
        return
      }
      activePicksRef.current[slot] = null
      // A folder picker is single-use. Its token forces a fresh node on the next click.
      if (slot !== 'directory') delete input.dataset.pickToken
    } else {
      const expectedNode = getSlotInputRef(slot).current
      if (
        input !== expectedNode ||
        !input.isConnected ||
        input.dataset.pickToken !== undefined
      ) {
        return
      }
    }

    if (selected.length === 0) return
    if (slot === 'directory' && !rememberDirectory(selected)) {
      announce('未添加文件夹。请检查相对路径是否有效、是否有重名冲突，或改用「选择文件」。')
      return
    }
    addFiles(selected, origin)
  }

  function handleRetakeInputChange(
    event: ChangeEvent<HTMLInputElement>,
    mountedDraftKey: string | number | undefined,
  ) {
    const input = event.currentTarget
    const replacement = input.files?.[0] ?? null
    input.value = ''

    if (disabledRef.current || disabled) return
    if (!Object.is(mountedDraftKey, currentDraftKeyRef.current)) return

    const binding = activePicksRef.current.retake
    if (binding === null) return
    if (
      input !== binding.node ||
      !input.isConnected ||
      input.dataset.pickToken !== String(binding.token) ||
      !Object.is(binding.draftKey, currentDraftKeyRef.current)
    ) {
      return
    }

    const target = binding.retakeTarget ?? null
    activePicksRef.current.retake = null
    delete input.dataset.pickToken

    if (!target || !replacement) return
    const targetStillExists = reconciledItems.some(
      (item) => item.kind === 'file' && item.id === target.id,
    )
    if (!targetStillExists) return

    const nextOrigin: CaptureEntryOrigin =
      target.origin === 'camera' &&
      cameraPermission === 'available' &&
      isPreviewableImage(replacement.type)
        ? 'camera'
        : 'file'
    const nextItems = replaceFileItem(
      reconciledItems,
      target.id,
      replacement,
      nextOrigin,
      checkedLimits,
    )
    onChange({ ...value, items: nextItems })
    announce(`已替换原件为 ${replacement.name}，其余条目与文字均已保留。`)
  }

  function handleCameraTrigger() {
    if (disabled) return
    if (cameraPermission !== 'available') {
      announce('相机不可用或权限被拒绝，请改用相册多选、选择文件或粘贴资料。')
      return
    }
    if (onRequestNativeCamera) {
      onRequestNativeCamera({ mode: 'append' })
      return
    }
    armInput('camera')
  }

  function handleAlbumTrigger() {
    if (disabled) return
    if (onRequestNativeAlbum) {
      onRequestNativeAlbum()
      return
    }
    armInput('album')
  }

  function handleFilesTrigger() {
    if (disabled) return
    if (onRequestNativeFiles) {
      onRequestNativeFiles()
      return
    }
    armInput('files')
  }

  function handleRetake(item: CaptureFileItem) {
    if (disabled) return
    if (cameraPermission === 'available' && onRequestNativeCamera) {
      onRequestNativeCamera({ mode: 'retake', targetId: item.id })
      return
    }
    armInput('retake', { id: item.id, origin: item.origin })
  }

  function handlePaste(event: ClipboardEvent<HTMLElement>) {
    if (disabled) return
    const clipboard = event.clipboardData
    if (!clipboard) return

    // Never hijack paste inside single-line text inputs (locator/device/note)
    if (event.target instanceof HTMLInputElement) {
      return
    }

    const pastedFiles: File[] = []
    if (clipboard.files && clipboard.files.length > 0) {
      for (const file of Array.from(clipboard.files)) {
        pastedFiles.push(file)
      }
    } else if (clipboard.items && clipboard.items.length > 0) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile()
          if (f) pastedFiles.push(f)
        }
      }
    }

    if (pastedFiles.length > 0) {
      event.preventDefault()
      addFiles(pastedFiles, 'paste')
      return
    }

    if (event.target instanceof HTMLTextAreaElement) {
      return
    }
    const text = clipboard.getData('text/plain')
    if (text) {
      event.preventDefault()
      const joined = value.text ? `${value.text}\n${text}` : text
      onChange({ ...value, text: joined })
      announce('已粘贴文字内容到草稿输入区。')
    }
  }

  function isExternalFileDrag(event: DragEvent<HTMLElement>): boolean {
    if (draggingId !== null) return false
    const dt = event.dataTransfer
    if (!dt) return false
    if (dt.files && dt.files.length > 0) return true
    if (dt.types && Array.from(dt.types).includes('Files')) return true
    return false
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (disabled || !isExternalFileDrag(event)) return
    event.preventDefault()
    if (!dragOver) setDragOver(true)
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragOver(false)
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    setDragOver(false)
    if (disabled || !isExternalFileDrag(event)) return
    event.preventDefault()
    const dropped = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : []
    if (dropped.length > 0) {
      addFiles(dropped, 'drop')
    }
  }

  function closeExternalFormAndRestoreFocus() {
    setShowExternalForm(false)
    setExternalError(null)
    window.requestAnimationFrame(() => {
      externalToggleRef.current?.focus()
    })
  }

  function discardPendingExternalDraft() {
    setLocatorDraft('')
    setDeviceDraft('')
    setNoteDraft('')
    setExternalError(null)
    setPendingExternalWarning(null)
    setShowExternalForm(false)
    announce('已放弃未添加的外部位置草稿。')
    window.requestAnimationFrame(() => {
      externalToggleRef.current?.focus()
    })
  }

  function handleExternalSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled) return
    const result = appendExternalItem(reconciledItems, {
      locator: locatorDraft,
      device: deviceDraft || undefined,
      note: noteDraft || undefined,
    })
    if (!result.ok) {
      setExternalError({ field: result.field, message: result.error })
      const targetInput =
        result.field === 'device'
          ? deviceInputRef.current
          : result.field === 'note'
            ? noteInputRef.current
            : locatorInputRef.current
      targetInput?.focus()
      return
    }
    onChange({ ...value, items: result.items })
    setLocatorDraft('')
    setDeviceDraft('')
    setNoteDraft('')
    setExternalError(null)
    setPendingExternalWarning(null)
    setShowExternalForm(false)
    announce(`已登记外部位置 ${result.added.locator}，未读取任何文件内容。`)
    window.requestAnimationFrame(() => {
      externalToggleRef.current?.focus()
    })
  }

  function handleSubmitClick() {
    if (!canSubmit) return
    if (hasPendingExternalDraft) {
      setShowExternalForm(true)
      setPendingExternalWarning(
        '您已填写外部位置草稿但尚未点击「添加位置引用」。请先添加，或点击「放弃未添加的位置草稿」后再提交。',
      )
      announce('存在尚未添加的外部位置草稿，请先点击「添加位置引用」或「放弃未添加的位置草稿」。')
      window.requestAnimationFrame(() => locatorInputRef.current?.focus())
      return
    }
    setPendingExternalWarning(null)
    onSubmit(submissionPlan)
  }

  function handleCancelClick() {
    if (disabled) return
    invalidatePendingInputs()
    if (hasPendingExternalDraft) {
      setShowExternalForm(true)
      setPendingExternalWarning(
        '您已填写外部位置草稿但尚未点击「添加位置引用」，已拦截本次取消以防关闭后丢失输入。请先点击「添加位置引用」或「放弃未添加的位置草稿」，再取消或提交。',
      )
      announce('存在尚未添加的外部位置草稿，已阻止关闭以防丢失输入；请先添加或放弃草稿。')
      window.requestAnimationFrame(() => locatorInputRef.current?.focus())
      return
    }
    setPendingExternalWarning(null)
    onCancel({ ...value, items: reconciledItems })
  }

  function moveItem(index: number, delta: -1 | 1) {
    if (disabled) return
    const targetIndex = index + delta
    if (targetIndex < 0 || targetIndex >= reconciledItems.length) return
    const moved = reconciledItems[index]
    if (!moved) return
    const nextItems = reorderItems(reconciledItems, index, targetIndex)
    onChange({ ...value, items: nextItems })
    const label = moved.kind === 'file' ? moved.name : moved.locator
    announce(`已将「${label}」移动至第 ${targetIndex + 1} 项，共 ${nextItems.length} 项。`)

    const hitTop = delta === -1 && targetIndex === 0
    const hitBottom = delta === 1 && targetIndex === nextItems.length - 1
    const nextButtonKey = hitTop
      ? `down:${moved.id}`
      : hitBottom
        ? `up:${moved.id}`
        : `${delta === -1 ? 'up' : 'down'}:${moved.id}`
    window.requestAnimationFrame(() => {
      buttonRefs.current.get(nextButtonKey)?.focus()
    })
  }

  function handleRemove(item: CaptureItem, index: number) {
    if (disabled) return
    if (activePicksRef.current.retake?.retakeTarget?.id === item.id) {
      activePicksRef.current.retake = null
      setSlotGen((prev) => ({ ...prev, retake: prev.retake + 1 }))
    }
    const nextItems = removeCaptureItem(reconciledItems, item.id)
    onChange({ ...value, items: nextItems })
    const label = item.kind === 'file' ? item.name : item.locator
    announce(`已移除「${label}」，其余内容与文字均已保留。`)

    const neighbor = nextItems[Math.min(index, nextItems.length - 1)]
    window.requestAnimationFrame(() => {
      if (neighbor) {
        buttonRefs.current.get(`remove:${neighbor.id}`)?.focus()
      } else {
        (notebookFilesButton ?? filesBtnRef).current?.focus()
      }
    })
  }

  function handleItemDragStart(event: DragEvent<HTMLElement>, id: string) {
    if (disabled) return
    event.dataTransfer?.setData('text/plain', id)
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
    }
    setDraggingId(id)
  }

  function handleItemDragOver(event: DragEvent<HTMLElement>) {
    if (disabled) return
    if (draggingId !== null || Array.from(event.dataTransfer?.types ?? []).includes('Files')) {
      event.preventDefault()
    }
  }

  function handleItemDrop(event: DragEvent<HTMLElement>, targetIndex: number) {
    event.preventDefault()
    if (disabled) {
      setDraggingId(null)
      return
    }
    if (draggingId === null) {
      const dropped = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : []
      if (dropped.length > 0) {
        addFiles(dropped, 'drop')
      }
      return
    }
    const fromIndex = reconciledItems.findIndex((item) => item.id === draggingId)
    setDraggingId(null)
    if (fromIndex < 0 || fromIndex === targetIndex) return
    const moved = reconciledItems[fromIndex]
    const nextItems = reorderItems(reconciledItems, fromIndex, targetIndex)
    onChange({ ...value, items: nextItems })
    if (moved) {
      const label = moved.kind === 'file' ? moved.name : moved.locator
      announce(`已拖放「${label}」至第 ${targetIndex + 1} 项。`)
    }
  }

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      onPaste={handlePaste}
    >
      <div className={styles.panel}>
        <div className={styles.header}>
          <div>
            <h2 id={headingId} className={styles.title}>
              {heading}
            </h2>
            <p className={styles.subtitle}>
              {notebookFilesButton ? '用上方工具添加原件，再按需调整顺序。' : '先留原件与文字，日期、课题与归属均可后补。原件字节不做改写。'}
            </p>
          </div>
        </div>

        {cameraPermission !== 'available' && (
          <div className={styles.permissionBanner} role="alert">
            {notebookFilesButton ? '相机不可用，请用相册或文件添加原件。' : cameraPermission === 'denied'
              ? '相机权限已被拒绝。您仍可继续使用相册多选、选择文件、拖放、粘贴或仅登记外部位置。'
              : '当前设备未检测到可用相机。请改用相册多选、选择文件、拖放、粘贴或仅登记外部位置。'}
          </div>
        )}

        {!notebookFilesButton && <div className={allowDirectory ? styles.toolbar + ' ' + directoryStyles.toolbar : styles.toolbar}
          role="group" aria-label="采集入口">
          <button
            type="button"
            className={`${styles.toolBtn} ${
              cameraPermission === 'available' ? styles.toolBtnPrimary : styles.toolBtnMuted
            }`}
            disabled={disabled}
            onClick={handleCameraTrigger}
          >
            拍照
          </button>
          <button
            type="button"
            className={styles.toolBtn}
            disabled={disabled}
            onClick={handleAlbumTrigger}
          >
            相册多选
          </button>
          <button
            ref={filesBtnRef}
            type="button"
            className={styles.toolBtn}
            disabled={disabled}
            onClick={handleFilesTrigger}
          >
            选择文件
          </button>
          {allowDirectory && <DirectoryPicker
            inputKey={`directory:${draftScopeKey}:${slotGen.directory}`}
            inputRef={directoryInputRef}
            disabled={disabled}
            hintId={directoryHintId}
            onPick={() => armInput('directory')}
            onChange={e => handleFileInputChange('directory', e, 'file', trackedDraftKey)}
          />}
          <button
            ref={externalToggleRef}
            type="button"
            className={`${styles.toolBtn} ${showExternalForm ? styles.toolBtnActive : ''}`}
            disabled={disabled}
            aria-expanded={showExternalForm}
            onClick={() => {
              setShowExternalForm((prev) => !prev)
              setExternalError(null)
            }}
          >
            仅登记位置
          </button>
        </div>}
        {allowDirectory && <p className={styles.dropHint} id={directoryHintId}>
          选择文件夹会加入子文件夹中的文件。托管上传时会一同保存含文件夹名称的相对路径，请先核对清单。
        </p>}

        {/* Hidden browser fallback inputs */}
        <input
          key={`camera:${draftScopeKey}:${slotGen.camera}`}
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className={styles.hiddenInput}
          tabIndex={-1}
          aria-hidden="true"
          data-testid="capture-camera-input"
          onChange={(e) => handleFileInputChange('camera', e, 'camera', trackedDraftKey)}
        />
        <input
          key={`album:${draftScopeKey}:${slotGen.album}`}
          ref={albumInputRef}
          type="file"
          accept="image/*"
          multiple
          className={styles.hiddenInput}
          tabIndex={-1}
          aria-hidden="true"
          data-testid="capture-album-input"
          onChange={(e) => handleFileInputChange('album', e, 'album', trackedDraftKey)}
        />
        <input
          key={`files:${draftScopeKey}:${slotGen.files}`}
          ref={fileInputRef}
          type="file"
          multiple
          className={styles.hiddenInput}
          tabIndex={-1}
          aria-hidden="true"
          data-testid="capture-files-input"
          onChange={(e) => handleFileInputChange('files', e, 'file', trackedDraftKey)}
        />
        <input
          key={`retake:${draftScopeKey}:${slotGen.retake}`}
          ref={retakeInputRef}
          type="file"
          className={styles.hiddenInput}
          tabIndex={-1}
          aria-hidden="true"
          data-testid="capture-retake-input"
          onChange={(e) => handleRetakeInputChange(e, trackedDraftKey)}
        />

        {showExternalForm && (
          <form className={styles.externalForm} onSubmit={handleExternalSubmit} noValidate>
            <p className={styles.externalNote}>
              仅登记位置不读取文件内容，也不猜测本机绝对路径（上限 {MAX_EXTERNAL_LOCATOR_LENGTH} 字符，不自动截断）。
            </p>
            <div className={styles.fieldGroup}>
              <label htmlFor={locatorId} className={styles.fieldLabel}>
                文件或目录位置（必填）
              </label>
              <input
                ref={locatorInputRef}
                id={locatorId}
                type="text"
                required
                disabled={disabled}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className={styles.textInput}
                value={locatorDraft}
                placeholder="例如：NMR_L18/1/fid"
                aria-invalid={externalError?.field === 'locator' ? 'true' : undefined}
                aria-describedby={externalError?.field === 'locator' ? externalErrorId : undefined}
                onChange={(e) => {
                  setLocatorDraft(e.target.value)
                  if (externalError) setExternalError(null)
                  if (pendingExternalWarning) setPendingExternalWarning(null)
                }}
              />
            </div>
            <div className={styles.fieldGroup}>
              <label htmlFor={deviceId} className={styles.fieldLabel}>
                所在设备或存储名（可选）
              </label>
              <input
                ref={deviceInputRef}
                id={deviceId}
                type="text"
                disabled={disabled}
                className={styles.textInput}
                value={deviceDraft}
                placeholder="例如：实验室工作站 A"
                aria-invalid={externalError?.field === 'device' ? 'true' : undefined}
                aria-describedby={externalError?.field === 'device' ? externalErrorId : undefined}
                onChange={(e) => {
                  setDeviceDraft(e.target.value)
                  if (externalError) setExternalError(null)
                  if (pendingExternalWarning) setPendingExternalWarning(null)
                }}
              />
            </div>
            <div className={styles.fieldGroup}>
              <label htmlFor={noteId} className={styles.fieldLabel}>
                补充说明（可选）
              </label>
              <input
                ref={noteInputRef}
                id={noteId}
                type="text"
                disabled={disabled}
                className={styles.textInput}
                value={noteDraft}
                placeholder="例如：原始谱图目录，需在原设备打开"
                aria-invalid={externalError?.field === 'note' ? 'true' : undefined}
                aria-describedby={externalError?.field === 'note' ? externalErrorId : undefined}
                onChange={(e) => {
                  setNoteDraft(e.target.value)
                  if (externalError) setExternalError(null)
                  if (pendingExternalWarning) setPendingExternalWarning(null)
                }}
              />
            </div>
            {externalError && (
              <p id={externalErrorId} className={styles.fieldError} role="alert">
                {externalError.message}
              </p>
            )}
            {pendingExternalWarning && (
              <div className={styles.thresholdBox} role="alert">
                <p className={styles.fieldError}>{pendingExternalWarning}</p>
                <div className={styles.inlineRow}>
                  <button
                    type="button"
                    className={styles.ctrlBtn}
                    disabled={disabled}
                    onClick={discardPendingExternalDraft}
                  >
                    放弃未添加的位置草稿
                  </button>
                </div>
              </div>
            )}
            <div className={styles.inlineRow}>
              <button type="submit" className={styles.ctrlBtn} disabled={disabled}>
                添加位置引用
              </button>
              <button
                type="button"
                className={styles.ctrlBtn}
                disabled={disabled}
                onClick={closeExternalFormAndRestoreFocus}
              >
                收起
              </button>
            </div>
          </form>
        )}

        <div
          className={`${styles.dropZone} ${dragOver ? styles.dropZoneActive : ''}`}
          data-testid="capture-dropzone"
          onDragEnter={handleDragOver}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <label htmlFor={textId} className={styles.fieldLabel}>
            文字说明或粘贴内容
          </label>
          <textarea
            id={textId}
            className={styles.textarea}
            value={value.text}
            disabled={disabled}
            aria-invalid={textError ? 'true' : undefined}
            aria-describedby={textError ? textErrorId : undefined}
            placeholder="可直接输入实验现象、粘贴文字或截图，或将多份文件拖放到此区域…"
            onChange={(e) => onChange({ ...value, text: e.target.value })}
          />
          {textError && (
            <p id={textErrorId} className={styles.fieldError} role="alert">
              {textError}
            </p>
          )}
          <p className={styles.dropHint}>
            托管提示阈值 {formatBytes(checkedLimits.promptBytes)} · 单文件上限{' '}
            {formatBytes(checkedLimits.maxFileBytes)} · 支持 Windows 剪贴板粘贴图片与文件拖放。
          </p>
        </div>

        <div className={styles.listSection}>
          <div className={styles.listHeader}>
            <h3 className={styles.listTitle}>待录入清单（共 {value.items.length} 项）</h3>
            <p className={styles.listMeta}>
              托管 {submissionPlan.managedFiles.length} · 仅位置 {submissionPlan.externalRefs.length}
            </p>
          </div>

          <p
            className={styles.statusMessage}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-announce-seq={announcement.seq}
          >
            {announcement.text}
          </p>

          {reconciledItems.length === 0 ? (
            <p className={styles.emptyList}>
              尚未添加照片、文件或外部位置。可只提交上方文字，或使用拍照、选图、拖放、粘贴与外部位置登记。
            </p>
          ) : (
            <ol className={styles.itemList} role="list">
              {reconciledItems.map((item, index) => {
                if (item.kind === 'external') {
                  return (
                    <li
                      key={item.id}
                      className={`${styles.itemCard} ${styles.itemCardExternal}`}
                      onDragOver={handleItemDragOver}
                      onDrop={(e) => handleItemDrop(e, index)}
                    >
                      <div className={styles.itemTop}>
                        <div className={styles.thumbWrap} aria-hidden="true">
                          外链
                        </div>
                        <div className={styles.itemInfo}>
                          <div className={styles.itemTitleRow}>
                            <span className={styles.positionBadge}>第 {index + 1} 项</span>
                            <span className={styles.itemName}>{item.locator}</span>
                            <span className={`${styles.tag} ${styles.tagRef}`}>仅登记位置 · 零读取</span>
                          </div>
                          <p className={styles.itemMeta}>
                            {item.device ? `设备：${item.device}` : '未指定设备'}
                            {item.note ? ` · ${item.note}` : ''}
                          </p>
                        </div>
                      </div>
                      <div className={styles.itemControls}>
                        <button
                          type="button"
                          className={`${styles.ctrlBtn} ${styles.dragHandle}`}
                          disabled={disabled}
                          draggable={!disabled}
                          aria-label={`拖动排序第 ${index + 1} 项：${item.locator}`}
                          onDragStart={(e) => handleItemDragStart(e, item.id)}
                          onDragEnd={() => setDraggingId(null)}
                        >
                          拖动
                        </button>
                        <button
                          ref={(el) => {
                            if (el) buttonRefs.current.set(`up:${item.id}`, el)
                            else buttonRefs.current.delete(`up:${item.id}`)
                          }}
                          type="button"
                          className={styles.ctrlBtn}
                          disabled={disabled || index === 0}
                          aria-label={`上移第 ${index + 1} 项：${item.locator}`}
                          onClick={() => moveItem(index, -1)}
                        >
                          上移
                        </button>
                        <button
                          ref={(el) => {
                            if (el) buttonRefs.current.set(`down:${item.id}`, el)
                            else buttonRefs.current.delete(`down:${item.id}`)
                          }}
                          type="button"
                          className={styles.ctrlBtn}
                          disabled={disabled || index === value.items.length - 1}
                          aria-label={`下移第 ${index + 1} 项：${item.locator}`}
                          onClick={() => moveItem(index, 1)}
                        >
                          下移
                        </button>
                        <button
                          ref={(el) => {
                            if (el) buttonRefs.current.set(`remove:${item.id}`, el)
                            else buttonRefs.current.delete(`remove:${item.id}`)
                          }}
                          type="button"
                          className={`${styles.ctrlBtn} ${styles.ctrlBtnDanger}`}
                          disabled={disabled}
                          aria-label={`移除第 ${index + 1} 项：${item.locator}`}
                          onClick={() => handleRemove(item, index)}
                        >
                          移除
                        </button>
                      </div>
                    </li>
                  )
                }

                const previewUrl = (notebookPreviews ?? previewUrls).get(item.id)
                const relativePath = allowDirectory && item.uploadDecision !== 'switch_to_external'
                  ? directoryPath(item.file) : undefined
                const isDupName = (duplicateNames.get(item.name) ?? 0) > 1
                const fallbackValidation =
                  item.uploadDecision === 'switch_to_external'
                    ? validateExternalInput({ locator: item.externalFallbackLocator ?? '' })
                    : null
                const fallbackErrorMessage =
                  fallbackValidation && !fallbackValidation.ok ? fallbackValidation.error : null
                const fallbackErrorId = `fallback-error-${item.id}`

                const cardClass =
                  fallbackErrorMessage !== null
                    ? `${styles.itemCard} ${styles.itemCardError}`
                    : item.uploadDecision === 'switch_to_external'
                      ? `${styles.itemCard} ${styles.itemCardExternal}`
                      : item.limitStatus === 'over_hard_limit'
                        ? `${styles.itemCard} ${styles.itemCardError}`
                        : item.limitStatus === 'over_prompt_threshold' &&
                            item.uploadDecision === 'awaiting_prompt_confirmation'
                          ? `${styles.itemCard} ${styles.itemCardWarning}`
                          : styles.itemCard

                return (
                  <li
                    key={item.id}
                    className={cardClass}
                    data-capture-item-id={item.id}
                    data-limit-status={item.limitStatus}
                    onDragOver={handleItemDragOver}
                    onDrop={(e) => handleItemDrop(e, index)}
                  >
                    <div className={styles.itemTop}>
                      <div className={styles.thumbWrap}>
                        {previewUrl && onReviewOriginal ? (
                          <button type="button" className={styles.previewButton} disabled={disabled}
                            aria-label={`查看第 ${index + 1} 项原件预览`} aria-haspopup="dialog"
                            onClick={() => onReviewOriginal(item.id)}>
                            <img src={previewUrl} alt="" decoding="async" loading="lazy" className={styles.thumbImg} />
                          </button>
                        ) : previewUrl ? (
                          <img
                            src={previewUrl}
                            alt={`第 ${index + 1} 项原件预览：${item.name}`}
                            className={styles.thumbImg}
                          />
                        ) : (
                          <span aria-hidden="true">
                            {item.uploadDecision === 'switch_to_external'
                              ? '外链'
                              : item.limitStatus === 'over_hard_limit'
                                ? '超限'
                                : item.uploadDecision === 'awaiting_prompt_confirmation'
                                  ? '待确认'
                                  : '文件'}
                          </span>
                        )}
                      </div>

                      <div className={styles.itemInfo}>
                        <div className={styles.itemTitleRow}>
                          <span className={styles.positionBadge}>第 {index + 1} 项</span>
                          <span className={styles.itemName}>{item.name}</span>
                          <span className={styles.tag}>{ORIGIN_LABELS[item.origin]}</span>
                          {isDupName && (
                            <span className={`${styles.tag} ${styles.tagWarning}`}>
                              同名文件（独立保留）
                            </span>
                          )}
                          {item.uploadDecision === 'switch_to_external' && (
                            <span
                              className={`${styles.tag} ${
                                fallbackErrorMessage ? styles.tagDanger : styles.tagRef
                              }`}
                            >
                              {fallbackErrorMessage ? '外部位置待修正' : '已改仅登记位置'}
                            </span>
                          )}
                          {item.limitStatus === 'over_prompt_threshold' &&
                            item.uploadDecision !== 'switch_to_external' && (
                              <span className={`${styles.tag} ${styles.tagWarning}`}>
                                超过 {formatBytes(checkedLimits.promptBytes)} 提示阈值
                              </span>
                            )}
                          {item.limitStatus === 'over_hard_limit' &&
                            item.uploadDecision !== 'switch_to_external' && (
                              <span className={`${styles.tag} ${styles.tagDanger}`}>
                                超过 {formatBytes(checkedLimits.maxFileBytes)} 硬上限
                              </span>
                            )}
                        </div>
                        <p className={styles.itemMeta}>
                          {formatBytes(item.bytes)} · {item.mediaType}
                        </p>
                        {relativePath && <p className={styles.itemMeta}>
                          相对路径 <bdi dir="ltr" className={directoryStyles.path}>{relativePath}</bdi>
                          {item.uploadDecision === 'managed' && ' · 将随文件一同保存'}
                        </p>}
                      </div>
                    </div>

                    {allowDirectory && (item.uploadDecision === 'managed' || item.captureTime !== undefined) &&
                      (isPreviewableImage(item.mediaType) || item.captureTime !== undefined ||
                        /\.(?:png|jpe?g|tiff?|webp|heic|heif|bmp|gif|avif)$/i.test(item.name)) &&
                      <CaptureTimeField position={index + 1} value={item.captureTime} disabled={disabled}
                        change={captureTime => onChange({ ...value, items: reconciledItems.map(entry =>
                          entry === item ? { ...item, captureTime } : entry) })} />}

                    {item.captureTime && item.limitStatus !== 'within_limit' && !notebookFilesButton &&
                      <p className={styles.itemMeta}>位置引用无法保存采集时间。如要改为仅登记位置，请先清除这张照片的采集时间。</p>}

                    {item.limitStatus === 'over_prompt_threshold' && (
                      <div className={styles.thresholdBox}>
                        <p>
                          该文件（{formatBytesWithExact(item.bytes)}）超过自动托管提示阈值（
                          {formatBytesWithExact(checkedLimits.promptBytes)}
                          ）。{notebookFilesButton ? '请确认是否托管此原件，或移除此项。' : '请选择继续托管上传，或改为仅登记外部位置（不传文件内容）。'}
                        </p>
                        <div className={styles.inlineRow}>
                          <button
                            type="button"
                            className={styles.ctrlBtn}
                            disabled={disabled}
                            aria-pressed={item.uploadDecision === 'managed'}
                            onClick={() => {
                              onChange({
                                ...value,
                                items: updateFileDecision(
                                  reconciledItems,
                                  item.id,
                                  'managed',
                                  undefined,
                                  checkedLimits.promptBytes,
                                ),
                              })
                              announce(`已确认继续托管「${item.name}」。`)
                            }}
                          >
                            仍托管上传
                          </button>
                          {!notebookFilesButton && <button
                            type="button"
                            className={styles.ctrlBtn}
                            disabled={disabled || item.captureTime !== undefined}
                            aria-pressed={item.uploadDecision === 'switch_to_external'}
                            onClick={() => {
                              onChange({
                                ...value,
                                items: updateFileDecision(
                                  reconciledItems,
                                  item.id,
                                  'switch_to_external',
                                  item.externalFallbackLocator ?? item.name,
                                ),
                              })
                              announce(`已将「${item.name}」改为仅登记位置，不读取或上传字节。`)
                            }}
                          >
                            改为仅登记位置
                          </button>}
                        </div>
                      </div>
                    )}

                    {item.limitStatus === 'over_hard_limit' && (
                      <div className={styles.thresholdBox} role="alert">
                        <p>
                          该文件（{formatBytesWithExact(item.bytes)}）超过托管硬上限（
                          {formatBytesWithExact(checkedLimits.maxFileBytes)}
                          ），禁止托管上传。{notebookFilesButton ? '请移除此项。' : '可改为仅登记外部位置或移除此项。'}
                        </p>
                        {!notebookFilesButton && <div className={styles.inlineRow}>
                          <button
                            type="button"
                            className={styles.ctrlBtn}
                            disabled={disabled || item.captureTime !== undefined}
                            aria-pressed={item.uploadDecision === 'switch_to_external'}
                            onClick={() => {
                              onChange({
                                ...value,
                                items: updateFileDecision(
                                  reconciledItems,
                                  item.id,
                                  'switch_to_external',
                                  item.externalFallbackLocator ?? item.name,
                                ),
                              })
                              announce(`已将超限文件「${item.name}」改为仅登记位置。`)
                            }}
                          >
                            改为仅登记位置
                          </button>
                        </div>}
                      </div>
                    )}

                    {item.uploadDecision === 'switch_to_external' && (
                      <div className={styles.fieldGroup}>
                        <label
                          htmlFor={`fallback-locator-${item.id}`}
                          className={styles.fieldLabel}
                        >
                          仅登记位置标识（不读取文件字节）
                        </label>
                        <input
                          id={`fallback-locator-${item.id}`}
                          type="text"
                          disabled={disabled}
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          className={styles.textInput}
                          value={item.externalFallbackLocator ?? ''}
                          aria-invalid={fallbackErrorMessage ? 'true' : undefined}
                          aria-describedby={fallbackErrorMessage ? fallbackErrorId : undefined}
                          onChange={(e) =>
                            onChange({
                              ...value,
                              items: updateFileDecision(
                                reconciledItems,
                                item.id,
                                'switch_to_external',
                                e.target.value,
                              ),
                            })
                          }
                        />
                        {fallbackErrorMessage && (
                          <p id={fallbackErrorId} className={styles.fieldError} role="alert">
                            {fallbackErrorMessage}
                          </p>
                        )}
                      </div>
                    )}

                    <div className={styles.itemControls}>
                      <button
                        type="button"
                        className={`${styles.ctrlBtn} ${styles.dragHandle}`}
                        disabled={disabled}
                        draggable={!disabled}
                        aria-label={`拖动排序第 ${index + 1} 项：${item.name}`}
                        onDragStart={(e) => handleItemDragStart(e, item.id)}
                        onDragEnd={() => setDraggingId(null)}
                      >
                        拖动
                      </button>
                      <button
                        ref={(el) => {
                          if (el) buttonRefs.current.set(`up:${item.id}`, el)
                          else buttonRefs.current.delete(`up:${item.id}`)
                        }}
                        type="button"
                        className={styles.ctrlBtn}
                        disabled={disabled || index === 0}
                        aria-label={`上移第 ${index + 1} 项：${item.name}`}
                        onClick={() => moveItem(index, -1)}
                      >
                        上移
                      </button>
                      <button
                        ref={(el) => {
                          if (el) buttonRefs.current.set(`down:${item.id}`, el)
                          else buttonRefs.current.delete(`down:${item.id}`)
                        }}
                        type="button"
                        className={styles.ctrlBtn}
                        disabled={disabled || index === value.items.length - 1}
                        aria-label={`下移第 ${index + 1} 项：${item.name}`}
                        onClick={() => moveItem(index, 1)}
                      >
                        下移
                      </button>
                      <button
                        type="button"
                        className={styles.ctrlBtn}
                        disabled={disabled}
                        aria-label={`重拍/替换第 ${index + 1} 项：${item.name}`}
                        onClick={() => handleRetake(item)}
                      >
                        重拍/替换
                      </button>
                      <button
                        ref={(el) => {
                          if (el) buttonRefs.current.set(`remove:${item.id}`, el)
                          else buttonRefs.current.delete(`remove:${item.id}`)
                        }}
                        type="button"
                        className={`${styles.ctrlBtn} ${styles.ctrlBtnDanger}`}
                        disabled={disabled}
                        aria-label={`移除第 ${index + 1} 项：${item.name}`}
                        onClick={() => onReviewOriginal ? onReviewOriginal(item.id, true) : handleRemove(item, index)}
                      >
                        移除
                      </button>
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
        </div>

        <div className={styles.footer}>
          <p className={styles.footerNotice}>
            {textError
              ? textError
              : submissionPlan.blockedHardLimitIds.length > 0
                ? notebookFilesButton ? '请移除超限或文件名无效的原件后再保存。' : `存在 ${submissionPlan.blockedHardLimitIds.length} 项超硬上限或非法文件名条目尚未处理，请改为仅登记位置或移除后再提交。`
                : submissionPlan.invalidExternalFallbackIds.length > 0
                  ? `存在 ${submissionPlan.invalidExternalFallbackIds.length} 项仅登记位置标识无效（为空、超长或含非法字符），请修正后再提交。`
                  : submissionPlan.awaitingPromptIds.length > 0
                    ? notebookFilesButton ? '请逐项确认大文件或移除后再保存。' : `存在 ${submissionPlan.awaitingPromptIds.length} 项超过提示阈值的文件，请先确认继续托管或改为仅登记位置。`
                    : notebookFilesButton ? '保存到本机后，可在工作台确认发送。' : '本组件仅在提交前整理原件顺序与选项，不会发起网络上传或提前宣称已保存。'}
          </p>
          <div className={styles.footerActions}>
            <button
              type="button"
              className={styles.ctrlBtn}
              disabled={disabled}
              onClick={handleCancelClick}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.submitBtn}
              disabled={!canSubmit && !pendingSave}
              aria-disabled={pendingSave || undefined}
              tabIndex={pendingSave ? -1 : undefined}
              onClick={handleSubmitClick}
            >
              {submitLabel}
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}
