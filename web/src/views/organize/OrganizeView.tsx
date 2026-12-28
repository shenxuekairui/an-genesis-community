import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import type { Execution, Locator, RecordKind, SourceRef } from '../../../../contracts/records.ts'
import { Dialog, SaveStatus } from '../../ui/index.ts'
import {
  ACTION_MODE_OPTIONS,
  DEFAULT_ORGANIZE_ERROR_MESSAGE,
  DEFAULT_UNDO_ERROR_MESSAGE,
  DEFAULT_UNDO_IMPACT_ERROR_MESSAGE,
  EXECUTION_OPTIONS,
  OCCURRED_PRECISION_OPTIONS,
  RECORD_KIND_OPTIONS,
  buildActiveUndoStateSignature,
  buildArchiveCommand,
  buildMergeCommand,
  buildOrganizeIdentity,
  buildReferenceCommand,
  buildSourceRef,
  buildSourceRefKey,
  buildSplitCommand,
  buildUndoImpactValueSignature,
  buildUndoPayload,
  computeEffectiveSegments,
  createInitialSplitParts,
  createSplitPartDraft,
  formatBytes,
  formatExecution,
  formatLocator,
  formatRecordKind,
  formatRevisionAction,
  formatSegmentStatus,
  formatSourceKind,
  formatUndoBlockReason,
  inferRecordKindFromSegment,
  isExecutableKind,
  isSafePreviewImageUrl,
  isValidPreviewDigest,
  makePrimaryItem,
  mapOrganizeError,
  moveItem,
  requiresExecutionConfirmation,
  summarizeSplitCounts,
} from './organize-state.ts'
import type {
  OccurredPrecision,
  OrganizeActionMode,
  OrganizeMobilePane,
  OrganizeTargetSummary,
  OrganizeValidationIssue,
  OrganizeViewProps,
  SplitPartDraft,
  UndoImpactPreview,
} from './types.ts'
import styles from './organize.module.css'

const MOBILE_TABS: readonly { value: OrganizeMobilePane, label: string }[] = [
  { value: 'source', label: '原件与依据' },
  { value: 'workspace', label: '整理与操作' },
]

type MergeRowAction = 'makePrimary' | 'moveUp' | 'moveDown'

type PendingFocusTarget =
  | { kind: 'split-part', clientId: string, prefer: 'remove' | 'kind' }
  | { kind: 'split-add-btn' }
  | { kind: 'merge-row', targetId: string, preferredAction: MergeRowAction }
  | { kind: 'ref-reason' }
  | { kind: 'segment-after-defer', nextSegmentId: string | null, fallbackSegmentId: string | null }
  | { kind: 'segment-after-defer-all', fallbackSegmentId: string | null }
  | { kind: 'pane-heading', pane: OrganizeMobilePane }
  | { kind: 'workspace-after-seed', preferredClientId: string, fallbackClientId?: string | undefined }
  | { kind: 'validation-alert' }

type PendingFocusRequest = {
  seq: number
  target: PendingFocusTarget
}

function isElVisiblyFocusable(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false
  let cur: HTMLElement | null = el
  while (cur) {
    if (cur.hasAttribute('hidden')) return false
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(cur)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    }
    cur = cur.parentElement
  }
  return true
}

function firstVisiblyFocusable(
  candidates: readonly (HTMLElement | null | undefined)[],
): HTMLElement | null {
  for (const candidate of candidates) {
    if (isElVisiblyFocusable(candidate)) return candidate
  }
  return null
}

function detectNarrowViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(max-width: 767.98px)').matches
}

function resolveFileReceiptState(
  sourceDetail: OrganizeViewProps['source']['sourceDetail'],
  localFileId: string,
): 'pending' | 'verified' | null {
  const match = sourceDetail.files.find((entry) => entry.localFileId === localFileId)
  return match ? match.state : null
}

function getSourceTextBody(source: OrganizeViewProps['source']): string | null {
  if (source.textExcerpt !== undefined && source.textExcerpt.trim().length > 0) {
    return source.textExcerpt
  }
  if (source.sourceDetail.source.kind === 'text') {
    return source.sourceDetail.source.text
  }
  return null
}

