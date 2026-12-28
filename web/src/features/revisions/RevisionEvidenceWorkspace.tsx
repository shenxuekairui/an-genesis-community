import {
  useCallback,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import type { SaveState } from '../../../../contracts/core.ts'
import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import {
  buildThreeWayRevisionDiff,
  dedupeSourceRefs,
  resolvePinnedSourceRef,
  type FieldResolutionChoice,
  type PageImageGeometry,
  type PendingRevisionSubmissionResult,
  type RevisionDiffFieldKey,
  type SubsequentRevisionSummary,
} from '../../../../modules/evidence/index.ts'
import { SaveStatus } from '../../ui/index.ts'
import { EvidenceLocatorPanel } from './EvidenceLocatorPanel.tsx'
import { RevisionDiffPanel } from './RevisionDiffPanel.tsx'
import {
  buildActiveConflictSignature,
  buildRevisionScopeIdentity,
  isAbortLikeError,
  normalizeRevisionError,
  validateCreateMutationReceipt,
  validatePatchMutationReceipt,
} from './revision-controller.ts'
import type {
  ActiveRevisionConflict,
  RevisionEvidenceWorkspaceProps,
  RevisionEvidenceWorkspaceStateSnapshot,
} from './types.ts'
import styles from './revisions.module.css'

type WorkspaceTab = 'evidence' | 'revisions'

type InternalWorkspaceState = {
  readonly scopeIdentity: string
  readonly scopeGeneration: number
  readonly committedRecord: RecordDetail
  readonly maxSeenVersion: number
  readonly activeTab: WorkspaceTab
  readonly inspection?: { readonly record: RecordDetail, readonly ref: SourceRef } | undefined
  readonly createdSourceRefs: readonly SourceRef[]
  readonly activeConflict: ActiveRevisionConflict | null
  readonly activeConflictSig: string
  readonly pendingNewerConflict: ActiveRevisionConflict | null
  readonly fieldChoices: Readonly<Partial<Record<RevisionDiffFieldKey, FieldResolutionChoice>>>
  readonly customTexts: Readonly<Partial<Record<RevisionDiffFieldKey, string>>>
  readonly confirmExecution: boolean
  readonly auditReason: string
  readonly submitting: boolean
  readonly localSaveState: SaveState | null
  readonly errorMessage: string | null
  readonly statusNotice: string | null
  readonly lastPropConflictSig: string
}

function notifyObserverSafely(callback: () => void): void {
  try {
    callback()
  } catch {
    // Observer errors must never roll back or falsify committed server receipts or workspace state.
  }
}

function collectPreservedEvents(
  committedEvents: RecordDetail['events'],
  conflictCurrentEvents: RecordDetail['events'] | undefined,
): readonly RecordDetail['events'][number][] {
  const byId = new Map<string, RecordDetail['events'][number]>()
  for (const ev of committedEvents) {
    byId.set(ev.id, ev)
  }
  for (const ev of conflictCurrentEvents ?? []) {
    if (!byId.has(ev.id)) {
      byId.set(ev.id, ev)
    }
  }
  return Array.from(byId.values())
}

function isCountedExecutionForKind(
  kind: RecordDetail['kind'],
  execution: RecordDetail['execution'],
): boolean {
  return (
    (kind === 'experiment' || kind === 'plan') &&
    (execution === 'running' || execution === 'ended' || execution === 'aborted')
  )
}

function mergeSubsequentRevisions(
  first: readonly SubsequentRevisionSummary[] | undefined,
  second: readonly SubsequentRevisionSummary[] | undefined,
): readonly SubsequentRevisionSummary[] {
  const byVersion = new Map<number, SubsequentRevisionSummary>()
  for (const rev of first ?? []) {
    byVersion.set(rev.version, rev)
  }
  for (const rev of second ?? []) {
    byVersion.set(rev.version, rev)
  }
  return Array.from(byVersion.values()).sort((a, b) => a.version - b.version)
}

function preserveTrueCommonAncestor(
  previous: ActiveRevisionConflict,
  incoming: ActiveRevisionConflict,
  keepPreviousLocal: boolean,
): ActiveRevisionConflict {
  const mergedRevisions = mergeSubsequentRevisions(
    previous.subsequentRevisions,
    incoming.subsequentRevisions,
  )
  const effectiveLocal = keepPreviousLocal ? previous.local : incoming.local
  if (incoming.baseVersion > previous.baseVersion) {
    return {
      ...incoming,
      baseVersion: previous.baseVersion,
      base: previous.base,
      local: effectiveLocal,
      subsequentRevisions: mergedRevisions,
    }
  }
  return {
    ...incoming,
    local: effectiveLocal,
    subsequentRevisions: mergedRevisions,
  }
}

function createInitialState(
  scopeIdentity: string,
  scopeGeneration: number,
  record: RecordDetail,
  activeConflict: ActiveRevisionConflict | null,
  initialTab: WorkspaceTab | undefined,
): InternalWorkspaceState {
  const sig = buildActiveConflictSignature(activeConflict)
  return {
    scopeIdentity,
    scopeGeneration,
    committedRecord: record,
    maxSeenVersion: Math.max(record.version, activeConflict?.currentVersion ?? 0),
    activeTab: initialTab ?? (activeConflict ? 'revisions' : 'evidence'),
    createdSourceRefs: [],
    activeConflict,
    activeConflictSig: sig,
    pendingNewerConflict: null,
    fieldChoices: {},
    customTexts: {},
    confirmExecution: false,
    auditReason: '',
    submitting: false,
    localSaveState: null,
    errorMessage: null,
    statusNotice: null,
    lastPropConflictSig: sig,
  }
}

export function RevisionEvidenceWorkspace({
  scopeKey,
  record,
  displayCode,
  title,
  sourceVersions = [],
  pageAssets = [],
  revisions = [],
  activeConflict = null,
  port = null,
  initialTab,
  readOnly = false,
  offline = false,
  saveState,
  controllerRef,
  onSourceRefCreated,
  onInspectPinnedRef,
  onConflictResolved,
}: RevisionEvidenceWorkspaceProps) {
  const baseId = useId()
  const scopeIdentity = buildRevisionScopeIdentity(scopeKey, record.recordId)
  const propConflict =
    activeConflict && activeConflict.recordId === record.recordId ? activeConflict : null
  const propConflictSig = buildActiveConflictSignature(propConflict)

  const [state, setState] = useState<InternalWorkspaceState>(() =>
    createInitialState(scopeIdentity, 1, record, propConflict, initialTab),
  )

  const scopeEpochRef = useRef<number>(1)
  const lastScopeIdentityRef = useRef<string>(scopeIdentity)
  const activeAbortRef = useRef<AbortController | null>(null)
  const activeRequestSeqRef = useRef<number>(0)
  const liveStateRef = useRef<InternalWorkspaceState>(state)
  const liveHandleBindingRef = useRef<{
    identity: string
    generation: number
    mounted: boolean
  }>({
    identity: state.scopeIdentity,
    generation: state.scopeGeneration,
    mounted: true,
  })
  const tabRefs = useRef<Record<WorkspaceTab, HTMLButtonElement | null>>({
    evidence: null,
    revisions: null,
  })

  // Synchronous scope reset on account/record identity switch (prevents cross-scope leaks)
  if (state.scopeIdentity !== scopeIdentity) {
    setState(
      createInitialState(scopeIdentity, state.scopeGeneration + 1, record, propConflict, initialTab),
    )
  } else {
    // Same scope: react cleanly to parent prop updates without mutating refs during render
    const effectiveMaxSeen = Math.max(state.maxSeenVersion, record.version)
    if (record.version > state.committedRecord.version) {
      setState((prev) => ({
        ...prev,
        committedRecord: record,
        maxSeenVersion: Math.max(prev.maxSeenVersion, record.version),
      }))
    }
    if (propConflictSig !== state.lastPropConflictSig) {
      if (propConflict === null) {
        setState((prev) => ({
          ...prev,
          activeConflict: null,
          activeConflictSig: 'none',
          pendingNewerConflict: null,
          lastPropConflictSig: 'none',
          localSaveState: prev.submitting ? prev.localSaveState : null,
        }))
      } else if (propConflict.currentVersion >= effectiveMaxSeen) {
        const hasProgress =
          state.activeConflict !== null &&
          (Object.keys(state.fieldChoices).length > 0 ||
            Object.keys(state.customTexts).length > 0)
        const versionAdvanced =
          state.activeConflict !== null &&
          propConflict.currentVersion > state.activeConflict.currentVersion
        const reconciledPropConflict =
          state.activeConflict && versionAdvanced
            ? preserveTrueCommonAncestor(state.activeConflict, propConflict, false)
            : propConflict

        if (versionAdvanced && (hasProgress || state.submitting)) {
          setState((prev) => ({
            ...prev,
            maxSeenVersion: Math.max(
              prev.maxSeenVersion,
              effectiveMaxSeen,
              reconciledPropConflict.currentVersion,
            ),
            pendingNewerConflict:
              prev.pendingNewerConflict &&
              prev.pendingNewerConflict.currentVersion > reconciledPropConflict.currentVersion
                ? prev.pendingNewerConflict
                : reconciledPropConflict,
            lastPropConflictSig: propConflictSig,
            localSaveState: prev.submitting ? prev.localSaveState : null,
            errorMessage: null,
          }))
        } else {
          // Even on the same currentVersion, genuine snapshot content change (e.g., local.body updated)
          // MUST clear stale fieldChoices to require explicit re-confirmation while preserving customTexts!
          // (Equal structuredClone has identical propConflictSig and never enters this branch.)
          const hadChoices = Object.keys(state.fieldChoices).length > 0
          setState((prev) => ({
            ...prev,
            maxSeenVersion: Math.max(
              prev.maxSeenVersion,
              effectiveMaxSeen,
              reconciledPropConflict.currentVersion,
            ),
            activeConflict: reconciledPropConflict,
            activeConflictSig: buildActiveConflictSignature(reconciledPropConflict),
            pendingNewerConflict: null,
            lastPropConflictSig: propConflictSig,
            fieldChoices: {},
            localSaveState: prev.submitting ? prev.localSaveState : null,
            errorMessage: null,
            statusNotice:
              !versionAdvanced && hadChoices
                ? `冲突快照内容已更新（v${reconciledPropConflict.currentVersion}），已保留您填写的合并文本并清空旧选择，请重新确认后再提交。`
                : prev.statusNotice,
          }))
        }
      } else {
        // Stale lower-version conflict prop ignored monotonically
        setState((prev) => ({
          ...prev,
          maxSeenVersion: Math.max(prev.maxSeenVersion, effectiveMaxSeen),
          lastPropConflictSig: propConflictSig,
        }))
      }
    }
  }

  // Track mounted lifetime exclusively in unmount-only layout effect so scope switches
  // never brick the new scope's imperative handle!
  useLayoutEffect(() => {
    liveHandleBindingRef.current = {
      ...liveHandleBindingRef.current,
      mounted: true,
    }
    return () => {
      liveHandleBindingRef.current = {
        ...liveHandleBindingRef.current,
        mounted: false,
      }
    }
  }, [])

  useLayoutEffect(() => {
    liveStateRef.current = state
    liveHandleBindingRef.current = {
      identity: state.scopeIdentity,
      generation: state.scopeGeneration,
      mounted: true,
    }
  }, [state])

  // Synchronously abort in-flight requests on scopeIdentity change or unmount (commit-time, zero microtask race!)
  useLayoutEffect(() => {
    lastScopeIdentityRef.current = scopeIdentity
    scopeEpochRef.current += 1
    activeRequestSeqRef.current += 1
    return () => {
      scopeEpochRef.current += 1
      activeRequestSeqRef.current += 1
      activeAbortRef.current?.abort()
      activeAbortRef.current = null
    }
  }, [scopeIdentity])

  const effectiveSourceRefs = useMemo(
    () => dedupeSourceRefs([...state.committedRecord.sourceRefs, ...state.createdSourceRefs]),
    [state.committedRecord.sourceRefs, state.createdSourceRefs],
  )

  const currentDiff = useMemo(() => {
    if (!state.activeConflict) return null
    return buildThreeWayRevisionDiff({
      recordId: state.activeConflict.recordId,
      recordKind: state.committedRecord.kind,
      baseVersion: state.activeConflict.baseVersion,
      currentVersion: state.activeConflict.currentVersion,
      base: state.activeConflict.base,
      local: state.activeConflict.local,
      current: state.activeConflict.current,
      subsequentRevisions: state.activeConflict.subsequentRevisions ?? revisions,
    })
  }, [state.activeConflict, state.committedRecord.kind, revisions])

  const unresolvedConflictKeys = useMemo(() => {
    if (!currentDiff || !currentDiff.ok) return [] as readonly RevisionDiffFieldKey[]
    return currentDiff.conflictKeys.filter((key) => state.fieldChoices[key] === undefined)
  }, [currentDiff, state.fieldChoices])

  const highWaterVersion = Math.max(
    state.committedRecord.version,
    state.maxSeenVersion,
    state.pendingNewerConflict?.currentVersion ?? 0,
  )

  const conflictSupersededVersion =
    state.activeConflict !== null && highWaterVersion > state.activeConflict.currentVersion
      ? highWaterVersion
      : null

  const effectiveSaveState: SaveState = useMemo(() => {
    if (state.localSaveState) return state.localSaveState
    if (state.activeConflict) {
      return {
        state: 'conflict',
        baseVersion: state.activeConflict.baseVersion,
        currentVersion: Math.max(highWaterVersion, state.activeConflict.currentVersion),
      }
    }
    return saveState ?? { state: 'synced' }
  }, [state.localSaveState, state.activeConflict, highWaterVersion, saveState])

  const getStateSnapshot = useCallback((): RevisionEvidenceWorkspaceStateSnapshot => {
    return {
      scopeIdentity: state.scopeIdentity,
      recordId: state.committedRecord.recordId,
      committedVersion: state.committedRecord.version,
      activeTab: state.activeTab,
      hasActiveConflict: state.activeConflict !== null,
      conflictBaseVersion: state.activeConflict?.baseVersion ?? null,
      conflictCurrentVersion: state.activeConflict?.currentVersion ?? null,
      unresolvedConflictKeys,
      fieldChoices: state.fieldChoices,
      staleConflictPending:
        state.pendingNewerConflict !== null || conflictSupersededVersion !== null,
      submitting: state.submitting,
      saveState: effectiveSaveState,
      createdSourceRefsCount: state.createdSourceRefs.length,
      errorMessage: state.errorMessage,
    }
  }, [state, unresolvedConflictKeys, conflictSupersededVersion, effectiveSaveState])

  const boundHandleIdentity = state.scopeIdentity
  const boundHandleGeneration = state.scopeGeneration

  useImperativeHandle(
    controllerRef,
    () => {
      const isHandleCurrent = (): boolean => {
        const live = liveHandleBindingRef.current
        return (
          live.mounted &&
          live.identity === boundHandleIdentity &&
          live.generation === boundHandleGeneration
        )
      }

      return {
        getState: getStateSnapshot,
        focusPanel: (panel) => {
          if (!isHandleCurrent()) return
          setState((prev) => {
            if (
              prev.scopeIdentity !== boundHandleIdentity ||
              prev.scopeGeneration !== boundHandleGeneration
            ) {
              return prev
            }
            return { ...prev, activeTab: panel, inspection: undefined }
          })
          if (isHandleCurrent()) {
            tabRefs.current[panel]?.focus()
          }
        },
        inspectSourceRef: (ref) => {
          if (!isHandleCurrent()) return
          setState((prev) => {
            if (
              prev.scopeIdentity !== boundHandleIdentity ||
              prev.scopeGeneration !== boundHandleGeneration
            ) {
              return prev
            }
            return { ...prev, activeTab: 'evidence', inspection: { record, ref } }
          })
          if (onInspectPinnedRef && isHandleCurrent()) {
            const geometries: PageImageGeometry[] = pageAssets
              .filter((asset) => asset.sourceId === ref.sourceId && asset.version === ref.version)
              .map((asset) => ({
                page: asset.page,
                rawWidth: asset.rawWidth,
                rawHeight: asset.rawHeight,
                orientation: asset.orientation,
              }))
            const resolved = resolvePinnedSourceRef(ref, sourceVersions, {
              contextCodePoints: 18,
              pageGeometries: geometries,
            })
            notifyObserverSafely(() => onInspectPinnedRef(ref, resolved))
          }
        },
        openConflictDiff: () => {
          if (!isHandleCurrent()) return
          setState((prev) => {
            if (
              prev.scopeIdentity !== boundHandleIdentity ||
              prev.scopeGeneration !== boundHandleGeneration
            ) {
              return prev
            }
            return { ...prev, activeTab: 'revisions', inspection: undefined }
          })
        },
      }
    },
    [
      boundHandleIdentity,
      boundHandleGeneration,
      getStateSnapshot,
      onInspectPinnedRef,
      pageAssets,
      record,
      sourceVersions,
    ],
  )

  const handleMainTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: WorkspaceTab) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const next: WorkspaceTab = current === 'evidence' ? 'revisions' : 'evidence'
    setState((prev) => ({ ...prev, activeTab: next, inspection: undefined }))
    tabRefs.current[next]?.focus()
  }

  const handleCreateSourceRef = (ref: SourceRef) => {
    if (readOnly) return
    setState((prev) => ({
      ...prev,
      createdSourceRefs: dedupeSourceRefs([...prev.createdSourceRefs, ref]),
    }))
    if (onSourceRefCreated) {
      notifyObserverSafely(() => onSourceRefCreated(ref))
    }
  }

  const handleInspectPinnedRef = useCallback(
    (ref: SourceRef, resolved: ReturnType<typeof resolvePinnedSourceRef>) => {
      if (onInspectPinnedRef) {
        notifyObserverSafely(() => onInspectPinnedRef(ref, resolved))
      }
    },
    [onInspectPinnedRef],
  )

  const handleLoadPendingNewerConflict = () => {
    setState((prev) => {
      if (!prev.pendingNewerConflict) return prev
      const nextConflict = prev.pendingNewerConflict

      // Clear all prior fieldChoices so no stale override on a remote_only or newly-changed v3
      // field survives unseen, while ALWAYS preserving user-authored customTexts!
      return {
        ...prev,
        activeConflict: nextConflict,
        activeConflictSig: buildActiveConflictSignature(nextConflict),
        pendingNewerConflict: null,
        fieldChoices: {},
        localSaveState: null,
        errorMessage: null,
        statusNotice: `已载入服务器最新 v${nextConflict.currentVersion} 差异，已保留您填写的合并文本，请重新核对并选择各项裁决。`,
      }
    })
  }

  const handleSubmitSubmission = async (
    submission: Extract<PendingRevisionSubmissionResult, { ok: true }>,
  ) => {
    if (readOnly) {
      setState((prev) => ({
        ...prev,
        errorMessage: normalizeRevisionError({ code: 'READ_ONLY' }, 'patch_conflict').message,
      }))
      return
    }

    if (submission.kind === 'adopt_server' || submission.kind === 'no_op') {
      const liveNow = liveStateRef.current
      const liveHighWater = Math.max(
        liveNow.committedRecord.version,
        liveNow.maxSeenVersion,
        liveNow.pendingNewerConflict?.currentVersion ?? 0,
      )
      if (
        liveNow.pendingNewerConflict !== null ||
        submission.targetVersion < liveHighWater
      ) {
        setState((prev) => ({
          ...prev,
          errorMessage: `记录已推进至 v${liveHighWater}，禁止采用过期版本 v${submission.targetVersion}；请先刷新或载入最新差异。`,
        }))
        return
      }

      const targetRecord: RecordDetail = {
        ...state.committedRecord,
        version: submission.targetVersion,
        body: submission.resolvedSnapshot.body,
        sections: { ...submission.resolvedSnapshot.sections },
        occurred: { ...submission.resolvedSnapshot.occurred },
        execution: submission.resolvedSnapshot.execution,
        filing: submission.resolvedSnapshot.filing,
        sourceRefs: dedupeSourceRefs(submission.resolvedSnapshot.sourceRefs),
        relatedIds: [...submission.resolvedSnapshot.relatedIds],
        ...(submission.resolvedSnapshot.runId !== undefined
          ? { runId: submission.resolvedSnapshot.runId }
          : {}),
        ...(submission.resolvedSnapshot.events !== undefined
          ? { events: [...submission.resolvedSnapshot.events] }
          : {}),
      }
      setState((prev) => ({
        ...prev,
        committedRecord: targetRecord,
        maxSeenVersion: Math.max(prev.maxSeenVersion, submission.targetVersion),
        activeConflict: null,
        activeConflictSig: 'none',
        pendingNewerConflict: null,
        fieldChoices: {},
        customTexts: {},
        confirmExecution: false,
        auditReason: '',
        localSaveState: { state: 'synced' },
        errorMessage: null,
        statusNotice:
          submission.kind === 'adopt_server'
            ? `已采用服务器版本 v${submission.targetVersion}，冲突已解除。`
            : `所选方案与服务器 v${submission.targetVersion} 完全一致，无需额外写入。`,
      }))
      if (onConflictResolved) {
        notifyObserverSafely(() =>
          onConflictResolved(
            submission.kind === 'adopt_server'
              ? {
                  strategy: 'adopt_server',
                  recordId: state.committedRecord.recordId,
                  targetVersion: submission.targetVersion,
                  resolvedSnapshot: submission.resolvedSnapshot,
                }
              : {
                  strategy: 'no_op',
                  recordId: state.committedRecord.recordId,
                  targetVersion: submission.targetVersion,
                  resolvedSnapshot: submission.resolvedSnapshot,
                },
          ),
        )
      }
      return
    }

    if (offline) {
      setState((prev) => ({
        ...prev,
        errorMessage: normalizeRevisionError({ code: 'OFFLINE' }, 'patch_conflict').message,
      }))
      return
    }

    const requestEpoch = scopeEpochRef.current
    const requestScope = scopeIdentity
    const requestSeq = activeRequestSeqRef.current + 1
    activeRequestSeqRef.current = requestSeq
    const controller = new AbortController()
    activeAbortRef.current?.abort()
    activeAbortRef.current = controller

    const knownRevisionIds = Array.from(
      new Set<string>([
        state.committedRecord.revisionId,
        ...revisions.map((r) => r.revisionId),
        ...(state.activeConflict?.subsequentRevisions ?? []).map((r) => r.revisionId),
      ]),
    )
    const knownExistingRunId =
      state.committedRecord.runId ??
      state.activeConflict?.current.runId ??
      state.activeConflict?.base?.runId

    if (submission.kind === 'save_as_new') {
      if (!port?.createRecord) {
        setState((prev) => ({
          ...prev,
          errorMessage: normalizeRevisionError({ code: 'NO_WRITE_PORT' }, 'save_as_new').message,
        }))
        return
      }
      setState((prev) => ({
        ...prev,
        submitting: true,
        localSaveState: { state: 'syncing' },
        errorMessage: null,
        statusNotice: null,
      }))
      let createdReceiptForObserver: { createdRecordId: string } | null = null
      try {
        const rawReceipt = await port.createRecord(submission.createPayload, controller.signal)
        if (
          controller.signal.aborted ||
          activeRequestSeqRef.current !== requestSeq ||
          scopeEpochRef.current !== requestEpoch ||
          lastScopeIdentityRef.current !== requestScope
        ) {
          return
        }
        const expectCountedNewRun = isCountedExecutionForKind(
          submission.createPayload.kind,
          submission.createPayload.execution ?? 'draft',
        )
        const forbiddenCreateRecordIds = Array.from(
          new Set<string>([
            state.committedRecord.recordId,
            ...state.committedRecord.relatedIds,
            ...(submission.createPayload.relatedIds ?? []),
          ]),
        )
        const checked = validateCreateMutationReceipt(rawReceipt, {
          forbiddenRecordIds: forbiddenCreateRecordIds,
          forbiddenRevisionIds: knownRevisionIds,
          ...(knownExistingRunId !== undefined ? { forbiddenRunIds: [knownExistingRunId] } : {}),
          expectCountedRun: expectCountedNewRun,
        })
        if (!checked.ok) {
          setState((prev) => {
            if (prev.scopeIdentity !== requestScope) return prev
            return {
              ...prev,
              submitting: false,
              localSaveState: { state: 'failed', code: checked.code, localCopy: true },
              errorMessage: checked.message,
            }
          })
          return
        }
        setState((prev) => {
          if (prev.scopeIdentity !== requestScope) return prev
          return {
            ...prev,
            submitting: false,
            localSaveState: prev.activeConflict ? null : { state: 'synced' },
            errorMessage: null,
            statusNotice: `已将本机版本另存为独立新记录（${checked.receipt.recordId.slice(0, 8)}… · v${checked.receipt.version}），原记录冲突版本均完整保留。`,
          }
        })
        createdReceiptForObserver = { createdRecordId: checked.receipt.recordId }
      } catch (err) {
        if (
          controller.signal.aborted ||
          activeRequestSeqRef.current !== requestSeq ||
          scopeEpochRef.current !== requestEpoch ||
          lastScopeIdentityRef.current !== requestScope
        ) {
          return
        }
        const mapped = normalizeRevisionError(
          isAbortLikeError(err) ? { code: 'NETWORK_INTERRUPTED' } : err,
          'save_as_new',
        )
        setState((prev) => {
          if (prev.scopeIdentity !== requestScope) return prev
          return {
            ...prev,
            submitting: false,
            localSaveState: { state: 'failed', code: mapped.code, localCopy: true },
            errorMessage: mapped.message,
          }
        })
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null
        }
      }
      if (createdReceiptForObserver && onConflictResolved) {
        const createdRecordId = createdReceiptForObserver.createdRecordId
        notifyObserverSafely(() =>
          onConflictResolved({
            strategy: 'save_as_new',
            sourceRecordId: state.committedRecord.recordId,
            createdRecordId,
            createPayload: submission.createPayload,
          }),
        )
      }
      return
    }

    // submission.kind === 'patch'
    const liveBeforePatch = liveStateRef.current
    const highWaterBeforePatch = Math.max(
      liveBeforePatch.committedRecord.version,
      liveBeforePatch.maxSeenVersion,
      liveBeforePatch.pendingNewerConflict?.currentVersion ?? 0,
    )
    if (
      liveBeforePatch.pendingNewerConflict !== null ||
      submission.targetVersion < highWaterBeforePatch
    ) {
      setState((prev) => ({
        ...prev,
        errorMessage: `服务器已推进至 v${highWaterBeforePatch}，禁止提交过期基线 v${submission.targetVersion} 的合并修订。`,
      }))
      return
    }

    if (!port?.patchRecord) {
      setState((prev) => ({
        ...prev,
        errorMessage: normalizeRevisionError({ code: 'NO_WRITE_PORT' }, 'patch_conflict').message,
      }))
      return
    }

    setState((prev) => ({
      ...prev,
      submitting: true,
      localSaveState: { state: 'syncing' },
      errorMessage: null,
      statusNotice: null,
    }))

    const targetRecordId = state.committedRecord.recordId
    const expectedNextVersion = submission.targetVersion + 1
    const fallbackLocal = state.activeConflict?.local
    const submittedConflictSig = state.activeConflictSig
    const preservedEvents = collectPreservedEvents(
      state.committedRecord.events,
      state.activeConflict?.current.events,
    )
    const expectCountedMergedRun = isCountedExecutionForKind(
      state.committedRecord.kind,
      submission.resolvedSnapshot.execution,
    )

    let mergeOutcomeForObserver: {
      nextVersion: number
      resolvedSnapshot: typeof submission.resolvedSnapshot
    } | null = null

    try {
      const rawReceipt = await port.patchRecord(targetRecordId, submission.patch, controller.signal)
      if (
        controller.signal.aborted ||
        activeRequestSeqRef.current !== requestSeq ||
        scopeEpochRef.current !== requestEpoch ||
        lastScopeIdentityRef.current !== requestScope ||
        liveStateRef.current.scopeIdentity !== requestScope
      ) {
        return
      }
      const checked = validatePatchMutationReceipt(
        rawReceipt,
        targetRecordId,
        expectedNextVersion,
        {
          forbiddenRevisionIds: knownRevisionIds,
          ...(knownExistingRunId !== undefined ? { existingRunId: knownExistingRunId } : {}),
          expectCountedRun: expectCountedMergedRun,
          expectedKind: state.committedRecord.kind,
          expectedPreservedEvents: preservedEvents,
          expectedSnapshot: submission.resolvedSnapshot,
        },
      )
      if (!checked.ok) {
        setState((prev) => {
          if (prev.scopeIdentity !== requestScope) return prev
          const prevHighWater = Math.max(
            prev.committedRecord.version,
            prev.maxSeenVersion,
            prev.pendingNewerConflict?.currentVersion ?? 0,
          )
          const hasNewerPending =
            prev.activeConflict !== null &&
            (prev.pendingNewerConflict !== null ||
              prevHighWater > prev.activeConflict.currentVersion)
          return {
            ...prev,
            submitting: false,
            localSaveState: hasNewerPending && prev.activeConflict !== null
              ? {
                  state: 'conflict',
                  baseVersion: prev.activeConflict.baseVersion,
                  currentVersion: prevHighWater,
                }
              : { state: 'failed', code: checked.code, localCopy: true },
            errorMessage: checked.message,
          }
        })
        return
      }

      // High-water mark & conflict-signature guard: if a newer conflict (e.g. v4), newer committed version,
      // or different scope arrived while this v2->v3 patch was in flight, NEVER clear the newer conflict!
      const liveAfterPatch = liveStateRef.current
      const liveHighWater = Math.max(
        liveAfterPatch.committedRecord.version,
        liveAfterPatch.maxSeenVersion,
        liveAfterPatch.pendingNewerConflict?.currentVersion ?? 0,
      )
      if (
        liveAfterPatch.scopeIdentity !== requestScope ||
        checked.version < liveHighWater ||
        checked.version <= liveAfterPatch.committedRecord.version ||
        (liveAfterPatch.pendingNewerConflict !== null &&
          liveAfterPatch.pendingNewerConflict.currentVersion >= checked.version) ||
        (liveAfterPatch.activeConflict !== null &&
          liveAfterPatch.activeConflictSig !== submittedConflictSig)
      ) {
        setState((prev) => {
          if (prev.scopeIdentity !== requestScope) return prev
          const prevHighWater = Math.max(
            prev.committedRecord.version,
            prev.maxSeenVersion,
            prev.pendingNewerConflict?.currentVersion ?? 0,
          )
          return {
            ...prev,
            submitting: false,
            localSaveState: prev.activeConflict
              ? {
                  state: 'conflict',
                  baseVersion: prev.activeConflict.baseVersion,
                  currentVersion: Math.max(prevHighWater, prev.activeConflict.currentVersion),
                }
              : prev.localSaveState,
            errorMessage: `服务器或冲突快照已更新（当前高水位 v${prevHighWater}），已忽略迟到的 v${checked.version} 响应并完整保留待核对冲突与您的合并文本。`,
          }
        })
        return
      }

      const resolvedRunId = checked.runId ?? knownExistingRunId ?? submission.resolvedSnapshot.runId
      const nextRecord: RecordDetail = checked.detail ?? {
        ...state.committedRecord,
        version: checked.version,
        revisionId: checked.revisionId,
        body: submission.resolvedSnapshot.body,
        sections: { ...submission.resolvedSnapshot.sections },
        occurred: { ...submission.resolvedSnapshot.occurred },
        execution: submission.resolvedSnapshot.execution,
        filing: submission.resolvedSnapshot.filing,
        sourceRefs: dedupeSourceRefs(submission.resolvedSnapshot.sourceRefs),
        relatedIds: [...submission.resolvedSnapshot.relatedIds],
        ...(resolvedRunId !== undefined ? { runId: resolvedRunId } : {}),
        events: [...preservedEvents],
      }

      setState((prev) => {
        if (prev.scopeIdentity !== requestScope) return prev
        const prevHighWater = Math.max(
          prev.committedRecord.version,
          prev.maxSeenVersion,
          prev.pendingNewerConflict?.currentVersion ?? 0,
        )
        if (
          checked.version < prevHighWater ||
          checked.version <= prev.committedRecord.version ||
          (prev.pendingNewerConflict !== null &&
            prev.pendingNewerConflict.currentVersion >= checked.version)
        ) {
          return {
            ...prev,
            submitting: false,
            localSaveState: prev.activeConflict
              ? {
                  state: 'conflict',
                  baseVersion: prev.activeConflict.baseVersion,
                  currentVersion: Math.max(prevHighWater, prev.activeConflict.currentVersion),
                }
              : prev.localSaveState,
          }
        }
        return {
          ...prev,
          committedRecord: nextRecord,
          maxSeenVersion: Math.max(prev.maxSeenVersion, checked.version),
          activeConflict: null,
          activeConflictSig: 'none',
          pendingNewerConflict: null,
          fieldChoices: {},
          customTexts: {},
          confirmExecution: false,
          auditReason: '',
          submitting: false,
          localSaveState: { state: 'synced' },
          errorMessage: null,
          statusNotice: `合并修订已写入服务器 v${checked.version}（基于 v${submission.targetVersion}），受保护运行标识与历史事件均保持完整。`,
        }
      })

      mergeOutcomeForObserver = {
        nextVersion: checked.version,
        resolvedSnapshot:
          resolvedRunId !== undefined
            ? { ...submission.resolvedSnapshot, runId: resolvedRunId, events: [...preservedEvents] }
            : { ...submission.resolvedSnapshot, events: [...preservedEvents] },
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        activeRequestSeqRef.current !== requestSeq ||
        scopeEpochRef.current !== requestEpoch ||
        lastScopeIdentityRef.current !== requestScope ||
        liveStateRef.current.scopeIdentity !== requestScope
      ) {
        return
      }
      const mapped = normalizeRevisionError(
        isAbortLikeError(err) ? { code: 'NETWORK_INTERRUPTED' } : err,
        'patch_conflict',
        fallbackLocal,
        targetRecordId,
      )
      setState((prev) => {
        if (prev.scopeIdentity !== requestScope) return prev
        const prevHighWater = Math.max(
          prev.committedRecord.version,
          prev.maxSeenVersion,
          prev.pendingNewerConflict?.currentVersion ?? 0,
        )
        const validSameRecordConflict =
          mapped.conflict &&
          mapped.conflict.recordId === targetRecordId &&
          mapped.conflict.recordId === prev.committedRecord.recordId &&
          prev.activeConflict &&
          mapped.conflict.recordId === prev.activeConflict.recordId
            ? mapped.conflict
            : null

        // Monotonic high-water guard: a late v3 conflict MUST NEVER replace an already-pending v4 conflict!
        const incomingRaw =
          validSameRecordConflict && validSameRecordConflict.currentVersion > prevHighWater
            ? validSameRecordConflict
            : null
        const incomingNewer =
          incomingRaw && prev.activeConflict
            ? preserveTrueCommonAncestor(prev.activeConflict, incomingRaw, true)
            : null
        const nextPending = incomingNewer ?? prev.pendingNewerConflict
        const nextHighWater = Math.max(
          prevHighWater,
          incomingNewer?.currentVersion ?? 0,
          nextPending?.currentVersion ?? 0,
        )
        const preserveConflictStatus =
          prev.activeConflict !== null &&
          (nextPending !== null || nextHighWater > prev.activeConflict.currentVersion)

        return {
          ...prev,
          submitting: false,
          maxSeenVersion: nextHighWater,
          pendingNewerConflict: nextPending,
          localSaveState:
            preserveConflictStatus && prev.activeConflict !== null
              ? {
                  state: 'conflict',
                  baseVersion: prev.activeConflict.baseVersion,
                  currentVersion: nextHighWater,
                }
              : validSameRecordConflict && prev.activeConflict !== null
                ? {
                    state: 'conflict',
                    baseVersion: prev.activeConflict.baseVersion,
                    currentVersion: Math.max(nextHighWater, validSameRecordConflict.currentVersion),
                  }
                : { state: 'failed', code: mapped.code, localCopy: true },
          errorMessage:
            validSameRecordConflict && incomingRaw === null && nextPending !== null
              ? `服务器已存在更新修订 v${nextPending.currentVersion}，已忽略迟到的 v${validSameRecordConflict.currentVersion} 冲突响应并保留待载入的 v${nextPending.currentVersion} 差异。`
              : mapped.message,
        }
      })
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null
      }
    }

    if (mergeOutcomeForObserver && onConflictResolved) {
      const outcome = mergeOutcomeForObserver
      notifyObserverSafely(() =>
        onConflictResolved({
          strategy: 'merge_selected',
          recordId: targetRecordId,
          targetVersion: submission.targetVersion,
          nextVersion: outcome.nextVersion,
          patch: submission.patch,
          resolvedSnapshot: outcome.resolvedSnapshot,
        }),
      )
    }
  }

  return (
    <div
      className={styles.workspace}
      data-a12-workspace="ready"
      data-scope-identity={state.scopeIdentity}
      data-committed-version={state.committedRecord.version}
      data-has-conflict={state.activeConflict ? 'true' : 'false'}
    >
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.titleGroup}>
            <p className={styles.eyebrow}>
              {displayCode ?? `REC-${state.committedRecord.recordId.slice(0, 6).toUpperCase()}`} ·
              片段定位与修订差异
            </p>
            <h1 className={styles.title}>{title ?? '证据片段核验与三方冲突合并'}</h1>
            <p className={styles.subtitle}>
              当前已确认记录版本 v{state.committedRecord.version} · 已固定原件引用{' '}
              {effectiveSourceRefs.length} 项
            </p>
          </div>

          <div className={styles.badgeRow}>
            <span className={`${styles.badge} ${styles.badgeRef}`}>
              v{state.committedRecord.version}
            </span>
            {readOnly && <span className={`${styles.badge} ${styles.badgeAmber}`}>只读模式</span>}
            {offline && <span className={`${styles.badge} ${styles.badgeAmber}`}>离线模式</span>}
          </div>
        </div>

        <SaveStatus
          value={effectiveSaveState}
          onInspectConflict={
            state.activeConflict
              ? () => setState((prev) => ({ ...prev, activeTab: 'revisions', inspection: undefined }))
              : undefined
          }
        />

        <div className={styles.tabBar} role="tablist" aria-label="片段定位与修订工作区切换">
          <button
            ref={(node) => {
              tabRefs.current.evidence = node
            }}
            type="button"
            role="tab"
            id={`${baseId}-tab-evidence`}
            aria-selected={state.activeTab === 'evidence'}
            tabIndex={state.activeTab === 'evidence' ? 0 : -1}
            className={styles.tabBtn}
            data-workspace-tab="evidence"
            onClick={() => setState((prev) => ({ ...prev, activeTab: 'evidence' }))}
            onKeyDown={(event) => handleMainTabKeyDown(event, 'evidence')}
          >
            片段定位与跨版本核验（{effectiveSourceRefs.length}）
          </button>
          <button
            ref={(node) => {
              tabRefs.current.revisions = node
            }}
            type="button"
            role="tab"
            id={`${baseId}-tab-revisions`}
            aria-selected={state.activeTab === 'revisions'}
            tabIndex={state.activeTab === 'revisions' ? 0 : -1}
            className={styles.tabBtn}
            data-workspace-tab="revisions"
            onClick={() => setState((prev) => ({ ...prev, activeTab: 'revisions', inspection: undefined }))}
            onKeyDown={(event) => handleMainTabKeyDown(event, 'revisions')}
          >
            修订历史与三方冲突差异
            {state.activeConflict ? `（待裁决 ${unresolvedConflictKeys.length}）` : ''}
          </button>
        </div>
      </header>

      <main key={state.scopeIdentity}>
        {state.activeTab === 'evidence' ? (
          <EvidenceLocatorPanel
            sourceRefs={effectiveSourceRefs}
            inspectedRef={state.inspection?.record === record &&
              state.committedRecord.revisionId === record.revisionId ? state.inspection.ref : undefined}
            sourceVersions={sourceVersions}
            pageAssets={pageAssets}
            readOnly={readOnly}
            onCreateSourceRef={handleCreateSourceRef}
            onInspectPinnedRef={handleInspectPinnedRef}
          />
        ) : (
          <RevisionDiffPanel
            recordKind={state.committedRecord.kind}
            committedVersion={state.committedRecord.version}
            revisions={revisions}
            activeConflict={state.activeConflict}
            pendingNewerConflict={state.pendingNewerConflict}
            supersededByVersion={conflictSupersededVersion}
            fieldChoices={state.fieldChoices}
            customTexts={state.customTexts}
            confirmExecution={state.confirmExecution}
            auditReason={state.auditReason}
            readOnly={readOnly}
            offline={offline}
            canPatch={typeof port?.patchRecord === 'function'}
            canCreate={typeof port?.createRecord === 'function'}
            submitting={state.submitting}
            errorMessage={state.errorMessage}
            statusNotice={state.statusNotice}
            onChangeFieldChoice={(key, choice) =>
              setState((prev) => ({
                ...prev,
                fieldChoices: { ...prev.fieldChoices, [key]: choice },
                errorMessage: null,
              }))
            }
            onChangeCustomText={(key, text) =>
              setState((prev) => ({
                ...prev,
                customTexts: { ...prev.customTexts, [key]: text },
                errorMessage: null,
              }))
            }
            onChangeConfirmExecution={(checked) =>
              setState((prev) => ({ ...prev, confirmExecution: checked, errorMessage: null }))
            }
            onChangeAuditReason={(reason) =>
              setState((prev) => ({ ...prev, auditReason: reason, errorMessage: null }))
            }
            onLoadPendingNewerConflict={handleLoadPendingNewerConflict}
            onSubmitSubmission={(submission) => {
              void handleSubmitSubmission(submission)
            }}
            onValidationError={(message) =>
              setState((prev) => ({ ...prev, errorMessage: message }))
            }
          />
        )}
      </main>
    </div>
  )
}
