import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react'
import {
  DEFAULT_PATH_PREVIEW_LIMITS,
  buildPathHierarchyTree,
  candidateCompositeKey,
  extractBasenameFromRawName,
  isBrowserFakePath,
  parsePastedPathLines,
  previewDirectoryFiles,
  type AmbiguityResolutionDecision,
  type PathHierarchyNode,
  type PathIssue,
  type PreviewedPathEntry,
  type RawPathFileInput,
} from '../../../../modules/paths/index.ts'
import { Dialog, FilesIcon, FolderImportIcon, PasteIcon } from '../../ui/index.ts'
import {
  allocateUniqueInputIds,
  applyManualLocatorToInputs,
  buildInputItemFingerprint,
  classifyMutationFailure,
  computeEffectivePreview,
  convertBrowserFilesWithHandles,
  evaluateRelocateTargetValidity,
  filterExistingFiles,
  filterPreviewEntries,
  formatFileBytes,
  formatSafeDisplayText,
  formatTimestampTriplet,
  getCandidateKindLabel,
  getExistingFileStatusMeta,
  getPreviewAvailabilityLabel,
  getStageablePreviewEntries,
  isManagedFileHandleMatchingEntry,
  removeInputByEntry,
  validateExternalRelocation,
  validateManagedStageBatch,
  validateManualLocatorEdit,
  type BrowserFileWithRelativePath,
  type PendingRelocateSnapshot,
} from './files-state.ts'
import type {
  ExistingFileReference,
  ExistingFilesFilter,
  FilesHierarchyMode,
  FilesPreviewFilter,
  FilesViewProps,
  ReverseTraceTarget,
} from './types.ts'
import styles from './files.module.css'

type InlineManualDraft = {
  readonly locator: string
  readonly device: string
  readonly fingerprint: string
  readonly error?: string | undefined
  readonly errorField?: 'locator' | 'device' | undefined
}

type StoredAmbiguityResolution = {
  readonly decision: AmbiguityResolutionDecision
  readonly fingerprint: string
}

type StagedFileRecord = {
  readonly file: File
  readonly fingerprint: string
}

type EntrySlotMeta = {
  readonly slotKey: string
  readonly fingerprint: string
  readonly raw: RawPathFileInput | undefined
}

type ManagedFileHandleInspection =
  | { readonly status: 'matched'; readonly file: File }
  | { readonly status: 'none' }
  | { readonly status: 'mismatch'; readonly reason: string }

type PendingActionKind = 'stage_managed' | 'stage_external' | 'reverse_trace' | 'cancel' | null

type UncertainRelocateLock = {
  readonly fileId: string
  readonly expectedVersion: number
  readonly sourceId: string
  readonly availabilityAtAttempt: ExistingFileReference['availability']
  readonly relativePathAtAttempt: string
  readonly deviceAtAttempt: string
  readonly labelAtAttempt: string
  readonly attemptedLocator: string
}

const PREVIEW_FILTER_LABELS: readonly { readonly id: FilesPreviewFilter, readonly label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'same_name', label: '同名保留' },
  { id: 'ambiguous', label: '待裁决歧义' },
  { id: 'needs_manual', label: '待补手工位置' },
  { id: 'permission_denied', label: '无权限' },
  { id: 'external_only', label: '仅位置引用' },
  { id: 'managed_candidate', label: '可托管' },
  { id: 'invalid', label: '无效条目' },
]

const EXISTING_FILTER_LABELS: readonly { readonly id: ExistingFilesFilter, readonly label: string }[] = [
  { id: 'all', label: '全部已登记' },
  { id: 'managed', label: '托管原件' },
  { id: 'external', label: '仅位置引用' },
  { id: 'other_device', label: '需在原设备打开' },
  { id: 'missing', label: '外链缺失' },
]

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function areManagedFileMapsEqual(
  a: ReadonlyMap<string, File> | undefined,
  b: ReadonlyMap<string, File> | undefined,
): boolean {
  if (a === b) return true
  const sizeA = a?.size ?? 0
  const sizeB = b?.size ?? 0
  if (sizeA === 0 && sizeB === 0) return true
  if (!a || !b || sizeA !== sizeB) return false
  for (const [key, file] of a.entries()) {
    if (!b.has(key) || b.get(key) !== file) return false
  }
  return true
}

function issueClassName(severity: PathIssue['severity']): string {
  if (severity === 'error') return `${styles.issueItem} ${styles.issueError}`
  if (severity === 'warning') return `${styles.issueItem} ${styles.issueWarning}`
  return `${styles.issueItem} ${styles.issueInfo}`
}

function entryCardClassName(entry: PreviewedPathEntry): string {
  if (entry.availability === 'invalid' || entry.availability === 'permission_denied') {
    return `${styles.entryCard} ${styles.entryCardDanger}`
  }
  if (entry.availability === 'needs_manual_locator' || entry.matchStatus === 'ambiguous') {
    return `${styles.entryCard} ${styles.entryCardWarning}`
  }
  if (entry.availability === 'external_only') {
    return `${styles.entryCard} ${styles.entryCardExternal}`
  }
  return `${styles.entryCard} ${styles.entryCardManaged}`
}

function existingCardClassName(tone: 'managed' | 'external' | 'other_device' | 'missing'): string {
  if (tone === 'missing') return `${styles.entryCard} ${styles.entryCardDanger}`
  if (tone === 'other_device') return `${styles.entryCard} ${styles.entryCardWarning}`
  if (tone === 'external') return `${styles.entryCard} ${styles.entryCardExternal}`
  return `${styles.entryCard} ${styles.entryCardManaged}`
}

function availabilityBadgeClassName(entry: PreviewedPathEntry): string {
  if (entry.availability === 'invalid' || entry.availability === 'permission_denied') {
    return `${styles.badge} ${styles.badgeDanger}`
  }
  if (entry.availability === 'needs_manual_locator') {
    return `${styles.badge} ${styles.badgeWarning}`
  }
  if (entry.availability === 'external_only') {
    return `${styles.badge} ${styles.badgeExternal}`
  }
  return `${styles.badge} ${styles.badgeManaged}`
}

function formatDecisionAnnouncement(decision: AmbiguityResolutionDecision): string {
  if (decision.action === 'select_candidate') {
    return `已明确选定归属候选（${getCandidateKindLabel(decision.candidateKind)} · ${decision.candidateId}）。`
  }
  if (decision.action === 'stage_unlinked') {
    return '已将该歧义项暂存为未关联。'
  }
  return '已保持该项在歧义暂存区等待后续裁决。'
}

