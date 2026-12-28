import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import {
  ConflictDiffIcon,
  Dialog,
  FailedAlertIcon,
  SaveStatus,
  SyncedCheckIcon,
} from '../../ui/index.ts'
import {
  EVENT_KIND_OPTIONS,
  EXECUTION_OPTIONS,
  FILING_OPTIONS,
  OCCURRED_PRECISION_OPTIONS,
  SECTION_KEYS,
  SECTION_META,
  UNKNOWN_DATE_LABEL,
  areRecordDraftsEqual,
  buildAppendEventPatch,
  buildCreateRecordFromDraft,
  buildDefaultMergeChoices,
  buildMergedDraft,
  buildRecordIdentity,
  buildRecordPatch,
  buildRecordSignature,
  buildRestorePayload,
  buildVersionConflictSignature,
  createEmptyEventDraft,
  createRecordDraft,
  dedupeSourceRefs,
  extractVersionConflictFromError,
  findForbiddenUnicode,
  formatEventKind,
  formatLocator,
  formatOccurred,
  formatRecordKind,
  formatSectionLabel,
  formatSourceKind,
  getAllowedNextExecutions,
  getInitialExpandedSections,
  inspectVersionConflict,
  isRecordDetailLike,
  isRecordDraftDirty,
  isRunnableKind,
  isTerminalExecution,
  mapDetailError,
  moveVisibleSection,
  needsExecutionConfirmation,
  sourceRefKey,
  validateAuditReason,
  validateMutationResult,
  computeThreeWayDiff,
} from './detail-state.ts'
import type {
  AppendEventDraft,
  DetailRevisionSummary,
  DetailSourceSummary,
  DetailValidationIssue,
  DomainClaimDispute,
  DomainClaimDisputeResolution,
  Execution,
  FilingState,
  MergeSide,
  Occurred,
  PatchRecord,
  RecordDetail,
  RecordDetailDraft,
  RecordDetailViewProps,
  RecordEventKind,
  RecordSectionKey,
  SourceRef,
  VersionConflictSnapshot,
  VersionConflictState,
} from './types.ts'
import styles from './detail.module.css'

type PendingFocusIntent =
  | { kind: 'section-up'; key: RecordSectionKey }
  | { kind: 'section-down'; key: RecordSectionKey }
  | { kind: 'section-textarea'; key: RecordSectionKey }
  | { kind: 'section-chip'; key: RecordSectionKey }
  | { kind: 'body' }
  | { kind: 'confirm-execution' }
  | { kind: 'occurred-date' }
  | { kind: 'validation-alert' }
  | { kind: 'save-error' }
  | { kind: 'conflict-alert' }
  | { kind: 'event-body' }
  | { kind: 'event-toggle' }
  | { kind: 'restore-reason' }
  | { kind: 'pending-restore' }

type PendingFocusTarget = PendingFocusIntent & { seq: number }

type PendingRemoteState = {
  record: RecordDetail | null
  notice: string
}

type RestoreDialogState = {
  revision: DetailRevisionSummary
  trigger: HTMLButtonElement | null
}

