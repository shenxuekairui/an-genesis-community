import { useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { TemplateSnapshot } from '../../../../contracts/template.ts'
import { renderTemplate as defaultRenderTemplate } from '../../../../modules/render/template/index.ts'
import {
  Dialog,
  FailedAlertIcon,
  SaveStatus,
  SyncedCheckIcon,
} from '../../ui/index.ts'
import { MethodVersion, originalVersion } from './MethodVersion.tsx'
import {
  HANDWRITTEN_CONFIRM_LABEL,
  MAX_PLAN_GROUP_COUNT,
  MIN_PLAN_GROUP_COUNT,
  ZERO_HISTORY_PROMISE_TEXT,
  buildInitialActionsMap,
  buildInitialIncludedStepIds,
  buildMethodIdentity,
  buildMethodTemplateSnapshot,
  buildProposedFieldSignatureMap,
  computeClearedAuditSummary,
  computeNextMethodVersion,
  computeProposedFieldSignature,
  computeSourceCandidateStructureSignature,
  computeSourceDecoyInventorySignature,
  computeStepDeleteImpacts,
  createActionMap,
  createClientOperationId,
  deriveActiveOptedInKeys,
  formatDecoyCategoryLabel,
  formatDecoyFieldLabel,
  formatProposedValue,
  makeProposedFieldKey,
  mapMethodError,
  parsePlanGroupCount,
  pruneOptedInProposedMap,
  readDraftAction,
  scanCandidateOutputsForDecoys,
  scanHandwrittenWarnings,
  scanRenderedMarkdownForDecoys,
  scrubDecoysFromTextForSource,
  updateDraftActionMap,
  validateMethodSourceStructure,
} from './method-state.ts'
import type {
  MethodDecoyHit,
  MethodExtractionSource,
  MethodViewProps,
  NewPlanFromMethodPayload,
} from './types.ts'
import styles from './method.module.css'

type StatusBannerState = {
  readonly tone: 'info' | 'success' | 'warning' | 'error'
  readonly text: string
}

type PendingOpRecord = {
  readonly fingerprint: string
  readonly clientOperationId: string
}

export function MethodView({
  contextKey,
  source,
  saveState,
  saveStateDetail,
  onRetrySave,
  onInspectConflict,
  readOnly = false,
  offline = false,
  planStepLimit,
  renderTemplate,
  onExportMethodTemplate,
  onCreatePlanFromMethod,
}: MethodViewProps) {
  const activeRenderTemplate = renderTemplate ?? defaultRenderTemplate
  const methodIdentity = buildMethodIdentity(contextKey, source)
  const currentSourceSig = computeSourceCandidateStructureSignature(source)
  const currentDecoySig = computeSourceDecoyInventorySignature(source)
  const currentFieldSigsByKey = useMemo(
    () => buildProposedFieldSignatureMap(source),
    [currentSourceSig],
  )
  const sourceStructureErrors = useMemo(
    () => validateMethodSourceStructure(source),
    [currentSourceSig],
  )
  const hasStructureError = sourceStructureErrors.length > 0

  const [trackedIdentity, setTrackedIdentity] = useState(methodIdentity)
  const [trackedSourceSig, setTrackedSourceSig] = useState(currentSourceSig)
  const [trackedDecoySig, setTrackedDecoySig] = useState(currentDecoySig)
  const [trackedSourceTitle, setTrackedSourceTitle] = useState(() => source.title)
  const [trackedSourceStepIds, setTrackedSourceStepIds] = useState<readonly string[]>(() =>
    buildInitialIncludedStepIds(source),
  )
  const [trackedSourceActions, setTrackedSourceActions] = useState<
    Readonly<Record<string, string>>
  >(() => buildInitialActionsMap(source))
  const [scopeEpoch, setScopeEpoch] = useState(1)
  const [draftTitle, setDraftTitle] = useState(() => source.title)
  const [includedStepIds, setIncludedStepIds] = useState<readonly string[]>(() =>
    buildInitialIncludedStepIds(source),
  )
  const [draftActionsByStepId, setDraftActionsByStepId] = useState<
    Readonly<Record<string, string>>
  >(() => buildInitialActionsMap(source))
  const [optedInProposedByKey, setOptedInProposedByKey] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const [needsSourceChangeReconfirm, setNeedsSourceChangeReconfirm] = useState(false)
  const [sourceChangePrunedCount, setSourceChangePrunedCount] = useState(0)
  const [handwrittenConfirmed, setHandwrittenConfirmed] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)

  const [planGroupCountInput, setPlanGroupCountInput] = useState('1')
  const [planGroupCountTouched, setPlanGroupCountTouched] = useState(false)
  const [planGroupCountError, setPlanGroupCountError] = useState<string | null>(null)
  const [planDialogOpen, setPlanDialogOpen] = useState(false)
  const [planDialogError, setPlanDialogError] = useState<string | null>(null)
  const [planDialogTrigger, setPlanDialogTrigger] = useState<HTMLButtonElement | null>(null)

  const [exportSubmitting, setExportSubmitting] = useState(false)
  const [planSubmitting, setPlanSubmitting] = useState(false)
  const [statusMessage, setStatusMessage] = useState<StatusBannerState | null>(null)

  // Synchronous render-phase contextKey & same-identity source reconciliation
  // (StrictMode-pure: zero ref mutation during render).
  const identityChanged = !Object.is(trackedIdentity, methodIdentity)
  const sourceChangedSameIdentity = !identityChanged && !Object.is(trackedSourceSig, currentSourceSig)
  const decoyInventoryChangedSameIdentity =
    !identityChanged && !sourceChangedSameIdentity && !Object.is(trackedDecoySig, currentDecoySig)

  let effectiveDraftTitle = draftTitle
  let effectiveIncludedStepIds = includedStepIds
  let effectiveDraftActions = draftActionsByStepId
  let effectiveOptedInByKey = optedInProposedByKey
  let effectiveNeedsSourceChangeReconfirm = needsSourceChangeReconfirm
  let effectiveSourceChangePrunedCount = sourceChangePrunedCount
  let effectiveHandwrittenConfirmed = handwrittenConfirmed
  let effectivePreviewOpen = previewOpen
  let effectivePlanGroupCountInput = planGroupCountInput
  let effectivePlanGroupCountTouched = planGroupCountTouched
  let effectivePlanGroupCountError = planGroupCountError
  let effectiveExportSubmitting = exportSubmitting
  let effectivePlanSubmitting = planSubmitting
  let effectiveStatusMessage = statusMessage
  let effectivePlanDialogError = planDialogError

  if (identityChanged) {
    const initialIncluded = buildInitialIncludedStepIds(source)
    const initialActions = buildInitialActionsMap(source)
    const emptyOptedIn = new Map<string, string>()

    effectiveDraftTitle = source.title
    effectiveIncludedStepIds = initialIncluded
    effectiveDraftActions = initialActions
    effectiveOptedInByKey = emptyOptedIn
    effectiveNeedsSourceChangeReconfirm = false
    effectiveSourceChangePrunedCount = 0
    effectiveHandwrittenConfirmed = false
    effectivePreviewOpen = false
    effectivePlanGroupCountInput = '1'
    effectivePlanGroupCountTouched = false
    effectivePlanGroupCountError = null
    effectiveExportSubmitting = false
    effectivePlanSubmitting = false
    effectiveStatusMessage = null
    effectivePlanDialogError = null

    setTrackedIdentity(methodIdentity)
    setTrackedSourceSig(currentSourceSig)
    setTrackedDecoySig(currentDecoySig)
    setTrackedSourceTitle(source.title)
    setTrackedSourceStepIds(initialIncluded)
    setTrackedSourceActions(initialActions)
    setScopeEpoch((prev) => prev + 1)
    setDraftTitle(source.title)
    setIncludedStepIds(initialIncluded)
    setDraftActionsByStepId(initialActions)
    setOptedInProposedByKey(emptyOptedIn)
    setNeedsSourceChangeReconfirm(false)
    setSourceChangePrunedCount(0)
    setHandwrittenConfirmed(false)
    setPreviewOpen(false)
    setPlanGroupCountInput('1')
    setPlanGroupCountTouched(false)
    setPlanGroupCountError(null)
    setPlanDialogOpen(false)
    setPlanDialogError(null)
    setPlanDialogTrigger(null)
    setExportSubmitting(false)
    setPlanSubmitting(false)
    setStatusMessage(null)
  } else if (sourceChangedSameIdentity) {
    const pruned = pruneOptedInProposedMap(optedInProposedByKey, currentFieldSigsByKey)
    const nextPrunedCount = sourceChangePrunedCount + pruned.prunedCount
    const nextDraftTitle =
      source.title !== trackedSourceTitle && draftTitle === trackedSourceTitle
        ? source.title
        : draftTitle

    const prevSourceStepSet = new Set(trackedSourceStepIds)
    const prevIncludedSet = new Set(includedStepIds)
    const reconciledIncluded = source.steps
      .map((step) => step.stepId)
      .filter((stepId) => prevIncludedSet.has(stepId) || !prevSourceStepSet.has(stepId))
    const nextIncludedStepIds =
      reconciledIncluded.length > 0 ? reconciledIncluded : buildInitialIncludedStepIds(source)

    const nextDraftActions = createActionMap()
    for (const step of source.steps) {
      if (Object.prototype.hasOwnProperty.call(draftActionsByStepId, step.stepId)) {
        const prevDraft = draftActionsByStepId[step.stepId]
        const prevSrc = readDraftAction(trackedSourceActions, step.stepId, step.action)
        nextDraftActions[step.stepId] =
          prevDraft === prevSrc && step.action !== prevSrc
            ? step.action
            : (prevDraft ?? step.action)
      } else {
        nextDraftActions[step.stepId] = step.action
      }
    }

    effectiveDraftTitle = nextDraftTitle
    effectiveIncludedStepIds = nextIncludedStepIds
    effectiveDraftActions = nextDraftActions
    effectiveOptedInByKey = pruned.next
    effectiveNeedsSourceChangeReconfirm = true
    effectiveSourceChangePrunedCount = nextPrunedCount
    effectiveHandwrittenConfirmed = false
    effectivePreviewOpen = false
    effectiveExportSubmitting = false
    effectivePlanSubmitting = false
    effectiveStatusMessage = null
    effectivePlanDialogError = null

    setTrackedSourceSig(currentSourceSig)
    setTrackedDecoySig(currentDecoySig)
    setTrackedSourceTitle(source.title)
    setTrackedSourceStepIds(buildInitialIncludedStepIds(source))
    setTrackedSourceActions(buildInitialActionsMap(source))
    setScopeEpoch((prev) => prev + 1)
    setDraftTitle(nextDraftTitle)
    setIncludedStepIds(nextIncludedStepIds)
    setDraftActionsByStepId(nextDraftActions)
    setOptedInProposedByKey(pruned.next)
    setNeedsSourceChangeReconfirm(true)
    setSourceChangePrunedCount(nextPrunedCount)
    setHandwrittenConfirmed(false)
    setPreviewOpen(false)
    setPlanDialogOpen(false)
    setPlanDialogError(null)
    setPlanDialogTrigger(null)
    setExportSubmitting(false)
    setPlanSubmitting(false)
    setStatusMessage(null)
  } else if (decoyInventoryChangedSameIdentity) {
    effectivePreviewOpen = false
    effectiveExportSubmitting = false
    effectivePlanSubmitting = false
    effectiveStatusMessage = null
    effectivePlanDialogError = null

    setTrackedDecoySig(currentDecoySig)
    setScopeEpoch((prev) => prev + 1)
    setPreviewOpen(false)
    setPlanDialogOpen(false)
    setPlanDialogError(null)
    setPlanDialogTrigger(null)
    setExportSubmitting(false)
    setPlanSubmitting(false)
    setStatusMessage(null)
  }

  const effectiveOptedInKeys = useMemo(
    () => deriveActiveOptedInKeys(effectiveOptedInByKey, currentFieldSigsByKey, hasStructureError),
    [effectiveOptedInByKey, currentFieldSigsByKey, hasStructureError],
  )

  // Commit-phase refs for lifecycle safety, live prop checks, synchronous mutexes, and idempotent retry.
  const mountedRef = useRef(true)
  const sourceRef = useRef(source)
  const contextKeyRef = useRef(contextKey)
  const activeIdentityRef = useRef(methodIdentity)
  const scopeEpochRef = useRef(scopeEpoch)
  const readOnlyRef = useRef(readOnly)
  const offlineRef = useRef(offline)
  const needsSourceChangeReconfirmRef = useRef(effectiveNeedsSourceChangeReconfirm)
  const hasStructureErrorRef = useRef(hasStructureError)
  const onExportRef = useRef(onExportMethodTemplate)
  const onCreatePlanRef = useRef(onCreatePlanFromMethod)
  const exportInFlightRef = useRef(false)
  const planInFlightRef = useRef(false)
  const pendingExportOpRef = useRef<PendingOpRecord | null>(null)
  const pendingCreatePlanOpRef = useRef<PendingOpRecord | null>(null)

  const planGroupCountInputRef = useRef<HTMLInputElement>(null)
  const createPlanBtnRef = useRef<HTMLButtonElement>(null)
  const planDialogCancelBtnRef = useRef<HTMLButtonElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)

  const idPrefix = useId()
  const headingId = `${idPrefix}-heading`
  const titleInputId = `${idPrefix}-title`
  const titleHintId = `${idPrefix}-title-hint`
  const titleErrorId = `${idPrefix}-title-error`
  const handwrittenConfirmId = `${idPrefix}-handwritten-confirm`
  const planGroupCountId = `${idPrefix}-plan-groups`
  const planGroupHintId = `${idPrefix}-plan-groups-hint`
  const planGroupErrorId = `${idPrefix}-plan-groups-error`

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      exportInFlightRef.current = false
      planInFlightRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    sourceRef.current = source
    contextKeyRef.current = contextKey
    readOnlyRef.current = readOnly
    offlineRef.current = offline
    needsSourceChangeReconfirmRef.current = effectiveNeedsSourceChangeReconfirm
    hasStructureErrorRef.current = hasStructureError
    onExportRef.current = onExportMethodTemplate
    onCreatePlanRef.current = onCreatePlanFromMethod
  }, [
    source,
    contextKey,
    readOnly,
    offline,
    effectiveNeedsSourceChangeReconfirm,
    hasStructureError,
    onExportMethodTemplate,
    onCreatePlanFromMethod,
  ])

  useLayoutEffect(() => {
    activeIdentityRef.current = methodIdentity
    scopeEpochRef.current = scopeEpoch
    exportInFlightRef.current = false
    planInFlightRef.current = false
    pendingExportOpRef.current = null
    pendingCreatePlanOpRef.current = null
  }, [methodIdentity, scopeEpoch])

  const nextVersion = computeNextMethodVersion(source.currentMethodVersion)

  const clearedAudit = useMemo(
    () => computeClearedAuditSummary(source),
    [currentDecoySig, currentSourceSig],
  )

  const includedStepSet = useMemo(
    () => new Set(effectiveIncludedStepIds),
    [effectiveIncludedStepIds],
  )

  const decoyHits = useMemo(
    () =>
      scanCandidateOutputsForDecoys({
        source,
        draftTitle: effectiveDraftTitle,
        includedStepIds: effectiveIncludedStepIds,
        draftActionsByStepId: effectiveDraftActions,
        optedInProposedKeys: effectiveOptedInKeys,
      }),
    [
      currentSourceSig,
      currentDecoySig,
      effectiveDraftTitle,
      effectiveIncludedStepIds,
      effectiveDraftActions,
      effectiveOptedInKeys,
    ],
  )

  const stepDeleteImpacts = useMemo(
    () =>
      hasStructureError
        ? []
        : computeStepDeleteImpacts({
            source,
            includedStepIds: effectiveIncludedStepIds,
            draftActionsByStepId: effectiveDraftActions,
          }),
    [hasStructureError, currentSourceSig, effectiveIncludedStepIds, effectiveDraftActions],
  )

  const handwrittenWarnings = useMemo(
    () =>
      scanHandwrittenWarnings({
        source,
        draftTitle: effectiveDraftTitle,
        includedStepIds: effectiveIncludedStepIds,
        draftActionsByStepId: effectiveDraftActions,
      }),
    [currentSourceSig, effectiveDraftTitle, effectiveIncludedStepIds, effectiveDraftActions],
  )

  const snapshotResult = useMemo(
    () =>
      buildMethodTemplateSnapshot({
        source,
        draftTitle: effectiveDraftTitle,
        includedStepIds: effectiveIncludedStepIds,
        draftActionsByStepId: effectiveDraftActions,
        optedInProposedKeys: effectiveOptedInKeys,
      }),
    [
      methodIdentity,
      currentSourceSig,
      effectiveDraftTitle,
      effectiveIncludedStepIds,
      effectiveDraftActions,
      effectiveOptedInKeys,
    ],
  )

  const markdownRenderResult = useMemo<
    | { readonly ok: true; readonly markdown: string }
    | {
        readonly ok: false
        readonly decoyHits: readonly MethodDecoyHit[]
        readonly errorMessage: string | null
      }
  >(() => {
    if (decoyHits.length > 0 || !snapshotResult.ok) {
      return { ok: false, decoyHits: [], errorMessage: null }
    }
    try {
      const rendered = activeRenderTemplate(snapshotResult.snapshot)
      const mdDecoyHits = scanRenderedMarkdownForDecoys(rendered, source, snapshotResult.snapshot)
      if (mdDecoyHits.length > 0) {
        return {
          ok: false,
          decoyHits: mdDecoyHits,
          errorMessage: '渲染后的纯方法模板检测到私有标识，已阻止显示与导出。',
        }
      }
      return { ok: true, markdown: rendered }
    } catch (error) {
      return {
        ok: false,
        decoyHits: [],
        errorMessage: mapMethodError(error).message,
      }
    }
  }, [decoyHits, snapshotResult, activeRenderTemplate, currentDecoySig, currentSourceSig])

  const allDecoyHits = useMemo<readonly MethodDecoyHit[]>(() => {
    if (markdownRenderResult.ok) return decoyHits
    return [...decoyHits, ...markdownRenderResult.decoyHits]
  }, [decoyHits, markdownRenderResult])

  const blockedByPrivateDecoy = allDecoyHits.length > 0
  const hasEditableDecoyHits = decoyHits.some((hit) => hit.editable)
  const needsHandwrittenConfirm = handwrittenWarnings.length > 0
  const handwrittenGateBlocked = needsHandwrittenConfirm && !effectiveHandwrittenConfirmed
  const canPreviewMarkdown =
    !hasStructureError && !blockedByPrivateDecoy && snapshotResult.ok && markdownRenderResult.ok

  const blockedStepIds = useMemo(() => {
    const set = new Set<string>()
    for (const hit of decoyHits) {
      if (hit.stepId !== undefined) set.add(hit.stepId)
    }
    return set
  }, [decoyHits])

  const parsedGroupCount = useMemo(
    () => parsePlanGroupCount(effectivePlanGroupCountInput),
    [effectivePlanGroupCountInput],
  )
  const groupLimit = planStepLimit && snapshotResult.ok
    ? Math.min(MAX_PLAN_GROUP_COUNT, Math.floor(planStepLimit / snapshotResult.snapshot.steps.length))
    : MAX_PLAN_GROUP_COUNT
  const overCapacity = parsedGroupCount.valid && parsedGroupCount.value > groupLimit

  const canExport =
    canPreviewMarkdown &&
    !effectiveNeedsSourceChangeReconfirm &&
    !handwrittenGateBlocked &&
    !readOnly &&
    !offline &&
    !effectiveExportSubmitting &&
    Boolean(onExportMethodTemplate)

  const canStartCreatePlan =
    !overCapacity &&
    !hasStructureError &&
    !blockedByPrivateDecoy &&
    !effectiveNeedsSourceChangeReconfirm &&
    !handwrittenGateBlocked &&
    snapshotResult.ok &&
    markdownRenderResult.ok &&
    !readOnly &&
    !offline &&
    !effectivePlanSubmitting &&
    Boolean(onCreatePlanFromMethod)

  const effectivePlanDialogOpen =
    !identityChanged &&
    !sourceChangedSameIdentity &&
    !decoyInventoryChangedSameIdentity &&
    planDialogOpen &&
    (effectivePlanSubmitting || (canStartCreatePlan && parsedGroupCount.valid))

  if (
    !identityChanged &&
    !sourceChangedSameIdentity &&
    !decoyInventoryChangedSameIdentity &&
    planDialogOpen &&
    !effectivePlanDialogOpen
  ) {
    setPlanDialogOpen(false)
    setPlanDialogError(null)
  }

  const showMarkdownOutput = effectivePreviewOpen && canPreviewMarkdown && markdownRenderResult.ok

  const computedDefaultStatus: StatusBannerState = readOnly
    ? { tone: 'warning', text: '当前为只读模式：可审阅清单与本地预览，导出模板与生成新计划已禁用。' }
    : offline
      ? { tone: 'warning', text: '当前处于离线状态：可离线预览纯方法模板，联网后可导出或生成新计划。' }
      : hasStructureError
        ? {
            tone: 'error',
            text:
              sourceStructureErrors[0] ?? '来源步骤结构或依赖异常，已拒绝生成纯方法模板。',
          }
        : blockedByPrivateDecoy
          ? {
              tone: 'error',
              text: '检测到私有标识或历史编号诱饵：已硬拦截纯方法模板导出与计划生成，请先清除。',
            }
          : effectiveNeedsSourceChangeReconfirm
            ? {
                tone: 'warning',
                text: '检测到来源字段顺序或候选条件变化：已清空失效的推荐条件勾选，请先核对最新候选并确认后再导出或生成新计划。',
              }
            : handwrittenGateBlocked
              ? {
                  tone: 'warning',
                  text: '检测到手写步骤说明提醒：请核对并勾选确认框后再导出或生成新计划。',
                }
              : !snapshotResult.ok
                ? {
                    tone: 'error',
                    text: snapshotResult.reasons[0] ?? '纯方法模板快照未通过结构校验，请完善后再试。',
                  }
                : !markdownRenderResult.ok
                  ? {
                      tone: 'error',
                      text:
                        markdownRenderResult.errorMessage ??
                        '纯方法模板渲染校验未通过，已阻止导出与生成新计划。',
                    }
                  : {
                      tone: 'info',
                      text: `纯方法模板 v${String(nextVersion)} 提取就绪（${originalVersion(source)}）。`,
                    }

  const displayedStatus = effectiveStatusMessage ?? computedDefaultStatus

  const includedIndexMap = useMemo(() => {
    const map = new Map<string, number>()
    let idx = 0
    for (const step of source.steps) {
      if (includedStepSet.has(step.stepId)) {
        idx += 1
        map.set(step.stepId, idx)
      }
    }
    return map
  }, [currentSourceSig, includedStepSet])

  function retainedOffsets() {
    return source.steps.flatMap((step, index) => includedStepSet.has(step.stepId) ? [index] : [])
  }

  const optedInSummaryItems = useMemo(() => {
    const items: string[] = []
    for (const step of source.steps) {
      if (!includedStepSet.has(step.stepId)) continue
      const stepNum = includedIndexMap.get(step.stepId)
      for (let fieldIdx = 0; fieldIdx < step.fields.length; fieldIdx += 1) {
        const field = step.fields[fieldIdx]
        if (!field || field.plannedCandidate === undefined) continue
        if (!effectiveOptedInKeys.has(makeProposedFieldKey(step.stepId, fieldIdx))) continue
        const unitSuffix = field.unit ? ` ${field.unit}` : ''
        items.push(
          `步骤 ${String(stepNum ?? '?')} · ${field.label} = ${formatProposedValue(field.plannedCandidate)}${unitSuffix}（planned）`,
        )
      }
    }
    return items
  }, [currentSourceSig, includedStepSet, includedIndexMap, effectiveOptedInKeys])

  function applyLiveIdentityReset(
    liveSource: MethodExtractionSource,
    liveIdentity: string,
    liveSourceSig: string,
    liveDecoySig: string,
  ) {
    const initialIncluded = buildInitialIncludedStepIds(liveSource)
    const initialActions = buildInitialActionsMap(liveSource)
    const emptyOptedIn = new Map<string, string>()
    const nextEpoch = Math.max(scopeEpochRef.current, scopeEpoch) + 1

    scopeEpochRef.current = nextEpoch
    exportInFlightRef.current = false
    planInFlightRef.current = false
    pendingExportOpRef.current = null
    pendingCreatePlanOpRef.current = null
    activeIdentityRef.current = liveIdentity
    needsSourceChangeReconfirmRef.current = false
    hasStructureErrorRef.current = validateMethodSourceStructure(liveSource).length > 0

    setTrackedIdentity(liveIdentity)
    setTrackedSourceSig(liveSourceSig)
    setTrackedDecoySig(liveDecoySig)
    setTrackedSourceTitle(liveSource.title)
    setTrackedSourceStepIds(initialIncluded)
    setTrackedSourceActions(initialActions)
    setScopeEpoch(nextEpoch)
    setDraftTitle(liveSource.title)
    setIncludedStepIds(initialIncluded)
    setDraftActionsByStepId(initialActions)
    setOptedInProposedByKey(emptyOptedIn)
    setNeedsSourceChangeReconfirm(false)
    setSourceChangePrunedCount(0)
    setHandwrittenConfirmed(false)
    setPreviewOpen(false)
    setPlanGroupCountInput('1')
    setPlanGroupCountTouched(false)
    setPlanGroupCountError(null)
    setPlanDialogOpen(false)
    setPlanDialogError(null)
    setPlanDialogTrigger(null)
    setExportSubmitting(false)
    setPlanSubmitting(false)
    setStatusMessage(null)
  }

  function applyLiveSourceStructureReconcile(
    liveSource: MethodExtractionSource,
    liveSourceSig: string,
    liveDecoySig: string,
  ) {
    const liveFieldSigs = buildProposedFieldSignatureMap(liveSource)
    const pruned = pruneOptedInProposedMap(effectiveOptedInByKey, liveFieldSigs)
    const nextPrunedCount = effectiveSourceChangePrunedCount + pruned.prunedCount
    const nextDraftTitle =
      liveSource.title !== trackedSourceTitle && effectiveDraftTitle === trackedSourceTitle
        ? liveSource.title
        : effectiveDraftTitle

    const prevSourceStepSet = new Set(trackedSourceStepIds)
    const prevIncludedSet = new Set(effectiveIncludedStepIds)
    const reconciledIncluded = liveSource.steps
      .map((step) => step.stepId)
      .filter((stepId) => prevIncludedSet.has(stepId) || !prevSourceStepSet.has(stepId))
    const nextIncludedStepIds =
      reconciledIncluded.length > 0 ? reconciledIncluded : buildInitialIncludedStepIds(liveSource)

    const nextDraftActions = createActionMap()
    for (const step of liveSource.steps) {
      if (Object.prototype.hasOwnProperty.call(effectiveDraftActions, step.stepId)) {
        const prevDraft = effectiveDraftActions[step.stepId]
        const prevSrc = readDraftAction(trackedSourceActions, step.stepId, step.action)
        nextDraftActions[step.stepId] =
          prevDraft === prevSrc && step.action !== prevSrc
            ? step.action
            : (prevDraft ?? step.action)
      } else {
        nextDraftActions[step.stepId] = step.action
      }
    }

    const nextEpoch = Math.max(scopeEpochRef.current, scopeEpoch) + 1

    scopeEpochRef.current = nextEpoch
    exportInFlightRef.current = false
    planInFlightRef.current = false
    pendingExportOpRef.current = null
    pendingCreatePlanOpRef.current = null
    needsSourceChangeReconfirmRef.current = true
    hasStructureErrorRef.current = validateMethodSourceStructure(liveSource).length > 0

    setTrackedSourceSig(liveSourceSig)
    setTrackedDecoySig(liveDecoySig)
    setTrackedSourceTitle(liveSource.title)
    setTrackedSourceStepIds(buildInitialIncludedStepIds(liveSource))
    setTrackedSourceActions(buildInitialActionsMap(liveSource))
    setScopeEpoch(nextEpoch)
    setDraftTitle(nextDraftTitle)
    setIncludedStepIds(nextIncludedStepIds)
    setDraftActionsByStepId(nextDraftActions)
    setOptedInProposedByKey(pruned.next)
    setNeedsSourceChangeReconfirm(true)
    setSourceChangePrunedCount(nextPrunedCount)
    setHandwrittenConfirmed(false)
    setPreviewOpen(false)
    setPlanDialogOpen(false)
    setPlanDialogError(null)
    setPlanDialogTrigger(null)
    setExportSubmitting(false)
    setPlanSubmitting(false)
    setStatusMessage(null)
  }

  function applyLiveDecoyInventoryReconcile(liveDecoySig: string) {
    const nextEpoch = Math.max(scopeEpochRef.current, scopeEpoch) + 1

    scopeEpochRef.current = nextEpoch
    exportInFlightRef.current = false
    planInFlightRef.current = false
    pendingExportOpRef.current = null
    pendingCreatePlanOpRef.current = null

    setTrackedDecoySig(liveDecoySig)
    setScopeEpoch(nextEpoch)
    setPreviewOpen(false)
    setPlanDialogOpen(false)
    setPlanDialogError(null)
    setPlanDialogTrigger(null)
    setExportSubmitting(false)
    setPlanSubmitting(false)
    setStatusMessage(null)
  }

  /**
   * Detects in-place mutations on `source` that occurred without a React rerender,
   * reconciles component state immediately, and returns true when drift was detected.
   */
  function reconcileLiveSourceMutation(
    liveSource: MethodExtractionSource = source,
    liveContextKey: string | number | undefined = contextKey,
  ): boolean {
    const liveIdentity = buildMethodIdentity(liveContextKey, liveSource)
    const liveSourceSig = computeSourceCandidateStructureSignature(liveSource)
    const liveDecoySig = computeSourceDecoyInventorySignature(liveSource)

    if (!Object.is(trackedIdentity, liveIdentity)) {
      applyLiveIdentityReset(liveSource, liveIdentity, liveSourceSig, liveDecoySig)
      return true
    }
    if (!Object.is(trackedSourceSig, liveSourceSig)) {
      applyLiveSourceStructureReconcile(liveSource, liveSourceSig, liveDecoySig)
      return true
    }
    if (!Object.is(trackedDecoySig, liveDecoySig)) {
      applyLiveDecoyInventoryReconcile(liveDecoySig)
      return true
    }
    return false
  }

  /**
   * Action-time defense-in-depth: evaluates structure, active opt-ins, decoy scan,
   * closed TemplateSnapshot, rendered Markdown, Markdown decoy scan, and handwritten
   * gate directly against the live `source` contents without trusting stale memo state.
   */
  function evaluateLiveMethodOutput():
    | {
        readonly ok: true
        readonly snapshot: TemplateSnapshot
        readonly markdown: string
        readonly handwrittenBlocked: boolean
      }
    | {
        readonly ok: false
        readonly errorMessage: string | null
      } {
    const liveStructureErrors = validateMethodSourceStructure(source)
    if (liveStructureErrors.length > 0) {
      return {
        ok: false,
        errorMessage:
          liveStructureErrors[0] ?? '来源步骤结构或依赖异常，已拒绝生成纯方法模板。',
      }
    }

    const liveFieldSigs = buildProposedFieldSignatureMap(source)
    const liveOptedInKeys = deriveActiveOptedInKeys(effectiveOptedInByKey, liveFieldSigs, false)

    const liveDecoyHits = scanCandidateOutputsForDecoys({
      source,
      draftTitle: effectiveDraftTitle,
      includedStepIds: effectiveIncludedStepIds,
      draftActionsByStepId: effectiveDraftActions,
      optedInProposedKeys: liveOptedInKeys,
    })
    if (liveDecoyHits.length > 0) {
      return {
        ok: false,
        errorMessage: '存在未清除的私有标识或历史编号，已禁止预览纯方法模板。',
      }
    }

    const liveSnapshotRes = buildMethodTemplateSnapshot({
      source,
      draftTitle: effectiveDraftTitle,
      includedStepIds: effectiveIncludedStepIds,
      draftActionsByStepId: effectiveDraftActions,
      optedInProposedKeys: liveOptedInKeys,
    })
    if (!liveSnapshotRes.ok) {
      return {
        ok: false,
        errorMessage:
          liveSnapshotRes.reasons[0] ?? '纯方法模板快照尚未通过校验，无法生成 Markdown 预览。',
      }
    }

    let rendered: string
    try {
      rendered = activeRenderTemplate(liveSnapshotRes.snapshot)
    } catch (error) {
      return {
        ok: false,
        errorMessage: mapMethodError(error).message,
      }
    }

    const liveMdDecoyHits = scanRenderedMarkdownForDecoys(
      rendered,
      source,
      liveSnapshotRes.snapshot,
    )
    if (liveMdDecoyHits.length > 0) {
      return {
        ok: false,
        errorMessage: '渲染后的纯方法模板检测到私有标识，已阻止显示与导出。',
      }
    }

    const liveHandwrittenWarnings = scanHandwrittenWarnings({
      source,
      draftTitle: effectiveDraftTitle,
      includedStepIds: effectiveIncludedStepIds,
      draftActionsByStepId: effectiveDraftActions,
    })

    return {
      ok: true,
      snapshot: liveSnapshotRes.snapshot,
      markdown: rendered,
      handwrittenBlocked: liveHandwrittenWarnings.length > 0 && !effectiveHandwrittenConfirmed,
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
  }

  function handleTitleChange(nextValue: string) {
    if (readOnlyRef.current || exportInFlightRef.current || planInFlightRef.current) return
    setDraftTitle(nextValue)
    setHandwrittenConfirmed(false)
    setStatusMessage(null)
  }

  function handleActionChange(stepId: string, nextValue: string) {
    if (readOnlyRef.current || exportInFlightRef.current || planInFlightRef.current) return
    setDraftActionsByStepId((prev) => updateDraftActionMap(prev, stepId, nextValue))
    setHandwrittenConfirmed(false)
    setStatusMessage(null)
  }

  function handleToggleStep(stepId: string) {
    if (readOnlyRef.current || exportInFlightRef.current || planInFlightRef.current) {
      return
    }
    if (reconcileLiveSourceMutation()) {
      return
    }
    if (hasStructureErrorRef.current) {
      return
    }
    const currentlyIncluded = includedStepSet.has(stepId)
    if (currentlyIncluded && effectiveIncludedStepIds.length <= 1) {
      setStatusMessage({
        tone: 'warning',
        text: '方法模板至少需要保留 1 个步骤，无法移除最后一个步骤。',
      })
      return
    }

    const nextIncluded = currentlyIncluded
      ? effectiveIncludedStepIds.filter((id) => id !== stepId)
      : source.steps
          .map((step) => step.stepId)
          .filter((id) => id === stepId || includedStepSet.has(id))

    setIncludedStepIds(nextIncluded)
    if (!currentlyIncluded) {
      setHandwrittenConfirmed(false)
    }

    if (currentlyIncluded) {
      const nextImpacts = computeStepDeleteImpacts({
        source,
        includedStepIds: nextIncluded,
        draftActionsByStepId: effectiveDraftActions,
      })
      const hitImpact = nextImpacts.find((item) => item.removedStepId === stepId)
      if (hitImpact) {
        const downstreamNames = hitImpact.affectedSteps.map((s) => s.action).join('、')
        setStatusMessage({
          tone: 'warning',
          text: `已移出步骤「${hitImpact.removedStepAction}」，下游步骤（${downstreamNames}）的相关前置依赖已同步移除并重新编号。`,
        })
      } else {
        setStatusMessage({
          tone: 'info',
          text: '已更新保留步骤清单与依赖编号。',
        })
      }
    } else {
      setStatusMessage({
        tone: 'info',
        text: '已重新纳入该步骤并同步依赖编号。',
      })
    }
  }

  function handleToggleProposed(stepId: string, fieldIdx: number) {
    if (readOnlyRef.current || exportInFlightRef.current || planInFlightRef.current) {
      return
    }
    if (reconcileLiveSourceMutation()) {
      return
    }
    if (hasStructureErrorRef.current || !includedStepSet.has(stepId)) {
      return
    }
    const liveStep = source.steps.find((step) => step.stepId === stepId)
    const liveField = liveStep?.fields[fieldIdx]
    if (!liveField || liveField.plannedCandidate === undefined) {
      return
    }
    const key = makeProposedFieldKey(stepId, fieldIdx)
    const fieldSignature = computeProposedFieldSignature(stepId, fieldIdx, liveField)
    setOptedInProposedByKey((prev) => {
      const next = new Map(prev)
      if (next.get(key) === fieldSignature) {
        next.delete(key)
      } else {
        next.set(key, fieldSignature)
      }
      return next
    })
    setStatusMessage(null)
  }

  function handleReconfirmSourceChanges() {
    if (readOnlyRef.current || exportInFlightRef.current || planInFlightRef.current) return
    if (reconcileLiveSourceMutation()) return
    const liveFieldSigs = buildProposedFieldSignatureMap(source)
    setOptedInProposedByKey((prev) => pruneOptedInProposedMap(prev, liveFieldSigs).next)
    setNeedsSourceChangeReconfirm(false)
    setSourceChangePrunedCount(0)
    setStatusMessage({
      tone: 'info',
      text: '已核对最新来源字段与候选变更，导出与新计划生成拦截已解除。',
    })
  }

  function handleScrubDecoys() {
    if (readOnlyRef.current || exportInFlightRef.current || planInFlightRef.current) return
    if (reconcileLiveSourceMutation()) return

    const nextTitle = scrubDecoysFromTextForSource(
      effectiveDraftTitle,
      source,
      '未命名方法模板',
    )
    const nextActions = createActionMap()
    for (const step of source.steps) {
      const currentAction = readDraftAction(effectiveDraftActions, step.stepId, step.action)
      nextActions[step.stepId] = scrubDecoysFromTextForSource(
        currentAction,
        source,
        '通用操作步骤',
      )
    }

    const liveFieldSigs = buildProposedFieldSignatureMap(source)
    const liveHasStructureError = validateMethodSourceStructure(source).length > 0
    const liveOptedInKeys = deriveActiveOptedInKeys(
      effectiveOptedInByKey,
      liveFieldSigs,
      liveHasStructureError,
    )

    const remainingHits = scanCandidateOutputsForDecoys({
      source,
      draftTitle: nextTitle,
      includedStepIds: effectiveIncludedStepIds,
      draftActionsByStepId: nextActions,
      optedInProposedKeys: liveOptedInKeys,
    })

    setDraftTitle(nextTitle)
    setDraftActionsByStepId(nextActions)
    setHandwrittenConfirmed(false)
    setPlanDialogError(null)
    if (remainingHits.length > 0) {
      const hasRemainingEditable = remainingHits.some((hit) => hit.editable)
      setStatusMessage({
        tone: 'error',
        text: hasRemainingEditable
          ? '仍检测到编码或复杂形态的私有标识，请手动修改相关标题或步骤说明后再试，已继续禁止导出与生成新计划。'
          : '已清除可编辑字段中的私有标识，但来源不可编辑元数据仍存在未清除的私有标识，已继续禁止导出与生成新计划。',
      })
      return
    }

    const postScrubSnapshot = buildMethodTemplateSnapshot({
      source,
      draftTitle: nextTitle,
      includedStepIds: effectiveIncludedStepIds,
      draftActionsByStepId: nextActions,
      optedInProposedKeys: liveOptedInKeys,
    })
    if (!postScrubSnapshot.ok) {
      setStatusMessage(null)
      return
    }

    try {
      const postScrubMarkdown = activeRenderTemplate(postScrubSnapshot.snapshot)
      const postScrubMdHits = scanRenderedMarkdownForDecoys(
        postScrubMarkdown,
        source,
        postScrubSnapshot.snapshot,
      )
      if (postScrubMdHits.length > 0) {
        setStatusMessage({
          tone: 'error',
          text: '已清除可编辑字段中的私有标识，但渲染后的纯方法模板仍检测到私有标识，已继续禁止导出与生成新计划。',
        })
        return
      }
    } catch {
      setStatusMessage(null)
      return
    }

    setStatusMessage({
      tone: 'success',
      text: '已一键清除可编辑文本中的私有标识与历史编号；请核对手写说明并预览纯方法模板。',
    })
  }

  function handlePreviewMarkdown() {
    if (reconcileLiveSourceMutation()) {
      return
    }
    const liveOutput = evaluateLiveMethodOutput()
    if (!liveOutput.ok) {
      setPreviewOpen(false)
      setStatusMessage({
        tone: 'error',
        text:
          liveOutput.errorMessage ?? '纯方法模板快照尚未通过校验，无法生成 Markdown 预览。',
      })
      return
    }
    setPreviewOpen(true)
    setStatusMessage({
      tone: 'success',
      text: `已生成纯方法模板「${liveOutput.snapshot.title}」v${String(liveOutput.snapshot.version)} Markdown 预览（零历史、零私有标识）。`,
    })
  }

  async function handleExportTemplate() {
    if (readOnlyRef.current || offlineRef.current || exportInFlightRef.current) {
      return
    }
    if (reconcileLiveSourceMutation()) {
      return
    }
    if (
      hasStructureError ||
      hasStructureErrorRef.current ||
      effectiveNeedsSourceChangeReconfirm ||
      needsSourceChangeReconfirmRef.current
    ) {
      return
    }
    const handler = onExportRef.current
    if (!handler) return
    const liveOutput = evaluateLiveMethodOutput()
    if (!liveOutput.ok || liveOutput.handwrittenBlocked) {
      return
    }

    const snapshot = liveOutput.snapshot
    const markdown = liveOutput.markdown
    const fingerprint = JSON.stringify({ snapshot, markdown })

    const existingOp = pendingExportOpRef.current
    const clientOperationId =
      existingOp && existingOp.fingerprint === fingerprint
        ? existingOp.clientOperationId
        : createClientOperationId('method-export')
    pendingExportOpRef.current = { fingerprint, clientOperationId }

    const identityAtStart = activeIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const sourceSigAtStart = computeSourceCandidateStructureSignature(source)
    const decoySigAtStart = computeSourceDecoyInventorySignature(source)

    exportInFlightRef.current = true
    setExportSubmitting(true)
    setStatusMessage({
      tone: 'info',
      text: '正在导出纯方法模板…',
    })

    let driftedInPlace = false
    try {
      await handler({ snapshot, markdown, clientOperationId }, retainedOffsets())
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== epochAtStart ||
        !Object.is(activeIdentityRef.current, identityAtStart)
      ) {
        return
      }
      const liveSource = sourceRef.current
      const liveContextKey = contextKeyRef.current
      if (
        !Object.is(buildMethodIdentity(liveContextKey, liveSource), identityAtStart) ||
        !Object.is(computeSourceCandidateStructureSignature(liveSource), sourceSigAtStart) ||
        !Object.is(computeSourceDecoyInventorySignature(liveSource), decoySigAtStart)
      ) {
        driftedInPlace = true
        reconcileLiveSourceMutation(liveSource, liveContextKey)
        return
      }
      pendingExportOpRef.current = null
      setStatusMessage({
        tone: 'success',
        text: `已导出纯方法模板「${snapshot.title}」v${String(snapshot.version)}（${originalVersion(source)}）。`,
      })
    } catch (error) {
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== epochAtStart ||
        !Object.is(activeIdentityRef.current, identityAtStart)
      ) {
        return
      }
      const liveSource = sourceRef.current
      const liveContextKey = contextKeyRef.current
      if (
        !Object.is(buildMethodIdentity(liveContextKey, liveSource), identityAtStart) ||
        !Object.is(computeSourceCandidateStructureSignature(liveSource), sourceSigAtStart) ||
        !Object.is(computeSourceDecoyInventorySignature(liveSource), decoySigAtStart)
      ) {
        driftedInPlace = true
        reconcileLiveSourceMutation(liveSource, liveContextKey)
        return
      }
      setStatusMessage({
        tone: 'error',
        text: mapMethodError(error).message,
      })
    } finally {
      if (
        !driftedInPlace &&
        mountedRef.current &&
        scopeEpochRef.current === epochAtStart &&
        Object.is(activeIdentityRef.current, identityAtStart)
      ) {
        exportInFlightRef.current = false
        setExportSubmitting(false)
      }
    }
  }

  function handlePlanGroupCountChange(nextVal: string) {
    if (readOnlyRef.current || planInFlightRef.current) return
    setPlanGroupCountInput(nextVal)
    if (planGroupCountError !== null) {
      const check = parsePlanGroupCount(nextVal)
      if (check.valid) {
        setPlanGroupCountError(null)
      }
    }
  }

  function handlePlanGroupCountBlur() {
    setPlanGroupCountTouched(true)
    const check = parsePlanGroupCount(effectivePlanGroupCountInput)
    setPlanGroupCountError(check.valid ? null : check.message)
  }

  function handleOpenCreatePlanDialog() {
    if (readOnlyRef.current || offlineRef.current || planInFlightRef.current) {
      return
    }
    if (reconcileLiveSourceMutation()) {
      return
    }
    if (
      hasStructureError ||
      hasStructureErrorRef.current ||
      effectiveNeedsSourceChangeReconfirm ||
      needsSourceChangeReconfirmRef.current
    ) {
      return
    }
    if (!onCreatePlanRef.current) return
    const liveOutput = evaluateLiveMethodOutput()
    if (!liveOutput.ok || liveOutput.handwrittenBlocked) {
      return
    }

    setPlanGroupCountTouched(true)
    const check = parsePlanGroupCount(effectivePlanGroupCountInput)
    if (!check.valid) {
      setPlanGroupCountError(check.message)
      setStatusMessage({
        tone: 'error',
        text: check.message,
      })
      planGroupCountInputRef.current?.focus()
      return
    }

    setPlanGroupCountError(null)
    setPlanDialogError(null)
    setPlanDialogTrigger(createPlanBtnRef.current)
    setPlanDialogOpen(true)
  }

  function handleClosePlanDialog() {
    if (planInFlightRef.current || effectivePlanSubmitting) return
    setPlanDialogOpen(false)
    setPlanDialogError(null)
  }

  async function handleConfirmCreatePlan() {
    if (readOnlyRef.current || offlineRef.current || planInFlightRef.current) {
      return
    }
    if (reconcileLiveSourceMutation()) {
      return
    }
    if (
      hasStructureError ||
      hasStructureErrorRef.current ||
      effectiveNeedsSourceChangeReconfirm ||
      needsSourceChangeReconfirmRef.current
    ) {
      return
    }
    const handler = onCreatePlanRef.current
    if (!handler) return
    const liveOutput = evaluateLiveMethodOutput()
    if (!liveOutput.ok || liveOutput.handwrittenBlocked) {
      setPlanDialogOpen(false)
      return
    }

    const check = parsePlanGroupCount(effectivePlanGroupCountInput)
    if (!check.valid) {
      setPlanGroupCountError(check.message)
      setPlanDialogOpen(false)
      planGroupCountInputRef.current?.focus()
      return
    }

    const snapshot = liveOutput.snapshot
    const fingerprint = JSON.stringify({
      snapshot,
      groupCount: check.value,
      sourceWorkflowCode: source.sourceWorkflowCode,
      sourceWorkflowVersion: source.sourceWorkflowVersion,
    })

    const existingOp = pendingCreatePlanOpRef.current
    const clientOperationId =
      existingOp && existingOp.fingerprint === fingerprint
        ? existingOp.clientOperationId
        : createClientOperationId('method-plan')
    pendingCreatePlanOpRef.current = { fingerprint, clientOperationId }

    const payload: NewPlanFromMethodPayload = {
      methodTitle: snapshot.title,
      methodVersion: snapshot.version,
      sourceWorkflowCode: source.sourceWorkflowCode,
      sourceWorkflowVersion: source.sourceWorkflowVersion,
      execution: 'planned',
      countedRuns: 0,
      groupCount: check.value,
      snapshot,
      clientOperationId,
    }

    const identityAtStart = activeIdentityRef.current
    const epochAtStart = scopeEpochRef.current
    const sourceSigAtStart = computeSourceCandidateStructureSignature(source)
    const decoySigAtStart = computeSourceDecoyInventorySignature(source)

    planInFlightRef.current = true
    setPlanSubmitting(true)
    setPlanDialogError(null)

    let driftedInPlace = false
    try {
      await handler(payload, retainedOffsets())
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== epochAtStart ||
        !Object.is(activeIdentityRef.current, identityAtStart)
      ) {
        return
      }
      const liveSource = sourceRef.current
      const liveContextKey = contextKeyRef.current
      if (
        !Object.is(buildMethodIdentity(liveContextKey, liveSource), identityAtStart) ||
        !Object.is(computeSourceCandidateStructureSignature(liveSource), sourceSigAtStart) ||
        !Object.is(computeSourceDecoyInventorySignature(liveSource), decoySigAtStart)
      ) {
        driftedInPlace = true
        reconcileLiveSourceMutation(liveSource, liveContextKey)
        return
      }
      pendingCreatePlanOpRef.current = null
      setPlanDialogOpen(false)
      setStatusMessage({
        tone: 'success',
        text: `已基于纯方法模板 v${String(snapshot.version)} 生成 ${String(check.value)} 组未执行新计划（execution: planned，已运行次数 0，零历史样本与实测带入）。`,
      })
    } catch (error) {
      if (
        !mountedRef.current ||
        scopeEpochRef.current !== epochAtStart ||
        !Object.is(activeIdentityRef.current, identityAtStart)
      ) {
        return
      }
      const liveSource = sourceRef.current
      const liveContextKey = contextKeyRef.current
      if (
        !Object.is(buildMethodIdentity(liveContextKey, liveSource), identityAtStart) ||
        !Object.is(computeSourceCandidateStructureSignature(liveSource), sourceSigAtStart) ||
        !Object.is(computeSourceDecoyInventorySignature(liveSource), decoySigAtStart)
      ) {
        driftedInPlace = true
        reconcileLiveSourceMutation(liveSource, liveContextKey)
        return
      }
      const mapped = mapMethodError(error)
      setPlanDialogError(mapped.message)
      setStatusMessage({
        tone: 'error',
        text: mapped.message,
      })
    } finally {
      if (
        !driftedInPlace &&
        mountedRef.current &&
        scopeEpochRef.current === epochAtStart &&
        Object.is(activeIdentityRef.current, identityAtStart)
      ) {
        planInFlightRef.current = false
        setPlanSubmitting(false)
      }
    }
  }

  const showGroupCountInvalid =
    overCapacity ||
    effectivePlanGroupCountError !== null ||
    (effectivePlanGroupCountTouched && !parsedGroupCount.valid)
  const resolvedGroupCountError =
    overCapacity ? '按当前步骤最多可建 ' + groupLimit + ' 组，请减少组数或步骤。' : effectivePlanGroupCountError ??
    (effectivePlanGroupCountTouched && !parsedGroupCount.valid ? parsedGroupCount.message : null)

  const planGroupDescribedBy = [
    planGroupHintId,
    resolvedGroupCountError !== null ? planGroupErrorId : null,
  ]
    .filter((id): id is string => id !== null)
    .join(' ')

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      data-testid="method-view-root"
    >
      <header className={styles.header}>
        <div className={styles.headerText}>
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className={styles.title}>
            方法模板提取与纯模板复核
          </h2>
        </div>
        <div className={styles.versionRow}>
          <MethodVersion source={source} next={nextVersion} />
          {clearedAudit.sampleCount === 0 && (
            <span className={`${styles.badge} ${styles.badgeSuccess}`}>无物理样本编号带入</span>
          )}
          {saveState && (
            <SaveStatus
              value={saveState}
              detail={saveStateDetail}
              onRetry={onRetrySave}
              onInspectConflict={onInspectConflict}
            />
          )}
        </div>
      </header>

      <div
        role="status"
        aria-live="polite"
        data-testid="method-status-banner"
        className={`${styles.banner} ${
          displayedStatus.tone === 'error'
            ? styles.bannerDanger
            : displayedStatus.tone === 'warning'
              ? styles.bannerWarning
              : displayedStatus.tone === 'success'
                ? styles.bannerSuccess
                : styles.bannerInfo
        }`}
      >
        <div className={styles.bannerRow}>
          <span className={styles.bannerIcon}>
            {displayedStatus.tone === 'error' || displayedStatus.tone === 'warning' ? (
              <FailedAlertIcon size={18} />
            ) : (
              <SyncedCheckIcon size={18} />
            )}
          </span>
          <p className={styles.bodyText}>{displayedStatus.text}</p>
        </div>
      </div>

      {hasStructureError && (
        <div
          role="alert"
          data-testid="method-structure-error"
          className={`${styles.banner} ${styles.bannerDanger}`}
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <FailedAlertIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <h3 className={styles.bannerTitle}>
                已拦截：来源步骤结构或依赖校验失败（禁止预览、导出及生成新计划）
              </h3>
              <ul className={styles.bulletList}>
                {sourceStructureErrors.map((reason, idx) => (
                  <li key={`structure-err-${String(idx)}`}>{reason}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {effectiveNeedsSourceChangeReconfirm && (
        <div
          role="alert"
          data-testid="method-source-reconfirm-banner"
          className={`${styles.banner} ${styles.bannerWarning}`}
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <FailedAlertIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <h3 className={styles.bannerTitle}>
                来源字段或候选条件已变更，需重新核对确认后方可导出或生成新计划
              </h3>
              <p className={styles.bodyText}>
                检测到同一上下文下的来源步骤、字段顺序或计划候选值发生变化；
                {effectiveSourceChangePrunedCount > 0
                  ? `已自动清空 ${String(effectiveSourceChangePrunedCount)} 项失效的推荐条件勾选，未重新确认的新候选值不会进入快照或 Markdown。`
                  : '原导出与计划生成确认已失效，请核对最新来源候选后再继续。'}
              </p>
              <div className={styles.actionRow}>
                <button
                  type="button"
                  data-testid="method-reconfirm-changes-btn"
                  className={styles.secondaryBtn}
                  disabled={readOnly || effectiveExportSubmitting || effectivePlanSubmitting}
                  onClick={handleReconfirmSourceChanges}
                >
                  我已核对最新来源候选，解除导出拦截
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {blockedByPrivateDecoy && (
        <div
          role="alert"
          data-testid="method-decoy-alert"
          className={`${styles.banner} ${styles.bannerDanger}`}
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <FailedAlertIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <h3 className={styles.bannerTitle}>
                已拦截：检测到私有标识、本机路径或历史编号诱饵（禁止导出纯方法模板）
              </h3>
              <p className={styles.bodyText}>
                为保护私密信息，以下仅报告命中坐标与风险类型，不回显原始私密内容：
              </p>
              <ul className={styles.bulletList}>
                {allDecoyHits.map((hit, idx) => {
                  const coord =
                    hit.location === 'title'
                      ? '模板标题'
                      : hit.location === 'markdown'
                        ? 'Markdown 渲染输出'
                        : `步骤 ${String(hit.stepNumber ?? '?')}（${hit.stepId ?? ''} · ${formatDecoyFieldLabel(hit.fieldName)}）`
                  return (
                    <li key={`${hit.location}-${hit.stepId ?? 'root'}-${hit.fieldName}-${hit.category}-${String(idx)}`}>
                      {coord}：命中{formatDecoyCategoryLabel(hit.category)}（{hit.count} 处）
                      {!hit.editable ? '（来源元数据不可直接编辑，请返回上游修正）' : ''}
                    </li>
                  )
                })}
              </ul>
              <div className={styles.actionRow}>
                <button
                  type="button"
                  data-testid="method-scrub-decoys-btn"
                  className={styles.dangerBtn}
                  disabled={
                    readOnly ||
                    !hasEditableDecoyHits ||
                    effectiveExportSubmitting ||
                    effectivePlanSubmitting
                  }
                  onClick={handleScrubDecoys}
                >
                  一键清除私有标识与历史编号
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {stepDeleteImpacts.length > 0 && (
        <div
          role="status"
          data-testid="method-step-delete-impact"
          className={`${styles.banner} ${styles.bannerWarning}`}
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <FailedAlertIcon size={18} />
            </span>
            <div className={styles.bannerBody}>
              <h3 className={styles.bannerTitle}>步骤删除依赖变更提示</h3>
              <ul className={styles.bulletList}>
                {stepDeleteImpacts.map((impact, impactIdx) => (
                  <li key={`${impact.removedStepId}::${String(impactIdx)}`}>
                    已移出步骤「{impact.removedStepAction}」（{impact.removedStepId}），影响下游步骤：
                    {impact.affectedSteps
                      .map(
                        (downstream) =>
                          `「${downstream.action}」（依赖已移除并重排为 ${
                            downstream.remappedDependsOn.length > 0
                              ? `步骤 ${downstream.remappedDependsOn.join('、')}`
                              : '无前置依赖'
                          }）`,
                      )
                      .join('；')}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* Auditable Retained Whitelist vs Mandatory Cleared List */}
      <div className={styles.checklistGrid}>
        <div
          className={`${styles.checklistBox} ${styles.checklistRetained}`}
          data-testid="method-retained-list"
        >
          <h3 className={styles.cardSubheading}>保留清单（白名单写入纯方法模板）</h3>
          <ul className={styles.bulletList}>
            <li>
              模板名称与新版本：{effectiveDraftTitle.trim() || '（待填写）'} · v{nextVersion}
              （{originalVersion(source)}）
            </li>
            <li>纯模板范围：scope: method · execution: planned（未执行状态）</li>
            <li>
              保留步骤（{effectiveIncludedStepIds.length} / {source.steps.length} 步，依赖按 1-based 重排）：
              {source.steps
                .filter((step) => includedStepSet.has(step.stepId))
                .map((step) => {
                  const num = includedIndexMap.get(step.stepId) ?? 0
                  const action = (
                    hasStructureError
                      ? step.action
                      : readDraftAction(effectiveDraftActions, step.stepId, step.action)
                  ).trim()
                  const deps = step.dependsOnIds
                    .map((depId) => includedIndexMap.get(depId))
                    .filter((d): d is number => d !== undefined)
                  const depLabel = deps.length > 0 ? `依赖步骤 ${deps.join('、')}` : '起点步骤'
                  const expLabel = step.experiment
                    ? `，固定实验模板 ${step.experiment.title} v${String(step.experiment.version)}`
                    : ''
                  const ruleLabel = step.rule ? `，规则：${step.rule}` : ''
                  return `步骤 ${String(num)}「${action}」（${step.optional ? '可选' : '必需'}，${depLabel}${expLabel}${ruleLabel}）`
                })
                .join('；')}
            </li>
            <li>
              显式勾选的计划推荐条件（仅 planned）：
              {optedInSummaryItems.length > 0
                ? optedInSummaryItems.join('；')
                : '0 项已勾选（未勾选字段仅保留名称与单位，绝不带入实测值）'}
            </li>
          </ul>
        </div>

        <div
          className={`${styles.checklistBox} ${styles.checklistCleared}`}
          data-testid="method-cleared-list"
        >
          <h3 className={styles.cardSubheading}>强制清空清单（零历史进入模板）</h3>
          <ul className={styles.bulletList}>
            <li>历史实验与记录编号：已清空 {clearedAudit.recordCount} 项（不带入模板）</li>
            <li>
              历史样本编号：已清空 {clearedAudit.sampleCount} 项
              {clearedAudit.sampleCount === 0
                ? '（无物理样本编号带入）'
                : '（不带入模板）'}
            </li>
            <li>
              历史实测值与结果：已清空 {clearedAudit.actualValueCount} 项（绝不作为推荐默认值）
            </li>
            <li>实际发生日期：已清空 {clearedAudit.actualDateCount} 项（不带入模板）</li>
            <li>返工 / 重试关联：已清空 {clearedAudit.reworkLinkCount} 项（不带入模板）</li>
            <li>原件附件与来源引用：已清空 {clearedAudit.attachmentCount} 项（不带入模板）</li>
            <li>
              个人身份标识：已拦截清空 {clearedAudit.personalIdentifierCount} 项（不回显原文）
            </li>
            <li>
              本机私有路径：已拦截清空 {clearedAudit.privatePathCount} 项（不回显原文）
            </li>
            <li>
              组内讨论摘录：已拦截清空 {clearedAudit.discussionCommentCount} 项（不回显原文）
            </li>
            <li>{ZERO_HISTORY_PROMISE_TEXT}</li>
          </ul>
        </div>
      </div>

      <form
        className={styles.form}
        aria-labelledby={headingId}
        onSubmit={handleFormSubmit}
        noValidate
      >
        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>模板基本信息与步骤裁剪</legend>

          <div className={styles.fieldGroup}>
            <label htmlFor={titleInputId} className={styles.fieldLabel}>
              方法模板标题
            </label>
            <span id={titleHintId} className={styles.mutedText}>
              仅保留可复用的通用方法名称，勿包含具体实验编号、个人姓名或本机路径。
            </span>
            <input
              id={titleInputId}
              name="methodTitle"
              type="text"
              data-testid="method-title-input"
              className={styles.textInput}
              value={effectiveDraftTitle}
              disabled={readOnly || effectiveExportSubmitting || effectivePlanSubmitting}
              aria-describedby={
                effectiveDraftTitle.trim().length === 0
                  ? `${titleHintId} ${titleErrorId}`
                  : titleHintId
              }
              aria-invalid={
                effectiveDraftTitle.trim().length === 0 ||
                decoyHits.some((hit) => hit.location === 'title')
              }
              required
              onChange={(event) => handleTitleChange(event.target.value)}
            />
            {effectiveDraftTitle.trim().length === 0 && (
              <p id={titleErrorId} role="alert" className={styles.fieldError}>
                方法模板标题不能为空。
              </p>
            )}
          </div>

          <ol className={styles.stepList}>
            {source.steps.map((step, stepIdx) => {
              const stepKey = `${step.stepId}::${String(stepIdx)}`
              const isIncluded = includedStepSet.has(step.stepId)
              const includedIndex = includedIndexMap.get(step.stepId)
              const actionInputId = `${idPrefix}-action-${String(stepIdx)}-${step.stepId}`
              const stepToggleId = `${idPrefix}-toggle-${String(stepIdx)}-${step.stepId}`
              const actionValue = hasStructureError
                ? step.action
                : readDraftAction(effectiveDraftActions, step.stepId, step.action)
              const stepHasDecoy = blockedStepIds.has(step.stepId)
              const isLastIncludedStep = isIncluded && effectiveIncludedStepIds.length <= 1

              const remappedDeps = step.dependsOnIds
                .map((depId) => includedIndexMap.get(depId))
                .filter((idx): idx is number => idx !== undefined)

              return (
                <li
                  key={stepKey}
                  className={`${styles.stepCard} ${!isIncluded ? styles.stepCardExcluded : ''} ${
                    stepHasDecoy ? styles.stepCardBlocked : ''
                  }`}
                >
                  <div className={styles.stepHeader}>
                    <div className={styles.checkboxRow}>
                      <input
                        id={stepToggleId}
                        name={`include-${String(stepIdx)}-${step.stepId}`}
                        type="checkbox"
                        className={styles.checkboxInput}
                        data-testid={`method-step-toggle-${step.stepId}`}
                        checked={isIncluded}
                        disabled={
                          readOnly ||
                          hasStructureError ||
                          effectiveExportSubmitting ||
                          effectivePlanSubmitting ||
                          isLastIncludedStep
                        }
                        onChange={() => handleToggleStep(step.stepId)}
                      />
                      <label htmlFor={stepToggleId} className={styles.checkboxLabel}>
                        {isIncluded
                          ? `保留步骤 ${String(includedIndex ?? '')}（${step.stepId}）`
                          : `已移出步骤（${step.stepId}）`}
                      </label>
                    </div>
                    <div className={styles.versionRow}>
                      <span
                        className={`${styles.badge} ${
                          step.optional ? styles.badgeWarning : styles.badgePrimary
                        }`}
                      >
                        {step.optional ? '可选步骤' : '必需步骤'}
                      </span>
                      {isIncluded && (
                        <span className={styles.badge}>
                          {remappedDeps.length > 0
                            ? `依赖步骤 ${remappedDeps.join('、')}`
                            : '并行起点 / 无前置依赖'}
                        </span>
                      )}
                      {step.experiment && (
                        <span className={`${styles.badge} ${styles.badgeInfo}`}>
                          实验模板：{step.experiment.title} v{step.experiment.version}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className={styles.fieldGroup}>
                    <label htmlFor={actionInputId} className={styles.fieldLabel}>
                      步骤动作说明（可编辑）
                    </label>
                    <input
                      id={actionInputId}
                      name={`action-${String(stepIdx)}-${step.stepId}`}
                      type="text"
                      data-testid={`method-action-input-${step.stepId}`}
                      className={styles.textInput}
                      value={actionValue}
                      disabled={
                        readOnly ||
                        hasStructureError ||
                        !isIncluded ||
                        effectiveExportSubmitting ||
                        effectivePlanSubmitting
                      }
                      aria-describedby={
                        isIncluded && actionValue.trim().length === 0
                          ? `${actionInputId}-error`
                          : undefined
                      }
                      aria-invalid={
                        isIncluded && (actionValue.trim().length === 0 || stepHasDecoy)
                      }
                      onChange={(event) => handleActionChange(step.stepId, event.target.value)}
                    />
                    {isIncluded && actionValue.trim().length === 0 && (
                      <p id={`${actionInputId}-error`} role="alert" className={styles.fieldError}>
                        保留步骤的动作说明不能为空。
                      </p>
                    )}
                  </div>

                  <div className={styles.stepMeta}>
                    <span>输入角色：{step.inputs.length > 0 ? step.inputs.join('、') : '无'}</span>
                    <span>产出角色：{step.outputs.length > 0 ? step.outputs.join('、') : '无'}</span>
                    {step.rule && <span>通用规则：{step.rule}</span>}
                  </div>

                  {step.handwrittenNote && (
                    <div className={styles.handwrittenNoteBox}>
                      原手写备注（仅用于核对，绝不写入模板）：{step.handwrittenNote}
                    </div>
                  )}

                  {step.fields.length > 0 && (
                    <div className={styles.proposedList}>
                      <p className={styles.cardSubheading}>
                        字段与计划推荐条件（显式勾选才会写入 proposed，历史实测值绝不带入）
                      </p>
                      {step.fields.map((field, fieldIdx) => {
                        const toggleId = `${idPrefix}-proposed-${String(stepIdx)}-${step.stepId}-${String(fieldIdx)}`
                        const fieldKey = makeProposedFieldKey(step.stepId, fieldIdx)
                        const rowKey = `${stepKey}::field::${String(fieldIdx)}`
                        const hasPlannedCandidate = field.plannedCandidate !== undefined
                        const isChecked =
                          !hasStructureError &&
                          hasPlannedCandidate &&
                          effectiveOptedInKeys.has(fieldKey)
                        const unitText = field.unit ? `（单位：${field.unit}）` : ''

                        return (
                          <div key={rowKey} className={styles.proposedRow}>
                            <input
                              id={toggleId}
                              name={`proposed-${String(stepIdx)}-${step.stepId}-${String(fieldIdx)}`}
                              type="checkbox"
                              className={styles.checkboxInput}
                              data-testid={`method-proposed-toggle-${step.stepId}-${String(fieldIdx)}`}
                              checked={isChecked}
                              disabled={
                                readOnly ||
                                hasStructureError ||
                                !isIncluded ||
                                !hasPlannedCandidate ||
                                effectiveExportSubmitting ||
                                effectivePlanSubmitting
                              }
                              onChange={() => handleToggleProposed(step.stepId, fieldIdx)}
                            />
                            <label htmlFor={toggleId} className={styles.checkboxLabel}>
                              {field.label}
                              {unitText}：
                              {hasPlannedCandidate
                                ? `勾选以带入计划推荐值 ${formatProposedValue(field.plannedCandidate)}（role: planned）`
                                : '无计划推荐候选值（历史实测已清空，仅保留字段名）'}
                            </label>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
        </fieldset>

        {/* Handwritten Warning Review & Confirmation Gate */}
        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>手写说明核对与确认</legend>

          <div
            data-testid="method-handwritten-warnings"
            className={`${styles.banner} ${
              handwrittenWarnings.length > 0 ? styles.bannerWarning : styles.bannerSuccess
            }`}
          >
            {handwrittenWarnings.length > 0 ? (
              <div className={styles.bannerBody}>
                <p className={styles.bannerTitle}>
                  检测到 {handwrittenWarnings.length} 条手写说明核对提醒（导出与生成新计划前需勾选确认）
                </p>
                <ul className={styles.bulletList}>
                  {handwrittenWarnings.map((warn) => (
                    <li key={warn.id}>{warn.reason}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className={styles.bodyText}>
                未检测到疑似历史日期、批次编号或实测数值残留，可直接预览、导出或生成新计划。
              </p>
            )}
          </div>

          <div
            className={`${styles.checkboxCard} ${
              handwrittenGateBlocked ? styles.checkboxCardWarn : ''
            }`}
          >
            <input
              id={handwrittenConfirmId}
              name="handwrittenConfirmed"
              type="checkbox"
              className={styles.checkboxInput}
              data-testid="method-handwritten-confirm"
              checked={effectiveHandwrittenConfirmed}
              disabled={readOnly || effectiveExportSubmitting || effectivePlanSubmitting}
              onChange={(event) => {
                if (readOnlyRef.current || exportInFlightRef.current || planInFlightRef.current) {
                  return
                }
                if (reconcileLiveSourceMutation()) {
                  return
                }
                setHandwrittenConfirmed(event.target.checked)
                setStatusMessage(null)
              }}
            />
            <label htmlFor={handwrittenConfirmId} className={styles.checkboxLabel}>
              {HANDWRITTEN_CONFIRM_LABEL}
            </label>
          </div>
        </fieldset>

        {/* Pure Markdown Preview & Export */}
        <div className={styles.card}>
          <h3 className={styles.sectionHeading}>纯方法模板预览与导出</h3>
          <p className={styles.mutedText}>
            严格通过封闭白名单构建 TemplateSnapshot，经纯模板渲染器生成纯文本 Markdown，不包含任何历史实测或私有标识。
          </p>

          <div className={styles.actionRow}>
            <button
              type="button"
              data-testid="method-preview-md-btn"
              className={styles.secondaryBtn}
              disabled={!canPreviewMarkdown}
              onClick={handlePreviewMarkdown}
            >
              预览纯方法模板 Markdown
            </button>

            <button
              type="button"
              data-testid="method-export-btn"
              className={styles.primaryBtn}
              disabled={!canExport}
              onClick={() => {
                void handleExportTemplate()
              }}
            >
              {effectiveExportSubmitting ? '正在导出模板…' : `导出纯方法模板（v${String(nextVersion)}）`}
            </button>
          </div>

          {showMarkdownOutput && (
            <pre data-testid="method-markdown-output" className={styles.markdownPre}>
              {markdownRenderResult.markdown}
            </pre>
          )}
        </div>

        {/* Create New Unexecuted Plan From Method Template */}
        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>使用模板生成未执行新计划</legend>
          <p className={styles.mutedText}>
            仅生成未执行计划（execution: planned，初始已运行次数为 0），不复制原工作流的历史样本、实测结果、发生日期或附件。
          </p>

          <div className={styles.planBar}>
            <div className={styles.fieldGroup}>
              <label htmlFor={planGroupCountId} className={styles.fieldLabel}>
                计划组数 / 批次数
              </label>
              <span id={planGroupHintId} className={styles.mutedText}>
                {groupLimit ? '支持 ' + MIN_PLAN_GROUP_COUNT + ' 至 ' + groupLimit + ' 组' : '请减少保留的步骤'}
              </span>
              {snapshotResult.ok && parsedGroupCount.valid && !overCapacity && <small role="status">
                共 {parsedGroupCount.value * snapshotResult.snapshot.steps.length} 步，各组独立复制依赖，组间无依赖。
              </small>}
              <input
                ref={planGroupCountInputRef}
                id={planGroupCountId}
                name="planGroupCount"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="off"
                data-testid="method-plan-group-count"
                className={`${styles.textInput} ${styles.numericInput}`}
                value={effectivePlanGroupCountInput}
                disabled={readOnly || effectivePlanSubmitting}
                aria-describedby={planGroupDescribedBy}
                aria-invalid={showGroupCountInvalid}
                onChange={(event) => handlePlanGroupCountChange(event.target.value)}
                onBlur={handlePlanGroupCountBlur}
              />
              {resolvedGroupCountError !== null && (
                <p id={planGroupErrorId} role="alert" className={styles.fieldError}>
                  {resolvedGroupCountError}
                </p>
              )}
            </div>

            <button
              ref={createPlanBtnRef}
              type="button"
              data-testid="method-create-plan-btn"
              className={styles.primaryBtn}
              disabled={!canStartCreatePlan}
              onClick={handleOpenCreatePlanDialog}
            >
              使用模板生成新计划
            </button>
          </div>
        </fieldset>
      </form>

      <Dialog
        open={effectivePlanDialogOpen}
        title="确认使用模板生成未执行新计划"
        description="新计划将固定引用本次提取的方法模板版本，不包含任何历史样本、实测结果、日期或附件。"
        dismissible={!effectivePlanSubmitting}
        onClose={handleClosePlanDialog}
        initialFocusRef={planDialogCancelBtnRef}
        returnFocusTo={planDialogTrigger}
        getFallbackFocusTarget={() => headingRef.current}
        footer={
          <>
            <button
              ref={planDialogCancelBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={effectivePlanSubmitting}
              onClick={handleClosePlanDialog}
            >
              取消
            </button>
            <button
              type="button"
              data-testid="method-new-plan-dialog-confirm"
              className={styles.primaryBtn}
              disabled={
                effectivePlanSubmitting ||
                readOnly ||
                offline ||
                hasStructureError ||
                blockedByPrivateDecoy ||
                effectiveNeedsSourceChangeReconfirm ||
                handwrittenGateBlocked ||
                !snapshotResult.ok ||
                !markdownRenderResult.ok
              }
              onClick={() => {
                void handleConfirmCreatePlan()
              }}
            >
              {effectivePlanSubmitting ? '正在生成新计划…' : '确认生成未执行计划'}
            </button>
          </>
        }
      >
        <div className={styles.dialogStack}>
          {effectivePlanDialogError !== null && (
            <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
              <p className={styles.bodyText}>{effectivePlanDialogError}</p>
            </div>
          )}

          {snapshotResult.ok && parsedGroupCount.valid && (
            <dl className={styles.metaTable}>
              <div className={styles.metaPair}>
                <dt className={styles.metaTerm}>方法模板与固定版本</dt>
                <dd className={styles.metaDesc}>
                  {snapshotResult.snapshot.title}（v{snapshotResult.snapshot.version}）
                </dd>
              </div>
              <div className={styles.metaPair}>
                <dt className={styles.metaTerm}>新计划执行状态</dt>
                <dd className={styles.metaDesc}>未执行计划（execution: planned）</dd>
              </div>
              <div className={styles.metaPair}>
                <dt className={styles.metaTerm}>初始运行次数</dt>
                <dd className={styles.metaDesc}>0 次（countedRuns: 0）</dd>
              </div>
              <div className={styles.metaPair}>
                <dt className={styles.metaTerm}>计划组数 / 批次数</dt>
                <dd className={styles.metaDesc}>{parsedGroupCount.value} 组</dd>
              </div>
              <div className={styles.metaPair}>
                <dt className={styles.metaTerm}>历史数据隔离</dt>
                <dd className={styles.metaDesc}>
                  不带入历史样本、实测值、发生日期或原件附件。{originalVersion(source)}。
                </dd>
              </div>
            </dl>
          )}
        </div>
      </Dialog>
    </section>
  )
}