export function FilesView({
  inputs,
  batchKey,
  initialManagedFiles,
  onInputsChange,
  candidates,
  limits = DEFAULT_PATH_PREVIEW_LIMITS,
  existingFiles = [],
  initialMode = 'flat',
  resolutions,
  onResolveAmbiguity,
  onStageManaged,
  onStageExternal,
  onRelocateExternal,
  onCopyLocator,
  onOpenReverseTrace,
  onCancel,
  heading = '文件与目录定位',
  disabled = false,
}: FilesViewProps) {
  const [trackedBatchKey, setTrackedBatchKey] = useState<string | number | undefined>(batchKey)
  const [mode, setMode] = useState<FilesHierarchyMode>(initialMode)
  const [previewFilter, setPreviewFilter] = useState<FilesPreviewFilter>('all')
  const [existingFilter, setExistingFilter] = useState<ExistingFilesFilter>('all')
  const [pasteText, setPasteText] = useState('')
  const [pasteDevice, setPasteDevice] = useState('')
  const [pasteError, setPasteError] = useState<string | null>(null)
  const [pickerWarning, setPickerWarning] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [manualDrafts, setManualDrafts] = useState<Readonly<Record<string, InlineManualDraft>>>({})
  const [localResolutions, setLocalResolutions] = useState<
    Readonly<Record<string, StoredAmbiguityResolution>>
  >({})
  const [stagedFiles, setStagedFiles] = useState<ReadonlyMap<string, StagedFileRecord>>(
    () => new Map(),
  )
  const [trackedInitialFilesBinding, setTrackedInitialFilesBinding] = useState<{
    readonly batchKey: string | number | undefined
    readonly propMap: ReadonlyMap<string, File> | undefined
  } | null>(null)
  const [boundInitialFiles, setBoundInitialFiles] = useState<
    ReadonlyMap<string, StagedFileRecord>
  >(() => new Map())
  const [actionPending, setActionPending] = useState<PendingActionKind>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')

  // Relocate external dialog state (captured snapshot + receipt-before-success + uncertain-outcome lock)
  const [pendingRelocate, setPendingRelocate] = useState<PendingRelocateSnapshot | null>(null)
  const [relocateSubmitting, setRelocateSubmitting] = useState(false)
  const [relocateUncertainLock, setRelocateUncertainLock] = useState<UncertainRelocateLock | null>(
    null,
  )
  const [relocateInvalidatedMessage, setRelocateInvalidatedMessage] = useState<string | null>(null)
  const [relocateLocatorDraft, setRelocateLocatorDraft] = useState('')
  const [relocateDeviceDraft, setRelocateDeviceDraft] = useState('')
  const [relocateReasonDraft, setRelocateReasonDraft] = useState('')
  const [relocateError, setRelocateError] = useState<{
    readonly field: 'locator' | 'device' | 'reason' | 'submit'
    readonly kind?: 'validation' | 'definite_rejection' | 'uncertain' | undefined
    readonly message: string
  } | null>(null)

  const multiFileInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)
  const pasteTextareaRef = useRef<HTMLTextAreaElement>(null)
  const relocateInputRef = useRef<HTMLInputElement>(null)
  const relocateDeviceInputRef = useRef<HTMLInputElement>(null)
  const relocateReasonInputRef = useRef<HTMLInputElement>(null)
  const relocateTriggerRef = useRef<HTMLButtonElement | null>(null)
  const idSeqRef = useRef(0)
  const slotSeqRef = useRef(0)
  const objectSlotMapRef = useRef<WeakMap<RawPathFileInput, string>>(new WeakMap())
  const resolveSeqBySlotRef = useRef<
    Map<string, { readonly seq: number; readonly fingerprint: string }>
  >(new Map())
  const resolveSeqGlobalRef = useRef(0)
  const actionSeqRef = useRef(0)
  const latestFingerprintsBySlotRef = useRef<Map<string, string>>(new Map())
  const relocateTokenSeqRef = useRef(0)
  const activeRelocateTokenRef = useRef(0)
  const isMountedRef = useRef(true)

  const latestBatchKeyRef = useRef<string | number | undefined>(batchKey)
  const batchEpochRef = useRef(0)
  const latestExistingFilesRef = useRef(existingFiles)
  const latestDisabledRef = useRef(disabled)
  const latestOnRelocateRef = useRef(onRelocateExternal)
  const copySeqRef = useRef(0)

  // Synchronously invalidate all batch-scoped drafts, UI filters, local resolutions,
  // relocate dialog/banner state, and staged File handles whenever `batchKey` changes so zero stale
  // state can render or bleed across accounts/batches. Ref invalidation runs in useLayoutEffect.
  const batchKeyChanged = !Object.is(trackedBatchKey, batchKey)
  if (batchKeyChanged) {
    setTrackedBatchKey(batchKey)
    setPreviewFilter('all')
    setExistingFilter('all')
    setDragOver(false)
    setManualDrafts({})
    setLocalResolutions({})
    setStagedFiles(new Map())
    setPasteText('')
    setPasteDevice('')
    setPasteError(null)
    setPickerWarning(null)
    setActionError(null)
    setActionPending(null)
    setPendingRelocate(null)
    setRelocateSubmitting(false)
    setRelocateUncertainLock(null)
    setRelocateLocatorDraft('')
    setRelocateDeviceDraft('')
    setRelocateReasonDraft('')
    setRelocateError(null)
    setRelocateInvalidatedMessage(null)
    setAnnouncement('')
  }

  const effectiveRelocateUncertainLock = batchKeyChanged ? null : relocateUncertainLock
  const isRelocateUncertainLockStillActive =
    effectiveRelocateUncertainLock !== null &&
    existingFiles.some(
      (f) =>
        f.id === effectiveRelocateUncertainLock.fileId &&
        f.version === effectiveRelocateUncertainLock.expectedVersion &&
        f.sourceId === effectiveRelocateUncertainLock.sourceId &&
        f.availability === effectiveRelocateUncertainLock.availabilityAtAttempt &&
        f.relativePath === effectiveRelocateUncertainLock.relativePathAtAttempt &&
        f.device === effectiveRelocateUncertainLock.deviceAtAttempt,
    )
  if (effectiveRelocateUncertainLock !== null && !isRelocateUncertainLockStillActive) {
    setRelocateUncertainLock(null)
  }

  if (disabled && actionPending !== null) {
    setActionPending(null)
  }

  // Continuously validate open Relocate Dialog against live file version, sourceId,
  // availability, locator/device, and handler/disabled permissions.
  // Once invalidated (including permission revoke), discard immediately so subsequent
  // re-granting of permission NEVER resurrects the stale dialog.
  const effectivePendingRelocate = batchKeyChanged ? null : pendingRelocate
  const relocateValidity =
    effectivePendingRelocate !== null
      ? evaluateRelocateTargetValidity(effectivePendingRelocate, existingFiles, {
          disabled,
          hasRelocateHandler: Boolean(onRelocateExternal),
        })
      : null

  if (effectivePendingRelocate !== null && relocateValidity !== null && !relocateValidity.valid) {
    setPendingRelocate(null)
    setRelocateSubmitting(false)
    setRelocateError(null)
    setRelocateInvalidatedMessage(
      `原件版本、来源、托管状态或操作权限已变化，旧重新定位确认已废弃，请核对最新信息后重试。（${relocateValidity.reason}）`,
    )
    setAnnouncement(
      '原件版本、来源、托管状态或操作权限已变化，旧重新定位确认已废弃，请核对最新信息后重试。',
    )
  }

  const relocatingFile: ExistingFileReference | null =
    effectivePendingRelocate !== null && relocateValidity !== null && relocateValidity.valid
      ? relocateValidity.liveFile
      : null

  const instanceIdPrefix = useId()
  const headingId = useId()
  const pasteTextId = useId()
  const pasteHintId = useId()
  const pasteErrorId = useId()
  const pasteDeviceId = useId()
  const relocateFormId = useId()
  const relocateLocatorId = useId()
  const relocateLocatorHintId = useId()
  const relocateLocatorErrorId = useId()
  const relocateDeviceId = useId()
  const relocateReasonId = useId()

  useLayoutEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      activeRelocateTokenRef.current = 0
      actionSeqRef.current += 1
      copySeqRef.current += 1
      resolveSeqBySlotRef.current.clear()
    }
  }, [])

  useLayoutEffect(() => {
    batchEpochRef.current += 1
    resolveSeqBySlotRef.current.clear()
    actionSeqRef.current += 1
    copySeqRef.current += 1
    activeRelocateTokenRef.current = 0
    relocateTriggerRef.current = null
  }, [batchKey])

  useLayoutEffect(() => {
    if (pendingRelocate === null) {
      activeRelocateTokenRef.current = 0
    }
  }, [pendingRelocate])

  useLayoutEffect(() => {
    if (disabled) {
      resolveSeqBySlotRef.current.clear()
      actionSeqRef.current += 1
      copySeqRef.current += 1
    }
  }, [disabled])

  useEffect(() => {
    const dirInput = dirInputRef.current
    if (!dirInput) return
    dirInput.setAttribute('webkitdirectory', '')
    dirInput.setAttribute('directory', '')
  }, [])

  const effectiveMaxEntries = limits.maxEntries ?? DEFAULT_PATH_PREVIEW_LIMITS.maxEntries

  const rawPreview = useMemo(
    () =>
      previewDirectoryFiles(inputs, {
        limits,
        ...(candidates !== undefined ? { candidates } : {}),
      }),
    [inputs, limits, candidates],
  )

  const entrySlotMetaById = useMemo(() => {
    const map = new Map<string, EntrySlotMeta>()
    const seenRefs = new Map<RawPathFileInput, number>()

    for (const entry of rawPreview.entries) {
      const raw = inputs[entry.orderIndex]
      const fingerprint = raw ? buildInputItemFingerprint(raw) : `missing:${entry.entryId}`
      let slotKey: string
      const explicitId = raw?.id?.trim()
      if (explicitId && explicitId.length > 0) {
        slotKey = `id:${entry.entryId}`
      } else if (raw) {
        let baseSlot = objectSlotMapRef.current.get(raw)
        if (!baseSlot) {
          slotSeqRef.current += 1
          baseSlot = `ref-${slotSeqRef.current}`
          objectSlotMapRef.current.set(raw, baseSlot)
        }
        const occ = seenRefs.get(raw) ?? 0
        seenRefs.set(raw, occ + 1)
        slotKey = occ === 0 ? baseSlot : `${baseSlot}#occ-${occ}`
      } else {
        slotKey = `pos:${entry.entryId}`
      }
      map.set(entry.entryId, { slotKey, fingerprint, raw })
    }

    return map
  }, [rawPreview.entries, inputs])

  const liveFingerprintsBySlot = useMemo(() => {
    const map = new Map<string, string>()
    for (const meta of entrySlotMetaById.values()) {
      map.set(meta.slotKey, meta.fingerprint)
    }
    return map
  }, [entrySlotMetaById])

  // Bind initialManagedFiles once per (batchKey, initialManagedFiles contents) to each entry's
  // stable slotKey + fingerprint so deleting an earlier ID-less item NEVER shifts its File onto
  // the next item—even when the parent recreates an equivalent Map reference on rerender.
  const needsInitialFilesBind =
    trackedInitialFilesBinding === null ||
    !Object.is(trackedInitialFilesBinding.batchKey, batchKey) ||
    !areManagedFileMapsEqual(trackedInitialFilesBinding.propMap, initialManagedFiles)
  const effectiveBoundInitialFiles = useMemo(() => {
    if (!needsInitialFilesBind) return boundInitialFiles
    const next = new Map<string, StagedFileRecord>()
    if (initialManagedFiles && initialManagedFiles.size > 0) {
      for (const entry of rawPreview.entries) {
        const file = initialManagedFiles.get(entry.entryId)
        if (!file) continue
        const meta = entrySlotMetaById.get(entry.entryId)
        if (!meta) continue
        next.set(meta.slotKey, { file, fingerprint: meta.fingerprint })
      }
    }
    return next
  }, [
    needsInitialFilesBind,
    boundInitialFiles,
    initialManagedFiles,
    rawPreview.entries,
    entrySlotMetaById,
  ])

  if (needsInitialFilesBind) {
    setTrackedInitialFilesBinding({ batchKey, propMap: initialManagedFiles })
    setBoundInitialFiles(effectiveBoundInitialFiles)
  }

  useLayoutEffect(() => {
    latestBatchKeyRef.current = batchKey
    latestExistingFilesRef.current = existingFiles
    latestDisabledRef.current = disabled
    latestOnRelocateRef.current = onRelocateExternal
    latestFingerprintsBySlotRef.current = liveFingerprintsBySlot
  })

  useLayoutEffect(() => {
    for (const [slotKey, record] of resolveSeqBySlotRef.current.entries()) {
      if (liveFingerprintsBySlot.get(slotKey) !== record.fingerprint) {
        resolveSeqBySlotRef.current.delete(slotKey)
      }
    }
  }, [liveFingerprintsBySlot])

  // Prune stale drafts, local resolutions, in-flight resolve tokens, and staged File handles
  // whenever inputs change (e.g. parent removed items or replaced an item with the same explicit ID),
  // while preserving held File handles for items truncated beyond `limits.maxEntries`.
  useEffect(() => {
    const validBySlot = new Map<string, string>()
    for (const meta of entrySlotMetaById.values()) {
      validBySlot.set(meta.slotKey, meta.fingerprint)
    }

    const validForStagedFiles = new Map<string, string>(validBySlot)
    if (inputs.length > rawPreview.entries.length) {
      const seenTailRefs = new Map<RawPathFileInput, number>()
      for (let i = rawPreview.entries.length; i < inputs.length; i += 1) {
        const raw = inputs[i]
        if (!raw) continue
        const fp = buildInputItemFingerprint(raw)
        const explicitId = raw.id?.trim()
        if (explicitId && explicitId.length > 0) {
          const slotKey = `id:${explicitId}`
          if (!validForStagedFiles.has(slotKey)) {
            validForStagedFiles.set(slotKey, fp)
          }
        } else {
          const existingSlot = objectSlotMapRef.current.get(raw)
          if (existingSlot) {
            const occ = seenTailRefs.get(raw) ?? 0
            seenTailRefs.set(raw, occ + 1)
            const slotKey = occ === 0 ? existingSlot : `${existingSlot}#occ-${occ}`
            if (!validForStagedFiles.has(slotKey)) {
              validForStagedFiles.set(slotKey, fp)
            }
          }
        }
      }
    }

    for (const [slotKey, record] of resolveSeqBySlotRef.current.entries()) {
      if (validBySlot.get(slotKey) !== record.fingerprint) {
        resolveSeqBySlotRef.current.delete(slotKey)
      }
    }

    setManualDrafts((prev) => {
      const entries = Object.entries(prev)
      if (entries.length === 0) return prev
      let changed = false
      const next: Record<string, InlineManualDraft> = {}
      for (const [key, value] of entries) {
        if (validBySlot.get(key) === value.fingerprint) {
          next[key] = value
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })

    setLocalResolutions((prev) => {
      const entries = Object.entries(prev)
      if (entries.length === 0) return prev
      let changed = false
      const next: Record<string, StoredAmbiguityResolution> = {}
      for (const [key, value] of entries) {
        if (validBySlot.get(key) === value.fingerprint) {
          next[key] = value
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })

    setStagedFiles((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Map<string, StagedFileRecord>()
      for (const [key, value] of prev.entries()) {
        if (validForStagedFiles.get(key) === value.fingerprint) {
          next.set(key, value)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })

    setBoundInitialFiles((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Map<string, StagedFileRecord>()
      for (const [key, value] of prev.entries()) {
        if (validForStagedFiles.get(key) === value.fingerprint) {
          next.set(key, value)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [entrySlotMetaById, inputs, rawPreview.entries.length])

  const effectiveLocalResolutions = useMemo(() => {
    const mapped: Record<string, AmbiguityResolutionDecision> = {}
    for (const entry of rawPreview.entries) {
      const meta = entrySlotMetaById.get(entry.entryId)
      if (!meta) continue
      const stored = localResolutions[meta.slotKey]
      if (stored && stored.fingerprint === meta.fingerprint) {
        mapped[entry.entryId] = stored.decision
      }
    }
    return mapped
  }, [rawPreview.entries, entrySlotMetaById, localResolutions])

  const effectiveResolutions = resolutions ?? effectiveLocalResolutions

  const effectivePreview = useMemo(
    () => computeEffectivePreview(rawPreview, effectiveResolutions),
    [rawPreview, effectiveResolutions],
  )

  const filteredEntries = useMemo(
    () => filterPreviewEntries(effectivePreview.entries, previewFilter),
    [effectivePreview.entries, previewFilter],
  )

  const entriesById = useMemo(() => {
    const map = new Map<string, PreviewedPathEntry>()
    for (const entry of effectivePreview.entries) {
      map.set(entry.entryId, entry)
    }
    return map
  }, [effectivePreview.entries])

  const filteredTree = useMemo(
    () =>
      previewFilter === 'all'
        ? effectivePreview.tree
        : buildPathHierarchyTree(filteredEntries),
    [effectivePreview.tree, filteredEntries, previewFilter],
  )

  const filteredExistingFiles = useMemo(
    () => filterExistingFiles(existingFiles, existingFilter),
    [existingFiles, existingFilter],
  )

  function getEntrySlotMeta(entry: PreviewedPathEntry): EntrySlotMeta {
    return (
      entrySlotMetaById.get(entry.entryId) ?? {
        slotKey: `pos:${entry.entryId}`,
        fingerprint: `missing:${entry.entryId}`,
        raw: undefined,
      }
    )
  }

  function inspectManagedFileHandle(entry: PreviewedPathEntry): ManagedFileHandleInspection {
    if (
      entry.availability !== 'managed_candidate' ||
      entry.externalOnly ||
      entry.sizeBand === 'over_hard_limit'
    ) {
      return { status: 'none' }
    }
    const meta = getEntrySlotMeta(entry)
    const held = stagedFiles.get(meta.slotKey)
    const candidateRecord =
      held && held.fingerprint === meta.fingerprint
        ? held
        : effectiveBoundInitialFiles.get(meta.slotKey)
    if (!candidateRecord || candidateRecord.fingerprint !== meta.fingerprint) {
      return { status: 'none' }
    }
    if (isManagedFileHandleMatchingEntry(entry, candidateRecord.file, limits.maxFileBytes)) {
      return { status: 'matched', file: candidateRecord.file }
    }
    return {
      status: 'mismatch',
      reason: `本地文件「${candidateRecord.file.name}」与条目「${entry.basename || entry.rawName}」的名称、大小或相对路径不一致，已阻止托管暂存。`,
    }
  }

  const { managedEntries, externalEntries } = useMemo(() => {
    const base = getStageablePreviewEntries(effectivePreview.entries)
    const verifiedManaged = base.managedEntries.filter((entry) => {
      const meta = entrySlotMetaById.get(entry.entryId)
      if (!meta) return true
      const held = stagedFiles.get(meta.slotKey)
      const record =
        held && held.fingerprint === meta.fingerprint
          ? held
          : effectiveBoundInitialFiles.get(meta.slotKey)
      if (!record || record.fingerprint !== meta.fingerprint) return true
      return isManagedFileHandleMatchingEntry(entry, record.file, limits.maxFileBytes)
    })
    return {
      managedEntries: verifiedManaged,
      externalEntries: base.externalEntries,
    }
  }, [
    effectivePreview.entries,
    entrySlotMetaById,
    stagedFiles,
    effectiveBoundInitialFiles,
    limits.maxFileBytes,
  ])

  function announce(message: string) {
    setAnnouncement(message)
  }

  function nextUniqueIdSeq(): number {
    idSeqRef.current += 1
    return idSeqRef.current
  }

  function handlePickedFiles(
    fileList: FileList | readonly BrowserFileWithRelativePath[] | null,
    origin: 'directory_picker' | 'file_picker' | 'drag_drop',
  ) {
    if (disabled || actionPending !== null || !onInputsChange || !fileList || fileList.length === 0) {
      return
    }
    setActionError(null)
    const files = Array.from(fileList) as readonly BrowserFileWithRelativePath[]
    const allocatedIds = allocateUniqueInputIds(inputs, origin, files.length, nextUniqueIdSeq)
    const { inputs: nextInputs, managedFilesByEntryId } = convertBrowserFilesWithHandles(
      files,
      origin,
      {
        device: pasteDevice || undefined,
        allocatedIds,
        maxManagedBytes: limits.maxFileBytes,
      },
    )

    try {
      onInputsChange([...inputs, ...nextInputs])
    } catch {
      setActionError('加入文件清单失败，请稍后重试。')
      announce('')
      return
    }

    if (managedFilesByEntryId.size > 0) {
      setStagedFiles((prev) => {
        const next = new Map(prev)
        for (const item of nextInputs) {
          if (!item.id) continue
          const file = managedFilesByEntryId.get(item.id)
          if (!file) continue
          next.set(`id:${item.id}`, {
            file,
            fingerprint: buildInputItemFingerprint(item),
          })
        }
        return next
      })
    }

    const missingPathCount = nextInputs.filter((item) => item.hasRealPath === false).length
    if (missingPathCount > 0) {
      setPickerWarning(
        `浏览器未提供 ${missingPathCount} 项的真实目录路径（系统不会编造绝对路径）；常规大小文件可直接暂存托管原件，如需仅登记位置或存在 fakepath 请手工补充位置。`,
      )
      announce(`已加入 ${nextInputs.length} 项文件，其中 ${missingPathCount} 项未提供本机真实路径。`)
    } else {
      setPickerWarning(null)
      announce(`已加入 ${nextInputs.length} 项文件到预览清单。`)
    }
  }

  function handleMultiFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.currentTarget.files
    handlePickedFiles(selected, 'file_picker')
    event.currentTarget.value = ''
  }

  function handleDirInputChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.currentTarget.files
    handlePickedFiles(selected, 'directory_picker')
    event.currentTarget.value = ''
  }

  function triggerPicker(ref: React.RefObject<HTMLInputElement | null>, label: string) {
    if (disabled || actionPending !== null || !onInputsChange) return
    try {
      ref.current?.click()
    } catch {
      setPickerWarning(`无法打开${label}（可能受浏览器权限限制），请改用右侧「手工粘贴路径」兜底。`)
      announce(`无法打开${label}，请改用手工粘贴路径。`)
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    setDragOver(false)
    if (disabled || actionPending !== null || !onInputsChange) return
    event.preventDefault()
    const files = event.dataTransfer?.files
    if (files && files.length > 0) {
      handlePickedFiles(files, 'drag_drop')
    }
  }

  function handlePasteSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || actionPending !== null || !onInputsChange) return
    setActionError(null)

    if (pasteText.trim().length === 0) {
      setPasteError('请先粘贴至少一条文件或目录路径（每行一条）。')
      pasteTextareaRef.current?.focus()
      return
    }

    const parsed = parsePastedPathLines(pasteText, {
      defaultDevice: pasteDevice.trim() || undefined,
    })

    if (parsed.inputs.length === 0) {
      setPasteError('未识别到有效路径行，请检查粘贴内容后重试。')
      pasteTextareaRef.current?.focus()
      return
    }

    const allocatedIds = allocateUniqueInputIds(
      inputs,
      'pasted',
      parsed.inputs.length,
      nextUniqueIdSeq,
    )
    const stampedInputs = parsed.inputs.map((item, idx) => ({
      ...item,
      id: item.id ?? allocatedIds[idx]!,
    }))

    try {
      onInputsChange([...inputs, ...stampedInputs])
    } catch {
      setActionError('写入粘贴路径失败，请稍后重试。')
      announce('')
      return
    }

    setPasteError(null)
    setPasteText('')
    announce(
      `已解析 ${stampedInputs.length} 条粘贴路径并加入预览清单${
        parsed.skippedBlankLines > 0 ? `（跳过 ${parsed.skippedBlankLines} 个空行）` : ''
      }。`,
    )
  }

  function getManualDraft(entry: PreviewedPathEntry, meta: EntrySlotMeta): InlineManualDraft {
    const existing = manualDrafts[meta.slotKey]
    if (existing && existing.fingerprint === meta.fingerprint) return existing
    return {
      locator: entry.normalizedPath ?? '',
      device: entry.device ?? '',
      fingerprint: meta.fingerprint,
    }
  }

  function updateManualDraft(
    meta: EntrySlotMeta,
    patch: Partial<Omit<InlineManualDraft, 'fingerprint'>>,
    fallback: InlineManualDraft,
  ) {
    setManualDrafts((prev) => {
      const current = prev[meta.slotKey]
      const base = current && current.fingerprint === meta.fingerprint ? current : fallback
      return {
        ...prev,
        [meta.slotKey]: {
          ...base,
          ...patch,
          fingerprint: meta.fingerprint,
        },
      }
    })
  }

  function handleManualLocatorSave(
    event: FormEvent<HTMLFormElement>,
    entry: PreviewedPathEntry,
    meta: EntrySlotMeta,
  ) {
    event.preventDefault()
    if (disabled || actionPending !== null || !onInputsChange) return
    setActionError(null)
    const draft = getManualDraft(entry, meta)
    const rawItem = meta.raw
    const originalFileName =
      rawItem !== undefined
        ? isBrowserFakePath(rawItem.name)
          ? extractBasenameFromRawName(rawItem.name)
          : rawItem.name
        : entry.basename || entry.rawName
    const isManagedEligibleForRelative =
      rawItem !== undefined &&
      rawItem.externalOnly !== true &&
      rawItem.permissionDenied !== true &&
      rawItem.bytes !== null &&
      rawItem.bytes !== undefined &&
      Number.isSafeInteger(rawItem.bytes) &&
      rawItem.bytes >= 0 &&
      rawItem.bytes <= limits.maxFileBytes

    const result = validateManualLocatorEdit(draft.locator, draft.device, {
      ...(isManagedEligibleForRelative && originalFileName.length > 0
        ? { expectManagedRelativeName: originalFileName }
        : {}),
    })
    if (!result.ok) {
      updateManualDraft(meta, { error: result.error, errorField: result.field }, draft)
      announce(`手工位置校验未通过：${result.error}`)
      return
    }

    const nextInputs = applyManualLocatorToInputs(
      inputs,
      { entryId: entry.entryId, orderIndex: entry.orderIndex },
      result,
      { maxEntries: effectiveMaxEntries, maxFileBytes: limits.maxFileBytes },
    )
    if (nextInputs === inputs) return

    const updatedIndex = inputs.findIndex((item, idx) => nextInputs[idx] !== item)
    const updatedItem = updatedIndex >= 0 ? nextInputs[updatedIndex] : undefined

    try {
      onInputsChange(nextInputs)
    } catch {
      setActionError('保存手工位置失败，请稍后重试。')
      announce('')
      return
    }

    if (updatedItem) {
      const heldFromStaged = stagedFiles.get(meta.slotKey)
      const heldFromInitial = effectiveBoundInitialFiles.get(meta.slotKey)
      const matchedHeld =
        heldFromStaged && heldFromStaged.fingerprint === meta.fingerprint
          ? heldFromStaged
          : heldFromInitial && heldFromInitial.fingerprint === meta.fingerprint
            ? heldFromInitial
            : undefined

      if (matchedHeld) {
        const nextFingerprint = buildInputItemFingerprint(updatedItem)
        const fileMatchesUpdated =
          updatedItem.externalOnly !== true &&
          matchedHeld.file.name === updatedItem.name &&
          Number.isSafeInteger(matchedHeld.file.size) &&
          matchedHeld.file.size >= 0 &&
          matchedHeld.file.size <= limits.maxFileBytes &&
          (updatedItem.bytes == null || matchedHeld.file.size === updatedItem.bytes)

        setStagedFiles((prev) => {
          const next = new Map(prev)
          if (fileMatchesUpdated) {
            next.set(meta.slotKey, { file: matchedHeld.file, fingerprint: nextFingerprint })
          } else {
            next.delete(meta.slotKey)
          }
          return next
        })

        setBoundInitialFiles((prev) => {
          if (!prev.has(meta.slotKey)) return prev
          const next = new Map(prev)
          next.delete(meta.slotKey)
          return next
        })
      }
    }

    setManualDrafts((prev) => {
      if (!(meta.slotKey in prev)) return prev
      const copy = { ...prev }
      delete copy[meta.slotKey]
      return copy
    })
    announce(
      `已更新「${formatSafeDisplayText(originalFileName || entry.basename || entry.rawName)}」的手工位置为 ${formatSafeDisplayText(result.normalizedLocator)}。`,
    )
  }

  function handleRemoveEntry(entry: PreviewedPathEntry, meta: EntrySlotMeta) {
    if (disabled || actionPending !== null || !onInputsChange) return
    setActionError(null)
    const nextInputs = removeInputByEntry(
      inputs,
      {
        entryId: entry.entryId,
        orderIndex: entry.orderIndex,
      },
      { maxEntries: effectiveMaxEntries },
    )
    if (nextInputs === inputs) return

    try {
      onInputsChange(nextInputs)
    } catch {
      setActionError('移除条目失败，请稍后重试。')
      announce('')
      return
    }

    resolveSeqBySlotRef.current.delete(meta.slotKey)
    setManualDrafts((prev) => {
      if (!(meta.slotKey in prev)) return prev
      const copy = { ...prev }
      delete copy[meta.slotKey]
      return copy
    })
    setLocalResolutions((prev) => {
      if (!(meta.slotKey in prev)) return prev
      const copy = { ...prev }
      delete copy[meta.slotKey]
      return copy
    })
    setStagedFiles((prev) => {
      if (!prev.has(meta.slotKey)) return prev
      const next = new Map(prev)
      next.delete(meta.slotKey)
      return next
    })
    setBoundInitialFiles((prev) => {
      if (!prev.has(meta.slotKey)) return prev
      const next = new Map(prev)
      next.delete(meta.slotKey)
      return next
    })
    announce(`已从预览清单移除「${formatSafeDisplayText(entry.basename || entry.rawName)}」。`)
  }

  function handleAmbiguityDecision(
    entry: PreviewedPathEntry,
    meta: EntrySlotMeta,
    decision: AmbiguityResolutionDecision,
  ) {
    if (disabled) return
    if (resolutions !== undefined && !onResolveAmbiguity) return
    setActionError(null)

    const isUncontrolled = resolutions === undefined
    const successMessage = formatDecisionAnnouncement(decision)

    resolveSeqGlobalRef.current += 1
    const seq = resolveSeqGlobalRef.current
    resolveSeqBySlotRef.current.set(meta.slotKey, { seq, fingerprint: meta.fingerprint })

    if (!onResolveAmbiguity) {
      if (isUncontrolled) {
        setLocalResolutions((prev) => ({
          ...prev,
          [meta.slotKey]: { decision, fingerprint: meta.fingerprint },
        }))
      }
      announce(successMessage)
      return
    }

    const batchAtStart = latestBatchKeyRef.current
    const batchEpochAtStart = batchEpochRef.current
    try {
      const result = onResolveAmbiguity(entry.entryId, decision)
      if (isPromiseLike(result)) {
        announce('正在提交歧义裁决，等待回执…')
        void Promise.resolve(result).then(
          () => {
            const activeSlotRecord = resolveSeqBySlotRef.current.get(meta.slotKey)
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              activeSlotRecord === undefined ||
              activeSlotRecord.seq !== seq ||
              activeSlotRecord.fingerprint !== meta.fingerprint ||
              latestFingerprintsBySlotRef.current.get(meta.slotKey) !== meta.fingerprint
            ) {
              return
            }
            if (isUncontrolled) {
              setLocalResolutions((prev) => ({
                ...prev,
                [meta.slotKey]: { decision, fingerprint: meta.fingerprint },
              }))
            }
            announce(successMessage)
          },
          () => {
            const activeSlotRecord = resolveSeqBySlotRef.current.get(meta.slotKey)
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              activeSlotRecord === undefined ||
              activeSlotRecord.seq !== seq ||
              activeSlotRecord.fingerprint !== meta.fingerprint ||
              latestFingerprintsBySlotRef.current.get(meta.slotKey) !== meta.fingerprint
            ) {
              return
            }
            setActionError('提交歧义裁决失败，请稍后重试。')
            announce('')
          },
        )
        return
      }
      if (isUncontrolled) {
        setLocalResolutions((prev) => ({
          ...prev,
          [meta.slotKey]: { decision, fingerprint: meta.fingerprint },
        }))
      }
      announce(successMessage)
    } catch {
      setActionError('提交歧义裁决失败，请稍后重试。')
      announce('')
    }
  }

  function handleStageManaged() {
    if (disabled || !onStageManaged || managedEntries.length === 0 || actionPending !== null) return
    setActionError(null)

    const handoffFiles = new Map<string, File>()
    for (const entry of managedEntries) {
      const inspection = inspectManagedFileHandle(entry)
      if (inspection.status === 'mismatch') {
        setActionError(inspection.reason)
        announce(`托管暂存校验未通过：${inspection.reason}`)
        return
      }
      if (inspection.status === 'matched') {
        handoffFiles.set(entry.entryId, inspection.file)
      }
    }

    const batchValidation = validateManagedStageBatch(
      managedEntries,
      handoffFiles,
      limits.maxFileBytes,
    )
    if (!batchValidation.ok) {
      setActionError(batchValidation.reason)
      announce(`托管暂存校验未通过：${batchValidation.reason}`)
      return
    }

    actionSeqRef.current += 1
    const seq = actionSeqRef.current
    const count = managedEntries.length
    const batchAtStart = latestBatchKeyRef.current
    const batchEpochAtStart = batchEpochRef.current
    try {
      const result = onStageManaged(managedEntries, handoffFiles)
      if (isPromiseLike(result)) {
        setActionPending('stage_managed')
        announce('正在提交托管原件暂存请求，等待回执…')
        void Promise.resolve(result).then(
          () => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              actionSeqRef.current !== seq
            ) {
              return
            }
            setActionPending(null)
            announce(`已暂存 ${count} 项托管原件。`)
          },
          (error) => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              actionSeqRef.current !== seq
            ) {
              return
            }
            setActionPending(null)
            const failureKind = classifyMutationFailure(error)
            setActionError(
              failureKind === 'definite_rejection'
                ? '暂存托管原件失败，请求已被拒绝，未完成暂存，请核对后重试。'
                : '暂存托管原件失败（未收到确认回执，无法判断是否已写入），请先核对当前状态，避免直接重发。',
            )
            announce('')
          },
        )
        return
      }
      announce(`已暂存 ${count} 项托管原件。`)
    } catch (error) {
      const failureKind = classifyMutationFailure(error)
      setActionError(
        failureKind === 'definite_rejection'
          ? '暂存托管原件失败，请求已被拒绝，未完成暂存，请核对后重试。'
          : '暂存托管原件失败（未收到确认回执，无法判断是否已写入），请先核对当前状态，避免直接重发。',
      )
      announce('')
    }
  }

  function handleStageExternal() {
    if (disabled || !onStageExternal || externalEntries.length === 0 || actionPending !== null) {
      return
    }
    setActionError(null)

    actionSeqRef.current += 1
    const seq = actionSeqRef.current
    const count = externalEntries.length
    const batchAtStart = latestBatchKeyRef.current
    const batchEpochAtStart = batchEpochRef.current
    try {
      const result = onStageExternal(externalEntries)
      if (isPromiseLike(result)) {
        setActionPending('stage_external')
        announce('正在提交外部位置登记请求，等待回执…')
        void Promise.resolve(result).then(
          () => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              actionSeqRef.current !== seq
            ) {
              return
            }
            setActionPending(null)
            announce(`已提交 ${count} 项为仅登记外部位置。`)
          },
          (error) => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              actionSeqRef.current !== seq
            ) {
              return
            }
            setActionPending(null)
            const failureKind = classifyMutationFailure(error)
            setActionError(
              failureKind === 'definite_rejection'
                ? '仅登记外部位置失败，请求已被拒绝，未完成登记，请核对后重试。'
                : '仅登记外部位置失败（未收到确认回执，无法判断是否已写入），请先核对当前状态，避免直接重发。',
            )
            announce('')
          },
        )
        return
      }
      announce(`已提交 ${count} 项为仅登记外部位置。`)
    } catch (error) {
      const failureKind = classifyMutationFailure(error)
      setActionError(
        failureKind === 'definite_rejection'
          ? '仅登记外部位置失败，请求已被拒绝，未完成登记，请核对后重试。'
          : '仅登记外部位置失败（未收到确认回执，无法判断是否已写入），请先核对当前状态，避免直接重发。',
      )
      announce('')
    }
  }

  function handleOpenReverseTrace(target: ReverseTraceTarget) {
    if (disabled || !onOpenReverseTrace || actionPending !== null) return
    setActionError(null)

    actionSeqRef.current += 1
    const seq = actionSeqRef.current
    const batchAtStart = latestBatchKeyRef.current
    const batchEpochAtStart = batchEpochRef.current
    const safeTargetLabel = formatSafeDisplayText(target.label)
    try {
      const result = onOpenReverseTrace(target)
      if (isPromiseLike(result)) {
        setActionPending('reverse_trace')
        announce('正在打开反向追溯，等待响应…')
        void Promise.resolve(result).then(
          () => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              actionSeqRef.current !== seq
            ) {
              return
            }
            setActionPending(null)
            announce(`已打开反向追溯：${safeTargetLabel}。`)
          },
          () => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              actionSeqRef.current !== seq
            ) {
              return
            }
            setActionPending(null)
            setActionError('打开反向追溯失败，请稍后重试。')
            announce('')
          },
        )
        return
      }
      announce(`已打开反向追溯：${safeTargetLabel}。`)
    } catch {
      setActionError('打开反向追溯失败，请稍后重试。')
      announce('')
    }
  }

  function handleCancel() {
    if (disabled || !onCancel || actionPending !== null) return
    setActionError(null)

    actionSeqRef.current += 1
    const seq = actionSeqRef.current
    const batchAtStart = latestBatchKeyRef.current
    const batchEpochAtStart = batchEpochRef.current
    try {
      const result = onCancel()
      if (isPromiseLike(result)) {
        setActionPending('cancel')
        void Promise.resolve(result).then(
          () => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              actionSeqRef.current !== seq
            ) {
              return
            }
            setActionPending(null)
            announce('已取消当前文件整理操作。')
          },
          () => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              !Object.is(latestBatchKeyRef.current, batchAtStart) ||
              batchEpochRef.current !== batchEpochAtStart ||
              actionSeqRef.current !== seq
            ) {
              return
            }
            setActionPending(null)
            setActionError('取消操作失败，请稍后重试。')
            announce('')
          },
        )
        return
      }
      announce('已取消当前文件整理操作。')
    } catch {
      setActionError('取消操作失败，请稍后重试。')
      announce('')
    }
  }

  function handleCopyExistingLocator(file: ExistingFileReference) {
    if (disabled) return
    setActionError(null)
    const batchAtStart = latestBatchKeyRef.current
    const batchEpochAtStart = batchEpochRef.current
    copySeqRef.current += 1
    const copySeq = copySeqRef.current
    const safeLocatorDisplay = formatSafeDisplayText(file.relativePath)

    const isCopyStillValid = (): boolean =>
      isMountedRef.current &&
      !latestDisabledRef.current &&
      copySeqRef.current === copySeq &&
      Object.is(latestBatchKeyRef.current, batchAtStart) &&
      batchEpochRef.current === batchEpochAtStart &&
      latestExistingFilesRef.current.some(
        (f) =>
          f.id === file.id &&
          f.version === file.version &&
          f.relativePath === file.relativePath,
      )

    if (onCopyLocator) {
      try {
        const result = onCopyLocator(file.relativePath)
        if (isPromiseLike(result)) {
          void Promise.resolve(result).then(
            () => {
              if (!isCopyStillValid()) {
                return
              }
              announce(`已复制位置：${safeLocatorDisplay}`)
            },
            () => {
              if (!isCopyStillValid()) {
                return
              }
              setActionError('复制位置失败，请手动选中复制。')
              announce('')
            },
          )
          return
        }
        announce(`已复制位置：${safeLocatorDisplay}`)
      } catch {
        setActionError('复制位置失败，请手动选中复制。')
        announce('')
      }
      return
    }

    const clipboard =
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
        ? navigator.clipboard
        : null

    if (!clipboard) {
      setActionError('剪贴板不可用或被拒绝，未复制成功，请手动选中复制。')
      announce('')
      return
    }

    try {
      const writeResult = clipboard.writeText(file.relativePath)
      void Promise.resolve(writeResult).then(
        () => {
          if (!isCopyStillValid()) {
            return
          }
          announce(`已复制位置：${safeLocatorDisplay}`)
        },
        () => {
          if (!isCopyStillValid()) {
            return
          }
          setActionError('剪贴板不可用或被拒绝，未复制成功，请手动选中复制。')
          announce('')
        },
      )
    } catch {
      setActionError('剪贴板不可用或被拒绝，未复制成功，请手动选中复制。')
      announce('')
    }
  }

  function isFileLockedForRelocate(file: ExistingFileReference): boolean {
    return (
      isRelocateUncertainLockStillActive &&
      effectiveRelocateUncertainLock !== null &&
      effectiveRelocateUncertainLock.fileId === file.id &&
      effectiveRelocateUncertainLock.expectedVersion === file.version &&
      effectiveRelocateUncertainLock.sourceId === file.sourceId &&
      effectiveRelocateUncertainLock.availabilityAtAttempt === file.availability &&
      effectiveRelocateUncertainLock.relativePathAtAttempt === file.relativePath &&
      effectiveRelocateUncertainLock.deviceAtAttempt === file.device
    )
  }

  function openRelocateDialog(file: ExistingFileReference, triggerEl: HTMLButtonElement) {
    if (
      disabled ||
      !onRelocateExternal ||
      file.availability === 'managed' ||
      isFileLockedForRelocate(file)
    ) {
      return
    }
    relocateTriggerRef.current = triggerEl
    relocateTokenSeqRef.current += 1
    const token = relocateTokenSeqRef.current
    activeRelocateTokenRef.current = token
    setPendingRelocate({
      fileId: file.id,
      expectedVersion: file.version,
      sourceId: file.sourceId,
      availabilityAtOpen: file.availability,
      relativePathAtOpen: file.relativePath,
      deviceAtOpen: file.device,
      labelAtOpen: file.label,
      requestToken: token,
      batchKeyAtOpen: latestBatchKeyRef.current,
      batchEpochAtOpen: batchEpochRef.current,
    })
    setRelocateSubmitting(false)
    setRelocateInvalidatedMessage(null)
    setRelocateLocatorDraft(file.relativePath)
    setRelocateDeviceDraft(file.device)
    setRelocateReasonDraft('')
    setRelocateError(null)
  }

  function closeRelocateDialog() {
    if (relocateSubmitting) return
    activeRelocateTokenRef.current = 0
    setPendingRelocate(null)
    setRelocateError(null)
  }

  function submitRelocation() {
    if (disabled || relocateSubmitting || !pendingRelocate) return
    if (relocatingFile !== null && isFileLockedForRelocate(relocatingFile)) return

    if (
      !Object.is(latestBatchKeyRef.current, pendingRelocate.batchKeyAtOpen) ||
      (pendingRelocate.batchEpochAtOpen !== undefined &&
        batchEpochRef.current !== pendingRelocate.batchEpochAtOpen)
    ) {
      activeRelocateTokenRef.current = 0
      setPendingRelocate(null)
      setRelocateSubmitting(false)
      setRelocateError(null)
      return
    }

    const liveHandler = latestOnRelocateRef.current
    const liveCheck = evaluateRelocateTargetValidity(
      pendingRelocate,
      latestExistingFilesRef.current,
      {
        disabled: latestDisabledRef.current,
        hasRelocateHandler: Boolean(liveHandler),
      },
    )
    if (!liveCheck.valid || !liveHandler) {
      activeRelocateTokenRef.current = 0
      setPendingRelocate(null)
      setRelocateSubmitting(false)
      setRelocateError(null)
      setRelocateInvalidatedMessage(
        `原件版本、来源、托管状态或操作权限已变化，旧重新定位确认已废弃，请核对最新信息后重试。（${
          !liveCheck.valid ? liveCheck.reason : '缺少重新定位处理回调。'
        }）`,
      )
      announce(
        '原件版本、来源、托管状态或操作权限已变化，旧重新定位确认已废弃，请核对最新信息后重试。',
      )
      return
    }

    const check = validateExternalRelocation({
      newLocator: relocateLocatorDraft,
      device: relocateDeviceDraft,
      reason: relocateReasonDraft,
    })
    if (!check.ok) {
      setRelocateError({ field: check.field, kind: 'validation', message: check.error })
      if (check.field === 'device') {
        relocateDeviceInputRef.current?.focus()
      } else if (check.field === 'reason') {
        relocateReasonInputRef.current?.focus()
      } else {
        relocateInputRef.current?.focus()
      }
      announce(`重新定位校验未通过：${check.error}`)
      return
    }

    const snapshot = pendingRelocate
    const batchEpochAtStart = snapshot.batchEpochAtOpen ?? batchEpochRef.current
    const requestPayload = {
      fileId: snapshot.fileId,
      expectedVersion: snapshot.expectedVersion,
      sourceId: snapshot.sourceId,
      newLocator: check.normalizedLocator,
      ...(check.device !== undefined ? { device: check.device } : {}),
      ...(check.reason !== undefined ? { reason: check.reason } : {}),
    }

    setRelocateError(null)

    const handleRelocateFailure = (error: unknown) => {
      const failureKind = classifyMutationFailure(error)
      setRelocateSubmitting(false)
      if (failureKind === 'definite_rejection') {
        setRelocateError({
          field: 'submit',
          kind: 'definite_rejection',
          message: '重新定位被拒绝，原位置与变更历史均未改变，请核对后重试。',
        })
        announce('')
        return
      }
      setRelocateUncertainLock({
        fileId: snapshot.fileId,
        expectedVersion: snapshot.expectedVersion,
        sourceId: snapshot.sourceId,
        availabilityAtAttempt: snapshot.availabilityAtOpen,
        relativePathAtAttempt: snapshot.relativePathAtOpen,
        deviceAtAttempt: snapshot.deviceAtOpen,
        labelAtAttempt: snapshot.labelAtOpen,
        attemptedLocator: check.normalizedLocator,
      })
      setRelocateError({
        field: 'submit',
        kind: 'uncertain',
        message:
          '未收到重新定位确认回执，当前无法判断服务端是否已更新位置，请勿假设成功或失败。请先刷新并核对最新外链状态，已锁定本轮重定位请求以避免直接重发。',
      })
      announce('未收到重新定位确认回执，无法判断是否已更新，请先核对最新外链状态，已阻止直接重发。')
    }

    try {
      const result = liveHandler(requestPayload)
      if (isPromiseLike(result)) {
        setRelocateSubmitting(true)
        announce('正在提交重新定位请求，等待回执…')
        void Promise.resolve(result).then(
          () => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              activeRelocateTokenRef.current !== snapshot.requestToken ||
              !Object.is(latestBatchKeyRef.current, snapshot.batchKeyAtOpen) ||
              batchEpochRef.current !== batchEpochAtStart
            ) {
              return
            }
            activeRelocateTokenRef.current = 0
            setRelocateSubmitting(false)
            setRelocateUncertainLock(null)
            setPendingRelocate(null)
            setRelocateError(null)
            announce(
              `已收到「${formatSafeDisplayText(snapshot.labelAtOpen)}」的重新定位请求回执（目标位置：${formatSafeDisplayText(check.normalizedLocator)}）。`,
            )
          },
          (error) => {
            if (
              !isMountedRef.current ||
              latestDisabledRef.current ||
              activeRelocateTokenRef.current !== snapshot.requestToken ||
              !Object.is(latestBatchKeyRef.current, snapshot.batchKeyAtOpen) ||
              batchEpochRef.current !== batchEpochAtStart
            ) {
              return
            }
            handleRelocateFailure(error)
          },
        )
        return
      }

      activeRelocateTokenRef.current = 0
      setRelocateSubmitting(false)
      setRelocateUncertainLock(null)
      setPendingRelocate(null)
      setRelocateError(null)
      announce(
        `已收到「${formatSafeDisplayText(snapshot.labelAtOpen)}」的重新定位请求回执（目标位置：${formatSafeDisplayText(check.normalizedLocator)}）。`,
      )
    } catch (error) {
      handleRelocateFailure(error)
    }
  }

  function handleRelocateFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    submitRelocation()
  }

  function renderTimestampRow(
    timestamps: PreviewedPathEntry['timestamps'] | ExistingFileReference['timestamps'],
    testIdPrefix: string,
  ) {
    const triplet = formatTimestampTriplet(timestamps)
    if (!triplet.hasAny) return null
    return (
      <div className={styles.timestampGrid} data-testid={`${testIdPrefix}-timestamps`}>
        <span className={styles.timestampChip} data-testid={`${testIdPrefix}-captured`}>
          <span className={styles.timestampKey}>采集</span>
          <span>
            <bdi>{formatSafeDisplayText(triplet.captured)}</bdi>
          </span>
        </span>
        <span className={styles.timestampChip} data-testid={`${testIdPrefix}-occurred`}>
          <span className={styles.timestampKey}>发生</span>
          <span>
            <bdi>{formatSafeDisplayText(triplet.occurred)}</bdi>
          </span>
        </span>
        <span className={styles.timestampChip} data-testid={`${testIdPrefix}-synced`}>
          <span className={styles.timestampKey}>同步</span>
          <span>
            <bdi>{formatSafeDisplayText(triplet.synced)}</bdi>
          </span>
        </span>
      </div>
    )
  }

  function renderPreviewEntryCard(entry: PreviewedPathEntry, inTree: boolean) {
    const meta = getEntrySlotMeta(entry)
    const rawEntryName = entry.basename || entry.rawName
    const safeEntryName = formatSafeDisplayText(rawEntryName)
    const labelForActions = entry.normalizedPath ?? entry.basename ?? entry.rawName
    const safeLabelForActions = formatSafeDisplayText(labelForActions)
    const needsInlineEditor =
      entry.availability === 'needs_manual_locator' ||
      entry.availability === 'permission_denied' ||
      (entry.availability === 'invalid' && entry.origin === 'manual_locator')
    const draft = needsInlineEditor ? getManualDraft(entry, meta) : null
    const locatorInputId = `${instanceIdPrefix}-manual-locator-${inTree ? 'tree' : 'flat'}-${meta.slotKey}`
    const locatorHintId = `${locatorInputId}-hint`
    const locatorErrorId = `${locatorInputId}-error`
    const deviceInputId = `${instanceIdPrefix}-manual-device-${inTree ? 'tree' : 'flat'}-${meta.slotKey}`
    const selectedCand =
      entry.selectedCandidate !== null
        ? entry.matchCandidates.find(
            (cand) =>
              cand.targetKind === entry.selectedCandidate!.targetKind &&
              cand.targetId === entry.selectedCandidate!.targetId,
          )
        : undefined
    const fileInspection: ManagedFileHandleInspection =
      entry.availability === 'managed_candidate'
        ? inspectManagedFileHandle(entry)
        : { status: 'none' }
    const heldFile = fileInspection.status === 'matched' ? fileInspection.file : null

    return (
      <article
        className={entryCardClassName(entry)}
        data-entry-id={entry.entryId}
        data-availability={entry.availability}
        data-order-index={entry.orderIndex}
      >
        <div className={styles.entryTop}>
          <span className={styles.orderBadge}>#{entry.orderIndex + 1}</span>
          <span className={styles.entryName}>
            <bdi>{safeEntryName}</bdi>
          </span>
          {entry.normalizedPath ? (
            <code className={styles.pathCode}>
              <bdi>{formatSafeDisplayText(entry.normalizedPath)}</bdi>
            </code>
          ) : (
            <span className={`${styles.badge} ${styles.badgeWarning}`}>
              未取得真实本机路径（未编造绝对路径）
            </span>
          )}
        </div>

        <div className={styles.badgeRow}>
          <span className={availabilityBadgeClassName(entry)}>
            {getPreviewAvailabilityLabel(entry.availability)}
          </span>
          {entry.availability === 'managed_candidate' && fileInspection.status === 'matched' && (
            <span className={`${styles.badge} ${styles.badgeManaged}`} data-file-handle="held">
              已持有本地原件
            </span>
          )}
          {entry.availability === 'managed_candidate' && fileInspection.status === 'mismatch' && (
            <span className={`${styles.badge} ${styles.badgeDanger}`} data-file-handle="mismatch">
              文件对象不匹配（已阻止托管）
            </span>
          )}
          {entry.availability === 'managed_candidate' &&
            fileInspection.status === 'none' &&
            heldFile === null && (
              <span className={styles.badge} data-file-handle="preview_only">
                仅元数据预览（未持有本地文件字节）
              </span>
            )}
          {entry.directory && (
            <bdi className={styles.badge}>目录：{formatSafeDisplayText(entry.directory)}</bdi>
          )}
          {entry.device && (
            <bdi className={styles.badge}>设备：{formatSafeDisplayText(entry.device)}</bdi>
          )}
          {entry.sameNameGroup !== null && (
            <span className={`${styles.badge} ${styles.badgeSameName}`}>
              同名保留 · 按目录区分
            </span>
          )}
          {entry.duplicatePathGroup !== null && (
            <span className={`${styles.badge} ${styles.badgeWarning}`}>重复路径（未覆盖）</span>
          )}
          {entry.duplicateDigestGroup !== null && (
            <span className={`${styles.badge} ${styles.badgeExternal}`}>
              相同摘要原件（未自动合并）
            </span>
          )}
          {entry.matchStatus === 'ambiguous' && (
            <span className={`${styles.badge} ${styles.badgeWarning}`}>
              多候选歧义（{entry.matchCandidates.length} 个候选）
            </span>
          )}
          {entry.matchStatus === 'matched' && selectedCand && (
            <bdi className={`${styles.badge} ${styles.badgeManaged}`}>
              已匹配：{getCandidateKindLabel(selectedCand.targetKind)} ·{' '}
              {formatSafeDisplayText(selectedCand.label)}
            </bdi>
          )}
          {entry.sizeBand === 'over_prompt' && (
            <span className={`${styles.badge} ${styles.badgeWarning}`}>超过托管提示阈值</span>
          )}
          {entry.sizeBand === 'over_hard_limit' && (
            <span className={`${styles.badge} ${styles.badgeDanger}`}>
              超过硬上限 · 仅登记位置
            </span>
          )}
        </div>

        <div className={styles.metaRow}>
          <span>大小：{formatFileBytes(entry.bytes)}</span>
          {entry.mediaType && (
            <bdi>类型：{formatSafeDisplayText(entry.mediaType)}</bdi>
          )}
          {entry.line !== undefined && <span>粘贴第 {entry.line} 行</span>}
        </div>

        {renderTimestampRow(entry.timestamps, `entry-${entry.entryId}`)}

        {(entry.issues.length > 0 || fileInspection.status === 'mismatch') && (
          <ul className={styles.issueList} role="list">
            {fileInspection.status === 'mismatch' && (
              <li
                key={`${entry.entryId}-issue-file-mismatch`}
                className={issueClassName('error')}
              >
                {formatSafeDisplayText(fileInspection.reason)}
              </li>
            )}
            {entry.issues.map((issue, idx) => (
              <li
                key={`${entry.entryId}-issue-${issue.code}-${idx}`}
                className={issueClassName(issue.severity)}
              >
                {formatSafeDisplayText(issue.message)}
              </li>
            ))}
          </ul>
        )}

        {needsInlineEditor && draft && onInputsChange && (
          <form
            className={styles.inlineEditor}
            onSubmit={(event) => handleManualLocatorSave(event, entry, meta)}
            aria-label={`补充手工位置：${safeEntryName}`}
          >
            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor={locatorInputId}>
                手工填写设备内路径或相对位置（<bdi>{safeEntryName}</bdi>）
              </label>
              <p id={locatorHintId} className={styles.fieldHint}>
                请填写相对目录或设备内真实路径（如 NMR_L18/1/fid 或 D:\Data\run1\fid）；拒绝 ..、NUL、首尾空白与 C:\fakepath\。
              </p>
              <input
                id={locatorInputId}
                type="text"
                className={styles.textInput}
                value={draft.locator}
                disabled={disabled}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="例如：NMR_L18/1/fid 或 D:\Data\NMR_L18\1\fid"
                aria-invalid={draft.errorField === 'locator' ? 'true' : 'false'}
                aria-describedby={
                  draft.error && draft.errorField === 'locator'
                    ? `${locatorHintId} ${locatorErrorId}`
                    : locatorHintId
                }
                data-testid={`manual-locator-input-${entry.entryId}`}
                onChange={(event) =>
                  updateManualDraft(
                    meta,
                    {
                      locator: event.currentTarget.value,
                      error: undefined,
                      errorField: undefined,
                    },
                    draft,
                  )
                }
              />
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor={deviceInputId}>
                所在设备（可选，<bdi>{safeEntryName}</bdi>）
              </label>
              <input
                id={deviceInputId}
                type="text"
                className={styles.textInput}
                value={draft.device}
                disabled={disabled}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="例如：Bruker-400"
                aria-invalid={draft.errorField === 'device' ? 'true' : 'false'}
                aria-describedby={
                  draft.error && draft.errorField === 'device' ? locatorErrorId : undefined
                }
                onChange={(event) =>
                  updateManualDraft(
                    meta,
                    {
                      device: event.currentTarget.value,
                      error: undefined,
                      errorField: undefined,
                    },
                    draft,
                  )
                }
              />
            </div>

            {draft.error && (
              <p id={locatorErrorId} className={styles.fieldError} role="alert">
                {draft.error}
              </p>
            )}

            <div className={styles.buttonRow}>
              <button
                type="submit"
                className={`${styles.btn} ${styles.btnSoft}`}
                disabled={disabled || actionPending !== null}
                aria-label={`保存手工位置：${safeEntryName}`}
              >
                保存手工位置
              </button>
            </div>
          </form>
        )}

        <div className={styles.buttonRow}>
          <button
            type="button"
            className={styles.btn}
            disabled={disabled || !onOpenReverseTrace || actionPending !== null}
            aria-label={`反向追溯：${safeLabelForActions}`}
            onClick={() =>
              handleOpenReverseTrace({
                entryId: entry.entryId,
                label: labelForActions,
              })
            }
          >
            反向追溯
          </button>
          {onInputsChange && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={disabled || actionPending !== null}
              aria-label={`移除第 ${entry.orderIndex + 1} 项：${safeEntryName}`}
              onClick={() => handleRemoveEntry(entry, meta)}
            >
              移除
            </button>
          )}
        </div>
      </article>
    )
  }

  function renderTreeNodes(nodes: readonly PathHierarchyNode[]) {
    return (
      <ul className={styles.treeList} role="list">
        {nodes.map((node) => {
          if (node.kind === 'directory') {
            return (
              <li key={node.id} className={styles.treeDirItem} data-tree-dir={node.fullPath}>
                <div className={styles.treeDirHeader}>
                  <FilesIcon size={18} />
                  <span>
                    <bdi>{formatSafeDisplayText(node.name)}</bdi>
                  </span>
                  <code className={styles.pathCode}>
                    <bdi>{formatSafeDisplayText(node.fullPath)}</bdi>
                  </code>
                  {node.hasSameNameCollision && (
                    <span className={`${styles.badge} ${styles.badgeSameName}`}>
                      含同名子文件（已按目录区分）
                    </span>
                  )}
                  {node.hasIssues && (
                    <span className={`${styles.badge} ${styles.badgeWarning}`}>含待核对项</span>
                  )}
                </div>
                {node.children.length > 0 && (
                  <div className={styles.treeNested}>{renderTreeNodes(node.children)}</div>
                )}
              </li>
            )
          }

          const matchedEntry = node.entryId ? entriesById.get(node.entryId) : undefined
          if (!matchedEntry) return null
          const meta = getEntrySlotMeta(matchedEntry)
          return (
            <li
              key={`${typeof batchKey}:${String(batchKey ?? '')}:tree:${meta.slotKey}:${meta.fingerprint}`}
              data-tree-file={node.fullPath}
            >
              {renderPreviewEntryCard(matchedEntry, true)}
            </li>
          )
        })}
      </ul>
    )
  }

  const { summary } = effectivePreview
  const canResolveAmbiguity = !disabled && (resolutions === undefined || Boolean(onResolveAmbiguity))

  return (
    <section className={styles.root} aria-labelledby={headingId} data-testid="files-view">
      {/* Section 1: Intake & Paste Fallback */}
      <div className={styles.panel}>
        <div className={styles.header}>
          <div>
            <h2 id={headingId} className={styles.title}>
              {heading}
            </h2>
            <p className={styles.subtitle}>
              保留目录层级与同名文件，绝不静默覆盖或编造本机绝对路径；仅登记外部位置时不读取原件字节。
            </p>
          </div>
        </div>

        <div className={styles.intakeGrid}>
          {/* Picker / Folder Drop Zone */}
          <div
            className={`${styles.pickerZone} ${dragOver ? styles.pickerZoneActive : ''}`}
            data-testid="files-picker-zone"
            onDragOver={(event) => {
              if (disabled || !onInputsChange) return
              event.preventDefault()
              if (!dragOver) setDragOver(true)
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragOver(false)
              }
            }}
            onDrop={handleDrop}
          >
            <div>
              <h3 className={styles.sectionHeading}>选择目录或多文件</h3>
              <p className={styles.sectionNote}>
                支持拖放、多文件或目录选择。若浏览器未暴露真实路径或拒绝目录权限，可直接在预览项中补充手工位置或粘贴路径。
              </p>
            </div>

            <div className={styles.buttonRow}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={disabled || actionPending !== null || !onInputsChange}
                onClick={() => triggerPicker(dirInputRef, '目录选择器')}
              >
                <FolderImportIcon size={18} />
                选择目录（保留层级）
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={disabled || actionPending !== null || !onInputsChange}
                onClick={() => triggerPicker(multiFileInputRef, '文件选择器')}
              >
                <FilesIcon size={18} />
                选择多个文件
              </button>
            </div>

            <input
              ref={multiFileInputRef}
              type="file"
              multiple
              className={styles.hiddenInput}
              tabIndex={-1}
              aria-hidden="true"
              data-testid="files-multi-input"
              onChange={handleMultiFileChange}
            />
            <input
              ref={dirInputRef}
              type="file"
              multiple
              className={styles.hiddenInput}
              tabIndex={-1}
              aria-hidden="true"
              data-testid="files-dir-input"
              onChange={handleDirInputChange}
            />

            {pickerWarning && (
              <div className={styles.bannerWarning} role="alert">
                {pickerWarning}
              </div>
            )}
          </div>

          {/* Manual Path Paste Fallback */}
          <form
            className={styles.subPanel}
            onSubmit={handlePasteSubmit}
            aria-label="手工粘贴路径兜底"
          >
            <div>
              <h3 className={styles.sectionHeading}>手工粘贴路径兜底</h3>
              <p id={pasteHintId} className={styles.sectionNote}>
                每行一条路径，支持 Windows / POSIX / UNC / 相对路径及「设备名::路径」格式；仅登记位置，不读取原件内容。
              </p>
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor={pasteTextId}>
                粘贴文件或目录路径列表
              </label>
              <textarea
                ref={pasteTextareaRef}
                id={pasteTextId}
                className={styles.textarea}
                value={pasteText}
                disabled={disabled || !onInputsChange}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={'NMR_L18/1/fid\nBruker-400::D:\\BrukerData\\NMR_L18\\2\\fid'}
                aria-invalid={pasteError ? 'true' : 'false'}
                aria-describedby={pasteError ? `${pasteHintId} ${pasteErrorId}` : pasteHintId}
                onChange={(event) => {
                  setPasteText(event.currentTarget.value)
                  if (pasteError) setPasteError(null)
                }}
              />
              {pasteError && (
                <p id={pasteErrorId} className={styles.fieldError} role="alert">
                  {pasteError}
                </p>
              )}
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor={pasteDeviceId}>
                默认设备名称（可选）
              </label>
              <input
                id={pasteDeviceId}
                type="text"
                className={styles.textInput}
                value={pasteDevice}
                disabled={disabled || !onInputsChange}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="例如：核磁工作站-400MHz"
                onChange={(event) => setPasteDevice(event.currentTarget.value)}
              />
            </div>

            <div className={styles.buttonRow}>
              <button
                type="submit"
                className={`${styles.btn} ${styles.btnSoft}`}
                disabled={disabled || actionPending !== null || !onInputsChange}
              >
                <PasteIcon size={18} />
                解析粘贴路径
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={
                  disabled ||
                  !onInputsChange ||
                  (pasteText.length === 0 && pasteDevice.length === 0 && pasteError === null)
                }
                onClick={() => {
                  setPasteText('')
                  setPasteDevice('')
                  setPasteError(null)
                  announce('已清空粘贴路径与默认设备名称。')
                }}
              >
                清空粘贴区
              </button>
            </div>
          </form>
        </div>

        {/* Preview Summary Strip */}
        <div
          className={styles.summaryGrid}
          role="group"
          data-testid="files-summary-strip"
          aria-label="预览摘要"
        >
          <div className={styles.summaryCard}>
            <span className={styles.summaryLabel}>总计条目</span>
            <span className={styles.summaryValue} data-testid="summary-total">
              {summary.totalEntries}
            </span>
          </div>
          <div className={styles.summaryCard}>
            <span className={styles.summaryLabel}>已知总大小</span>
            <span className={styles.summaryValue} data-testid="summary-bytes">
              {formatFileBytes(summary.knownTotalBytes)}
              {summary.unknownSizeCount > 0 ? `（另 ${summary.unknownSizeCount} 项未知）` : ''}
            </span>
          </div>
          <div className={styles.summaryCard}>
            <span className={styles.summaryLabel}>同名目录组</span>
            <span className={styles.summaryValue} data-testid="summary-same-name">
              {summary.sameNameGroupCount}
            </span>
          </div>
          <div
            className={`${styles.summaryCard} ${
              summary.duplicatePathCount > 0 ? styles.summaryCardAlert : ''
            }`}
          >
            <span className={styles.summaryLabel}>重复路径</span>
            <span className={styles.summaryValue} data-testid="summary-duplicate-path">
              {summary.duplicatePathCount}
            </span>
          </div>
          <div
            className={`${styles.summaryCard} ${
              summary.ambiguousCount > 0 ? styles.summaryCardAlert : ''
            }`}
          >
            <span className={styles.summaryLabel}>待裁决歧义</span>
            <span className={styles.summaryValue} data-testid="summary-ambiguous">
              {summary.ambiguousCount}
            </span>
          </div>
          <div className={styles.summaryCard}>
            <span className={styles.summaryLabel}>未关联</span>
            <span className={styles.summaryValue} data-testid="summary-unmatched">
              {summary.unmatchedCount}
            </span>
          </div>
          <div
            className={`${styles.summaryCard} ${
              summary.permissionDeniedCount > 0 ? styles.summaryCardDanger : ''
            }`}
          >
            <span className={styles.summaryLabel}>无权限读取</span>
            <span className={styles.summaryValue} data-testid="summary-permission-denied">
              {summary.permissionDeniedCount}
            </span>
          </div>
          <div
            className={`${styles.summaryCard} ${
              summary.needsManualLocatorCount > 0 ? styles.summaryCardAlert : ''
            }`}
          >
            <span className={styles.summaryLabel}>待补手工位置</span>
            <span className={styles.summaryValue} data-testid="summary-needs-manual">
              {summary.needsManualLocatorCount}
            </span>
          </div>
        </div>

        {(summary.overPromptCount > 0 || summary.overHardLimitCount > 0 || summary.totalEntries > 0) && (
          <div
            className={
              summary.overHardLimitCount > 0
                ? styles.bannerDanger
                : summary.overPromptCount > 0
                  ? styles.bannerWarning
                  : styles.bannerInfo
            }
            data-testid="files-size-notice"
          >
            托管提示阈值 {formatFileBytes(limits.promptBytes)} · 单文件硬上限{' '}
            {formatFileBytes(limits.maxFileBytes)}。
            {summary.overPromptCount > 0
              ? ` 当前有 ${summary.overPromptCount} 项超过托管提示阈值，可选择托管或仅登记外部位置。`
              : ''}
            {summary.overHardLimitCount > 0
              ? ` 当前有 ${summary.overHardLimitCount} 项超过硬上限，已自动转为仅登记位置引用。`
              : ''}
          </div>
        )}

        {summary.truncated && (
          <div className={styles.bannerWarning} role="alert">
            单次预览已达到条目上限，仅展示前 {summary.totalEntries} 项，请分批处理剩余文件。
          </div>
        )}

        {/* Hierarchy Toggle + Filters + Preview Items */}
        <div className={styles.controlsBar}>
          <div className={styles.buttonRow} role="group" aria-label="预览展示模式">
            <button
              type="button"
              className={styles.btn}
              aria-pressed={mode === 'flat'}
              onClick={() => setMode('flat')}
            >
              平面列表
            </button>
            <button
              type="button"
              className={styles.btn}
              aria-pressed={mode === 'tree'}
              onClick={() => setMode('tree')}
            >
              目录层级
            </button>
          </div>

          <div className={styles.filterRow} role="group" aria-label="预览状态筛选">
            {PREVIEW_FILTER_LABELS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.filterChip}
                aria-pressed={previewFilter === item.id}
                onClick={() => setPreviewFilter(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {filteredEntries.length === 0 ? (
          <p className={styles.emptyState}>
            {effectivePreview.entries.length === 0
              ? '当前尚未加入待预览文件。请选择目录、多文件，或在上方手工粘贴路径。'
              : '当前筛选条件下暂无条目，可切换回「全部」查看完整清单。'}
          </p>
        ) : mode === 'flat' ? (
          <ol className={styles.entryList} role="list" data-testid="files-flat-list">
            {filteredEntries.map((entry) => {
              const meta = getEntrySlotMeta(entry)
              return (
                <li
                  key={`${typeof batchKey}:${String(batchKey ?? '')}:flat:${meta.slotKey}:${meta.fingerprint}`}
                >
                  {renderPreviewEntryCard(entry, false)}
                </li>
              )
            })}
          </ol>
        ) : (
          <div data-testid="files-tree-view">{renderTreeNodes(filteredTree)}</div>
        )}

        {/* Explicit Action Bar */}
        <div className={styles.actionBar}>
          {actionError && (
            <div className={styles.bannerDanger} role="alert" data-testid="files-action-error">
              {actionError}
            </div>
          )}
          <div className={styles.actionButtons}>
            {onCancel && (
              <button
                type="button"
                className={styles.btn}
                disabled={disabled || actionPending !== null}
                onClick={handleCancel}
              >
                取消
              </button>
            )}
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSoft}`}
              disabled={
                disabled || !onStageExternal || externalEntries.length === 0 || actionPending !== null
              }
              onClick={handleStageExternal}
            >
              仅登记外部位置（{externalEntries.length}）
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={
                disabled || !onStageManaged || managedEntries.length === 0 || actionPending !== null
              }
              onClick={handleStageManaged}
            >
              暂存托管原件（{managedEntries.length}）
            </button>
          </div>
          <p
            className={styles.statusBar}
            role="status"
            aria-live="polite"
            data-testid="files-live-status"
          >
            {announcement}
          </p>
        </div>
      </div>

      {/* Section 2: Ambiguity Staging Panel */}
      {effectivePreview.ambiguousStageEntries.length > 0 && (
        <section
          className={styles.ambiguityPanel}
          aria-label="歧义暂存区"
          data-testid="files-ambiguity-panel"
        >
          <div>
            <h3 className={styles.sectionHeading}>
              歧义暂存区（共 {effectivePreview.ambiguousStageEntries.length} 项，待裁决{' '}
              {summary.ambiguousCount} 项）
            </h3>
            <p className={styles.sectionNote}>
              以下条目同时命中多个实验/样品/点位候选，系统绝不自动合并；请按候选类型与标识明确选定归属、暂存为未关联或保持暂存。
            </p>
          </div>

          <ul className={styles.entryList} role="list">
            {effectivePreview.ambiguousStageEntries.map((entry) => {
              const meta = getEntrySlotMeta(entry)
              const decision = effectiveResolutions[entry.entryId]
              const entryDisplay = entry.normalizedPath ?? entry.basename ?? entry.rawName
              const safeAmbName = formatSafeDisplayText(entry.basename || entry.rawName)
              const safeEntryDisplay = formatSafeDisplayText(entryDisplay)
              const selectedCand =
                entry.selectedCandidate !== null
                  ? entry.matchCandidates.find(
                      (c) =>
                        c.targetKind === entry.selectedCandidate!.targetKind &&
                        c.targetId === entry.selectedCandidate!.targetId,
                    )
                  : undefined
              const isStagedUnlinked =
                decision?.action === 'stage_unlinked' ||
                (entry.matchStatus === 'unmatched' && entry.selectedCandidate === null)
              const isPending = entry.matchStatus === 'ambiguous'

              return (
                <li
                  key={`${typeof batchKey}:${String(batchKey ?? '')}:amb:${meta.slotKey}:${meta.fingerprint}`}
                  className={styles.ambiguityCard}
                  data-ambiguity-id={entry.entryId}
                >
                  <div className={styles.entryTop}>
                    <span className={styles.orderBadge}>#{entry.orderIndex + 1}</span>
                    <span className={styles.entryName}>
                      <bdi>{safeAmbName}</bdi>
                    </span>
                    {entry.normalizedPath && (
                      <code className={styles.pathCode}>
                        <bdi>{formatSafeDisplayText(entry.normalizedPath)}</bdi>
                      </code>
                    )}
                  </div>

                  <div className={styles.badgeRow}>
                    {isPending && (
                      <span className={`${styles.badge} ${styles.badgeWarning}`}>
                        待裁决（未自动合并）
                      </span>
                    )}
                    {entry.matchStatus === 'matched' && selectedCand && (
                      <bdi className={`${styles.badge} ${styles.badgeManaged}`}>
                        已选定归属：{getCandidateKindLabel(selectedCand.targetKind)} ·{' '}
                        {formatSafeDisplayText(selectedCand.label)}
                      </bdi>
                    )}
                    {isStagedUnlinked && (
                      <span className={`${styles.badge} ${styles.badgeExternal}`}>
                        已暂存为未关联
                      </span>
                    )}
                  </div>

                  <div
                    className={styles.candidateList}
                    role="group"
                    aria-label={`归属候选：${safeEntryDisplay}`}
                  >
                    {entry.matchCandidates.map((cand) => {
                      const compositeKey = candidateCompositeKey(cand)
                      const kindLabel = getCandidateKindLabel(cand.targetKind)
                      const safeCandLabel = formatSafeDisplayText(cand.label)
                      const safeCandContext = cand.contextLabel
                        ? formatSafeDisplayText(cand.contextLabel)
                        : ''
                      const isSelected =
                        entry.selectedCandidate !== null &&
                        entry.selectedCandidate.targetKind === cand.targetKind &&
                        entry.selectedCandidate.targetId === cand.targetId
                      return (
                        <button
                          key={compositeKey}
                          type="button"
                          className={styles.btn}
                          disabled={!canResolveAmbiguity}
                          aria-pressed={isSelected}
                          data-candidate-key={compositeKey}
                          aria-label={`选定归属：${kindLabel} · ${safeCandLabel}`}
                          onClick={() =>
                            handleAmbiguityDecision(entry, meta, {
                              action: 'select_candidate',
                              candidateKind: cand.targetKind,
                              candidateId: cand.targetId,
                            })
                          }
                        >
                          选定归属：{kindLabel} · <bdi>{safeCandLabel}</bdi>
                          {cand.contextLabel ? (
                            <>
                              （<bdi>{safeCandContext}</bdi>）
                            </>
                          ) : (
                            ''
                          )}
                        </button>
                      )
                    })}
                  </div>

                  <div className={styles.buttonRow}>
                    <button
                      type="button"
                      className={styles.btn}
                      disabled={!canResolveAmbiguity}
                      aria-pressed={isStagedUnlinked}
                      aria-label={`暂存为未关联：${safeEntryDisplay}`}
                      onClick={() =>
                        handleAmbiguityDecision(entry, meta, { action: 'stage_unlinked' })
                      }
                    >
                      暂存为未关联
                    </button>
                    <button
                      type="button"
                      className={styles.btn}
                      disabled={!canResolveAmbiguity}
                      aria-pressed={isPending}
                      aria-label={`保持暂存：${safeEntryDisplay}`}
                      onClick={() =>
                        handleAmbiguityDecision(entry, meta, { action: 'keep_pending' })
                      }
                    >
                      保持暂存
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {/* Section 3: Registered Files & External References */}
      <section
        className={styles.panel}
        aria-label="已登记文件与外链"
        data-testid="files-existing-section"
      >
        <div className={styles.header}>
          <div>
            <h3 className={styles.sectionHeading}>
              已登记文件与外链（{existingFiles.length}）
            </h3>
            <p className={styles.sectionNote}>
              区分托管原件、仅位置引用、需在原设备打开与外链缺失；重新定位外链将携带版本与来源信息并等待回执确认。
            </p>
          </div>
        </div>

        {relocateInvalidatedMessage && (
          <div
            className={styles.bannerDanger}
            role="alert"
            data-testid="relocate-invalidated-notice"
          >
            {relocateInvalidatedMessage}
          </div>
        )}

        {isRelocateUncertainLockStillActive &&
          effectiveRelocateUncertainLock !== null &&
          relocatingFile === null && (
            <div
              className={styles.bannerWarning}
              role="alert"
              data-testid="relocate-uncertain-notice"
              data-outcome-status="uncertain"
            >
              针对「{formatSafeDisplayText(effectiveRelocateUncertainLock.labelAtAttempt)}」（v
              {effectiveRelocateUncertainLock.expectedVersion}）的上一轮重新定位未收到确认回执，当前无法判断服务端是否已更新位置，请勿假设成功或失败。请先刷新并核对最新外链状态，已锁定该项以防直接重发。
            </div>
          )}

        <div className={styles.filterRow} role="group" aria-label="已登记文件筛选">
          {EXISTING_FILTER_LABELS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={styles.filterChip}
              aria-pressed={existingFilter === item.id}
              onClick={() => setExistingFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        {filteredExistingFiles.length === 0 ? (
          <p className={styles.emptyState}>
            {existingFiles.length === 0
              ? '当前尚无已登记文件或外部位置引用。'
              : '当前筛选条件下暂无已登记文件。'}
          </p>
        ) : (
          <ul className={styles.entryList} role="list" data-testid="files-existing-list">
            {filteredExistingFiles.map((file) => {
              const statusMeta = getExistingFileStatusMeta(file)
              const safeFileLabel = formatSafeDisplayText(file.label)
              const canRelocate =
                file.availability === 'external' || file.availability === 'missing'
              const badgeClass =
                statusMeta.tone === 'managed'
                  ? `${styles.badge} ${styles.badgeManaged}`
                  : statusMeta.tone === 'missing'
                    ? `${styles.badge} ${styles.badgeDanger}`
                    : statusMeta.tone === 'other_device'
                      ? `${styles.badge} ${styles.badgeWarning}`
                      : `${styles.badge} ${styles.badgeExternal}`

              return (
                <li key={file.id}>
                  <article
                    className={existingCardClassName(statusMeta.tone)}
                    data-existing-file-id={file.id}
                    data-existing-availability={file.availability}
                  >
                    <div className={styles.entryTop}>
                      {file.orderIndex !== undefined && (
                        <span className={styles.orderBadge}>#{file.orderIndex + 1}</span>
                      )}
                      <span className={styles.entryName}>
                        <bdi>{safeFileLabel}</bdi>
                      </span>
                      <code className={styles.pathCode}>
                        <bdi>{formatSafeDisplayText(file.relativePath)}</bdi>
                      </code>
                    </div>

                    <div className={styles.badgeRow}>
                      <span className={badgeClass}>{statusMeta.label}</span>
                      <bdi className={styles.badge}>
                        文件名：{formatSafeDisplayText(file.basename)}
                      </bdi>
                      <bdi className={styles.badge}>
                        设备：{formatSafeDisplayText(file.device)}
                      </bdi>
                      <span className={styles.badge}>版本：v{file.version}</span>
                      {file.bytes !== undefined && (
                        <span className={styles.badge}>大小：{formatFileBytes(file.bytes)}</span>
                      )}
                    </div>

                    <p className={styles.sectionNote}>
                      {formatSafeDisplayText(statusMeta.detail)}
                    </p>

                    {renderTimestampRow(file.timestamps, `existing-${file.id}`)}

                    {file.relocationHistory && file.relocationHistory.length > 0 && (
                      <details className={styles.historyBox}>
                        <summary className={styles.historySummary}>
                          位置变更历史（{file.relocationHistory.length} 条）
                        </summary>
                        <ul className={styles.historyList} role="list">
                          {file.relocationHistory.map((rec, idx) => (
                            <li
                              key={`${file.id}-reloc-${idx}`}
                              className={styles.historyItem}
                            >
                              <code>
                                <bdi>{formatSafeDisplayText(rec.fromLocator)}</bdi>
                              </code>{' '}
                              →{' '}
                              <code>
                                <bdi>{formatSafeDisplayText(rec.toLocator)}</bdi>
                              </code>
                              （<bdi>{formatSafeDisplayText(rec.changedAt)}</bdi>
                              {rec.reason ? (
                                <>
                                  {' '}
                                  · <bdi>{formatSafeDisplayText(rec.reason)}</bdi>
                                </>
                              ) : (
                                ''
                              )}
                              ）
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}

                    <div className={styles.buttonRow}>
                      <button
                        type="button"
                        className={styles.btn}
                        disabled={disabled}
                        aria-label={`复制位置：${safeFileLabel}`}
                        onClick={() => handleCopyExistingLocator(file)}
                      >
                        复制位置
                      </button>
                      {canRelocate && (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnSoft}`}
                          disabled={disabled || !onRelocateExternal || isFileLockedForRelocate(file)}
                          aria-label={`重新定位：${safeFileLabel}`}
                          onClick={(event) => openRelocateDialog(file, event.currentTarget)}
                        >
                          {isFileLockedForRelocate(file) ? '待核对重定位结果' : '重新定位'}
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.btn}
                        disabled={disabled || !onOpenReverseTrace || actionPending !== null}
                        aria-label={`反向追溯：${safeFileLabel}`}
                        onClick={() =>
                          handleOpenReverseTrace({
                            fileId: file.id,
                            ...(file.traceRoot !== undefined
                              ? { traceRoot: file.traceRoot }
                              : {}),
                            label: file.label,
                          })
                        }
                      >
                        反向追溯
                      </button>
                    </div>
                  </article>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {/* Relocate External Link Dialog */}
      <Dialog
        open={relocatingFile !== null}
        title="重新定位外部文件位置"
        description={
          relocatingFile
            ? `为「${formatSafeDisplayText(relocatingFile.label)}」（版本 v${relocatingFile.version}）提交位置变更请求；提交后需等待回执确认。`
            : undefined
        }
        dismissible={!relocateSubmitting}
        onClose={closeRelocateDialog}
        initialFocusRef={relocateInputRef}
        returnFocusTo={relocateTriggerRef.current}
        footer={
          relocatingFile ? (
            <div className={styles.buttonRow}>
              <button
                type="button"
                className={styles.btn}
                disabled={relocateSubmitting}
                onClick={closeRelocateDialog}
              >
                取消
              </button>
              <button
                type="submit"
                form={relocateFormId}
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={
                  disabled ||
                  relocateSubmitting ||
                  !onRelocateExternal ||
                  isFileLockedForRelocate(relocatingFile)
                }
              >
                {relocateSubmitting
                  ? '提交中，等待回执…'
                  : isFileLockedForRelocate(relocatingFile)
                    ? '待核对结果（不可直接重发）'
                    : '确认重新定位'}
              </button>
            </div>
          ) : undefined
        }
      >
        {relocatingFile && (
          <form
            id={relocateFormId}
            className={styles.dialogForm}
            onSubmit={handleRelocateFormSubmit}
            onKeyDown={(event) => {
              if (
                !relocateSubmitting &&
                !isFileLockedForRelocate(relocatingFile) &&
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229 &&
                event.target instanceof HTMLInputElement
              ) {
                event.preventDefault()
                submitRelocation()
              }
            }}
          >
            <div className={styles.dialogCurrentBox}>
              <span>
                原登记位置：
                <code className={styles.pathCode}>
                  <bdi>{formatSafeDisplayText(relocatingFile.relativePath)}</bdi>
                </code>
              </span>
              <span>
                原登记设备：<bdi>{formatSafeDisplayText(relocatingFile.device)}</bdi>
              </span>
              <span>
                当前版本：v{relocatingFile.version} · 来源：
                <bdi>{formatSafeDisplayText(relocatingFile.sourceId)}</bdi>
              </span>
              <span>
                已有变更记录：{relocatingFile.relocationHistory?.length ?? 0} 条
              </span>
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor={relocateLocatorId}>
                新文件位置（必填）
              </label>
              <p id={relocateLocatorHintId} className={styles.fieldHint}>
                请输入新的相对路径、本机设备路径或共享目录路径；系统将拒绝 ..、NUL、控制字符、首尾空白、C:\fakepath\ 及超长路径。
              </p>
              <input
                ref={relocateInputRef}
                id={relocateLocatorId}
                type="text"
                className={styles.textInput}
                value={relocateLocatorDraft}
                disabled={relocateSubmitting || isFileLockedForRelocate(relocatingFile)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={relocateError?.field === 'locator' ? 'true' : 'false'}
                aria-describedby={
                  relocateError?.field === 'locator'
                    ? `${relocateLocatorHintId} ${relocateLocatorErrorId}`
                    : relocateLocatorHintId
                }
                onChange={(event) => {
                  setRelocateLocatorDraft(event.currentTarget.value)
                  if (relocateError) setRelocateError(null)
                }}
              />
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor={relocateDeviceId}>
                所在设备（可选）
              </label>
              <input
                ref={relocateDeviceInputRef}
                id={relocateDeviceId}
                type="text"
                className={styles.textInput}
                value={relocateDeviceDraft}
                disabled={relocateSubmitting || isFileLockedForRelocate(relocatingFile)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={relocateError?.field === 'device' ? 'true' : 'false'}
                aria-describedby={
                  relocateError?.field === 'device' ? relocateLocatorErrorId : undefined
                }
                onChange={(event) => {
                  setRelocateDeviceDraft(event.currentTarget.value)
                  if (relocateError) setRelocateError(null)
                }}
              />
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor={relocateReasonId}>
                变更原因（可选）
              </label>
              <input
                ref={relocateReasonInputRef}
                id={relocateReasonId}
                type="text"
                className={styles.textInput}
                value={relocateReasonDraft}
                disabled={relocateSubmitting || isFileLockedForRelocate(relocatingFile)}
                placeholder="例如：从仪器工作站归档至实验室共享盘"
                aria-invalid={relocateError?.field === 'reason' ? 'true' : 'false'}
                aria-describedby={
                  relocateError?.field === 'reason' ? relocateLocatorErrorId : undefined
                }
                onChange={(event) => {
                  setRelocateReasonDraft(event.currentTarget.value)
                  if (relocateError) setRelocateError(null)
                }}
              />
            </div>

            {relocateSubmitting && (
              <p
                className={styles.bannerInfo}
                role="status"
                data-testid="relocate-submitting-status"
              >
                正在提交重新定位请求，等待回执…
              </p>
            )}

            {relocateError && (
              <p
                id={relocateLocatorErrorId}
                className={styles.fieldError}
                role="alert"
                data-outcome-status={relocateError.kind ?? 'validation'}
              >
                {relocateError.message}
              </p>
            )}
          </form>
        )}
      </Dialog>
    </section>
  )
}