type DisputeEditorState = {
  mode: 'choose_position' | 'manual_value' | 'defer'
  selectedPositionId: string
  manualValue: string
  reason: string
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function applySnapshotToRecord(
  currentRecord: RecordDetail,
  snapshot: VersionConflictSnapshot,
  version: number,
): RecordDetail {
  return {
    ...currentRecord,
    version,
    body: snapshot.body,
    sections: { ...snapshot.sections },
    execution: snapshot.execution,
    occurred: { ...snapshot.occurred },
    ...(snapshot.filing !== undefined ? { filing: snapshot.filing } : {}),
    ...(snapshot.sourceRefs !== undefined ? { sourceRefs: dedupeSourceRefs(snapshot.sourceRefs) } : {}),
    ...(snapshot.relatedIds !== undefined ? { relatedIds: [...snapshot.relatedIds] } : {}),
    ...(snapshot.modifiedAt !== undefined ? { modifiedAt: snapshot.modifiedAt } : {}),
  }
}

function applyPatchReceiptToRecord(
  baseRecord: RecordDetail,
  patch: PatchRecord,
  receipt: { version: number; revisionId: string; runId?: string | undefined },
): RecordDetail {
  const nextSections = patch.changes.sections
    ? { ...baseRecord.sections, ...patch.changes.sections }
    : baseRecord.sections
  return {
    ...baseRecord,
    version: receipt.version,
    revisionId: receipt.revisionId,
    ...(receipt.runId !== undefined ? { runId: receipt.runId } : {}),
    ...(patch.changes.body !== undefined ? { body: patch.changes.body } : {}),
    ...(patch.changes.execution !== undefined ? { execution: patch.changes.execution } : {}),
    ...(patch.changes.occurred !== undefined ? { occurred: patch.changes.occurred } : {}),
    ...(patch.changes.filing !== undefined ? { filing: patch.changes.filing } : {}),
    sections: nextSections,
  }
}

function findSourceMeta(
  sources: readonly DetailSourceSummary[],
  ref: SourceRef,
): DetailSourceSummary | undefined {
  return (
    sources.find((item) => item.sourceId === ref.sourceId && item.version === ref.version) ??
    sources.find((item) => item.sourceId === ref.sourceId)
  )
}

function formatDisputeStatus(status: DomainClaimDispute['status']): {
  label: string
  className: string
} {
  switch (status) {
    case 'open':
      return {
        label: '未决争议（不参与汇总比较）',
        className: styles.badgeWarning ?? '',
      }
    case 'deferred':
      return {
        label: '稍后核对（双方依据均保留）',
        className: styles.badgeInfo ?? '',
      }
    case 'resolved':
      return {
        label: '已核准（各方原文仍保留）',
        className: styles.badgeSuccess ?? '',
      }
  }
}

export function RecordDetailView({
  record,
  recordKey,
  displayCode,
  title,
  topicLabel,
  sources = [],
  revisions = [],
  disputes = [],
  versionConflict = null,
  saveState,
  offline = false,
  readOnly = false,
  onSaveRecord,
  onSaveAsNewRecord,
  onReloadRecord,
  onResolveVersionConflict,
  onResolveDispute,
  onRestoreRevision,
  onInspectSource,
  onRetrySync,
}: RecordDetailViewProps) {
  const recordIdentity = buildRecordIdentity(recordKey, record.recordId)
  const propConflictSig = buildVersionConflictSignature(versionConflict)

  const [trackedIdentity, setTrackedIdentity] = useState(recordIdentity)
  const [trackedRecordRef, setTrackedRecordRef] = useState<RecordDetail>(record)
  const [trackedRecordSig, setTrackedRecordSig] = useState(() => buildRecordSignature(record))
  const [trackedPropConflictSig, setTrackedPropConflictSig] = useState<string | null>(
    propConflictSig,
  )
  const [staleBlockedPropConflictSig, setStaleBlockedPropConflictSig] = useState<string | null>(
    null,
  )
  const [dismissedPropConflictSig, setDismissedPropConflictSig] = useState<string | null>(null)

  const [scopeEpoch, setScopeEpoch] = useState(1)
  const [maxSeenVersion, setMaxSeenVersion] = useState(() => record.version)
  const [committedRecord, setCommittedRecord] = useState<RecordDetail>(record)
  const [draft, setDraft] = useState<RecordDetailDraft>(() => createRecordDraft(record))
  const [sectionOrder, setSectionOrder] = useState<readonly RecordSectionKey[]>(() => [
    ...SECTION_KEYS,
  ])
  const [expandedSections, setExpandedSections] = useState<readonly RecordSectionKey[]>(() =>
    getInitialExpandedSections(record.sections),
  )
  const [editReason, setEditReason] = useState('')
  const [validationIssues, setValidationIssues] = useState<readonly DetailValidationIssue[]>([])
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveNotice, setSaveNotice] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const [pendingRemote, setPendingRemote] = useState<PendingRemoteState | null>(null)

  const [internalConflict, setInternalConflict] = useState<VersionConflictState | null>(null)
  const [mergeModeOpen, setMergeModeOpen] = useState(false)
  const [mergeChoices, setMergeChoices] = useState<Record<string, MergeSide>>({})
  const [mergePreviewTexts, setMergePreviewTexts] = useState<Record<string, string>>({})
  const [mergeConfirmExecution, setMergeConfirmExecution] = useState(false)
  const [mergeSnapshotLocalDraft, setMergeSnapshotLocalDraft] =
    useState<RecordDetailDraft | null>(null)
  const [conflictBusy, setConflictBusy] = useState(false)
  const [conflictError, setConflictError] = useState<string | null>(null)
  const [conflictNotice, setConflictNotice] = useState<string | null>(null)
  const [reloading, setReloading] = useState(false)

  const [eventComposerOpen, setEventComposerOpen] = useState(false)
  const [eventDraft, setEventDraft] = useState<AppendEventDraft>(() => createEmptyEventDraft())
  const [eventIssues, setEventIssues] = useState<readonly DetailValidationIssue[]>([])
  const [eventError, setEventError] = useState<string | null>(null)
  const [eventNotice, setEventNotice] = useState<string | null>(null)
  const [eventSubmitting, setEventSubmitting] = useState(false)

  const [restoreDialog, setRestoreDialog] = useState<RestoreDialogState | null>(null)
  const [restoreReason, setRestoreReason] = useState('')
  const [confirmDiscardForRestore, setConfirmDiscardForRestore] = useState(false)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [pendingRestoredVersion, setPendingRestoredVersion] = useState<number | null>(null)
  const [pendingRestoreError, setPendingRestoreError] = useState<string | null>(null)

  const [disputeEditors, setDisputeEditors] = useState<Record<string, DisputeEditorState>>({})
  const [disputeErrors, setDisputeErrors] = useState<Record<string, string>>({})
  const [disputeNotice, setDisputeNotice] = useState<string | null>(null)
  const [disputeBusyId, setDisputeBusyId] = useState<string | null>(null)

  const [pendingFocus, setPendingFocus] = useState<PendingFocusTarget | null>(null)
  const [announcement, setAnnouncement] = useState<{ text: string; seq: number }>({
    text: '',
    seq: 0,
  })

  // StrictMode-pure synchronous render-phase identity isolation & monotonic version floor.
  // Zero render-phase ref reads or mutations.
  if (!Object.is(trackedIdentity, recordIdentity)) {
    const nextSig = buildRecordSignature(record)
    const staleConflictSig =
      propConflictSig !== null && propConflictSig === trackedPropConflictSig
        ? propConflictSig
        : null

    setTrackedIdentity(recordIdentity)
    setTrackedRecordRef(record)
    setTrackedRecordSig(nextSig)
    setTrackedPropConflictSig(propConflictSig)
    setStaleBlockedPropConflictSig(staleConflictSig)
    setDismissedPropConflictSig(null)

    setScopeEpoch((prev) => prev + 1)
    setMaxSeenVersion(record.version)
    setCommittedRecord(record)
    setDraft(createRecordDraft(record))
    setSectionOrder([...SECTION_KEYS])
    setExpandedSections(getInitialExpandedSections(record.sections))
    setEditReason('')
    setValidationIssues([])
    setSaveError(null)
    setSaveNotice(null)
    setSaving(false)
    setPendingRemote(null)

    setInternalConflict(null)
    setMergeModeOpen(false)
    setMergeChoices({})
    setMergePreviewTexts({})
    setMergeConfirmExecution(false)
    setMergeSnapshotLocalDraft(null)
    setConflictBusy(false)
    setConflictError(null)
    setConflictNotice(null)
    setReloading(false)

    setEventComposerOpen(false)
    setEventDraft(createEmptyEventDraft())
    setEventIssues([])
    setEventError(null)
    setEventNotice(null)
    setEventSubmitting(false)

    setRestoreDialog(null)
    setRestoreReason('')
    setConfirmDiscardForRestore(false)
    setRestoreError(null)
    setRestoring(false)
    setPendingRestoredVersion(null)
    setPendingRestoreError(null)

    setDisputeEditors({})
    setDisputeErrors({})
    setDisputeNotice(null)
    setDisputeBusyId(null)

    setPendingFocus(null)
    setAnnouncement({ text: '', seq: 0 })
  } else {
    // Key conflict reset strictly on canonical VALUE signature so structuredClone(versionConflict)
    // preserves mergeModeOpen, mergeChoices, and custom mergePreviewTexts.
    if (trackedPropConflictSig !== propConflictSig) {
      setTrackedPropConflictSig(propConflictSig)
      if (
        staleBlockedPropConflictSig !== null &&
        propConflictSig !== staleBlockedPropConflictSig
      ) {
        setStaleBlockedPropConflictSig(null)
      }
      if (dismissedPropConflictSig !== null && propConflictSig !== dismissedPropConflictSig) {
        setDismissedPropConflictSig(null)
      }
      setMergeModeOpen(false)
      setMergeChoices({})
      setMergePreviewTexts({})
      setMergeConfirmExecution(false)
      setMergeSnapshotLocalDraft(null)
      setConflictError(null)
      setConflictNotice(null)
    }

    if (!Object.is(trackedRecordRef, record)) {
      setTrackedRecordRef(record)
      // Monotonic version floor within same recordIdentity: never downgrade to a stale lower version.
      if (record.version >= maxSeenVersion) {
        const nextSig = buildRecordSignature(record)
        if (nextSig !== trackedRecordSig) {
          setTrackedRecordSig(nextSig)
          if (record.version > maxSeenVersion) {
            setMaxSeenVersion((prev) => Math.max(prev, record.version))
          }

          const isDirtyNow = isRecordDraftDirty(committedRecord, draft)
          const matchesIncomingRecord = !isRecordDraftDirty(record, draft)
          const satisfiesPendingRestore =
            pendingRestoredVersion !== null && record.version >= pendingRestoredVersion

          if (record.version > committedRecord.version) {
            if (!isDirtyNow || matchesIncomingRecord || satisfiesPendingRestore) {
              const incomingExpanded = getInitialExpandedSections(record.sections)
              setCommittedRecord(record)
              setDraft(createRecordDraft(record))
              setExpandedSections((prev) => {
                const merged = new Set([...prev, ...incomingExpanded])
                return SECTION_KEYS.filter((k) => merged.has(k))
              })
              setEditReason('')
              setValidationIssues([])
              setSaveError(null)
              setPendingRemote(null)
              if (satisfiesPendingRestore) {
                setPendingRestoredVersion(null)
                setPendingRestoreError(null)
                setSaveNotice(`已载入恢复后的最新版本 v${record.version}。`)
              } else if (matchesIncomingRecord && isDirtyNow) {
                setSaveNotice(`修改已保存（当前版本 v${record.version}）。`)
              }
              if (
                internalConflict !== null &&
                (typeof internalConflict.currentVersion === 'number'
                  ? internalConflict.currentVersion <= record.version
                  : internalConflict.baseVersion < record.version)
              ) {
                setInternalConflict(null)
                setMergeModeOpen(false)
                setMergeChoices({})
                setMergePreviewTexts({})
                setMergeConfirmExecution(false)
                setMergeSnapshotLocalDraft(null)
                setConflictError(null)
                setConflictNotice(null)
              }
            } else {
              // Dirty local edits exist while a non-matching higher server version arrived:
              // NEVER silently overwrite local edits, bump scopeEpoch, or swallow pending conflicts!
              setPendingRemote({
                record,
                notice: `检测到服务器已更新至 v${record.version}，已保留本机未保存修改，您可对比或决定是否载入最新版。`,
              })
            }
          } else {
            // Same version peripheral refresh (e.g. events, sourceRefs, timestamps)
            if (satisfiesPendingRestore) {
              setPendingRestoredVersion(null)
              setPendingRestoreError(null)
            }
            if (!isDirtyNow || satisfiesPendingRestore) {
              const incomingExpanded = getInitialExpandedSections(record.sections)
              setCommittedRecord(record)
              setDraft(createRecordDraft(record))
              setExpandedSections((prev) => {
                const merged = new Set([...prev, ...incomingExpanded])
                return SECTION_KEYS.filter((k) => merged.has(k))
              })
              setPendingRemote((prev) =>
                prev && prev.record !== null && prev.record.version > record.version ? prev : null,
              )
            } else {
              // Preserve ALL dirty editable fields while syncing peripheral read-only metadata.
              setCommittedRecord((prev) => ({
                ...prev,
                revisionId: record.revisionId,
                ...(record.runId !== undefined ? { runId: record.runId } : {}),
                sourceRefs: record.sourceRefs,
                relatedIds: record.relatedIds,
                events: record.events,
                createdAt: record.createdAt,
                modifiedAt: record.modifiedAt,
                mergedInto: record.mergedInto,
                mergedIds: record.mergedIds,
              }))
              setPendingRemote((prev) =>
                prev && prev.record !== null && prev.record.version > record.version
                  ? prev
                  : { record: null, notice: '记录附属信息已刷新，本机未保存修改已完整保留。' },
              )
            }
          }
        }
      }
    }
  }

  const mountedRef = useRef(false)
  const scopeEpochRef = useRef(scopeEpoch)
  const recordIdentityRef = useRef(recordIdentity)
  const maxSeenVersionRef = useRef(maxSeenVersion)
  const committedRecordRef = useRef(committedRecord)
  const draftRef = useRef(draft)
  const pendingRestoredVersionRef = useRef(pendingRestoredVersion)
  const saveOpSeqRef = useRef(0)
  const conflictOpSeqRef = useRef(0)
  const eventOpSeqRef = useRef(0)
  const restoreOpSeqRef = useRef(0)
  const disputeOpSeqRef = useRef(0)
  const reloadOpSeqRef = useRef(0)
  const focusSeqRef = useRef(0)
  const lastHandledFocusSeqRef = useRef(0)

  const headingRef = useRef<HTMLHeadingElement>(null)
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const confirmExecutionRef = useRef<HTMLInputElement>(null)
  const occurredDateRef = useRef<HTMLInputElement>(null)
  const validationAlertRef = useRef<HTMLDivElement>(null)
  const saveErrorRef = useRef<HTMLDivElement>(null)
  const conflictAlertRef = useRef<HTMLDivElement>(null)
  const pendingRestoreBannerRef = useRef<HTMLDivElement>(null)
  const pendingRestoreReloadBtnRef = useRef<HTMLButtonElement>(null)
  const eventBodyRef = useRef<HTMLTextAreaElement>(null)
  const eventToggleBtnRef = useRef<HTMLButtonElement>(null)
  const revisionsSectionRef = useRef<HTMLElement>(null)
  const cancelRestoreBtnRef = useRef<HTMLButtonElement>(null)
  const restoreReasonRef = useRef<HTMLTextAreaElement>(null)

  const sectionUpRefs = useRef<Map<RecordSectionKey, HTMLButtonElement>>(new Map())
  const sectionDownRefs = useRef<Map<RecordSectionKey, HTMLButtonElement>>(new Map())
  const sectionTextareaRefs = useRef<Map<RecordSectionKey, HTMLTextAreaElement>>(new Map())
  const sectionChipRefs = useRef<Map<RecordSectionKey, HTMLButtonElement>>(new Map())

  const idPrefix = useId()
  const headingId = `${idPrefix}-heading`
  const editorHeadingId = `${idPrefix}-editor-heading`
  const bodyId = `${idPrefix}-body`
  const executionId = `${idPrefix}-execution`
  const confirmExecutionId = `${idPrefix}-confirm-exec`
  const filingId = `${idPrefix}-filing`
  const occurredDateId = `${idPrefix}-occ-date`
  const occurredTimeId = `${idPrefix}-occ-time`
  const occurredZoneId = `${idPrefix}-occ-zone`
  const editReasonId = `${idPrefix}-edit-reason`
  const conflictHeadingId = `${idPrefix}-conflict-heading`
  const disputeHeadingId = `${idPrefix}-dispute-heading`
  const sourcesHeadingId = `${idPrefix}-sources-heading`
  const eventsHeadingId = `${idPrefix}-events-heading`
  const revisionsHeadingId = `${idPrefix}-revisions-heading`
  const eventBodyId = `${idPrefix}-event-body`
  const eventDateId = `${idPrefix}-event-date`
  const eventTimeId = `${idPrefix}-event-time`
  const eventZoneId = `${idPrefix}-event-zone`
  const eventReasonId = `${idPrefix}-event-reason`
  const restoreReasonId = `${idPrefix}-restore-reason`
  const restoreDiscardConfirmId = `${idPrefix}-restore-discard-confirm`

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    if (!Object.is(recordIdentityRef.current, recordIdentity)) {
      recordIdentityRef.current = recordIdentity
      maxSeenVersionRef.current = maxSeenVersion
    } else {
      maxSeenVersionRef.current = Math.max(maxSeenVersionRef.current, maxSeenVersion)
    }
  }, [recordIdentity, maxSeenVersion])

  useLayoutEffect(() => {
    committedRecordRef.current = committedRecord
    draftRef.current = draft
    pendingRestoredVersionRef.current = pendingRestoredVersion
  }, [committedRecord, draft, pendingRestoredVersion])

  useLayoutEffect(() => {
    scopeEpochRef.current = scopeEpoch
    saveOpSeqRef.current += 1
    conflictOpSeqRef.current += 1
    eventOpSeqRef.current += 1
    restoreOpSeqRef.current += 1
    disputeOpSeqRef.current += 1
    reloadOpSeqRef.current += 1
  }, [scopeEpoch])

  useLayoutEffect(() => {
    if (!pendingFocus || pendingFocus.seq <= lastHandledFocusSeqRef.current) return
    lastHandledFocusSeqRef.current = pendingFocus.seq

    switch (pendingFocus.kind) {
      case 'section-up': {
        const el = sectionUpRefs.current.get(pendingFocus.key)
        if (el && !el.disabled && el.isConnected) el.focus()
        else sectionTextareaRefs.current.get(pendingFocus.key)?.focus()
        break
      }
      case 'section-down': {
        const el = sectionDownRefs.current.get(pendingFocus.key)
        if (el && !el.disabled && el.isConnected) el.focus()
        else sectionTextareaRefs.current.get(pendingFocus.key)?.focus()
        break
      }
      case 'section-textarea':
        sectionTextareaRefs.current.get(pendingFocus.key)?.focus()
        break
      case 'section-chip':
        sectionChipRefs.current.get(pendingFocus.key)?.focus()
        break
      case 'body':
        if (bodyRef.current && !bodyRef.current.disabled) {
          bodyRef.current.focus()
        } else if (pendingRestoreReloadBtnRef.current && !pendingRestoreReloadBtnRef.current.disabled) {
          pendingRestoreReloadBtnRef.current.focus()
        } else if (pendingRestoreBannerRef.current?.isConnected) {
          pendingRestoreBannerRef.current.focus()
        } else {
          headingRef.current?.focus()
        }
        break
      case 'confirm-execution':
        if (confirmExecutionRef.current && !confirmExecutionRef.current.disabled) {
          confirmExecutionRef.current.focus()
        } else if (conflictAlertRef.current?.isConnected) {
          conflictAlertRef.current.focus()
        } else {
          validationAlertRef.current?.focus()
        }
        break
      case 'occurred-date':
        occurredDateRef.current?.focus()
        break
      case 'validation-alert':
        validationAlertRef.current?.focus()
        break
      case 'save-error':
        saveErrorRef.current?.focus()
        break
      case 'conflict-alert':
        conflictAlertRef.current?.focus()
        break
      case 'event-body':
        eventBodyRef.current?.focus()
        break
      case 'event-toggle': {
        const el = eventToggleBtnRef.current
        if (el && !el.disabled && el.isConnected) el.focus()
        else if (bodyRef.current && !bodyRef.current.disabled) bodyRef.current.focus()
        else headingRef.current?.focus()
        break
      }
      case 'restore-reason':
        restoreReasonRef.current?.focus()
        break
      case 'pending-restore':
        if (pendingRestoreReloadBtnRef.current && !pendingRestoreReloadBtnRef.current.disabled) {
          pendingRestoreReloadBtnRef.current.focus()
        } else if (pendingRestoreBannerRef.current?.isConnected) {
          pendingRestoreBannerRef.current.focus()
        } else {
          headingRef.current?.focus()
        }
        break
    }
  }, [pendingFocus])

  const versionFloor = Math.max(committedRecord.version, maxSeenVersion)
  const isStaleConflictVersion = (conflict: VersionConflictState | null | undefined): boolean => {
    if (!conflict) return false
    if (typeof conflict.currentVersion === 'number' && Number.isSafeInteger(conflict.currentVersion)) {
      return conflict.currentVersion < versionFloor
    }
    return (
      conflict.currentVersion === null &&
      typeof conflict.baseVersion === 'number' &&
      Number.isSafeInteger(conflict.baseVersion) &&
      conflict.baseVersion < committedRecord.version
    )
  }

  const effectiveInternalConflict =
    internalConflict !== null &&
    internalConflict.targetId === committedRecord.recordId &&
    !isStaleConflictVersion(internalConflict)
      ? internalConflict
      : null

  const propConflictActive =
    versionConflict !== null &&
    versionConflict !== undefined &&
    versionConflict.targetId === committedRecord.recordId &&
    propConflictSig !== staleBlockedPropConflictSig &&
    propConflictSig !== dismissedPropConflictSig &&
    !isStaleConflictVersion(versionConflict)
      ? versionConflict
      : null

  const activeConflict = effectiveInternalConflict ?? propConflictActive
  const inspectedConflict = useMemo(
    () => inspectVersionConflict(activeConflict),
    [activeConflict],
  )

  const effectiveConflictBase: VersionConflictSnapshot | null = useMemo(() => {
    if (!inspectedConflict || !inspectedConflict.valid) return null
    if (inspectedConflict.base !== null) return inspectedConflict.base
    if (committedRecord.version === inspectedConflict.baseVersion) {
      return {
        body: committedRecord.body,
        sections: committedRecord.sections,
        execution: committedRecord.execution,
        occurred: committedRecord.occurred,
        filing: committedRecord.filing,
      }
    }
    return null
  }, [inspectedConflict, committedRecord])

  const threeWayDiffs = useMemo(() => {
    if (!inspectedConflict || !inspectedConflict.valid) return []
    return computeThreeWayDiff(effectiveConflictBase, draft, inspectedConflict.current)
  }, [inspectedConflict, effectiveConflictBase, draft])

  const dirty = useMemo(
    () => isRecordDraftDirty(committedRecord, draft),
    [committedRecord, draft],
  )

  const expandedSet = useMemo(() => new Set(expandedSections), [expandedSections])
  const visibleSectionKeys = useMemo(
    () => sectionOrder.filter((key) => expandedSet.has(key)),
    [sectionOrder, expandedSet],
  )
  const collapsedSectionKeys = useMemo(
    () => sectionOrder.filter((key) => !expandedSet.has(key)),
    [sectionOrder, expandedSet],
  )

  const allowedExecutions = useMemo(
    () => getAllowedNextExecutions(committedRecord.kind, committedRecord.execution),
    [committedRecord.kind, committedRecord.execution],
  )

  const showConfirmExecutionCheckbox =
    draft.execution !== committedRecord.execution &&
    needsExecutionConfirmation(committedRecord.kind, committedRecord.execution, draft.execution)

  const mergeNeedsExecutionConfirm = useMemo(() => {
    if (!inspectedConflict || !inspectedConflict.valid || !mergeModeOpen) return false
    const mergedDraft = buildMergedDraft(
      draft,
      inspectedConflict.current,
      threeWayDiffs,
      mergeChoices,
      mergePreviewTexts,
    )
    return (
      mergedDraft.execution !== inspectedConflict.current.execution &&
      needsExecutionConfirmation(
        committedRecord.kind,
        inspectedConflict.current.execution,
        mergedDraft.execution,
      ) &&
      !draft.confirmExecution
    )
  }, [
    inspectedConflict,
    mergeModeOpen,
    draft,
    threeWayDiffs,
    mergeChoices,
    mergePreviewTexts,
    committedRecord.kind,
  ])

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function scheduleFocus(intent: PendingFocusIntent) {
    const seq = ++focusSeqRef.current
    setPendingFocus({ ...intent, seq })
  }

  function bumpMaxSeenVersion(nextVersion: number) {
    maxSeenVersionRef.current = Math.max(maxSeenVersionRef.current, nextVersion)
    setMaxSeenVersion((prev) => Math.max(prev, nextVersion))
  }

  function clearSupersededPendingRemote(nextVersion: number) {
    setPendingRemote((prev) => {
      if (!prev) return null
      if (prev.record === null || nextVersion >= prev.record.version) return null
      return prev
    })
  }

  function isExtractedConflictStale(conflict: VersionConflictState): boolean {
    return (
      typeof conflict.currentVersion === 'number' &&
      Number.isSafeInteger(conflict.currentVersion) &&
      conflict.currentVersion < maxSeenVersionRef.current
    )
  }

  function clearEditFeedback() {
    if (validationIssues.length > 0) setValidationIssues([])
    if (saveError !== null) setSaveError(null)
    if (saveNotice !== null) setSaveNotice(null)
  }

  function routeFocusToFirstIssue(issues: readonly DetailValidationIssue[]) {
    const first = issues[0]
    if (!first) return
    if (first.field === 'body') {
      scheduleFocus({ kind: 'body' })
      return
    }
    if (first.field === 'confirmExecution') {
      scheduleFocus({ kind: 'confirm-execution' })
      return
    }
    if (first.field === 'occurred') {
      if (draft.occurred.precision !== 'unknown') {
        scheduleFocus({ kind: 'occurred-date' })
      } else {
        scheduleFocus({ kind: 'validation-alert' })
      }
      return
    }
    if (first.field.startsWith('section:')) {
      const key = first.field.slice('section:'.length) as RecordSectionKey
      if (!expandedSet.has(key)) {
        setExpandedSections((prev) => [...prev, key])
      }
      scheduleFocus({ kind: 'section-textarea', key })
      return
    }
    scheduleFocus({ kind: 'validation-alert' })
  }

  const editorInputsDisabled = mergeModeOpen || pendingRestoredVersion !== null
  const editorLocked = readOnly || saving || conflictBusy || editorInputsDisabled

  const executionLocked =
    editorLocked ||
    !isRunnableKind(committedRecord.kind) ||
    isTerminalExecution(committedRecord.execution)

  const canSaveMainForm =
    !readOnly &&
    !saving &&
    !conflictBusy &&
    !mergeModeOpen &&
    pendingRestoredVersion === null &&
    Boolean(onSaveRecord) &&
    activeConflict === null &&
    dirty

  function handleExpandSection(key: RecordSectionKey) {
    if (editorLocked) return
    setExpandedSections((prev) => (prev.includes(key) ? prev : [...prev, key]))
    announce(`已展开模块「${formatSectionLabel(key)}」。`)
    scheduleFocus({ kind: 'section-textarea', key })
  }

  function handleCollapseSection(key: RecordSectionKey) {
    if (editorLocked) return
    const nextExpanded = expandedSections.filter((item) => item !== key)
    setExpandedSections(nextExpanded)
    const hasContent = draft.sections[key].length > 0
    announce(
      hasContent
        ? `已收起模块「${formatSectionLabel(key)}」，已填写内容保留，可随时重新展开。`
        : `已收起空白模块「${formatSectionLabel(key)}」。`,
    )
    scheduleFocus({ kind: 'section-chip', key })
  }

  function handleClearSection(key: RecordSectionKey) {
    if (editorLocked) return
    clearEditFeedback()
    setDraft((prev) => ({
      ...prev,
      sections: { ...prev.sections, [key]: '' },
    }))
    announce(`已清空模块「${formatSectionLabel(key)}」的内容。`)
    scheduleFocus({ kind: 'section-textarea', key })
  }

  function handleMoveSection(key: RecordSectionKey, direction: 'up' | 'down') {
    if (editorLocked) return
    const nextOrder = moveVisibleSection(sectionOrder, expandedSections, key, direction)
    const nextVisible = nextOrder.filter((item) => expandedSet.has(item))
    const newIndex = nextVisible.indexOf(key)
    if (newIndex < 0) return

    setSectionOrder(nextOrder)
    announce(
      `已将「${formatSectionLabel(key)}」移至第 ${newIndex + 1} 个显示模块（共 ${nextVisible.length} 个），字段键名保持不变。`,
    )

    if (nextVisible.length <= 1) {
      scheduleFocus({ kind: 'section-textarea', key })
    } else if (direction === 'up' && newIndex === 0) {
      scheduleFocus({ kind: 'section-down', key })
    } else if (direction === 'down' && newIndex === nextVisible.length - 1) {
      scheduleFocus({ kind: 'section-up', key })
    } else {
      scheduleFocus({ kind: direction === 'up' ? 'section-up' : 'section-down', key })
    }
  }

  function handleOccurredPrecisionChange(nextPrecision: Occurred['precision']) {
    if (editorLocked) return
    clearEditFeedback()
    setDraft((prev) => ({
      ...prev,
      occurred: {
        precision: nextPrecision,
        // Never fabricate date or time when changing precision!
        localDate: nextPrecision === 'unknown' ? '' : prev.occurred.localDate,
        localTime:
          nextPrecision === 'unknown' || nextPrecision === 'day' ? '' : prev.occurred.localTime,
        zone: nextPrecision === 'unknown' ? '' : prev.occurred.zone,
      },
    }))
  }

  function handleDiscardLocalEdits() {
    if (editorLocked) return
    setDraft(createRecordDraft(committedRecord))
    setEditReason('')
    setValidationIssues([])
    setSaveError(null)
    setSaveNotice('已恢复为当前已保存版本内容。')
    setPendingRemote(null)
    announce('已放弃未保存修改并恢复当前版本内容。')
    scheduleFocus({ kind: 'body' })
  }

  function handleAdoptPendingRemoteRecord() {
    if (!pendingRemote?.record || saving || conflictBusy) return
    const target = pendingRemote.record
    if (target.version < maxSeenVersionRef.current) {
      setPendingRemote(null)
      scheduleFocus({ kind: 'body' })
      return
    }
    const incomingExpanded = getInitialExpandedSections(target.sections)
    bumpMaxSeenVersion(target.version)
    setCommittedRecord(target)
    setDraft(createRecordDraft(target))
    setExpandedSections((prev) => {
      const merged = new Set([...prev, ...incomingExpanded])
      return SECTION_KEYS.filter((k) => merged.has(k))
    })
    setEditReason('')
    setValidationIssues([])
    setSaveError(null)
    setPendingRemote(null)
    if (pendingRestoredVersion !== null && target.version >= pendingRestoredVersion) {
      setPendingRestoredVersion(null)
      setPendingRestoreError(null)
    }
    if (
      internalConflict !== null &&
      (typeof internalConflict.currentVersion === 'number'
        ? internalConflict.currentVersion <= target.version
        : true)
    ) {
      setInternalConflict(null)
      setMergeModeOpen(false)
      setMergeChoices({})
      setMergePreviewTexts({})
      setMergeConfirmExecution(false)
      setMergeSnapshotLocalDraft(null)
      setConflictError(null)
      setConflictNotice(null)
    }
    if (
      versionConflict !== null &&
      versionConflict !== undefined &&
      versionConflict.targetId === committedRecord.recordId &&
      propConflictSig !== null &&
      (typeof versionConflict.currentVersion === 'number'
        ? versionConflict.currentVersion <= target.version
        : true)
    ) {
      setDismissedPropConflictSig(propConflictSig)
      setMergeModeOpen(false)
      setMergeChoices({})
      setMergePreviewTexts({})
      setMergeConfirmExecution(false)
      setMergeSnapshotLocalDraft(null)
      setConflictError(null)
      setConflictNotice(null)
    }
    setSaveNotice(`已载入服务器最新版本 v${target.version}。`)
    announce(`已载入服务器最新版本 v${target.version}。`)
    scheduleFocus({ kind: 'body' })
  }

  function applyExtractedInternalConflict(nextConflict: VersionConflictState) {
    setInternalConflict(nextConflict)
    setMergeModeOpen(false)
    setMergeChoices({})
    setMergePreviewTexts({})
    setMergeConfirmExecution(false)
    setMergeSnapshotLocalDraft(null)
  }

  async function handleSaveSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      readOnly ||
      saving ||
      !onSaveRecord ||
      activeConflict !== null ||
      mergeModeOpen ||
      pendingRestoredVersion !== null
    ) {
      return
    }

    const built = buildRecordPatch(committedRecord, draft, {
      baseVersion: committedRecord.version,
      reason: editReason,
    })

    if (!built.ok) {
      setValidationIssues(built.issues)
      setSaveNotice(null)
      const firstMessage = built.issues[0]?.message ?? '请先修正表单中的校验问题。'
      announce(firstMessage)
      routeFocusToFirstIssue(built.issues)
      return
    }

    if (built.patch === null) {
      setValidationIssues([])
      setSaveNotice('当前内容与已保存版本一致，无需提交。')
      announce('当前内容未发生变化。')
      return
    }

    setValidationIssues([])
    setSaveError(null)
    setSaveNotice(null)

    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++saveOpSeqRef.current
    const submittedBaseVersion = built.patch.baseVersion
    const expectedVersion = submittedBaseVersion + 1
    setSaving(true)

    try {
      const result = onSaveRecord(built.patch)
      const resolved = isPromiseLike(result) ? await result : result

      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        saveOpSeqRef.current !== opSeq
      ) {
        return
      }

      setSaving(false)
      const liveRecord = committedRecordRef.current
      const validation = validateMutationResult(
        resolved,
        liveRecord.recordId,
        expectedVersion,
        'save',
      )

      if (!validation.ok) {
        setSaveError(validation.message)
        setSaveNotice(null)
        announce(validation.message)
        scheduleFocus({ kind: 'save-error' })
        return
      }

      if (validation.kind === 'detail') {
        if (validation.value.version < maxSeenVersionRef.current) {
          const staleMsg =
            '保存响应版本已落后于最新已知版本，本机未保存修改已保留，请先核对最新记录后再试。'
          setSaveError(staleMsg)
          setSaveNotice(null)
          announce(staleMsg)
          scheduleFocus({ kind: 'save-error' })
          return
        }
        const incomingExpanded = getInitialExpandedSections(validation.value.sections)
        bumpMaxSeenVersion(validation.value.version)
        setCommittedRecord(validation.value)
        setDraft(createRecordDraft(validation.value))
        setExpandedSections((prev) => {
          const merged = new Set([...prev, ...incomingExpanded])
          return SECTION_KEYS.filter((k) => merged.has(k))
        })
        setEditReason('')
        clearSupersededPendingRemote(validation.value.version)
        setSaveNotice(`修改已保存（当前版本 v${validation.value.version}）。`)
        announce(`记录修改已保存，当前版本 v${validation.value.version}。`)
        scheduleFocus({ kind: 'body' })
      } else if (validation.kind === 'receipt') {
        if (validation.value.version < maxSeenVersionRef.current) {
          const staleMsg =
            '保存回执版本已落后于最新已知版本，本机未保存修改已保留，请先核对最新记录后再试。'
          setSaveError(staleMsg)
          setSaveNotice(null)
          announce(staleMsg)
          scheduleFocus({ kind: 'save-error' })
          return
        }
        const updated = applyPatchReceiptToRecord(liveRecord, built.patch, validation.value)
        bumpMaxSeenVersion(validation.value.version)
        setCommittedRecord(updated)
        setDraft(createRecordDraft(updated))
        setEditReason('')
        clearSupersededPendingRemote(validation.value.version)
        setSaveNotice(`修改已保存（当前版本 v${validation.value.version}）。`)
        announce(`记录修改已保存，当前版本 v${validation.value.version}。`)
        scheduleFocus({ kind: 'body' })
      } else {
        if (liveRecord.version > submittedBaseVersion) {
          setSaveNotice(`修改已保存（当前版本 v${liveRecord.version}）。`)
          announce(`记录修改已保存，当前版本 v${liveRecord.version}。`)
        } else {
          setSaveNotice('修改已提交保存，等待最新版本同步。')
          announce('修改已提交保存。')
        }
        scheduleFocus({ kind: 'body' })
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        saveOpSeqRef.current !== opSeq
      ) {
        return
      }
      setSaving(false)

      const extractedConflict = extractVersionConflictFromError(
        error,
        committedRecordRef.current.recordId,
        submittedBaseVersion,
      )
      if (extractedConflict !== null && !isExtractedConflictStale(extractedConflict)) {
        applyExtractedInternalConflict(extractedConflict)
        setConflictError(null)
        setConflictNotice(null)
        announce('检测到版本冲突，所有本机未保存修改已保留，请核对三方差异后选择处理方式。')
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }

      const mapped = mapDetailError(error, 'save')
      setSaveError(mapped.message)
      announce(mapped.message)
      scheduleFocus({ kind: 'save-error' })
    }
  }

  function clearActiveConflictState() {
    setInternalConflict(null)
    if (propConflictActive !== null && propConflictSig !== null) {
      setDismissedPropConflictSig(propConflictSig)
    }
    setMergeModeOpen(false)
    setMergeChoices({})
    setMergePreviewTexts({})
    setMergeConfirmExecution(false)
    setMergeSnapshotLocalDraft(null)
    setConflictError(null)
  }

  async function handleAdoptServerConflict() {
    if (
      readOnly ||
      !inspectedConflict ||
      !inspectedConflict.valid ||
      conflictBusy ||
      pendingRestoredVersion !== null
    ) {
      return
    }
    const { currentVersion, current } = inspectedConflict
    if (currentVersion < maxSeenVersionRef.current) {
      clearActiveConflictState()
      scheduleFocus({ kind: 'body' })
      return
    }
    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++conflictOpSeqRef.current

    setConflictBusy(true)
    setConflictError(null)
    setConflictNotice(null)

    try {
      const maybePromise = onResolveVersionConflict?.({
        strategy: 'adopt_server',
        currentVersion,
      })
      if (isPromiseLike(maybePromise)) {
        await maybePromise
      }
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }

      setConflictBusy(false)
      if (currentVersion < maxSeenVersionRef.current) {
        clearActiveConflictState()
        scheduleFocus({ kind: 'body' })
        return
      }

      const adoptedRecord = applySnapshotToRecord(
        committedRecordRef.current,
        current,
        currentVersion,
      )
      const expandedFromServer = getInitialExpandedSections(adoptedRecord.sections)

      bumpMaxSeenVersion(currentVersion)
      setCommittedRecord(adoptedRecord)
      setDraft(createRecordDraft(adoptedRecord))
      setExpandedSections((prev) => {
        const merged = new Set([...prev, ...expandedFromServer])
        return SECTION_KEYS.filter((k) => merged.has(k))
      })
      setEditReason('')
      setValidationIssues([])
      setSaveError(null)
      clearSupersededPendingRemote(currentVersion)
      clearActiveConflictState()
      setSaveNotice(`已采用服务器最新版（v${currentVersion}）。`)
      announce(`已采用服务器最新版 v${currentVersion}，开放的说法争议保持独立不变。`)
      scheduleFocus({ kind: 'body' })
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }
      setConflictBusy(false)
      const mapped = mapDetailError(error, 'save')
      setConflictError(mapped.message)
      announce(mapped.message)
      scheduleFocus({ kind: 'conflict-alert' })
    }
  }

  async function handleKeepLocalConflict() {
    if (
      readOnly ||
      !inspectedConflict ||
      !inspectedConflict.valid ||
      conflictBusy ||
      !onSaveRecord ||
      pendingRestoredVersion !== null
    ) {
      return
    }
    const { currentVersion, current } = inspectedConflict
    if (currentVersion < maxSeenVersionRef.current) {
      clearActiveConflictState()
      scheduleFocus({ kind: 'body' })
      return
    }

    const built = buildRecordPatch(committedRecord, draft, {
      baseVersion: currentVersion,
      reason: `版本冲突解决：保留本机修改并基于 v${currentVersion} 保存`,
      baselineSnapshot: current,
    })

    if (!built.ok) {
      setConflictError(built.issues[0]?.message ?? '本机修改存在未通过校验的字段，请修正后再保存。')
      announce(built.issues[0]?.message ?? '请修正校验错误。')
      return
    }

    if (built.patch === null) {
      setConflictError('本机修改与服务器最新版内容一致，请点击「采用服务器最新版」。')
      return
    }

    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++conflictOpSeqRef.current
    const expectedVersion = currentVersion + 1
    setConflictBusy(true)
    setConflictError(null)
    setConflictNotice(null)

    try {
      const saveResult = onSaveRecord(built.patch)
      const resolved = isPromiseLike(saveResult) ? await saveResult : saveResult

      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }

      const saveValidation = validateMutationResult(
        resolved,
        committedRecordRef.current.recordId,
        expectedVersion,
        'save',
      )
      if (!saveValidation.ok) {
        setConflictBusy(false)
        setConflictError(saveValidation.message)
        announce(saveValidation.message)
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }
      if (
        saveValidation.kind !== 'void' &&
        saveValidation.value.version < maxSeenVersionRef.current
      ) {
        setConflictBusy(false)
        const staleMsg =
          '保存响应版本已落后于最新已知版本，版本冲突尚未解除，本机修改已保留，请刷新核对后再试。'
        setConflictError(staleMsg)
        announce(staleMsg)
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }

      const notifyResult = onResolveVersionConflict?.({
        strategy: 'keep_local',
        currentVersion,
        patch: built.patch,
      })
      const notifyResolved: unknown = isPromiseLike(notifyResult)
        ? await notifyResult
        : notifyResult

      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }

      const notifyValidation = validateMutationResult(
        notifyResolved,
        committedRecordRef.current.recordId,
        expectedVersion,
        'save',
      )
      if (!notifyValidation.ok) {
        setConflictBusy(false)
        setConflictError(notifyValidation.message)
        announce(notifyValidation.message)
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }
      if (
        notifyValidation.kind !== 'void' &&
        notifyValidation.value.version < maxSeenVersionRef.current
      ) {
        setConflictBusy(false)
        const staleMsg =
          '冲突解决回执版本已落后于最新已知版本，版本冲突尚未解除，本机修改已保留，请刷新核对后再试。'
        setConflictError(staleMsg)
        announce(staleMsg)
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }

      const effectiveValidation =
        saveValidation.kind !== 'void' ? saveValidation : notifyValidation

      setConflictBusy(false)
      clearActiveConflictState()
      setEditReason('')
      setValidationIssues([])
      setSaveError(null)
      const liveRecord = committedRecordRef.current

      if (effectiveValidation.kind === 'detail') {
        const incomingExpanded = getInitialExpandedSections(effectiveValidation.value.sections)
        bumpMaxSeenVersion(effectiveValidation.value.version)
        setCommittedRecord(effectiveValidation.value)
        setDraft(createRecordDraft(effectiveValidation.value))
        setExpandedSections((prev) => {
          const merged = new Set([...prev, ...incomingExpanded])
          return SECTION_KEYS.filter((k) => merged.has(k))
        })
        clearSupersededPendingRemote(effectiveValidation.value.version)
        setSaveNotice(`已保留本机修改并保存至 v${effectiveValidation.value.version}。`)
        announce(`已保留本机修改并保存至 v${effectiveValidation.value.version}。`)
      } else if (effectiveValidation.kind === 'receipt') {
        const baseForApply = applySnapshotToRecord(liveRecord, current, currentVersion)
        const updated = applyPatchReceiptToRecord(baseForApply, built.patch, effectiveValidation.value)
        bumpMaxSeenVersion(effectiveValidation.value.version)
        setCommittedRecord(updated)
        setDraft(createRecordDraft(updated))
        clearSupersededPendingRemote(effectiveValidation.value.version)
        setSaveNotice(`已保留本机修改并保存至 v${effectiveValidation.value.version}。`)
        announce(`已保留本机修改并保存至 v${effectiveValidation.value.version}。`)
      } else {
        if (currentVersion >= maxSeenVersionRef.current) {
          bumpMaxSeenVersion(currentVersion)
          clearSupersededPendingRemote(currentVersion)
        }
        setSaveNotice(`已基于 v${currentVersion} 提交保留本机修改的保存请求。`)
        announce(`已基于 v${currentVersion} 提交保留本机修改的保存请求。`)
      }
      scheduleFocus({ kind: 'body' })
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }
      setConflictBusy(false)
      const nextConflict = extractVersionConflictFromError(
        error,
        committedRecordRef.current.recordId,
        currentVersion,
      )
      if (nextConflict !== null && !isExtractedConflictStale(nextConflict)) {
        applyExtractedInternalConflict(nextConflict)
        setConflictError('服务器版本再次更新，已刷新最新冲突差异并保留您的本机修改。')
        announce('服务器版本再次更新，请重新核对三方差异。')
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }
      const mapped = mapDetailError(error, 'save')
      setConflictError(mapped.message)
      announce(mapped.message)
      scheduleFocus({ kind: 'conflict-alert' })
    }
  }

  function handleToggleMergeMode() {
    if (
      readOnly ||
      conflictBusy ||
      pendingRestoredVersion !== null ||
      !inspectedConflict ||
      !inspectedConflict.valid
    ) {
      return
    }
    if (!mergeModeOpen) {
      const defaults = buildDefaultMergeChoices(threeWayDiffs)
      setMergeChoices(defaults)
      // Store only explicit user manual edits in mergePreviewTexts so live localDraft is never shadowed by stale pre-populated copies.
      setMergePreviewTexts({})
      setMergeSnapshotLocalDraft({
        ...draft,
        sections: { ...draft.sections },
        occurred: { ...draft.occurred },
      })
      setMergeConfirmExecution(draft.confirmExecution)
      setConflictError(null)
      setMergeModeOpen(true)
      announce(
        '已展开逐字段合并工作区，主编辑区已暂时锁定；请为每个差异字段选择保留本机或采用最新。',
      )
    } else {
      setMergeModeOpen(false)
      setMergeSnapshotLocalDraft(null)
    }
  }

  function handleSelectMergeSide(fieldKey: string, side: MergeSide) {
    if (readOnly || conflictBusy) return
    setMergeChoices((prev) => ({ ...prev, [fieldKey]: side }))
    setMergePreviewTexts((prev) => {
      if (!(fieldKey in prev)) return prev
      const next = { ...prev }
      delete next[fieldKey]
      return next
    })
    setConflictError(null)
  }

  async function handleConfirmMergeAndSave() {
    if (
      readOnly ||
      !inspectedConflict ||
      !inspectedConflict.valid ||
      conflictBusy ||
      !onSaveRecord ||
      pendingRestoredVersion !== null
    ) {
      return
    }
    const { currentVersion, current } = inspectedConflict
    if (currentVersion < maxSeenVersionRef.current) {
      clearActiveConflictState()
      scheduleFocus({ kind: 'body' })
      return
    }

    // Defensive check: never let stale preview text silently overwrite a live main draft that drifted after merge mode opened.
    if (mergeSnapshotLocalDraft !== null && !areRecordDraftsEqual(mergeSnapshotLocalDraft, draft)) {
      const freshDiffs = computeThreeWayDiff(effectiveConflictBase, draft, current)
      const freshDefaults = buildDefaultMergeChoices(freshDiffs)
      setMergeChoices(freshDefaults)
      setMergePreviewTexts({})
      setMergeSnapshotLocalDraft({
        ...draft,
        sections: { ...draft.sections },
        occurred: { ...draft.occurred },
      })
      const driftMsg =
        '检测到主编辑区底稿在打开逐字段合并后发生变化，已中止本次提交并刷新合并预览，请重新核对后再确认保存。'
      setConflictError(driftMsg)
      announce(driftMsg)
      scheduleFocus({ kind: 'conflict-alert' })
      return
    }

    const mergedDraft = buildMergedDraft(
      draft,
      current,
      threeWayDiffs,
      mergeChoices,
      mergePreviewTexts,
    )
    if (mergeConfirmExecution) {
      mergedDraft.confirmExecution = true
    }

    const built = buildRecordPatch(committedRecord, mergedDraft, {
      baseVersion: currentVersion,
      reason: `版本冲突解决：逐字段合并后基于 v${currentVersion} 保存`,
      baselineSnapshot: current,
    })

    if (!built.ok) {
      setConflictError(built.issues[0]?.message ?? '合并后的字段未通过校验，请核对后重试。')
      announce(built.issues[0]?.message ?? '合并结果未通过校验。')
      return
    }

    if (built.patch === null) {
      setConflictError('当前合并结果与服务器最新版完全一致，请直接点击「采用服务器最新版」。')
      return
    }

    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++conflictOpSeqRef.current
    const expectedVersion = currentVersion + 1
    setConflictBusy(true)
    setConflictError(null)
    setConflictNotice(null)

    const choicesSnapshot = { ...mergeChoices }

    try {
      const saveResult = onSaveRecord(built.patch)
      const resolved = isPromiseLike(saveResult) ? await saveResult : saveResult

      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }

      const saveValidation = validateMutationResult(
        resolved,
        committedRecordRef.current.recordId,
        expectedVersion,
        'save',
      )
      if (!saveValidation.ok) {
        setConflictBusy(false)
        setConflictError(saveValidation.message)
        announce(saveValidation.message)
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }
      if (
        saveValidation.kind !== 'void' &&
        saveValidation.value.version < maxSeenVersionRef.current
      ) {
        setConflictBusy(false)
        const staleMsg =
          '合并保存响应版本已落后于最新已知版本，版本冲突尚未解除，合并选择已保留，请刷新核对后再试。'
        setConflictError(staleMsg)
        announce(staleMsg)
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }

      const notifyResult = onResolveVersionConflict?.({
        strategy: 'merge_fields',
        currentVersion,
        patch: built.patch,
        choices: choicesSnapshot,
      })
      const notifyResolved: unknown = isPromiseLike(notifyResult)
        ? await notifyResult
        : notifyResult

      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }

      const notifyValidation = validateMutationResult(
        notifyResolved,
        committedRecordRef.current.recordId,
        expectedVersion,
        'save',
      )
      if (!notifyValidation.ok) {
        setConflictBusy(false)
        setConflictError(notifyValidation.message)
        announce(notifyValidation.message)
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }
      if (
        notifyValidation.kind !== 'void' &&
        notifyValidation.value.version < maxSeenVersionRef.current
      ) {
        setConflictBusy(false)
        const staleMsg =
          '冲突解决回执版本已落后于最新已知版本，版本冲突尚未解除，合并选择已保留，请刷新核对后再试。'
        setConflictError(staleMsg)
        announce(staleMsg)
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }

      const effectiveValidation =
        saveValidation.kind !== 'void' ? saveValidation : notifyValidation

      setConflictBusy(false)
      clearActiveConflictState()
      setEditReason('')
      setValidationIssues([])
      setSaveError(null)
      const liveRecord = committedRecordRef.current

      if (effectiveValidation.kind === 'detail') {
        const incomingExpanded = getInitialExpandedSections(effectiveValidation.value.sections)
        bumpMaxSeenVersion(effectiveValidation.value.version)
        setCommittedRecord(effectiveValidation.value)
        setDraft(createRecordDraft(effectiveValidation.value))
        setExpandedSections((prev) => {
          const merged = new Set([...prev, ...incomingExpanded])
          return SECTION_KEYS.filter((k) => merged.has(k))
        })
        clearSupersededPendingRemote(effectiveValidation.value.version)
        setSaveNotice(`已完成逐字段合并并保存至 v${effectiveValidation.value.version}。`)
        announce(`已完成逐字段合并并保存至 v${effectiveValidation.value.version}。`)
      } else if (effectiveValidation.kind === 'receipt') {
        const baseForApply = applySnapshotToRecord(liveRecord, current, currentVersion)
        const updated = applyPatchReceiptToRecord(baseForApply, built.patch, effectiveValidation.value)
        bumpMaxSeenVersion(effectiveValidation.value.version)
        setCommittedRecord(updated)
        setDraft(createRecordDraft(updated))
        clearSupersededPendingRemote(effectiveValidation.value.version)
        setSaveNotice(`已完成逐字段合并并保存至 v${effectiveValidation.value.version}。`)
        announce(`已完成逐字段合并并保存至 v${effectiveValidation.value.version}。`)
      } else {
        if (currentVersion >= maxSeenVersionRef.current) {
          bumpMaxSeenVersion(currentVersion)
          clearSupersededPendingRemote(currentVersion)
          setDraft(mergedDraft)
        }
        setSaveNotice(`已基于 v${currentVersion} 提交逐字段合并结果。`)
        announce(`已基于 v${currentVersion} 提交逐字段合并结果。`)
      }
      scheduleFocus({ kind: 'body' })
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }
      setConflictBusy(false)
      const nextConflict = extractVersionConflictFromError(
        error,
        committedRecordRef.current.recordId,
        currentVersion,
      )
      if (nextConflict !== null && !isExtractedConflictStale(nextConflict)) {
        applyExtractedInternalConflict(nextConflict)
        setConflictError('服务器版本再次更新，已刷新冲突信息并保留您的本地编辑。')
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }
      const mapped = mapDetailError(error, 'save')
      setConflictError(mapped.message)
      announce(mapped.message)
      scheduleFocus({ kind: 'conflict-alert' })
    }
  }

  async function handleSaveAsNewRecord() {
    if (readOnly || conflictBusy || !onSaveAsNewRecord) return

    const built = buildCreateRecordFromDraft(committedRecord, draft)
    if (!built.ok) {
      const firstIssue = built.issues[0]
      setConflictError(firstIssue?.message ?? '本机内容未通过校验，请修正后再另存为新记录。')
      announce(firstIssue?.message ?? '请先修正内容校验错误。')
      if (firstIssue?.field === 'confirmExecution') {
        scheduleFocus({ kind: 'confirm-execution' })
      } else {
        scheduleFocus({ kind: 'conflict-alert' })
      }
      return
    }

    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++conflictOpSeqRef.current
    setConflictBusy(true)
    setConflictError(null)
    setConflictNotice(null)

    try {
      const saveResult = onSaveAsNewRecord(built.payload)
      if (isPromiseLike(saveResult)) {
        await saveResult
      }
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }

      const notifyResult = onResolveVersionConflict?.({
        strategy: 'save_as_new',
        createPayload: built.payload,
      })
      if (isPromiseLike(notifyResult)) {
        await notifyResult
      }

      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }

      setConflictBusy(false)
      setConflictNotice('已将本机完整内容另存为独立新记录；原记录的服务器版本未被覆盖。')
      announce('已将本机修改另存为新记录。')
      scheduleFocus({ kind: 'conflict-alert' })
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        conflictOpSeqRef.current !== opSeq
      ) {
        return
      }
      setConflictBusy(false)
      const mapped = mapDetailError(error, 'save_as_new')
      setConflictError(mapped.message)
      announce(mapped.message)
      scheduleFocus({ kind: 'conflict-alert' })
    }
  }

  async function handleReloadLatestRecord() {
    if (reloading || !onReloadRecord) return
    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++reloadOpSeqRef.current
    setReloading(true)
    setConflictError(null)
    setPendingRestoreError(null)

    try {
      const res = onReloadRecord()
      const resolved = isPromiseLike(res) ? await res : res
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        reloadOpSeqRef.current !== opSeq
      ) {
        return
      }
      setReloading(false)
      const awaitedRestoreVersion = pendingRestoredVersionRef.current

      if (resolved === undefined) {
        if (awaitedRestoreVersion !== null) {
          setSaveNotice('已请求重新载入恢复后的最新记录，请等待正文内容同步。')
          announce('已请求重新载入恢复后的最新记录。')
        } else {
          setConflictNotice('已触发重新载入最新记录请求，本机修改仍完整保留。')
          announce('已请求重新载入最新记录。')
        }
        return
      }

      if (isRecordDetailLike(resolved) && resolved.recordId === committedRecordRef.current.recordId) {
        if (awaitedRestoreVersion !== null) {
          if (resolved.version >= awaitedRestoreVersion) {
            const incomingExpanded = getInitialExpandedSections(resolved.sections)
            bumpMaxSeenVersion(resolved.version)
            setPendingRestoredVersion(null)
            setPendingRestoreError(null)
            setCommittedRecord(resolved)
            setDraft(createRecordDraft(resolved))
            setExpandedSections((prev) => {
              const merged = new Set([...prev, ...incomingExpanded])
              return SECTION_KEYS.filter((k) => merged.has(k))
            })
            setEditReason('')
            setValidationIssues([])
            setSaveError(null)
            clearSupersededPendingRemote(resolved.version)
            setSaveNotice(`已载入恢复后的最新版本 v${resolved.version}。`)
            announce(`已载入恢复后的最新版本 v${resolved.version}。`)
            scheduleFocus({ kind: 'body' })
          } else {
            const staleRestoreMsg = `重新载入的记录尚未包含已恢复的 v${awaitedRestoreVersion} 正文内容，载入前仍禁止保存，请稍后重试。`
            setPendingRestoreError(staleRestoreMsg)
            announce(staleRestoreMsg)
          }
          return
        }

        if (resolved.version >= maxSeenVersionRef.current) {
          bumpMaxSeenVersion(resolved.version)
          setPendingRemote({
            record: resolved,
            notice: `已获取服务器最新版本 v${resolved.version}，您的本机修改仍已保留；可点击载入最新版或继续另存为新记录。`,
          })
          announce(`已获取服务器最新版本 v${resolved.version}，本机修改已保留。`)
        }
        return
      }

      const invalidReloadMsg = '重新载入返回的记录标识或格式无效，请稍后重试。'
      if (awaitedRestoreVersion !== null) {
        setPendingRestoreError(invalidReloadMsg)
      } else {
        setConflictError(invalidReloadMsg)
      }
      announce(invalidReloadMsg)
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        reloadOpSeqRef.current !== opSeq
      ) {
        return
      }
      setReloading(false)
      const mapped = mapDetailError(error, 'reload')
      if (pendingRestoredVersionRef.current !== null) {
        setPendingRestoreError(mapped.message)
      } else {
        setConflictError(mapped.message)
      }
      announce(mapped.message)
    }
  }

  function handleEventPrecisionChange(nextPrecision: Occurred['precision']) {
    setEventIssues([])
    setEventError(null)
    setEventDraft((prev) => ({
      ...prev,
      occurred: {
        precision: nextPrecision,
        localDate: nextPrecision === 'unknown' ? '' : prev.occurred.localDate,
        localTime:
          nextPrecision === 'unknown' || nextPrecision === 'day' ? '' : prev.occurred.localTime,
        zone: nextPrecision === 'unknown' ? '' : prev.occurred.zone,
      },
    }))
  }

  function handleToggleEventSourceRef(refKey: string, checked: boolean) {
    setEventDraft((prev) => {
      if (checked) {
        if (prev.selectedSourceKeys.includes(refKey)) return prev
        return { ...prev, selectedSourceKeys: [...prev.selectedSourceKeys, refKey] }
      }
      return {
        ...prev,
        selectedSourceKeys: prev.selectedSourceKeys.filter((item) => item !== refKey),
      }
    })
  }

  async function handleSubmitEvent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      readOnly ||
      eventSubmitting ||
      !onSaveRecord ||
      activeConflict !== null ||
      pendingRestoredVersion !== null
    ) {
      return
    }

    const built = buildAppendEventPatch(
      committedRecord.version,
      eventDraft,
      committedRecord.sourceRefs,
    )
    if (!built.ok) {
      setEventIssues(built.issues)
      setEventNotice(null)
      announce(built.issues[0]?.message ?? '请检查追加事件内容。')
      if (built.issues[0]?.field === 'eventBody') {
        scheduleFocus({ kind: 'event-body' })
      }
      return
    }

    setEventIssues([])
    setEventError(null)
    setEventNotice(null)

    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++eventOpSeqRef.current
    const submittedBaseVersion = built.patch.baseVersion
    const expectedVersion = submittedBaseVersion + 1
    setEventSubmitting(true)

    try {
      const result = onSaveRecord(built.patch)
      const resolved = isPromiseLike(result) ? await result : result
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        eventOpSeqRef.current !== opSeq
      ) {
        return
      }
      setEventSubmitting(false)
      const liveRecord = committedRecordRef.current
      const validation = validateMutationResult(
        resolved,
        liveRecord.recordId,
        expectedVersion,
        'event',
      )

      if (!validation.ok) {
        setEventError(validation.message)
        setEventNotice(null)
        announce(validation.message)
        return
      }

      if (validation.kind !== 'void' && validation.value.version < maxSeenVersionRef.current) {
        const staleMsg =
          '追加事件响应版本已落后于最新已知版本，事件输入已保留，请刷新核对后再试。'
        setEventError(staleMsg)
        setEventNotice(null)
        announce(staleMsg)
        return
      }

      if (validation.kind === 'detail') {
        bumpMaxSeenVersion(validation.value.version)
        const liveDirty = isRecordDraftDirty(liveRecord, draftRef.current)
        if (!liveDirty) {
          setCommittedRecord(validation.value)
          setDraft(createRecordDraft(validation.value))
        } else {
          setCommittedRecord((prev) => ({
            ...prev,
            version: validation.value.version,
            revisionId: validation.value.revisionId,
            ...(validation.value.runId !== undefined ? { runId: validation.value.runId } : {}),
            events: validation.value.events,
            modifiedAt: validation.value.modifiedAt,
          }))
        }
        clearSupersededPendingRemote(validation.value.version)
      } else if (validation.kind === 'receipt') {
        bumpMaxSeenVersion(validation.value.version)
        setCommittedRecord((prev) => ({
          ...prev,
          version: validation.value.version,
          revisionId: validation.value.revisionId,
          ...(validation.value.runId !== undefined ? { runId: validation.value.runId } : {}),
        }))
        clearSupersededPendingRemote(validation.value.version)
      }

      setEventDraft(createEmptyEventDraft())
      setEventComposerOpen(false)
      setEventNotice('已提交追加事件（不增加运行次数）。')
      announce('已提交追加事件，不增加独立运行次数。')
      scheduleFocus({ kind: 'event-toggle' })
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        eventOpSeqRef.current !== opSeq
      ) {
        return
      }
      setEventSubmitting(false)
      const extractedConflict = extractVersionConflictFromError(
        error,
        committedRecordRef.current.recordId,
        submittedBaseVersion,
      )
      if (extractedConflict !== null && !isExtractedConflictStale(extractedConflict)) {
        applyExtractedInternalConflict(extractedConflict)
        setConflictError(null)
        announce('追加事件时检测到版本冲突，所有本地输入已保留。')
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }
      const mapped = mapDetailError(error, 'event')
      setEventError(mapped.message)
      announce(mapped.message)
    }
  }

  function getDisputeEditor(dispute: DomainClaimDispute): DisputeEditorState {
    const existing = disputeEditors[dispute.id]
    if (existing) return existing
    return {
      mode: 'choose_position',
      selectedPositionId: dispute.positions[0]?.id ?? '',
      manualValue: dispute.resolvedValue ?? '',
      reason: dispute.resolutionReason ?? '',
    }
  }

  function updateDisputeEditor(
    dispute: DomainClaimDispute,
    patch: Partial<DisputeEditorState>,
  ) {
    setDisputeEditors((prev) => ({
      ...prev,
      [dispute.id]: {
        ...getDisputeEditor(dispute),
        ...patch,
      },
    }))
    setDisputeErrors((prev) => {
      if (!(dispute.id in prev)) return prev
      const next = { ...prev }
      delete next[dispute.id]
      return next
    })
  }

  async function handleSubmitDispute(
    event: FormEvent<HTMLFormElement>,
    dispute: DomainClaimDispute,
  ) {
    event.preventDefault()
    if (readOnly || !onResolveDispute || disputeBusyId !== null) return

    const editor = getDisputeEditor(dispute)
    const preservedSourceRefs = dedupeSourceRefs(
      dispute.positions
        .map((pos) => pos.sourceRef)
        .filter((ref): ref is SourceRef => ref !== undefined),
    )

    let payload: DomainClaimDisputeResolution
    if (editor.mode === 'choose_position') {
      const chosen = dispute.positions.find((pos) => pos.id === editor.selectedPositionId)
      if (!chosen) {
        setDisputeErrors((prev) => ({
          ...prev,
          [dispute.id]: '请选择一个要核准的来源说法。',
        }))
        return
      }
      const checkedReason = validateAuditReason(editor.reason, true)
      if (!checkedReason.ok || checkedReason.value === undefined) {
        setDisputeErrors((prev) => ({
          ...prev,
          [dispute.id]: checkedReason.ok ? '请填写核准理由。' : checkedReason.message,
        }))
        return
      }
      payload = {
        disputeId: dispute.id,
        action: 'choose_position',
        positionId: chosen.id,
        resolvedValue: chosen.value,
        reason: checkedReason.value,
        preservedSourceRefs,
      }
    } else if (editor.mode === 'manual_value') {
      if (findForbiddenUnicode(editor.manualValue) !== null) {
        setDisputeErrors((prev) => ({
          ...prev,
          [dispute.id]: '核准值包含不可存储的空字符或孤立代理字符。',
        }))
        return
      }
      const trimmedVal = editor.manualValue.trim()
      if (trimmedVal.length === 0) {
        setDisputeErrors((prev) => ({
          ...prev,
          [dispute.id]: '请填写手动录入的核准值。',
        }))
        return
      }
      const checkedReason = validateAuditReason(editor.reason, true)
      if (!checkedReason.ok || checkedReason.value === undefined) {
        setDisputeErrors((prev) => ({
          ...prev,
          [dispute.id]: checkedReason.ok ? '请填写核准理由。' : checkedReason.message,
        }))
        return
      }
      payload = {
        disputeId: dispute.id,
        action: 'manual_value',
        resolvedValue: trimmedVal,
        reason: checkedReason.value,
        preservedSourceRefs,
      }
    } else {
      const checkedReason = validateAuditReason(editor.reason, false)
      if (!checkedReason.ok) {
        setDisputeErrors((prev) => ({
          ...prev,
          [dispute.id]: checkedReason.message,
        }))
        return
      }
      payload = {
        disputeId: dispute.id,
        action: 'defer',
        ...(checkedReason.value !== undefined ? { reason: checkedReason.value } : {}),
        preservedSourceRefs,
      }
    }

    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++disputeOpSeqRef.current
    setDisputeBusyId(dispute.id)
    setDisputeNotice(null)

    try {
      const res = onResolveDispute(payload)
      if (isPromiseLike(res)) {
        await res
      }
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        disputeOpSeqRef.current !== opSeq
      ) {
        return
      }
      setDisputeBusyId(null)
      const actionLabel =
        payload.action === 'defer'
          ? `已将「${dispute.fieldLabel}」标记为稍后核对，各方原文依据均已保留，不阻塞其余编辑。`
          : `已记录「${dispute.fieldLabel}」的核准结果，所有原始来源依据保持完整留存。`
      setDisputeNotice(actionLabel)
      announce(actionLabel)
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        disputeOpSeqRef.current !== opSeq
      ) {
        return
      }
      setDisputeBusyId(null)
      const mapped = mapDetailError(error, 'dispute')
      setDisputeErrors((prev) => ({
        ...prev,
        [dispute.id]: mapped.message,
      }))
      announce(mapped.message)
    }
  }

  function handleOpenRestoreDialog(
    revision: DetailRevisionSummary,
    trigger: HTMLButtonElement,
  ) {
    if (readOnly || !onRestoreRevision || pendingRestoredVersion !== null) return
    setRestoreDialog({ revision, trigger })
    setRestoreReason('')
    setConfirmDiscardForRestore(false)
    setRestoreError(null)
  }

  function handleCloseRestoreDialog() {
    if (restoring) return
    setRestoreDialog(null)
    setRestoreReason('')
    setConfirmDiscardForRestore(false)
    setRestoreError(null)
  }

  async function handleConfirmRestore() {
    if (
      readOnly ||
      !restoreDialog ||
      !onRestoreRevision ||
      restoring ||
      pendingRestoredVersion !== null
    ) {
      return
    }
    if (dirty && !confirmDiscardForRestore) {
      const guardMsg = `当前存在未保存修改，请先勾选确认放弃未保存修改后再恢复至 v${restoreDialog.revision.version}。`
      setRestoreError(guardMsg)
      announce(guardMsg)
      return
    }
    const built = buildRestorePayload(committedRecord.version, restoreReason)
    if (!built.ok) {
      setRestoreError(built.message)
      announce(built.message)
      scheduleFocus({ kind: 'restore-reason' })
      return
    }

    const targetRevision = restoreDialog.revision
    const identityAtStart = recordIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const opSeq = ++restoreOpSeqRef.current
    const submittedBaseVersion = built.payload.baseVersion
    const expectedVersion = submittedBaseVersion + 1
    setRestoring(true)
    setRestoreError(null)

    try {
      const result = onRestoreRevision(targetRevision.revisionId, built.payload)
      const resolved = isPromiseLike(result) ? await result : result
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        restoreOpSeqRef.current !== opSeq
      ) {
        return
      }
      setRestoring(false)
      const liveRecord = committedRecordRef.current
      const validation = validateMutationResult(
        resolved,
        liveRecord.recordId,
        expectedVersion,
        'restore',
      )

      if (!validation.ok) {
        setRestoreError(validation.message)
        announce(validation.message)
        return
      }

      if (validation.kind !== 'void' && validation.value.version < maxSeenVersionRef.current) {
        const staleMsg =
          '恢复响应版本已落后于最新已知版本，当前记录内容未改动，请刷新核对后再试。'
        setRestoreError(staleMsg)
        announce(staleMsg)
        return
      }

      setRestoreDialog(null)
      setRestoreReason('')
      setConfirmDiscardForRestore(false)
      setRestoreError(null)

      if (validation.kind === 'detail') {
        const incomingExpanded = getInitialExpandedSections(validation.value.sections)
        bumpMaxSeenVersion(validation.value.version)
        setPendingRestoredVersion(null)
        setPendingRestoreError(null)
        setCommittedRecord(validation.value)
        setDraft(createRecordDraft(validation.value))
        setExpandedSections((prev) => {
          const merged = new Set([...prev, ...incomingExpanded])
          return SECTION_KEYS.filter((k) => merged.has(k))
        })
        setEditReason('')
        setValidationIssues([])
        setSaveError(null)
        clearSupersededPendingRemote(validation.value.version)
        setSaveNotice(`已按 v${targetRevision.version} 恢复并生成新版本 v${validation.value.version}。`)
        announce(`已恢复历史版本 v${targetRevision.version}。`)
        scheduleFocus({ kind: 'body' })
      } else if (validation.kind === 'receipt') {
        bumpMaxSeenVersion(validation.value.version)
        clearSupersededPendingRemote(validation.value.version)
        const restoredAlreadyLoaded =
          liveRecord.version > validation.value.version ||
          (liveRecord.version === validation.value.version &&
            liveRecord.revisionId === validation.value.revisionId)

        if (restoredAlreadyLoaded) {
          setPendingRestoredVersion(null)
          setPendingRestoreError(null)
          setSaveNotice(`已按 v${targetRevision.version} 恢复并载入新版本 v${liveRecord.version}。`)
          announce(`已恢复历史版本 v${targetRevision.version}。`)
          scheduleFocus({ kind: 'body' })
        } else {
          // Receipt-only restore: NEVER bump displayed committedRecord.version while showing stale content!
          setPendingRestoredVersion(validation.value.version)
          setPendingRestoreError(null)
          setSaveNotice(null)
          setSaveError(null)
          announce(
            `已提交恢复至 v${validation.value.version}，正等待载入恢复后的正文内容；载入前已禁止保存以防覆盖恢复结果。`,
          )
          scheduleFocus({ kind: 'pending-restore' })
        }
      } else {
        setSaveNotice(`已提交恢复至 v${targetRevision.version} 的审计请求。`)
        announce(`已提交恢复至 v${targetRevision.version} 的请求。`)
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        recordIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        restoreOpSeqRef.current !== opSeq
      ) {
        return
      }
      setRestoring(false)
      const extractedConflict = extractVersionConflictFromError(
        error,
        committedRecordRef.current.recordId,
        submittedBaseVersion,
      )
      if (extractedConflict !== null && !isExtractedConflictStale(extractedConflict)) {
        setRestoreDialog(null)
        setRestoreReason('')
        setConfirmDiscardForRestore(false)
        setRestoreError(null)
        applyExtractedInternalConflict(extractedConflict)
        setConflictError(null)
        announce('恢复历史版本时检测到版本冲突，请先处理版本差异。')
        scheduleFocus({ kind: 'conflict-alert' })
        return
      }
      const mapped = mapDetailError(error, 'restore')
      setRestoreError(mapped.message)
      announce(mapped.message)
    }
  }

  const bodyIssue = validationIssues.find((item) => item.field === 'body')
  const confirmExecIssue = validationIssues.find((item) => item.field === 'confirmExecution')
  const occurredIssue = validationIssues.find((item) => item.field === 'occurred')
  const reasonIssue = validationIssues.find((item) => item.field === 'reason')
  const eventBodyIssue = eventIssues.find((item) => item.field === 'eventBody')
  const eventOccurredIssue = eventIssues.find((item) => item.field === 'eventOccurred')
  const eventReasonIssue = eventIssues.find((item) => item.field === 'eventReason')

  const codeDisplay =
    displayCode && displayCode.trim().length > 0
      ? displayCode.trim()
      : committedRecord.recordId.slice(0, 8)

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      data-testid="record-detail-view"
      data-record-id={committedRecord.recordId}
      data-record-version={committedRecord.version}
    >
      <header className={styles.header}>
        <div className={styles.titleRow}>
          <h2 ref={headingRef} tabIndex={-1} id={headingId} className={styles.title}>
            {title && title.trim().length > 0 ? title.trim() : '实验记录详情'}
          </h2>
          <span
            className={`${styles.badge} ${styles.badgeCode}`}
            data-testid="detail-code-badge"
          >
            {codeDisplay} · v{committedRecord.version}
          </span>
          <span
            className={`${styles.badge} ${
              isRunnableKind(committedRecord.kind) ? styles.badgePrimary : styles.badgeMuted
            }`}
            data-testid="detail-kind-badge"
          >
            {formatRecordKind(committedRecord.kind)}
          </span>
          {topicLabel && topicLabel.trim().length > 0 ? (
            <span className={`${styles.badge} ${styles.badgeInfo}`}>{topicLabel.trim()}</span>
          ) : null}
          {committedRecord.runId ? (
            <span className={`${styles.badge} ${styles.badgeSuccess}`}>已计入独立运行</span>
          ) : null}
          {readOnly ? (
            <span className={`${styles.badge} ${styles.badgeMuted}`}>只读模式</span>
          ) : null}
        </div>

        {!isRunnableKind(committedRecord.kind) ? (
          <div
            className={`${styles.banner} ${styles.bannerInfo}`}
            data-testid="detail-non-runnable-notice"
          >
            <p className={styles.bannerTitle}>此类型不计入独立运行次数</p>
            <p className={styles.bannerText}>
              当前记录类型为「{formatRecordKind(committedRecord.kind)}」，仅用于记录预约、讨论、待办、随记或单次观察测定，不计入实验独立运行统计。
            </p>
          </div>
        ) : null}

        {offline ? (
          <div
            className={`${styles.banner} ${styles.bannerWarning}`}
            data-testid="detail-offline-banner"
          >
            <p className={styles.bannerTitle}>当前处于离线状态</p>
            <p className={styles.bannerText}>
              本机编辑内容与草稿会继续保留在当前视图中，待恢复联网后再同步至服务器。
            </p>
          </div>
        ) : null}

        {saveState ? (
          <SaveStatus
            value={saveState}
            onRetry={onRetrySync}
            onInspectConflict={
              activeConflict !== null
                ? () => scheduleFocus({ kind: 'conflict-alert' })
                : undefined
            }
          />
        ) : null}

        {pendingRestoredVersion !== null ? (
          <div
            ref={pendingRestoreBannerRef}
            tabIndex={-1}
            role="alert"
            className={`${styles.banner} ${styles.bannerWarning}`}
            data-testid="detail-pending-restore-banner"
          >
            <p className={styles.bannerTitle}>
              等待载入恢复后的正文内容（目标版本 v{pendingRestoredVersion}）
            </p>
            <p className={styles.bannerText}>
              已提交恢复至 v{pendingRestoredVersion}，正等待载入恢复后的正文内容；载入前已禁止保存以防覆盖恢复结果
            </p>
            {pendingRestoreError ? (
              <p role="alert" className={styles.fieldError}>
                {pendingRestoreError}
              </p>
            ) : null}
            {onReloadRecord ? (
              <div className={styles.actionRow}>
                <button
                  ref={pendingRestoreReloadBtnRef}
                  type="button"
                  className={styles.primaryBtn}
                  disabled={reloading}
                  onClick={() => void handleReloadLatestRecord()}
                >
                  {reloading ? '正在重新载入…' : '重新载入最新记录'}
                </button>
              </div>
            ) : (
              <p className={styles.sectionHint}>
                当前视图未接入重新载入服务，请等待外部同步返回恢复后的完整记录内容。
              </p>
            )}
          </div>
        ) : null}

        {pendingRemote ? (
          <div
            className={`${styles.banner} ${styles.bannerInfo}`}
            data-testid="detail-refresh-notice"
          >
            <p className={styles.bannerTitle}>记录已同步刷新</p>
            <p className={styles.bannerText}>{pendingRemote.notice}</p>
            {pendingRemote.record ? (
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={saving || conflictBusy}
                  onClick={handleAdoptPendingRemoteRecord}
                >
                  载入最新版本 v{pendingRemote.record.version}（放弃本机未保存修改）
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {saveNotice ? (
          <div
            className={`${styles.banner} ${styles.bannerSuccess}`}
            data-testid="detail-save-notice"
          >
            <p className={styles.bannerTitle}>
              <SyncedCheckIcon size={16} /> {saveNotice}
            </p>
          </div>
        ) : null}

        {saveError ? (
          <div
            ref={saveErrorRef}
            tabIndex={-1}
            role="alert"
            className={`${styles.banner} ${styles.bannerDanger}`}
            data-testid="detail-save-error"
          >
            <p className={styles.bannerTitle}>
              <FailedAlertIcon size={16} /> 保存未完成
            </p>
            <p className={styles.bannerText}>{saveError}</p>
          </div>
        ) : null}

        {validationIssues.length > 0 ? (
          <div
            ref={validationAlertRef}
            tabIndex={-1}
            role="alert"
            className={`${styles.banner} ${styles.bannerDanger}`}
            data-testid="detail-validation-alert"
          >
            <p className={styles.bannerTitle}>提交前请先修正以下问题：</p>
            <ul className={styles.issueList}>
              {validationIssues.map((issue, idx) => (
                <li key={`${issue.field}-${issue.code}-${idx}`}>{issue.message}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </header>

      {/* A. Technical Three-Way Version Conflict Panel (strictly separated from Domain Claim Disputes) */}
      {inspectedConflict !== null ? (
        <section
          className={styles.versionConflictPanel}
          aria-labelledby={conflictHeadingId}
          data-conflict-panel="version-conflict"
        >
          <div
            ref={conflictAlertRef}
            tabIndex={-1}
            role="alert"
            className={`${styles.banner} ${styles.bannerWarning}`}
            data-testid="version-conflict-alert"
          >
            <div className={styles.titleRow}>
              <ConflictDiffIcon size={18} />
              <h3 id={conflictHeadingId} className={styles.cardTitle}>
                版本冲突（技术并发保存冲突）
              </h3>
            </div>
            <p className={styles.bannerText}>
              此面板仅处理同一记录在并发保存时的版本差异，与下方科学结论的「说法争议」相互独立；所有本机修改均完整保留，绝不静默覆盖。
            </p>
          </div>

          {!inspectedConflict.valid ? (
            <div className={styles.dialogBodyStack} data-testid="version-conflict-malformed">
              <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
                <p className={styles.bannerTitle}>冲突详情不完整，已禁止猜测版本号保存</p>
                <p className={styles.bannerText}>{inspectedConflict.message}</p>
              </div>
              {conflictError ? (
                <p role="alert" className={styles.fieldError}>
                  {conflictError}
                </p>
              ) : null}
              {conflictNotice ? (
                <div className={`${styles.banner} ${styles.bannerSuccess}`}>
                  <p className={styles.bannerText}>{conflictNotice}</p>
                </div>
              ) : null}
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled
                >
                  采用服务器最新版（缺少有效版本快照）
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled
                >
                  保留本机并基于最新版保存（禁止伪造版本号）
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={!onReloadRecord || reloading}
                  onClick={() => void handleReloadLatestRecord()}
                >
                  {reloading ? '正在重新载入…' : '重新载入最新记录'}
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={readOnly || !onSaveAsNewRecord || conflictBusy}
                  onClick={() => void handleSaveAsNewRecord()}
                >
                  另存为新记录
                </button>
              </div>
              {readOnly ? (
                <p className={styles.sectionHint}>当前处于只读模式，冲突修改与另存操作已禁用。</p>
              ) : null}
              {!onReloadRecord ? (
                <p className={styles.sectionHint}>当前视图未接入重新载入服务，请保留本机内容或另存为新记录。</p>
              ) : null}
              {!onSaveAsNewRecord ? (
                <p className={styles.sectionHint}>当前视图未接入另存为新记录服务。</p>
              ) : null}
            </div>
          ) : (
            <div className={styles.dialogBodyStack} data-testid="version-conflict-three-way">
              <div className={styles.badgeGroup}>
                <span className={styles.badge}>共同基线 v{inspectedConflict.baseVersion}</span>
                <span className={`${styles.badge} ${styles.badgePrimary}`}>本机修改（保留中）</span>
                <span className={`${styles.badge} ${styles.badgeWarning}`}>
                  服务器最新版 v{inspectedConflict.currentVersion}
                </span>
              </div>

              {conflictError ? (
                <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
                  <p className={styles.bannerText}>{conflictError}</p>
                </div>
              ) : null}

              {conflictNotice ? (
                <div className={`${styles.banner} ${styles.bannerSuccess}`}>
                  <p className={styles.bannerText}>{conflictNotice}</p>
                </div>
              ) : null}

              <div className={styles.diffList}>
                {threeWayDiffs.length === 0 ? (
                  <p className={styles.emptyInline}>
                    本机内容与服务器最新版 v{inspectedConflict.currentVersion} 无字段差异，可直接采用服务器最新版。
                  </p>
                ) : (
                  threeWayDiffs.map((diff) => {
                    const selectedSide = mergeChoices[diff.key] ?? 'local'
                    const previewId = `${idPrefix}-merge-preview-${diff.key}`
                    return (
                      <article
                        key={diff.key}
                        className={styles.diffCard}
                        data-diff-field={diff.key}
                      >
                        <h4 className={styles.diffCardTitle}>{diff.label}</h4>
                        <div className={styles.threeWayGrid}>
                          <div className={styles.threeWayCol}>
                            <p className={styles.threeWayColLabel}>
                              共同基线 (v{inspectedConflict.baseVersion})
                            </p>
                            <pre className={styles.threeWayPre}>{diff.baseDisplay}</pre>
                          </div>
                          <div className={`${styles.threeWayCol} ${styles.threeWayColLocal}`}>
                            <p className={styles.threeWayColLabel}>本机修改（保留中）</p>
                            <pre className={styles.threeWayPre}>{diff.localDisplay}</pre>
                          </div>
                          <div className={`${styles.threeWayCol} ${styles.threeWayColServer}`}>
                            <p className={styles.threeWayColLabel}>
                              服务器最新版 (v{inspectedConflict.currentVersion})
                            </p>
                            <pre className={styles.threeWayPre}>{diff.currentDisplay}</pre>
                          </div>
                        </div>

                        {mergeModeOpen ? (
                          <div className={styles.mergeBox}>
                            <fieldset className={styles.fieldset}>
                              <legend className={styles.legend}>
                                合并选择：{diff.label}
                              </legend>
                              <div className={styles.radioRow}>
                                <label
                                  className={`${styles.choiceCard} ${
                                    selectedSide === 'local' ? styles.choiceCardActive : ''
                                  }`}
                                >
                                  <input
                                    type="radio"
                                    className={styles.nativeChoice}
                                    name={`${idPrefix}-merge-${diff.key}`}
                                    value="local"
                                    checked={selectedSide === 'local'}
                                    disabled={readOnly || conflictBusy}
                                    onChange={() => handleSelectMergeSide(diff.key, 'local')}
                                  />
                                  <span>保留本机</span>
                                </label>
                                <label
                                  className={`${styles.choiceCard} ${
                                    selectedSide === 'server' ? styles.choiceCardActive : ''
                                  }`}
                                >
                                  <input
                                    type="radio"
                                    className={styles.nativeChoice}
                                    name={`${idPrefix}-merge-${diff.key}`}
                                    value="server"
                                    checked={selectedSide === 'server'}
                                    disabled={readOnly || conflictBusy}
                                    onChange={() => handleSelectMergeSide(diff.key, 'server')}
                                  />
                                  <span>采用最新</span>
                                </label>
                              </div>
                            </fieldset>

                            {diff.isText ? (
                              <div className={styles.fieldGroup}>
                                <label htmlFor={previewId} className={styles.fieldLabel}>
                                  合并结果预览（{diff.label}，可继续手动微调）
                                </label>
                                <textarea
                                  id={previewId}
                                  className={styles.textareaInput}
                                  disabled={readOnly || conflictBusy}
                                  value={
                                    mergePreviewTexts[diff.key] ??
                                    (selectedSide === 'server' ? diff.currentValue : diff.localValue)
                                  }
                                  onChange={(e) => {
                                    if (readOnly || conflictBusy) return
                                    const nextVal = e.target.value
                                    setMergePreviewTexts((prev) => ({
                                      ...prev,
                                      [diff.key]: nextVal,
                                    }))
                                  }}
                                />
                              </div>
                            ) : (
                              <p className={styles.metaText}>
                                合并后取值：
                                {selectedSide === 'server' ? diff.currentDisplay : diff.localDisplay}
                              </p>
                            )}
                          </div>
                        ) : null}
                      </article>
                    )
                  })
                )}
              </div>

              {mergeModeOpen && mergeNeedsExecutionConfirm ? (
                <label className={`${styles.checkboxCard} ${styles.checkboxCardAlert}`}>
                  <input
                    type="checkbox"
                    className={styles.nativeChoice}
                    checked={mergeConfirmExecution}
                    disabled={readOnly || conflictBusy}
                    onChange={(e) => {
                      if (readOnly || conflictBusy) return
                      setMergeConfirmExecution(e.target.checked)
                    }}
                  />
                  <span>
                    确认合并后的执行状态将首次进入实际运行，保存后将计入一次独立运行次数。
                  </span>
                </label>
              ) : null}

              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={readOnly || conflictBusy || pendingRestoredVersion !== null}
                  onClick={() => void handleAdoptServerConflict()}
                >
                  采用服务器最新版
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={
                    readOnly || conflictBusy || !onSaveRecord || pendingRestoredVersion !== null
                  }
                  onClick={() => void handleKeepLocalConflict()}
                >
                  保留本机修改并基于最新版保存
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={
                    readOnly || conflictBusy || !onSaveRecord || pendingRestoredVersion !== null
                  }
                  aria-expanded={mergeModeOpen}
                  onClick={handleToggleMergeMode}
                >
                  {mergeModeOpen ? '收起逐字段合并' : '逐字段合并后保存'}
                </button>
                {mergeModeOpen ? (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={
                      readOnly || conflictBusy || !onSaveRecord || pendingRestoredVersion !== null
                    }
                    onClick={() => void handleConfirmMergeAndSave()}
                  >
                    确认合并并保存
                  </button>
                ) : null}
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={readOnly || conflictBusy || !onSaveAsNewRecord}
                  onClick={() => void handleSaveAsNewRecord()}
                >
                  另存为新记录
                </button>
              </div>

              {readOnly ? (
                <p className={styles.sectionHint}>当前处于只读模式，版本冲突处理操作已禁用。</p>
              ) : null}

              {!onSaveRecord ? (
                <p className={styles.sectionHint}>
                  未接入保存服务，基于最新版提交保存与逐字段合并保存已禁用。
                </p>
              ) : null}
              {!onSaveAsNewRecord ? (
                <p className={styles.sectionHint}>当前视图未接入另存为新记录服务。</p>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {/* Main Experimental Record Editor Form */}
      <form
        className={styles.card}
        aria-labelledby={editorHeadingId}
        onSubmit={(e) => void handleSaveSubmit(e)}
        noValidate
      >
        <div className={styles.cardHeader}>
          <h3 id={editorHeadingId} className={styles.cardTitle}>
            自由正文与可选结构模块
          </h3>
          <span className={styles.badge}>
            {dirty ? '有未保存修改' : '与当前版本一致'}
          </span>
        </div>

        {mergeModeOpen ? (
          <div
            className={`${styles.banner} ${styles.bannerInfo}`}
            data-testid="merge-mode-editor-lock-notice"
          >
            <p className={styles.bannerTitle}>主编辑区已锁定（逐字段合并中）</p>
            <p className={styles.bannerText}>
              逐字段合并模式已打开，请在冲突面板中调整最终合并值；如需继续编辑底稿请先收起合并面板。
            </p>
          </div>
        ) : null}

        {/* Free-Form Body (Always visible at top) */}
        <div className={styles.fieldGroup}>
          <label htmlFor={bodyId} className={styles.fieldLabel}>
            自由正文
          </label>
          <p className={styles.sectionHint}>
            自由正文始终可见并保留原始换行与空格，无需拆分模块即可直接记录。
          </p>
          <textarea
            ref={bodyRef}
            id={bodyId}
            name="body"
            className={`${styles.textareaInput} ${styles.bodyTextarea}`}
            value={draft.body}
            readOnly={editorLocked}
            disabled={editorInputsDisabled}
            aria-invalid={bodyIssue ? 'true' : undefined}
            aria-describedby={bodyIssue ? `${bodyId}-error` : undefined}
            onChange={(e) => {
              if (editorLocked) return
              clearEditFeedback()
              const nextBody = e.target.value
              setDraft((prev) => ({ ...prev, body: nextBody }))
            }}
          />
          {bodyIssue ? (
            <p id={`${bodyId}-error`} className={styles.fieldError}>
              {bodyIssue.message}
            </p>
          ) : null}
        </div>

        {/* Execution Status & Filing */}
        <div className={styles.twoColGrid}>
          <div className={styles.fieldGroup}>
            <label htmlFor={executionId} className={styles.fieldLabel}>
              执行状态
            </label>
            <select
              id={executionId}
              name="execution"
              className={styles.selectInput}
              value={draft.execution}
              disabled={executionLocked}
              aria-describedby={`${executionId}-hint`}
              onChange={(e) => {
                if (executionLocked) return
                clearEditFeedback()
                const nextExec = e.target.value as Execution
                setDraft((prev) => ({
                  ...prev,
                  execution: nextExec,
                  confirmExecution: needsExecutionConfirmation(
                    committedRecord.kind,
                    committedRecord.execution,
                    nextExec,
                  )
                    ? prev.confirmExecution
                    : false,
                }))
              }}
            >
              {EXECUTION_OPTIONS.map((option) => (
                <option
                  key={option.value}
                  value={option.value}
                  disabled={!allowedExecutions.includes(option.value)}
                >
                  {option.label}
                </option>
              ))}
            </select>
            <p id={`${executionId}-hint`} className={styles.sectionHint}>
              {!isRunnableKind(committedRecord.kind)
                ? '此类型不计入独立运行次数，执行状态固定为草稿。'
                : isTerminalExecution(committedRecord.execution)
                  ? '该记录已处于终结执行状态，不可回改为未执行。'
                  : committedRecord.execution === 'running'
                    ? '已计入独立运行，仅可更新为已结束或已中止，不可静默退回未执行。'
                    : '首次将实验/计划变更为运行中、已结束或已中止前需显式确认计入运行次数。'}
            </p>
          </div>

          <div className={styles.fieldGroup}>
            <label htmlFor={filingId} className={styles.fieldLabel}>
              归档状态
            </label>
            <select
              id={filingId}
              name="filing"
              className={styles.selectInput}
              value={draft.filing}
              disabled={editorLocked}
              onChange={(e) => {
                if (editorLocked) return
                clearEditFeedback()
                const nextFiling = e.target.value as FilingState
                setDraft((prev) => ({ ...prev, filing: nextFiling }))
              }}
            >
              {FILING_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <p className={styles.sectionHint}>
              当前保存基线：v{committedRecord.version} · 最近更新：{committedRecord.modifiedAt}
            </p>
          </div>
        </div>

        {/* Required confirmExecution Checkbox for First Active Run */}
        {showConfirmExecutionCheckbox ? (
          <div className={styles.fieldGroup} data-testid="confirm-execution-guard">
            <label
              htmlFor={confirmExecutionId}
              className={`${styles.checkboxCard} ${styles.checkboxCardAlert} ${
                confirmExecIssue ? styles.checkboxCardInvalid : ''
              }`}
            >
              <input
                ref={confirmExecutionRef}
                id={confirmExecutionId}
                type="checkbox"
                className={styles.nativeChoice}
                checked={draft.confirmExecution}
                disabled={editorLocked}
                aria-invalid={confirmExecIssue ? 'true' : undefined}
                aria-describedby={confirmExecIssue ? `${confirmExecutionId}-error` : undefined}
                onChange={(e) => {
                  if (editorLocked) return
                  clearEditFeedback()
                  const checked = e.target.checked
                  setDraft((prev) => ({ ...prev, confirmExecution: checked }))
                }}
              />
              <span>
                确认进入实际执行（confirmExecution）：保存后将计入一次独立运行次数，且已执行的运行不可静默退回为未执行。
              </span>
            </label>
            {confirmExecIssue ? (
              <p id={`${confirmExecutionId}-error`} className={styles.fieldError}>
                {confirmExecIssue.message}
              </p>
            ) : null}
          </div>
        ) : null}

        {/* Occurred Date & Precision (Zero Fabrication!) */}
        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>发生日期与精度（绝不推断或伪造日期）</legend>
          <div className={styles.radioRow}>
            {OCCURRED_PRECISION_OPTIONS.map((opt) => (
              <label
                key={opt.value}
                className={`${styles.choiceCard} ${
                  draft.occurred.precision === opt.value ? styles.choiceCardActive : ''
                }`}
              >
                <input
                  type="radio"
                  className={styles.nativeChoice}
                  name={`${idPrefix}-occurred-precision`}
                  value={opt.value}
                  checked={draft.occurred.precision === opt.value}
                  disabled={editorLocked}
                  onChange={() => handleOccurredPrecisionChange(opt.value)}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>

          {draft.occurred.precision === 'unknown' ? (
            <div className={styles.unknownDateBox} data-testid="occurred-unknown-display">
              {UNKNOWN_DATE_LABEL}
            </div>
          ) : (
            <div className={styles.twoColGrid}>
              <div className={styles.fieldGroup}>
                <label htmlFor={occurredDateId} className={styles.fieldLabel}>
                  发生日期（YYYY-MM-DD）
                </label>
                <input
                  ref={occurredDateRef}
                  id={occurredDateId}
                  type="text"
                  inputMode="numeric"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className={styles.textInput}
                  placeholder="例如 2026-04-12"
                  value={draft.occurred.localDate}
                  readOnly={editorLocked}
                  disabled={editorInputsDisabled}
                  aria-invalid={occurredIssue ? 'true' : undefined}
                  aria-describedby={occurredIssue ? `${occurredDateId}-error` : undefined}
                  onChange={(e) => {
                    if (editorLocked) return
                    clearEditFeedback()
                    const val = e.target.value
                    setDraft((prev) => ({
                      ...prev,
                      occurred: { ...prev.occurred, localDate: val },
                    }))
                  }}
                />
              </div>

              {draft.occurred.precision === 'minute' || draft.occurred.precision === 'second' ? (
                <div className={styles.fieldGroup}>
                  <label htmlFor={occurredTimeId} className={styles.fieldLabel}>
                    发生时间（{draft.occurred.precision === 'minute' ? 'HH:MM' : 'HH:MM:SS'}）
                  </label>
                  <input
                    id={occurredTimeId}
                    type="text"
                    inputMode="numeric"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className={styles.textInput}
                    placeholder={
                      draft.occurred.precision === 'minute' ? '例如 22:15' : '例如 22:15:30'
                    }
                    value={draft.occurred.localTime}
                    readOnly={editorLocked}
                    disabled={editorInputsDisabled}
                    aria-invalid={occurredIssue ? 'true' : undefined}
                    onChange={(e) => {
                      if (editorLocked) return
                      clearEditFeedback()
                      const val = e.target.value
                      setDraft((prev) => ({
                        ...prev,
                        occurred: { ...prev.occurred, localTime: val },
                      }))
                    }}
                  />
                </div>
              ) : null}

              <div className={styles.fieldGroup}>
                <label htmlFor={occurredZoneId} className={styles.fieldLabel}>
                  时区（可选，例如 Asia/Shanghai）
                </label>
                <input
                  id={occurredZoneId}
                  type="text"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className={styles.textInput}
                  placeholder="留空或填写 IANA 时区"
                  value={draft.occurred.zone}
                  readOnly={editorLocked}
                  disabled={editorInputsDisabled}
                  onChange={(e) => {
                    if (editorLocked) return
                    clearEditFeedback()
                    const val = e.target.value
                    setDraft((prev) => ({
                      ...prev,
                      occurred: { ...prev.occurred, zone: val },
                    }))
                  }}
                />
              </div>
            </div>
          )}

          {occurredIssue ? (
            <p id={`${occurredDateId}-error`} className={styles.fieldError}>
              {occurredIssue.message}
            </p>
          ) : null}
        </fieldset>

        {/* 8 Closed Optional Modules */}
        <div className={styles.fieldGroup} data-testid="optional-modules-section">
          <div className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>可选模块（空白模块默认收起）</h4>
            <span className={styles.metaText}>
              已展开 {visibleSectionKeys.length} / {SECTION_KEYS.length} 项
            </span>
          </div>

          {visibleSectionKeys.length > 0 ? (
            <div className={styles.moduleList} data-testid="expanded-modules-list">
              {visibleSectionKeys.map((sectionKey, index) => {
                const meta = SECTION_META.find((item) => item.key === sectionKey)
                const label = meta?.label ?? sectionKey
                const textareaId = `${idPrefix}-section-${sectionKey}`
                const secIssue = validationIssues.find(
                  (item) => item.field === `section:${sectionKey}`,
                )
                const isFirst = index === 0
                const isLast = index === visibleSectionKeys.length - 1

                return (
                  <div
                    key={sectionKey}
                    className={styles.moduleCard}
                    data-section-key={sectionKey}
                  >
                    <div className={styles.moduleHeader}>
                      <label htmlFor={textareaId} className={styles.fieldLabel}>
                        {label}
                      </label>
                      {!readOnly ? (
                        <div className={styles.moduleActions}>
                          <button
                            ref={(el) => {
                              if (el) sectionUpRefs.current.set(sectionKey, el)
                              else sectionUpRefs.current.delete(sectionKey)
                            }}
                            type="button"
                            className={styles.ctrlBtn}
                            aria-label={`上移${label}`}
                            disabled={isFirst || editorLocked}
                            onClick={() => handleMoveSection(sectionKey, 'up')}
                          >
                            上移
                          </button>
                          <button
                            ref={(el) => {
                              if (el) sectionDownRefs.current.set(sectionKey, el)
                              else sectionDownRefs.current.delete(sectionKey)
                            }}
                            type="button"
                            className={styles.ctrlBtn}
                            aria-label={`下移${label}`}
                            disabled={isLast || editorLocked}
                            onClick={() => handleMoveSection(sectionKey, 'down')}
                          >
                            下移
                          </button>
                          <button
                            type="button"
                            className={styles.ctrlBtn}
                            aria-label={`清空${label}`}
                            disabled={draft.sections[sectionKey].length === 0 || editorLocked}
                            onClick={() => handleClearSection(sectionKey)}
                          >
                            清空
                          </button>
                          <button
                            type="button"
                            className={styles.ctrlBtn}
                            aria-label={`收起${label}`}
                            disabled={editorLocked}
                            onClick={() => handleCollapseSection(sectionKey)}
                          >
                            收起
                          </button>
                        </div>
                      ) : null}
                    </div>
                    <textarea
                      ref={(el) => {
                        if (el) sectionTextareaRefs.current.set(sectionKey, el)
                        else sectionTextareaRefs.current.delete(sectionKey)
                      }}
                      id={textareaId}
                      name={`section_${sectionKey}`}
                      className={styles.textareaInput}
                      placeholder={meta?.hint}
                      value={draft.sections[sectionKey]}
                      readOnly={editorLocked}
                      disabled={editorInputsDisabled}
                      aria-invalid={secIssue ? 'true' : undefined}
                      aria-describedby={secIssue ? `${textareaId}-error` : undefined}
                      onChange={(e) => {
                        if (editorLocked) return
                        clearEditFeedback()
                        const nextValue = e.target.value
                        setDraft((prev) => ({
                          ...prev,
                          sections: { ...prev.sections, [sectionKey]: nextValue },
                        }))
                      }}
                    />
                    {secIssue ? (
                      <p id={`${textareaId}-error`} className={styles.fieldError}>
                        {secIssue.message}
                      </p>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : (
            <p className={styles.emptyInline}>
              当前未展开可选结构模块；可点击下方「＋ 添加模块」按需启用。
            </p>
          )}

          {collapsedSectionKeys.length > 0 && !readOnly ? (
            <div className={styles.fieldGroup}>
              <p className={styles.sectionHint}>按需添加或展开模块：</p>
              <div className={styles.chipBar} data-testid="collapsed-module-chips">
                {collapsedSectionKeys.map((sectionKey) => {
                  const label = formatSectionLabel(sectionKey)
                  const hasStoredDraft = draft.sections[sectionKey].length > 0
                  return (
                    <button
                      key={sectionKey}
                      ref={(el) => {
                        if (el) sectionChipRefs.current.set(sectionKey, el)
                        else sectionChipRefs.current.delete(sectionKey)
                      }}
                      type="button"
                      className={styles.chipBtn}
                      data-add-section={sectionKey}
                      disabled={editorLocked}
                      onClick={() => handleExpandSection(sectionKey)}
                    >
                      {hasStoredDraft ? `展开 ${label}（已填写）` : `＋ 添加 ${label}`}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>

        {/* Optional Audit Reason */}
        {!readOnly ? (
          <div className={styles.fieldGroup}>
            <label htmlFor={editReasonId} className={styles.fieldLabel}>
              修订说明（可选）
            </label>
            <input
              id={editReasonId}
              type="text"
              className={styles.textInput}
              placeholder="简要说明本次修改原因，将记录在修订历史中"
              value={editReason}
              readOnly={editorLocked}
              disabled={editorInputsDisabled}
              aria-invalid={reasonIssue ? 'true' : undefined}
              aria-describedby={reasonIssue ? `${editReasonId}-error` : undefined}
              onChange={(e) => {
                if (editorLocked) return
                clearEditFeedback()
                setEditReason(e.target.value)
              }}
            />
            {reasonIssue ? (
              <p id={`${editReasonId}-error`} className={styles.fieldError}>
                {reasonIssue.message}
              </p>
            ) : null}
          </div>
        ) : null}

        {/* Form Save Footer */}
        <div className={styles.footer}>
          <div>
            {!onSaveRecord ? (
              <p className={styles.sectionHint} data-testid="no-save-service-notice">
                未接入保存服务，当前修改仅暂留在视图内
              </p>
            ) : pendingRestoredVersion !== null ? (
              <p className={styles.sectionHint}>
                已提交恢复至 v{pendingRestoredVersion}，正等待载入恢复后的正文内容，载入前已禁止保存。
              </p>
            ) : mergeModeOpen ? (
              <p className={styles.sectionHint}>
                逐字段合并模式已打开，请在冲突面板中完成合并保存，或先收起合并面板。
              </p>
            ) : activeConflict !== null ? (
              <p className={styles.sectionHint}>
                存在未解决的版本冲突，请先在上方「版本冲突」面板选择处理方式。
              </p>
            ) : (
              <p className={styles.sectionHint}>
                保存时仅提交实际变更字段并校验基线版本 v{committedRecord.version}。
              </p>
            )}
          </div>
          <div className={styles.footerActions}>
            {dirty && !readOnly && activeConflict === null && pendingRestoredVersion === null ? (
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={editorLocked}
                onClick={handleDiscardLocalEdits}
              >
                放弃未保存修改
              </button>
            ) : null}
            <button
              type="submit"
              className={styles.primaryBtn}
              disabled={!canSaveMainForm}
              data-testid="save-record-btn"
            >
              {saving ? '正在保存…' : '保存修改'}
            </button>
          </div>
        </div>
      </form>

      {/* B. Scientific Domain Claim Dispute Panel (completely independent from VERSION_CONFLICT!) */}
      <section
        className={styles.disputePanel}
        aria-labelledby={disputeHeadingId}
        data-dispute-panel="claim-dispute"
      >
        <div className={styles.cardHeader}>
          <div className={styles.titleRow}>
            <h3 id={disputeHeadingId} className={styles.cardTitle}>
              说法争议（不同来源的科学分歧）
            </h3>
            <span className={`${styles.badge} ${styles.badgeInfo}`}>
              共 {disputes.length} 项
            </span>
          </div>
        </div>

        <p className={styles.sectionHint} data-testid="claim-dispute-policy">
          说法争议记录不同来源的科学分歧；未决争议项不参与汇总比较，保留各方原文依据，绝不静默覆盖。
        </p>

        {disputeNotice ? (
          <div
            className={`${styles.banner} ${styles.bannerSuccess}`}
            data-testid="dispute-notice"
          >
            <p className={styles.bannerText}>{disputeNotice}</p>
          </div>
        ) : null}

        {disputes.length === 0 ? (
          <p className={styles.emptyInline}>当前记录暂无未决或已记录的说法争议。</p>
        ) : (
          <ul role="list" className={styles.disputeList}>
            {disputes.map((dispute) => {
              const statusMeta = formatDisputeStatus(dispute.status)
              const editor = getDisputeEditor(dispute)
              const disputeError = disputeErrors[dispute.id]
              const busy = disputeBusyId === dispute.id
              const manualInputId = `${idPrefix}-dispute-manual-${dispute.id}`
              const reasonInputId = `${idPrefix}-dispute-reason-${dispute.id}`

              return (
                <li
                  key={dispute.id}
                  className={styles.disputeCard}
                  data-dispute-id={dispute.id}
                  data-dispute-status={dispute.status}
                >
                  <div className={styles.itemHeader}>
                    <h4 className={styles.cardTitle}>{dispute.fieldLabel}</h4>
                    <span className={`${styles.badge} ${statusMeta.className}`}>
                      {statusMeta.label}
                    </span>
                  </div>

                  {dispute.status === 'resolved' && dispute.resolvedValue ? (
                    <div className={`${styles.banner} ${styles.bannerSuccess}`}>
                      <p className={styles.bannerTitle}>
                        当前核准值：{dispute.resolvedValue}
                      </p>
                      {dispute.resolutionReason ? (
                        <p className={styles.bannerText}>
                          核准说明：{dispute.resolutionReason}（原始多方说法与原文依据仍完整保留）
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  <ul role="list" className={styles.positionList}>
                    {dispute.positions.map((position) => (
                      <li
                        key={position.id}
                        className={styles.positionCard}
                        data-position-id={position.id}
                      >
                        <div className={styles.positionHeader}>
                          <strong>{position.label}</strong>
                          <span className={styles.positionValue}>{position.value}</span>
                        </div>
                        <p className={styles.metaText}>依据来源：{position.sourceLabel}</p>
                        {position.excerpt ? (
                          <p className={styles.bodyText}>原文摘录：{position.excerpt}</p>
                        ) : null}
                        {position.sourceRef ? (
                          <div className={styles.actionRow}>
                            <button
                              type="button"
                              className={styles.ctrlBtn}
                              disabled={!onInspectSource}
                              aria-label={`查看原文：${position.label}`}
                              onClick={() => onInspectSource?.(position.sourceRef!)}
                            >
                              查看原文
                            </button>
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>

                  {!readOnly ? (
                    <form
                      className={styles.dialogBodyStack}
                      aria-label={`处理说法争议：${dispute.fieldLabel}`}
                      onSubmit={(e) => void handleSubmitDispute(e, dispute)}
                      noValidate
                    >
                      <fieldset className={styles.fieldset}>
                        <legend className={styles.legend}>处理方式（不修改版本冲突状态）</legend>
                        <div className={styles.radioRow}>
                          <label
                            className={`${styles.choiceCard} ${
                              editor.mode === 'choose_position' ? styles.choiceCardActive : ''
                            }`}
                          >
                            <input
                              type="radio"
                              className={styles.nativeChoice}
                              name={`${idPrefix}-dispute-mode-${dispute.id}`}
                              value="choose_position"
                              checked={editor.mode === 'choose_position'}
                              disabled={busy}
                              onChange={() =>
                                updateDisputeEditor(dispute, { mode: 'choose_position' })
                              }
                            />
                            <span>按某方依据核准</span>
                          </label>
                          <label
                            className={`${styles.choiceCard} ${
                              editor.mode === 'manual_value' ? styles.choiceCardActive : ''
                            }`}
                          >
                            <input
                              type="radio"
                              className={styles.nativeChoice}
                              name={`${idPrefix}-dispute-mode-${dispute.id}`}
                              value="manual_value"
                              checked={editor.mode === 'manual_value'}
                              disabled={busy}
                              onChange={() =>
                                updateDisputeEditor(dispute, { mode: 'manual_value' })
                              }
                            />
                            <span>手动录入核准值</span>
                          </label>
                          <label
                            className={`${styles.choiceCard} ${
                              editor.mode === 'defer' ? styles.choiceCardActive : ''
                            }`}
                          >
                            <input
                              type="radio"
                              className={styles.nativeChoice}
                              name={`${idPrefix}-dispute-mode-${dispute.id}`}
                              value="defer"
                              checked={editor.mode === 'defer'}
                              disabled={busy}
                              onChange={() => updateDisputeEditor(dispute, { mode: 'defer' })}
                            />
                            <span>稍后核对</span>
                          </label>
                        </div>
                      </fieldset>

                      {editor.mode === 'choose_position' ? (
                        <fieldset className={styles.fieldset}>
                          <legend className={styles.legend}>选择核准依据方</legend>
                          <div className={styles.radioRow}>
                            {dispute.positions.map((pos) => (
                              <label
                                key={pos.id}
                                className={`${styles.choiceCard} ${
                                  editor.selectedPositionId === pos.id
                                    ? styles.choiceCardActive
                                    : ''
                                }`}
                              >
                                <input
                                  type="radio"
                                  className={styles.nativeChoice}
                                  name={`${idPrefix}-dispute-pos-${dispute.id}`}
                                  value={pos.id}
                                  checked={editor.selectedPositionId === pos.id}
                                  disabled={busy}
                                  onChange={() =>
                                    updateDisputeEditor(dispute, { selectedPositionId: pos.id })
                                  }
                                />
                                <span>
                                  {pos.label}（{pos.value}）
                                </span>
                              </label>
                            ))}
                          </div>
                        </fieldset>
                      ) : null}

                      {editor.mode === 'manual_value' ? (
                        <div className={styles.fieldGroup}>
                          <label htmlFor={manualInputId} className={styles.fieldLabel}>
                            手动核准值
                          </label>
                          <input
                            id={manualInputId}
                            type="text"
                            className={styles.textInput}
                            placeholder="例如 -1.45 V（复测均值）"
                            value={editor.manualValue}
                            disabled={busy}
                            onChange={(e) =>
                              updateDisputeEditor(dispute, { manualValue: e.target.value })
                            }
                          />
                        </div>
                      ) : null}

                      <div className={styles.fieldGroup}>
                        <label htmlFor={reasonInputId} className={styles.fieldLabel}>
                          {editor.mode === 'defer'
                            ? '暂缓说明（可选）'
                            : '核准理由（必填，用于审计留痕）'}
                        </label>
                        <input
                          id={reasonInputId}
                          type="text"
                          className={styles.textInput}
                          placeholder={
                            editor.mode === 'defer'
                              ? '可记录待核查的仪器日志或复测计划'
                              : '说明采信该依据或手动核准的科学理由'
                          }
                          value={editor.reason}
                          disabled={busy}
                          onChange={(e) =>
                            updateDisputeEditor(dispute, { reason: e.target.value })
                          }
                        />
                      </div>

                      {disputeError ? (
                        <p role="alert" className={styles.fieldError}>
                          {disputeError}
                        </p>
                      ) : null}

                      <div className={styles.actionRow}>
                        <button
                          type="submit"
                          className={styles.primaryBtn}
                          disabled={!onResolveDispute || disputeBusyId !== null}
                        >
                          {busy
                            ? '正在提交…'
                            : editor.mode === 'defer'
                              ? '标记为稍后核对'
                              : '确认提交核准'}
                        </button>
                        {!onResolveDispute ? (
                          <span className={styles.sectionHint}>未接入说法争议处理服务</span>
                        ) : null}
                      </div>
                    </form>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {/* C. Always-Readable Original Sources */}
      <section
        className={styles.card}
        aria-labelledby={sourcesHeadingId}
        data-testid="detail-sources-section"
      >
        <div className={styles.cardHeader}>
          <h3 id={sourcesHeadingId} className={styles.cardTitle}>
            原文依据与附件（原文随时可看）
          </h3>
          <span className={styles.badge}>共 {committedRecord.sourceRefs.length} 项</span>
        </div>

        {committedRecord.sourceRefs.length === 0 ? (
          <p className={styles.emptyInline}>当前记录暂未关联原始依据。</p>
        ) : (
          <ul role="list" className={styles.sourceList}>
            {committedRecord.sourceRefs.map((ref) => {
              const key = sourceRefKey(ref)
              const meta = findSourceMeta(sources, ref)
              const displayLabel = meta?.title ?? `原件 ${ref.sourceId.slice(0, 8)}`
              const kindBadgeClass =
                meta?.kind === 'external'
                  ? styles.badgeWarning
                  : meta?.kind === 'managed'
                    ? styles.badgePrimary
                    : styles.badgeInfo

              return (
                <li key={key} className={styles.sourceItem} data-source-id={ref.sourceId}>
                  <div className={styles.itemHeader}>
                    <div className={styles.titleRow}>
                      <strong>{displayLabel}</strong>
                      <code className={styles.mono}>v{ref.version}</code>
                      <span className={`${styles.badge} ${kindBadgeClass}`}>
                        {meta ? formatSourceKind(meta.kind) : '已关联原件'}
                      </span>
                      {ref.locator ? (
                        <span className={`${styles.badge} ${styles.badgeMuted}`}>
                          {formatLocator(ref.locator)}
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className={styles.ctrlBtn}
                      disabled={!onInspectSource}
                      aria-label={`查看原文：${displayLabel}`}
                      onClick={() => onInspectSource?.(ref)}
                    >
                      查看原文
                    </button>
                  </div>

                  {meta?.kind === 'external' ? (
                    <p className={styles.metaText}>
                      外部位置：{meta.locator ?? '未提供位置'}
                      {meta.device ? ` · 设备：${meta.device}` : ''}
                      {meta.checkedAt ? ` · 核验时间：${meta.checkedAt}` : ''}
                    </p>
                  ) : null}
                  {meta?.kind === 'managed' && meta.fileNames && meta.fileNames.length > 0 ? (
                    <p className={styles.metaText}>托管文件：{meta.fileNames.join('、')}</p>
                  ) : null}
                  {meta?.excerpt ? <p className={styles.bodyText}>{meta.excerpt}</p> : null}
                  {meta?.note ? <p className={styles.metaText}>备注：{meta.note}</p> : null}
                </li>
              )
            })}
          </ul>
        )}
        {!onInspectSource && committedRecord.sourceRefs.length > 0 ? (
          <p className={styles.sectionHint}>当前视图未接入原文查看器。</p>
        ) : null}
      </section>

      {/* D. Append-Only Events Timeline */}
      <section
        className={styles.card}
        aria-labelledby={eventsHeadingId}
        data-testid="detail-events-section"
      >
        <div className={styles.cardHeader}>
          <div className={styles.titleRow}>
            <h3 id={eventsHeadingId} className={styles.cardTitle}>
              追加事件与回传时间线
            </h3>
            <span className={styles.badge}>共 {committedRecord.events.length} 条</span>
          </div>
          {!readOnly ? (
            <button
              ref={eventToggleBtnRef}
              type="button"
              className={styles.secondaryBtn}
              aria-expanded={eventComposerOpen}
              disabled={
                !onSaveRecord ||
                pendingRestoredVersion !== null ||
                (!eventComposerOpen && activeConflict !== null)
              }
              onClick={() => {
                setEventComposerOpen((prev) => !prev)
                setEventIssues([])
                setEventError(null)
              }}
            >
              {eventComposerOpen ? '收起追加事件' : '追加事件'}
            </button>
          ) : null}
        </div>

        <p className={styles.sectionHint} data-testid="append-event-policy">
          追加回传/观察/说明不增加运行次数，且已记录的事件只追加不改写。
        </p>

        {!onSaveRecord && !readOnly ? (
          <p className={styles.sectionHint}>未接入保存服务，暂不可提交追加事件。</p>
        ) : pendingRestoredVersion !== null && !readOnly ? (
          <p className={styles.sectionHint}>
            正等待载入恢复后的 v{pendingRestoredVersion} 正文内容，载入前暂不可追加事件。
          </p>
        ) : activeConflict !== null && !readOnly ? (
          <p className={styles.sectionHint}>存在未解决的版本冲突，请先处理冲突后再追加事件。</p>
        ) : null}

        {eventNotice ? (
          <div
            className={`${styles.banner} ${styles.bannerSuccess}`}
            data-testid="event-notice"
          >
            <p className={styles.bannerText}>{eventNotice}</p>
          </div>
        ) : null}

        {eventError ? (
          <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
            <p className={styles.bannerText}>{eventError}</p>
          </div>
        ) : null}

        {eventComposerOpen && !readOnly ? (
          <form
            className={styles.mergeBox}
            aria-label="追加事件表单"
            onSubmit={(e) => void handleSubmitEvent(e)}
            noValidate
          >
            <fieldset className={styles.fieldset}>
              <legend className={styles.legend}>事件类型</legend>
              <div className={styles.radioRow}>
                {EVENT_KIND_OPTIONS.map((opt) => (
                  <label
                    key={opt.value}
                    className={`${styles.choiceCard} ${
                      eventDraft.kind === opt.value ? styles.choiceCardActive : ''
                    }`}
                  >
                    <input
                      type="radio"
                      className={styles.nativeChoice}
                      name={`${idPrefix}-event-kind`}
                      value={opt.value}
                      checked={eventDraft.kind === opt.value}
                      disabled={eventSubmitting}
                      onChange={() =>
                        setEventDraft((prev) => ({
                          ...prev,
                          kind: opt.value as RecordEventKind,
                        }))
                      }
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <fieldset className={styles.fieldset}>
              <legend className={styles.legend}>事件发生时间精度</legend>
              <div className={styles.radioRow}>
                {OCCURRED_PRECISION_OPTIONS.map((opt) => (
                  <label
                    key={opt.value}
                    className={`${styles.choiceCard} ${
                      eventDraft.occurred.precision === opt.value ? styles.choiceCardActive : ''
                    }`}
                  >
                    <input
                      type="radio"
                      className={styles.nativeChoice}
                      name={`${idPrefix}-event-precision`}
                      value={opt.value}
                      checked={eventDraft.occurred.precision === opt.value}
                      disabled={eventSubmitting}
                      onChange={() => handleEventPrecisionChange(opt.value)}
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>

              {eventDraft.occurred.precision === 'unknown' ? (
                <div className={styles.unknownDateBox}>{UNKNOWN_DATE_LABEL}</div>
              ) : (
                <div className={styles.twoColGrid}>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={eventDateId} className={styles.fieldLabel}>
                      事件日期（YYYY-MM-DD）
                    </label>
                    <input
                      id={eventDateId}
                      type="text"
                      inputMode="numeric"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className={styles.textInput}
                      placeholder="例如 2026-04-13"
                      value={eventDraft.occurred.localDate}
                      disabled={eventSubmitting}
                      onChange={(e) => {
                        const val = e.target.value
                        setEventDraft((prev) => ({
                          ...prev,
                          occurred: { ...prev.occurred, localDate: val },
                        }))
                      }}
                    />
                  </div>
                  {eventDraft.occurred.precision === 'minute' ||
                  eventDraft.occurred.precision === 'second' ? (
                    <div className={styles.fieldGroup}>
                      <label htmlFor={eventTimeId} className={styles.fieldLabel}>
                        事件时间（
                        {eventDraft.occurred.precision === 'minute' ? 'HH:MM' : 'HH:MM:SS'}）
                      </label>
                      <input
                        id={eventTimeId}
                        type="text"
                        inputMode="numeric"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        className={styles.textInput}
                        placeholder={
                          eventDraft.occurred.precision === 'minute' ? '例如 09:30' : '例如 09:30:00'
                        }
                        value={eventDraft.occurred.localTime}
                        disabled={eventSubmitting}
                        onChange={(e) => {
                          const val = e.target.value
                          setEventDraft((prev) => ({
                            ...prev,
                            occurred: { ...prev.occurred, localTime: val },
                          }))
                        }}
                      />
                    </div>
                  ) : null}
                  <div className={styles.fieldGroup}>
                    <label htmlFor={eventZoneId} className={styles.fieldLabel}>
                      事件时区（可选）
                    </label>
                    <input
                      id={eventZoneId}
                      type="text"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className={styles.textInput}
                      placeholder="例如 Asia/Shanghai"
                      value={eventDraft.occurred.zone}
                      disabled={eventSubmitting}
                      onChange={(e) => {
                        const val = e.target.value
                        setEventDraft((prev) => ({
                          ...prev,
                          occurred: { ...prev.occurred, zone: val },
                        }))
                      }}
                    />
                  </div>
                </div>
              )}
              {eventOccurredIssue ? (
                <p className={styles.fieldError}>{eventOccurredIssue.message}</p>
              ) : null}
            </fieldset>

            <div className={styles.fieldGroup}>
              <label htmlFor={eventBodyId} className={styles.fieldLabel}>
                事件内容（必填）
              </label>
              <textarea
                ref={eventBodyRef}
                id={eventBodyId}
                className={styles.textareaInput}
                placeholder="填写新增的回传数据、过程观察或补充说明"
                value={eventDraft.body}
                disabled={eventSubmitting}
                aria-invalid={eventBodyIssue ? 'true' : undefined}
                onChange={(e) => {
                  setEventIssues([])
                  const val = e.target.value
                  setEventDraft((prev) => ({ ...prev, body: val }))
                }}
              />
              {eventBodyIssue ? (
                <p className={styles.fieldError}>{eventBodyIssue.message}</p>
              ) : null}
            </div>

            {committedRecord.sourceRefs.length > 0 ? (
              <fieldset className={styles.fieldset}>
                <legend className={styles.legend}>关联本次事件的原件（可选）</legend>
                <div className={styles.radioRow}>
                  {committedRecord.sourceRefs.map((ref) => {
                    const key = sourceRefKey(ref)
                    const meta = findSourceMeta(sources, ref)
                    const checked = eventDraft.selectedSourceKeys.includes(key)
                    return (
                      <label
                        key={key}
                        className={`${styles.choiceCard} ${checked ? styles.choiceCardActive : ''}`}
                      >
                        <input
                          type="checkbox"
                          className={styles.nativeChoice}
                          checked={checked}
                          disabled={eventSubmitting}
                          onChange={(e) => handleToggleEventSourceRef(key, e.target.checked)}
                        />
                        <span>
                          {meta?.title ?? ref.sourceId.slice(0, 8)} (v{ref.version})
                        </span>
                      </label>
                    )
                  })}
                </div>
              </fieldset>
            ) : null}

            <div className={styles.fieldGroup}>
              <label htmlFor={eventReasonId} className={styles.fieldLabel}>
                追加说明（可选）
              </label>
              <input
                id={eventReasonId}
                type="text"
                className={styles.textInput}
                placeholder="例如：电镜表征结果回传"
                value={eventDraft.reason}
                disabled={eventSubmitting}
                onChange={(e) => {
                  const val = e.target.value
                  setEventDraft((prev) => ({ ...prev, reason: val }))
                }}
              />
              {eventReasonIssue ? (
                <p className={styles.fieldError}>{eventReasonIssue.message}</p>
              ) : null}
            </div>

            <div className={styles.actionRow}>
              <button
                type="submit"
                className={styles.primaryBtn}
                disabled={
                  !onSaveRecord ||
                  eventSubmitting ||
                  activeConflict !== null ||
                  pendingRestoredVersion !== null
                }
              >
                {eventSubmitting ? '正在追加…' : '提交追加事件'}
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={eventSubmitting}
                onClick={() => {
                  setEventComposerOpen(false)
                  setEventIssues([])
                  setEventError(null)
                  scheduleFocus({ kind: 'event-toggle' })
                }}
              >
                取消
              </button>
            </div>
          </form>
        ) : null}

        {committedRecord.events.length === 0 ? (
          <p className={styles.emptyInline}>当前记录尚无追加事件。</p>
        ) : (
          <ol role="list" className={styles.eventList}>
            {committedRecord.events.map((ev) => (
              <li key={ev.id} className={styles.eventItem} data-event-id={ev.id}>
                <div className={styles.itemHeader}>
                  <div className={styles.titleRow}>
                    <span className={`${styles.badge} ${styles.badgeInfo}`}>
                      {formatEventKind(ev.kind)}
                    </span>
                    <span className={styles.metaText}>{formatOccurred(ev.occurred)}</span>
                  </div>
                  <span className={styles.metaText}>记录于 {ev.recordedAt}</span>
                </div>
                <p className={styles.bodyText}>{ev.body}</p>
                {ev.sourceRefs && ev.sourceRefs.length > 0 ? (
                  <div className={styles.actionRow}>
                    {ev.sourceRefs.map((ref) => {
                      const meta = findSourceMeta(sources, ref)
                      const label = meta?.title ?? ref.sourceId.slice(0, 8)
                      return (
                        <button
                          key={sourceRefKey(ref)}
                          type="button"
                          className={styles.ctrlBtn}
                          disabled={!onInspectSource}
                          aria-label={`查看事件原文：${label}`}
                          onClick={() => onInspectSource?.(ref)}
                        >
                          查看原文：{label}
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      {/* E. Revision History & Restore */}
      <section
        ref={revisionsSectionRef}
        className={styles.card}
        aria-labelledby={revisionsHeadingId}
        data-testid="detail-revisions-section"
      >
        <div className={styles.cardHeader}>
          <h3 id={revisionsHeadingId} className={styles.cardTitle}>
            修订历史与恢复旧版
          </h3>
          <span className={styles.badge}>共 {revisions.length} 条</span>
        </div>

        {revisions.length === 0 ? (
          <p className={styles.emptyInline}>暂无更多历史修订摘要。</p>
        ) : (
          <ol role="list" className={styles.revisionList}>
            {revisions.map((rev) => {
              const isCurrent = rev.version === committedRecord.version
              return (
                <li
                  key={rev.revisionId}
                  className={styles.revisionItem}
                  data-revision-version={rev.version}
                >
                  <div className={styles.itemHeader}>
                    <div className={styles.titleRow}>
                      <code className={styles.mono}>v{rev.version}</code>
                      <strong>{rev.authorLabel}</strong>
                      {isCurrent ? (
                        <span className={`${styles.badge} ${styles.badgePrimary}`}>当前版本</span>
                      ) : null}
                    </div>
                    {!isCurrent && !readOnly ? (
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        disabled={!onRestoreRevision || restoring || pendingRestoredVersion !== null}
                        aria-label={`恢复到此版本 v${rev.version}`}
                        onClick={(e) => handleOpenRestoreDialog(rev, e.currentTarget)}
                      >
                        恢复到此版本
                      </button>
                    ) : null}
                  </div>
                  <p className={styles.metaText}>
                    时间：{rev.createdAt} · 修订原因：{rev.reason && rev.reason.trim().length > 0 ? rev.reason : '未填写'}
                  </p>
                  {rev.summary ? <p className={styles.bodyText}>{rev.summary}</p> : null}
                </li>
              )
            })}
          </ol>
        )}

        {pendingRestoredVersion !== null && !readOnly ? (
          <p className={styles.sectionHint}>
            正等待载入恢复后的 v{pendingRestoredVersion} 正文内容，载入前已禁止继续恢复其他版本。
          </p>
        ) : null}

        {!onRestoreRevision && revisions.some((r) => r.version !== committedRecord.version) && !readOnly ? (
          <p className={styles.sectionHint}>当前视图未接入版本恢复服务。</p>
        ) : null}
      </section>

      {/* Restore Revision Confirmation Dialog */}
      <Dialog
        open={restoreDialog !== null}
        title={restoreDialog ? `恢复至历史版本 v${restoreDialog.revision.version}` : '恢复历史版本'}
        description={
          restoreDialog
            ? dirty
              ? `将基于当前版本 v${committedRecord.version} 创建恢复修订（不会删除已有历史记录），且会放弃当前未保存的本机修改。`
              : `将基于当前版本 v${committedRecord.version} 创建恢复修订（不会删除已有历史记录）。`
            : undefined
        }
        onClose={handleCloseRestoreDialog}
        dismissible={!restoring}
        initialFocusRef={cancelRestoreBtnRef}
        returnFocusTo={restoreDialog?.trigger ?? null}
        getFallbackFocusTarget={() => {
          if (pendingRestoreReloadBtnRef.current && !pendingRestoreReloadBtnRef.current.disabled) {
            return pendingRestoreReloadBtnRef.current
          }
          if (pendingRestoreBannerRef.current?.isConnected) {
            return pendingRestoreBannerRef.current
          }
          const nextBtn = revisionsSectionRef.current?.querySelector<HTMLButtonElement>(
            'button:not([disabled])',
          )
          if (nextBtn) return nextBtn
          if (bodyRef.current && !bodyRef.current.disabled) return bodyRef.current
          return headingRef.current
        }}
        footer={
          <div className={styles.dialogFooterActions}>
            <button
              ref={cancelRestoreBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={restoring}
              onClick={handleCloseRestoreDialog}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={restoring || (dirty && !confirmDiscardForRestore)}
              onClick={() => void handleConfirmRestore()}
            >
              {restoring ? '正在恢复…' : '确认恢复此版本'}
            </button>
          </div>
        }
      >
        <div className={styles.dialogBodyStack}>
          {restoreDialog ? (
            <p className={styles.metaText}>
              目标修订：{restoreDialog.revision.authorLabel} · {restoreDialog.revision.createdAt}
            </p>
          ) : null}
          {restoreDialog && dirty ? (
            <div className={styles.dialogBodyStack}>
              <div
                role="alert"
                className={`${styles.banner} ${styles.bannerWarning}`}
                data-testid="restore-unsaved-warning"
              >
                <p className={styles.bannerTitle}>当前存在未保存的本机修改</p>
                <p className={styles.bannerText}>
                  恢复至历史版本 v{restoreDialog.revision.version} 将放弃当前记录中所有未保存的本机修改（不会删除已有历史记录）。
                </p>
              </div>
              <label
                htmlFor={restoreDiscardConfirmId}
                className={`${styles.checkboxCard} ${styles.checkboxCardAlert}`}
              >
                <input
                  id={restoreDiscardConfirmId}
                  type="checkbox"
                  className={styles.nativeChoice}
                  checked={confirmDiscardForRestore}
                  disabled={restoring}
                  onChange={(e) => {
                    setConfirmDiscardForRestore(e.target.checked)
                    if (restoreError) setRestoreError(null)
                  }}
                />
                <span>
                  确认放弃当前未保存修改并恢复至 v{restoreDialog.revision.version}
                </span>
              </label>
            </div>
          ) : null}
          <div className={styles.fieldGroup}>
            <label htmlFor={restoreReasonId} className={styles.fieldLabel}>
              恢复原因（必填，1 至 4096 个字符）
            </label>
            <textarea
              ref={restoreReasonRef}
              id={restoreReasonId}
              className={styles.textareaInput}
              placeholder="请填写需要恢复到此历史版本的审计说明"
              value={restoreReason}
              disabled={restoring}
              aria-invalid={restoreError ? 'true' : undefined}
              aria-describedby={restoreError ? `${restoreReasonId}-error` : undefined}
              onChange={(e) => {
                setRestoreReason(e.target.value)
                if (restoreError) setRestoreError(null)
              }}
            />
            {restoreError ? (
              <p id={`${restoreReasonId}-error`} role="alert" className={styles.fieldError}>
                {restoreError}
              </p>
            ) : null}
          </div>
        </div>
      </Dialog>

      {/* Single polite live status announcer */}
      <div
        className="eln-visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="detail-live-status"
      >
        {announcement.text}
      </div>
    </section>
  )
}
