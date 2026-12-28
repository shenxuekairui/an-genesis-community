import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
} from 'react'
import {
  cellCoordKey,
  normalizeHeaderKey,
  planRowIntentImport,
  type ParsedTable,
  type RowKind,
  type TableFormat,
  type TableIssue,
} from '../../../../modules/ingest/index.ts'
import { Dialog } from '../../ui/index.ts'
import {
  buildBatchCommitPlan,
  buildBatchContextIdentity,
  classifyBatchCommitError,
  cloneBatchCommitPayload,
  computeBatchRowContentSignature,
  computeCommonBatchPreview,
  createNullRecord,
  deepFreezeBatchCommitPayload,
  detectTableFormat,
  doesParsedTablePreserveCommittedRows,
  evaluateRawTable,
  extractRowRawLine,
  formatRowIntentSummary,
  formatRowKindLabel,
  generateClientToken,
  isSingleRowRepairBoundaryPreserved,
  mapBatchError,
  materializeCommitPayload,
  READING_CONTINUATION_DESCRIPTION,
  readOwnString,
  replaceRowRawLineWithBounds,
  resolveCommonHeaders,
  ROW_KIND_OPTIONS,
  rowExceptionKey,
  tryAppendNewColumnsToRawText,
  tryApplyCellPatchesToRawText,
  validateAndSnapshotBatchCommitReceipt,
  type CellReplacementPatch,
  type CommittedBatchAnchor,
} from './batch-state.ts'
import { BatchPreviewTable } from './BatchPreviewTable.tsx'
import styles from './batch.module.css'
import type {
  BatchCommitPayload,
  BatchCommitReceipt,
  BatchErrorPresentation,
  BatchUndoPayload,
  BatchViewProps,
} from './types.ts'

type ActionErrorState = BatchErrorPresentation & {
  readonly title?: string | undefined
}

type PendingCommitOp = {
  readonly fingerprint: string
  readonly batchId: string
  readonly clientOperationId: string
}

type UncertainPendingCommit = {
  readonly fingerprint: string
  readonly frozenPayload: BatchCommitPayload
  readonly expectedInvalidRows: readonly number[]
  readonly commitFormat: TableFormat
  readonly commitHeaders: readonly string[]
  readonly submittedRowSnapshots: ReadonlyMap<number, readonly string[]>
}

type PendingUndoOp = {
  readonly key: string
  readonly clientOperationId: string
}

type UndoNotice = {
  readonly batchCommitId: string
  readonly restoredCount: number
}

type UnverifiedAbandonNotice = {
  readonly clientOperationId: string
  readonly selectedRowNumbers: readonly number[]
}

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) {
      return false
    }
  }
  return true
}

function isParsedRowUnchanged(
  prevParsed: ParsedTable,
  nextParsed: ParsedTable,
  nextValidInputMatch: boolean,
  rowNumber: number,
): boolean {
  if (
    !nextValidInputMatch ||
    prevParsed.columns.length === 0 ||
    prevParsed.columns.length !== nextParsed.columns.length
  ) {
    return false
  }
  for (let colIdx = 0; colIdx < prevParsed.columns.length; colIdx += 1) {
    if (prevParsed.columns[colIdx]?.text !== nextParsed.columns[colIdx]?.text) {
      return false
    }
  }
  const prevRow = prevParsed.rows[rowNumber - 2]
  const nextRow = nextParsed.rows[rowNumber - 2]
  if (
    prevRow === undefined ||
    nextRow === undefined ||
    prevRow.length !== prevParsed.columns.length ||
    nextRow.length !== nextParsed.columns.length
  ) {
    return false
  }
  for (let colIdx = 0; colIdx < prevRow.length; colIdx += 1) {
    if (prevRow[colIdx]?.text !== nextRow[colIdx]?.text) {
      return false
    }
  }
  return true
}

function createInitialSelectedRows(rawText: string, format: TableFormat, rowKind: RowKind): Set<number> {
  const { parsed, validInputMatch } = evaluateRawTable(rawText, format)
  if (!validInputMatch) {
    return new Set<number>()
  }
  const plan = planRowIntentImport(parsed, rowKind)
  return new Set<number>(plan.validRowNumbers)
}