export function OrganizeView({
  organizeKey,
  source,
  targetRecords,
  revisions = [],
  undoImpact,
  saveState,
  offline = false,
  readOnly = false,
  onExecuteCommand,
  onRequestUndoImpact,
  onConfirmUndo,
  onDeferSegment,
  onInspectLocator,
  onRetrySave,
  onInspectConflict,
}: OrganizeViewProps) {
  const organizeIdentity = buildOrganizeIdentity(
    organizeKey,
    source.sourceDetail.sourceId,
    source.sourceDetail.version,
  )

  const [renderedIdentity, setRenderedIdentity] = useState(organizeIdentity)
  const [scopeEpoch, setScopeEpoch] = useState(0)
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(detectNarrowViewport)
  const [activeMobilePane, setActiveMobilePane] = useState<OrganizeMobilePane>('source')
  const [mode, setMode] = useState<OrganizeActionMode>('split')

  const [locatedRefKey, setLocatedRefKey] = useState<string | null>(null)
  const [localHandledSegmentIds, setLocalHandledSegmentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [localDeferredSegmentIds, setLocalDeferredSegmentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [keptAsPartial, setKeptAsPartial] = useState(false)
  const [partialSplitOccurred, setPartialSplitOccurred] = useState(false)

  // Split mode draft state
  const [splitParentId, setSplitParentId] = useState<string>(() => targetRecords[0]?.id ?? '')
  const [splitParts, setSplitParts] = useState<SplitPartDraft[]>(() =>
    createInitialSplitParts(source.segments),
  )
  const [splitReason, setSplitReason] = useState('')

  // Merge mode draft state
  const [mergeTargetIds, setMergeTargetIds] = useState<string[]>([])
  const [mergeReason, setMergeReason] = useState('')

  // Reference mode draft state
  const [refTargetIds, setRefTargetIds] = useState<string[]>([])
  const [refSegmentIds, setRefSegmentIds] = useState<string[]>([])
  const [refReason, setRefReason] = useState('')

  // Archive mode draft state
  const [archiveTargetIds, setArchiveTargetIds] = useState<string[]>([])
  const [archiveReason, setArchiveReason] = useState('')
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false)
  const [archiveDialogTrigger, setArchiveDialogTrigger] = useState<HTMLButtonElement | null>(null)

  // Undo dialog state
  const [undoDialogOpen, setUndoDialogOpen] = useState(false)
  const [undoDialogTrigger, setUndoDialogTrigger] = useState<HTMLButtonElement | null>(null)
  const [undoRevisionId, setUndoRevisionId] = useState<string | null>(null)
  const [undoImpactLoading, setUndoImpactLoading] = useState(false)
  const [undoImpactError, setUndoImpactError] = useState<string | null>(null)
  const [localUndoImpact, setLocalUndoImpact] = useState<UndoImpactPreview | null>(null)
  const [lastObservedPropUndoImpactSig, setLastObservedPropUndoImpactSig] = useState<string>('null')
  const [reviewedUndoStateSignature, setReviewedUndoStateSignature] = useState<string | null>(null)
  const [undoInvalidationMessage, setUndoInvalidationMessage] = useState<string | null>(null)
  const [undoReason, setUndoReason] = useState('')
  const [undoConfirmCompensation, setUndoConfirmCompensation] = useState(false)
  const [undoValidationIssues, setUndoValidationIssues] = useState<
    readonly OrganizeValidationIssue[]
  >([])
  const [undoSubmitError, setUndoSubmitError] = useState<string | null>(null)
  const [undoSubmitting, setUndoSubmitting] = useState(false)

  // Shared command feedback & post-commit focus restoration state
  const [validationIssues, setValidationIssues] = useState<readonly OrganizeValidationIssue[]>([])
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [commandSubmitting, setCommandSubmitting] = useState(false)
  const [statusAnnouncement, setStatusAnnouncement] = useState('')
  const [pendingFocus, setPendingFocus] = useState<PendingFocusRequest | null>(null)

  // Refs for lifecycle safety, monotonic op sequence, and focus restoration
  const mountedRef = useRef(true)
  const scopeEpochRef = useRef(scopeEpoch)
  const organizeIdentityRef = useRef(organizeIdentity)
  const commandOpSeqRef = useRef(0)
  const undoImpactSeqRef = useRef(0)
  const undoConfirmSeqRef = useRef(0)
  const nextPartSeqRef = useRef(2)
  const pendingFocusSeqRef = useRef(0)
  const sourceSegmentsRef = useRef(source.segments)
  const localHandledSegmentIdsRef = useRef(localHandledSegmentIds)
  const localDeferredSegmentIdsRef = useRef(localDeferredSegmentIds)

  const mobileTabRefs = useRef<Partial<Record<OrganizeMobilePane, HTMLButtonElement | null>>>({})
  const modeTabRefs = useRef<Partial<Record<OrganizeActionMode, HTMLButtonElement | null>>>({})
  const sourceHeadingRef = useRef<HTMLHeadingElement>(null)
  const workspaceHeadingRef = useRef<HTMLHeadingElement>(null)
  const revisionsHeadingRef = useRef<HTMLHeadingElement>(null)
  const remainingBannerHeadingRef = useRef<HTMLParagraphElement>(null)
  const validationAlertRef = useRef<HTMLDivElement>(null)
  const addSplitPartBtnRef = useRef<HTMLButtonElement>(null)
  const splitPartRemoveRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const splitPartKindRefs = useRef<Record<string, HTMLSelectElement | null>>({})
  const splitPartBodyRefs = useRef<Record<string, HTMLTextAreaElement | null>>({})
  const mergeRowBtnRefs = useRef<
    Record<string, Partial<Record<MergeRowAction, HTMLButtonElement | null>>>
  >({})
  const mergeReasonRef = useRef<HTMLTextAreaElement>(null)
  const refReasonRef = useRef<HTMLInputElement>(null)
  const segmentDeferBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const segmentLocateBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const undoTriggerBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const archiveCancelBtnRef = useRef<HTMLButtonElement>(null)
  const undoCancelBtnRef = useRef<HTMLButtonElement>(null)

  const idPrefix = useId()
  const sourceTabId = `${idPrefix}-tab-source`
  const workspaceTabId = `${idPrefix}-tab-workspace`
  const splitParentSelectId = `${idPrefix}-split-parent`
  const splitReasonId = `${idPrefix}-split-reason`
  const mergeReasonId = `${idPrefix}-merge-reason`
  const refReasonId = `${idPrefix}-ref-reason`
  const archiveReasonId = `${idPrefix}-archive-reason`
  const undoReasonId = `${idPrefix}-undo-reason`
  const undoCompId = `${idPrefix}-undo-comp`
  const undoReReviewId = `${idPrefix}-undo-rereview`

  // Synchronous render-phase hard reset when organizeKey / sourceId / version changes.
  if (renderedIdentity !== organizeIdentity) {
    setRenderedIdentity(organizeIdentity)
    setScopeEpoch((prev) => prev + 1)
    setActiveMobilePane('source')
    setMode('split')
    setLocatedRefKey(null)
    setLocalHandledSegmentIds(new Set())
    setLocalDeferredSegmentIds(new Set())
    setKeptAsPartial(false)
    setPartialSplitOccurred(false)
    setSplitParentId(targetRecords[0]?.id ?? '')
    setSplitParts(createInitialSplitParts(source.segments))
    setSplitReason('')
    setMergeTargetIds([])
    setMergeReason('')
    setRefTargetIds([])
    setRefSegmentIds([])
    setRefReason('')
    setArchiveTargetIds([])
    setArchiveReason('')
    setArchiveConfirmOpen(false)
    setArchiveDialogTrigger(null)
    setUndoDialogOpen(false)
    setUndoDialogTrigger(null)
    setUndoRevisionId(null)
    setUndoImpactLoading(false)
    setUndoImpactError(null)
    setLocalUndoImpact(null)
    setLastObservedPropUndoImpactSig('null')
    setReviewedUndoStateSignature(null)
    setUndoInvalidationMessage(null)
    setUndoReason('')
    setUndoConfirmCompensation(false)
    setUndoValidationIssues([])
    setUndoSubmitError(null)
    setUndoSubmitting(false)
    setValidationIssues([])
    setSubmitError(null)
    setCommandSubmitting(false)
    setStatusAnnouncement('')
    setPendingFocus(null)
  }

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    scopeEpochRef.current = scopeEpoch
    organizeIdentityRef.current = organizeIdentity
    commandOpSeqRef.current += 1
    undoImpactSeqRef.current += 1
    undoConfirmSeqRef.current += 1
  }, [scopeEpoch, organizeIdentity])

  useLayoutEffect(() => {
    sourceSegmentsRef.current = source.segments
    localHandledSegmentIdsRef.current = localHandledSegmentIds
    localDeferredSegmentIdsRef.current = localDeferredSegmentIds
  }, [source.segments, localHandledSegmentIds, localDeferredSegmentIds])

  useLayoutEffect(() => {
    if (!pendingFocus) return
    const { target } = pendingFocus
    let candidates: (HTMLElement | null | undefined)[] = []

    switch (target.kind) {
      case 'split-part': {
        const removeEl = splitPartRemoveRefs.current[target.clientId]
        const kindEl = splitPartKindRefs.current[target.clientId]
        candidates =
          target.prefer === 'remove'
            ? [
                removeEl,
                kindEl,
                addSplitPartBtnRef.current,
                modeTabRefs.current.split,
                workspaceHeadingRef.current,
              ]
            : [
                kindEl,
                removeEl,
                addSplitPartBtnRef.current,
                modeTabRefs.current.split,
                workspaceHeadingRef.current,
              ]
        break
      }
      case 'split-add-btn':
        candidates = [
          addSplitPartBtnRef.current,
          modeTabRefs.current.split,
          workspaceHeadingRef.current,
        ]
        break
      case 'merge-row': {
        const row = mergeRowBtnRefs.current[target.targetId]
        if (target.preferredAction === 'makePrimary') {
          candidates = [
            row?.moveDown,
            row?.moveUp,
            row?.makePrimary,
            mergeReasonRef.current,
            modeTabRefs.current.merge,
            workspaceHeadingRef.current,
          ]
        } else if (target.preferredAction === 'moveUp') {
          candidates = [
            row?.moveUp,
            row?.moveDown,
            row?.makePrimary,
            mergeReasonRef.current,
            modeTabRefs.current.merge,
            workspaceHeadingRef.current,
          ]
        } else {
          candidates = [
            row?.moveDown,
            row?.moveUp,
            row?.makePrimary,
            mergeReasonRef.current,
            modeTabRefs.current.merge,
            workspaceHeadingRef.current,
          ]
        }
        break
      }
      case 'segment-after-defer':
        candidates = [
          target.nextSegmentId ? segmentDeferBtnRefs.current[target.nextSegmentId] : null,
          remainingBannerHeadingRef.current,
          target.fallbackSegmentId ? segmentLocateBtnRefs.current[target.fallbackSegmentId] : null,
          modeTabRefs.current.split,
          sourceHeadingRef.current,
          isNarrowViewport ? mobileTabRefs.current.source : null,
        ]
        break
      case 'segment-after-defer-all':
        candidates = [
          remainingBannerHeadingRef.current,
          modeTabRefs.current.split,
          target.fallbackSegmentId ? segmentLocateBtnRefs.current[target.fallbackSegmentId] : null,
          sourceHeadingRef.current,
          isNarrowViewport ? mobileTabRefs.current.source : null,
        ]
        break
      case 'pane-heading':
        candidates =
          target.pane === 'source'
            ? [sourceHeadingRef.current, isNarrowViewport ? mobileTabRefs.current.source : null]
            : [
                workspaceHeadingRef.current,
                modeTabRefs.current[mode],
                isNarrowViewport ? mobileTabRefs.current.workspace : null,
              ]
        break
      case 'workspace-after-seed':
        candidates = [
          splitPartBodyRefs.current[target.preferredClientId],
          target.fallbackClientId ? splitPartBodyRefs.current[target.fallbackClientId] : null,
          workspaceHeadingRef.current,
          modeTabRefs.current.split,
          isNarrowViewport ? mobileTabRefs.current.workspace : null,
        ]
        break
      case 'validation-alert':
        candidates = [validationAlertRef.current]
        break
      case 'ref-reason':
        candidates = [
          refReasonRef.current,
          modeTabRefs.current.reference,
          workspaceHeadingRef.current,
          isNarrowViewport ? mobileTabRefs.current.workspace : null,
        ]
        break
    }

    const resolved = firstVisiblyFocusable(candidates)
    if (resolved) {
      resolved.focus()
    }
    setPendingFocus(null)
  }, [pendingFocus, isNarrowViewport, mode])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia('(max-width: 767.98px)')
    const handleChange = () => {
      setIsNarrowViewport(mql.matches)
    }
    handleChange()
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleChange)
      return () => mql.removeEventListener('change', handleChange)
    }
    return undefined
  }, [])

  const targetById = useMemo(() => {
    const map = new Map<string, OrganizeTargetSummary>()
    for (const record of targetRecords) {
      map.set(record.id, record)
    }
    return map
  }, [targetRecords])

  const currentSegmentIdSet = useMemo(() => {
    const set = new Set<string>()
    for (const seg of source.segments ?? []) {
      set.add(seg.id)
    }
    return set
  }, [source.segments])

  const effectiveSegments = useMemo(
    () =>
      computeEffectiveSegments(
        source.segments,
        localHandledSegmentIds,
        localDeferredSegmentIds,
      ),
    [source.segments, localHandledSegmentIds, localDeferredSegmentIds],
  )

  const staleRefSegmentIds = useMemo(
    () => refSegmentIds.filter((id) => !currentSegmentIdSet.has(id)),
    [refSegmentIds, currentSegmentIdSet],
  )

  const splitCounts = useMemo(() => summarizeSplitCounts(splitParts), [splitParts])

  // Never silently fall back to targetRecords[0] when the selected split parent target disappears.
  const isSplitParentStale = splitParentId.length > 0 && !targetById.has(splitParentId)
  const effectiveSplitParentId = targetById.has(splitParentId) ? splitParentId : ''

  const selectedMergeTargets = useMemo(() => {
    const list: OrganizeTargetSummary[] = []
    for (const id of mergeTargetIds) {
      const target = targetById.get(id)
      if (target) list.push(target)
    }
    return list
  }, [mergeTargetIds, targetById])

  const selectedRefTargets = useMemo(() => {
    const list: OrganizeTargetSummary[] = []
    for (const id of refTargetIds) {
      const target = targetById.get(id)
      if (target) list.push(target)
    }
    return list
  }, [refTargetIds, targetById])

  const selectedArchiveTargets = useMemo(() => {
    const list: OrganizeTargetSummary[] = []
    for (const id of archiveTargetIds) {
      const target = targetById.get(id)
      if (target) list.push(target)
    }
    return list
  }, [archiveTargetIds, targetById])

  const activeUndoRevision = useMemo(
    () =>
      undoRevisionId === null
        ? null
        : (revisions.find((rev) => rev.revisionId === undoRevisionId) ?? null),
    [revisions, undoRevisionId],
  )

  const propUndoImpactForRev =
    undoRevisionId !== null && undoImpact && undoImpact.revisionId === undoRevisionId
      ? undoImpact
      : null
  const propUndoImpactSig = buildUndoImpactValueSignature(propUndoImpactForRev)
  const propUndoImpactChanged =
    undoDialogOpen && propUndoImpactSig !== lastObservedPropUndoImpactSig
  const shouldAdoptNewPropImpact = propUndoImpactChanged && propUndoImpactForRev !== null

  // If a newer/changed undoImpact prop arrives for the active revision, adopt it over local impact.
  if (propUndoImpactChanged) {
    setLastObservedPropUndoImpactSig(propUndoImpactSig)
    if (propUndoImpactForRev !== null && localUndoImpact !== null) {
      setLocalUndoImpact(null)
    }
  }

  const effectiveLocalUndoImpact = shouldAdoptNewPropImpact ? null : localUndoImpact

  // Always prefer fresher localUndoImpact from onRequestUndoImpact over an older stale undoImpact prop.
  const activeUndoImpact = useMemo<UndoImpactPreview | null>(() => {
    if (!undoDialogOpen || undoRevisionId === null || undoImpactError !== null || undoImpactLoading) {
      return null
    }
    if (effectiveLocalUndoImpact && effectiveLocalUndoImpact.revisionId === undoRevisionId) {
      return effectiveLocalUndoImpact
    }
    if (propUndoImpactForRev && propUndoImpactForRev.revisionId === undoRevisionId) {
      return propUndoImpactForRev
    }
    return null
  }, [
    undoDialogOpen,
    undoRevisionId,
    undoImpactError,
    undoImpactLoading,
    effectiveLocalUndoImpact,
    propUndoImpactForRev,
  ])

  const activeUndoStateSignature = useMemo(
    () => buildActiveUndoStateSignature(undoRevisionId, activeUndoRevision, activeUndoImpact),
    [undoRevisionId, activeUndoRevision, activeUndoImpact],
  )

  const canUndoActiveRevision = Boolean(activeUndoRevision && activeUndoRevision.canUndo)

  let effectiveUndoConfirmCompensation = undoConfirmCompensation
  let effectiveUndoInvalidationMessage = undoInvalidationMessage

  if (undoDialogOpen && !undoImpactLoading) {
    if (reviewedUndoStateSignature === null) {
      if (activeUndoImpact !== null || !canUndoActiveRevision) {
        setReviewedUndoStateSignature(activeUndoStateSignature)
      }
    } else if (reviewedUndoStateSignature !== activeUndoStateSignature) {
      const nextNotice = !activeUndoRevision
        ? '该修订已从修订历史中移除，原确认状态已失效，无法执行撤销。'
        : !activeUndoRevision.canUndo
          ? '该修订的撤销权限已变更（当前不可撤销），原确认状态已失效，无法执行撤销。'
          : activeUndoImpact === null
            ? '撤销影响预览已失效，原确认状态已清除，请重新获取影响范围。'
            : activeUndoImpact.blocked.length > 0
              ? '撤销影响已更新并检测到阻塞条件，原确认状态已失效，当前禁止撤销。'
              : '撤销影响摘要、目标或后续依赖已发生变更，原确认状态已失效，请重新核对最新影响后再确认。'
      setReviewedUndoStateSignature(activeUndoStateSignature)
      setUndoConfirmCompensation(false)
      setUndoValidationIssues([])
      setUndoInvalidationMessage(nextNotice)
      effectiveUndoConfirmCompensation = false
      effectiveUndoInvalidationMessage = nextNotice
    }
  }

  const canPersistCommands = !readOnly && Boolean(onExecuteCommand)
  const canPersistUndo = !readOnly && Boolean(onConfirmUndo)
  const canDeferSegments = !readOnly && Boolean(onDeferSegment)

  const wholeSourceRef = useMemo(
    () => buildSourceRef(source.sourceDetail.sourceId, source.sourceDetail.version),
    [source.sourceDetail.sourceId, source.sourceDetail.version],
  )
  const wholeSourceRefKey = useMemo(() => buildSourceRefKey(wholeSourceRef), [wholeSourceRef])

  const sourceTextBody = getSourceTextBody(source)
  const hasManagedPreviewCandidate =
    source.sourceDetail.source.kind === 'managed' &&
    typeof source.previewImageUrl === 'string' &&
    source.previewImageUrl.trim().length > 0
  const showManagedPreviewImage =
    hasManagedPreviewCandidate && isSafePreviewImageUrl(source.previewImageUrl)
  const showBlockedPreviewNotice = hasManagedPreviewCandidate && !showManagedPreviewImage

  const invalidFields = useMemo(() => {
    const set = new Set<string>()
    for (const issue of validationIssues) {
      set.add(issue.field)
    }
    return set
  }, [validationIssues])

  const undoInvalidFields = useMemo(() => {
    const set = new Set<string>()
    for (const issue of undoValidationIssues) {
      set.add(issue.field)
    }
    return set
  }, [undoValidationIssues])

  function switchMobilePane(pane: OrganizeMobilePane, moveFocus = false) {
    setActiveMobilePane(pane)
    const tabEl = mobileTabRefs.current[pane]
    if (tabEl) {
      if (moveFocus) tabEl.focus()
      if (typeof tabEl.scrollIntoView === 'function') {
        tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
  }

  function handleMobileTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % MOBILE_TABS.length
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + MOBILE_TABS.length) % MOBILE_TABS.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = MOBILE_TABS.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const nextTab = MOBILE_TABS[nextIndex]
    if (nextTab) {
      switchMobilePane(nextTab.value, true)
    }
  }

  function switchActionMode(nextMode: OrganizeActionMode, moveFocus = false) {
    setMode(nextMode)
    setValidationIssues([])
    setSubmitError(null)
    const tabEl = modeTabRefs.current[nextMode]
    if (tabEl) {
      if (moveFocus) tabEl.focus()
      if (typeof tabEl.scrollIntoView === 'function') {
        tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
  }

  function handleModeTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % ACTION_MODE_OPTIONS.length
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + ACTION_MODE_OPTIONS.length) % ACTION_MODE_OPTIONS.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = ACTION_MODE_OPTIONS.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const nextOption = ACTION_MODE_OPTIONS[nextIndex]
    if (nextOption) {
      switchActionMode(nextOption.value, true)
    }
  }

  function queueFocus(target: PendingFocusTarget) {
    pendingFocusSeqRef.current += 1
    setPendingFocus({ seq: pendingFocusSeqRef.current, target })
  }

  function getArchiveFallbackFocusTarget(): HTMLElement | null {
    return firstVisiblyFocusable([
      modeTabRefs.current.archive,
      modeTabRefs.current[mode],
      workspaceHeadingRef.current,
      isNarrowViewport ? mobileTabRefs.current[activeMobilePane] : null,
      sourceHeadingRef.current,
    ])
  }

  function getUndoFallbackFocusTarget(): HTMLElement | null {
    const remainingUndoButtons: (HTMLButtonElement | null | undefined)[] = revisions.map(
      (rev) => undoTriggerBtnRefs.current[rev.revisionId],
    )
    return firstVisiblyFocusable([
      ...remainingUndoButtons,
      modeTabRefs.current[mode],
      revisionsHeadingRef.current,
      workspaceHeadingRef.current,
      isNarrowViewport ? mobileTabRefs.current[activeMobilePane] : null,
      sourceHeadingRef.current,
    ])
  }

  function handleLocateSource(locator?: Locator | undefined, label?: string | undefined) {
    const ref: SourceRef = buildSourceRef(
      source.sourceDetail.sourceId,
      source.sourceDetail.version,
      locator,
    )
    setLocatedRefKey(buildSourceRefKey(ref))
    const switchingToSource = isNarrowViewport && activeMobilePane !== 'source'
    setActiveMobilePane('source')
    onInspectLocator?.(ref)
    const targetLabel = label ? `${label}（${formatLocator(locator)}）` : formatLocator(locator)
    setStatusAnnouncement(`已定位原件：${targetLabel}`)
    if (switchingToSource) {
      queueFocus({ kind: 'pane-heading', pane: 'source' })
    }
  }

  function handleDeferOneSegment(segmentId: string, label: string) {
    if (!canDeferSegments || !onDeferSegment || commandSubmitting) return
    const latestEffective = computeEffectiveSegments(
      sourceSegmentsRef.current,
      localHandledSegmentIdsRef.current,
      localDeferredSegmentIdsRef.current,
    )
    const unfiledList = latestEffective.unfiled
    const currentIdx = unfiledList.findIndex((seg) => seg.id === segmentId)
    const remainingUnfiled = unfiledList.filter((seg) => seg.id !== segmentId)
    const nextSeg =
      remainingUnfiled.length > 0
        ? (remainingUnfiled[Math.min(Math.max(currentIdx, 0), remainingUnfiled.length - 1)] ??
          null)
        : null

    onDeferSegment(segmentId)
    const nextDeferred = new Set(localDeferredSegmentIdsRef.current)
    nextDeferred.add(segmentId)
    localDeferredSegmentIdsRef.current = nextDeferred
    setLocalDeferredSegmentIds((prev) => {
      const next = new Set(prev)
      next.add(segmentId)
      return next
    })
    setStatusAnnouncement(`已将余段「${label}」标记为稍后处理。`)
    queueFocus({
      kind: 'segment-after-defer',
      nextSegmentId: nextSeg?.id ?? null,
      fallbackSegmentId: segmentId,
    })
  }

  function handleDeferAllUnfiled() {
    if (!canDeferSegments || !onDeferSegment || commandSubmitting) return
    const latestEffective = computeEffectiveSegments(
      sourceSegmentsRef.current,
      localHandledSegmentIdsRef.current,
      localDeferredSegmentIdsRef.current,
    )
    const unfiledList = latestEffective.unfiled
    if (unfiledList.length === 0) return
    for (const seg of unfiledList) {
      onDeferSegment(seg.id)
    }
    const nextDeferred = new Set(localDeferredSegmentIdsRef.current)
    for (const seg of unfiledList) nextDeferred.add(seg.id)
    localDeferredSegmentIdsRef.current = nextDeferred
    setLocalDeferredSegmentIds((prev) => {
      const next = new Set(prev)
      for (const seg of unfiledList) next.add(seg.id)
      return next
    })
    setStatusAnnouncement(`已将剩余 ${unfiledList.length} 个未处理余段全部标记为稍后处理。`)
    queueFocus({
      kind: 'segment-after-defer-all',
      fallbackSegmentId: unfiledList[0]?.id ?? latestEffective.items[0]?.id ?? null,
    })
  }

  function isReusablePristinePlaceholder(part: SplitPartDraft | undefined): part is SplitPartDraft {
    return Boolean(part && !part.touched && part.body === '')
  }

  function handleSeedSplitFromSegment(segmentId: string) {
    if (readOnly || commandSubmitting) return
    const latestEffective = computeEffectiveSegments(
      sourceSegmentsRef.current,
      localHandledSegmentIdsRef.current,
      localDeferredSegmentIdsRef.current,
    )
    const seg = latestEffective.items.find((item) => item.id === segmentId)
    if (!seg) return
    const inferredKind = inferRecordKindFromSegment(seg)
    const newPartId = `part-${nextPartSeqRef.current}`
    nextPartSeqRef.current += 1
    const onlyOne = splitParts.length === 1 ? splitParts[0] : undefined
    const reuseOnlyOne = isReusablePristinePlaceholder(onlyOne)
    const switchingToWorkspace = isNarrowViewport && activeMobilePane !== 'workspace'
    setSplitParts((prev) => {
      // Only reuse a single pristine untouched empty placeholder; never reuse a touched row.
      const prevOnly = prev.length === 1 ? prev[0] : undefined
      if (isReusablePristinePlaceholder(prevOnly)) {
        return [
          createSplitPartDraft(prevOnly.clientId, {
            kind: inferredKind,
            execution: 'draft',
            confirmExecution: false,
            segmentIds: [seg.id],
            topicTag: seg.topicHint ?? '',
            body: seg.excerpt,
            touched: true,
          }),
        ]
      }
      return [
        ...prev,
        createSplitPartDraft(newPartId, {
          kind: inferredKind,
          execution: 'draft',
          confirmExecution: false,
          segmentIds: [seg.id],
          topicTag: seg.topicHint ?? '',
          body: seg.excerpt,
          touched: true,
        }),
      ]
    })
    setMode('split')
    setActiveMobilePane('workspace')
    setValidationIssues([])
    setSubmitError(null)
    setStatusAnnouncement(`已将余段「${seg.label}」加入拆分条目草稿。`)
    if (switchingToWorkspace) {
      queueFocus({
        kind: 'workspace-after-seed',
        preferredClientId: reuseOnlyOne && onlyOne ? onlyOne.clientId : newPartId,
        fallbackClientId: newPartId,
      })
    }
  }

  function handleContinueRemainingSplit() {
    if (readOnly || commandSubmitting) return
    const latestEffective = computeEffectiveSegments(
      sourceSegmentsRef.current,
      localHandledSegmentIdsRef.current,
      localDeferredSegmentIdsRef.current,
    )
    const nextUnfiled = latestEffective.unfiled[0]
    if (!nextUnfiled) return
    handleSeedSplitFromSegment(nextUnfiled.id)
  }

  function handleAddSplitPart() {
    if (readOnly || commandSubmitting) return
    const partId = `part-${nextPartSeqRef.current}`
    nextPartSeqRef.current += 1
    setSplitParts((prev) => [...prev, createSplitPartDraft(partId, { touched: false })])
    setValidationIssues([])
  }

  function handleRemoveSplitPart(index: number) {
    if (readOnly || commandSubmitting || splitParts.length <= 1) return
    const nextParts = splitParts.filter((_, idx) => idx !== index)
    const neighbor = nextParts[Math.min(index, nextParts.length - 1)]
    setSplitParts((prev) => (prev.length <= 1 ? prev : prev.filter((_, idx) => idx !== index)))
    setValidationIssues([])
    if (neighbor) {
      queueFocus({
        kind: 'split-part',
        clientId: neighbor.clientId,
        prefer: nextParts.length > 1 ? 'remove' : 'kind',
      })
    } else {
      queueFocus({ kind: 'split-add-btn' })
    }
  }

  function updateSplitPart(index: number, updater: (prev: SplitPartDraft) => SplitPartDraft) {
    setSplitParts((prev) =>
      prev.map((item, idx) => (idx === index ? { ...updater(item), touched: true } : item)),
    )
  }

  function handleSplitPartPrecisionChange(index: number, nextPrecision: OccurredPrecision) {
    updateSplitPart(index, (prev) => {
      if (nextPrecision === 'unknown') {
        return {
          ...prev,
          occurredPrecision: 'unknown',
          occurredDate: '',
          occurredTime: '',
          occurredZone: '',
        }
      }
      if (nextPrecision === 'day') {
        return {
          ...prev,
          occurredPrecision: 'day',
          occurredTime: '',
        }
      }
      return {
        ...prev,
        occurredPrecision: nextPrecision,
      }
    })
  }

  function handleReorderMergeTarget(targetId: string, action: MergeRowAction) {
    if (readOnly || commandSubmitting) return
    setMergeTargetIds((prev) => {
      const valid = prev.filter((id) => targetById.has(id))
      const currentIdx = valid.indexOf(targetId)
      if (currentIdx === -1) return valid
      if (action === 'makePrimary') {
        return makePrimaryItem(valid, currentIdx)
      }
      if (action === 'moveUp') {
        return moveItem(valid, currentIdx, currentIdx - 1)
      }
      return moveItem(valid, currentIdx, currentIdx + 1)
    })
    queueFocus({
      kind: 'merge-row',
      targetId,
      preferredAction: action,
    })
  }

  function handleSplitPartKindChange(index: number, nextKind: RecordKind) {
    updateSplitPart(index, (prev) => {
      const kindChanged = nextKind !== prev.kind
      const nextExecution: Execution =
        !kindChanged && isExecutableKind(nextKind) ? prev.execution : 'draft'
      const nextConfirm =
        !kindChanged &&
        requiresExecutionConfirmation(nextKind, nextExecution) &&
        prev.confirmExecution
      return {
        ...prev,
        kind: nextKind,
        execution: nextExecution,
        confirmExecution: nextConfirm,
        touched: true,
      }
    })
  }

  function handleSplitPartExecutionChange(index: number, nextExecution: Execution) {
    updateSplitPart(index, (prev) => {
      const normalized: Execution = isExecutableKind(prev.kind) ? nextExecution : 'draft'
      const executionChanged = normalized !== prev.execution
      const nextConfirm =
        !executionChanged &&
        requiresExecutionConfirmation(prev.kind, normalized) &&
        prev.confirmExecution
      return {
        ...prev,
        execution: normalized,
        confirmExecution: nextConfirm,
        touched: true,
      }
    })
  }

  function handleToggleSplitPartSegment(index: number, segmentId: string) {
    const matchedSeg = sourceSegmentsRef.current?.find((item) => item.id === segmentId)
    const segInferredNonRunnable =
      matchedSeg !== undefined && !isExecutableKind(inferRecordKindFromSegment(matchedSeg))
    updateSplitPart(index, (prev) => {
      const exists = prev.segmentIds.includes(segmentId)
      const nextIds = exists
        ? prev.segmentIds.filter((id) => id !== segmentId)
        : [...prev.segmentIds, segmentId]
      const hadExistingSegments = prev.segmentIds.length > 0
      const shouldResetExecution =
        !isExecutableKind(prev.kind) ||
        hadExistingSegments ||
        (!exists && segInferredNonRunnable)
      return {
        ...prev,
        segmentIds: nextIds,
        execution: shouldResetExecution ? 'draft' : prev.execution,
        confirmExecution: false,
        touched: true,
      }
    })
  }

  function handleClearStaleSplitPartSegments(index: number, clientId: string) {
    if (readOnly || commandSubmitting) return
    updateSplitPart(index, (prev) => ({
      ...prev,
      segmentIds: prev.segmentIds.filter((id) => currentSegmentIdSet.has(id)),
      confirmExecution: false,
      touched: true,
    }))
    setValidationIssues((prev) =>
      prev.filter((issue) => issue.field !== `part-${index}-segments`),
    )
    setStatusAnnouncement(`已清除拆分条目 #${index + 1} 中的失效原件片段选择。`)
    queueFocus({ kind: 'split-part', clientId, prefer: 'kind' })
  }

  function handleClearStaleRefSegments() {
    if (readOnly || commandSubmitting) return
    setRefSegmentIds((prev) => prev.filter((id) => currentSegmentIdSet.has(id)))
    setValidationIssues((prev) => prev.filter((issue) => issue.field !== 'refSegments'))
    setStatusAnnouncement('已清除多项引用中的失效原件片段选择。')
    queueFocus({ kind: 'ref-reason' })
  }

  function toggleIdInList(list: readonly string[], id: string): string[] {
    return list.includes(id) ? list.filter((item) => item !== id) : [...list, id]
  }

  async function runCommandExecution(
    command: Parameters<NonNullable<OrganizeViewProps['onExecuteCommand']>>[0],
    onSuccess: () => void,
  ) {
    if (!onExecuteCommand || readOnly || commandSubmitting) return
    const capturedEpoch = scopeEpochRef.current
    const capturedIdentity = organizeIdentityRef.current
    const capturedSeq = ++commandOpSeqRef.current

    setCommandSubmitting(true)
    setSubmitError(null)
    setValidationIssues([])

    try {
      await onExecuteCommand(command)
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== capturedEpoch ||
        organizeIdentityRef.current !== capturedIdentity ||
        commandOpSeqRef.current !== capturedSeq
      ) {
        return
      }
      onSuccess()
    } catch (error) {
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== capturedEpoch ||
        organizeIdentityRef.current !== capturedIdentity ||
        commandOpSeqRef.current !== capturedSeq
      ) {
        return
      }
      setSubmitError(mapOrganizeError(error, DEFAULT_ORGANIZE_ERROR_MESSAGE))
      setStatusAnnouncement('整理操作未能完成，请查看错误提示。')
    } finally {
      if (
        mountedRef.current &&
        scopeEpochRef.current === capturedEpoch &&
        organizeIdentityRef.current === capturedIdentity &&
        commandOpSeqRef.current === capturedSeq
      ) {
        setCommandSubmitting(false)
      }
    }
  }

  function reportValidationFailure(issues: readonly OrganizeValidationIssue[]) {
    setValidationIssues(issues)
    setSubmitError(null)
    setStatusAnnouncement(`发现 ${issues.length} 项校验问题，请修正后再提交。`)
    queueFocus({ kind: 'validation-alert' })
  }

  async function handleSubmitSplit() {
    if (!canPersistCommands || commandSubmitting) return
    const parentTarget = targetById.get(effectiveSplitParentId)
    const result = buildSplitCommand({
      sourceDetail: source.sourceDetail,
      parentTarget,
      staleParentTarget: isSplitParentStale,
      parts: splitParts,
      reason: splitReason,
      segments: source.segments,
    })
    if (!result.ok) {
      reportValidationFailure(result.issues)
      return
    }

    const coveredSegmentIds = new Set<string>()
    for (const part of splitParts) {
      for (const segId of part.segmentIds) {
        coveredSegmentIds.add(segId)
      }
    }
    const submittedCount = splitParts.length
    const submittedRuns = splitCounts.countedRunCount

    await runCommandExecution(result.command, () => {
      const nextHandled = new Set(localHandledSegmentIdsRef.current)
      for (const segId of coveredSegmentIds) {
        nextHandled.add(segId)
      }
      localHandledSegmentIdsRef.current = nextHandled
      setLocalHandledSegmentIds((prev) => {
        const merged = new Set(prev)
        for (const segId of coveredSegmentIds) {
          merged.add(segId)
        }
        return merged
      })

      const nextEffective = computeEffectiveSegments(
        sourceSegmentsRef.current,
        nextHandled,
        localDeferredSegmentIdsRef.current,
      )
      const remainingUnfiled = nextEffective.unfiled
      setSplitReason('')
      setKeptAsPartial(false)

      if (remainingUnfiled.length > 0) {
        setPartialSplitOccurred(true)
        const nextSeg = remainingUnfiled[0]
        const nextId = `part-${nextPartSeqRef.current}`
        nextPartSeqRef.current += 1
        setSplitParts([
          createSplitPartDraft(nextId, {
            kind: nextSeg ? inferRecordKindFromSegment(nextSeg) : 'experiment',
            segmentIds: nextSeg ? [nextSeg.id] : [],
            topicTag: nextSeg?.topicHint ?? '',
            touched: false,
          }),
        ])
        setStatusAnnouncement(
          `已拆分新建 ${submittedCount} 条记录（计入运行 ${submittedRuns} 次）；尚有 ${remainingUnfiled.length} 个未处理余段等待续办。`,
        )
      } else {
        setPartialSplitOccurred(false)
        const nextId = `part-${nextPartSeqRef.current}`
        nextPartSeqRef.current += 1
        setSplitParts([createSplitPartDraft(nextId, { touched: false })])
        setStatusAnnouncement(
          `已拆分新建 ${submittedCount} 条记录（计入运行 ${submittedRuns} 次）。`,
        )
      }
    })
  }

  async function handleSubmitMerge() {
    if (!canPersistCommands || commandSubmitting) return
    const result = buildMergeCommand({
      selectedTargets: selectedMergeTargets,
      reason: mergeReason,
    })
    if (!result.ok) {
      reportValidationFailure(result.issues)
      return
    }

    const primaryCode = selectedMergeTargets[0]?.code ?? ''
    const totalCount = selectedMergeTargets.length

    await runCommandExecution(result.command, () => {
      setMergeReason('')
      setStatusAnnouncement(`已提交合并命令：以 ${primaryCode} 为主记录，共 ${totalCount} 条。`)
    })
  }

  async function handleSubmitReference() {
    if (!canPersistCommands || commandSubmitting) return
    const result = buildReferenceCommand({
      sourceDetail: source.sourceDetail,
      selectedTargets: selectedRefTargets,
      selectedSegmentIds: refSegmentIds,
      segments: source.segments,
      reason: refReason,
    })
    if (!result.ok) {
      reportValidationFailure(result.issues)
      return
    }

    const targetCount = selectedRefTargets.length
    await runCommandExecution(result.command, () => {
      setRefReason('')
      setStatusAnnouncement(`已将原件引用关联至 ${targetCount} 条记录，未复制原件字节。`)
    })
  }

  function handleRequestArchiveConfirm(event: MouseEvent<HTMLButtonElement>) {
    if (!canPersistCommands || commandSubmitting) return
    const result = buildArchiveCommand({
      selectedTargets: selectedArchiveTargets,
      reason: archiveReason,
    })
    if (!result.ok) {
      reportValidationFailure(result.issues)
      return
    }
    setValidationIssues([])
    setSubmitError(null)
    setArchiveDialogTrigger(event.currentTarget)
    setArchiveConfirmOpen(true)
  }

  function handleCloseArchiveDialog() {
    if (commandSubmitting) return
    setArchiveConfirmOpen(false)
  }

  async function handleConfirmArchive() {
    if (!canPersistCommands || commandSubmitting) return
    const result = buildArchiveCommand({
      selectedTargets: selectedArchiveTargets,
      reason: archiveReason,
    })
    if (!result.ok) {
      setArchiveConfirmOpen(false)
      reportValidationFailure(result.issues)
      return
    }

    const archivedCount = selectedArchiveTargets.length
    await runCommandExecution(result.command, () => {
      setArchiveConfirmOpen(false)
      setArchiveReason('')
      setStatusAnnouncement(`已提交归档命令，共 ${archivedCount} 条记录。`)
    })
  }

  async function handleOpenUndoDialog(
    revisionId: string,
    event: MouseEvent<HTMLButtonElement>,
  ) {
    if (undoSubmitting) return
    const capturedEpoch = scopeEpochRef.current
    const capturedIdentity = organizeIdentityRef.current
    const capturedSeq = ++undoImpactSeqRef.current
    undoConfirmSeqRef.current += 1

    const propImpactAtOpen =
      undoImpact && undoImpact.revisionId === revisionId ? undoImpact : null

    setUndoDialogTrigger(event.currentTarget)
    setUndoRevisionId(revisionId)
    setUndoDialogOpen(true)
    setUndoReason('')
    setUndoConfirmCompensation(false)
    setUndoValidationIssues([])
    setUndoSubmitError(null)
    setUndoImpactError(null)
    setLocalUndoImpact(null)
    setLastObservedPropUndoImpactSig(buildUndoImpactValueSignature(propImpactAtOpen))
    setReviewedUndoStateSignature(null)
    setUndoInvalidationMessage(null)

    if (!onRequestUndoImpact) {
      setUndoImpactLoading(false)
      return
    }

    setUndoImpactLoading(true)

    try {
      const previewResult = await onRequestUndoImpact(revisionId)
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== capturedEpoch ||
        organizeIdentityRef.current !== capturedIdentity ||
        undoImpactSeqRef.current !== capturedSeq
      ) {
        return
      }
      if (
        previewResult &&
        typeof previewResult === 'object' &&
        previewResult.revisionId === revisionId
      ) {
        setLocalUndoImpact(previewResult)
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== capturedEpoch ||
        organizeIdentityRef.current !== capturedIdentity ||
        undoImpactSeqRef.current !== capturedSeq
      ) {
        return
      }
      setLocalUndoImpact(null)
      setUndoImpactError(mapOrganizeError(error, DEFAULT_UNDO_IMPACT_ERROR_MESSAGE))
    } finally {
      if (
        mountedRef.current &&
        scopeEpochRef.current === capturedEpoch &&
        organizeIdentityRef.current === capturedIdentity &&
        undoImpactSeqRef.current === capturedSeq
      ) {
        setUndoImpactLoading(false)
      }
    }
  }

  function handleCloseUndoDialog() {
    if (undoSubmitting) return
    undoImpactSeqRef.current += 1
    undoConfirmSeqRef.current += 1
    setUndoDialogOpen(false)
    setUndoRevisionId(null)
    setUndoImpactLoading(false)
    setUndoImpactError(null)
    setLocalUndoImpact(null)
    setLastObservedPropUndoImpactSig('null')
    setReviewedUndoStateSignature(null)
    setUndoInvalidationMessage(null)
    setUndoReason('')
    setUndoConfirmCompensation(false)
    setUndoValidationIssues([])
    setUndoSubmitError(null)
  }

  async function handleSubmitUndo() {
    const liveRevision =
      undoRevisionId === null
        ? null
        : (revisions.find((rev) => rev.revisionId === undoRevisionId) ?? null)
    const requiresReReviewAck =
      Boolean(effectiveUndoInvalidationMessage) &&
      activeUndoImpact !== null &&
      !activeUndoImpact.compensationRequired

    if (
      !canPersistUndo ||
      !onConfirmUndo ||
      undoSubmitting ||
      undoImpactLoading ||
      !liveRevision ||
      !liveRevision.canUndo ||
      !activeUndoImpact ||
      activeUndoImpact.blocked.length > 0 ||
      !isValidPreviewDigest(activeUndoImpact.preview) ||
      (activeUndoImpact.compensationRequired && !effectiveUndoConfirmCompensation) ||
      requiresReReviewAck
    ) {
      return
    }

    const result = buildUndoPayload({
      impact: activeUndoImpact,
      reason: undoReason,
      confirmCompensation: effectiveUndoConfirmCompensation,
    })

    if (!result.ok) {
      setUndoValidationIssues(result.issues)
      setUndoSubmitError(null)
      return
    }

    const capturedEpoch = scopeEpochRef.current
    const capturedIdentity = organizeIdentityRef.current
    const capturedSeq = ++undoConfirmSeqRef.current
    const revId = activeUndoImpact.revisionId
    const isCompensation = activeUndoImpact.compensationRequired

    setUndoSubmitting(true)
    setUndoValidationIssues([])
    setUndoSubmitError(null)

    try {
      await onConfirmUndo(revId, result.payload)
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== capturedEpoch ||
        organizeIdentityRef.current !== capturedIdentity ||
        undoConfirmSeqRef.current !== capturedSeq
      ) {
        return
      }
      undoImpactSeqRef.current += 1
      setUndoDialogOpen(false)
      setUndoRevisionId(null)
      setLocalUndoImpact(null)
      setLastObservedPropUndoImpactSig('null')
      setReviewedUndoStateSignature(null)
      setUndoInvalidationMessage(null)
      setUndoImpactError(null)
      setUndoReason('')
      setUndoConfirmCompensation(false)
      setUndoValidationIssues([])
      setUndoSubmitError(null)
      setStatusAnnouncement(isCompensation ? '已提交补偿撤销请求。' : '已提交撤销请求。')
    } catch (error) {
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== capturedEpoch ||
        organizeIdentityRef.current !== capturedIdentity ||
        undoConfirmSeqRef.current !== capturedSeq
      ) {
        return
      }
      setUndoSubmitError(mapOrganizeError(error, DEFAULT_UNDO_ERROR_MESSAGE))
    } finally {
      if (
        mountedRef.current &&
        scopeEpochRef.current === capturedEpoch &&
        organizeIdentityRef.current === capturedIdentity &&
        undoConfirmSeqRef.current === capturedSeq
      ) {
        setUndoSubmitting(false)
      }
    }
  }

  const undoPreviewDigestValid =
    activeUndoImpact !== null && isValidPreviewDigest(activeUndoImpact.preview)
  const undoBlocked = activeUndoImpact !== null && activeUndoImpact.blocked.length > 0
  const undoRequiresReReviewAck =
    Boolean(effectiveUndoInvalidationMessage) &&
    activeUndoImpact !== null &&
    !activeUndoImpact.compensationRequired
  const undoConfirmDisabled =
    !canPersistUndo ||
    !canUndoActiveRevision ||
    undoSubmitting ||
    undoImpactLoading ||
    activeUndoImpact === null ||
    undoBlocked ||
    !undoPreviewDigestValid ||
    (activeUndoImpact.compensationRequired && !effectiveUndoConfirmCompensation) ||
    undoRequiresReReviewAck

  const showRemainingBanner = effectiveSegments.counts.unfiled > 0

  return (
    <section className={styles.root} aria-label="人工整理视图" data-organize-identity={organizeIdentity}>
      {/* Single polite live region announcer */}
      <div className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
        {statusAnnouncement}
      </div>

      {/* Header */}
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.headerHeading}>
            <div className={styles.titleRow}>
              <h1 className={styles.title}>人工整理与归类</h1>
              <span className={`${styles.badge} ${styles.badgeCode}`}>
                v{source.sourceDetail.version}
              </span>
              <span className={`${styles.badge} ${styles.badgePrimary}`}>
                {formatSourceKind(source.sourceDetail.source.kind)}
              </span>
              {offline && (
                <span className={`${styles.badge} ${styles.badgeWarning}`} data-testid="organize-offline-badge">
                  离线模式
                </span>
              )}
              {readOnly && (
                <span className={`${styles.badge} ${styles.badgeMuted}`}>只读</span>
              )}
            </div>
            <p className={styles.subtitle}>
              原件：{source.displayLabel} · 拆分、合并、引用与归档均保留原件定位与修订历史
            </p>
          </div>
          {saveState && (
            <SaveStatus
              value={saveState}
              onRetry={onRetrySave}
              onInspectConflict={onInspectConflict}
            />
          )}
        </div>

        {offline && (
          <div className={`${styles.banner} ${styles.bannerWarning}`} data-testid="organize-offline-banner">
            <p className={styles.bannerTitle}>当前处于离线状态</p>
            <p className={styles.bannerText}>
              整理操作与撤销需要与服务器核验基线版本；离线期间草稿保留在当前界面，联网后可继续提交。
            </p>
          </div>
        )}

        {readOnly && (
          <div className={`${styles.banner} ${styles.bannerInfo}`} data-testid="organize-readonly-banner">
            <p className={styles.bannerTitle}>当前为只读模式</p>
            <p className={styles.bannerText}>
              可浏览原件、定位余段及查看撤销影响，但不能提交拆分、合并、引用、归档或撤销变更。
            </p>
          </div>
        )}

        {!readOnly && !onExecuteCommand && (
          <div className={`${styles.banner} ${styles.bannerWarning}`} data-testid="organize-no-persistence-banner">
            <p className={styles.bannerTitle}>未接入持久化保存接口</p>
            <p className={styles.bannerText}>
              当前界面未接入命令提交回调，提交按钮已禁用；你可以编辑整理草案，但不会执行伪保存或写入服务器。
            </p>
          </div>
        )}
      </header>

      {/* Narrow-screen single-row accessible tablist */}
      <div
        role="tablist"
        aria-label="移动端视图切换"
        className={styles.mobileTabBar}
        data-testid="organize-mobile-tablist"
      >
        {MOBILE_TABS.map((tab, index) => {
          const isSelected = activeMobilePane === tab.value
          const tabId = tab.value === 'source' ? sourceTabId : workspaceTabId
          return (
            <button
              key={tab.value}
              ref={(el) => {
                mobileTabRefs.current[tab.value] = el
              }}
              id={tabId}
              type="button"
              role="tab"
              aria-selected={isSelected}
              tabIndex={isSelected ? 0 : -1}
              className={styles.tabBtn}
              onClick={() => switchMobilePane(tab.value)}
              onKeyDown={(e) => handleMobileTabKeyDown(e, index)}
            >
              <span>{tab.label}</span>
              {tab.value === 'source' && effectiveSegments.counts.unfiled > 0 && (
                <span className={styles.tabBadge}>{effectiveSegments.counts.unfiled}</span>
              )}
            </button>
          )
        })}
      </div>

      {/* Main Responsive Two-Column Grid */}
      <div className={styles.layoutGrid}>
        {/* Left Pane: Original Source Viewer & Segment Locating */}
        <div
          role={isNarrowViewport ? 'tabpanel' : undefined}
          aria-labelledby={isNarrowViewport ? sourceTabId : undefined}
          hidden={isNarrowViewport && activeMobilePane !== 'source'}
          data-mobile-pane="source"
          data-mobile-active={activeMobilePane === 'source' ? 'true' : 'false'}
          className={styles.pane}
        >
          <div className={styles.paneInner}>
            <section className={styles.card} aria-labelledby={`${idPrefix}-source-heading`}>
              <div className={styles.cardHeader}>
                <h2
                  ref={sourceHeadingRef}
                  id={`${idPrefix}-source-heading`}
                  tabIndex={-1}
                  className={styles.cardTitle}
                >
                  原件与依据
                </h2>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  aria-label={`定位原件：${source.displayLabel}`}
                  onClick={() => handleLocateSource(undefined, source.displayLabel)}
                >
                  定位原件
                </button>
              </div>

              <div
                className={`${styles.sourceBox} ${locatedRefKey === wholeSourceRefKey ? styles.sourceBoxLocated : ''}`}
                data-located={locatedRefKey === wholeSourceRefKey ? 'true' : 'false'}
              >
                <div className={styles.badgeGroup}>
                  <span className={`${styles.badge} ${styles.badgePrimary}`}>
                    {formatSourceKind(source.sourceDetail.source.kind)}
                  </span>
                  <span className={styles.badge}>版本 v{source.sourceDetail.version}</span>
                  {locatedRefKey === wholeSourceRefKey && (
                    <span className={`${styles.badge} ${styles.badgeSuccess}`}>已定位整份原件</span>
                  )}
                </div>

                {source.sourceDetail.source.kind === 'external' && (
                  <div
                    className={`${styles.banner} ${styles.bannerWarning}`}
                    data-testid="organize-external-only-notice"
                  >
                    <p className={styles.bannerTitle}>仅外部位置引用（未随附原件字节）</p>
                    <p className={styles.bannerText}>
                      本原件仅登记外部存储路径或位置，系统未保存其文件字节，请勿视为已随附原件。
                    </p>
                  </div>
                )}

                <dl className={styles.metaList}>
                  <dt>原件名称</dt>
                  <dd>{source.displayLabel}</dd>
                  <dt>原件编号</dt>
                  <dd className={styles.monoCode}>{source.sourceDetail.sourceId}</dd>
                  <dt>创建时间</dt>
                  <dd>{source.sourceDetail.createdAt}</dd>
                  {source.sourceDetail.source.kind === 'external' && (
                    <>
                      <dt>外部位置</dt>
                      <dd className={styles.monoCode}>{source.sourceDetail.source.locator}</dd>
                      {(source.sourceDetail.source.device ??
                        source.sourceDetail.source.details?.device) && (
                        <>
                          <dt>来源设备</dt>
                          <dd>
                            {source.sourceDetail.source.device ??
                              source.sourceDetail.source.details?.device}
                          </dd>
                        </>
                      )}
                      {source.sourceDetail.source.details?.filename && (
                        <>
                          <dt>文件名</dt>
                          <dd>{source.sourceDetail.source.details.filename}</dd>
                        </>
                      )}
                    </>
                  )}
                  {(source.externalNote ??
                    source.sourceDetail.note ??
                    (source.sourceDetail.source.kind === 'external'
                      ? source.sourceDetail.source.details?.note
                      : undefined)) && (
                    <>
                      <dt>原件备注</dt>
                      <dd>
                        {source.externalNote ??
                          source.sourceDetail.note ??
                          (source.sourceDetail.source.kind === 'external'
                            ? source.sourceDetail.source.details?.note
                            : '')}
                      </dd>
                    </>
                  )}
                </dl>

                {showManagedPreviewImage && (
                  <figure className={styles.previewFigure}>
                    <img
                      src={source.previewImageUrl}
                      alt={`${source.displayLabel} 托管原件预览`}
                      className={styles.previewImg}
                    />
                    <figcaption className={styles.previewCaption}>
                      托管原件预览（原件完整保留，整理不修改原始字节）
                    </figcaption>
                  </figure>
                )}

                {showBlockedPreviewNotice && (
                  <div
                    className={`${styles.banner} ${styles.bannerWarning}`}
                    data-testid="organize-preview-unavailable"
                  >
                    <p className={styles.bannerTitle}>托管原件预览暂不可用</p>
                    <p className={styles.bannerText}>
                      预览地址未通过同源安全校验，已阻止加载外部或非法图片地址；原件元信息与文件槽位仍可正常核对。
                    </p>
                  </div>
                )}

                {sourceTextBody && (
                  <div>
                    <p className={styles.fieldLabel}>原件内容摘录</p>
                    <p className={styles.sourceExcerpt}>{sourceTextBody}</p>
                  </div>
                )}

                {source.sourceDetail.source.kind === 'managed' &&
                  source.sourceDetail.source.files.length > 0 && (
                    <div>
                      <p className={styles.fieldLabel}>
                        托管文件槽位（{source.sourceDetail.source.files.length} 项）
                      </p>
                      <ul className={styles.fileList} role="list">
                        {source.sourceDetail.source.files.map((fileItem) => {
                          const receiptState = resolveFileReceiptState(
                            source.sourceDetail,
                            fileItem.localFileId,
                          )
                          return (
                            <li key={fileItem.localFileId} className={styles.fileRow}>
                              <span className={styles.fileName}>{fileItem.name}</span>
                              <span className={styles.badgeGroup}>
                                <span className={styles.badge}>{formatBytes(fileItem.bytes)}</span>
                                <span className={styles.badge}>{fileItem.mediaType}</span>
                                {receiptState && (
                                  <span
                                    className={`${styles.badge} ${
                                      receiptState === 'verified'
                                        ? styles.badgeSuccess
                                        : styles.badgeWarning
                                    }`}
                                  >
                                    {receiptState === 'verified' ? '已核验' : '待核验'}
                                  </span>
                                )}
                              </span>
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}
              </div>

              {/* Remaining Unfiled Segments Banner (余段续办) */}
              {showRemainingBanner && (
                <div
                  className={`${styles.banner} ${styles.bannerWarning}`}
                  data-testid="organize-remaining-segments-banner"
                >
                  <p
                    ref={remainingBannerHeadingRef}
                    tabIndex={-1}
                    className={styles.bannerTitle}
                  >
                    待续办余段（剩余 {effectiveSegments.counts.unfiled} 段未处理）
                  </p>
                  <p className={styles.bannerText}>
                    {partialSplitOccurred
                      ? `本次拆分仅处理了部分片段，其余 ${effectiveSegments.counts.unfiled} 个未处理余段已完整保留，未静默丢弃。你可以继续拆分、标记稍后处理，或明确保留为部分整理（partial）。`
                      : `原件共包含 ${effectiveSegments.counts.total} 个片段，目前还有 ${effectiveSegments.counts.unfiled} 个未处理余段；不会因单次拆分而静默丢弃。`}
                  </p>
                  {keptAsPartial && (
                    <p className={styles.bannerText} data-testid="organize-kept-partial-note">
                      已明确保留为部分整理状态（partial），未处理余段仍保留在原件待办中。
                    </p>
                  )}
                  <div className={styles.bannerActions}>
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={readOnly || commandSubmitting}
                      onClick={handleContinueRemainingSplit}
                    >
                      继续拆分余段
                    </button>
                    <button
                      type="button"
                      className={styles.ctrlBtn}
                      disabled={!canDeferSegments || commandSubmitting}
                      onClick={handleDeferAllUnfiled}
                    >
                      余段稍后处理
                    </button>
                    <button
                      type="button"
                      className={styles.ctrlBtn}
                      disabled={readOnly || commandSubmitting}
                      onClick={() => {
                        setKeptAsPartial(true)
                        setStatusAnnouncement(
                          `已明确保留其余 ${effectiveSegments.counts.unfiled} 个余段为部分整理状态。`,
                        )
                      }}
                    >
                      保留为部分整理
                    </button>
                  </div>
                  {!readOnly && !onDeferSegment && (
                    <p className={styles.fieldHint}>
                      未接入余段稍后处理持久化接口，稍后处理按钮已禁用。
                    </p>
                  )}
                </div>
              )}

              {/* Segment Chips & Locators */}
              {effectiveSegments.items.length > 0 && (
                <div>
                  <div className={styles.cardHeader}>
                    <h3 className={styles.partTitle}>原件片段与余段清单</h3>
                    <div className={styles.badgeGroup}>
                      <span className={`${styles.badge} ${styles.badgeWarning}`}>
                        未处理 {effectiveSegments.counts.unfiled}
                      </span>
                      <span className={`${styles.badge} ${styles.badgeSuccess}`}>
                        已处理 {effectiveSegments.counts.handled}
                      </span>
                      <span className={`${styles.badge} ${styles.badgeMuted}`}>
                        稍后处理 {effectiveSegments.counts.deferred}
                      </span>
                    </div>
                  </div>
                  <ul className={styles.segmentList} role="list">
                    {effectiveSegments.items.map((seg) => {
                      const segRef = buildSourceRef(
                        source.sourceDetail.sourceId,
                        source.sourceDetail.version,
                        seg.locator,
                      )
                      const segKey = buildSourceRefKey(segRef)
                      const isLocated = locatedRefKey === segKey
                      const statusClass =
                        seg.effectiveStatus === 'handled'
                          ? styles.badgeSuccess
                          : seg.effectiveStatus === 'deferred'
                            ? styles.badgeMuted
                            : styles.badgeWarning
                      return (
                        <li
                          key={seg.id}
                          className={`${styles.segmentCard} ${isLocated ? styles.segmentCardLocated : ''}`}
                          data-segment-id={seg.id}
                          data-segment-status={seg.effectiveStatus}
                          data-located={isLocated ? 'true' : 'false'}
                        >
                          <div className={styles.segmentHeader}>
                            <span className={styles.segmentLabel}>{seg.label}</span>
                            <span className={styles.badgeGroup}>
                              {seg.topicHint && (
                                <span className={`${styles.badge} ${styles.badgeInfo}`}>
                                  主题：{seg.topicHint}
                                </span>
                              )}
                              <span className={`${styles.badge} ${statusClass}`}>
                                {formatSegmentStatus(seg.effectiveStatus)}
                              </span>
                              <span className={styles.badge}>{formatLocator(seg.locator)}</span>
                              {isLocated && (
                                <span className={`${styles.badge} ${styles.badgePrimary}`}>
                                  已定位
                                </span>
                              )}
                            </span>
                          </div>
                          <p className={styles.segmentExcerpt}>{seg.excerpt}</p>
                          <div className={styles.segmentActions}>
                            <button
                              ref={(el) => {
                                if (el) segmentLocateBtnRefs.current[seg.id] = el
                                else delete segmentLocateBtnRefs.current[seg.id]
                              }}
                              type="button"
                              className={styles.ctrlBtn}
                              aria-label={`定位原件：${seg.label}`}
                              onClick={() => handleLocateSource(seg.locator, seg.label)}
                            >
                              定位原件
                            </button>
                            {seg.effectiveStatus === 'unfiled' && (
                              <>
                                <button
                                  type="button"
                                  className={styles.secondaryBtn}
                                  disabled={readOnly || commandSubmitting}
                                  aria-label={`加入拆分：${seg.label}`}
                                  onClick={() => handleSeedSplitFromSegment(seg.id)}
                                >
                                  加入拆分
                                </button>
                                <button
                                  ref={(el) => {
                                    if (el) segmentDeferBtnRefs.current[seg.id] = el
                                    else delete segmentDeferBtnRefs.current[seg.id]
                                  }}
                                  type="button"
                                  className={styles.ctrlBtn}
                                  disabled={!canDeferSegments || commandSubmitting}
                                  aria-label={`稍后处理：${seg.label}`}
                                  onClick={() => handleDeferOneSegment(seg.id, seg.label)}
                                >
                                  稍后处理
                                </button>
                              </>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </section>
          </div>
        </div>

        {/* Right Pane: Organize Commands & Revision Undo */}
        <div
          role={isNarrowViewport ? 'tabpanel' : undefined}
          aria-labelledby={isNarrowViewport ? workspaceTabId : undefined}
          hidden={isNarrowViewport && activeMobilePane !== 'workspace'}
          data-mobile-pane="workspace"
          data-mobile-active={activeMobilePane === 'workspace' ? 'true' : 'false'}
          className={styles.pane}
        >
          <div className={styles.paneInner}>
            <section className={styles.card} aria-labelledby={`${idPrefix}-workspace-heading`}>
              <div className={styles.cardHeader}>
                <h2
                  ref={workspaceHeadingRef}
                  id={`${idPrefix}-workspace-heading`}
                  tabIndex={-1}
                  className={styles.cardTitle}
                >
                  整理与操作
                </h2>
                <div className={styles.badgeGroup}>
                  <span className={styles.badge}>可选目标记录 {targetRecords.length} 条</span>
                  <button
                    type="button"
                    className={styles.ctrlBtn}
                    aria-label={`定位原件：${source.displayLabel}（切换查看原件）`}
                    onClick={() => handleLocateSource(undefined, source.displayLabel)}
                  >
                    定位原件
                  </button>
                </div>
              </div>

              {/* Action Mode Selector Tablist */}
              <div
                role="tablist"
                aria-label="整理操作模式"
                className={styles.modeTabBar}
                data-testid="organize-mode-tablist"
              >
                {ACTION_MODE_OPTIONS.map((option, index) => {
                  const isSelected = mode === option.value
                  return (
                    <button
                      key={option.value}
                      ref={(el) => {
                        modeTabRefs.current[option.value] = el
                      }}
                      id={`${idPrefix}-mode-tab-${option.value}`}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      tabIndex={isSelected ? 0 : -1}
                      className={styles.tabBtn}
                      onClick={() => switchActionMode(option.value)}
                      onKeyDown={(e) => handleModeTabKeyDown(e, index)}
                    >
                      {option.label}
                    </button>
                  )
                })}
              </div>

              {/* Validation & Submit Error Alerts */}
              {validationIssues.length > 0 && (
                <div
                  ref={validationAlertRef}
                  tabIndex={-1}
                  role="alert"
                  className={`${styles.banner} ${styles.bannerDanger}`}
                  data-testid="organize-validation-alert"
                >
                  <p className={styles.bannerTitle}>请先修正以下校验问题</p>
                  <ul className={styles.issueList}>
                    {validationIssues.map((issue, idx) => (
                      <li key={`${issue.field}-${issue.code}-${idx}`}>{issue.message}</li>
                    ))}
                  </ul>
                </div>
              )}

              {submitError && (
                <div
                  role="alert"
                  className={`${styles.banner} ${styles.bannerDanger}`}
                  data-testid="organize-submit-error"
                >
                  <p className={styles.bannerTitle}>提交失败</p>
                  <p className={styles.bannerText}>{submitError}</p>
                </div>
              )}

              {/* MODE 1: SPLIT */}
              <div
                role="tabpanel"
                aria-labelledby={`${idPrefix}-mode-tab-split`}
                hidden={mode !== 'split'}
              >
                <div className={styles.panelContent}>
                  {/* Run Count Preview */}
                  <div className={styles.runCountCard} data-testid="organize-run-count-summary">
                    <div className={styles.runCountMetrics}>
                      <span className={styles.runCountMetric}>
                        拆分条目总数：
                        <span className={styles.runCountValue} data-testid="split-total-count">
                          {splitCounts.totalCount}
                        </span>{' '}
                        项
                      </span>
                      <span className={styles.runCountMetric}>
                        计入运行次数：
                        <span className={styles.runCountValue} data-testid="split-counted-runs">
                          {splitCounts.countedRunCount}
                        </span>{' '}
                        次
                      </span>
                      <span className={styles.runCountMetric}>
                        非运行项：{splitCounts.nonRunCount} 项
                      </span>
                    </div>
                    <p className={styles.runCountNote}>
                      预约、讨论、待办与未开始计划不计入运行次数；仅「实验」或「计划」标记为进行中、已结束或已中止且确认已执行时计入运行次数。
                    </p>
                  </div>

                  {/* Parent Record Selector */}
                  <div className={styles.fieldGroup}>
                    <label htmlFor={splitParentSelectId} className={styles.fieldLabel}>
                      来源母记录（拆分目标）
                    </label>
                    {targetRecords.length === 0 ? (
                      <p className={styles.sectionHint}>
                        当前没有可选的目标记录，请先创建或载入待拆分记录。
                      </p>
                    ) : (
                      <select
                        id={splitParentSelectId}
                        className={styles.selectInput}
                        value={effectiveSplitParentId}
                        disabled={readOnly || commandSubmitting}
                        aria-invalid={
                          invalidFields.has('parentTarget') || isSplitParentStale
                            ? 'true'
                            : 'false'
                        }
                        onChange={(e) => {
                          setSplitParentId(e.target.value)
                          setValidationIssues((prev) =>
                            prev.filter((issue) => issue.field !== 'parentTarget'),
                          )
                        }}
                      >
                        {!targetById.has(splitParentId) && (
                          <option value="">
                            {isSplitParentStale
                              ? '原所选目标记录已不存在，请重新选择…'
                              : '请选择来源母记录…'}
                          </option>
                        )}
                        {targetRecords.map((rec) => (
                          <option key={rec.id} value={rec.id}>
                            {rec.code} · {rec.title}（v{rec.version} · {formatRecordKind(rec.kind)}）
                          </option>
                        ))}
                      </select>
                    )}
                    {isSplitParentStale && (
                      <div
                        role="alert"
                        className={`${styles.banner} ${styles.bannerDanger}`}
                        data-testid="split-stale-target-alert"
                      >
                        <p className={styles.bannerTitle}>原选择的来源母记录已不存在</p>
                        <p className={styles.bannerText}>
                          原所选目标记录已不在当前可选列表中，已保留您填写的拆分草稿内容；请重新选择有效的目标记录后再执行拆分。
                        </p>
                      </div>
                    )}
                  </div>

                  {/* Split Parts List */}
                  <ol className={styles.partList} role="list">
                    {splitParts.map((part, index) => {
                      const partNum = index + 1
                      const kindId = `${idPrefix}-part-${part.clientId}-kind`
                      const execId = `${idPrefix}-part-${part.clientId}-exec`
                      const confirmId = `${idPrefix}-part-${part.clientId}-confirm`
                      const topicId = `${idPrefix}-part-${part.clientId}-topic`
                      const bodyId = `${idPrefix}-part-${part.clientId}-body`
                      const precId = `${idPrefix}-part-${part.clientId}-prec`
                      const dateId = `${idPrefix}-part-${part.clientId}-date`
                      const timeId = `${idPrefix}-part-${part.clientId}-time`
                      const zoneId = `${idPrefix}-part-${part.clientId}-zone`

                      const executable = isExecutableKind(part.kind)
                      const needsConfirm = requiresExecutionConfirmation(part.kind, part.execution)
                      const stalePartSegmentIds = part.segmentIds.filter(
                        (segId) => !currentSegmentIdSet.has(segId),
                      )

                      return (
                        <li
                          key={part.clientId}
                          className={styles.partCard}
                          data-testid={`split-part-${index}`}
                        >
                          <div className={styles.partHeader}>
                            <div className={styles.badgeGroup}>
                              <h3 className={styles.partTitle}>拆分条目 #{partNum}</h3>
                              <span
                                className={`${styles.badge} ${
                                  needsConfirm ? styles.badgePrimary : styles.badgeMuted
                                }`}
                              >
                                {needsConfirm ? '计入运行次数' : '不计入运行次数'}
                              </span>
                              {part.topicTag.trim().length > 0 && (
                                <span className={`${styles.badge} ${styles.badgeInfo}`}>
                                  主题：{part.topicTag.trim()}
                                </span>
                              )}
                            </div>
                            <button
                              ref={(el) => {
                                if (el) splitPartRemoveRefs.current[part.clientId] = el
                                else delete splitPartRemoveRefs.current[part.clientId]
                              }}
                              type="button"
                              className={styles.ctrlBtn}
                              disabled={readOnly || commandSubmitting || splitParts.length <= 1}
                              aria-label={`移除拆分条目 #${partNum}`}
                              onClick={() => handleRemoveSplitPart(index)}
                            >
                              移除条目
                            </button>
                          </div>

                          <div className={styles.fieldGrid}>
                            <div className={styles.fieldGroup}>
                              <label htmlFor={kindId} className={styles.fieldLabel}>
                                记录类型（条目 #{partNum}）
                              </label>
                              <select
                                ref={(el) => {
                                  if (el) splitPartKindRefs.current[part.clientId] = el
                                  else delete splitPartKindRefs.current[part.clientId]
                                }}
                                id={kindId}
                                className={styles.selectInput}
                                value={part.kind}
                                disabled={readOnly || commandSubmitting}
                                onChange={(e) =>
                                  handleSplitPartKindChange(index, e.target.value as RecordKind)
                                }
                              >
                                {RECORD_KIND_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            </div>

                            <div className={styles.fieldGroup}>
                              <label htmlFor={execId} className={styles.fieldLabel}>
                                执行状态（条目 #{partNum}）
                              </label>
                              <select
                                id={execId}
                                className={styles.selectInput}
                                value={executable ? part.execution : 'draft'}
                                disabled={readOnly || commandSubmitting || !executable}
                                aria-invalid={
                                  invalidFields.has(`part-${index}-execution`) ? 'true' : 'false'
                                }
                                onChange={(e) =>
                                  handleSplitPartExecutionChange(index, e.target.value as Execution)
                                }
                              >
                                {EXECUTION_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                              {!executable && (
                                <p className={styles.fieldHint}>
                                  「{formatRecordKind(part.kind)}」固定为草稿，不计入运行次数。
                                </p>
                              )}
                            </div>
                          </div>

                          {needsConfirm && (
                            <label
                              htmlFor={confirmId}
                              className={`${styles.checkboxRow} ${styles.checkboxRowConfirm}`}
                            >
                              <input
                                id={confirmId}
                                type="checkbox"
                                className={styles.checkboxInput}
                                checked={part.confirmExecution}
                                disabled={readOnly || commandSubmitting}
                                aria-invalid={
                                  invalidFields.has(`part-${index}-confirmExecution`)
                                    ? 'true'
                                    : 'false'
                                }
                                onChange={(e) =>
                                  updateSplitPart(index, (prev) => ({
                                    ...prev,
                                    confirmExecution: e.target.checked,
                                  }))
                                }
                              />
                              <span className={styles.checkboxBody}>
                                <span className={styles.checkboxTitle}>
                                  确认条目 #{partNum} 已实际执行（计入运行次数）
                                </span>
                                <span className={styles.checkboxMeta}>
                                  状态为「{formatExecution(part.execution)}」时必须明确勾选确认。
                                </span>
                              </span>
                            </label>
                          )}

                          <div className={styles.fieldGroup}>
                            <label htmlFor={topicId} className={styles.fieldLabel}>
                              主题分类标签（条目 #{partNum}，仅展示用）
                            </label>
                            <input
                              id={topicId}
                              type="text"
                              className={styles.textInput}
                              value={part.topicTag}
                              readOnly={readOnly}
                              disabled={commandSubmitting}
                              placeholder="例如：课题 A - 催化剂筛选（不会写入封闭协议字段）"
                              onChange={(e) =>
                                updateSplitPart(index, (prev) => ({
                                  ...prev,
                                  topicTag: e.target.value,
                                }))
                              }
                            />
                          </div>

                          <div className={styles.fieldGroup}>
                            <label htmlFor={bodyId} className={styles.fieldLabel}>
                              正文内容（条目 #{partNum}，必填）
                            </label>
                            <textarea
                              ref={(el) => {
                                if (el) splitPartBodyRefs.current[part.clientId] = el
                                else delete splitPartBodyRefs.current[part.clientId]
                              }}
                              id={bodyId}
                              className={styles.textareaInput}
                              value={part.body}
                              readOnly={readOnly}
                              disabled={commandSubmitting}
                              aria-invalid={
                                invalidFields.has(`part-${index}-body`) ? 'true' : 'false'
                              }
                              placeholder="记录该条目的独立正文内容"
                              onChange={(e) =>
                                updateSplitPart(index, (prev) => ({
                                  ...prev,
                                  body: e.target.value,
                                }))
                              }
                            />
                          </div>

                          <div className={styles.fieldGrid}>
                            <div className={styles.fieldGroup}>
                              <label htmlFor={precId} className={styles.fieldLabel}>
                                发生时间精度（条目 #{partNum}）
                              </label>
                              <select
                                id={precId}
                                className={styles.selectInput}
                                value={part.occurredPrecision}
                                disabled={readOnly || commandSubmitting}
                                onChange={(e) =>
                                  handleSplitPartPrecisionChange(
                                    index,
                                    e.target.value as OccurredPrecision,
                                  )
                                }
                              >
                                {OCCURRED_PRECISION_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            </div>

                            {part.occurredPrecision !== 'unknown' && (
                              <div className={styles.fieldGroup}>
                                <label htmlFor={dateId} className={styles.fieldLabel}>
                                  发生日期 YYYY-MM-DD（条目 #{partNum}）
                                </label>
                                <input
                                  id={dateId}
                                  type="text"
                                  inputMode="numeric"
                                  className={styles.textInput}
                                  value={part.occurredDate}
                                  readOnly={readOnly}
                                  disabled={commandSubmitting}
                                  placeholder="2026-04-14"
                                  aria-invalid={
                                    invalidFields.has(`part-${index}-occurred`) ? 'true' : 'false'
                                  }
                                  onChange={(e) =>
                                    updateSplitPart(index, (prev) => ({
                                      ...prev,
                                      occurredDate: e.target.value,
                                    }))
                                  }
                                />
                              </div>
                            )}

                            {(part.occurredPrecision === 'minute' ||
                              part.occurredPrecision === 'second') && (
                              <div className={styles.fieldGroup}>
                                <label htmlFor={timeId} className={styles.fieldLabel}>
                                  发生时间（条目 #{partNum}）
                                </label>
                                <input
                                  id={timeId}
                                  type="text"
                                  inputMode="numeric"
                                  className={styles.textInput}
                                  value={part.occurredTime}
                                  readOnly={readOnly}
                                  disabled={commandSubmitting}
                                  placeholder={
                                    part.occurredPrecision === 'second' ? '09:30:00' : '09:30'
                                  }
                                  aria-invalid={
                                    invalidFields.has(`part-${index}-occurred`) ? 'true' : 'false'
                                  }
                                  onChange={(e) =>
                                    updateSplitPart(index, (prev) => ({
                                      ...prev,
                                      occurredTime: e.target.value,
                                    }))
                                  }
                                />
                              </div>
                            )}

                            {part.occurredPrecision !== 'unknown' && (
                              <div className={styles.fieldGroup}>
                                <label htmlFor={zoneId} className={styles.fieldLabel}>
                                  时区（条目 #{partNum}，选填）
                                </label>
                                <input
                                  id={zoneId}
                                  type="text"
                                  className={styles.textInput}
                                  value={part.occurredZone}
                                  readOnly={readOnly}
                                  disabled={commandSubmitting}
                                  placeholder="Asia/Shanghai"
                                  onChange={(e) =>
                                    updateSplitPart(index, (prev) => ({
                                      ...prev,
                                      occurredZone: e.target.value,
                                    }))
                                  }
                                />
                              </div>
                            )}
                          </div>

                          {stalePartSegmentIds.length > 0 && (
                            <div
                              role="alert"
                              className={`${styles.banner} ${styles.bannerDanger}`}
                              data-testid={`split-part-${index}-stale-segment-alert`}
                            >
                              <p className={styles.bannerTitle}>
                                所选原件片段已不存在（条目 #{partNum}）
                              </p>
                              <p className={styles.bannerText}>
                                已选中的 {stalePartSegmentIds.length}{' '}
                                个原件片段在最新原件中已不存在，不会自动降级为整份原件引用；已保留正文内容，请清除失效片段后重新选择有效片段。
                              </p>
                              <div className={styles.bannerActions}>
                                <button
                                  type="button"
                                  className={styles.ctrlBtn}
                                  disabled={readOnly || commandSubmitting}
                                  aria-label={`清除失效片段（条目 #${partNum}）`}
                                  onClick={() =>
                                    handleClearStaleSplitPartSegments(index, part.clientId)
                                  }
                                >
                                  清除失效片段
                                </button>
                              </div>
                            </div>
                          )}

                          {effectiveSegments.items.length > 0 && (
                            <fieldset className={styles.fieldset}>
                              <legend className={styles.fieldsetLegend}>
                                关联原件片段（条目 #{partNum}，未勾选则默认关联整份原件）
                              </legend>
                              <div className={styles.checkboxList}>
                                {effectiveSegments.items.map((seg) => {
                                  const segCheckId = `${idPrefix}-part-${part.clientId}-seg-${seg.id}`
                                  const checked = part.segmentIds.includes(seg.id)
                                  return (
                                    <label key={seg.id} htmlFor={segCheckId} className={styles.checkboxRow}>
                                      <input
                                        id={segCheckId}
                                        type="checkbox"
                                        className={styles.checkboxInput}
                                        checked={checked}
                                        disabled={readOnly || commandSubmitting}
                                        onChange={() => handleToggleSplitPartSegment(index, seg.id)}
                                      />
                                      <span className={styles.checkboxBody}>
                                        <span className={styles.checkboxTitle}>
                                          {seg.label}（{formatSegmentStatus(seg.effectiveStatus)}）
                                        </span>
                                        <span className={styles.checkboxMeta}>
                                          {formatLocator(seg.locator)} · {seg.excerpt}
                                        </span>
                                      </span>
                                    </label>
                                  )
                                })}
                              </div>
                            </fieldset>
                          )}
                        </li>
                      )
                    })}
                  </ol>

                  <div className={styles.fieldGroup}>
                    <label htmlFor={splitReasonId} className={styles.fieldLabel}>
                      拆分说明（选填）
                    </label>
                    <input
                      id={splitReasonId}
                      type="text"
                      className={styles.textInput}
                      value={splitReason}
                      readOnly={readOnly}
                      disabled={commandSubmitting}
                      aria-invalid={invalidFields.has('splitReason') ? 'true' : 'false'}
                      placeholder="例如：将同一张纸页按两个主题拆分为独立实验、预约与讨论"
                      onChange={(e) => setSplitReason(e.target.value)}
                    />
                  </div>

                  <div className={styles.submitRow}>
                    <button
                      ref={addSplitPartBtnRef}
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={readOnly || commandSubmitting}
                      onClick={handleAddSplitPart}
                    >
                      添加拆分条目
                    </button>
                    <div className={styles.submitActions}>
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        disabled={!canPersistCommands || commandSubmitting}
                        onClick={() => void handleSubmitSplit()}
                      >
                        {commandSubmitting ? '正在提交拆分…' : '执行拆分'}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* MODE 2: MERGE */}
              <div
                role="tabpanel"
                aria-labelledby={`${idPrefix}-mode-tab-merge`}
                hidden={mode !== 'merge'}
              >
                <div className={styles.panelContent}>
                  <div className={`${styles.banner} ${styles.bannerInfo}`}>
                    <p className={styles.bannerTitle}>逻辑合并保留历史与独立运行次数</p>
                    <p className={styles.bannerText}>
                      合并操作仅建立逻辑分组，不会覆盖或删除参与记录的独立修订历史、已有引用与独立运行次数。请至少选择 2 条记录并确认首条为「主记录」。
                    </p>
                  </div>

                  <fieldset className={styles.fieldset}>
                    <legend className={styles.fieldsetLegend}>
                      选择参与合并的目标记录（至少 2 条）
                    </legend>
                    <div className={styles.checkboxList}>
                      {targetRecords.map((rec) => {
                        const checkId = `${idPrefix}-merge-target-${rec.id}`
                        const checked = mergeTargetIds.includes(rec.id)
                        return (
                          <label key={rec.id} htmlFor={checkId} className={styles.checkboxRow}>
                            <input
                              id={checkId}
                              type="checkbox"
                              className={styles.checkboxInput}
                              checked={checked}
                              disabled={readOnly || commandSubmitting}
                              onChange={() =>
                                setMergeTargetIds((prev) =>
                                  toggleIdInList(
                                    prev.filter((id) => targetById.has(id)),
                                    rec.id,
                                  ),
                                )
                              }
                            />
                            <span className={styles.checkboxBody}>
                              <span className={styles.checkboxTitle}>
                                {rec.code} · {rec.title}
                              </span>
                              <span className={styles.checkboxMeta}>
                                {formatRecordKind(rec.kind)} · {formatExecution(rec.execution)} · v
                                {rec.version}
                                {rec.topicLabel ? ` · 主题：${rec.topicLabel}` : ''}
                              </span>
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  </fieldset>

                  {selectedMergeTargets.length > 0 && (
                    <div className={styles.fieldGroup}>
                      <p className={styles.fieldLabel}>
                        已选合并顺序（第 1 条将作为「主记录」）
                      </p>
                      <ol
                        className={styles.selectedOrderList}
                        role="list"
                        data-testid="merge-ordered-targets"
                      >
                        {selectedMergeTargets.map((rec, index) => {
                          const isPrimary = index === 0
                          return (
                            <li
                              key={rec.id}
                              className={`${styles.orderItem} ${isPrimary ? styles.orderItemPrimary : ''}`}
                              data-primary-target={isPrimary ? 'true' : 'false'}
                            >
                              <div className={styles.orderItemInfo}>
                                {isPrimary && (
                                  <span className={`${styles.badge} ${styles.badgePrimary}`}>
                                    主记录
                                  </span>
                                )}
                                <span className={`${styles.badge} ${styles.badgeCode}`}>
                                  {rec.code}
                                </span>
                                <span>{rec.title}</span>
                                <span className={styles.badge}>v{rec.version}</span>
                              </div>
                              <div className={styles.orderItemControls}>
                                <button
                                  ref={(el) => {
                                    const entry =
                                      mergeRowBtnRefs.current[rec.id] ??
                                      (mergeRowBtnRefs.current[rec.id] = {})
                                    if (el) entry.makePrimary = el
                                    else delete entry.makePrimary
                                  }}
                                  type="button"
                                  className={styles.ctrlBtn}
                                  disabled={readOnly || commandSubmitting || isPrimary}
                                  aria-label={`设为主记录：${rec.code}`}
                                  onClick={() => handleReorderMergeTarget(rec.id, 'makePrimary')}
                                >
                                  设为主记录
                                </button>
                                <button
                                  ref={(el) => {
                                    const entry =
                                      mergeRowBtnRefs.current[rec.id] ??
                                      (mergeRowBtnRefs.current[rec.id] = {})
                                    if (el) entry.moveUp = el
                                    else delete entry.moveUp
                                  }}
                                  type="button"
                                  className={styles.ctrlBtn}
                                  disabled={readOnly || commandSubmitting || index === 0}
                                  aria-label={`上移：${rec.code}`}
                                  onClick={() => handleReorderMergeTarget(rec.id, 'moveUp')}
                                >
                                  上移
                                </button>
                                <button
                                  ref={(el) => {
                                    const entry =
                                      mergeRowBtnRefs.current[rec.id] ??
                                      (mergeRowBtnRefs.current[rec.id] = {})
                                    if (el) entry.moveDown = el
                                    else delete entry.moveDown
                                  }}
                                  type="button"
                                  className={styles.ctrlBtn}
                                  disabled={
                                    readOnly ||
                                    commandSubmitting ||
                                    index === selectedMergeTargets.length - 1
                                  }
                                  aria-label={`下移：${rec.code}`}
                                  onClick={() => handleReorderMergeTarget(rec.id, 'moveDown')}
                                >
                                  下移
                                </button>
                              </div>
                            </li>
                          )
                        })}
                      </ol>
                    </div>
                  )}

                  <div className={styles.fieldGroup}>
                    <label htmlFor={mergeReasonId} className={styles.fieldLabel}>
                      合并原因（必填）
                    </label>
                    <textarea
                      ref={mergeReasonRef}
                      id={mergeReasonId}
                      className={styles.textareaInput}
                      value={mergeReason}
                      readOnly={readOnly}
                      disabled={commandSubmitting}
                      aria-invalid={invalidFields.has('mergeReason') ? 'true' : 'false'}
                      placeholder="说明为何将这些记录合并到同一逻辑分组"
                      onChange={(e) => setMergeReason(e.target.value)}
                    />
                  </div>

                  <div className={styles.submitRow}>
                    <span className={styles.sectionHint}>
                      已选择 {selectedMergeTargets.length} 条记录
                    </span>
                    <div className={styles.submitActions}>
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        disabled={!canPersistCommands || commandSubmitting}
                        onClick={() => void handleSubmitMerge()}
                      >
                        {commandSubmitting ? '正在提交合并…' : '执行合并'}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* MODE 3: REFERENCE */}
              <div
                role="tabpanel"
                aria-labelledby={`${idPrefix}-mode-tab-reference`}
                hidden={mode !== 'reference'}
              >
                <div className={styles.panelContent}>
                  <p className={styles.sectionHint}>
                    将当前原件或所选余段同时关联至多条记录；仅建立引用关系，不复制原件文件字节。
                  </p>

                  <fieldset className={styles.fieldset}>
                    <legend className={styles.fieldsetLegend}>
                      选择要关联引用的目标记录（至少 1 条）
                    </legend>
                    <div className={styles.checkboxList}>
                      {targetRecords.map((rec) => {
                        const checkId = `${idPrefix}-ref-target-${rec.id}`
                        const checked = refTargetIds.includes(rec.id)
                        return (
                          <label key={rec.id} htmlFor={checkId} className={styles.checkboxRow}>
                            <input
                              id={checkId}
                              type="checkbox"
                              className={styles.checkboxInput}
                              checked={checked}
                              disabled={readOnly || commandSubmitting}
                              onChange={() =>
                                setRefTargetIds((prev) => toggleIdInList(prev, rec.id))
                              }
                            />
                            <span className={styles.checkboxBody}>
                              <span className={styles.checkboxTitle}>
                                {rec.code} · {rec.title}
                              </span>
                              <span className={styles.checkboxMeta}>
                                {formatRecordKind(rec.kind)} · v{rec.version}
                              </span>
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  </fieldset>

                  {staleRefSegmentIds.length > 0 && (
                    <div
                      role="alert"
                      className={`${styles.banner} ${styles.bannerDanger}`}
                      data-testid="ref-stale-segment-alert"
                    >
                      <p className={styles.bannerTitle}>所选原件片段已不存在</p>
                      <p className={styles.bannerText}>
                        已选中的 {staleRefSegmentIds.length}{' '}
                        个原件片段在最新原件中已不存在，不会自动降级为整份原件引用；请清除失效片段并重新选择有效片段后再建立引用。
                      </p>
                      <div className={styles.bannerActions}>
                        <button
                          type="button"
                          className={styles.ctrlBtn}
                          disabled={readOnly || commandSubmitting}
                          aria-label="清除多项引用中的失效片段"
                          onClick={handleClearStaleRefSegments}
                        >
                          清除失效片段
                        </button>
                      </div>
                    </div>
                  )}

                  {effectiveSegments.items.length > 0 && (
                    <fieldset className={styles.fieldset}>
                      <legend className={styles.fieldsetLegend}>
                        限定引用原件片段（选填，不勾选则引用整份原件）
                      </legend>
                      <div className={styles.checkboxList}>
                        {effectiveSegments.items.map((seg) => {
                          const checkId = `${idPrefix}-ref-seg-${seg.id}`
                          const checked = refSegmentIds.includes(seg.id)
                          return (
                            <label key={seg.id} htmlFor={checkId} className={styles.checkboxRow}>
                              <input
                                id={checkId}
                                type="checkbox"
                                className={styles.checkboxInput}
                                checked={checked}
                                disabled={readOnly || commandSubmitting}
                                onChange={() =>
                                  setRefSegmentIds((prev) => toggleIdInList(prev, seg.id))
                                }
                              />
                              <span className={styles.checkboxBody}>
                                <span className={styles.checkboxTitle}>{seg.label}</span>
                                <span className={styles.checkboxMeta}>
                                  {formatLocator(seg.locator)} · {seg.excerpt}
                                </span>
                              </span>
                            </label>
                          )
                        })}
                      </div>
                    </fieldset>
                  )}

                  <div className={styles.fieldGroup}>
                    <label htmlFor={refReasonId} className={styles.fieldLabel}>
                      引用说明（选填）
                    </label>
                    <input
                      ref={refReasonRef}
                      id={refReasonId}
                      type="text"
                      className={styles.textInput}
                      value={refReason}
                      readOnly={readOnly}
                      disabled={commandSubmitting}
                      aria-invalid={invalidFields.has('refReason') ? 'true' : 'false'}
                      placeholder="例如：两条对照实验共用同一批次标定原件"
                      onChange={(e) => setRefReason(e.target.value)}
                    />
                  </div>

                  <div className={styles.submitRow}>
                    <span className={styles.sectionHint}>
                      将向 {selectedRefTargets.length} 条记录建立引用
                    </span>
                    <div className={styles.submitActions}>
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        disabled={!canPersistCommands || commandSubmitting}
                        onClick={() => void handleSubmitReference()}
                      >
                        {commandSubmitting ? '正在建立引用…' : '建立多项引用'}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* MODE 4: ARCHIVE */}
              <div
                role="tabpanel"
                aria-labelledby={`${idPrefix}-mode-tab-archive`}
                hidden={mode !== 'archive'}
              >
                <div className={styles.panelContent}>
                  {effectiveSegments.counts.unfiled > 0 && (
                    <div
                      className={`${styles.banner} ${styles.bannerWarning}`}
                      data-testid="archive-unfiled-warning"
                    >
                      <p className={styles.bannerTitle}>存在未处理余段</p>
                      <p className={styles.bannerText}>
                        尚有 {effectiveSegments.counts.unfiled} 个未处理余段，建议先处理或保留为部分整理。
                      </p>
                    </div>
                  )}

                  <fieldset className={styles.fieldset}>
                    <legend className={styles.fieldsetLegend}>选择要归档的目标记录</legend>
                    <div className={styles.checkboxList}>
                      {targetRecords.map((rec) => {
                        const checkId = `${idPrefix}-archive-target-${rec.id}`
                        const checked = archiveTargetIds.includes(rec.id)
                        return (
                          <label key={rec.id} htmlFor={checkId} className={styles.checkboxRow}>
                            <input
                              id={checkId}
                              type="checkbox"
                              className={styles.checkboxInput}
                              checked={checked}
                              disabled={readOnly || commandSubmitting}
                              onChange={() =>
                                setArchiveTargetIds((prev) => toggleIdInList(prev, rec.id))
                              }
                            />
                            <span className={styles.checkboxBody}>
                              <span className={styles.checkboxTitle}>
                                {rec.code} · {rec.title}
                              </span>
                              <span className={styles.checkboxMeta}>
                                {formatRecordKind(rec.kind)} · v{rec.version}
                              </span>
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  </fieldset>

                  <div className={styles.fieldGroup}>
                    <label htmlFor={archiveReasonId} className={styles.fieldLabel}>
                      归档说明（选填）
                    </label>
                    <input
                      id={archiveReasonId}
                      type="text"
                      className={styles.textInput}
                      value={archiveReason}
                      readOnly={readOnly}
                      disabled={commandSubmitting}
                      aria-invalid={invalidFields.has('archiveReason') ? 'true' : 'false'}
                      placeholder="例如：所有片段均已整理完毕，归档待整理来源条目"
                      onChange={(e) => setArchiveReason(e.target.value)}
                    />
                  </div>

                  <div className={styles.submitRow}>
                    <span className={styles.sectionHint}>
                      已选择 {selectedArchiveTargets.length} 条记录
                    </span>
                    <div className={styles.submitActions}>
                      <button
                        type="button"
                        className={styles.dangerBtn}
                        disabled={!canPersistCommands || commandSubmitting}
                        onClick={handleRequestArchiveConfirm}
                      >
                        归档所选记录
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* Revision History & Undo Section */}
            <section className={styles.card} aria-labelledby={`${idPrefix}-revisions-heading`}>
              <div className={styles.cardHeader}>
                <h2
                  ref={revisionsHeadingRef}
                  id={`${idPrefix}-revisions-heading`}
                  tabIndex={-1}
                  className={styles.cardTitle}
                >
                  修订历史与撤销
                </h2>
                <span className={styles.badge}>共 {revisions.length} 条修订</span>
              </div>
              <p className={styles.sectionHint}>
                撤销操作前必须先查看影响范围（目标记录、引用与后续依赖变更），有后续依赖时将走补偿撤销流程。
              </p>

              {revisions.length === 0 ? (
                <p className={styles.sectionHint}>暂无可展示的整理修订记录。</p>
              ) : (
                <ul className={styles.revisionList} role="list">
                  {revisions.map((rev) => (
                    <li key={rev.revisionId} className={styles.revisionItem}>
                      <div className={styles.revisionMeta}>
                        <div className={styles.badgeGroup}>
                          <span className={`${styles.badge} ${styles.badgePrimary}`}>
                            {formatRevisionAction(rev.action)}
                          </span>
                          <span className={styles.badge}>基线 v{rev.baseVersion}</span>
                          {!rev.canUndo && (
                            <span className={`${styles.badge} ${styles.badgeMuted}`}>不可撤销</span>
                          )}
                        </div>
                        <p className={styles.revisionSummary}>{rev.summary}</p>
                        <span className={styles.revisionTime}>{rev.createdAt}</span>
                      </div>
                      {rev.canUndo && (
                        <button
                          ref={(el) => {
                            if (el) undoTriggerBtnRefs.current[rev.revisionId] = el
                            else delete undoTriggerBtnRefs.current[rev.revisionId]
                          }}
                          type="button"
                          className={styles.ctrlBtn}
                          disabled={undoSubmitting}
                          aria-label={`查看撤销影响：${rev.summary}`}
                          onClick={(e) => void handleOpenUndoDialog(rev.revisionId, e)}
                        >
                          查看撤销影响
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </div>

      {/* Archive Confirmation Dialog */}
      <Dialog
        open={archiveConfirmOpen}
        title="确认归档所选记录"
        description="归档将更新所选记录的归类状态为已归档，但不会删除原件或历史修订。"
        initialFocusRef={archiveCancelBtnRef}
        returnFocusTo={archiveDialogTrigger}
        getFallbackFocusTarget={getArchiveFallbackFocusTarget}
        dismissible={!commandSubmitting}
        onClose={handleCloseArchiveDialog}
        footer={
          <div className={styles.dialogFooterActions}>
            <button
              ref={archiveCancelBtnRef}
              type="button"
              className={styles.ctrlBtn}
              disabled={commandSubmitting}
              onClick={handleCloseArchiveDialog}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={!canPersistCommands || commandSubmitting}
              onClick={() => void handleConfirmArchive()}
            >
              {commandSubmitting ? '正在归档…' : '确认归档'}
            </button>
          </div>
        }
      >
        {archiveConfirmOpen && (
          <div className={styles.dialogStack}>
            {submitError !== null && (
              <div className={`${styles.banner} ${styles.bannerError}`} role="alert">
                <p className={styles.bannerTitle}>归档操作未能完成</p>
                <p className={styles.bannerText}>{submitError}</p>
              </div>
            )}
            {effectiveSegments.counts.unfiled > 0 && (
              <div className={`${styles.banner} ${styles.bannerWarning}`} role="alert">
                <p className={styles.bannerTitle}>未处理余段提醒</p>
                <p className={styles.bannerText}>
                  尚有 {effectiveSegments.counts.unfiled} 个未处理余段，建议先处理或保留为部分整理。
                </p>
              </div>
            )}
            <p className={styles.dialogSectionTitle}>
              待归档记录（{selectedArchiveTargets.length} 条）
            </p>
            <ul className={styles.impactList} role="list">
              {selectedArchiveTargets.map((rec) => (
                <li key={rec.id} className={styles.impactItem}>
                  {rec.code} · {rec.title}（v{rec.version}）
                </li>
              ))}
            </ul>
          </div>
        )}
      </Dialog>

      {/* Undo Impact Preview & Compensation Dialog */}
      <Dialog
        open={undoDialogOpen}
        title="撤销影响预览与确认"
        description={
          activeUndoRevision
            ? `修订：${activeUndoRevision.summary}（基线 v${activeUndoRevision.baseVersion}）`
            : '请核对撤销将影响的目标记录、引用与后续依赖变更。'
        }
        initialFocusRef={undoCancelBtnRef}
        returnFocusTo={undoDialogTrigger}
        getFallbackFocusTarget={getUndoFallbackFocusTarget}
        dismissible={!undoSubmitting}
        onClose={handleCloseUndoDialog}
        footer={
          <div className={styles.dialogFooterActions}>
            <button
              ref={undoCancelBtnRef}
              type="button"
              className={styles.ctrlBtn}
              disabled={undoSubmitting}
              onClick={handleCloseUndoDialog}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={undoConfirmDisabled}
              onClick={() => void handleSubmitUndo()}
            >
              {undoSubmitting ? '正在撤销…' : '确认撤销'}
            </button>
          </div>
        }
      >
        {undoDialogOpen && (
          <div className={styles.dialogStack}>
          {undoImpactLoading && (
            <p className={styles.sectionHint}>正在核对撤销影响范围与后续依赖…</p>
          )}

          {!activeUndoRevision && (
            <div
              role="alert"
              className={`${styles.banner} ${styles.bannerDanger}`}
              data-testid="undo-invalidation-alert"
            >
              <p className={styles.bannerTitle}>修订已不存在，无法执行撤销</p>
              <p className={styles.bannerText}>
                {effectiveUndoInvalidationMessage ??
                  '该修订已从修订历史中移除，原确认状态已失效，无法执行撤销。'}
              </p>
            </div>
          )}

          {activeUndoRevision && !activeUndoRevision.canUndo && (
            <div
              role="alert"
              className={`${styles.banner} ${styles.bannerDanger}`}
              data-testid="undo-invalidation-alert"
            >
              <p className={styles.bannerTitle}>撤销权限已失效</p>
              <p className={styles.bannerText}>
                {effectiveUndoInvalidationMessage ??
                  '该修订的撤销权限已变更（当前不可撤销），原确认状态已失效，无法执行撤销。'}
              </p>
            </div>
          )}

          {canUndoActiveRevision && effectiveUndoInvalidationMessage && (
            <div
              role="alert"
              className={`${styles.banner} ${styles.bannerWarning}`}
              data-testid="undo-invalidation-alert"
            >
              <p className={styles.bannerTitle}>撤销影响已更新，请重新核对</p>
              <p className={styles.bannerText}>{effectiveUndoInvalidationMessage}</p>
            </div>
          )}

          {undoImpactError && (
            <div
              role="alert"
              className={`${styles.banner} ${styles.bannerDanger}`}
              data-testid="undo-impact-error"
            >
              <p className={styles.bannerTitle}>无法加载撤销影响</p>
              <p className={styles.bannerText}>{undoImpactError}</p>
            </div>
          )}

          {!undoImpactLoading && !undoImpactError && !activeUndoImpact && (
            <div className={`${styles.banner} ${styles.bannerWarning}`}>
              <p className={styles.bannerTitle}>暂无撤销影响预览</p>
              <p className={styles.bannerText}>
                {onRequestUndoImpact
                  ? '尚未收到服务端返回的影响预览，请稍后重试。'
                  : '未接入撤销影响查询接口，当前无法预览或执行撤销。'}
              </p>
            </div>
          )}

          {activeUndoImpact && (
            <>
              {/* Blocked Alert */}
              {undoBlocked && (
                <div
                  role="alert"
                  className={`${styles.banner} ${styles.bannerDanger}`}
                  data-testid="undo-blocked-alert"
                >
                  <p className={styles.bannerTitle}>存在阻塞条件，禁止直接撤销</p>
                  <ul className={styles.issueList}>
                    {activeUndoImpact.blocked.map((reason, idx) => (
                      <li key={`block-${idx}`}>{formatUndoBlockReason(reason)}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Invalid Digest Alert */}
              {!undoPreviewDigestValid && (
                <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
                  <p className={styles.bannerTitle}>撤销影响摘要无效</p>
                  <p className={styles.bannerText}>
                    影响预览校验摘要格式不正确，请重新获取最新影响范围后再操作。
                  </p>
                </div>
              )}

              {/* Targets */}
              <div>
                <p className={styles.dialogSectionTitle}>
                  影响目标记录（{activeUndoImpact.targets.length} 条）
                </p>
                <ul className={styles.impactList} role="list">
                  {activeUndoImpact.targets.map((target) => {
                    const matched = targetById.get(target.id)
                    const label =
                      target.label ??
                      (matched ? `${matched.code} · ${matched.title}` : target.id)
                    return (
                      <li key={target.id} className={styles.impactItem}>
                        {label}（基线 v{target.baseVersion}）
                      </li>
                    )
                  })}
                </ul>
              </div>

              {/* References */}
              <div>
                <p className={styles.dialogSectionTitle}>
                  关联引用记录（{activeUndoImpact.references.length} 项）
                </p>
                {activeUndoImpact.references.length === 0 ? (
                  <p className={styles.sectionHint}>无外部引用依赖。</p>
                ) : (
                  <ul className={styles.impactList} role="list">
                    {activeUndoImpact.references.map((refId, idx) => (
                      <li key={`${refId}-${idx}`} className={styles.impactItem}>
                        {targetById.get(refId)?.code ?? refId}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Later Dependent Changes */}
              <div>
                <p className={styles.dialogSectionTitle}>
                  后续依赖变更（{activeUndoImpact.later.length} 项）
                </p>
                {activeUndoImpact.later.length === 0 ? (
                  <p className={styles.sectionHint}>无后续依赖变更。</p>
                ) : (
                  <ul className={styles.impactList} role="list">
                    {activeUndoImpact.later.map((laterId, idx) => (
                      <li key={`${laterId}-${idx}`} className={styles.impactItem}>
                        {targetById.get(laterId)?.code ?? laterId}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Compensation Confirmation */}
              {!undoBlocked && activeUndoImpact.compensationRequired && (
                <div className={styles.dialogStack}>
                  <div className={`${styles.banner} ${styles.bannerWarning}`}>
                    <p className={styles.bannerTitle}>需要执行补偿撤销</p>
                    <p className={styles.bannerText}>
                      检测到后续依赖或关联引用，本次操作将以补偿修订记录，历史痕迹均完整保留。
                    </p>
                  </div>
                  <label
                    htmlFor={undoCompId}
                    className={`${styles.checkboxRow} ${styles.checkboxRowConfirm}`}
                  >
                    <input
                      id={undoCompId}
                      type="checkbox"
                      className={styles.checkboxInput}
                      checked={effectiveUndoConfirmCompensation}
                      disabled={!canPersistUndo || !canUndoActiveRevision || undoSubmitting}
                      onChange={(e) => {
                        setUndoConfirmCompensation(e.target.checked)
                        if (e.target.checked && canUndoActiveRevision) {
                          setUndoInvalidationMessage(null)
                        }
                      }}
                    />
                    <span className={styles.checkboxBody}>
                      <span className={styles.checkboxTitle}>
                        我已核对后续影响，确认执行补偿撤销
                      </span>
                    </span>
                  </label>
                </div>
              )}

              {/* Explicit re-review acknowledgement when non-compensation impact mutated mid-review */}
              {!undoBlocked &&
                canUndoActiveRevision &&
                undoRequiresReReviewAck &&
                !activeUndoImpact.compensationRequired && (
                  <label
                    htmlFor={undoReReviewId}
                    className={`${styles.checkboxRow} ${styles.checkboxRowConfirm}`}
                  >
                    <input
                      id={undoReReviewId}
                      type="checkbox"
                      className={styles.checkboxInput}
                      checked={false}
                      disabled={!canPersistUndo || !canUndoActiveRevision || undoSubmitting}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setUndoInvalidationMessage(null)
                        }
                      }}
                    />
                    <span className={styles.checkboxBody}>
                      <span className={styles.checkboxTitle}>我已重新核对最新撤销影响</span>
                    </span>
                  </label>
                )}

              {/* Persistence notice if onConfirmUndo omitted */}
              {!readOnly && !onConfirmUndo && (
                <div className={`${styles.banner} ${styles.bannerWarning}`}>
                  <p className={styles.bannerTitle}>未接入持久化撤销接口</p>
                  <p className={styles.bannerText}>
                    当前仅支持查看撤销影响范围，确认撤销按钮已禁用。
                  </p>
                </div>
              )}

              {/* Undo Reason Input */}
              {!undoBlocked && (
                <div className={styles.fieldGroup}>
                  <label htmlFor={undoReasonId} className={styles.fieldLabel}>
                    撤销原因（必填）
                  </label>
                  <textarea
                    id={undoReasonId}
                    className={styles.textareaInput}
                    value={undoReason}
                    readOnly={readOnly}
                    disabled={!canPersistUndo || !canUndoActiveRevision || undoSubmitting}
                    aria-invalid={undoInvalidFields.has('undoReason') ? 'true' : 'false'}
                    placeholder="请说明执行此次撤销或补偿的原因"
                    onChange={(e) => setUndoReason(e.target.value)}
                  />
                </div>
              )}

              {/* Undo Validation & Submit Error Alerts */}
              {undoValidationIssues.length > 0 && (
                <div
                  role="alert"
                  className={`${styles.banner} ${styles.bannerDanger}`}
                  data-testid="undo-validation-alert"
                >
                  <p className={styles.bannerTitle}>请完善撤销信息</p>
                  <ul className={styles.issueList}>
                    {undoValidationIssues.map((issue, idx) => (
                      <li key={`${issue.field}-${idx}`}>{issue.message}</li>
                    ))}
                  </ul>
                </div>
              )}

              {undoSubmitError && (
                <div
                  role="alert"
                  className={`${styles.banner} ${styles.bannerDanger}`}
                  data-testid="undo-submit-error"
                >
                  <p className={styles.bannerTitle}>撤销提交失败</p>
                  <p className={styles.bannerText}>{undoSubmitError}</p>
                </div>
              )}
            </>
          )}
          </div>
        )}
      </Dialog>
    </section>
  )
}
