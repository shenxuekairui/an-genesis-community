import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import type { SaveState } from '../../../../contracts/core.ts'
import type {
  ProcessRecord,
  ProcessSnapshot,
  RenderProcess,
} from '../../../../contracts/process.ts'
import { renderProcess as defaultRenderProcess } from '../../../../modules/render/markdown/index.ts'
import { Dialog, SaveStatus } from '../../ui/index.ts'
import {
  MISSING_STEP_RELATIONS_IDENTITY_CODE,
  OPTIONAL_STEP_FIELDS,
  SECTION_KEYS,
  STEP_STATE_OPTIONS,
  areStepRelationsEqual,
  buildMissingStepRelationsIdentityIssue,
  buildSingleRecordSnapshot,
  canCarryOverStepRelations,
  computeStepDeletionImpact,
  computeUnreferencedAfterStepRemoval,
  computeUnreferencedRecordCodes,
  countRecordReferences,
  createEmptyWorkflowStep,
  createReworkStep,
  createWorkflowDraft,
  detectStepDependencyCycle,
  findForbiddenUnicode,
  formatEventKind,
  formatEvidenceStatus,
  formatExecution,
  formatOccurred,
  formatRecordKind,
  formatSectionLabel,
  formatStepState,
  hasAuthoritativeStepRelationSemantics,
  isCountedExecution,
  isWorkflowDraftDirty,
  mapWorkflowSaveError,
  moveStep,
  normalizeStepRelations,
  removeStepAndCleanRelations,
  summarizeWorkflowGraph,
  validateExplicitStepRelations,
  validateWorkflowDraft,
  wouldCreateDependencyCycle,
  type EditableWorkflowStep,
  type OptionalStepField,
  type ProcessEvidence,
  type WorkflowDraft,
  type WorkflowExtractMethodContext,
  type WorkflowGraphSavePayload,
  type WorkflowSnapshot,
  type WorkflowStepRelation,
  type WorkflowStepState,
  type WorkflowValidationIssue,
} from './workflow-state.ts'
import styles from './workflow.module.css'

export type WorkflowExportPayload = {
  scope: 'workflow' | 'record'
  snapshot: ProcessSnapshot
  markdown: string
}

export type WorkflowViewProps = {
  snapshot: WorkflowSnapshot
  workflowKey?: string | number | undefined
  methodLabel?: string | null | undefined
  methodVersion?: number | undefined
  stepRelations?: readonly WorkflowStepRelation[] | undefined
  enableGraphControls?: boolean | undefined
  saveState?: SaveState | undefined
  offline?: boolean | undefined
  readOnly?: boolean | undefined
  renderProcess?: RenderProcess | undefined
  onSaveWorkflow?: ((next: WorkflowSnapshot) => Promise<void> | void) | undefined
  onSaveWorkflowGraph?: ((payload: WorkflowGraphSavePayload) => Promise<void> | void) | undefined
  onExtractMethod?: ((context: WorkflowExtractMethodContext) => void) | undefined
  onExportMarkdown?: ((payload: WorkflowExportPayload) => Promise<void> | void) | undefined
  onOpenRecord?: ((code: string, trigger: HTMLButtonElement) => void) | undefined
  onRetrySync?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
}

type PendingFocusIntent =
  | { kind: 'step-button', key: string }
  | { kind: 'step-action', stepId: string }
  | { kind: 'step-state', stepId: string }
  | { kind: 'step-optional', key: string }
  | { kind: 'title' }
  | { kind: 'question' }
  | { kind: 'validation-alert' }
  | { kind: 'invalid-graph-error' }
  | { kind: 'cycle-error' }
  | { kind: 'save-error' }
  | { kind: 'save-button' }
  | { kind: 'gap-remove', index: number }
  | { kind: 'gap-empty' }
  | { kind: 'todo-remove', index: number }
  | { kind: 'todo-empty' }

type PendingFocusTarget = PendingFocusIntent & { seq: number }

type SaveAck = {
  fromVersion: number
  contentSig: string
  relationsSig: string | null
}

type PendingRemoteUpdate = {
  readonly snapshot: WorkflowSnapshot
  readonly stepRelations: readonly WorkflowStepRelation[] | undefined
}

type GraphlessRelationTransition = {
  readonly sourceRelations: readonly WorkflowStepRelation[] | undefined
  readonly nextExplicitIssues: readonly WorkflowValidationIssue[]
  readonly resetHasGraphContext: boolean
  readonly verified: boolean
}

function resolveGraphlessRelationTransition(params: {
  committedSnapshot: WorkflowSnapshot
  committedRelations: readonly WorkflowStepRelation[]
  explicitGraphIssues: readonly WorkflowValidationIssue[]
  target: WorkflowSnapshot
}): GraphlessRelationTransition {
  const { committedSnapshot, committedRelations, explicitGraphIssues, target } = params
  const versionUpgraded = target.version > committedSnapshot.version
  const hasIdentityMissingBlock = explicitGraphIssues.some(
    (issue) => issue.code === MISSING_STEP_RELATIONS_IDENTITY_CODE,
  )
  const hasOnlyStaleExplicitInvalid =
    explicitGraphIssues.length > 0 && !hasIdentityMissingBlock

  if (versionUpgraded && hasOnlyStaleExplicitInvalid) {
    return {
      sourceRelations: undefined,
      nextExplicitIssues: [],
      resetHasGraphContext: true,
      verified: false,
    }
  }

  if (
    hasIdentityMissingBlock ||
    (hasAuthoritativeStepRelationSemantics(committedRelations) &&
      !canCarryOverStepRelations(committedSnapshot.steps, target.steps))
  ) {
    return {
      sourceRelations: undefined,
      nextExplicitIssues: [buildMissingStepRelationsIdentityIssue(target.version)],
      resetHasGraphContext: false,
      verified: false,
    }
  }

  return {
    sourceRelations: committedRelations,
    nextExplicitIssues: versionUpgraded ? [] : explicitGraphIssues,
    resetHasGraphContext: false,
    verified: false,
  }
}

type RemoveConfirmState = {
  stepId: string
  stepIndex: number
  stepAction: string
  trigger: HTMLButtonElement | null
}

type PreviewDialogState = {
  scope: 'workflow' | 'record'
  title: string
  snapshot: ProcessSnapshot
  markdown: string
  exportStatus: 'idle' | 'exporting' | 'exported' | 'failed'
  exportError: string | null
  trigger: HTMLButtonElement | null
}

const SAFE_RENDER_ERROR_MESSAGE =
  '无法生成离线过程 Markdown：当前快照数据未通过安全或日期完整性校验。'

const SAFE_EXPORT_ERROR_MESSAGE =
  '导出 Markdown 失败，请稍后重试或先复制内容。'

const OPTIONAL_STEP_FIELD_META: readonly { key: OptionalStepField, label: string }[] = [
  { key: 'input', label: '输入' },
  { key: 'parameters', label: '参数' },
  { key: 'output', label: '产出' },
  { key: 'decision', label: '判断' },
  { key: 'reason', label: '原因' },
  { key: 'next', label: '下一步' },
]

function buildWorkflowIdentity(
  workflowKey: string | number | undefined,
  code: string,
): string {
  if (workflowKey === undefined) {
    return JSON.stringify(['undefined', null, code])
  }
  if (typeof workflowKey === 'number') {
    const serializedNumber = Object.is(workflowKey, -0)
      ? '-0'
      : Number.isNaN(workflowKey)
        ? 'NaN'
        : String(workflowKey)
    return JSON.stringify(['number', serializedNumber, code])
  }
  return JSON.stringify([typeof workflowKey, workflowKey, code])
}

function normalizeSignatureOptional(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function buildEditableContentSignature(snapshot: WorkflowSnapshot): string {
  return JSON.stringify({
    title: snapshot.title.trim(),
    question: snapshot.question.trim(),
    steps: snapshot.steps.map((step) => ({
      action: step.action.trim(),
      state: step.state,
      records: step.records,
      input: normalizeSignatureOptional(step.input),
      parameters: normalizeSignatureOptional(step.parameters),
      output: normalizeSignatureOptional(step.output),
      decision: normalizeSignatureOptional(step.decision),
      reason: normalizeSignatureOptional(step.reason),
      next: normalizeSignatureOptional(step.next),
    })),
    gaps: snapshot.gaps.map((gap) => gap.trim()),
    todos: snapshot.todos.map((todo) => todo.trim()),
  })
}

function buildFullSnapshotSignature(snapshot: WorkflowSnapshot): string {
  return JSON.stringify(snapshot)
}

function buildStepRelationsSignature(
  relations: readonly WorkflowStepRelation[] | undefined,
): string {
  if (relations === undefined) return 'undefined'
  try {
    return JSON.stringify(relations) ?? 'unserializable'
  } catch {
    return 'unserializable'
  }
}

function buildCanonicalRelationsSignature(
  relations: readonly WorkflowStepRelation[],
): string {
  if (!Array.isArray(relations)) return '[]'
  return JSON.stringify(
    relations
      .filter((rel): rel is WorkflowStepRelation => rel !== null && typeof rel === 'object')
      .map((rel) => ({
        stepId: typeof rel.stepId === 'string' ? rel.stepId : '',
        optional: Boolean(rel.optional),
        dependsOnIds: Array.isArray(rel.dependsOnIds)
          ? [...rel.dependsOnIds.filter((id): id is string => typeof id === 'string')].sort()
          : [],
        retryOfStepId: typeof rel.retryOfStepId === 'string' ? rel.retryOfStepId : null,
        retryReason:
          typeof rel.retryReason === 'string'
            ? (normalizeSignatureOptional(rel.retryReason) ?? null)
            : null,
        inputRoles: Array.isArray(rel.inputRoles) ? rel.inputRoles : null,
        outputRoles: Array.isArray(rel.outputRoles) ? rel.outputRoles : null,
      })),
  )
}

function createEmptyDepSelectionMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>
}

function getSelectedDep(map: Readonly<Record<string, string>>, stepId: string): string {
  return Object.prototype.hasOwnProperty.call(map, stepId) ? (map[stepId] ?? '') : ''
}

function setSelectedDep(
  prev: Readonly<Record<string, string>>,
  stepId: string,
  depId: string,
): Record<string, string> {
  const next = Object.assign(createEmptyDepSelectionMap(), prev)
  next[stepId] = depId
  return next
}

function omitSelectedDep(
  prev: Readonly<Record<string, string>>,
  stepId: string,
): Record<string, string> {
  const next = createEmptyDepSelectionMap()
  for (const key of Object.keys(prev)) {
    if (key !== stepId) {
      const value = prev[key]
      if (value !== undefined) {
        next[key] = value
      }
    }
  }
  return next
}

function omitStepFromDepMap(
  prev: Readonly<Record<string, string>>,
  removedStepId: string,
): Record<string, string> {
  const next = createEmptyDepSelectionMap()
  for (const key of Object.keys(prev)) {
    const value = prev[key]
    if (key !== removedStepId && value !== undefined && value !== removedStepId) {
      next[key] = value
    }
  }
  return next
}

function formatStepActionFull(action: string, index: number): string {
  const trimmed = action.trim()
  return trimmed.length > 0 ? trimmed : `未命名步骤 ${index + 1}`
}

function formatCycleStepLabels(
  cycleStepIds: readonly string[],
  steps: readonly EditableWorkflowStep[],
): string {
  const indexById = new Map<string, { index: number, action: string }>()
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    if (step) {
      indexById.set(step.id, { index: i, action: step.action })
    }
  }
  return cycleStepIds
    .map((id) => {
      const meta = indexById.get(id)
      if (!meta) return id
      return `第 ${meta.index + 1} 步「${summarizeStepAction(meta.action, meta.index)}」`
    })
    .join('、')
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function stepStateBadgeClass(state: WorkflowStepState): string {
  switch (state) {
    case 'done':
      return styles.badgeSuccess ?? ''
    case 'running':
      return styles.badgeInfo ?? ''
    case 'planned':
      return styles.badgeMuted ?? ''
    case 'skipped':
      return styles.badgeWarning ?? ''
    case 'aborted':
      return styles.badgeDanger ?? ''
  }
}

function evidenceStatusBadgeClass(status: ProcessEvidence['status']): string {
  switch (status) {
    case 'text':
      return styles.badgePrimary ?? ''
    case 'external':
      return styles.badgeInfo ?? ''
    case 'unselected':
      return styles.badgeMuted ?? ''
    case 'missing':
      return styles.badgeDanger ?? ''
  }
}

function summarizeStepAction(action: string, index: number): string {
  const trimmed = action.trim()
  if (trimmed.length === 0) return `未命名步骤 ${index + 1}`
  return trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed
}