export function BatchView({
  contextKey,
  initialText = '',
  initialFormat = 'tsv',
  initialRowKind,
  commonHeaders: explicitCommonHeaders,
  templateHint,
  readOnly = false,
  offline = false,
  plannedToExecutionMode = false,
  readingContinuation = false,
  onCommitBatch,
  onUndoBatch,
  onDraftChange,
}: BatchViewProps) {
  const defaultRowKind: RowKind = initialRowKind ?? templateHint?.defaultRowKind ?? 'run'
  const contextIdentity = buildBatchContextIdentity(contextKey)

  const [trackedIdentity, setTrackedIdentity] = useState<string>(contextIdentity)
  const [contextEpoch, setContextEpoch] = useState<number>(1)

  const [rawText, setRawText] = useState<string>(initialText)
  const [format, setFormat] = useState<TableFormat>(initialFormat)
  const [formatLocked, setFormatLocked] = useState<boolean>(false)
  const [rowKind, setRowKind] = useState<RowKind>(defaultRowKind)

  const [selectedRowNumbers, setSelectedRowNumbers] = useState<ReadonlySet<number>>(() =>
    createInitialSelectedRows(initialText, initialFormat, defaultRowKind),
  )
  const [committedRowNumbers, setCommittedRowNumbers] = useState<ReadonlySet<number>>(
    () => new Set<number>(),
  )
  const [exceptions, setExceptions] = useState<ReadonlySet<string>>(() => new Set<string>())
  const [explicitClears, setExplicitClears] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )
  const [confirmedExecRows, setConfirmedExecRows] = useState<ReadonlyMap<number, string>>(
    () => new Map<number, string>(),
  )

  const [commonValues, setCommonValues] = useState<Readonly<Record<string, string>>>(() =>
    createNullRecord<string>(),
  )
  const [commonClearHeaders, setCommonClearHeaders] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )
  const [overrideExceptions, setOverrideExceptions] = useState<boolean>(false)

  const [repairingRow, setRepairingRow] = useState<number | null>(null)
  const [repairDraftLine, setRepairDraftLine] = useState<string>('')
  const [repairError, setRepairError] = useState<string | null>(null)

  const [commitReceipts, setCommitReceipts] = useState<readonly BatchCommitReceipt[]>([])
  const [committedAnchor, setCommittedAnchor] = useState<CommittedBatchAnchor | null>(null)
  const [requiresNewBatchConfirm, setRequiresNewBatchConfirm] = useState<boolean>(false)
  const [uncertainPendingCommit, setUncertainPendingCommit] =
    useState<UncertainPendingCommit | null>(null)
  const [abandonDialogOpen, setAbandonDialogOpen] = useState<boolean>(false)
  const [abandonAckChecked, setAbandonAckChecked] = useState<boolean>(false)
  const [unverifiedAbandonNotice, setUnverifiedAbandonNotice] =
    useState<UnverifiedAbandonNotice | null>(null)
  const [lastUndoNotice, setLastUndoNotice] = useState<UndoNotice | null>(null)
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false)
  const [isUndoing, setIsUndoing] = useState<boolean>(false)
  const [actionError, setActionError] = useState<ActionErrorState | null>(null)
  const [undoError, setUndoError] = useState<BatchErrorPresentation | null>(null)
  const [undoDialogOpen, setUndoDialogOpen] = useState<boolean>(false)
  const [undoReason, setUndoReason] = useState<string>('')
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>('')

  const mountedRef = useRef<boolean>(true)
  const epochRef = useRef<number>(contextEpoch)
  const lastCommittedEpochRef = useRef<number>(contextEpoch)
  const readOnlyRef = useRef<boolean>(readOnly)
  const offlineRef = useRef<boolean>(offline)
  const inFlightRef = useRef<{ active: 'idle' | 'commit' | 'undo'; epoch: number }>({
    active: 'idle',
    epoch: contextEpoch,
  })
  const pendingCommitOpRef = useRef<PendingCommitOp | null>(null)
  const uncertainPendingCommitRef = useRef<UncertainPendingCommit | null>(null)
  const inFlightCommitSnapshotRef = useRef<UncertainPendingCommit | null>(null)
  const promotedUncertainOnHideRef = useRef<boolean>(false)
  const pendingUndoOpRef = useRef<PendingUndoOp | null>(null)

  useLayoutEffect(() => {
    readOnlyRef.current = readOnly
    offlineRef.current = offline
  }, [readOnly, offline])

  const undoBtnRef = useRef<HTMLButtonElement>(null)
  const undoReasonInputRef = useRef<HTMLInputElement>(null)
  const discardUncertainBtnRef = useRef<HTMLButtonElement>(null)
  const abandonCancelBtnRef = useRef<HTMLButtonElement>(null)
  const pasteInputRef = useRef<HTMLTextAreaElement>(null)

  const idPrefix = useId()
  const pasteInputId = useId()
  const formatSelectId = useId()
  const commonHeadingId = useId()
  const tableHeadingId = useId()
  const undoReasonId = useId()
  const rowKindGroupName = useId()

  // Synchronous render-phase state reset on contextKey change; all mutable refs are updated
  // strictly inside useLayoutEffect on commit so aborted/suspended transitions never poison live refs.
  if (trackedIdentity !== contextIdentity) {
    const nextEpoch = contextEpoch + 1
    const nextKind: RowKind = initialRowKind ?? templateHint?.defaultRowKind ?? 'run'
    setTrackedIdentity(contextIdentity)
    setContextEpoch(nextEpoch)
    setRawText(initialText)
    setFormat(initialFormat)
    setFormatLocked(false)
    setRowKind(nextKind)
    setSelectedRowNumbers(createInitialSelectedRows(initialText, initialFormat, nextKind))
    setCommittedRowNumbers(new Set<number>())
    setExceptions(new Set<string>())
    setExplicitClears(new Set<string>())
    setConfirmedExecRows(new Map<number, string>())
    setCommonValues(createNullRecord<string>())
    setCommonClearHeaders(new Set<string>())
    setOverrideExceptions(false)
    setRepairingRow(null)
    setRepairDraftLine('')
    setRepairError(null)
    setCommitReceipts([])
    setCommittedAnchor(null)
    setRequiresNewBatchConfirm(false)
    setUncertainPendingCommit(null)
    setAbandonDialogOpen(false)
    setAbandonAckChecked(false)
    setUnverifiedAbandonNotice(null)
    setLastUndoNotice(null)
    setIsSubmitting(false)
    setIsUndoing(false)
    setActionError(null)
    setUndoError(null)
    setUndoDialogOpen(false)
    setUndoReason('')
    setLiveAnnouncement('已切换批量导入上下文，草稿已重置。')
  }

  useLayoutEffect(() => {
    if (lastCommittedEpochRef.current === contextEpoch) {
      return
    }
    lastCommittedEpochRef.current = contextEpoch
    epochRef.current += 1
    inFlightRef.current = { active: 'idle', epoch: epochRef.current }
    pendingCommitOpRef.current = null
    uncertainPendingCommitRef.current = null
    inFlightCommitSnapshotRef.current = null
    promotedUncertainOnHideRef.current = false
    pendingUndoOpRef.current = null
  }, [contextEpoch])

  useEffect(() => {
    mountedRef.current = true
    if (inFlightRef.current.active === 'idle') {
      setIsSubmitting(false)
      setIsUndoing(false)
      if (promotedUncertainOnHideRef.current && uncertainPendingCommitRef.current !== null) {
        const preservedUncertain = uncertainPendingCommitRef.current
        promotedUncertainOnHideRef.current = false
        setUncertainPendingCommit(preservedUncertain)
        setActionError(mapBatchError({ code: 'NETWORK_INTERRUPTED' }))
        setLiveAnnouncement(
          `批量提交在界面切换或挂起期间落盘结果未确认（操作标识 ${preservedUncertain.frozenPayload.clientOperationId}），原不可变请求与操作标识已锁定保留；仅原样重试可核实落盘结果。`,
        )
      }
    }
    return () => {
      mountedRef.current = false
      if (
        inFlightRef.current.active === 'commit' &&
        inFlightCommitSnapshotRef.current !== null
      ) {
        const interruptedCommit = inFlightCommitSnapshotRef.current
        uncertainPendingCommitRef.current = interruptedCommit
        pendingCommitOpRef.current = {
          fingerprint: interruptedCommit.fingerprint,
          batchId: interruptedCommit.frozenPayload.batchId,
          clientOperationId: interruptedCommit.frozenPayload.clientOperationId,
        }
        inFlightCommitSnapshotRef.current = null
        promotedUncertainOnHideRef.current = true
      }
      epochRef.current += 1
      inFlightRef.current = { active: 'idle', epoch: epochRef.current }
    }
  }, [])

  const evaluated = useMemo(() => evaluateRawTable(rawText, format), [rawText, format])
  const { parsed, validInputMatch } = evaluated

  const plan = useMemo(
    () =>
      planRowIntentImport(parsed, rowKind, {
        selectedRowNumbers,
        explicitClears,
      }),
    [parsed, rowKind, selectedRowNumbers, explicitClears],
  )

  const normalizedColumnHeaders = useMemo(
    () => parsed.columns.map((col) => normalizeHeaderKey(col.text)),
    [parsed.columns],
  )

  const commonHeaders = useMemo(
    () =>
      resolveCommonHeaders(
        parsed,
        explicitCommonHeaders,
        templateHint?.suggestedCommonHeaders,
      ),
    [parsed, explicitCommonHeaders, templateHint?.suggestedCommonHeaders],
  )

  const commonPreview = useMemo(
    () =>
      computeCommonBatchPreview(
        parsed,
        plan,
        committedRowNumbers,
        exceptions,
        explicitClears,
        commonHeaders,
        commonValues,
        commonClearHeaders,
        overrideExceptions,
      ),
    [
      parsed,
      plan,
      committedRowNumbers,
      exceptions,
      explicitClears,
      commonHeaders,
      commonValues,
      commonClearHeaders,
      overrideExceptions,
    ],
  )

  const activeConfirmedExecRows = useMemo<ReadonlySet<number>>(() => {
    if (!plannedToExecutionMode || confirmedExecRows.size === 0) {
      return new Set<number>()
    }
    const active = new Set<number>()
    for (const [rowNumber, confirmedSig] of confirmedExecRows) {
      if (committedRowNumbers.has(rowNumber)) {
        continue
      }
      const currentSig = computeBatchRowContentSignature(parsed, rowNumber, explicitClears)
      if (currentSig !== null && currentSig === confirmedSig) {
        active.add(rowNumber)
      }
    }
    return active
  }, [plannedToExecutionMode, confirmedExecRows, committedRowNumbers, parsed, explicitClears])

  const canContinueReadingRun =
    readingContinuation === true &&
    !requiresNewBatchConfirm &&
    committedAnchor !== null &&
    committedRowNumbers.size > 0 &&
    commitReceipts.length > 0 &&
    commitReceipts.every((receipt) => receipt.rowKind === 'reading') &&
    commitReceipts.some((receipt) => receipt.expectedCounts.addedRuns > 0)
  const isReadingContinuationActive = canContinueReadingRun && rowKind === 'reading'

  // Bind execution confirmation strictly to (plannedToExecutionMode, rowKind, latest server-verified origin run receipt).
  // Any action/scope change (switching rowKind, toggling readingContinuation, or undoing the latest origin run)
  // clears prior per-row execution confirmations so new actions require explicit re-confirmation.
  let readingRunOriginReceipt: BatchCommitReceipt | null = null
  if (isReadingContinuationActive) {
    for (let idx = commitReceipts.length - 1; idx >= 0; idx -= 1) {
      const candidateReceipt = commitReceipts[idx]
      if (candidateReceipt !== undefined && candidateReceipt.expectedCounts.addedRuns > 0) {
        readingRunOriginReceipt = candidateReceipt
        break
      }
    }
  }
  const executionScope = JSON.stringify([
    plannedToExecutionMode,
    rowKind,
    readingRunOriginReceipt !== null
      ? [readingRunOriginReceipt.batchCommitId, readingRunOriginReceipt.revisionId]
      : null,
  ])
  const [previousExecutionScope, setPreviousExecutionScope] = useState<string>(executionScope)
  if (previousExecutionScope !== executionScope) {
    setPreviousExecutionScope(executionScope)
    setConfirmedExecRows(new Map<number, string>())
  }

  const commitPlan = useMemo(
    () =>
      buildBatchCommitPlan(
        parsed,
        rowKind,
        selectedRowNumbers,
        committedRowNumbers,
        exceptions,
        explicitClears,
        plannedToExecutionMode,
        activeConfirmedExecRows,
        plan,
        isReadingContinuationActive,
      ),
    [
      parsed,
      rowKind,
      selectedRowNumbers,
      committedRowNumbers,
      exceptions,
      explicitClears,
      plannedToExecutionMode,
      activeConfirmedExecRows,
      plan,
      isReadingContinuationActive,
    ],
  )

  const currentMatchesUncertain = useMemo(() => {
    if (uncertainPendingCommit === null) {
      return false
    }
    return (
      commitPlan.fingerprint === uncertainPendingCommit.fingerprint &&
      format === uncertainPendingCommit.commitFormat &&
      sameNumberArray(
        commitPlan.submittablePlan.invalidRowNumbers,
        uncertainPendingCommit.expectedInvalidRows,
      )
    )
  }, [uncertainPendingCommit, commitPlan, format])

  const hasUncertainDivergence = uncertainPendingCommit !== null && !currentMatchesUncertain

  const tableWarnings = useMemo<readonly TableIssue[]>(
    () => parsed.issues.filter((issue) => issue.severity === 'warning'),
    [parsed.issues],
  )

  const tableBlockingErrors = useMemo<readonly TableIssue[]>(() => {
    const errors = [...plan.tableErrors]
    if (!validInputMatch) {
      errors.unshift({
        row: 1,
        column: 1,
        code: 'invalid-text',
        severity: 'error',
        message: '表格解析结果未通过输入一致性校验，原始文本已完整保留。',
      })
    }
    return errors
  }, [plan.tableErrors, validInputMatch])

  const uncommittedValidCount = useMemo(
    () =>
      plan.rows.filter((row) => row.valid && !committedRowNumbers.has(row.rowNumber)).length,
    [plan.rows, committedRowNumbers],
  )

  const missingExecConfirmCount = useMemo(() => {
    if (!plannedToExecutionMode) {
      return 0
    }
    let missing = 0
    for (const rowNumber of commitPlan.submittableRowNumbers) {
      if (!activeConfirmedExecRows.has(rowNumber)) {
        missing += 1
      }
    }
    return missing
  }, [plannedToExecutionMode, commitPlan.submittableRowNumbers, activeConfirmedExecRows])

  const latestReceipt =
    commitReceipts.length > 0 ? (commitReceipts[commitReceipts.length - 1] ?? null) : null

  const hasCommonPendingEdits = useMemo(() => {
    if (commonClearHeaders.size > 0) {
      return true
    }
    for (const header of commonHeaders) {
      const value = readOwnString(commonValues, header)
      if (value.trim() !== '') {
        return true
      }
    }
    return false
  }, [commonClearHeaders, commonHeaders, commonValues])

  // Notify optional draft observer (never fires stale Space A draft into Space B)
  useEffect(() => {
    if (!onDraftChange || trackedIdentity !== contextIdentity) return
    onDraftChange({
      rawText,
      format,
      rowKind,
      parsed,
      validInputMatch,
      selectedRowNumbers: Array.from(selectedRowNumbers).sort((a, b) => a - b),
      committedRowNumbers: Array.from(committedRowNumbers).sort((a, b) => a - b),
    })
  }, [
    onDraftChange,
    trackedIdentity,
    contextIdentity,
    rawText,
    format,
    rowKind,
    parsed,
    validInputMatch,
    selectedRowNumbers,
    committedRowNumbers,
  ])

  const interaction = {
    rawText,
    parsed,
    validInputMatch,
    format,
    rowKind,
    selectedRowNumbers,
    committedRowNumbers,
    committedAnchor,
    explicitClears,
    confirmedExecRows,
    repairingRow,
    repairDraftLine,
    requiresNewBatchConfirm,
    isSubmitting,
    isUndoing,
  }
  const tableInteractionRef = useRef(interaction)
  useLayoutEffect(() => {
    tableInteractionRef.current = interaction
  })

  const isInFlightNow = useCallback(
    () => inFlightRef.current.active !== 'idle' && inFlightRef.current.epoch === epochRef.current,
    [],
  )

  const hasActiveCommittedBatch = committedRowNumbers.size > 0 || commitReceipts.length > 0

  const applyNewRawTableInput = useCallback(
    (nextText: string, nextFormat: TableFormat, announcement?: string) => {
      const nextEval = evaluateRawTable(nextText, nextFormat)
      const nextPlan = planRowIntentImport(nextEval.parsed, rowKind)
      if (uncertainPendingCommitRef.current === null) {
        pendingCommitOpRef.current = null
      }
      pendingUndoOpRef.current = null
      setRawText(nextText)
      setFormat(nextFormat)
      setSelectedRowNumbers(
        nextEval.validInputMatch ? new Set<number>(nextPlan.validRowNumbers) : new Set<number>(),
      )
      setCommittedRowNumbers(new Set<number>())
      setCommittedAnchor(null)
      setRequiresNewBatchConfirm(false)
      setExceptions(new Set<string>())
      setExplicitClears(new Set<string>())
      setConfirmedExecRows(new Map<number, string>())
      setRepairingRow(null)
      setRepairDraftLine('')
      setRepairError(null)
      setCommitReceipts([])
      setLastUndoNotice(null)
      setUndoDialogOpen(false)
      setUndoReason('')
      setActionError(null)
      setUndoError(null)
      if (announcement !== undefined) {
        setLiveAnnouncement(announcement)
      }
    },
    [rowKind],
  )

  const handleStartNewBatch = () => {
    if (
      readOnlyRef.current ||
      isSubmitting ||
      isUndoing ||
      isInFlightNow() ||
      uncertainPendingCommitRef.current !== null
    ) {
      return
    }
    pendingCommitOpRef.current = null
    pendingUndoOpRef.current = null
    setCommittedRowNumbers(new Set<number>())
    setCommittedAnchor(null)
    setCommitReceipts([])
    setLastUndoNotice(null)
    setRequiresNewBatchConfirm(false)
    setSelectedRowNumbers(
      validInputMatch ? new Set<number>(plan.validRowNumbers) : new Set<number>(),
    )
    setExceptions(new Set<string>())
    setExplicitClears(new Set<string>())
    setConfirmedExecRows(new Map<number, string>())
    setRepairingRow(null)
    setRepairDraftLine('')
    setRepairError(null)
    setUndoDialogOpen(false)
    setUndoReason('')
    setAbandonDialogOpen(false)
    setAbandonAckChecked(false)
    setUnverifiedAbandonNotice(null)
    setUndoError(null)
    setActionError(null)
    setLiveAnnouncement('已另开新批次，当前表格的有效行已就绪，可重新选择并提交。')
  }

  const applyCommittedAwareRawUpdate = (
    nextText: string,
    fallbackFormat: TableFormat,
    explicitFormatChange: boolean,
    announcement?: string,
  ) => {
    if (!hasActiveCommittedBatch) {
      applyNewRawTableInput(nextText, fallbackFormat, announcement)
      return
    }

    const canCheckAnchorFormat =
      committedAnchor !== null &&
      (explicitFormatChange
        ? fallbackFormat === committedAnchor.format
        : !formatLocked || format === committedAnchor.format)

    const evalInAnchorFormat =
      canCheckAnchorFormat && committedAnchor !== null
        ? evaluateRawTable(nextText, committedAnchor.format)
        : null

    if (
      evalInAnchorFormat !== null &&
      committedAnchor !== null &&
      doesParsedTablePreserveCommittedRows(
        evalInAnchorFormat.parsed,
        evalInAnchorFormat.validInputMatch,
        committedAnchor,
      )
    ) {
      const nextPlan = planRowIntentImport(evalInAnchorFormat.parsed, rowKind)
      const prevValidSet = new Set<number>(plan.validRowNumbers)
      const nextValidSet = new Set<number>(nextPlan.validRowNumbers)
      const nextSelected = new Set<number>()
      const unchangedRowSet = new Set<number>()

      for (const rowNum of nextValidSet) {
        if (committedRowNumbers.has(rowNum)) {
          continue
        }
        if (
          !requiresNewBatchConfirm &&
          isParsedRowUnchanged(
            parsed,
            evalInAnchorFormat.parsed,
            evalInAnchorFormat.validInputMatch,
            rowNum,
          )
        ) {
          unchangedRowSet.add(rowNum)
        }
        if (
          requiresNewBatchConfirm ||
          selectedRowNumbers.has(rowNum) ||
          !prevValidSet.has(rowNum)
        ) {
          nextSelected.add(rowNum)
        }
      }

      const nextExceptions = new Set<string>()
      for (const key of exceptions) {
        const sep = key.indexOf(':')
        if (sep <= 0) continue
        const rowNum = Number(key.slice(0, sep))
        if (
          nextValidSet.has(rowNum) &&
          !committedRowNumbers.has(rowNum) &&
          unchangedRowSet.has(rowNum)
        ) {
          nextExceptions.add(key)
        }
      }

      const nextExplicitClears = new Set<string>()
      for (const key of explicitClears) {
        const sep = key.indexOf(':')
        if (sep <= 0) continue
        const rowNum = Number(key.slice(0, sep))
        const colNum = Number(key.slice(sep + 1))
        if (
          !nextValidSet.has(rowNum) ||
          committedRowNumbers.has(rowNum) ||
          !unchangedRowSet.has(rowNum)
        ) {
          continue
        }
        const cell = evalInAnchorFormat.parsed.rows[rowNum - 2]?.[colNum - 1]
        if (cell !== undefined && cell.blank) {
          nextExplicitClears.add(key)
        }
      }

      const nextConfirmedExecRows = new Map<number, string>()
      if (!requiresNewBatchConfirm) {
        for (const [rowNum, sig] of confirmedExecRows) {
          if (
            !nextValidSet.has(rowNum) ||
            committedRowNumbers.has(rowNum) ||
            !unchangedRowSet.has(rowNum)
          ) {
            continue
          }
          const nextSig = computeBatchRowContentSignature(
            evalInAnchorFormat.parsed,
            rowNum,
            nextExplicitClears,
          )
          if (nextSig !== null && nextSig === sig) {
            nextConfirmedExecRows.set(rowNum, sig)
          }
        }
      }

      if (uncertainPendingCommitRef.current === null) {
        pendingCommitOpRef.current = null
      }
      setRequiresNewBatchConfirm(false)
      setFormat(committedAnchor.format)
      setRawText(nextText)
      setSelectedRowNumbers(nextSelected)
      setExceptions(nextExceptions)
      setExplicitClears(nextExplicitClears)
      setConfirmedExecRows(nextConfirmedExecRows)
      if (
        repairingRow !== null &&
        (nextValidSet.has(repairingRow) ||
          evalInAnchorFormat.parsed.rows[repairingRow - 2] === undefined)
      ) {
        setRepairingRow(null)
        setRepairDraftLine('')
        setRepairError(null)
      }
      setActionError(null)
      setLiveAnnouncement(
        announcement ?? '已保留已提交批次与整体撤销状态，并同步更新未提交行预览。',
      )
      return
    }

    // Committed rows were altered/removed, format switched away, or a different table was pasted:
    // keep commitReceipts, committedAnchor, committedRowNumbers, and whole-batch undo intact,
    // prune row metadata for changed rows, and guard commit until restored, undone, or starting new batch.
    const nextFallbackEval = evaluateRawTable(nextText, fallbackFormat)
    const prunedExceptions = new Set<string>()
    for (const key of exceptions) {
      const sep = key.indexOf(':')
      if (sep <= 0) continue
      const rowNum = Number(key.slice(0, sep))
      if (
        !committedRowNumbers.has(rowNum) &&
        isParsedRowUnchanged(parsed, nextFallbackEval.parsed, nextFallbackEval.validInputMatch, rowNum)
      ) {
        prunedExceptions.add(key)
      }
    }
    const prunedExplicitClears = new Set<string>()
    for (const key of explicitClears) {
      const sep = key.indexOf(':')
      if (sep <= 0) continue
      const rowNum = Number(key.slice(0, sep))
      if (
        !committedRowNumbers.has(rowNum) &&
        isParsedRowUnchanged(parsed, nextFallbackEval.parsed, nextFallbackEval.validInputMatch, rowNum)
      ) {
        prunedExplicitClears.add(key)
      }
    }

    if (uncertainPendingCommitRef.current === null) {
      pendingCommitOpRef.current = null
    }
    setRawText(nextText)
    setFormat(fallbackFormat)
    setRequiresNewBatchConfirm(true)
    setExceptions(prunedExceptions)
    setExplicitClears(prunedExplicitClears)
    setConfirmedExecRows(new Map<number, string>())
    setRepairingRow(null)
    setRepairDraftLine('')
    setRepairError(null)
    setActionError(null)
    setLiveAnnouncement(
      '已提交批次中的行已被修改或替换为新表格：原回执与整体撤销已保留；请恢复已提交行、点击「整体撤销」或点击「另开新批次」后再提交。',
    )
  }

  const handleRawTextChange = (nextText: string) => {
    if (readOnlyRef.current || isSubmitting || isUndoing || isInFlightNow()) return
    const nextFormat =
      !formatLocked && (nextText.includes('\n') || nextText.includes('\r'))
        ? detectTableFormat(nextText, format)
        : format
    applyCommittedAwareRawUpdate(nextText, nextFormat, false)
  }

  const handleRawPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (readOnlyRef.current || isSubmitting || isUndoing || isInFlightNow()) return
    const pasted = event.clipboardData?.getData('text/plain')
    if (typeof pasted !== 'string' || pasted.length === 0) {
      return
    }
    event.preventDefault()
    const target = event.currentTarget
    const start =
      typeof target.selectionStart === 'number' ? target.selectionStart : rawText.length
    const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : rawText.length
    const nextText = rawText.slice(0, start) + pasted + rawText.slice(end)
    const nextFormat = formatLocked ? format : detectTableFormat(nextText, format)
    const formatLabel =
      nextFormat === 'markdown' ? 'Markdown 表格' : nextFormat === 'csv' ? 'CSV' : 'TSV'
    applyCommittedAwareRawUpdate(
      nextText,
      nextFormat,
      false,
      `已粘贴表格内容并按 ${formatLabel} 解析，原始输入已完整保留。`,
    )
  }

  const handleFormatChange = (nextFormat: TableFormat) => {
    if (readOnlyRef.current || isSubmitting || isUndoing || isInFlightNow()) return
    setFormatLocked(true)
    applyCommittedAwareRawUpdate(
      rawText,
      nextFormat,
      true,
      `已切换解析格式为 ${nextFormat.toUpperCase()}，原始文本保持不变。`,
    )
  }

  const handleRowKindChange = (nextKind: RowKind) => {
    if (readOnlyRef.current || isSubmitting || isUndoing || isInFlightNow()) return
    setRowKind(nextKind)
    setActionError(null)
    setLiveAnnouncement(`行语义已切换为「${formatRowKindLabel(nextKind)}」。`)
  }

  const handleRowSelectionToggle = useCallback(
    (rowNumber: number, valid: boolean) => {
      const s = tableInteractionRef.current
      if (
        readOnlyRef.current ||
        s.isSubmitting ||
        s.isUndoing ||
        isInFlightNow() ||
        s.requiresNewBatchConfirm ||
        !valid ||
        s.committedRowNumbers.has(rowNumber)
      ) {
        return
      }
      setSelectedRowNumbers((prev) => {
        const next = new Set(prev)
        if (next.has(rowNumber)) {
          next.delete(rowNumber)
        } else {
          next.add(rowNumber)
        }
        return next
      })
      setActionError(null)
    },
    [isInFlightNow],
  )

  const handleExecutionConfirmToggle = useCallback(
    (rowNumber: number) => {
      const s = tableInteractionRef.current
      if (
        readOnlyRef.current ||
        s.isSubmitting ||
        s.isUndoing ||
        isInFlightNow() ||
        s.requiresNewBatchConfirm ||
        s.committedRowNumbers.has(rowNumber)
      ) {
        return
      }
      const currentSig = computeBatchRowContentSignature(s.parsed, rowNumber, s.explicitClears)
      setConfirmedExecRows((prev) => {
        const next = new Map(prev)
        if (currentSig !== null && prev.get(rowNumber) === currentSig) {
          next.delete(rowNumber)
        } else if (currentSig !== null) {
          next.set(rowNumber, currentSig)
        } else {
          next.delete(rowNumber)
        }
        return next
      })
      setActionError(null)
    },
    [isInFlightNow],
  )

  const handleCellEdit = useCallback(
    (rowNumber: number, column: number, header: string, nextValue: string) => {
      const s = tableInteractionRef.current
      if (
        readOnlyRef.current ||
        s.isSubmitting ||
        s.isUndoing ||
        isInFlightNow() ||
        s.requiresNewBatchConfirm ||
        s.committedRowNumbers.has(rowNumber)
      ) {
        return
      }
      const patchResult = tryApplyCellPatchesToRawText(s.rawText, s.parsed, s.format, [
        { rowNumber, column, nextValue },
      ])
      if (!patchResult.ok) {
        setActionError({
          code: 'INVALID_INPUT',
          message: patchResult.message,
          retryable: false,
          title: '编辑未应用（原始文本已保留）',
        })
        setLiveAnnouncement(patchResult.message)
        return
      }
      setRawText(patchResult.rawText)
      setExceptions((prev) => {
        const next = new Set(prev)
        if (header !== '') {
          next.add(rowExceptionKey(rowNumber, header))
        }
        return next
      })
      if (nextValue.trim() !== '') {
        setExplicitClears((prev) => {
          const key = cellCoordKey(rowNumber, column)
          if (!prev.has(key)) return prev
          const next = new Set(prev)
          next.delete(key)
          return next
        })
      }
      setConfirmedExecRows((prev) => {
        if (!prev.has(rowNumber)) return prev
        const next = new Map(prev)
        next.delete(rowNumber)
        return next
      })
      setActionError(null)
    },
    [isInFlightNow],
  )

  const handleCellPaste = useCallback(
    (event: ClipboardEvent<HTMLInputElement>) => {
      const s = tableInteractionRef.current
      if (
        readOnlyRef.current ||
        s.isSubmitting ||
        s.isUndoing ||
        isInFlightNow() ||
        s.requiresNewBatchConfirm
      ) {
        return
      }
      if (s.format !== 'markdown') {
        return
      }
      const pasted = event.clipboardData?.getData('text/plain')
      if (typeof pasted === 'string' && /[\r\n]/.test(pasted)) {
        event.preventDefault()
        const message = 'Markdown 表格单元格不支持换行符，无法无损表达，原始文本已完整保留。'
        setActionError({
          code: 'INVALID_INPUT',
          message,
          retryable: false,
          title: '编辑未应用（原始文本已保留）',
        })
        setLiveAnnouncement(message)
      }
    },
    [isInFlightNow],
  )

  const handleCellClearToggle = useCallback(
    (rowNumber: number, column: number, header: string) => {
      const s = tableInteractionRef.current
      if (
        readOnlyRef.current ||
        s.isSubmitting ||
        s.isUndoing ||
        isInFlightNow() ||
        s.requiresNewBatchConfirm ||
        s.committedRowNumbers.has(rowNumber)
      ) {
        return
      }
      const key = cellCoordKey(rowNumber, column)
      const currentlyCleared = s.explicitClears.has(key)

      if (!currentlyCleared) {
        const patchResult = tryApplyCellPatchesToRawText(s.rawText, s.parsed, s.format, [
          { rowNumber, column, nextValue: '' },
        ])
        if (!patchResult.ok) {
          setActionError({
            code: 'INVALID_INPUT',
            message: patchResult.message,
            retryable: false,
            title: '编辑未应用（原始文本已保留）',
          })
          setLiveAnnouncement(patchResult.message)
          return
        }
        setRawText(patchResult.rawText)
        setExplicitClears((prev) => {
          const next = new Set(prev)
          next.add(key)
          return next
        })
        if (header !== '') {
          setExceptions((prev) => {
            const next = new Set(prev)
            next.add(rowExceptionKey(rowNumber, header))
            return next
          })
        }
        setLiveAnnouncement(`第 ${rowNumber} 行第 ${column} 列已标记为显式清空。`)
      } else {
        setExplicitClears((prev) => {
          const next = new Set(prev)
          next.delete(key)
          return next
        })
        setLiveAnnouncement(`已取消第 ${rowNumber} 行第 ${column} 列的显式清空标记。`)
      }
      setConfirmedExecRows((prev) => {
        if (!prev.has(rowNumber)) return prev
        const next = new Map(prev)
        next.delete(rowNumber)
        return next
      })
      setActionError(null)
    },
    [isInFlightNow],
  )

  const handleApplyCommonValues = () => {
    if (
      readOnlyRef.current ||
      isSubmitting ||
      isUndoing ||
      isInFlightNow() ||
      requiresNewBatchConfirm ||
      plan.blockedByTableErrors ||
      !validInputMatch ||
      !hasCommonPendingEdits
    ) {
      return
    }

    const colNumberByHeader = new Map<string, number>()
    for (let idx = 0; idx < normalizedColumnHeaders.length; idx += 1) {
      const header = normalizedColumnHeaders[idx]
      if (header !== undefined && header !== '' && !colNumberByHeader.has(header)) {
        colNumberByHeader.set(header, idx + 1)
      }
    }

    const patches: CellReplacementPatch[] = []
    const newHeaderSet = new Set<string>()
    const newHeadersOrdered: string[] = []
    const newColumnValuesByRow = new Map<number, Record<string, string>>()
    const nextExplicitClears = new Set<string>(explicitClears)
    const nextExceptions = new Set<string>(exceptions)
    const modifiedRowNumbers = new Set<number>()

    for (const cellPreview of commonPreview.preview.cells) {
      if (cellPreview.action === 'keep') {
        continue
      }
      const existingColNum = colNumberByHeader.get(cellPreview.header)
      if (existingColNum !== undefined) {
        const nextText = cellPreview.action === 'clear' ? '' : (cellPreview.nextValue ?? '')
        patches.push({
          rowNumber: cellPreview.rowNumber,
          column: existingColNum,
          nextValue: nextText,
        })
        const coordKey = cellCoordKey(cellPreview.rowNumber, existingColNum)
        const cellChanged =
          cellPreview.action === 'clear'
            ? !explicitClears.has(coordKey) || cellPreview.previousValue !== null
            : explicitClears.has(coordKey) || cellPreview.previousValue !== nextText
        if (cellChanged) {
          modifiedRowNumbers.add(cellPreview.rowNumber)
        }
        if (cellPreview.action === 'clear') {
          nextExplicitClears.add(coordKey)
        } else {
          nextExplicitClears.delete(coordKey)
        }
        if (overrideExceptions) {
          nextExceptions.delete(rowExceptionKey(cellPreview.rowNumber, cellPreview.header))
        }
      } else {
        if (!newHeaderSet.has(cellPreview.header)) {
          newHeaderSet.add(cellPreview.header)
          newHeadersOrdered.push(cellPreview.header)
        }
        let rowMap = newColumnValuesByRow.get(cellPreview.rowNumber)
        if (rowMap === undefined) {
          rowMap = createNullRecord<string>()
          newColumnValuesByRow.set(cellPreview.rowNumber, rowMap)
        }
        rowMap[cellPreview.header] =
          cellPreview.action === 'clear' ? '' : (cellPreview.nextValue ?? '')
        modifiedRowNumbers.add(cellPreview.rowNumber)
        if (overrideExceptions) {
          nextExceptions.delete(rowExceptionKey(cellPreview.rowNumber, cellPreview.header))
        }
      }
    }

    const patchResult = tryApplyCellPatchesToRawText(rawText, parsed, format, patches)
    if (!patchResult.ok) {
      setActionError({
        code: 'INVALID_INPUT',
        message: patchResult.message,
        retryable: false,
        title: '共同条件未应用（原始文本已保留）',
      })
      setLiveAnnouncement(patchResult.message)
      return
    }
    let updatedRawText = patchResult.rawText

    if (newHeadersOrdered.length > 0) {
      const intermediate = evaluateRawTable(updatedRawText, format)
      const baseColCount = intermediate.parsed.columns.length
      const appendResult = tryAppendNewColumnsToRawText(
        updatedRawText,
        intermediate.parsed,
        format,
        newHeadersOrdered,
        newColumnValuesByRow,
      )
      if (!appendResult.ok) {
        setActionError({
          code: 'INVALID_INPUT',
          message: appendResult.message,
          retryable: false,
          title: '共同条件未应用（原始文本已保留）',
        })
        setLiveAnnouncement(appendResult.message)
        return
      }
      updatedRawText = appendResult.rawText

      // Record explicit clears for newly appended columns
      for (const cellPreview of commonPreview.preview.cells) {
        if (cellPreview.action !== 'clear') continue
        const newIdx = newHeadersOrdered.indexOf(cellPreview.header)
        if (newIdx >= 0) {
          nextExplicitClears.add(cellCoordKey(cellPreview.rowNumber, baseColCount + newIdx + 1))
        }
      }

      // Keep active committed anchor aligned with the newly appended empty column slots
      if (committedAnchor !== null && !requiresNewBatchConfirm) {
        const emptySlots = newHeadersOrdered.map(() => '')
        const nextAnchorRows = new Map<number, readonly string[]>()
        for (const [rowNum, cells] of committedAnchor.rowsByNumber) {
          nextAnchorRows.set(rowNum, Object.freeze([...cells, ...emptySlots]))
        }
        setCommittedAnchor({
          format: committedAnchor.format,
          headers: Object.freeze([
            ...committedAnchor.headers,
            ...newHeadersOrdered.map((h) => normalizeHeaderKey(h)),
          ]),
          rowsByNumber: nextAnchorRows,
        })
      }
    }

    setRawText(updatedRawText)
    setExplicitClears(nextExplicitClears)
    setExceptions(nextExceptions)
    setConfirmedExecRows((prev) => {
      if (prev.size === 0) return prev
      if (newHeadersOrdered.length > 0) {
        return new Map<number, string>()
      }
      if (modifiedRowNumbers.size === 0) return prev
      const next = new Map(prev)
      for (const rowNum of modifiedRowNumbers) {
        next.delete(rowNum)
      }
      return next
    })
    setCommonClearHeaders(new Set<string>())
    setActionError(null)
    setLiveAnnouncement(
      `已应用共同条件：更新 ${commonPreview.preview.affectedRowNumbers.length} 行，保留 ${commonPreview.preview.preservedExceptionRowNumbers.length} 行单行例外，显式清空 ${commonPreview.explicitClearCellCount} 处。`,
    )
  }

  const handleOpenRowRepair = useCallback(
    (rowNumber: number) => {
      const s = tableInteractionRef.current
      if (
        readOnlyRef.current ||
        s.isSubmitting ||
        s.isUndoing ||
        isInFlightNow() ||
        s.requiresNewBatchConfirm
      ) {
        return
      }
      if (s.repairingRow === rowNumber) {
        setRepairingRow(null)
        setRepairDraftLine('')
        setRepairError(null)
        return
      }
      const line = extractRowRawLine(s.rawText, s.parsed, s.format, rowNumber)
      setRepairingRow(rowNumber)
      setRepairDraftLine(line)
      setRepairError(null)
      setActionError(null)
    },
    [isInFlightNow],
  )

  const handleRepairDraftChange = useCallback((nextDraft: string) => {
    setRepairDraftLine(nextDraft)
    setRepairError(null)
  }, [])

  const handleCancelRowRepair = useCallback(() => {
    setRepairingRow(null)
    setRepairDraftLine('')
    setRepairError(null)
  }, [])

  const handleApplyRowRepair = useCallback(
    (rowNumber: number) => {
      const s = tableInteractionRef.current
      if (
        readOnlyRef.current ||
        s.isSubmitting ||
        s.isUndoing ||
        isInFlightNow() ||
        s.requiresNewBatchConfirm ||
        s.repairingRow !== rowNumber ||
        s.committedRowNumbers.has(rowNumber)
      ) {
        return
      }
      const replaced = replaceRowRawLineWithBounds(
        s.rawText,
        s.parsed,
        s.format,
        rowNumber,
        s.repairDraftLine,
      )
      if (replaced === null) {
        const msg = '单行纠错结果必须保持为 1 个逻辑行，请勿插入未加引号的换行。'
        setRepairError(msg)
        setLiveAnnouncement(msg)
        return
      }
      const { nextRawText, startU, expectedEndU, cleanedLine } = replaced
      const nextEval = evaluateRawTable(nextRawText, s.format)

      if (
        !isSingleRowRepairBoundaryPreserved(
          s.parsed,
          nextRawText,
          nextEval,
          s.format,
          rowNumber,
          startU,
          expectedEndU,
          cleanedLine,
        ) ||
        (s.committedAnchor !== null &&
          !doesParsedTablePreserveCommittedRows(
            nextEval.parsed,
            nextEval.validInputMatch,
            s.committedAnchor,
          ))
      ) {
        const msg = '单行纠错结果必须保持为 1 个逻辑行，请勿插入未加引号的换行。'
        setRepairError(msg)
        setLiveAnnouncement(msg)
        return
      }

      const nextPlan = planRowIntentImport(nextEval.parsed, s.rowKind, {
        selectedRowNumbers: s.selectedRowNumbers,
        explicitClears: s.explicitClears,
      })

      setRawText(nextRawText)
      setConfirmedExecRows((prev) => {
        if (!prev.has(rowNumber)) return prev
        const next = new Map(prev)
        next.delete(rowNumber)
        return next
      })
      setExceptions((prev) => {
        const prefix = `${rowNumber}:`
        let changed = false
        for (const key of prev) {
          if (key.startsWith(prefix)) {
            changed = true
            break
          }
        }
        if (!changed) return prev
        const next = new Set<string>()
        for (const key of prev) {
          if (!key.startsWith(prefix)) {
            next.add(key)
          }
        }
        return next
      })
      setExplicitClears((prev) => {
        const prefix = `${rowNumber}:`
        let changed = false
        for (const key of prev) {
          if (key.startsWith(prefix)) {
            changed = true
            break
          }
        }
        if (!changed) return prev
        const next = new Set<string>()
        for (const key of prev) {
          if (!key.startsWith(prefix)) {
            next.add(key)
          }
        }
        return next
      })
      setRepairError(null)
      setActionError(null)

      const repairedRow = nextPlan.rows.find((row) => row.rowNumber === rowNumber)
      if (repairedRow !== undefined && repairedRow.valid) {
        setRepairingRow(null)
        setRepairDraftLine('')
        if (!s.committedRowNumbers.has(rowNumber)) {
          setSelectedRowNumbers((prev) => {
            const next = new Set(prev)
            next.add(rowNumber)
            return next
          })
        }
        setLiveAnnouncement(`第 ${rowNumber} 行已修正并通过校验，现已加入可提交列表。`)
      } else {
        const stillInvalidMsg = `第 ${rowNumber} 行仍存在格式问题，请核对列数与内容后再次应用。`
        setRepairError(stillInvalidMsg)
        setLiveAnnouncement(stillInvalidMsg)
      }
    },
    [isInFlightNow],
  )

  const canCommit =
    !readOnly &&
    !offline &&
    !isSubmitting &&
    !isUndoing &&
    !requiresNewBatchConfirm &&
    !hasUncertainDivergence &&
    Boolean(onCommitBatch) &&
    validInputMatch &&
    !plan.blockedByTableErrors &&
    commitPlan.submittableRowNumbers.length > 0 &&
    missingExecConfirmCount === 0

  const executeCommitRequest = async (uncertain: UncertainPendingCommit | null) => {
    const opEpoch = epochRef.current
    if (
      readOnlyRef.current ||
      offlineRef.current ||
      !onCommitBatch ||
      (inFlightRef.current.active !== 'idle' && inFlightRef.current.epoch === opEpoch)
    ) {
      return
    }

    let baselineFingerprint: string
    let frozenBaselinePayload: BatchCommitPayload
    let frozenExpectedInvalidRows: readonly number[]
    let commitFormat: TableFormat
    let commitHeaders: readonly string[]
    let submittedRowSnapshots: ReadonlyMap<number, readonly string[]>

    if (uncertain !== null) {
      baselineFingerprint = uncertain.fingerprint
      frozenBaselinePayload = uncertain.frozenPayload
      frozenExpectedInvalidRows = uncertain.expectedInvalidRows
      commitFormat = uncertain.commitFormat
      commitHeaders = uncertain.commitHeaders
      submittedRowSnapshots = uncertain.submittedRowSnapshots
      pendingCommitOpRef.current = {
        fingerprint: baselineFingerprint,
        batchId: frozenBaselinePayload.batchId,
        clientOperationId: frozenBaselinePayload.clientOperationId,
      }
    } else {
      if (
        requiresNewBatchConfirm ||
        !validInputMatch ||
        plan.blockedByTableErrors ||
        commitPlan.submittableRowNumbers.length === 0 ||
        missingExecConfirmCount > 0
      ) {
        return
      }

      const existingPending = pendingCommitOpRef.current
      const opMeta: PendingCommitOp =
        existingPending !== null && existingPending.fingerprint === commitPlan.fingerprint
          ? existingPending
          : {
              fingerprint: commitPlan.fingerprint,
              batchId: generateClientToken('batch'),
              clientOperationId: generateClientToken('op'),
            }
      pendingCommitOpRef.current = opMeta

      baselineFingerprint = commitPlan.fingerprint
      const rawPayload = materializeCommitPayload(
        commitPlan,
        rowKind,
        opMeta.batchId,
        opMeta.clientOperationId,
      )
      frozenBaselinePayload = deepFreezeBatchCommitPayload(rawPayload)
      frozenExpectedInvalidRows = Object.freeze([...commitPlan.submittablePlan.invalidRowNumbers])
      commitFormat = format
      commitHeaders = Object.freeze(parsed.columns.map((col) => normalizeHeaderKey(col.text)))
      const snapshots = new Map<number, readonly string[]>()
      for (const rowNum of frozenBaselinePayload.selectedRowNumbers) {
        const rawRow = parsed.rows[rowNum - 2]
        if (rawRow !== undefined) {
          snapshots.set(rowNum, Object.freeze(rawRow.map((cell) => cell.text)))
        }
      }
      submittedRowSnapshots = snapshots
    }

    const dispatchedPayload = cloneBatchCommitPayload(frozenBaselinePayload)
    const inFlightSnapshot: UncertainPendingCommit = uncertain ?? {
      fingerprint: baselineFingerprint,
      frozenPayload: frozenBaselinePayload,
      expectedInvalidRows: frozenExpectedInvalidRows,
      commitFormat,
      commitHeaders,
      submittedRowSnapshots,
    }

    inFlightCommitSnapshotRef.current = inFlightSnapshot
    promotedUncertainOnHideRef.current = false
    inFlightRef.current = { active: 'commit', epoch: opEpoch }
    setIsSubmitting(true)
    setAbandonDialogOpen(false)
    setAbandonAckChecked(false)
    setActionError(null)

    try {
      const receipt = await onCommitBatch(dispatchedPayload)
      if (!mountedRef.current || epochRef.current !== opEpoch) {
        return
      }

      const safeReceipt = validateAndSnapshotBatchCommitReceipt(
        receipt,
        frozenBaselinePayload,
        frozenExpectedInvalidRows,
      )
      if (safeReceipt === null) {
        const nextUncertain: UncertainPendingCommit = uncertain ?? {
          fingerprint: baselineFingerprint,
          frozenPayload: frozenBaselinePayload,
          expectedInvalidRows: frozenExpectedInvalidRows,
          commitFormat,
          commitHeaders,
          submittedRowSnapshots,
        }
        uncertainPendingCommitRef.current = nextUncertain
        setUncertainPendingCommit(nextUncertain)
        pendingCommitOpRef.current = {
          fingerprint: nextUncertain.fingerprint,
          batchId: nextUncertain.frozenPayload.batchId,
          clientOperationId: nextUncertain.frozenPayload.clientOperationId,
        }
        setActionError(mapBatchError({ code: 'RECEIPT_PARSE_ERROR' }))
        setLiveAnnouncement(
          `批量提交未收到完整有效的落盘回执（操作标识 ${nextUncertain.frozenPayload.clientOperationId}），原不可变请求与操作标识已锁定保留；仅原样重试可核实落盘结果。`,
        )
        return
      }

      const live = tableInteractionRef.current
      const effectiveCommittedRows = safeReceipt.committedRowNumbers

      const nextCommittedSet = new Set<number>(live.committedRowNumbers)
      for (const rowNum of effectiveCommittedRows) {
        nextCommittedSet.add(rowNum)
      }

      const prevAnchor = live.committedAnchor
      const canMergePrevAnchorExact =
        prevAnchor !== null &&
        prevAnchor.format === commitFormat &&
        prevAnchor.headers.length === commitHeaders.length &&
        prevAnchor.headers.every((header, idx) => header === commitHeaders[idx])
      const canMergePrevAnchorExtended =
        !canMergePrevAnchorExact &&
        prevAnchor !== null &&
        prevAnchor.format === commitFormat &&
        prevAnchor.headers.length > commitHeaders.length &&
        commitHeaders.every((header, idx) => prevAnchor.headers[idx] === header)

      const nextAnchorRows = new Map<number, readonly string[]>(
        canMergePrevAnchorExact || canMergePrevAnchorExtended ? prevAnchor.rowsByNumber : [],
      )
      const padCount = canMergePrevAnchorExtended
        ? prevAnchor.headers.length - commitHeaders.length
        : 0
      for (const rowNum of effectiveCommittedRows) {
        const rowSnap = submittedRowSnapshots.get(rowNum)
        if (rowSnap !== undefined) {
          nextAnchorRows.set(
            rowNum,
            padCount > 0
              ? Object.freeze([...rowSnap, ...Array<string>(padCount).fill('')])
              : rowSnap,
          )
        }
      }
      const nextAnchor: CommittedBatchAnchor = {
        format: commitFormat,
        headers:
          canMergePrevAnchorExact || canMergePrevAnchorExtended
            ? prevAnchor.headers
            : commitHeaders,
        rowsByNumber: nextAnchorRows,
      }

      const preservesCommitted =
        live.format === nextAnchor.format &&
        doesParsedTablePreserveCommittedRows(live.parsed, live.validInputMatch, nextAnchor)
      const nextRequiresNewBatchConfirm = !preservesCommitted

      uncertainPendingCommitRef.current = null
      setUncertainPendingCommit(null)
      pendingCommitOpRef.current = null
      setAbandonDialogOpen(false)
      setAbandonAckChecked(false)
      setUnverifiedAbandonNotice(null)

      setCommittedRowNumbers(nextCommittedSet)
      setCommittedAnchor(nextAnchor)
      setRequiresNewBatchConfirm(nextRequiresNewBatchConfirm)
      setConfirmedExecRows((prev) => {
        if (nextRequiresNewBatchConfirm) {
          const next = new Map(prev)
          for (const rowNum of effectiveCommittedRows) {
            next.delete(rowNum)
          }
          return next
        }
        const next = new Map<number, string>()
        for (const [rowNum, sig] of prev) {
          if (nextCommittedSet.has(rowNum)) {
            continue
          }
          const currentSig = computeBatchRowContentSignature(
            live.parsed,
            rowNum,
            live.explicitClears,
          )
          if (currentSig !== null && currentSig === sig) {
            next.set(rowNum, sig)
          }
        }
        return next
      })
      setSelectedRowNumbers((prev) => {
        if (preservesCommitted) {
          const reconciledPlan = planRowIntentImport(live.parsed, live.rowKind, {
            explicitClears: live.explicitClears,
          })
          const validSet = new Set<number>(reconciledPlan.validRowNumbers)
          const next = new Set<number>()
          for (const rowNum of prev) {
            if (validSet.has(rowNum) && !nextCommittedSet.has(rowNum)) {
              next.add(rowNum)
            }
          }
          return next
        }
        const next = new Set(prev)
        for (const rowNum of effectiveCommittedRows) {
          next.delete(rowNum)
        }
        return next
      })
      setCommitReceipts((prev) => [...prev, safeReceipt])
      setLastUndoNotice(null)
      setActionError(null)
      setLiveAnnouncement(
        nextRequiresNewBatchConfirm
          ? `已核实并确认 ${effectiveCommittedRows.length} 条记录落盘，但当前草稿已修改已提交行；原回执与整体撤销已保留，请恢复已提交行、整体撤销或另开新批次。`
          : `已提交 ${effectiveCommittedRows.length} 条有效行，跳过 ${safeReceipt.skippedInvalidCount ?? 0} 条无效行。`,
      )
    } catch (error) {
      if (!mountedRef.current || epochRef.current !== opEpoch) {
        return
      }
      const classified = classifyBatchCommitError(error)
      if (uncertain !== null || classified.outcome === 'uncertain') {
        const nextUncertain: UncertainPendingCommit = uncertain ?? {
          fingerprint: baselineFingerprint,
          frozenPayload: frozenBaselinePayload,
          expectedInvalidRows: frozenExpectedInvalidRows,
          commitFormat,
          commitHeaders,
          submittedRowSnapshots,
        }
        uncertainPendingCommitRef.current = nextUncertain
        setUncertainPendingCommit(nextUncertain)
        pendingCommitOpRef.current = {
          fingerprint: nextUncertain.fingerprint,
          batchId: nextUncertain.frozenPayload.batchId,
          clientOperationId: nextUncertain.frozenPayload.clientOperationId,
        }
        setActionError(classified.presentation)
        setLiveAnnouncement(
          `批量提交落盘结果未确认（操作标识 ${nextUncertain.frozenPayload.clientOperationId}），原不可变请求与操作标识已锁定保留；仅原样重试可核实落盘结果。`,
        )
      } else {
        setActionError(classified.presentation)
        setLiveAnnouncement(`批量提交未落盘：${classified.presentation.message}`)
      }
    } finally {
      if (mountedRef.current && epochRef.current === opEpoch) {
        inFlightCommitSnapshotRef.current = null
        inFlightRef.current = { active: 'idle', epoch: opEpoch }
        setIsSubmitting(false)
      }
    }
  }

  const handleCommit = async () => {
    const activeUncertain = uncertainPendingCommitRef.current
    if (activeUncertain !== null) {
      if (
        !currentMatchesUncertain ||
        requiresNewBatchConfirm ||
        !validInputMatch ||
        plan.blockedByTableErrors ||
        missingExecConfirmCount > 0
      ) {
        return
      }
      await executeCommitRequest(activeUncertain)
      return
    }
    await executeCommitRequest(null)
  }

  const handleRetryUncertainCommit = async () => {
    const activeUncertain = uncertainPendingCommitRef.current
    if (activeUncertain === null) {
      return
    }
    await executeCommitRequest(activeUncertain)
  }

  const handleOpenAbandonDialog = () => {
    if (
      readOnlyRef.current ||
      isSubmitting ||
      isUndoing ||
      isInFlightNow() ||
      uncertainPendingCommitRef.current === null
    ) {
      return
    }
    setAbandonAckChecked(false)
    setAbandonDialogOpen(true)
  }

  const handleCloseAbandonDialog = () => {
    if (isSubmitting || isUndoing || isInFlightNow()) {
      return
    }
    setAbandonDialogOpen(false)
    setAbandonAckChecked(false)
  }

  const handleConfirmAbandonUncertain = () => {
    const activeUncertain = uncertainPendingCommitRef.current
    if (
      !abandonAckChecked ||
      readOnlyRef.current ||
      isSubmitting ||
      isUndoing ||
      isInFlightNow() ||
      activeUncertain === null
    ) {
      return
    }
    const abandonedOpId = activeUncertain.frozenPayload.clientOperationId
    const abandonedRows = [...activeUncertain.frozenPayload.selectedRowNumbers]
    uncertainPendingCommitRef.current = null
    setUncertainPendingCommit(null)
    pendingCommitOpRef.current = null
    setAbandonDialogOpen(false)
    setAbandonAckChecked(false)
    setActionError(null)
    setUnverifiedAbandonNotice({
      clientOperationId: abandonedOpId,
      selectedRowNumbers: abandonedRows,
    })
    setLiveAnnouncement(
      `已放弃核实并解除本地锁定（操作标识 ${abandonedOpId}，原第 ${abandonedRows.join('、')} 行）：系统未确认上次提交是否已落盘，继续提交前请先核对服务端现有记录，避免重复写入。`,
    )
  }

  const canUndo =
    !readOnly &&
    !offline &&
    !isSubmitting &&
    !isUndoing &&
    uncertainPendingCommit === null &&
    Boolean(onUndoBatch) &&
    latestReceipt !== null

  const handleOpenUndoDialog = () => {
    if (!canUndo || isInFlightNow() || uncertainPendingCommitRef.current !== null) return
    setUndoError(null)
    setUndoReason('')
    setUndoDialogOpen(true)
  }

  const handleCloseUndoDialog = () => {
    if (isUndoing || isInFlightNow()) return
    setUndoDialogOpen(false)
    setUndoError(null)
  }

  const handleConfirmUndo = async () => {
    const opEpoch = epochRef.current
    if (
      readOnlyRef.current ||
      offlineRef.current ||
      !onUndoBatch ||
      latestReceipt === null ||
      uncertainPendingCommitRef.current !== null ||
      (inFlightRef.current.active !== 'idle' && inFlightRef.current.epoch === opEpoch)
    ) {
      return
    }

    const trimmedReason = undoReason.trim()
    const undoKey = `${latestReceipt.batchCommitId}:${latestReceipt.revisionId}:${trimmedReason}`
    const existingUndoOp = pendingUndoOpRef.current
    const undoOp: PendingUndoOp =
      existingUndoOp !== null && existingUndoOp.key === undoKey
        ? existingUndoOp
        : {
            key: undoKey,
            clientOperationId: generateClientToken('undo'),
          }
    pendingUndoOpRef.current = undoOp

    const payload: BatchUndoPayload = {
      batchCommitId: latestReceipt.batchCommitId,
      revisionId: latestReceipt.revisionId,
      batchId: latestReceipt.batchId,
      clientOperationId: undoOp.clientOperationId,
      reason: trimmedReason,
    }

    inFlightRef.current = { active: 'undo', epoch: opEpoch }
    setIsUndoing(true)
    setUndoError(null)

    try {
      await onUndoBatch(payload)
      if (!mountedRef.current || epochRef.current !== opEpoch) {
        return
      }
      if (uncertainPendingCommitRef.current === null) {
        pendingCommitOpRef.current = null
      }
      pendingUndoOpRef.current = null
      const restoredRows = latestReceipt.committedRowNumbers
      const validRowSet = new Set<number>(plan.validRowNumbers)
      const remainingReceipts = commitReceipts.slice(0, -1)

      const nextCommittedSet = new Set<number>(committedRowNumbers)
      for (const rowNum of restoredRows) {
        nextCommittedSet.delete(rowNum)
      }

      let nextAnchor: CommittedBatchAnchor | null = null
      if (remainingReceipts.length > 0 && nextCommittedSet.size > 0 && committedAnchor !== null) {
        const nextRowsMap = new Map<number, readonly string[]>(committedAnchor.rowsByNumber)
        for (const rowNum of restoredRows) {
          nextRowsMap.delete(rowNum)
        }
        nextAnchor =
          nextRowsMap.size > 0
            ? {
                format: committedAnchor.format,
                headers: committedAnchor.headers,
                rowsByNumber: nextRowsMap,
              }
            : null
      }

      const nextRequiresGuard =
        nextAnchor !== null &&
        !(
          format === nextAnchor.format &&
          doesParsedTablePreserveCommittedRows(parsed, validInputMatch, nextAnchor)
        )

      setCommittedRowNumbers(nextCommittedSet)
      setCommittedAnchor(nextAnchor)
      setRequiresNewBatchConfirm(nextRequiresGuard)
      if (requiresNewBatchConfirm && !nextRequiresGuard) {
        if (remainingReceipts.length === 0) {
          setExplicitClears(new Set<string>())
          setExceptions(new Set<string>())
          setConfirmedExecRows(new Map<number, string>())
        } else {
          const headerSet = new Set<string>(normalizedColumnHeaders.filter((h) => h !== ''))
          setExplicitClears((prev) => {
            const next = new Set<string>()
            for (const key of prev) {
              const sep = key.indexOf(':')
              if (sep <= 0) continue
              const rowNum = Number(key.slice(0, sep))
              const colNum = Number(key.slice(sep + 1))
              if (!validRowSet.has(rowNum) || nextCommittedSet.has(rowNum)) {
                continue
              }
              const cell = parsed.rows[rowNum - 2]?.[colNum - 1]
              if (cell !== undefined && cell.blank) {
                next.add(key)
              }
            }
            return next
          })
          setExceptions((prev) => {
            const next = new Set<string>()
            for (const key of prev) {
              const sep = key.indexOf(':')
              if (sep <= 0) continue
              const rowNum = Number(key.slice(0, sep))
              const header = key.slice(sep + 1)
              if (
                validRowSet.has(rowNum) &&
                !nextCommittedSet.has(rowNum) &&
                headerSet.has(header)
              ) {
                next.add(key)
              }
            }
            return next
          })
          setConfirmedExecRows(new Map<number, string>())
        }
      }
      setSelectedRowNumbers((prev) => {
        if (requiresNewBatchConfirm && !nextRequiresGuard) {
          const next = new Set<number>()
          if (validInputMatch) {
            for (const rowNum of validRowSet) {
              if (!nextCommittedSet.has(rowNum)) {
                next.add(rowNum)
              }
            }
          }
          return next
        }
        const next = new Set(prev)
        for (const rowNum of restoredRows) {
          if (validRowSet.has(rowNum)) {
            next.add(rowNum)
          }
        }
        return next
      })
      setCommitReceipts(remainingReceipts)
      setLastUndoNotice({
        batchCommitId: latestReceipt.batchCommitId,
        restoredCount: restoredRows.length,
      })
      setUndoDialogOpen(false)
      setUndoReason('')
      setLiveAnnouncement(
        `已整体撤销批次 ${latestReceipt.batchCommitId}（共 ${restoredRows.length} 条记录），已恢复为待提交状态。`,
      )
    } catch (error) {
      if (!mountedRef.current || epochRef.current !== opEpoch) {
        return
      }
      setUndoError(mapBatchError(error))
    } finally {
      if (mountedRef.current && epochRef.current === opEpoch) {
        inFlightRef.current = { active: 'idle', epoch: opEpoch }
        setIsUndoing(false)
      }
    }
  }

  return (
    <section
      data-testid="batch-view-root"
      className={styles.root}
      aria-label="表格粘贴与批量录入"
    >
      <div className={styles.liveRegion} role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.headerText}>
            <h1 className={styles.title}>表格粘贴与批量录入</h1>
            <p className={styles.subtitle}>
              支持 TSV / CSV / Markdown 粘贴预览、共同条件批量填充、单行例外保留、行语义选择与整体撤销。
            </p>
          </div>
          <div className={styles.headerBadges}>
            <span className={`${styles.badge} ${styles.badgePrimary}`}>
              有效行 {plan.counts.validRows}
            </span>
            {plan.counts.invalidRows > 0 && (
              <span className={`${styles.badge} ${styles.badgeDanger}`}>
                无效行 {plan.counts.invalidRows}
              </span>
            )}
            {committedRowNumbers.size > 0 && (
              <span className={`${styles.badge} ${styles.badgeSuccess}`}>
                已提交 {committedRowNumbers.size}
              </span>
            )}
          </div>
        </div>
      </header>

      {readOnly && (
        <div className={`${styles.banner} ${styles.bannerInfo}`} role="status">
          <p className={styles.bannerTitle}>只读模式</p>
          <p className={styles.bannerText}>
            当前为只读状态，不可编辑表格草稿、应用共同条件、提交或执行整体撤销。
          </p>
        </div>
      )}

      {offline && (
        <div className={`${styles.banner} ${styles.bannerWarning}`} role="status">
          <p className={styles.bannerTitle}>离线模式（本地草稿保留）</p>
          <p className={styles.bannerText}>
            当前处于离线状态：可继续在本地粘贴、校验与编辑表格草稿，恢复联网后再执行批量提交或整体撤销。
          </p>
        </div>
      )}

      {plannedToExecutionMode && (
        <div className={`${styles.banner} ${styles.bannerInfo}`} role="status">
          <p className={styles.bannerTitle}>计划转执行逐行确认模式</p>
          <p className={styles.bannerText}>
            计划行不会自动转为已执行；请先为每条待提交有效行勾选「确认转为已执行」后再提交。
          </p>
        </div>
      )}

      {/* Step 1: Raw Table Paste & Format Selection */}
      <section className={styles.card} aria-labelledby={pasteInputId}>
        <div className={styles.pasteToolbar}>
          <div className={styles.fieldGroup}>
            <label htmlFor={pasteInputId} className={styles.label}>
              原始表格粘贴区（自动识别 TSV / CSV / Markdown，出错时完整保留原文）
            </label>
          </div>
          <div className={styles.fieldGroup}>
            <label htmlFor={formatSelectId} className={styles.label}>
              解析格式
            </label>
            <select
              id={formatSelectId}
              data-testid="batch-format-select"
              className={styles.select}
              value={format}
              disabled={readOnly || isSubmitting || isUndoing}
              onChange={(event) => handleFormatChange(event.target.value as TableFormat)}
            >
              <option value="tsv">TSV（制表符分隔）</option>
              <option value="csv">CSV（逗号分隔）</option>
              <option value="markdown">Markdown 表格</option>
            </select>
          </div>
        </div>

        <textarea
          ref={pasteInputRef}
          id={pasteInputId}
          data-testid="batch-paste-input"
          className={styles.textarea}
          value={rawText}
          readOnly={readOnly}
          disabled={isSubmitting || isUndoing}
          spellCheck={false}
          placeholder="在此直接键盘粘贴（Ctrl+V / Cmd+V）电子表格 TSV、CSV 或 Markdown 表格内容…"
          onPaste={handleRawPaste}
          onChange={(event) => handleRawTextChange(event.target.value)}
        />

        {tableBlockingErrors.length > 0 && (
          <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
            <p className={styles.bannerTitle}>表格解析受阻（原始文本已完整保留）</p>
            <ul className={styles.issueList}>
              {tableBlockingErrors.map((issue, idx) => (
                <li key={`${issue.row}-${issue.column}-${issue.code}-${idx}`}>
                  （第 {issue.row} 行，第 {issue.column} 列）{issue.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        {tableWarnings.length > 0 && (
          <div className={`${styles.banner} ${styles.bannerWarning}`} role="status">
            <p className={styles.bannerTitle}>
              公式前缀安全提示（非阻塞，将严格按纯文本保存、绝不执行）
            </p>
            <ul className={styles.issueList}>
              {tableWarnings.map((issue, idx) => (
                <li key={`${issue.row}-${issue.column}-${issue.code}-${idx}`}>
                  （第 {issue.row} 行，第 {issue.column} 列）{issue.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        {requiresNewBatchConfirm && (
          <div
            data-testid="batch-new-batch-guard-banner"
            className={`${styles.banner} ${styles.bannerDanger}`}
            role="alert"
          >
            <p className={styles.bannerTitle}>
              已提交批次中的行已被修改、移除或切换了表格（已阻止重复提交）
            </p>
            <p className={styles.bannerText}>
              原批次的提交回执与「整体撤销」已完整保留。请恢复已提交行与原格式以继续本批次补录、点击「整体撤销」撤回已落盘记录，或点击「另开新批次」基于当前表格重新开始。
            </p>
          </div>
        )}
      </section>

      {/* Step 2: AC11 Common Values & Single-Row Exceptions Panel */}
      <section
        data-testid="batch-common-panel"
        className={styles.card}
        aria-labelledby={commonHeadingId}
      >
        <div className={styles.sectionHeader}>
          <h2 id={commonHeadingId} className={styles.sectionTitle}>
            共同条件批量设置（保留单行例外）
          </h2>
          <span className={styles.badge}>留空保持原值 · 勾选清空才显式清空</span>
        </div>
        <p className={styles.sectionHint}>
          一次填写共享实验条件应用到全部未提交有效行；若某行单元格已手动修改为「单行例外」，默认自动保留，不会被覆盖。
        </p>

        <div className={styles.commonGrid}>
          {commonHeaders.map((header) => {
            const isClearing = commonClearHeaders.has(header)
            const inputValue = readOwnString(commonValues, header)
            return (
              <div
                key={header}
                className={`${styles.commonFieldCard} ${
                  isClearing ? styles.commonFieldCardClearing : ''
                }`}
              >
                <label
                  htmlFor={`${idPrefix}-common-field-${header}`}
                  className={styles.label}
                >
                  {header}
                </label>
                <input
                  id={`${idPrefix}-common-field-${header}`}
                  data-testid={`batch-common-input-${header}`}
                  type="text"
                  className={styles.textInput}
                  value={inputValue}
                  disabled={readOnly || isSubmitting || isUndoing}
                  placeholder={`留空保持 ${header} 原值`}
                  onPaste={handleCellPaste}
                  onChange={(event) => {
                    if (readOnlyRef.current || isInFlightNow()) return
                    const nextVal = event.target.value
                    setCommonValues((prev) => {
                      const next = createNullRecord<string>()
                      Object.assign(next, prev)
                      next[header] = nextVal
                      return next
                    })
                  }}
                />
                <label className={styles.checkboxLabel}>
                  <input
                    data-testid={`batch-common-clear-${header}`}
                    type="checkbox"
                    className={styles.nativeCheckbox}
                    checked={isClearing}
                    disabled={readOnly || isSubmitting || isUndoing}
                    onChange={(event) => {
                      if (readOnlyRef.current || isInFlightNow()) return
                      const checked = event.target.checked
                      setCommonClearHeaders((prev) => {
                        const next = new Set(prev)
                        if (checked) {
                          next.add(header)
                        } else {
                          next.delete(header)
                        }
                        return next
                      })
                    }}
                  />
                  <span>显式清空「{header}」</span>
                </label>
              </div>
            )
          })}
        </div>

        <div className={styles.commonActionsRow}>
          <label className={styles.checkboxLabel}>
            <input
              data-testid="batch-common-override-exceptions"
              type="checkbox"
              className={styles.nativeCheckbox}
              checked={overrideExceptions}
              disabled={readOnly || isSubmitting || isUndoing}
              onChange={(event) => {
                if (readOnlyRef.current || isInFlightNow()) return
                setOverrideExceptions(event.target.checked)
              }}
            />
            <span>覆盖已有单行例外（默认不勾选以保护例外）</span>
          </label>

          <button
            type="button"
            data-testid="batch-common-apply-btn"
            className={styles.secondaryBtn}
            disabled={
              readOnly ||
              isSubmitting ||
              isUndoing ||
              requiresNewBatchConfirm ||
              plan.blockedByTableErrors ||
              !validInputMatch ||
              uncommittedValidCount === 0 ||
              !hasCommonPendingEdits
            }
            onClick={handleApplyCommonValues}
          >
            应用共同条件到未提交有效行
          </button>
        </div>

        <div
          data-testid="batch-common-preview-summary"
          className={styles.commonPreviewBox}
          aria-live="polite"
        >
          <span>
            批量预览：将更新 {commonPreview.preview.affectedRowNumbers.length} 行 · 保留{' '}
            {commonPreview.preview.preservedExceptionRowNumbers.length} 行单行例外 · 显式清空{' '}
            {commonPreview.explicitClearCellCount} 处
          </span>
          <span>留空输入框按「保持原值」处理，绝不会静默清空已有数据。</span>
        </div>
      </section>

      {/* Step 3: AC12 Row Intent Selector */}
      <fieldset className={styles.intentFieldset}>
        <legend className={styles.intentLegend}>每一行代表</legend>

        {templateHint !== undefined && (
          <p className={styles.sectionHint}>
            模板「{templateHint.templateName}」默认建议：
            <strong>{formatRowKindLabel(templateHint.defaultRowKind)}</strong>（可随时自由切换）
          </p>
        )}

        <div className={styles.intentRadioGrid}>
          {ROW_KIND_OPTIONS.map((option) => {
            const checked = rowKind === option.value
            const optionDescription =
              option.value === 'reading' && canContinueReadingRun
                ? READING_CONTINUATION_DESCRIPTION
                : option.description
            return (
              <label
                key={option.value}
                className={`${styles.intentRadioCard} ${
                  checked ? styles.intentRadioCardSelected : ''
                }`}
              >
                <input
                  type="radio"
                  name={rowKindGroupName}
                  value={option.value}
                  data-testid={option.testId}
                  className={styles.nativeRadio}
                  checked={checked}
                  disabled={readOnly || isSubmitting || isUndoing}
                  onChange={() => handleRowKindChange(option.value)}
                />
                <span className={styles.intentRadioText}>
                  <span className={styles.intentRadioTitle}>{option.label}</span>
                  <span className={styles.intentRadioDesc}>{optionDescription}</span>
                </span>
              </label>
            )
          })}
        </div>

        <div
          data-testid="batch-intent-summary"
          className={styles.intentSummary}
          aria-live="polite"
        >
          {hasUncertainDivergence
            ? `当前待提交有效行（0 条）：上次提交（第 ${uncertainPendingCommit.frozenPayload.selectedRowNumbers.join('、')} 行）结果未确认且草稿已变更，已阻止静默改派；仅「原样重试核实上次提交」可核实落盘结果，或点击「放弃核实（无法证明未落盘）」承担重复写入风险后解除锁定。`
            : requiresNewBatchConfirm
              ? '当前待提交有效行（0 条）：已阻止提交，请先恢复已提交行、点击「整体撤销」或点击「另开新批次」后再提交。'
              : `当前待提交有效行（${commitPlan.submittableRowNumbers.length} 条）预计生成：${formatRowIntentSummary(rowKind, commitPlan.submittablePlan.counts)}`}
        </div>
      </fieldset>

      {/* Step 4: Independent-Scroll Preview & Inline Edit / Row Repair Table */}
      <section className={styles.card} aria-labelledby={tableHeadingId}>
        <div className={styles.sectionHeader}>
          <h2 id={tableHeadingId} className={styles.sectionTitle}>
            导入预览与行内修正表
          </h2>
          <span className={styles.badge}>
            表格在独立容器内横向/纵向滚动，页面不溢出
          </span>
        </div>

        <BatchPreviewTable
          tableHeadingId={tableHeadingId}
          idPrefix={idPrefix}
          parsed={parsed}
          plan={plan}
          submittableCount={commitPlan.submittableRowNumbers.length}
          normalizedColumnHeaders={normalizedColumnHeaders}
          rawEmpty={rawText.trim() === ''}
          committedRowNumbers={committedRowNumbers}
          selectedRowNumbers={selectedRowNumbers}
          exceptions={exceptions}
          explicitClears={explicitClears}
          confirmedExecRows={activeConfirmedExecRows}
          plannedToExecutionMode={plannedToExecutionMode}
          readOnly={readOnly}
          isSubmitting={isSubmitting}
          isUndoing={isUndoing}
          requiresNewBatchConfirm={requiresNewBatchConfirm}
          repairingRow={repairingRow}
          repairDraftLine={repairDraftLine}
          repairError={repairError}
          onRowSelectionToggle={handleRowSelectionToggle}
          onExecutionConfirmToggle={handleExecutionConfirmToggle}
          onCellEdit={handleCellEdit}
          onCellPaste={handleCellPaste}
          onCellClearToggle={handleCellClearToggle}
          onOpenRowRepair={handleOpenRowRepair}
          onApplyRowRepair={handleApplyRowRepair}
          onRepairDraftChange={handleRepairDraftChange}
          onCancelRowRepair={handleCancelRowRepair}
        />
      </section>

      {/* Uncertain Commit Outcome Lock Banner */}
      {uncertainPendingCommit !== null && (
        <div
          data-testid="batch-uncertain-commit-banner"
          className={`${styles.banner} ${styles.bannerDanger}`}
          role="alert"
        >
          <p className={styles.bannerTitle}>
            提交未完成：上次提交落盘结果未确认（操作标识{' '}
            {uncertainPendingCommit.frozenPayload.clientOperationId}）
          </p>
          <p className={styles.bannerText}>
            第 {uncertainPendingCommit.frozenPayload.selectedRowNumbers.join('、')} 行的提交未能确认是否已在服务端落盘，原不可变请求与操作标识已锁定保留。
            {hasUncertainDivergence
              ? ' 当前草稿已修改，为防止重复落盘或同键改派不同请求，普通提交已暂停（已修改的草稿原文完整保留）；仅「原样重试核实上次提交」可按原操作标识核实结果，放弃核实无法证明未落盘。'
              : ' 仅「原样重试核实上次提交」可按原操作标识核实结果，放弃核实无法证明未落盘；继续编辑草稿不会丢失已修改原文。'}
          </p>
          {actionError !== null && (
            <p className={styles.bannerText}>
              {actionError.title !== undefined
                ? `${actionError.title}：${actionError.message}`
                : actionError.message}
            </p>
          )}
          <div className={styles.bannerActions}>
            <button
              type="button"
              data-testid="batch-retry-uncertain-commit-btn"
              className={styles.primaryBtn}
              disabled={readOnly || offline || isSubmitting || isUndoing || !onCommitBatch}
              onClick={() => {
                void handleRetryUncertainCommit()
              }}
            >
              {isSubmitting ? '正在重试核实…' : '原样重试核实上次提交'}
            </button>
            <button
              ref={discardUncertainBtnRef}
              type="button"
              data-testid="batch-discard-uncertain-commit-btn"
              className={styles.dangerOutlineBtn}
              disabled={readOnly || isSubmitting || isUndoing}
              onClick={handleOpenAbandonDialog}
            >
              放弃核实（无法证明未落盘）
            </button>
          </div>
        </div>
      )}

      {/* Unverified Abandon Risk Notice */}
      {unverifiedAbandonNotice !== null && (
        <div
          data-testid="batch-unverified-abandon-notice"
          className={`${styles.banner} ${styles.bannerWarning}`}
          role="status"
        >
          <p className={styles.bannerTitle}>高风险提示：上次提交未核实是否落盘</p>
          <p className={styles.bannerText}>
            已放弃核实并解除本地锁定（操作标识 {unverifiedAbandonNotice.clientOperationId}，原第{' '}
            {unverifiedAbandonNotice.selectedRowNumbers.join('、')} 行）：系统未确认上次提交是否已落盘，继续提交前请先核对服务端现有记录，避免重复写入。
          </p>
        </div>
      )}

      {/* Commit / Edit Error Alert */}
      {actionError !== null && uncertainPendingCommit === null && (
        <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
          <p className={styles.bannerTitle}>
            {actionError.title ?? '提交未完成（草稿已保留）'}
          </p>
          <p className={styles.bannerText}>{actionError.message}</p>
        </div>
      )}

      {/* Step 5: Valid-Row-Only Commit Bar */}
      <section className={styles.card} aria-label="批量提交操作">
        <div className={styles.commitBar}>
          <div className={styles.commitSummaryMeta}>
            <span>
              待提交有效行：
              <strong>
                {requiresNewBatchConfirm || hasUncertainDivergence
                  ? 0
                  : commitPlan.submittableRowNumbers.length}
              </strong>{' '}
              条
            </span>
            <span>
              跳过无效行：<strong>{plan.invalidRowNumbers.length}</strong> 条
            </span>
            {plannedToExecutionMode &&
              !requiresNewBatchConfirm &&
              !hasUncertainDivergence &&
              missingExecConfirmCount > 0 && (
                <span className={`${styles.badge} ${styles.badgeWarning}`}>
                  尚有 {missingExecConfirmCount} 行未逐行确认转为已执行
                </span>
              )}
          </div>

          <button
            type="button"
            data-testid="batch-commit-btn"
            className={styles.primaryBtn}
            disabled={!canCommit}
            onClick={() => {
              void handleCommit()
            }}
          >
            {isSubmitting
              ? '正在提交…'
              : `提交已选有效行（${requiresNewBatchConfirm || hasUncertainDivergence ? 0 : commitPlan.submittableRowNumbers.length} 条）`}
          </button>
        </div>
      </section>

      {/* Commit / Undo Summary Banner */}
      {(latestReceipt !== null || lastUndoNotice !== null) && (
        <section
          data-testid="batch-commit-summary"
          className={`${styles.banner} ${
            latestReceipt !== null ? styles.bannerSuccess : styles.bannerInfo
          }`}
          aria-live="polite"
        >
          {latestReceipt !== null ? (
            <div className={styles.bannerRow}>
              <div>
                <p className={styles.bannerTitle}>
                  批量提交完成：已提交 {latestReceipt.committedRowNumbers.length} 条有效行，跳过{' '}
                  {latestReceipt.skippedInvalidCount ??
                    latestReceipt.skippedInvalidRowNumbers?.length ??
                    latestReceipt.expectedCounts.skippedInvalidRows}{' '}
                  条无效行
                </p>
                <p className={styles.bannerText}>
                  导入结果：{formatRowIntentSummary(latestReceipt.rowKind, latestReceipt.expectedCounts)}
                  （批次 {latestReceipt.batchCommitId} · 修订 {latestReceipt.revisionId}）
                  {plan.invalidRowNumbers.length > 0
                    ? `；剩余 ${plan.invalidRowNumbers.length} 条无效行保留在草稿中，可修正后单独重试。`
                    : ''}
                </p>
              </div>
              <div className={styles.bannerActions}>
                {hasActiveCommittedBatch && (
                  <button
                    type="button"
                    data-testid="batch-new-batch-btn"
                    className={styles.secondaryBtn}
                    disabled={
                      readOnly || isSubmitting || isUndoing || uncertainPendingCommit !== null
                    }
                    onClick={handleStartNewBatch}
                  >
                    另开新批次
                  </button>
                )}
                <button
                  ref={undoBtnRef}
                  type="button"
                  data-testid="batch-undo-btn"
                  className={styles.dangerOutlineBtn}
                  disabled={!canUndo}
                  onClick={handleOpenUndoDialog}
                >
                  {isUndoing ? '正在撤销…' : '整体撤销'}
                </button>
              </div>
            </div>
          ) : (
            lastUndoNotice !== null && (
              <div>
                <p className={styles.bannerTitle}>
                  已整体撤销 {lastUndoNotice.restoredCount} 条记录
                </p>
                <p className={styles.bannerText}>
                  批次 {lastUndoNotice.batchCommitId} 已按单次可追溯修订撤回，相关行已恢复为待提交草稿。
                </p>
              </div>
            )
          )}
        </section>
      )}

      {/* Whole-Batch Undo Confirmation Dialog */}
      <Dialog
        open={undoDialogOpen && latestReceipt !== null}
        title="确认整体撤销本批导入"
        description={
          latestReceipt !== null
            ? `将一次性撤销批次 ${latestReceipt.batchCommitId} 已提交的 ${latestReceipt.committedRowNumbers.length} 条记录，并将其恢复为当前草稿中的未提交状态。`
            : undefined
        }
        dismissible={!isUndoing}
        initialFocusRef={undoReasonInputRef}
        returnFocusTo={undoBtnRef.current}
        onClose={handleCloseUndoDialog}
        footer={
          undoDialogOpen && latestReceipt !== null ? (
            <div className={styles.dialogActions}>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={isUndoing}
                onClick={handleCloseUndoDialog}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="batch-undo-confirm-btn"
                className={styles.dangerBtn}
                disabled={isUndoing || readOnly || offline || uncertainPendingCommit !== null}
                onClick={() => {
                  void handleConfirmUndo()
                }}
              >
                {isUndoing ? '正在撤销…' : '确认整体撤销'}
              </button>
            </div>
          ) : undefined
        }
      >
        {undoDialogOpen && latestReceipt !== null ? (
          <div className={styles.dialogBody}>
            <div className={styles.fieldGroup}>
              <label htmlFor={undoReasonId} className={styles.label}>
                撤销原因（可选）
              </label>
              <input
                ref={undoReasonInputRef}
                id={undoReasonId}
                data-testid="batch-undo-reason-input"
                type="text"
                className={styles.textInput}
                value={undoReason}
                disabled={isUndoing || readOnly || offline}
                placeholder="例如：行语义误选或共同条件待核对"
                onChange={(event) => setUndoReason(event.target.value)}
              />
            </div>

            {undoError !== null && (
              <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                <p className={styles.bannerText}>{undoError.message}</p>
              </div>
            )}
          </div>
        ) : null}
      </Dialog>

      {/* High-Friction Two-Step Abandon Verification Confirmation Dialog */}
      <Dialog
        open={abandonDialogOpen && uncertainPendingCommit !== null}
        title="确认放弃核实原提交（高风险：未确认是否落盘）"
        dismissible={!isSubmitting && !isUndoing}
        initialFocusRef={abandonCancelBtnRef}
        returnFocusTo={discardUncertainBtnRef.current}
        getFallbackFocusTarget={() => pasteInputRef.current}
        onClose={handleCloseAbandonDialog}
      >
        {abandonDialogOpen && uncertainPendingCommit !== null ? (
          <div
            data-testid="batch-abandon-uncertain-dialog"
            className={styles.dialogBody}
          >
            <div className={`${styles.banner} ${styles.bannerDanger}`}>
              <p className={styles.bannerText}>
                仅「原样重试核实上次提交」可按原操作标识向服务端核实落盘结果。放弃核实不会也不能证明上次提交（第{' '}
                {uncertainPendingCommit.frozenPayload.selectedRowNumbers.join('、')} 行）未落盘；若原请求已在服务端落盘，换键重提可能导致重复写入。
              </p>
            </div>

            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                data-testid="batch-abandon-uncertain-ack"
                className={styles.nativeCheckbox}
                checked={abandonAckChecked}
                disabled={readOnly || isSubmitting || isUndoing}
                onChange={(event) => setAbandonAckChecked(event.target.checked)}
              />
              <span>
                我已知晓放弃核实不能证明上次提交未落盘，解除锁定后重提存在重复落盘风险
              </span>
            </label>

            <div className={styles.dialogInlineFooter}>
              <button
                ref={abandonCancelBtnRef}
                type="button"
                className={styles.secondaryBtn}
                disabled={isSubmitting || isUndoing}
                onClick={handleCloseAbandonDialog}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="batch-abandon-uncertain-confirm-btn"
                className={styles.dangerBtn}
                disabled={
                  !abandonAckChecked ||
                  readOnly ||
                  isSubmitting ||
                  isUndoing ||
                  uncertainPendingCommit === null
                }
                onClick={handleConfirmAbandonUncertain}
              >
                确认放弃核实并解除锁定
              </button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </section>
  )
}