function renderEvidenceItems(evidence: readonly ProcessEvidence[]) {
  if (evidence.length === 0) return null
  return (
    <ul role="list" className={styles.evidenceList}>
      {evidence.map((ev, index) => (
        <li key={`${ev.code}-${ev.version}-${index}`} className={styles.evidenceItem}>
          <div className={styles.evidenceHeader}>
            <code className={styles.recordCodeMono}>
              {ev.code} v{ev.version}
            </code>
            <span className={`${styles.badge} ${evidenceStatusBadgeClass(ev.status)}`}>
              {formatEvidenceStatus(ev.status)}
            </span>
          </div>
          {ev.location !== undefined ? (
            <p className={styles.evidenceMeta}>位置：{ev.location}</p>
          ) : null}
          {ev.excerpt !== undefined ? (
            <p className={styles.evidenceMeta}>摘录：{ev.excerpt}</p>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

export function WorkflowView({
  snapshot,
  workflowKey,
  methodLabel = null,
  methodVersion,
  stepRelations,
  enableGraphControls,
  saveState,
  offline = false,
  readOnly = false,
  renderProcess = defaultRenderProcess,
  onSaveWorkflow,
  onSaveWorkflowGraph,
  onExtractMethod,
  onExportMarkdown,
  onOpenRecord,
  onRetrySync,
  onInspectConflict,
}: WorkflowViewProps) {
  const workflowIdentity = buildWorkflowIdentity(workflowKey, snapshot.code)
  const graphControlsEnabled = Boolean(
    enableGraphControls || stepRelations !== undefined || onSaveWorkflowGraph || onExtractMethod,
  )
  const pinnedMethodVersion =
    typeof methodVersion === 'number' && Number.isFinite(methodVersion) && methodVersion >= 1
      ? Math.floor(methodVersion)
      : undefined
  const hasSaveHandler = Boolean(onSaveWorkflowGraph || onSaveWorkflow)

  const [trackedIdentity, setTrackedIdentity] = useState(workflowIdentity)
  const [trackedSnapshotRef, setTrackedSnapshotRef] = useState<WorkflowSnapshot>(snapshot)
  const [trackedPropSnapshotSig, setTrackedPropSnapshotSig] = useState(() =>
    buildFullSnapshotSignature(snapshot),
  )
  const [trackedSnapshotSig, setTrackedSnapshotSig] = useState(() =>
    buildFullSnapshotSignature(snapshot),
  )
  const [trackedPropRelationsSig, setTrackedPropRelationsSig] = useState(() =>
    buildStepRelationsSignature(stepRelations),
  )
  const [trackedRelationsSig, setTrackedRelationsSig] = useState(() =>
    buildStepRelationsSignature(stepRelations),
  )
  const [hasGraphContext, setHasGraphContext] = useState(graphControlsEnabled)
  const [scopeEpoch, setScopeEpoch] = useState(1)
  const [previewEpoch, setPreviewEpoch] = useState(1)
  const [maxSeenVersion, setMaxSeenVersion] = useState(() => snapshot.version)
  const [committedSnapshot, setCommittedSnapshot] = useState<WorkflowSnapshot>(snapshot)
  const [draft, setDraft] = useState<WorkflowDraft>(() =>
    createWorkflowDraft(snapshot, stepRelations),
  )
  const [committedRelations, setCommittedRelations] = useState<readonly WorkflowStepRelation[]>(
    () => {
      const initialDraft = createWorkflowDraft(snapshot, stepRelations)
      return normalizeStepRelations(initialDraft.steps, stepRelations)
    },
  )
  const [committedRelationsVerified, setCommittedRelationsVerified] = useState(
    () =>
      stepRelations !== undefined &&
      validateExplicitStepRelations(snapshot.steps.length, stepRelations).length === 0,
  )
  const [explicitGraphIssues, setExplicitGraphIssues] = useState<
    readonly WorkflowValidationIssue[]
  >(() => validateExplicitStepRelations(snapshot.steps.length, stepRelations))
  const [draftRelations, setDraftRelations] = useState<readonly WorkflowStepRelation[]>(() => {
    const initialDraft = createWorkflowDraft(snapshot, stepRelations)
    return normalizeStepRelations(initialDraft.steps, stepRelations)
  })
  const [stepIdSeq, setStepIdSeq] = useState(() => snapshot.steps.length)
  const [editingStepIds, setEditingStepIds] = useState<readonly string[]>([])
  const [validationIssues, setValidationIssues] = useState<readonly WorkflowValidationIssue[]>([])
  const [cycleError, setCycleError] = useState<string | null>(null)
  const [pendingDepByStep, setPendingDepByStep] = useState<Readonly<Record<string, string>>>(
    createEmptyDepSelectionMap,
  )
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveNotice, setSaveNotice] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [inFlightSave, setInFlightSave] = useState<SaveAck | null>(null)
  const [justSavedAck, setJustSavedAck] = useState<SaveAck | null>(null)
  const [pendingRemoteSnapshot, setPendingRemoteSnapshot] = useState<PendingRemoteUpdate | null>(
    null,
  )
  const [newGapText, setNewGapText] = useState('')
  const [newGapError, setNewGapError] = useState<string | null>(null)
  const [newTodoText, setNewTodoText] = useState('')
  const [newTodoError, setNewTodoError] = useState<string | null>(null)
  const [removeConfirm, setRemoveConfirm] = useState<RemoveConfirmState | null>(null)
  const [previewState, setPreviewState] = useState<PreviewDialogState | null>(null)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [pendingFocus, setPendingFocus] = useState<PendingFocusTarget | null>(null)
  const [announcement, setAnnouncement] = useState<{ text: string, seq: number }>({
    text: '',
    seq: 0,
  })

  // Synchronous render-phase sync strictly separating true workflow identity switches
  // (hard reset with zero leakage) from same-workflow snapshot prop refreshes (enforcing
  // monotonic version floor, claiming in-flight/post-save self-save bumps only with
  // verifiable relation evidence, preserving unsaved graph/draft edits across transient
  // capability switches, and invalidating stale previews).
  // 100% StrictMode pure: zero render-phase ref access.
  if (!Object.is(trackedIdentity, workflowIdentity)) {
    const nextFullSig = buildFullSnapshotSignature(snapshot)
    const nextExplicitIssues = validateExplicitStepRelations(snapshot.steps.length, stepRelations)
    const nextDraft = createWorkflowDraft(snapshot, stepRelations)
    const nextRelations = normalizeStepRelations(nextDraft.steps, stepRelations)
    const nextRelationsSig = buildStepRelationsSignature(stepRelations)
    setTrackedIdentity(workflowIdentity)
    setTrackedSnapshotRef(snapshot)
    setTrackedPropSnapshotSig(nextFullSig)
    setTrackedSnapshotSig(nextFullSig)
    setTrackedPropRelationsSig(nextRelationsSig)
    setTrackedRelationsSig(nextRelationsSig)
    setHasGraphContext(graphControlsEnabled)
    setScopeEpoch((prev) => prev + 1)
    setPreviewEpoch((prev) => prev + 1)
    setMaxSeenVersion(snapshot.version)
    setCommittedSnapshot(snapshot)
    setDraft(nextDraft)
    setCommittedRelations(nextRelations)
    setCommittedRelationsVerified(
      stepRelations !== undefined && nextExplicitIssues.length === 0,
    )
    setExplicitGraphIssues(nextExplicitIssues)
    setDraftRelations(nextRelations)
    setStepIdSeq(nextDraft.steps.length)
    setEditingStepIds([])
    setValidationIssues([])
    setCycleError(null)
    setPendingDepByStep(createEmptyDepSelectionMap())
    setSaveError(null)
    setSaveNotice(null)
    setSaving(false)
    setInFlightSave(null)
    setJustSavedAck(null)
    setPendingRemoteSnapshot(null)
    setNewGapText('')
    setNewGapError(null)
    setNewTodoText('')
    setNewTodoError(null)
    setRemoveConfirm(null)
    setPreviewState(null)
    setCopyStatus('idle')
    setPendingFocus(null)
    setAnnouncement({ text: '', seq: 0 })
  } else {
    if (graphControlsEnabled && !hasGraphContext) {
      setHasGraphContext(true)
    }
    const activeGraphContext = hasGraphContext || graphControlsEnabled
    const nextFullSig = buildFullSnapshotSignature(snapshot)
    const nextRelationsSig = buildStepRelationsSignature(stepRelations)
    const snapshotChanged =
      !Object.is(trackedSnapshotRef, snapshot) || nextFullSig !== trackedPropSnapshotSig
    const relationsPropChanged = nextRelationsSig !== trackedPropRelationsSig

    if (snapshotChanged) {
      const nextVersion = snapshot.version
      setTrackedSnapshotRef(snapshot)
      setTrackedPropSnapshotSig(nextFullSig)
      if (relationsPropChanged) {
        setTrackedPropRelationsSig(nextRelationsSig)
      }
      if (nextVersion >= maxSeenVersion) {
        if (nextFullSig !== trackedSnapshotSig || nextRelationsSig !== trackedRelationsSig) {
          const nextEditableSig = buildEditableContentSignature(snapshot)
          const incomingExplicitIssues = validateExplicitStepRelations(
            snapshot.steps.length,
            stepRelations,
          )
          const incomingRelationsValid =
            stepRelations !== undefined && incomingExplicitIssues.length === 0
          const normalizedIncomingRelationsSig = incomingRelationsValid
            ? buildCanonicalRelationsSignature(
                normalizeStepRelations(
                  createWorkflowDraft(snapshot, stepRelations).steps,
                  stepRelations,
                ),
              )
            : null
          const matchesAckRelations = (ack: SaveAck): boolean =>
            ack.relationsSig === null
              ? true
              : normalizedIncomingRelationsSig !== null &&
                ack.relationsSig === normalizedIncomingRelationsSig
          const matchesInFlightSave =
            inFlightSave !== null &&
            nextVersion > inFlightSave.fromVersion &&
            nextEditableSig === inFlightSave.contentSig &&
            matchesAckRelations(inFlightSave)
          const matchesJustSavedAck =
            justSavedAck !== null &&
            nextVersion > justSavedAck.fromVersion &&
            nextEditableSig === justSavedAck.contentSig &&
            matchesAckRelations(justSavedAck)
          const normalizedCurrentDraftRelations = normalizeStepRelations(
            draft.steps,
            draftRelations,
          )
          const relationsDirtyNow =
            activeGraphContext &&
            !areStepRelationsEqual(committedRelations, normalizedCurrentDraftRelations)
          const isDirtyNow =
            isWorkflowDraftDirty(committedSnapshot, draft) || relationsDirtyNow
          const ackPersistedRelations =
            (matchesInFlightSave && inFlightSave!.relationsSig !== null) ||
            (matchesJustSavedAck && justSavedAck!.relationsSig !== null)
          const isSelfSaveBump =
            nextVersion > committedSnapshot.version &&
            (matchesInFlightSave || matchesJustSavedAck) &&
            (ackPersistedRelations || !relationsDirtyNow)

          setTrackedSnapshotSig(nextFullSig)
          setTrackedRelationsSig(nextRelationsSig)
          if (nextVersion > maxSeenVersion) {
            setMaxSeenVersion(nextVersion)
          }

          if (isSelfSaveBump) {
            const resetStaleRelations =
              stepRelations === undefined && explicitGraphIssues.length > 0
            const sourceRelations =
              stepRelations !== undefined
                ? stepRelations
                : resetStaleRelations
                  ? undefined
                  : committedRelations
            const nextDraft = createWorkflowDraft(snapshot, sourceRelations)
            const nextRelations = normalizeStepRelations(nextDraft.steps, sourceRelations)
            setScopeEpoch((prev) => prev + 1)
            setPreviewEpoch((prev) => prev + 1)
            if (resetStaleRelations) {
              setHasGraphContext(graphControlsEnabled)
            }
            setCommittedSnapshot(snapshot)
            setDraft(nextDraft)
            setCommittedRelations(nextRelations)
            setCommittedRelationsVerified(
              stepRelations !== undefined
                ? incomingRelationsValid
                : resetStaleRelations
                  ? false
                  : committedRelationsVerified,
            )
            setExplicitGraphIssues(
              stepRelations !== undefined ? incomingExplicitIssues : [],
            )
            setDraftRelations(nextRelations)
            setStepIdSeq(nextDraft.steps.length)
            setEditingStepIds([])
            setValidationIssues([])
            setCycleError(null)
            setPendingDepByStep(createEmptyDepSelectionMap())
            setSaveError(null)
            setSaving(false)
            setInFlightSave(null)
            setJustSavedAck(null)
            setPendingRemoteSnapshot(null)
            setRemoveConfirm(null)
            setPreviewState(null)
            setCopyStatus('idle')
            setSaveNotice(`工作流 ${snapshot.code}（v${snapshot.version}）已保存。`)
            if (matchesInFlightSave) {
              setAnnouncement((prev) => ({
                text: `工作流 ${snapshot.code} 已保存。`,
                seq: prev.seq + 1,
              }))
            }
          } else if (!isDirtyNow) {
            const hadOpenPreview = previewState !== null
            const versionChanged = nextVersion !== committedSnapshot.version
            const graphlessTransition =
              stepRelations === undefined
                ? resolveGraphlessRelationTransition({
                    committedSnapshot,
                    committedRelations,
                    explicitGraphIssues,
                    target: snapshot,
                  })
                : null
            const sourceRelations =
              stepRelations !== undefined
                ? stepRelations
                : graphlessTransition!.sourceRelations
            const nextExplicitIssues =
              stepRelations !== undefined
                ? incomingExplicitIssues
                : graphlessTransition!.nextExplicitIssues
            const nextVerified =
              stepRelations !== undefined
                ? incomingRelationsValid
                : graphlessTransition!.verified
            const nextDraft = createWorkflowDraft(snapshot, sourceRelations)
            const nextRelations = normalizeStepRelations(nextDraft.steps, sourceRelations)
            setScopeEpoch((prev) => prev + 1)
            setPreviewEpoch((prev) => prev + 1)
            if (graphlessTransition?.resetHasGraphContext) {
              setHasGraphContext(graphControlsEnabled)
            }
            setCommittedSnapshot(snapshot)
            setDraft(nextDraft)
            setCommittedRelations(nextRelations)
            setCommittedRelationsVerified(nextVerified)
            setExplicitGraphIssues(nextExplicitIssues)
            setDraftRelations(nextRelations)
            setStepIdSeq(nextDraft.steps.length)
            setEditingStepIds([])
            setValidationIssues([])
            setCycleError(null)
            setPendingDepByStep(createEmptyDepSelectionMap())
            setSaveError(null)
            setSaveNotice(null)
            setSaving(false)
            setInFlightSave(null)
            setJustSavedAck(null)
            setPendingRemoteSnapshot(null)
            setRemoveConfirm(null)
            setPreviewState(null)
            setCopyStatus('idle')
            setPendingFocus(null)
            if (hadOpenPreview) {
              setAnnouncement((prev) => ({
                text: versionChanged
                  ? '工作流快照版本已更新，已关闭旧版预览并取消原导出等待，请重新打开预览。'
                  : '工作流快照已更新，已关闭旧版预览并取消原导出等待，请重新打开预览。',
                seq: prev.seq + 1,
              }))
            } else {
              setAnnouncement({ text: '', seq: 0 })
            }
          } else {
            setJustSavedAck(null)
            const matchesCommitted =
              nextFullSig === buildFullSnapshotSignature(committedSnapshot) &&
              (stepRelations === undefined ||
                (incomingRelationsValid &&
                  normalizedIncomingRelationsSig ===
                    buildCanonicalRelationsSignature(committedRelations)))
            if (matchesCommitted) {
              if (
                (stepRelations !== undefined && incomingRelationsValid) ||
                pendingRemoteSnapshot?.stepRelations === undefined
              ) {
                setPendingRemoteSnapshot(null)
              }
              if (stepRelations !== undefined && incomingRelationsValid) {
                if (explicitGraphIssues.length > 0) {
                  setSaveError(null)
                }
                setExplicitGraphIssues([])
                setCommittedRelationsVerified(true)
              }
            } else {
              setPendingRemoteSnapshot((prev) => ({
                snapshot,
                stepRelations:
                  stepRelations !== undefined
                    ? stepRelations
                    : prev !== null &&
                        prev.snapshot.version === nextVersion &&
                        prev.stepRelations !== undefined &&
                        (!hasAuthoritativeStepRelationSemantics(prev.stepRelations) ||
                          canCarryOverStepRelations(prev.snapshot.steps, snapshot.steps))
                      ? prev.stepRelations
                      : undefined,
              }))
            }
            if (nextVersion !== committedSnapshot.version) {
              setPreviewEpoch((prev) => prev + 1)
              if (previewState !== null) {
                setPreviewState(null)
                setCopyStatus('idle')
                setAnnouncement((prev) => ({
                  text: '工作流快照版本已更新，已关闭旧版预览并取消原导出等待，请重新打开预览。',
                  seq: prev.seq + 1,
                }))
              }
            }
          }
        }
      }
    } else if (relationsPropChanged) {
      setTrackedPropRelationsSig(nextRelationsSig)
      if (snapshot.version >= maxSeenVersion) {
        setTrackedRelationsSig(nextRelationsSig)
        if (stepRelations !== undefined) {
          const incomingExplicitIssues = validateExplicitStepRelations(
            snapshot.steps.length,
            stepRelations,
          )
          const incomingRelationsValid = incomingExplicitIssues.length === 0
          const normalizedIncomingRelationsSig = incomingRelationsValid
            ? buildCanonicalRelationsSignature(
                normalizeStepRelations(
                  createWorkflowDraft(snapshot, stepRelations).steps,
                  stepRelations,
                ),
              )
            : null
          const nextEditableSig = buildEditableContentSignature(snapshot)
          const matchesAckRelations = (ack: SaveAck): boolean =>
            ack.relationsSig === null
              ? true
              : normalizedIncomingRelationsSig !== null &&
                ack.relationsSig === normalizedIncomingRelationsSig
          const matchesInFlightSave =
            inFlightSave !== null &&
            snapshot.version > inFlightSave.fromVersion &&
            nextEditableSig === inFlightSave.contentSig &&
            matchesAckRelations(inFlightSave)
          const matchesJustSavedAck =
            justSavedAck !== null &&
            snapshot.version > justSavedAck.fromVersion &&
            nextEditableSig === justSavedAck.contentSig &&
            matchesAckRelations(justSavedAck)
          const normalizedCurrentDraftRelations = normalizeStepRelations(
            draft.steps,
            draftRelations,
          )
          const relationsDirtyNow =
            activeGraphContext &&
            !areStepRelationsEqual(committedRelations, normalizedCurrentDraftRelations)
          const isDirtyNow =
            isWorkflowDraftDirty(committedSnapshot, draft) || relationsDirtyNow
          const ackPersistedRelations =
            (matchesInFlightSave && inFlightSave!.relationsSig !== null) ||
            (matchesJustSavedAck && justSavedAck!.relationsSig !== null)
          const isSelfSaveBump =
            snapshot.version > committedSnapshot.version &&
            (matchesInFlightSave || matchesJustSavedAck) &&
            (ackPersistedRelations || !relationsDirtyNow)

          if (isSelfSaveBump) {
            const nextDraft = createWorkflowDraft(snapshot, stepRelations)
            const nextRelations = normalizeStepRelations(nextDraft.steps, stepRelations)
            setScopeEpoch((prev) => prev + 1)
            setPreviewEpoch((prev) => prev + 1)
            setCommittedSnapshot(snapshot)
            setDraft(nextDraft)
            setCommittedRelations(nextRelations)
            setCommittedRelationsVerified(incomingRelationsValid)
            setExplicitGraphIssues(incomingExplicitIssues)
            setDraftRelations(nextRelations)
            setStepIdSeq(nextDraft.steps.length)
            setEditingStepIds([])
            setValidationIssues([])
            setCycleError(null)
            setPendingDepByStep(createEmptyDepSelectionMap())
            setSaveError(null)
            setSaving(false)
            setInFlightSave(null)
            setJustSavedAck(null)
            setPendingRemoteSnapshot(null)
            setRemoveConfirm(null)
            setPreviewState(null)
            setCopyStatus('idle')
            setSaveNotice(`工作流 ${snapshot.code}（v${snapshot.version}）已保存。`)
            if (matchesInFlightSave) {
              setAnnouncement((prev) => ({
                text: `工作流 ${snapshot.code} 已保存。`,
                seq: prev.seq + 1,
              }))
            }
          } else if (!isDirtyNow) {
            if (nextFullSig !== buildFullSnapshotSignature(committedSnapshot)) {
              setPendingRemoteSnapshot({
                snapshot,
                stepRelations,
              })
            } else {
              const nextDraft = createWorkflowDraft(committedSnapshot, stepRelations)
              const nextRelations = normalizeStepRelations(nextDraft.steps, stepRelations)
              setDraft(nextDraft)
              setCommittedRelations(nextRelations)
              setCommittedRelationsVerified(incomingRelationsValid)
              setExplicitGraphIssues(incomingExplicitIssues)
              setDraftRelations(nextRelations)
              setStepIdSeq(nextDraft.steps.length)
              setEditingStepIds([])
              setRemoveConfirm(null)
              setPendingDepByStep(createEmptyDepSelectionMap())
              setCycleError(null)
              setSaveError(null)
              setSaveNotice(null)
              setPendingRemoteSnapshot(null)
            }
          } else {
            const incomingDraft = createWorkflowDraft(committedSnapshot, stepRelations)
            const normalizedIncoming = normalizeStepRelations(incomingDraft.steps, stepRelations)
            const matchesCommitted =
              incomingRelationsValid &&
              areStepRelationsEqual(committedRelations, normalizedIncoming) &&
              nextFullSig === buildFullSnapshotSignature(committedSnapshot)
            if (!matchesCommitted) {
              setPendingRemoteSnapshot({
                snapshot,
                stepRelations,
              })
            } else {
              if (explicitGraphIssues.length > 0) {
                setSaveError(null)
              }
              setExplicitGraphIssues([])
              setCommittedRelationsVerified(true)
              if (
                pendingRemoteSnapshot !== null &&
                buildFullSnapshotSignature(pendingRemoteSnapshot.snapshot) ===
                  buildFullSnapshotSignature(committedSnapshot)
              ) {
                setPendingRemoteSnapshot(null)
              }
            }
          }
        }
      }
    }
  }

  const effectiveGraphContext = graphControlsEnabled || hasGraphContext

  const mountedRef = useRef(false)
  const scopeEpochRef = useRef(scopeEpoch)
  const workflowIdentityRef = useRef(workflowIdentity)
  const latestSnapshotVersionRef = useRef(committedSnapshot.version)
  const latestEditableSigRef = useRef(buildEditableContentSignature(committedSnapshot))
  const latestRelationsSigRef = useRef<string | null>(
    committedRelationsVerified
      ? buildCanonicalRelationsSignature(committedRelations)
      : null,
  )
  const saveSeqRef = useRef(0)
  const copySeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const exportSeqRef = useRef(0)
  const focusSeqRef = useRef(0)
  const lastHandledFocusSeqRef = useRef(0)
  const removeFallbackStepIdRef = useRef<string | null>(null)

  const titleInputRef = useRef<HTMLInputElement>(null)
  const questionInputRef = useRef<HTMLTextAreaElement>(null)
  const validationAlertRef = useRef<HTMLDivElement>(null)
  const invalidGraphAlertRef = useRef<HTMLDivElement>(null)
  const cycleErrorRef = useRef<HTMLDivElement>(null)
  const saveErrorRef = useRef<HTMLDivElement>(null)
  const saveBtnRef = useRef<HTMLButtonElement>(null)
  const stepsHeadingRef = useRef<HTMLHeadingElement>(null)
  const addStepBtnRef = useRef<HTMLButtonElement>(null)
  const gapsHeadingRef = useRef<HTMLHeadingElement>(null)
  const newGapInputRef = useRef<HTMLInputElement>(null)
  const todosHeadingRef = useRef<HTMLHeadingElement>(null)
  const newTodoInputRef = useRef<HTMLInputElement>(null)
  const previewBtnRef = useRef<HTMLButtonElement>(null)
  const cancelRemoveBtnRef = useRef<HTMLButtonElement>(null)
  const closePreviewBtnRef = useRef<HTMLButtonElement>(null)

  const stepButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const stepActionInputRefs = useRef<Map<string, HTMLInputElement>>(new Map())
  const stepStateSelectRefs = useRef<Map<string, HTMLSelectElement>>(new Map())
  const stepOptionalInputRefs = useRef<Map<string, HTMLInputElement>>(new Map())
  const gapRemoveBtnRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const todoRemoveBtnRefs = useRef<Map<number, HTMLButtonElement>>(new Map())

  const headingId = useId()
  const titleInputId = useId()
  const titleErrorId = useId()
  const questionInputId = useId()
  const questionErrorId = useId()
  const newGapInputId = useId()
  const newGapErrorId = useId()
  const newTodoInputId = useId()
  const newTodoErrorId = useId()
  const stepIdPrefix = useId()
  const graphSaveUnsupportedId = useId()

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    workflowIdentityRef.current = workflowIdentity
    latestSnapshotVersionRef.current = committedSnapshot.version
    latestEditableSigRef.current = buildEditableContentSignature(committedSnapshot)
    latestRelationsSigRef.current = committedRelationsVerified
      ? buildCanonicalRelationsSignature(committedRelations)
      : null
  }, [workflowIdentity, committedSnapshot, committedRelations, committedRelationsVerified])

  useLayoutEffect(() => {
    scopeEpochRef.current = scopeEpoch
    saveSeqRef.current += 1
    removeFallbackStepIdRef.current = null
  }, [scopeEpoch])

  useLayoutEffect(() => {
    copySeqRef.current += 1
    previewSeqRef.current += 1
    exportSeqRef.current += 1
  }, [previewEpoch])

  useLayoutEffect(() => {
    if (!pendingFocus || pendingFocus.seq <= lastHandledFocusSeqRef.current) return
    lastHandledFocusSeqRef.current = pendingFocus.seq

    switch (pendingFocus.kind) {
      case 'step-button': {
        const target = stepButtonRefs.current.get(pendingFocus.key)
        if (target && !target.disabled && target.isConnected) {
          target.focus()
        } else {
          stepsHeadingRef.current?.focus()
        }
        break
      }
      case 'step-action': {
        const target = stepActionInputRefs.current.get(pendingFocus.stepId)
        if (target && target.isConnected) {
          target.focus()
        } else {
          stepsHeadingRef.current?.focus()
        }
        break
      }
      case 'step-state': {
        const target = stepStateSelectRefs.current.get(pendingFocus.stepId)
        if (target && !target.disabled && target.isConnected) {
          target.focus()
        } else {
          stepsHeadingRef.current?.focus()
        }
        break
      }
      case 'step-optional': {
        const target = stepOptionalInputRefs.current.get(pendingFocus.key)
        if (target && target.isConnected) {
          target.focus()
        } else {
          stepsHeadingRef.current?.focus()
        }
        break
      }
      case 'title':
        titleInputRef.current?.focus()
        break
      case 'question':
        questionInputRef.current?.focus()
        break
      case 'validation-alert':
        validationAlertRef.current?.focus()
        break
      case 'invalid-graph-error':
        invalidGraphAlertRef.current?.focus()
        break
      case 'cycle-error':
        cycleErrorRef.current?.focus()
        break
      case 'save-error':
        saveErrorRef.current?.focus()
        break
      case 'save-button': {
        const active = document.activeElement
        if (
          (!active || active === document.body) &&
          saveBtnRef.current &&
          saveBtnRef.current.isConnected &&
          !saveBtnRef.current.disabled
        ) {
          saveBtnRef.current.focus()
        }
        break
      }
      case 'gap-remove': {
        const target = gapRemoveBtnRefs.current.get(pendingFocus.index)
        if (target && !target.disabled && target.isConnected) {
          target.focus()
        } else if (newGapInputRef.current && newGapInputRef.current.isConnected) {
          newGapInputRef.current.focus()
        } else {
          gapsHeadingRef.current?.focus()
        }
        break
      }
      case 'gap-empty':
        if (newGapInputRef.current && newGapInputRef.current.isConnected) {
          newGapInputRef.current.focus()
        } else {
          gapsHeadingRef.current?.focus()
        }
        break
      case 'todo-remove': {
        const target = todoRemoveBtnRefs.current.get(pendingFocus.index)
        if (target && !target.disabled && target.isConnected) {
          target.focus()
        } else if (newTodoInputRef.current && newTodoInputRef.current.isConnected) {
          newTodoInputRef.current.focus()
        } else {
          todosHeadingRef.current?.focus()
        }
        break
      }
      case 'todo-empty':
        if (newTodoInputRef.current && newTodoInputRef.current.isConnected) {
          newTodoInputRef.current.focus()
        } else {
          todosHeadingRef.current?.focus()
        }
        break
    }
  }, [pendingFocus])

  const recordByCode = useMemo(() => {
    const map = new Map<string, ProcessRecord>()
    for (const record of draft.records) {
      map.set(record.code, record)
    }
    return map
  }, [draft.records])

  const recordCodeCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const record of draft.records) {
      counts.set(record.code, (counts.get(record.code) ?? 0) + 1)
    }
    return counts
  }, [draft.records])

  const refCounts = useMemo(() => countRecordReferences(draft.steps), [draft.steps])

  const unreferencedRecordCodes = useMemo(
    () => computeUnreferencedRecordCodes(draft.records, draft.steps),
    [draft.records, draft.steps],
  )

  const unreferencedRecordSet = useMemo(
    () => new Set(unreferencedRecordCodes),
    [unreferencedRecordCodes],
  )

  const normalizedDraftRelations = useMemo(
    () => normalizeStepRelations(draft.steps, draftRelations),
    [draft.steps, draftRelations],
  )

  const relationsDirty = useMemo(
    () =>
      effectiveGraphContext && !areStepRelationsEqual(committedRelations, normalizedDraftRelations),
    [effectiveGraphContext, committedRelations, normalizedDraftRelations],
  )

  const dirty = useMemo(
    () => isWorkflowDraftDirty(committedSnapshot, draft) || relationsDirty,
    [committedSnapshot, draft, relationsDirty],
  )

  const graphRelationSaveUnsupported = !readOnly && relationsDirty && !onSaveWorkflowGraph

  const relationByStepId = useMemo(() => {
    const map = new Map<string, WorkflowStepRelation>()
    for (const rel of normalizedDraftRelations) {
      map.set(rel.stepId, rel)
    }
    return map
  }, [normalizedDraftRelations])

  const stepMetaById = useMemo(() => {
    const map = new Map<string, { index: number, step: EditableWorkflowStep }>()
    for (let i = 0; i < draft.steps.length; i += 1) {
      const step = draft.steps[i]
      if (step) {
        map.set(step.id, { index: i, step })
      }
    }
    return map
  }, [draft.steps])

  const graphSummary = useMemo(
    () =>
      graphControlsEnabled
        ? summarizeWorkflowGraph(draft.steps, normalizedDraftRelations)
        : null,
    [graphControlsEnabled, draft.steps, normalizedDraftRelations],
  )

  const trimmedMethodLabel = methodLabel && methodLabel.trim().length > 0 ? methodLabel.trim() : null

  const titleIssue = validationIssues.find((issue) => issue.field === 'title')
  const questionIssue = validationIssues.find((issue) => issue.field === 'question')

  const wouldLeaveUnreferenced = useMemo(() => {
    if (!removeConfirm) return []
    return computeUnreferencedAfterStepRemoval(draft.records, draft.steps, removeConfirm.stepId)
  }, [draft.records, draft.steps, removeConfirm])

  const removeImpact = useMemo(
    () =>
      removeConfirm && graphControlsEnabled
        ? computeStepDeletionImpact(
            removeConfirm.stepId,
            draft.steps,
            normalizedDraftRelations,
            draft.records,
          )
        : null,
    [removeConfirm, graphControlsEnabled, draft.steps, normalizedDraftRelations, draft.records],
  )

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function scheduleFocus(target: PendingFocusIntent) {
    const seq = ++focusSeqRef.current
    setPendingFocus({ ...target, seq })
  }

  function clearTransientFeedback() {
    if (validationIssues.length > 0) setValidationIssues([])
    if (cycleError !== null) setCycleError(null)
    if (saveError !== null) setSaveError(null)
    if (saveNotice !== null) setSaveNotice(null)
    if (justSavedAck !== null) setJustSavedAck(null)
  }

  function routeFocusToFirstIssue(issues: readonly WorkflowValidationIssue[]) {
    const first = issues[0]
    if (!first) return
    if (first.field === 'title') {
      scheduleFocus({ kind: 'title' })
      return
    }
    if (first.field === 'question') {
      scheduleFocus({ kind: 'question' })
      return
    }
    if (first.field === 'steps' && first.stepId) {
      const targetStepId = first.stepId
      if (!readOnly && !editingStepIds.includes(targetStepId)) {
        setEditingStepIds((prev) => [...prev, targetStepId])
      }
      if (!readOnly) {
        if (first.stepField === 'state') {
          scheduleFocus({ kind: 'step-state', stepId: targetStepId })
          return
        }
        if (
          first.stepField !== undefined &&
          (OPTIONAL_STEP_FIELDS as readonly string[]).includes(first.stepField)
        ) {
          scheduleFocus({
            kind: 'step-optional',
            key: `${targetStepId}:${first.stepField}`,
          })
          return
        }
        if (first.stepField === 'records') {
          scheduleFocus({ kind: 'validation-alert' })
          return
        }
        scheduleFocus({ kind: 'step-action', stepId: targetStepId })
        return
      }
    }
    scheduleFocus({ kind: 'validation-alert' })
  }

  function handleMoveStep(index: number, direction: 'up' | 'down') {
    if (readOnly || saving) return
    const current = draft.steps[index]
    const targetIndex = direction === 'up' ? index - 1 : index + 1
    if (!current || targetIndex < 0 || targetIndex >= draft.steps.length) return

    clearTransientFeedback()
    const nextSteps = moveStep(draft.steps, index, direction)
    setDraft((prev) => ({ ...prev, steps: nextSteps }))
    if (effectiveGraphContext) {
      setDraftRelations((prev) => normalizeStepRelations(nextSteps, prev))
    }

    const label = summarizeStepAction(current.action, targetIndex)
    announce(
      `已将步骤「${label}」移至第 ${targetIndex + 1} 步（共 ${nextSteps.length} 步），关联记录的真实发生日期与去重独立运行数未变。`,
    )

    const hitTop = direction === 'up' && targetIndex === 0
    const hitBottom = direction === 'down' && targetIndex === nextSteps.length - 1
    const nextKey =
      nextSteps.length <= 1
        ? `edit:${current.id}`
        : hitTop
          ? `down:${current.id}`
          : hitBottom
            ? `up:${current.id}`
            : `${direction}:${current.id}`

    scheduleFocus({ kind: 'step-button', key: nextKey })
  }

  function handleToggleEditStep(stepId: string) {
    if (readOnly) return
    setEditingStepIds((prev) =>
      prev.includes(stepId) ? prev.filter((id) => id !== stepId) : [...prev, stepId],
    )
  }

  function handleAddStep() {
    if (readOnly || saving) return
    clearTransientFeedback()
    const existingIds = new Set(draft.steps.map((step) => step.id))
    for (const rel of draftRelations) {
      existingIds.add(rel.stepId)
    }
    let nextSeq = stepIdSeq + 1
    while (existingIds.has(`step-${nextSeq}`)) {
      nextSeq += 1
    }
    const newId = `step-${nextSeq}`
    const newStep = createEmptyWorkflowStep(newId)
    const nextSteps = [...draft.steps, newStep]

    setStepIdSeq(nextSeq)
    setDraft((prev) => ({
      ...prev,
      steps: [...prev.steps, newStep],
    }))
    if (effectiveGraphContext) {
      setDraftRelations((prev) =>
        normalizeStepRelations(nextSteps, [
          ...prev,
          { stepId: newId, optional: false, dependsOnIds: [] },
        ]),
      )
    }
    setEditingStepIds((prev) => (prev.includes(newId) ? prev : [...prev, newId]))
    announce(`已新增第 ${draft.steps.length + 1} 步，请填写步骤操作说明与关联记录。`)
    scheduleFocus({ kind: 'step-action', stepId: newId })
  }

  function handleUpdateStep(
    stepId: string,
    updater: (step: EditableWorkflowStep) => EditableWorkflowStep,
  ) {
    if (readOnly || saving) return
    clearTransientFeedback()
    setDraft((prev) => ({
      ...prev,
      steps: prev.steps.map((step) => (step.id === stepId ? updater(step) : step)),
    }))
  }

  function handleToggleStepRecord(stepId: string, recordCode: string, checked: boolean) {
    handleUpdateStep(stepId, (step) => {
      if (checked) {
        if (step.records.includes(recordCode)) return step
        return { ...step, records: [...step.records, recordCode] }
      }
      return {
        ...step,
        records: step.records.filter((code) => code !== recordCode),
      }
    })
  }

  function handleRequestRemoveStep(
    step: EditableWorkflowStep,
    index: number,
    trigger: HTMLButtonElement,
  ) {
    if (readOnly || saving) return
    removeFallbackStepIdRef.current = null
    setRemoveConfirm({
      stepId: step.id,
      stepIndex: index,
      stepAction: step.action,
      trigger,
    })
  }

  function handleConfirmRemoveStep() {
    if (!removeConfirm || readOnly || saving) return
    clearTransientFeedback()

    const { stepId, stepIndex, stepAction } = removeConfirm
    const remaining = draft.steps.filter((step) => step.id !== stepId)
    const neighbor = remaining[Math.min(stepIndex, remaining.length - 1)]
    removeFallbackStepIdRef.current = neighbor?.id ?? null

    if (effectiveGraphContext) {
      const cleaned = removeStepAndCleanRelations(stepId, draft.steps, normalizedDraftRelations)
      setDraft((prev) => ({
        ...prev,
        steps: cleaned.steps,
      }))
      setDraftRelations(normalizeStepRelations(cleaned.steps, cleaned.relations))
      setPendingDepByStep((prev) => omitStepFromDepMap(prev, stepId))
    } else {
      setDraft((prev) => ({
        ...prev,
        steps: prev.steps.filter((step) => step.id !== stepId),
      }))
    }
    setEditingStepIds((prev) => prev.filter((id) => id !== stepId))
    setRemoveConfirm(null)

    const label = summarizeStepAction(stepAction, stepIndex)
    announce(`已移除步骤「${label}」，剩余 ${remaining.length} 步。`)
  }

  function handleAddDependency(targetStepId: string) {
    if (readOnly || saving || !graphControlsEnabled) return
    const candidateDepId = getSelectedDep(pendingDepByStep, targetStepId)
    if (!candidateDepId) return

    const stepIds = draft.steps.map((step) => step.id)
    const targetMeta = stepMetaById.get(targetStepId)
    const depMeta = stepMetaById.get(candidateDepId)
    const targetLabel = targetMeta
      ? summarizeStepAction(targetMeta.step.action, targetMeta.index)
      : targetStepId
    const depLabel = depMeta
      ? summarizeStepAction(depMeta.step.action, depMeta.index)
      : candidateDepId

    if (wouldCreateDependencyCycle(stepIds, normalizedDraftRelations, targetStepId, candidateDepId)) {
      const message =
        targetStepId === candidateDepId
          ? `拒绝添加循环依赖：步骤「${targetLabel}」不能依赖自身，已保留原有有效有向无环图。`
          : `拒绝添加循环依赖：让「${targetLabel}」依赖「${depLabel}」会形成闭环，已保留原有有效有向无环图。`
      setCycleError(message)
      setSaveNotice(null)
      announce(message)
      scheduleFocus({ kind: 'cycle-error' })
      return
    }

    clearTransientFeedback()
    setDraftRelations((prev) => {
      const normalized = normalizeStepRelations(draft.steps, prev)
      return normalized.map((rel) => {
        if (rel.stepId !== targetStepId) return rel
        const currentDeps = rel.dependsOnIds ?? []
        if (currentDeps.includes(candidateDepId)) return rel
        return {
          ...rel,
          dependsOnIds: [...currentDeps, candidateDepId],
        }
      })
    })
    setPendingDepByStep((prev) => omitSelectedDep(prev, targetStepId))
    announce(`已为步骤「${targetLabel}」添加前置依赖「${depLabel}」。`)
  }

  function handleRemoveDependency(targetStepId: string, depId: string) {
    if (readOnly || saving || !graphControlsEnabled) return
    clearTransientFeedback()
    setDraftRelations((prev) => {
      const normalized = normalizeStepRelations(draft.steps, prev)
      return normalized.map((rel) => {
        if (rel.stepId !== targetStepId) return rel
        return {
          ...rel,
          dependsOnIds: (rel.dependsOnIds ?? []).filter((id) => id !== depId),
        }
      })
    })
    const targetMeta = stepMetaById.get(targetStepId)
    const depMeta = stepMetaById.get(depId)
    const targetLabel = targetMeta
      ? summarizeStepAction(targetMeta.step.action, targetMeta.index)
      : targetStepId
    const depLabel = depMeta
      ? summarizeStepAction(depMeta.step.action, depMeta.index)
      : depId
    announce(`已移除步骤「${targetLabel}」的前置依赖「${depLabel}」。`)
  }

  function handleReworkStep(originalStepId: string) {
    if (readOnly || saving || !graphControlsEnabled) return
    const originalMeta = stepMetaById.get(originalStepId)
    if (!originalMeta) return

    clearTransientFeedback()
    const { step: reworkStep, relation: reworkRelation } = createReworkStep(
      originalMeta.step,
      draft.steps,
    )
    const nextSteps = [...draft.steps, reworkStep]
    setDraft((prev) => ({
      ...prev,
      steps: [...prev.steps, reworkStep],
    }))
    setDraftRelations((prev) =>
      normalizeStepRelations(nextSteps, [...prev, reworkRelation]),
    )
    announce(
      `已基于第 ${originalMeta.index + 1} 步创建返工重试步骤「${reworkStep.action}」，原步骤及其关联记录保持不变。`,
    )
  }

  function handleToggleStepOptional(stepId: string, optional: boolean) {
    if (readOnly || saving || !graphControlsEnabled) return
    clearTransientFeedback()
    setDraftRelations((prev) => {
      const normalized = normalizeStepRelations(draft.steps, prev)
      return normalized.map((rel) => (rel.stepId === stepId ? { ...rel, optional } : rel))
    })
    const meta = stepMetaById.get(stepId)
    const label = meta ? summarizeStepAction(meta.step.action, meta.index) : stepId
    announce(
      optional
        ? `已将步骤「${label}」标记为可选步骤。`
        : `已取消步骤「${label}」的可选标记。`,
    )
  }

  function handleExtractMethod() {
    if (saving || !onExtractMethod) return
    if (explicitGraphIssues.length > 0) {
      const message =
        explicitGraphIssues.map((issue) => issue.message).join('；') ||
        '步骤关系数据存在结构错误，无法提取方法模板。'
      setSaveNotice(null)
      announce(message)
      scheduleFocus({ kind: 'invalid-graph-error' })
      return
    }
    if (effectiveGraphContext) {
      const stepIds = draft.steps.map((step) => step.id)
      const cycleCheck = detectStepDependencyCycle(stepIds, normalizedDraftRelations)
      if (cycleCheck.hasCycle) {
        const cycleLabels = formatCycleStepLabels(cycleCheck.cycleStepIds, draft.steps)
        const message = `检测到步骤循环依赖（涉及步骤：${cycleLabels}），请先解除闭环后再提取方法模板。`
        setCycleError(message)
        announce(message)
        scheduleFocus({ kind: 'cycle-error' })
        return
      }
    }

    const result = validateWorkflowDraft(draft)
    if (!result.ok) {
      setValidationIssues(result.issues)
      setSaveNotice(null)
      const firstMsg = result.issues[0]?.message ?? '请先修正校验错误后再提取方法模板。'
      announce(firstMsg)
      routeFocusToFirstIssue(result.issues)
      return
    }

    setValidationIssues([])
    setCycleError(null)
    onExtractMethod({
      snapshot: result.snapshot,
      stepRelations: normalizedDraftRelations,
      ...(pinnedMethodVersion !== undefined ? { methodVersion: pinnedMethodVersion } : {}),
    })
    announce(`已基于工作流 ${result.snapshot.code} 发起方法模板提取。`)
  }

  function handleAddGap() {
    if (readOnly || saving) return
    if (findForbiddenUnicode(newGapText) !== null) {
      setNewGapError('缺口内容包含非法字符（NUL 或孤立 UTF-16 代理项）。')
      newGapInputRef.current?.focus()
      return
    }
    const trimmed = newGapText.trim()
    if (trimmed.length === 0) {
      setNewGapError('请输入缺口或未决事项后再添加。')
      newGapInputRef.current?.focus()
      return
    }
    clearTransientFeedback()
    setNewGapError(null)
    setDraft((prev) => ({ ...prev, gaps: [...prev.gaps, trimmed] }))
    setNewGapText('')
    announce(`已添加缺口与未决事项，当前共 ${draft.gaps.length + 1} 项。`)
    newGapInputRef.current?.focus()
  }

  function handleUpdateGap(index: number, value: string) {
    if (readOnly || saving) return
    clearTransientFeedback()
    setDraft((prev) => ({
      ...prev,
      gaps: prev.gaps.map((item, idx) => (idx === index ? value : item)),
    }))
  }

  function handleRemoveGap(index: number) {
    if (readOnly || saving) return
    clearTransientFeedback()
    const nextGaps = draft.gaps.filter((_, idx) => idx !== index)
    setDraft((prev) => ({ ...prev, gaps: nextGaps }))
    announce(`已移除第 ${index + 1} 条缺口与未决事项，剩余 ${nextGaps.length} 项。`)
    if (nextGaps.length > 0) {
      scheduleFocus({ kind: 'gap-remove', index: Math.min(index, nextGaps.length - 1) })
    } else {
      scheduleFocus({ kind: 'gap-empty' })
    }
  }

  function handleAddTodo() {
    if (readOnly || saving) return
    if (findForbiddenUnicode(newTodoText) !== null) {
      setNewTodoError('待办内容包含非法字符（NUL 或孤立 UTF-16 代理项）。')
      newTodoInputRef.current?.focus()
      return
    }
    const trimmed = newTodoText.trim()
    if (trimmed.length === 0) {
      setNewTodoError('请输入待办或下一步后再添加。')
      newTodoInputRef.current?.focus()
      return
    }
    clearTransientFeedback()
    setNewTodoError(null)
    setDraft((prev) => ({ ...prev, todos: [...prev.todos, trimmed] }))
    setNewTodoText('')
    announce(`已添加待办与下一步，当前共 ${draft.todos.length + 1} 项。`)
    newTodoInputRef.current?.focus()
  }

  function handleUpdateTodo(index: number, value: string) {
    if (readOnly || saving) return
    clearTransientFeedback()
    setDraft((prev) => ({
      ...prev,
      todos: prev.todos.map((item, idx) => (idx === index ? value : item)),
    }))
  }

  function handleRemoveTodo(index: number) {
    if (readOnly || saving) return
    clearTransientFeedback()
    const nextTodos = draft.todos.filter((_, idx) => idx !== index)
    setDraft((prev) => ({ ...prev, todos: nextTodos }))
    announce(`已移除第 ${index + 1} 条待办与下一步，剩余 ${nextTodos.length} 项。`)
    if (nextTodos.length > 0) {
      scheduleFocus({ kind: 'todo-remove', index: Math.min(index, nextTodos.length - 1) })
    } else {
      scheduleFocus({ kind: 'todo-empty' })
    }
  }

  function handleNewItemKeyDown(
    event: KeyboardEvent<HTMLInputElement>,
    onAdd: () => void,
  ) {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      onAdd()
    }
  }

  function handleAdoptPendingRemoteSnapshot() {
    if (!pendingRemoteSnapshot || saving) return
    const target = pendingRemoteSnapshot.snapshot
    const targetRelations = pendingRemoteSnapshot.stepRelations
    const graphlessTransition =
      targetRelations === undefined
        ? resolveGraphlessRelationTransition({
            committedSnapshot,
            committedRelations,
            explicitGraphIssues,
            target,
          })
        : null
    const sourceRelations =
      targetRelations !== undefined
        ? targetRelations
        : graphlessTransition!.sourceRelations
    const nextExplicitIssues =
      targetRelations !== undefined
        ? validateExplicitStepRelations(target.steps.length, targetRelations)
        : graphlessTransition!.nextExplicitIssues
    const nextVerified =
      targetRelations !== undefined
        ? nextExplicitIssues.length === 0
        : graphlessTransition!.verified
    const nextDraft = createWorkflowDraft(target, sourceRelations)
    const nextRelations = normalizeStepRelations(nextDraft.steps, sourceRelations)
    setScopeEpoch((prev) => prev + 1)
    setPreviewEpoch((prev) => prev + 1)
    if (graphlessTransition?.resetHasGraphContext) {
      setHasGraphContext(graphControlsEnabled)
    }
    setCommittedSnapshot(target)
    setDraft(nextDraft)
    setCommittedRelations(nextRelations)
    setCommittedRelationsVerified(nextVerified)
    setExplicitGraphIssues(nextExplicitIssues)
    setDraftRelations(nextRelations)
    setStepIdSeq(nextDraft.steps.length)
    setEditingStepIds([])
    setValidationIssues([])
    setCycleError(null)
    setPendingDepByStep(createEmptyDepSelectionMap())
    setSaveError(null)
    setSaveNotice(null)
    setInFlightSave(null)
    setJustSavedAck(null)
    setPendingRemoteSnapshot(null)
    setNewGapText('')
    setNewGapError(null)
    setNewTodoText('')
    setNewTodoError(null)
    setRemoveConfirm(null)
    setPreviewState(null)
    setCopyStatus('idle')
    announce(`已采用最新快照 ${target.code}（v${target.version}）。`)
    scheduleFocus({ kind: 'title' })
  }

  function handleResetDraft() {
    if (readOnly || saving) return
    const adoptingRemote = pendingRemoteSnapshot !== null
    const target = adoptingRemote ? pendingRemoteSnapshot.snapshot : committedSnapshot
    const remoteRelations = adoptingRemote ? pendingRemoteSnapshot.stepRelations : undefined
    const graphlessTransition =
      adoptingRemote && remoteRelations === undefined
        ? resolveGraphlessRelationTransition({
            committedSnapshot,
            committedRelations,
            explicitGraphIssues,
            target,
          })
        : null
    const nextSourceRelations = adoptingRemote
      ? remoteRelations !== undefined
        ? remoteRelations
        : graphlessTransition!.sourceRelations
      : committedRelations
    const nextDraft = createWorkflowDraft(target, nextSourceRelations)
    const nextRelations = adoptingRemote
      ? normalizeStepRelations(nextDraft.steps, nextSourceRelations)
      : committedRelations
    if (adoptingRemote) {
      const nextExplicitIssues =
        remoteRelations !== undefined
          ? validateExplicitStepRelations(target.steps.length, remoteRelations)
          : graphlessTransition!.nextExplicitIssues
      const nextVerified =
        remoteRelations !== undefined
          ? nextExplicitIssues.length === 0
          : graphlessTransition!.verified
      setScopeEpoch((prev) => prev + 1)
      setPreviewEpoch((prev) => prev + 1)
      if (graphlessTransition?.resetHasGraphContext) {
        setHasGraphContext(graphControlsEnabled)
      }
      setCommittedSnapshot(target)
      setCommittedRelations(nextRelations)
      setCommittedRelationsVerified(nextVerified)
      setExplicitGraphIssues(nextExplicitIssues)
      setPendingRemoteSnapshot(null)
      setRemoveConfirm(null)
      setPreviewState(null)
      setCopyStatus('idle')
    }
    setDraft(nextDraft)
    setDraftRelations(nextRelations)
    setStepIdSeq(nextDraft.steps.length)
    setEditingStepIds([])
    setValidationIssues([])
    setCycleError(null)
    setPendingDepByStep(createEmptyDepSelectionMap())
    setSaveError(null)
    setSaveNotice(null)
    setInFlightSave(null)
    setJustSavedAck(null)
    setNewGapText('')
    setNewGapError(null)
    setNewTodoText('')
    setNewTodoError(null)
    announce(
      adoptingRemote
        ? `已还原未保存修改并采用最新快照（v${target.version}）。`
        : '已还原未保存修改，恢复至当前已保存版本。',
    )
    scheduleFocus({ kind: 'title' })
  }

  async function handleSaveWorkflow() {
    if (readOnly || offline || saving || !hasSaveHandler) return
    if (explicitGraphIssues.length > 0) {
      const message =
        explicitGraphIssues.map((issue) => issue.message).join('；') ||
        '步骤关系数据存在结构错误，已阻止保存。'
      setSaveError(message)
      setSaveNotice(null)
      setJustSavedAck(null)
      announce(message)
      scheduleFocus({ kind: 'save-error' })
      return
    }
    if (relationsDirty && !onSaveWorkflowGraph) {
      const message =
        '当前仅连接旧版工作流保存回调（onSaveWorkflow），无法持久化步骤依赖、可选标记或返工关系变更，未执行保存。'
      setSaveError(message)
      setSaveNotice(null)
      setJustSavedAck(null)
      announce(message)
      scheduleFocus({ kind: 'save-error' })
      return
    }
    if (effectiveGraphContext) {
      const stepIds = draft.steps.map((step) => step.id)
      const cycleCheck = detectStepDependencyCycle(stepIds, normalizedDraftRelations)
      if (cycleCheck.hasCycle) {
        const cycleLabels = formatCycleStepLabels(cycleCheck.cycleStepIds, draft.steps)
        const message = `检测到步骤循环依赖（涉及步骤：${cycleLabels}），请先解除闭环后再保存。`
        setCycleError(message)
        setSaveNotice(null)
        setJustSavedAck(null)
        announce(message)
        scheduleFocus({ kind: 'cycle-error' })
        return
      }
    }

    const result = validateWorkflowDraft(draft)
    if (!result.ok) {
      setValidationIssues(result.issues)
      setSaveNotice(null)
      setJustSavedAck(null)
      const firstMsg = result.issues[0]?.message ?? '请先修正校验错误后再保存。'
      announce(firstMsg)
      routeFocusToFirstIssue(result.issues)
      return
    }

    setValidationIssues([])
    setCycleError(null)
    setSaveError(null)
    setSaveNotice(null)
    setJustSavedAck(null)

    const usingGraphSave = Boolean(onSaveWorkflowGraph)
    const committedRelationsAtSave = committedRelations
    const saveRelations = effectiveGraphContext
      ? normalizeStepRelations(draft.steps, normalizedDraftRelations)
      : draftRelations
    const clearOrPreservePendingRemote = (
      prev: PendingRemoteUpdate | null,
    ): PendingRemoteUpdate | null => {
      if (prev === null) return null
      if (prev.snapshot.version > result.snapshot.version) return prev
      if (usingGraphSave) return null
      if (!effectiveGraphContext || prev.stepRelations === undefined) return null
      if (validateExplicitStepRelations(prev.snapshot.steps.length, prev.stepRelations).length > 0) {
        return prev
      }
      const pendingDraft = createWorkflowDraft(prev.snapshot, prev.stepRelations)
      const normalizedPending = normalizeStepRelations(pendingDraft.steps, prev.stepRelations)
      return areStepRelationsEqual(committedRelationsAtSave, normalizedPending) ? null : prev
    }
    const identityAtStart = workflowIdentityRef.current
    const epochBeforeCall = scopeEpochRef.current
    const savedContentSig = buildEditableContentSignature(result.snapshot)
    const saveAck: SaveAck = {
      fromVersion: result.snapshot.version,
      contentSig: savedContentSig,
      relationsSig: usingGraphSave ? buildCanonicalRelationsSignature(saveRelations) : null,
    }

    setInFlightSave(saveAck)

    let maybePromise: Promise<void> | void
    try {
      maybePromise = onSaveWorkflowGraph
        ? onSaveWorkflowGraph({
            snapshot: result.snapshot,
            stepRelations: saveRelations,
          })
        : onSaveWorkflow!(result.snapshot)
    } catch (error) {
      if (!mountedRef.current || workflowIdentityRef.current !== identityAtStart) {
        return
      }
      setInFlightSave(null)
      const message = mapWorkflowSaveError(error)
      setSaveError(message)
      announce(message)
      scheduleFocus({ kind: 'save-error' })
      return
    }

    if (!isPromiseLike(maybePromise)) {
      if (!mountedRef.current || workflowIdentityRef.current !== identityAtStart) {
        return
      }
      setInFlightSave(null)
      const alreadyBumped =
        latestSnapshotVersionRef.current > result.snapshot.version &&
        latestEditableSigRef.current === savedContentSig &&
        (saveAck.relationsSig === null ||
          latestRelationsSigRef.current === saveAck.relationsSig)
      const displayVersion = alreadyBumped
        ? latestSnapshotVersionRef.current
        : result.snapshot.version

      if (alreadyBumped) {
        setPendingRemoteSnapshot(null)
      } else {
        setPendingRemoteSnapshot(clearOrPreservePendingRemote)
        setCommittedSnapshot(result.snapshot)
        if (usingGraphSave) {
          setCommittedRelations(saveRelations)
          setCommittedRelationsVerified(true)
        } else if (!effectiveGraphContext) {
          const syncedLegacyRelations = normalizeStepRelations(draft.steps, undefined)
          setCommittedRelations(syncedLegacyRelations)
          setCommittedRelationsVerified(false)
          setDraftRelations(syncedLegacyRelations)
        }
        setJustSavedAck(saveAck)
      }
      setSaveNotice(`工作流 ${result.snapshot.code}（v${displayVersion}）已保存。`)
      announce(`工作流 ${result.snapshot.code} 已保存。`)
      return
    }

    if (!mountedRef.current || workflowIdentityRef.current !== identityAtStart) {
      return
    }
    const bumpedSyncBeforeAwait =
      scopeEpochRef.current !== epochBeforeCall &&
      latestSnapshotVersionRef.current > result.snapshot.version &&
      latestEditableSigRef.current === savedContentSig &&
      (saveAck.relationsSig === null ||
        latestRelationsSigRef.current === saveAck.relationsSig)

    if (scopeEpochRef.current !== epochBeforeCall) {
      if (bumpedSyncBeforeAwait) {
        setInFlightSave(null)
      }
      return
    }

    const epochAtStart = scopeEpochRef.current
    const token = ++saveSeqRef.current
    setSaving(true)

    try {
      await maybePromise
      if (
        !mountedRef.current ||
        workflowIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        saveSeqRef.current !== token
      ) {
        return
      }
      const alreadyBumped =
        latestSnapshotVersionRef.current > result.snapshot.version &&
        latestEditableSigRef.current === savedContentSig &&
        (saveAck.relationsSig === null ||
          latestRelationsSigRef.current === saveAck.relationsSig)
      const displayVersion = alreadyBumped
        ? latestSnapshotVersionRef.current
        : result.snapshot.version

      setSaving(false)
      setInFlightSave(null)
      if (alreadyBumped) {
        setPendingRemoteSnapshot(null)
      } else {
        setPendingRemoteSnapshot(clearOrPreservePendingRemote)
        setCommittedSnapshot(result.snapshot)
        if (usingGraphSave) {
          setCommittedRelations(saveRelations)
          setCommittedRelationsVerified(true)
        } else if (!effectiveGraphContext) {
          const syncedLegacyRelations = normalizeStepRelations(draft.steps, undefined)
          setCommittedRelations(syncedLegacyRelations)
          setCommittedRelationsVerified(false)
          setDraftRelations(syncedLegacyRelations)
        }
        setJustSavedAck(saveAck)
      }
      setSaveNotice(`工作流 ${result.snapshot.code}（v${displayVersion}）已保存。`)
      announce(`工作流 ${result.snapshot.code} 已保存。`)
      scheduleFocus({ kind: 'save-button' })
    } catch (error) {
      if (
        !mountedRef.current ||
        workflowIdentityRef.current !== identityAtStart ||
        scopeEpochRef.current !== epochAtStart ||
        saveSeqRef.current !== token
      ) {
        return
      }
      setSaving(false)
      setInFlightSave(null)
      const message = mapWorkflowSaveError(error)
      setSaveError(message)
      announce(message)
      scheduleFocus({ kind: 'save-error' })
    }
  }

  function handleOpenWorkflowPreview(trigger: HTMLButtonElement) {
    const result = validateWorkflowDraft(draft)
    if (!result.ok) {
      setValidationIssues(result.issues)
      setSaveNotice(null)
      const firstMsg = result.issues[0]?.message ?? '请先修正校验错误后再预览导出。'
      announce(firstMsg)
      routeFocusToFirstIssue(result.issues)
      return
    }

    const renderer = renderProcess ?? defaultRenderProcess
    let markdown: string
    try {
      const rendered = renderer(result.snapshot)
      if (typeof rendered !== 'string') {
        throw new Error('INVALID_RENDER_OUTPUT')
      }
      markdown = rendered
    } catch {
      setValidationIssues([
        {
          field: 'snapshot',
          code: 'RENDER_PROCESS_FAILED',
          message: SAFE_RENDER_ERROR_MESSAGE,
        },
      ])
      setSaveNotice(null)
      announce(SAFE_RENDER_ERROR_MESSAGE)
      scheduleFocus({ kind: 'validation-alert' })
      return
    }

    setValidationIssues([])
    copySeqRef.current += 1
    previewSeqRef.current += 1
    exportSeqRef.current += 1
    setCopyStatus('idle')

    setPreviewState({
      scope: 'workflow',
      title: `${result.snapshot.code} v${result.snapshot.version}`,
      snapshot: result.snapshot,
      markdown,
      exportStatus: 'idle',
      exportError: null,
      trigger,
    })
  }

  function handleOpenRecordPreview(recordCode: string, trigger: HTMLButtonElement) {
    const result = buildSingleRecordSnapshot(draft, recordCode)
    if (!result.ok) {
      setValidationIssues([
        {
          field: 'records',
          code: 'RECORD_EXPORT_INVALID',
          recordCodes: [recordCode],
          message: result.message,
        },
      ])
      setSaveNotice(null)
      announce(result.message)
      scheduleFocus({ kind: 'validation-alert' })
      return
    }

    const renderer = renderProcess ?? defaultRenderProcess
    let markdown: string
    try {
      const rendered = renderer(result.snapshot)
      if (typeof rendered !== 'string') {
        throw new Error('INVALID_RENDER_OUTPUT')
      }
      markdown = rendered
    } catch {
      setValidationIssues([
        {
          field: 'snapshot',
          code: 'RENDER_PROCESS_FAILED',
          recordCodes: [recordCode],
          message: SAFE_RENDER_ERROR_MESSAGE,
        },
      ])
      setSaveNotice(null)
      announce(SAFE_RENDER_ERROR_MESSAGE)
      scheduleFocus({ kind: 'validation-alert' })
      return
    }

    setValidationIssues([])
    copySeqRef.current += 1
    previewSeqRef.current += 1
    exportSeqRef.current += 1
    setCopyStatus('idle')

    setPreviewState({
      scope: 'record',
      title: `${result.snapshot.record.code} v${result.snapshot.record.version}`,
      snapshot: result.snapshot,
      markdown,
      exportStatus: 'idle',
      exportError: null,
      trigger,
    })
  }

  function handleClosePreview() {
    copySeqRef.current += 1
    previewSeqRef.current += 1
    exportSeqRef.current += 1
    setCopyStatus('idle')
    setPreviewState(null)
  }

  async function handleCopyMarkdown() {
    if (!previewState) return
    const epochAtStart = scopeEpochRef.current
    const token = ++copySeqRef.current
    const textToCopy = previewState.markdown

    try {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        if (mountedRef.current && scopeEpochRef.current === epochAtStart && copySeqRef.current === token) {
          setCopyStatus('failed')
        }
        return
      }
      await clipboard.writeText(textToCopy)
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart || copySeqRef.current !== token) {
        return
      }
      setCopyStatus('copied')
    } catch {
      if (!mountedRef.current || scopeEpochRef.current !== epochAtStart || copySeqRef.current !== token) {
        return
      }
      setCopyStatus('failed')
    }
  }

  async function handleExportMarkdown() {
    if (!previewState || !onExportMarkdown || previewState.exportStatus === 'exporting') return

    const startedIdentity = workflowIdentityRef.current
    const startedEpoch = scopeEpochRef.current
    const startedPreviewSeq = previewSeqRef.current
    const startedExportSeq = ++exportSeqRef.current
    const previewTitle = previewState.title
    const payload: WorkflowExportPayload = {
      scope: previewState.scope,
      snapshot: previewState.snapshot,
      markdown: previewState.markdown,
    }

    const isExportStillCurrent = () =>
      mountedRef.current &&
      workflowIdentityRef.current === startedIdentity &&
      scopeEpochRef.current === startedEpoch &&
      previewSeqRef.current === startedPreviewSeq &&
      exportSeqRef.current === startedExportSeq

    let maybePromise: Promise<void> | void
    try {
      maybePromise = onExportMarkdown(payload)
    } catch {
      if (!isExportStillCurrent()) return
      setPreviewState((prev) =>
        prev
          ? { ...prev, exportStatus: 'failed', exportError: SAFE_EXPORT_ERROR_MESSAGE }
          : prev,
      )
      announce(SAFE_EXPORT_ERROR_MESSAGE)
      return
    }

    if (!isPromiseLike(maybePromise)) {
      if (!isExportStillCurrent()) return
      setPreviewState((prev) =>
        prev ? { ...prev, exportStatus: 'exported', exportError: null } : prev,
      )
      announce(
        payload.scope === 'workflow'
          ? `已导出工作流 ${previewTitle} 的独立 Markdown。`
          : `已导出记录 ${previewTitle} 的独立 Markdown。`,
      )
      return
    }

    if (!isExportStillCurrent()) return
    setPreviewState((prev) =>
      prev ? { ...prev, exportStatus: 'exporting', exportError: null } : prev,
    )

    try {
      await maybePromise
      if (!isExportStillCurrent()) return
      setPreviewState((prev) =>
        prev ? { ...prev, exportStatus: 'exported', exportError: null } : prev,
      )
      announce(
        payload.scope === 'workflow'
          ? `已导出工作流 ${previewTitle} 的独立 Markdown。`
          : `已导出记录 ${previewTitle} 的独立 Markdown。`,
      )
    } catch {
      if (!isExportStillCurrent()) return
      setPreviewState((prev) =>
        prev
          ? { ...prev, exportStatus: 'failed', exportError: SAFE_EXPORT_ERROR_MESSAGE }
          : prev,
      )
      announce(SAFE_EXPORT_ERROR_MESSAGE)
    }
  }

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      data-testid="workflow-view"
      data-workflow-code={draft.code}
      data-workflow-version={draft.version}
    >
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.headerText}>
            <div className={styles.titleRow}>
              <h2 id={headingId} className={styles.title}>
                工作流编排与过程时间线
              </h2>
              <span
                className={`${styles.badge} ${styles.badgeCode}`}
                data-testid="workflow-code-badge"
              >
                {draft.code} · v{draft.version}
              </span>
              {readOnly ? (
                <span className={`${styles.badge} ${styles.badgeMuted}`}>只读模式</span>
              ) : null}
            </div>

            <div className={styles.badgeGroup}>
              <span className={styles.badge} data-testid="workflow-asof-badge">
                快照截止（UTC）：{draft.asOf}
              </span>
              <span
                className={`${styles.badge} ${trimmedMethodLabel ? styles.badgeInfo : styles.badgeMuted}`}
                data-testid="workflow-method-badge"
              >
                {trimmedMethodLabel
                  ? `关联方法：${trimmedMethodLabel}`
                  : '无关联方法模板（自由过程记录）'}
              </span>
              {!graphControlsEnabled && pinnedMethodVersion !== undefined ? (
                <span
                  className={`${styles.badge} ${styles.badgePrimary}`}
                  data-testid="workflow-method-version-badge"
                >
                  固定方法版本：v{pinnedMethodVersion}
                </span>
              ) : null}
              <span
                className={`${styles.badge} ${styles.badgePrimary}`}
                data-testid="workflow-offline-badge"
              >
                关闭 AI 亦可编排并导出独立 Markdown
              </span>
            </div>
          </div>
        </div>

        <div className={styles.runCountCard} data-testid="workflow-run-count">
          <div className={styles.runCountHeader}>
            <span className={styles.runCountLabel}>去重独立运行数</span>
            <span className={styles.runCountValue} data-testid="workflow-run-count-value">
              {draft.distinctRunCount}
            </span>
            <span className={styles.runCountLabel}>次</span>
          </div>
          <p className={styles.runCountNote}>
            按原运行去重，调整步骤顺序或多次引用同一记录不增加运行数
          </p>
        </div>

        {offline ? (
          <div className={`${styles.banner} ${styles.bannerWarning}`} data-testid="workflow-offline-banner">
            <p className={styles.bannerTitle}>当前处于离线状态</p>
            <p className={styles.bannerText}>
              离线或关闭 AI 状态下仍可继续编排步骤、核对记录并导出独立 Markdown；待网络恢复后再同步至服务器。
            </p>
          </div>
        ) : null}

        {saveState ? (
          <SaveStatus
            value={saveState}
            onRetry={onRetrySync}
            onInspectConflict={onInspectConflict}
          />
        ) : null}
      </header>

      {explicitGraphIssues.length > 0 ? (
        <div
          ref={invalidGraphAlertRef}
          tabIndex={-1}
          role="alert"
          className={`${styles.banner} ${styles.bannerDanger}`}
          data-testid="workflow-invalid-graph-error"
        >
          <p className={styles.bannerTitle}>
            {explicitGraphIssues.some(
              (issue) => issue.code === MISSING_STEP_RELATIONS_IDENTITY_CODE,
            )
              ? '步骤关系缺失或无法与新版本步骤对应，已阻止保存与方法提取：'
              : '步骤关系数据存在结构错误，已阻止保存与方法提取：'}
          </p>
          <ul className={styles.issueList}>
            {explicitGraphIssues.map((issue, index) => (
              <li
                key={`${issue.code}-${issue.stepId ?? ''}-${issue.itemIndex ?? ''}-${index}`}
              >
                {issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {validationIssues.length > 0 ? (
        <div
          ref={validationAlertRef}
          tabIndex={-1}
          role="alert"
          className={`${styles.banner} ${styles.bannerDanger}`}
          data-testid="workflow-validation-alert"
        >
          <p className={styles.bannerTitle}>保存或导出前请先修正以下问题：</p>
          <ul className={styles.issueList}>
            {validationIssues.map((issue, index) => (
              <li
                key={`${issue.code}-${issue.stepId ?? ''}-${issue.stepField ?? ''}-${issue.itemIndex ?? ''}-${index}`}
              >
                {issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {saveError ? (
        <div
          ref={saveErrorRef}
          tabIndex={-1}
          role="alert"
          className={`${styles.banner} ${styles.bannerDanger}`}
          data-testid="workflow-save-error"
        >
          <p className={styles.bannerTitle}>保存失败</p>
          <p className={styles.bannerText}>{saveError}</p>
        </div>
      ) : null}

      {pendingRemoteSnapshot ? (
        <div
          role="status"
          className={`${styles.banner} ${styles.bannerWarning}`}
          data-testid="workflow-refresh-notice"
        >
          <p className={styles.bannerTitle}>外部快照已更新</p>
          <p className={styles.bannerText}>
            外部快照已更新（v{pendingRemoteSnapshot.snapshot.version} · 截至{' '}
            {pendingRemoteSnapshot.snapshot.asOf}），已保留当前未保存编辑。
          </p>
          <div className={styles.stepActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={saving}
              onClick={handleAdoptPendingRemoteSnapshot}
            >
              采用最新快照
            </button>
          </div>
        </div>
      ) : null}

      {saveNotice ? (
        <div
          className={`${styles.banner} ${styles.bannerSuccess}`}
          data-testid="workflow-save-notice"
        >
          <p className={styles.bannerText}>{saveNotice}</p>
        </div>
      ) : null}

      <div className={styles.card}>
        <div className={styles.cardHeader}>
          <h3 className={styles.cardTitle}>工作流概览</h3>
        </div>
        <div className={styles.metaGrid}>
          <div className={styles.fieldGroup}>
            <label htmlFor={titleInputId} className={styles.fieldLabel}>
              工作流标题
            </label>
            <input
              ref={titleInputRef}
              id={titleInputId}
              name="workflowTitle"
              type="text"
              className={styles.textInput}
              value={draft.title}
              readOnly={readOnly || saving}
              aria-invalid={titleIssue ? 'true' : undefined}
              aria-describedby={titleIssue ? titleErrorId : undefined}
              onChange={(event) => {
                if (readOnly || saving) return
                clearTransientFeedback()
                setDraft((prev) => ({ ...prev, title: event.target.value }))
              }}
            />
            {titleIssue ? (
              <p id={titleErrorId} className={styles.fieldError}>
                {titleIssue.message}
              </p>
            ) : null}
          </div>

          <div className={styles.fieldGroup}>
            <label htmlFor={questionInputId} className={styles.fieldLabel}>
              研究问题
            </label>
            <textarea
              ref={questionInputRef}
              id={questionInputId}
              name="workflowQuestion"
              rows={2}
              className={styles.textareaInput}
              value={draft.question}
              readOnly={readOnly || saving}
              aria-invalid={questionIssue ? 'true' : undefined}
              aria-describedby={questionIssue ? questionErrorId : undefined}
              onChange={(event) => {
                if (readOnly || saving) return
                clearTransientFeedback()
                setDraft((prev) => ({ ...prev, question: event.target.value }))
              }}
            />
            {questionIssue ? (
              <p id={questionErrorId} className={styles.fieldError}>
                {questionIssue.message}
              </p>
            ) : null}
          </div>
        </div>
      </div>

      <div className={styles.card}>
        <div className={styles.cardHeader}>
          <h3 ref={stepsHeadingRef} tabIndex={-1} className={styles.cardTitle}>
            过程时间线（共 {draft.steps.length} 步）
          </h3>
          {!readOnly ? (
            <button
              ref={addStepBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={saving}
              onClick={handleAddStep}
            >
              新增步骤
            </button>
          ) : null}
        </div>
        <p className={styles.sectionHint}>
          支持通过键盘按钮调整步骤编排顺序，调整顺序仅改变过程叙述顺序，绝不篡改关联记录的真实发生日期或去重独立运行数。
        </p>

        {graphControlsEnabled && graphSummary ? (
          <div className={styles.dagSummary} data-testid="workflow-dag-summary">
            <div className={styles.dagSummaryHeader}>
              <p className={styles.dagSummaryTitle}>步骤依赖结构与返工摘要</p>
              {pinnedMethodVersion !== undefined ? (
                <span
                  className={`${styles.badge} ${styles.badgePrimary}`}
                  data-testid="workflow-method-version-badge"
                >
                  固定方法版本：v{pinnedMethodVersion}
                </span>
              ) : null}
            </div>
            <div className={styles.dagSummaryMetrics}>
              <span className={`${styles.badge} ${styles.badgePrimary}`}>
                并行分支：{graphSummary.parallelBranchStepIds.length} 步
              </span>
              <span className={`${styles.badge} ${styles.badgeInfo}`}>
                汇合步骤：{graphSummary.convergenceStepIds.length} 步
              </span>
              <span className={`${styles.badge} ${styles.badgeDanger}`}>
                已中止步骤：{graphSummary.abortedStepIds.length} 步
              </span>
              <span className={`${styles.badge} ${styles.badgeWarning}`}>
                返工重试：{graphSummary.reworkStepIds.length} 步
              </span>
              <span className={`${styles.badge} ${styles.badgeMuted}`}>
                可选步骤：{graphSummary.optionalStepIds.length} 步
              </span>
            </div>
          </div>
        ) : null}

        {graphControlsEnabled && cycleError ? (
          <div
            ref={cycleErrorRef}
            tabIndex={-1}
            role="alert"
            className={`${styles.banner} ${styles.bannerDanger}`}
            data-testid="workflow-cycle-error"
          >
            <p className={styles.bannerTitle}>前置依赖形成闭环，已拒绝本次修改</p>
            <p className={styles.bannerText}>{cycleError}</p>
          </div>
        ) : null}

        {draft.steps.length === 0 ? (
          <p className={styles.emptyInline}>
            当前尚无过程步骤。{readOnly ? '' : '点击上方「新增步骤」开始编排过程时间线。'}
          </p>
        ) : (
          <ol
            role="list"
            className={styles.timeline}
            data-testid="workflow-steps-list"
          >
            {draft.steps.map((step, index) => {
              const isEditing = !readOnly && editingStepIds.includes(step.id)
              const editorId = `${stepIdPrefix}-editor-${step.id}`
              const actionId = `${stepIdPrefix}-action-${step.id}`
              const actionErrorId = `${stepIdPrefix}-action-err-${step.id}`
              const stateId = `${stepIdPrefix}-state-${step.id}`
              const stateErrorId = `${stepIdPrefix}-state-err-${step.id}`

              const stepIssues = validationIssues.filter((issue) => issue.stepId === step.id)
              const actionIssue = stepIssues.find((issue) => issue.stepField === 'action')
              const stateIssue = stepIssues.find((issue) => issue.stepField === 'state')
              const recordsIssues = stepIssues.filter((issue) => issue.stepField === 'records')
              const unmappedStepIssues = stepIssues.filter((issue) => issue.stepField === undefined)
              const stepLabelPreview = summarizeStepAction(step.action, index)
              const relation = graphControlsEnabled ? relationByStepId.get(step.id) : undefined
              const dependsOnIds = relation?.dependsOnIds ?? []
              const retryOfStepId = relation?.retryOfStepId
              const retryOriginMeta = retryOfStepId ? stepMetaById.get(retryOfStepId) : undefined
              const isConvergenceStep = Boolean(
                graphSummary?.convergenceStepIds.includes(step.id),
              )
              const isParallelStep = Boolean(
                graphSummary?.parallelBranchStepIds.includes(step.id),
              )
              const candidateDepSteps = graphControlsEnabled
                ? draft.steps.filter((candidate) => !dependsOnIds.includes(candidate.id))
                : []
              const selectedDepId = getSelectedDep(pendingDepByStep, step.id)
              const addDepSelectId = `${stepIdPrefix}-add-dep-${step.id}`
              const optionalToggleId = `${stepIdPrefix}-optional-${step.id}`

              const optionalDetails: Array<{ label: string, value: string }> = []
              if (step.input && step.input.trim().length > 0) {
                optionalDetails.push({ label: '输入', value: step.input })
              }
              if (step.parameters && step.parameters.trim().length > 0) {
                optionalDetails.push({ label: '参数', value: step.parameters })
              }
              if (step.output && step.output.trim().length > 0) {
                optionalDetails.push({ label: '产出', value: step.output })
              }
              if (step.decision && step.decision.trim().length > 0) {
                optionalDetails.push({ label: '判断', value: step.decision })
              }
              if (step.reason && step.reason.trim().length > 0) {
                optionalDetails.push({ label: '原因', value: step.reason })
              }
              if (step.next && step.next.trim().length > 0) {
                optionalDetails.push({ label: '下一步', value: step.next })
              }

              return (
                <li
                  key={step.id}
                  className={styles.timelineItem}
                  data-testid={`workflow-step-${step.id}`}
                  data-step-id={step.id}
                  data-step-index={index}
                >
                  <div
                    className={`${styles.stepCard} ${stepIssues.length > 0 ? styles.stepCardInvalid : ''}`}
                  >
                    <div className={styles.stepTopRow}>
                      <div className={styles.stepHeading}>
                        <span className={styles.stepOrderBadge}>第 {index + 1} 步</span>
                        <span className={`${styles.badge} ${stepStateBadgeClass(step.state)}`}>
                          {formatStepState(step.state)}
                        </span>
                        {graphControlsEnabled && isParallelStep ? (
                          <span className={`${styles.badge} ${styles.badgePrimary}`}>并行分支</span>
                        ) : null}
                        {graphControlsEnabled && isConvergenceStep ? (
                          <span className={`${styles.badge} ${styles.badgeInfo}`}>汇合步骤</span>
                        ) : null}
                        {graphControlsEnabled && relation?.optional ? (
                          <span className={`${styles.badge} ${styles.badgeMuted}`}>可选步骤</span>
                        ) : null}
                        {graphControlsEnabled && retryOfStepId ? (
                          <span
                            className={`${styles.badge} ${styles.badgeWarning}`}
                            data-testid={`workflow-step-rework-badge-${step.id}`}
                          >
                            {retryOriginMeta
                              ? `返工来源：第 ${retryOriginMeta.index + 1} 步「${summarizeStepAction(retryOriginMeta.step.action, retryOriginMeta.index)}」`
                              : `返工来源：${retryOfStepId}`}
                          </span>
                        ) : null}
                        <h4 className={styles.stepActionTitle}>
                          {step.action.trim().length > 0 ? step.action : '（未填写步骤动作）'}
                        </h4>
                      </div>

                      {!readOnly ? (
                        <div className={styles.stepActions}>
                          <button
                            ref={(el) => {
                              if (el) {
                                stepButtonRefs.current.set(`up:${step.id}`, el)
                              } else {
                                stepButtonRefs.current.delete(`up:${step.id}`)
                              }
                            }}
                            type="button"
                            className={styles.ctrlBtn}
                            disabled={index === 0 || saving}
                            aria-label={`上移步骤 ${index + 1}「${stepLabelPreview}」`}
                            onClick={() => handleMoveStep(index, 'up')}
                          >
                            上移
                          </button>
                          <button
                            ref={(el) => {
                              if (el) {
                                stepButtonRefs.current.set(`down:${step.id}`, el)
                              } else {
                                stepButtonRefs.current.delete(`down:${step.id}`)
                              }
                            }}
                            type="button"
                            className={styles.ctrlBtn}
                            disabled={index === draft.steps.length - 1 || saving}
                            aria-label={`下移步骤 ${index + 1}「${stepLabelPreview}」`}
                            onClick={() => handleMoveStep(index, 'down')}
                          >
                            下移
                          </button>
                          <button
                            ref={(el) => {
                              if (el) {
                                stepButtonRefs.current.set(`edit:${step.id}`, el)
                              } else {
                                stepButtonRefs.current.delete(`edit:${step.id}`)
                              }
                            }}
                            type="button"
                            className={styles.ctrlBtn}
                            disabled={saving}
                            aria-expanded={isEditing}
                            aria-controls={editorId}
                            aria-label={
                              isEditing
                                ? `收起编辑步骤 ${index + 1}「${stepLabelPreview}」`
                                : `编辑步骤 ${index + 1}「${stepLabelPreview}」`
                            }
                            onClick={() => handleToggleEditStep(step.id)}
                          >
                            {isEditing ? '收起编辑' : '编辑步骤'}
                          </button>
                          <button
                            type="button"
                            className={styles.dangerBtn}
                            disabled={saving}
                            aria-label={`移除步骤 ${index + 1}「${stepLabelPreview}」`}
                            onClick={(event) =>
                              handleRequestRemoveStep(step, index, event.currentTarget)
                            }
                          >
                            移除步骤
                          </button>
                        </div>
                      ) : null}
                    </div>

                    <div className={styles.recordChipList}>
                      {step.records.length === 0 ? (
                        <span className={styles.sectionHint}>本步骤暂未关联记录</span>
                      ) : (
                        step.records.map((code) => {
                          const record = recordByCode.get(code)
                          return (
                            <span
                              key={code}
                              className={styles.recordChip}
                              data-testid={`step-${step.id}-record-${code}`}
                            >
                              <span className={styles.recordChipCode}>
                                {record ? `${record.code} v${record.version}` : `${code}（未找到）`}
                              </span>
                              {record ? (
                                <span className={styles.recordChipDate}>
                                  {formatOccurred(record.occurred)}
                                </span>
                              ) : null}
                              {record && onOpenRecord ? (
                                <button
                                  type="button"
                                  className={styles.chipBtn}
                                  aria-label={`查看记录 ${record.code}`}
                                  onClick={(event) =>
                                    onOpenRecord(record.code, event.currentTarget)
                                  }
                                >
                                  查看记录
                                </button>
                              ) : null}
                            </span>
                          )
                        })
                      )}
                    </div>

                    {optionalDetails.length > 0 ? (
                      <dl className={styles.detailList}>
                        {optionalDetails.map((item) => (
                          <div key={item.label} className={styles.detailRow}>
                            <dt className={styles.detailTerm}>{item.label}：</dt>
                            <dd className={styles.detailDesc}>{item.value}</dd>
                          </div>
                        ))}
                      </dl>
                    ) : null}

                    {graphControlsEnabled ? (
                      <div className={styles.dagPanel}>
                        {(relation?.inputRoles && relation.inputRoles.length > 0) ||
                        (relation?.outputRoles && relation.outputRoles.length > 0) ? (
                          <div className={styles.roleStrip}>
                            {relation?.inputRoles && relation.inputRoles.length > 0 ? (
                              <span>输入角色：{relation.inputRoles.join('、')}</span>
                            ) : null}
                            {relation?.outputRoles && relation.outputRoles.length > 0 ? (
                              <span>产出角色：{relation.outputRoles.join('、')}</span>
                            ) : null}
                          </div>
                        ) : null}

                        <div className={styles.dagDepRow}>
                          <span className={styles.dagDepLabel}>前置依赖：</span>
                          {dependsOnIds.length === 0 ? (
                            <span className={styles.sectionHint}>无前置依赖</span>
                          ) : (
                            <div className={styles.depChipList}>
                              {dependsOnIds.map((depId) => {
                                const depMeta = stepMetaById.get(depId)
                                const depText = depMeta
                                  ? `第 ${depMeta.index + 1} 步 · ${summarizeStepAction(depMeta.step.action, depMeta.index)}`
                                  : depId
                                return (
                                  <span key={depId} className={styles.depChip}>
                                    <span className={styles.depChipText}>{depText}</span>
                                    {!readOnly ? (
                                      <button
                                        type="button"
                                        className={styles.chipBtn}
                                        disabled={saving}
                                        data-testid={`workflow-remove-dep-${step.id}-${depId}`}
                                        aria-label={`移除前置依赖「${depText}」（步骤「${stepLabelPreview}」）`}
                                        onClick={() => handleRemoveDependency(step.id, depId)}
                                      >
                                        移除
                                      </button>
                                    ) : null}
                                  </span>
                                )
                              })}
                            </div>
                          )}
                        </div>

                        {!readOnly ? (
                          <>
                            <div className={styles.dagAddRow}>
                              <div className={styles.dagSelectWrap}>
                                <label htmlFor={addDepSelectId} className="eln-visually-hidden">
                                  为第 {index + 1} 步「{stepLabelPreview}」选择前置依赖
                                </label>
                                <select
                                  id={addDepSelectId}
                                  className={styles.selectInput}
                                  value={selectedDepId}
                                  disabled={saving || candidateDepSteps.length === 0}
                                  data-testid={`workflow-add-dep-select-${step.id}`}
                                  onChange={(event) => {
                                    const nextDep = event.target.value
                                    setPendingDepByStep((prev) =>
                                      setSelectedDep(prev, step.id, nextDep),
                                    )
                                  }}
                                >
                                  <option value="">选择前置依赖步骤…</option>
                                  {candidateDepSteps.map((candidate) => {
                                    const candidateMeta = stepMetaById.get(candidate.id)
                                    const candidateIdx = candidateMeta?.index ?? 0
                                    const candidateLabel = summarizeStepAction(
                                      candidate.action,
                                      candidateIdx,
                                    )
                                    return (
                                      <option key={candidate.id} value={candidate.id}>
                                        第 {candidateIdx + 1} 步：{candidateLabel}
                                        {candidate.id === step.id ? '（当前步骤）' : ''}
                                      </option>
                                    )
                                  })}
                                </select>
                              </div>
                              <button
                                type="button"
                                className={styles.secondaryBtn}
                                disabled={saving || !selectedDepId}
                                data-testid={`workflow-add-dep-btn-${step.id}`}
                                onClick={() => handleAddDependency(step.id)}
                              >
                                添加前置依赖
                              </button>
                            </div>

                            <div className={styles.dagSecondaryRow}>
                              <button
                                type="button"
                                className={styles.secondaryBtn}
                                disabled={saving}
                                data-testid={`workflow-step-rework-btn-${step.id}`}
                                aria-label={`基于第 ${index + 1} 步「${stepLabelPreview}」返工`}
                                onClick={() => handleReworkStep(step.id)}
                              >
                                基于此步返工
                              </button>
                              <label
                                htmlFor={optionalToggleId}
                                className={`${styles.optionalToggleLabel} ${relation?.optional ? styles.checkboxCardChecked : ''}`}
                              >
                                <input
                                  id={optionalToggleId}
                                  type="checkbox"
                                  className={styles.nativeCheckbox}
                                  checked={Boolean(relation?.optional)}
                                  disabled={saving}
                                  data-testid={`workflow-step-optional-toggle-${step.id}`}
                                  onChange={(event) =>
                                    handleToggleStepOptional(step.id, event.target.checked)
                                  }
                                />
                                <span className={styles.checkboxLabelText}>可选步骤</span>
                              </label>
                            </div>
                          </>
                        ) : null}
                      </div>
                    ) : null}

                    {stepIssues.length > 0 && !isEditing ? (
                      <div>
                        {stepIssues.map((issue, issueIndex) => (
                          <p key={`${issue.code}-${issueIndex}`} className={styles.fieldError}>
                            {issue.message}
                          </p>
                        ))}
                      </div>
                    ) : null}

                    {isEditing ? (
                      <div id={editorId} className={styles.stepEditor}>
                        <div className={styles.editorGrid}>
                          <div className={styles.fieldGroup}>
                            <label htmlFor={actionId} className={styles.fieldLabel}>
                              步骤动作（必填）
                            </label>
                            <input
                              ref={(el) => {
                                if (el) {
                                  stepActionInputRefs.current.set(step.id, el)
                                } else {
                                  stepActionInputRefs.current.delete(step.id)
                                }
                              }}
                              id={actionId}
                              name={`step-${step.id}-action`}
                              type="text"
                              className={styles.textInput}
                              value={step.action}
                              readOnly={readOnly || saving}
                              aria-invalid={actionIssue ? 'true' : undefined}
                              aria-describedby={actionIssue ? actionErrorId : undefined}
                              onChange={(event) =>
                                handleUpdateStep(step.id, (prev) => ({
                                  ...prev,
                                  action: event.target.value,
                                }))
                              }
                            />
                            {actionIssue ? (
                              <p id={actionErrorId} className={styles.fieldError}>
                                {actionIssue.message}
                              </p>
                            ) : null}
                          </div>

                          <div className={styles.fieldGroup}>
                            <label htmlFor={stateId} className={styles.fieldLabel}>
                              步骤状态
                            </label>
                            <select
                              ref={(el) => {
                                if (el) {
                                  stepStateSelectRefs.current.set(step.id, el)
                                } else {
                                  stepStateSelectRefs.current.delete(step.id)
                                }
                              }}
                              id={stateId}
                              name={`step-${step.id}-state`}
                              className={styles.selectInput}
                              value={step.state}
                              disabled={saving}
                              aria-invalid={stateIssue ? 'true' : undefined}
                              aria-describedby={stateIssue ? stateErrorId : undefined}
                              onChange={(event) => {
                                const nextState = event.target.value as WorkflowStepState
                                handleUpdateStep(step.id, (prev) => ({
                                  ...prev,
                                  state: nextState,
                                }))
                              }}
                            >
                              {STEP_STATE_OPTIONS.map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                            </select>
                            {stateIssue ? (
                              <p id={stateErrorId} className={styles.fieldError}>
                                {stateIssue.message}
                              </p>
                            ) : null}
                          </div>
                        </div>

                        <fieldset className={styles.fieldset}>
                          <legend className={styles.legend}>
                            关联记录（可在多个步骤重复引用同一记录，不增加独立运行数）
                          </legend>
                          {draft.records.length === 0 ? (
                            <p className={styles.sectionHint}>当前工作流暂无可关联记录。</p>
                          ) : (
                            <div className={styles.checkboxGrid}>
                              {draft.records.map((record, recordIndex) => {
                                const checkboxId = `${stepIdPrefix}-${step.id}-rec-${record.code}-${recordIndex}`
                                const checked = step.records.includes(record.code)
                                return (
                                  <label
                                    key={`${record.code}::${record.version}::${recordIndex}`}
                                    htmlFor={checkboxId}
                                    className={`${styles.checkboxCard} ${checked ? styles.checkboxCardChecked : ''}`}
                                  >
                                    <input
                                      id={checkboxId}
                                      type="checkbox"
                                      className={styles.nativeCheckbox}
                                      checked={checked}
                                      disabled={saving}
                                      onChange={(event) =>
                                        handleToggleStepRecord(
                                          step.id,
                                          record.code,
                                          event.target.checked,
                                        )
                                      }
                                    />
                                    <span className={styles.checkboxLabelText}>
                                      <strong>
                                        {record.code} v{record.version}（
                                        {formatRecordKind(record.kind)}）
                                      </strong>
                                      <span>{formatOccurred(record.occurred)}</span>
                                    </span>
                                  </label>
                                )
                              })}
                            </div>
                          )}
                          {recordsIssues.map((issue, issueIndex) => (
                            <p
                              key={`${issue.code}-rec-${issueIndex}`}
                              className={styles.fieldError}
                            >
                              {issue.message}
                            </p>
                          ))}
                        </fieldset>

                        <div className={styles.editorGrid}>
                          {OPTIONAL_STEP_FIELD_META.map(({ key, label }) => {
                            const fieldId = `${stepIdPrefix}-${key}-${step.id}`
                            const fieldErrId = `${stepIdPrefix}-${key}-err-${step.id}`
                            const fieldIssue = stepIssues.find((issue) => issue.stepField === key)
                            const refKey = `${step.id}:${key}`
                            return (
                              <div key={key} className={styles.fieldGroup}>
                                <label htmlFor={fieldId} className={styles.fieldLabel}>
                                  {label}
                                </label>
                                <input
                                  ref={(el) => {
                                    if (el) {
                                      stepOptionalInputRefs.current.set(refKey, el)
                                    } else {
                                      stepOptionalInputRefs.current.delete(refKey)
                                    }
                                  }}
                                  id={fieldId}
                                  type="text"
                                  className={styles.textInput}
                                  value={step[key] ?? ''}
                                  readOnly={readOnly || saving}
                                  aria-invalid={fieldIssue ? 'true' : undefined}
                                  aria-describedby={fieldIssue ? fieldErrId : undefined}
                                  onChange={(event) =>
                                    handleUpdateStep(step.id, (prev) => ({
                                      ...prev,
                                      [key]: event.target.value,
                                    }))
                                  }
                                />
                                {fieldIssue ? (
                                  <p id={fieldErrId} className={styles.fieldError}>
                                    {fieldIssue.message}
                                  </p>
                                ) : null}
                              </div>
                            )
                          })}
                        </div>

                        {unmappedStepIssues.length > 0 ? (
                          <div>
                            {unmappedStepIssues.map((issue, issueIndex) => (
                              <p
                                key={`${issue.code}-other-${issueIndex}`}
                                className={styles.fieldError}
                              >
                                {issue.message}
                              </p>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ol>
        )}
      </div>

      <div className={styles.card}>
        <div className={styles.cardHeader}>
          <h3 className={styles.cardTitle}>
            关联记录与固定版本证据（共 {draft.records.length} 条）
          </h3>
        </div>
        <p className={styles.sectionHint}>
          以下记录为工作流锁定的固定版本快照（只读）；调整步骤顺序不会改变任何记录的真实发生时间与原始证据状态。
        </p>

        {unreferencedRecordCodes.length > 0 ? (
          <div
            className={`${styles.banner} ${styles.bannerWarning}`}
            data-testid="workflow-unreferenced-hint"
          >
            <p className={styles.bannerText}>
              {unreferencedRecordCodes.length === 1
                ? `记录 ${unreferencedRecordCodes[0]} 尚未被任何步骤引用，请先在至少一个步骤中关联它再保存或导出`
                : `记录 ${unreferencedRecordCodes.join('、')} 尚未被任何步骤引用，请先在至少一个步骤中关联它们再保存或导出`}
            </p>
          </div>
        ) : null}

        {draft.records.length === 0 ? (
          <p className={styles.emptyInline}>当前工作流未关联任何记录。</p>
        ) : (
          <ul role="list" className={styles.recordList} data-testid="workflow-records-list">
            {draft.records.map((record, recordIndex) => {
              const refCount = refCounts.get(record.code) ?? 0
              const isUnreferenced = unreferencedRecordSet.has(record.code)
              const isDuplicateCode = (recordCodeCounts.get(record.code) ?? 0) > 1
              const counted = isCountedExecution(record)
              const populatedSections = SECTION_KEYS.filter((key) => {
                const text = record.sections[key]
                return text !== undefined && text.trim().length > 0
              })

              return (
                <li
                  key={`${record.code}::${record.version}::${recordIndex}`}
                  className={`${styles.recordCard} ${isUnreferenced ? styles.recordCardUnreferenced : ''}`}
                  data-testid={`workflow-record-${record.code}`}
                >
                  <div className={styles.recordHeader}>
                    <div className={styles.recordIdentity}>
                      <h4 className={styles.recordTitle}>
                        <code className={styles.recordCodeMono}>{record.code}</code> v{record.version}
                      </h4>
                      <span className={`${styles.badge} ${styles.badgeInfo}`}>
                        {formatRecordKind(record.kind)}
                      </span>
                      <span className={`${styles.badge} ${styles.badgeMuted}`}>
                        {formatExecution(record.execution)}
                      </span>
                      <span
                        className={`${styles.badge} ${counted ? styles.badgePrimary : styles.badgeMuted}`}
                      >
                        {counted ? '计入独立运行' : '不计入独立运行'}
                      </span>
                      <span
                        className={`${styles.badge} ${refCount > 0 ? styles.badgeSuccess : styles.badgeWarning}`}
                      >
                        {refCount > 0 ? `已被 ${refCount} 个步骤引用` : '尚未被步骤引用'}
                      </span>
                      {isDuplicateCode ? (
                        <span
                          className={`${styles.badge} ${styles.badgeDanger}`}
                          data-testid={`workflow-record-duplicate-${record.code}`}
                        >
                          编号重复，禁止单条导出
                        </span>
                      ) : null}
                    </div>

                    <div className={styles.stepActions}>
                      {onOpenRecord ? (
                        <button
                          type="button"
                          className={styles.ctrlBtn}
                          aria-label={`查看记录 ${record.code}`}
                          onClick={(event) => onOpenRecord(record.code, event.currentTarget)}
                        >
                          查看记录
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        disabled={isDuplicateCode}
                        aria-label={`导出单条 Markdown（${record.code}）`}
                        onClick={(event) =>
                          handleOpenRecordPreview(record.code, event.currentTarget)
                        }
                      >
                        导出单条 Markdown
                      </button>
                    </div>
                  </div>

                  <p
                    className={styles.recordOccurred}
                    data-testid={`workflow-record-occurred-${record.code}`}
                  >
                    <strong>真实发生时间：</strong>
                    {formatOccurred(record.occurred)}
                  </p>

                  {record.body.length > 0 ? (
                    <p className={styles.recordBody}>{record.body}</p>
                  ) : null}

                  {populatedSections.length > 0 ? (
                    <div className={styles.subBlock}>
                      <h5 className={styles.subHeading}>结构化分节</h5>
                      <dl className={styles.detailList}>
                        {populatedSections.map((key) => (
                          <div key={key} className={styles.detailRow}>
                            <dt className={styles.detailTerm}>{formatSectionLabel(key)}：</dt>
                            <dd className={styles.detailDesc}>{record.sections[key]}</dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  ) : null}

                  {record.evidence.length > 0 ? (
                    <div className={styles.subBlock}>
                      <h5 className={styles.subHeading}>证据状态（{record.evidence.length}）</h5>
                      {renderEvidenceItems(record.evidence)}
                    </div>
                  ) : null}

                  {record.events.length > 0 ? (
                    <div className={styles.subBlock}>
                      <h5 className={styles.subHeading}>过程事件（{record.events.length}）</h5>
                      <ol role="list" className={styles.eventList}>
                        {record.events.map((event, eventIndex) => (
                          <li key={`${record.code}-event-${eventIndex}`} className={styles.eventItem}>
                            <div className={styles.eventHeader}>
                              <span className={`${styles.badge} ${styles.badgeInfo}`}>
                                {formatEventKind(event.kind)}
                              </span>
                              <span className={styles.recordChipDate}>
                                {formatOccurred(event.occurred)}
                              </span>
                            </div>
                            <p className={styles.eventBody}>{event.body}</p>
                            {renderEvidenceItems(event.evidence)}
                          </li>
                        ))}
                      </ol>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className={styles.gapsTodosGrid}>
        <div className={styles.card}>
          <div className={styles.cardHeader}>
            <h3 ref={gapsHeadingRef} tabIndex={-1} className={styles.cardTitle}>
              缺口与未决事项（{draft.gaps.length}）
            </h3>
          </div>

          {draft.gaps.length === 0 ? (
            <p className={styles.emptyInline}>暂无缺口或未决事项。</p>
          ) : (
            <ul role="list" className={styles.listEditor} data-testid="workflow-gaps-list">
              {draft.gaps.map((gap, index) => {
                const inputId = `${stepIdPrefix}-gap-${index}`
                const errId = `${stepIdPrefix}-gap-err-${index}`
                const issue = validationIssues.find(
                  (item) => item.field === 'gaps' && item.itemIndex === index,
                )
                return (
                  <li key={index} className={styles.listEditorItem}>
                    <div className={styles.listEditorRow}>
                      <div className={styles.listEditorInputWrap}>
                        <label htmlFor={inputId} className="eln-visually-hidden">
                          第 {index + 1} 条缺口与未决事项
                        </label>
                        <input
                          id={inputId}
                          type="text"
                          className={styles.textInput}
                          value={gap}
                          readOnly={readOnly || saving}
                          aria-invalid={issue ? 'true' : undefined}
                          aria-describedby={issue ? errId : undefined}
                          onChange={(event) => handleUpdateGap(index, event.target.value)}
                        />
                      </div>
                      {!readOnly ? (
                        <button
                          ref={(el) => {
                            if (el) {
                              gapRemoveBtnRefs.current.set(index, el)
                            } else {
                              gapRemoveBtnRefs.current.delete(index)
                            }
                          }}
                          type="button"
                          className={styles.dangerBtn}
                          disabled={saving}
                          aria-label={`移除第 ${index + 1} 条缺口与未决事项`}
                          onClick={() => handleRemoveGap(index)}
                        >
                          移除
                        </button>
                      ) : null}
                    </div>
                    {issue ? (
                      <p id={errId} className={styles.fieldError}>
                        {issue.message}
                      </p>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}

          {!readOnly ? (
            <div className={styles.fieldGroup}>
              <label htmlFor={newGapInputId} className={styles.fieldLabel}>
                新增缺口或未决事项
              </label>
              <div className={styles.addRow}>
                <div className={styles.listEditorInputWrap}>
                  <input
                    ref={newGapInputRef}
                    id={newGapInputId}
                    type="text"
                    className={styles.textInput}
                    value={newGapText}
                    readOnly={readOnly || saving}
                    aria-invalid={newGapError ? 'true' : undefined}
                    aria-describedby={newGapError ? newGapErrorId : undefined}
                    onChange={(event) => {
                      if (readOnly || saving) return
                      setNewGapText(event.target.value)
                      if (newGapError) setNewGapError(null)
                    }}
                    onKeyDown={(event) => handleNewItemKeyDown(event, handleAddGap)}
                  />
                </div>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={saving}
                  onClick={handleAddGap}
                >
                  添加缺口
                </button>
              </div>
              {newGapError ? (
                <p id={newGapErrorId} className={styles.fieldError}>
                  {newGapError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className={styles.card}>
          <div className={styles.cardHeader}>
            <h3 ref={todosHeadingRef} tabIndex={-1} className={styles.cardTitle}>
              待办与下一步（{draft.todos.length}）
            </h3>
          </div>

          {draft.todos.length === 0 ? (
            <p className={styles.emptyInline}>暂无待办或下一步计划。</p>
          ) : (
            <ul role="list" className={styles.listEditor} data-testid="workflow-todos-list">
              {draft.todos.map((todo, index) => {
                const inputId = `${stepIdPrefix}-todo-${index}`
                const errId = `${stepIdPrefix}-todo-err-${index}`
                const issue = validationIssues.find(
                  (item) => item.field === 'todos' && item.itemIndex === index,
                )
                return (
                  <li key={index} className={styles.listEditorItem}>
                    <div className={styles.listEditorRow}>
                      <div className={styles.listEditorInputWrap}>
                        <label htmlFor={inputId} className="eln-visually-hidden">
                          第 {index + 1} 条待办与下一步
                        </label>
                        <input
                          id={inputId}
                          type="text"
                          className={styles.textInput}
                          value={todo}
                          readOnly={readOnly || saving}
                          aria-invalid={issue ? 'true' : undefined}
                          aria-describedby={issue ? errId : undefined}
                          onChange={(event) => handleUpdateTodo(index, event.target.value)}
                        />
                      </div>
                      {!readOnly ? (
                        <button
                          ref={(el) => {
                            if (el) {
                              todoRemoveBtnRefs.current.set(index, el)
                            } else {
                              todoRemoveBtnRefs.current.delete(index)
                            }
                          }}
                          type="button"
                          className={styles.dangerBtn}
                          disabled={saving}
                          aria-label={`移除第 ${index + 1} 条待办与下一步`}
                          onClick={() => handleRemoveTodo(index)}
                        >
                          移除
                        </button>
                      ) : null}
                    </div>
                    {issue ? (
                      <p id={errId} className={styles.fieldError}>
                        {issue.message}
                      </p>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}

          {!readOnly ? (
            <div className={styles.fieldGroup}>
              <label htmlFor={newTodoInputId} className={styles.fieldLabel}>
                新增待办或下一步
              </label>
              <div className={styles.addRow}>
                <div className={styles.listEditorInputWrap}>
                  <input
                    ref={newTodoInputRef}
                    id={newTodoInputId}
                    type="text"
                    className={styles.textInput}
                    value={newTodoText}
                    readOnly={readOnly || saving}
                    aria-invalid={newTodoError ? 'true' : undefined}
                    aria-describedby={newTodoError ? newTodoErrorId : undefined}
                    onChange={(event) => {
                      if (readOnly || saving) return
                      setNewTodoText(event.target.value)
                      if (newTodoError) setNewTodoError(null)
                    }}
                    onKeyDown={(event) => handleNewItemKeyDown(event, handleAddTodo)}
                  />
                </div>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={saving}
                  onClick={handleAddTodo}
                >
                  添加待办
                </button>
              </div>
              {newTodoError ? (
                <p id={newTodoErrorId} className={styles.fieldError}>
                  {newTodoError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {graphRelationSaveUnsupported ? (
        <div
          id={graphSaveUnsupportedId}
          role="alert"
          className={`${styles.banner} ${styles.bannerDanger}`}
          data-testid="workflow-graph-save-unsupported"
        >
          <p className={styles.bannerTitle}>当前无法持久化步骤关系变更</p>
          <p className={styles.bannerText}>
            {onSaveWorkflow
              ? '当前仅连接旧版工作流保存回调（onSaveWorkflow），无法持久化步骤依赖、可选标记或返工关系变更；尚未落盘，请接入 onSaveWorkflowGraph 后再保存，或先还原未保存关系修改。'
              : '当前未接入工作流图保存回调（onSaveWorkflowGraph），无法持久化步骤依赖、可选标记或返工关系变更；尚未落盘，请接入 onSaveWorkflowGraph 后再保存，或先还原未保存关系修改。'}
          </p>
        </div>
      ) : null}

      <footer className={styles.footer}>
        <div className={styles.footerStatus}>
          <span
            className={`${styles.badge} ${dirty ? styles.badgeWarning : styles.badgeSuccess}`}
            data-testid="workflow-dirty-indicator"
          >
            {dirty ? '有未保存修改' : '与当前已保存版本一致'}
          </span>
          {!readOnly && !hasSaveHandler ? (
            <p className={styles.sectionHint} data-testid="workflow-save-unavailable-note">
              当前未接入保存接口，修改仅留在页面草稿中，不会写入持久化存储
            </p>
          ) : null}
        </div>

        <div className={styles.footerActions}>
          {onExtractMethod ? (
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={saving}
              data-testid="workflow-extract-method-btn"
              onClick={handleExtractMethod}
            >
              提取为方法模板
            </button>
          ) : null}

          <button
            ref={previewBtnRef}
            type="button"
            className={styles.secondaryBtn}
            onClick={(event) => handleOpenWorkflowPreview(event.currentTarget)}
          >
            预览过程 Markdown
          </button>

          {!readOnly ? (
            <>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={!dirty || saving}
                onClick={handleResetDraft}
              >
                还原未保存修改
              </button>
              <button
                ref={saveBtnRef}
                type="button"
                className={styles.primaryBtn}
                disabled={saving || offline || !hasSaveHandler || graphRelationSaveUnsupported}
                aria-describedby={graphRelationSaveUnsupported ? graphSaveUnsupportedId : undefined}
                onClick={() => {
                  void handleSaveWorkflow()
                }}
              >
                {saving ? '保存中…' : '保存工作流'}
              </button>
            </>
          ) : null}
        </div>
      </footer>

      <Dialog
        open={removeConfirm !== null}
        title="确认移除步骤"
        description="移除步骤只会调整当前工作流的过程编排，不会删除任何原始记录。"
        onClose={() => setRemoveConfirm(null)}
        initialFocusRef={cancelRemoveBtnRef}
        returnFocusTo={removeConfirm?.trigger ?? null}
        getFallbackFocusTarget={() => {
          const fallbackId = removeFallbackStepIdRef.current
          if (fallbackId) {
            const editBtn = stepButtonRefs.current.get(`edit:${fallbackId}`)
            if (editBtn && editBtn.isConnected && !editBtn.disabled) {
              return editBtn
            }
          }
          if (addStepBtnRef.current && addStepBtnRef.current.isConnected) {
            return addStepBtnRef.current
          }
          return stepsHeadingRef.current
        }}
        footer={
          removeConfirm ? (
            <div className={styles.dialogFooterActions}>
              <button
                ref={cancelRemoveBtnRef}
                type="button"
                className={styles.secondaryBtn}
                onClick={() => setRemoveConfirm(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={styles.dangerBtn}
                onClick={handleConfirmRemoveStep}
              >
                确认移除
              </button>
            </div>
          ) : undefined
        }
      >
        {removeConfirm ? (
          <div className={styles.dialogBodyStack}>
            <p className={styles.bannerText}>
              确定移除第 {removeConfirm.stepIndex + 1} 步「
              {summarizeStepAction(removeConfirm.stepAction, removeConfirm.stepIndex)}」吗？
            </p>
            {removeImpact &&
            (removeImpact.dependentSteps.length > 0 || removeImpact.reworkSteps.length > 0) ? (
              <div
                className={`${styles.banner} ${styles.bannerWarning}`}
                data-testid="remove-step-dag-impact-warning"
              >
                <p className={styles.bannerTitle}>
                  移除此步骤会影响以下关联步骤（确认移除后将自动清理失效的依赖或返工引用）：
                </p>
                <ul className={styles.issueList} data-testid="workflow-delete-impact-list">
                  {removeImpact.dependentSteps.map((dep) => (
                    <li
                      key={`dep-${dep.stepId}`}
                      data-impact-kind="dependency"
                      data-step-id={dep.stepId}
                    >
                      下游依赖步骤：第 {dep.stepIndex + 1} 步「
                      {formatStepActionFull(dep.action, dep.stepIndex)}」（将移除前置依赖）
                    </li>
                  ))}
                  {removeImpact.reworkSteps.map((rew) => (
                    <li
                      key={`rework-${rew.stepId}`}
                      data-impact-kind="rework"
                      data-step-id={rew.stepId}
                    >
                      返工关联步骤：第 {rew.stepIndex + 1} 步「
                      {formatStepActionFull(rew.action, rew.stepIndex)}」（将清除返工来源引用）
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {wouldLeaveUnreferenced.length > 0 ? (
              <div
                className={`${styles.banner} ${styles.bannerWarning}`}
                data-testid="remove-step-unreferenced-warning"
              >
                <p className={styles.bannerText}>
                  注意：移除此步骤后，记录 {wouldLeaveUnreferenced.join('、')}{' '}
                  将不再被任何步骤引用，保存或导出前需在其他步骤中重新关联。
                </p>
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={previewState !== null}
        title={
          previewState?.scope === 'record'
            ? `单条记录 Markdown 预览（${previewState.title}）`
            : '工作流过程 Markdown 预览'
        }
        description="离线生成独立文本，不依赖 AI 或网络；所有内容均以纯文本呈现。"
        onClose={handleClosePreview}
        initialFocusRef={closePreviewBtnRef}
        returnFocusTo={previewState?.trigger ?? null}
        getFallbackFocusTarget={() => previewBtnRef.current}
        footer={
          previewState ? (
            <div className={styles.dialogFooterActions}>
              <button
                ref={closePreviewBtnRef}
                type="button"
                className={styles.secondaryBtn}
                onClick={handleClosePreview}
              >
                关闭
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => {
                  void handleCopyMarkdown()
                }}
              >
                复制 Markdown
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={!onExportMarkdown || previewState.exportStatus === 'exporting'}
                onClick={() => {
                  void handleExportMarkdown()
                }}
              >
                {previewState.exportStatus === 'exporting' ? '正在导出…' : '导出 Markdown'}
              </button>
            </div>
          ) : undefined
        }
      >
        {previewState ? (
          <div className={styles.dialogBodyStack}>
            <pre
              className={styles.markdownPre}
              tabIndex={0}
              data-testid="markdown-preview-pre"
            >
              {previewState.markdown}
            </pre>
            {!onExportMarkdown ? (
              <p className={styles.sectionHint} data-testid="markdown-export-unavailable-note">
                当前未接入导出接口，可先使用「复制 Markdown」保存内容。
              </p>
            ) : null}
            {copyStatus === 'copied' ? (
              <p role="status" className={styles.copyNotice} data-testid="markdown-copy-status">
                已复制到剪贴板。
              </p>
            ) : copyStatus === 'failed' ? (
              <p
                role="status"
                className={styles.copyNoticeError}
                data-testid="markdown-copy-status"
              >
                未能自动复制到剪贴板，请手动选中上方文本复制。
              </p>
            ) : null}
            {previewState.exportStatus === 'exported' ? (
              <p
                role="status"
                className={styles.copyNotice}
                data-testid="markdown-export-status"
              >
                {previewState.scope === 'workflow'
                  ? `已导出工作流 ${previewState.title} 的独立 Markdown。`
                  : `已导出记录 ${previewState.title} 的独立 Markdown。`}
              </p>
            ) : previewState.exportStatus === 'failed' && previewState.exportError ? (
              <p
                role="alert"
                className={styles.copyNoticeError}
                data-testid="markdown-export-error"
              >
                {previewState.exportError}
              </p>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      <p
        className="eln-visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="workflow-live-status"
      >
        {announcement.text}
      </p>
    </section>
  )
}
