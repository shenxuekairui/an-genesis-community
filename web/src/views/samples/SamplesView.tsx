import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Dialog, FailedAlertIcon, SyncedCheckIcon } from '../../ui/index.ts'
import {
  analysisVersionRefKey,
  canDisplaySampleConsumed,
  classifyMutationFailure,
  detectRepeatedSampleUsages,
  evaluateAnalysisSelection,
  formatAvailabilityLabel,
  formatNoSampleObservationKind,
  formatOccurredSpec,
  formatSafeDisplayText,
  formatSampleEventKind,
  formatTimestampText,
  formatTraceNodeKind,
  resolvePinnedSampleSnapshot,
  sortPhotosPreservingOrder,
  traceContainsSampleNode,
  traceRefKey,
} from './samples-state.ts'
import type {
  AnalysisVersionItem,
  AnalysisVersionRef,
  ConfirmConsumeRequest,
  NoSampleObservationEntry,
  ReverseTraceAvailability,
  ReverseTracePathView,
  ReverseTraceSectionData,
  SampleContextRecord,
  SampleLineageRef,
  SampleStateSnapshot,
  SampleUsageRef,
  SamplesViewProps,
  TraceRef,
} from './types.ts'
import styles from './samples.module.css'

function availabilityBadgeClass(availability: ReverseTraceAvailability): string {
  switch (availability) {
    case 'managed':
      return styles.badgeSuccess ?? ''
    case 'external':
      return styles.badgeInfo ?? ''
    case 'missing':
      return styles.badgeDanger ?? ''
    case 'text':
      return styles.badgePrimary ?? ''
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    'then' in value &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

function formatAnalysisIdTag(analysisId: string): string {
  if (analysisId.length <= 20) return analysisId
  return `${analysisId.slice(0, 6)}…${analysisId.slice(-6)}`
}

function serializeLineage(refs: readonly SampleLineageRef[] | undefined): string {
  if (!refs || refs.length === 0) return ''
  return JSON.stringify(refs.map((item) => [item.sampleId, item.relation, item.label]))
}

function buildSelectableSnapshots(sample: SampleContextRecord): readonly SampleStateSnapshot[] {
  const byVersion = new Map<number, SampleStateSnapshot>()
  for (const snap of sample.historicalSnapshots) {
    byVersion.set(snap.version, snap)
  }
  if (!byVersion.has(sample.currentVersion)) {
    byVersion.set(sample.currentVersion, {
      version: sample.currentVersion,
      stateLabel: sample.currentState,
      recordedAt: '',
    })
  }
  return Array.from(byVersion.values()).sort((a, b) => a.version - b.version)
}

type PendingConsumeToken = {
  readonly contextKey: string
  readonly sampleId: string
  readonly expectedVersion: number
  readonly stateAtOpen: string
  readonly codeAtOpen: string
  readonly labelAtOpen: string
  readonly upstreamBatchAtOpen: string | undefined
  readonly parentLineageAtOpen: string
}

type UncertainConsumeLock = {
  readonly contextKey: string
  readonly sampleId: string
  readonly expectedVersion: number
  readonly stateAtAttempt: string
  readonly codeAtAttempt: string
  readonly labelAtAttempt: string
}

type UncertainAnalysisSelection = {
  readonly targetKey: string
  readonly buttonText: string
  readonly stateSignature: string
}

type LiveConsumeContext = {
  readonly contextKey: string
  readonly isSampleMode: boolean
  readonly sample: SampleContextRecord | undefined
  readonly hasConfirmHandler: boolean
}

function isPendingConsumeValid(
  token: PendingConsumeToken,
  live: LiveConsumeContext,
): boolean {
  if (!live.isSampleMode || live.sample === undefined || !live.hasConfirmHandler) {
    return false
  }
  if (live.contextKey !== token.contextKey) return false
  if (canDisplaySampleConsumed(live.sample)) return false
  return (
    live.sample.sampleId === token.sampleId &&
    live.sample.currentVersion === token.expectedVersion &&
    live.sample.currentState === token.stateAtOpen &&
    live.sample.code === token.codeAtOpen &&
    live.sample.label === token.labelAtOpen &&
    live.sample.upstreamBatchLabel === token.upstreamBatchAtOpen &&
    serializeLineage(live.sample.parentSamples) === token.parentLineageAtOpen
  )
}

type AnalysisSelectorBlockProps = {
  readonly contextKey?: string | undefined
  readonly targetId: string
  readonly targetLabel: string
  readonly analyses: readonly AnalysisVersionItem[]
  readonly selectedAnalysisRef?: AnalysisVersionRef | null | undefined
  readonly selectedAnalysisVersion?: number | null | undefined
  readonly onSelectAnalysisVersion?:
    | ((measurementId: string, selection: AnalysisVersionRef) => void | Promise<void>)
    | undefined
  readonly onAnnounce: (message: string) => void
}

function AnalysisSelectorBlock({
  contextKey,
  targetId,
  targetLabel,
  analyses,
  selectedAnalysisRef,
  selectedAnalysisVersion,
  onSelectAnalysisVersion,
  onAnnounce,
}: AnalysisSelectorBlockProps) {
  const scopeKey = JSON.stringify([contextKey ?? '', targetId])

  const evaluation = useMemo(
    () =>
      evaluateAnalysisSelection({
        analyses,
        selectedAnalysisRef,
        selectedAnalysisVersion,
      }),
    [analyses, selectedAnalysisRef, selectedAnalysisVersion],
  )

  const refCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of evaluation.availableVersions) {
      const key = analysisVersionRefKey(item)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [evaluation.availableVersions])

  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey)
  const [pendingRefKey, setPendingRefKey] = useState<string | null>(null)
  const [uncertainSelection, setUncertainSelection] = useState<UncertainAnalysisSelection | null>(
    null,
  )
  const [selectionError, setSelectionError] = useState<{
    readonly kind: 'definite_rejection' | 'uncertain' | 'validation'
    readonly message: string
  } | null>(null)

  const mountedRef = useRef(true)
  const requestGenRef = useRef(0)
  const liveScopeKeyRef = useRef(scopeKey)

  const currentStateSignature = JSON.stringify([
    selectedAnalysisRef?.analysisId ?? null,
    selectedAnalysisRef?.version ?? null,
    selectedAnalysisVersion ?? null,
    evaluation.availableVersions.map((item) => analysisVersionRefKey(item)),
  ])

  const scopeChanged = trackedScopeKey !== scopeKey

  // Synchronous render-phase reset on context or target identity change.
  if (scopeChanged) {
    setTrackedScopeKey(scopeKey)
    setPendingRefKey(null)
    setUncertainSelection(null)
    setSelectionError(null)
  }

  // Clear uncertain-outcome lock automatically once the host refreshes selection/analysis state.
  if (
    !scopeChanged &&
    uncertainSelection !== null &&
    uncertainSelection.stateSignature !== currentStateSignature
  ) {
    setUncertainSelection(null)
    setSelectionError(null)
  }

  // Synchronous render-phase invalidation if handler was revoked or pending option vanished/duplicated.
  // Guarded on trackedScopeKey === scopeKey so context switches never flash an alert into Account B.
  const isPendingInvalid =
    trackedScopeKey === scopeKey &&
    pendingRefKey !== null &&
    (onSelectAnalysisVersion === undefined || (refCounts.get(pendingRefKey) ?? 0) !== 1)

  if (isPendingInvalid) {
    setPendingRefKey(null)
    setSelectionError({
      kind: 'validation',
      message: '分析版本列表或选择权限已变更，旧选择请求已失效，请重新确认。',
    })
  }

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestGenRef.current += 1
    }
  }, [])

  useLayoutEffect(() => {
    liveScopeKeyRef.current = scopeKey
    requestGenRef.current += 1
  }, [scopeKey])

  useLayoutEffect(() => {
    if (pendingRefKey === null) {
      requestGenRef.current += 1
    }
  }, [pendingRefKey, onSelectAnalysisVersion])

  if (evaluation.availableVersions.length === 0) {
    return <p className={styles.mutedText}>暂无分析版本记录。</p>
  }

  const distinctAnalysisCount = Object.keys(evaluation.latestByAnalysisId).length
  const safeTargetLabel = formatSafeDisplayText(targetLabel)

  function renderOptionDisplay(item: AnalysisVersionItem) {
    if (evaluation.hasMultipleAnalysisIds) {
      return (
        <>
          <bdi>{formatSafeDisplayText(formatAnalysisIdTag(item.analysisId))}</bdi> · v
          {item.version} · <bdi>{formatSafeDisplayText(item.label)}</bdi>
        </>
      )
    }
    return (
      <>
        v{item.version} · <bdi>{formatSafeDisplayText(item.label)}</bdi>
      </>
    )
  }

  function formatSafeButtonText(item: AnalysisVersionItem): string {
    const safeLabel = formatSafeDisplayText(item.label)
    if (evaluation.hasMultipleAnalysisIds) {
      return `${formatSafeDisplayText(formatAnalysisIdTag(item.analysisId))} · v${item.version} ${safeLabel}`
    }
    return `v${item.version} ${safeLabel}`
  }

  function handleSelectOption(item: AnalysisVersionItem) {
    if (!onSelectAnalysisVersion || pendingRefKey !== null || uncertainSelection !== null) return

    const selection: AnalysisVersionRef = {
      analysisId: item.analysisId,
      version: item.version,
    }
    const key = analysisVersionRefKey(selection)
    if ((refCounts.get(key) ?? 0) !== 1) {
      setSelectionError({
        kind: 'validation',
        message: '存在重复的分析对象与版本号，无法唯一确认采用项，系统未自动猜测。',
      })
      return
    }

    const buttonText = formatSafeButtonText(item)
    const gen = ++requestGenRef.current
    const stateSigAtSubmit = currentStateSignature
    setSelectionError(null)

    const handleFailure = (error: unknown) => {
      const failureKind = classifyMutationFailure(error)
      if (failureKind === 'definite_rejection') {
        setSelectionError({
          kind: 'definite_rejection',
          message: `选定分析版本「${buttonText}」被拒绝，当前采用版本未变更。`,
        })
        onAnnounce(`选定分析版本「${buttonText}」被拒绝，当前采用版本未变更。`)
        return
      }
      setUncertainSelection({
        targetKey: key,
        buttonText,
        stateSignature: stateSigAtSubmit,
      })
      setSelectionError({
        kind: 'uncertain',
        message: `选定分析版本「${buttonText}」未收到确认回执，当前无法判断服务端是否已保存，请勿假设成功或失败。请先刷新并核对最新分析状态，已锁定本轮选择以避免直接重发。`,
      })
      onAnnounce(`选定分析版本「${buttonText}」未收到确认回执，请先核对最新分析状态，已阻止直接重发。`)
    }

    let outcome: void | Promise<void>
    try {
      outcome = onSelectAnalysisVersion(targetId, selection)
    } catch (error) {
      handleFailure(error)
      return
    }

    if (isPromiseLike(outcome)) {
      setPendingRefKey(key)
      void Promise.resolve(outcome).then(
        () => {
          if (
            !mountedRef.current ||
            requestGenRef.current !== gen ||
            liveScopeKeyRef.current !== scopeKey
          ) {
            return
          }
          setPendingRefKey(null)
          onAnnounce(`已收到「${safeTargetLabel}」分析版本选择回执：${buttonText}。`)
        },
        (error) => {
          if (
            !mountedRef.current ||
            requestGenRef.current !== gen ||
            liveScopeKeyRef.current !== scopeKey
          ) {
            return
          }
          setPendingRefKey(null)
          handleFailure(error)
        },
      )
      return
    }

    onAnnounce(`已收到「${safeTargetLabel}」分析版本选择回执：${buttonText}。`)
  }

  return (
    <div className={styles.list} data-testid={`analysis-block-${targetId}`}>
      {evaluation.status === 'ambiguous' ? (
        <div
          role="alert"
          className={`${styles.banner} ${styles.bannerDanger}`}
          data-analysis-status="ambiguous"
          data-testid={`analysis-ambiguous-banner-${targetId}`}
        >
          <p className={styles.bannerTitle}>
            <FailedAlertIcon size={16} /> 分析版本选择存在歧义 — 未自动猜测采用项
          </p>
          <p className={styles.bannerText}>
            分析版本选择存在歧义（多个分析对象拥有相同版本号），系统未自动猜测采用项，请明确点选完整分析对象与版本。
          </p>
        </div>
      ) : evaluation.status === 'unselected' ? (
        <div
          className={`${styles.banner} ${styles.bannerAmber}`}
          data-analysis-status="unselected"
        >
          <p className={styles.bannerTitle}>
            未选定采用版本 — 不默认把最后一次处理当作最终结论
          </p>
          <p className={styles.bannerText}>
            {evaluation.latest !== null ? (
              <>
                当前共有 {evaluation.availableVersions.length} 个分析版本（最新为 v
                {evaluation.latest.version} ·{' '}
                <bdi>{formatSafeDisplayText(evaluation.latest.label)}</bdi>
                ），请明确点击选定最终采用版本。
              </>
            ) : (
              `当前共有 ${distinctAnalysisCount} 个分析对象、${evaluation.availableVersions.length} 个分析版本，请明确点击选定完整分析对象与版本。`
            )}
          </p>
        </div>
      ) : evaluation.status === 'confirmed' && evaluation.selected !== null ? (
        <div
          className={`${styles.banner} ${styles.bannerSuccess}`}
          data-analysis-status="confirmed"
        >
          <p className={styles.bannerTitle}>
            已选定采用版本：{renderOptionDisplay(evaluation.selected)}
          </p>
        </div>
      ) : evaluation.status === 'newer_available' &&
        evaluation.selected !== null &&
        evaluation.latest !== null ? (
        <div
          className={`${styles.banner} ${styles.bannerInfo}`}
          data-analysis-status="newer_available"
        >
          <p className={styles.bannerTitle}>
            当前采用 {renderOptionDisplay(evaluation.selected)}（存在更新版本{' '}
            {renderOptionDisplay(evaluation.latest)}）
          </p>
          <p className={styles.bannerText}>
            系统保留已明确选定的版本，不会自动将较新的处理版本替换为最终结论。
          </p>
        </div>
      ) : (
        <div
          className={`${styles.banner} ${styles.bannerDanger}`}
          data-analysis-status="invalid_selection"
        >
          <p className={styles.bannerTitle}>
            已选分析版本{' '}
            {selectedAnalysisRef !== null && selectedAnalysisRef !== undefined ? (
              <>
                <bdi>{formatSafeDisplayText(formatAnalysisIdTag(selectedAnalysisRef.analysisId))}</bdi>{' '}
                · v{selectedAnalysisRef.version}
              </>
            ) : (
              `v${String(selectedAnalysisVersion)}`
            )}{' '}
            不在可用版本列表中
          </p>
          <p className={styles.bannerText}>请从下方有效分析版本中重新明确选定。</p>
        </div>
      )}

      {pendingRefKey !== null ? (
        <div
          role="status"
          aria-live="polite"
          className={`${styles.banner} ${styles.bannerInfo}`}
          data-testid={`analysis-pending-${targetId}`}
        >
          <p className={styles.bannerText}>正在提交分析版本选择，等待回执…</p>
        </div>
      ) : null}

      {selectionError !== null ? (
        <div
          role="alert"
          className={`${styles.banner} ${
            selectionError.kind === 'uncertain' ? styles.bannerAmber : styles.bannerDanger
          }`}
          data-testid={`analysis-error-${targetId}`}
          data-outcome-status={selectionError.kind}
        >
          <p className={styles.bannerTitle}>
            <FailedAlertIcon size={16} />{' '}
            {selectionError.kind === 'uncertain'
              ? '分析版本选择结果待核对'
              : '分析版本选择未完成'}
          </p>
          <p className={styles.bannerText}>{selectionError.message}</p>
        </div>
      ) : null}

      {!onSelectAnalysisVersion ? (
        <p className={styles.mutedText}>当前为只读视图，未提供分析版本选择操作。</p>
      ) : null}

      <ul role="list" className={styles.analysisList}>
        {evaluation.availableVersions.map((item, itemIndex) => {
          const itemKey = analysisVersionRefKey(item)
          const isDuplicateRef = (refCounts.get(itemKey) ?? 0) > 1
          const isSelected =
            evaluation.selected !== null &&
            evaluation.selected.analysisId === item.analysisId &&
            evaluation.selected.version === item.version
          const latestInGroup = Object.hasOwn(evaluation.latestByAnalysisId, item.analysisId)
            ? (evaluation.latestByAnalysisId[item.analysisId] ?? null)
            : null
          const isLatest = latestInGroup !== null && latestInGroup.version === item.version
          const isPendingItem = pendingRefKey === itemKey
          const buttonSafeText = formatSafeButtonText(item)
          const accessibleLabel = evaluation.hasMultipleAnalysisIds
            ? `${buttonSafeText}（分析对象 ${formatSafeDisplayText(item.analysisId)}，${safeTargetLabel}）`
            : `${buttonSafeText}（${safeTargetLabel}）`

          return (
            <li
              key={`${itemKey}-${itemIndex}`}
              className={`${styles.analysisOptionCard} ${
                isSelected ? styles.analysisOptionSelected : ''
              }`}
              data-analysis-id={item.analysisId}
              data-analysis-version={item.version}
            >
              <div className={styles.itemCardRow}>
                <button
                  type="button"
                  className={`${styles.button} ${isSelected ? styles.buttonActive : ''}`}
                  aria-pressed={isSelected}
                  aria-label={accessibleLabel}
                  disabled={
                    !onSelectAnalysisVersion ||
                    pendingRefKey !== null ||
                    uncertainSelection !== null ||
                    isDuplicateRef
                  }
                  onClick={() => handleSelectOption(item)}
                >
                  {isSelected ? <SyncedCheckIcon size={16} /> : null}
                  <span>
                    {evaluation.hasMultipleAnalysisIds ? (
                      <>
                        <bdi>{formatSafeDisplayText(formatAnalysisIdTag(item.analysisId))}</bdi> · v
                        {item.version} <bdi>{formatSafeDisplayText(item.label)}</bdi>
                      </>
                    ) : (
                      <>
                        v{item.version} <bdi>{formatSafeDisplayText(item.label)}</bdi>
                      </>
                    )}
                  </span>
                </button>
                <div className={styles.badgeRow}>
                  {evaluation.hasMultipleAnalysisIds ? (
                    <span className={`${styles.badge} ${styles.badgeCode}`}>
                      <span>
                        分析：<bdi>{formatSafeDisplayText(formatAnalysisIdTag(item.analysisId))}</bdi>
                      </span>
                    </span>
                  ) : null}
                  {isPendingItem ? (
                    <span className={`${styles.badge} ${styles.badgeInfo}`}>等待回执…</span>
                  ) : null}
                  {isSelected ? (
                    <span className={`${styles.badge} ${styles.badgeSuccess}`}>已采用</span>
                  ) : null}
                  {isDuplicateRef ? (
                    <span className={`${styles.badge} ${styles.badgeDanger}`}>
                      重复标识（存在歧义）
                    </span>
                  ) : null}
                  {isLatest ? (
                    <span className={`${styles.badge} ${styles.badgeMuted}`}>
                      {evaluation.hasMultipleAnalysisIds ? '该分析最新' : '最新处理'}
                    </span>
                  ) : null}
                  <span className={styles.mutedText}>
                    生成于 {formatTimestampText(item.createdAt)}
                  </span>
                </div>
              </div>
              {item.summary ? (
                <p className={styles.bodyText}>
                  <bdi>{formatSafeDisplayText(item.summary)}</bdi>
                </p>
              ) : null}
              {item.sourceFileLabels && item.sourceFileLabels.length > 0 ? (
                <div className={styles.badgeRow}>
                  <span className={styles.mutedText}>处理输入原件：</span>
                  {item.sourceFileLabels.map((fileLabel, fileIndex) => (
                    <span
                      key={`${itemKey}-file-${fileIndex}`}
                      className={`${styles.badge} ${styles.mono}`}
                    >
                      <bdi>{formatSafeDisplayText(fileLabel)}</bdi>
                    </span>
                  ))}
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

type TracePathListProps = {
  readonly paths: readonly ReverseTracePathView[]
  readonly testId: string
  readonly pathLabelPrefix: string
  readonly onSelectTraceNode?: ((ref: TraceRef) => void) | undefined
  readonly onAnnounce: (message: string) => void
}

function TracePathList({
  paths,
  testId,
  pathLabelPrefix,
  onSelectTraceNode,
  onAnnounce,
}: TracePathListProps) {
  return (
    <ol role="list" className={styles.tracePathList} data-testid={testId}>
      {paths.map((path, pathIndex) => (
        <li
          key={path.pathId}
          className={styles.tracePathCard}
          data-testid={`trace-path-${path.pathId}`}
          data-trace-direction={path.direction ?? 'upstream'}
        >
          <div className={styles.itemCardRow}>
            <h4 className={styles.itemTitle}>
              {pathLabelPrefix} {pathIndex + 1}
            </h4>
            <span className={styles.mutedText}>{path.steps.length} 个节点</span>
          </div>
          <ol role="list" className={styles.traceSteps}>
            {path.steps.map((step, stepIndex) => {
              const isMissing = step.availability === 'missing'
              const kindLabel = formatTraceNodeKind(step.ref.kind)
              const stepKey = `${path.pathId}-${traceRefKey(step.ref)}-${stepIndex}`
              const safeStepLabel = formatSafeDisplayText(step.label)
              const safeStepState = step.state ? formatSafeDisplayText(step.state) : undefined
              const safeEdgeRole = step.edgeRoleFromPrev
                ? formatSafeDisplayText(step.edgeRoleFromPrev)
                : undefined
              const stateSuffix = safeStepState ? ` ${safeStepState}` : ''
              const availabilitySuffix = step.availability
                ? ` ${formatAvailabilityLabel(step.availability)}`
                : ''
              const roleSuffix = safeEdgeRole ? `，经由：${safeEdgeRole}` : ''

              return (
                <li
                  key={stepKey}
                  className={styles.traceStepItem}
                  data-trace-kind={step.ref.kind}
                  data-trace-availability={step.availability ?? ''}
                >
                  {safeEdgeRole ? (
                    <span className={styles.traceEdgeRole}>
                      <span aria-hidden="true">→</span>
                      <bdi>{safeEdgeRole}</bdi>
                      <span aria-hidden="true">→</span>
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className={`${styles.traceNodeBtn} ${
                      isMissing ? styles.traceNodeMissing : ''
                    }`}
                    aria-label={`${safeStepLabel}（${kindLabel} v${step.ref.version}${stateSuffix}${availabilitySuffix}${roleSuffix}）`}
                    disabled={!onSelectTraceNode}
                    onClick={() => {
                      if (!onSelectTraceNode) return
                      try {
                        onSelectTraceNode(step.ref)
                      } catch {
                        onAnnounce(`选择追溯节点「${safeStepLabel}」失败。`)
                        return
                      }
                      onAnnounce(
                        `已选择追溯节点：${safeStepLabel}（${kindLabel} v${step.ref.version}）。`,
                      )
                    }}
                  >
                    <span className={`${styles.badge} ${styles.badgeMuted}`}>{kindLabel}</span>
                    <bdi>{safeStepLabel}</bdi>
                    <span className={styles.mono}>v{step.ref.version}</span>
                    {safeStepState ? (
                      <span className={`${styles.badge} ${styles.badgeWarning}`}>
                        <bdi>{safeStepState}</bdi>
                      </span>
                    ) : null}
                    {step.availability ? (
                      <span
                        className={`${styles.badge} ${availabilityBadgeClass(
                          step.availability,
                        )}`}
                      >
                        {formatAvailabilityLabel(step.availability)}
                      </span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ol>
        </li>
      ))}
    </ol>
  )
}

type ReverseTracePanelProps = {
  readonly data: ReverseTraceSectionData
  readonly onSelectTraceNode?: ((ref: TraceRef) => void) | undefined
  readonly onAnnounce: (message: string) => void
}

function ReverseTracePanel({ data, onSelectTraceNode, onAnnounce }: ReverseTracePanelProps) {
  const headingId = useId()

  const upstreamPaths = data.paths
  const downstreamPaths = data.downstreamPaths ?? []
  const rootKey = traceRefKey(data.root)
  const isTrivialSingleRootUpstream =
    upstreamPaths.length === 1 &&
    upstreamPaths[0]!.steps.length === 1 &&
    traceRefKey(upstreamPaths[0]!.steps[0]!.ref) === rootKey &&
    downstreamPaths.length > 0

  const displayUpstreamPaths = isTrivialSingleRootUpstream ? [] : upstreamPaths
  const totalDisplayedPaths = displayUpstreamPaths.length + downstreamPaths.length
  const hasMultipleCompleteBranches =
    !data.truncated && (displayUpstreamPaths.length > 1 || downstreamPaths.length > 1)

  return (
    <section
      className={styles.card}
      aria-labelledby={headingId}
      data-testid="reverse-trace-section"
      data-trace-root={rootKey}
    >
      <div className={styles.cardHeader}>
        <div className={styles.headingGroup}>
          <h3 id={headingId} className={styles.sectionTitle}>
            文件与上游反向追溯
          </h3>
          <p className={styles.mutedText}>
            追溯起点：<bdi>{formatSafeDisplayText(data.rootLabel)}</bdi>（
            {formatTraceNodeKind(data.root.kind)} · v{data.root.version}）
          </p>
        </div>
        <div className={styles.badgeRow}>
          <span className={`${styles.badge} ${styles.badgePrimary}`}>
            共 {totalDisplayedPaths} 条有效路径
          </span>
          {data.truncated ? (
            <span
              className={`${styles.badge} ${styles.badgeWarning}`}
              data-testid="reverse-trace-completeness-badge"
            >
              部分链路（已截断）
            </span>
          ) : hasMultipleCompleteBranches ? (
            <span
              className={`${styles.badge} ${styles.badgeInfo}`}
              data-testid="reverse-trace-completeness-badge"
            >
              多分支完整链路
            </span>
          ) : null}
        </div>
      </div>

      {data.truncated ? (
        <div
          role="alert"
          className={`${styles.banner} ${styles.bannerAmber}`}
          data-testid="reverse-trace-truncated-banner"
        >
          <p className={styles.bannerTitle}>
            <FailedAlertIcon size={16} /> 部分追溯结果（已截断）
          </p>
          <p className={styles.bannerText}>
            当前上游或关联链路超出返回上限，下方仅展示已截取的部分有效路径，并不代表上游已到终点。
          </p>
        </div>
      ) : null}

      {displayUpstreamPaths.length === 0 && downstreamPaths.length === 0 ? (
        <p className={styles.mutedText}>当前起点暂无可展开的上游或关联追溯路径。</p>
      ) : null}

      {displayUpstreamPaths.length > 0 ? (
        <div className={styles.traceSubSection}>
          {downstreamPaths.length > 0 ? (
            <h4 className={styles.traceSubTitle}>上游反向追溯路径</h4>
          ) : null}
          <TracePathList
            paths={displayUpstreamPaths}
            testId="reverse-trace-paths"
            pathLabelPrefix="路径"
            onSelectTraceNode={onSelectTraceNode}
            onAnnounce={onAnnounce}
          />
        </div>
      ) : downstreamPaths.length > 0 ? (
        <p className={styles.mutedText}>
          {data.truncated
            ? '当前快照边界内未收录上游来源路径（快照已截断，不可推断为全局最上游节点），下方展示下游关联链。'
            : '当前起点无上游来源路径（起点即当前最上游节点），下方展示下游关联链。'}
        </p>
      ) : null}

      {downstreamPaths.length > 0 ? (
        <div
          className={styles.traceSubSection}
          data-testid="reverse-trace-downstream-section"
        >
          <h4 className={styles.traceSubTitle}>下游关联链</h4>
          <TracePathList
            paths={downstreamPaths}
            testId="reverse-trace-downstream-paths"
            pathLabelPrefix="下游链路"
            onSelectTraceNode={onSelectTraceNode}
            onAnnounce={onAnnounce}
          />
        </div>
      ) : null}
    </section>
  )
}

type NoSampleObservationCardProps = {
  readonly contextKey?: string | undefined
  readonly entry: NoSampleObservationEntry
  readonly onSelectAnalysisVersion?:
    | ((measurementId: string, selection: AnalysisVersionRef) => void | Promise<void>)
    | undefined
  readonly onAnnounce: (message: string) => void
}

function NoSampleObservationCard({
  contextKey,
  entry,
  onSelectAnalysisVersion,
  onAnnounce,
}: NoSampleObservationCardProps) {
  const orderedPhotos = useMemo(() => sortPhotosPreservingOrder(entry.photos), [entry.photos])

  return (
    <li className={styles.itemCard} data-testid={`no-sample-observation-${entry.observationId}`}>
      <div className={styles.itemCardRow}>
        <div className={styles.badgeRow}>
          <span className={`${styles.badge} ${styles.badgeInfo}`}>
            {formatNoSampleObservationKind(entry.kind)}
          </span>
          <h4 className={styles.itemTitle}>
            <bdi>{formatSafeDisplayText(entry.label)}</bdi>
          </h4>
        </div>
        {entry.runLabel ? (
          <span className={`${styles.badge} ${styles.badgeCode}`}>
            <bdi>{formatSafeDisplayText(entry.runLabel)}</bdi>
          </span>
        ) : null}
      </div>

      <div className={styles.metaGrid}>
        <span className={styles.metaItem}>
          <span className={styles.metaLabel}>站点 / 配置：</span>
          <bdi>{formatSafeDisplayText(entry.siteOrConfigLabel)}</bdi>
        </span>
        <span className={styles.metaItem}>
          <span className={styles.metaLabel}>发生时间：</span>
          <span>{formatOccurredSpec(entry.occurred)}</span>
        </span>
      </div>

      {entry.note ? (
        <p className={styles.bodyText}>
          <bdi>{formatSafeDisplayText(entry.note)}</bdi>
        </p>
      ) : null}

      {orderedPhotos.length > 0 ? (
        <div className={styles.list}>
          <p className={styles.mutedText}>
            关联多图原件（严格按原始采集顺序排列，共 {orderedPhotos.length} 张）：
          </p>
          <ol
            role="list"
            className={styles.photoList}
            data-testid={`ordered-photos-${entry.observationId}`}
          >
            {orderedPhotos.map((photo) => (
              <li
                key={photo.photoId}
                className={styles.photoCard}
                data-order-index={photo.orderIndex}
              >
                <div className={styles.photoHeader}>
                  <div className={styles.badgeRow}>
                    <span className={`${styles.badge} ${styles.badgeCode}`}>
                      #{photo.sequenceNumber}
                    </span>
                    <span className={styles.mono}>
                      <bdi>{formatSafeDisplayText(photo.filename)}</bdi>
                    </span>
                  </div>
                  <span
                    className={`${styles.badge} ${availabilityBadgeClass(photo.availability)}`}
                  >
                    {formatAvailabilityLabel(photo.availability)}
                  </span>
                </div>
                <dl className={styles.photoTimestamps}>
                  <div className={styles.photoTimestampPair}>
                    <dt>采集</dt>
                    <dd>{photo.capturedLabel}</dd>
                  </div>
                  <div className={styles.photoTimestampPair}>
                    <dt>发生</dt>
                    <dd>{photo.occurredLabel}</dd>
                  </div>
                  <div className={styles.photoTimestampPair}>
                    <dt>同步</dt>
                    <dd>{photo.syncedLabel}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {entry.analyses && entry.analyses.length > 0 ? (
        <AnalysisSelectorBlock
          contextKey={contextKey}
          targetId={entry.observationId}
          targetLabel={entry.label}
          analyses={entry.analyses}
          selectedAnalysisRef={entry.selectedAnalysisRef}
          selectedAnalysisVersion={entry.selectedAnalysisVersion}
          onSelectAnalysisVersion={onSelectAnalysisVersion}
          onAnnounce={onAnnounce}
        />
      ) : null}
    </li>
  )
}

export function SamplesView({
  mode,
  contextKey: explicitContextKey,
  sample,
  noSampleTask,
  reverseTrace,
  pinnedVersion = null,
  onPinVersion,
  onSelectAnalysisVersion,
  onSelectTraceNode,
  onConfirmConsume,
  onSelectUsage,
}: SamplesViewProps) {
  const isSampleMode = mode === 'sample' && sample !== undefined
  const isSampleMissing = mode === 'sample' && sample === undefined
  const contextKey = JSON.stringify([
    explicitContextKey === undefined ? 'none' : typeof explicitContextKey,
    explicitContextKey === undefined
      ? ''
      : Object.is(explicitContextKey, -0)
        ? '-0'
        : String(explicitContextKey),
    isSampleMode ? 'sample' : isSampleMissing ? 'sample_missing' : 'no_sample',
    isSampleMode ? sample.sampleId : isSampleMissing ? '' : (noSampleTask?.taskId ?? ''),
  ])

  const [trackedContextKey, setTrackedContextKey] = useState(contextKey)
  const [pendingConsume, setPendingConsume] = useState<PendingConsumeToken | null>(null)
  const [consumeSubmitting, setConsumeSubmitting] = useState(false)
  const [uncertainConsumeLock, setUncertainConsumeLock] = useState<UncertainConsumeLock | null>(
    null,
  )
  const [consumeError, setConsumeError] = useState<{
    readonly kind: 'definite_rejection' | 'uncertain'
    readonly message: string
  } | null>(null)
  const [consumeInvalidatedNotice, setConsumeInvalidatedNotice] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')

  const mountedRef = useRef(true)
  const consumeGenRef = useRef(0)
  const liveConsumeCheckRef = useRef<LiveConsumeContext>({
    contextKey,
    isSampleMode,
    sample,
    hasConfirmHandler: onConfirmConsume !== undefined,
  })

  const liveConsumeContext: LiveConsumeContext = {
    contextKey,
    isSampleMode,
    sample,
    hasConfirmHandler: onConfirmConsume !== undefined,
  }

  const contextChanged = trackedContextKey !== contextKey
  const isUncertainConsumeStillActive =
    !contextChanged &&
    uncertainConsumeLock !== null &&
    isSampleMode &&
    sample !== undefined &&
    !canDisplaySampleConsumed(sample) &&
    sample.sampleId === uncertainConsumeLock.sampleId &&
    sample.currentVersion === uncertainConsumeLock.expectedVersion &&
    sample.currentState === uncertainConsumeLock.stateAtAttempt
  const isPendingConsumeInvalid =
    !contextChanged &&
    pendingConsume !== null &&
    !isPendingConsumeValid(pendingConsume, liveConsumeContext)

  // Synchronous render-phase context switch & invalidation handling (StrictMode pure).
  // Context switch runs first so Account/Sample A notices never bleed into Account/Sample B.
  if (contextChanged) {
    setTrackedContextKey(contextKey)
    setPendingConsume(null)
    setConsumeSubmitting(false)
    setUncertainConsumeLock(null)
    setConsumeError(null)
    setConsumeInvalidatedNotice(null)
    setAnnouncement('')
  } else {
    if (uncertainConsumeLock !== null && !isUncertainConsumeStillActive) {
      setUncertainConsumeLock(null)
    }
    if (isPendingConsumeInvalid) {
      setPendingConsume(null)
      setConsumeSubmitting(false)
      setConsumeError(null)
      setConsumeInvalidatedNotice(
        '样品版本、状态、来源或确认权限已变更，旧确认已废弃，请核对最新状态后重新确认。',
      )
      setAnnouncement('样品版本、状态或确认权限已变更，旧确认已废弃，请核对最新状态后重新确认。')
    }
  }

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      consumeGenRef.current += 1
    }
  }, [])

  useLayoutEffect(() => {
    consumeGenRef.current += 1
  }, [contextKey])

  useLayoutEffect(() => {
    liveConsumeCheckRef.current = {
      contextKey,
      isSampleMode,
      sample,
      hasConfirmHandler: onConfirmConsume !== undefined,
    }
    if (pendingConsume === null) {
      consumeGenRef.current += 1
    }
  }, [contextKey, isSampleMode, sample, onConfirmConsume, pendingConsume])

  const sampleHeadingRef = useRef<HTMLHeadingElement>(null)
  const consumeTriggerRef = useRef<HTMLButtonElement>(null)
  const cancelConsumeBtnRef = useRef<HTMLButtonElement>(null)

  const mainHeadingId = useId()
  const pinHeadingId = useId()
  const usagesHeadingId = useId()
  const timelineHeadingId = useId()
  const measurementsHeadingId = useId()
  const observationsHeadingId = useId()

  const invalidatedBanner =
    consumeInvalidatedNotice !== null ? (
      <div
        role="alert"
        className={`${styles.banner} ${styles.bannerAmber}`}
        data-testid="consume-invalidated-notice"
      >
        <p className={styles.bannerTitle}>
          <FailedAlertIcon size={16} /> 旧消耗确认已废弃
        </p>
        <p className={styles.bannerText}>{consumeInvalidatedNotice}</p>
      </div>
    ) : null

  // Dedicated state when mode="sample" but sample details are missing/unloaded.
  // Never misclassify as a no-sample task and never display stale reverse traces.
  if (isSampleMissing) {
    return (
      <div className={styles.root} data-testid="samples-view" data-view-mode="sample_missing">
        <div role="status" aria-live="polite" className={styles.liveRegion}>
          {announcement}
        </div>

        {invalidatedBanner}

        <section
          className={styles.card}
          aria-labelledby={mainHeadingId}
          data-testid="sample-missing-state"
        >
          <div className={`${styles.banner} ${styles.bannerAmber}`}>
            <p className={styles.bannerTitle}>
              <FailedAlertIcon size={16} /> 缺少样品详情（未误判为无样品任务）
            </p>
            <p className={styles.bannerText}>
              当前未提供样品详情（未加载或缺失），系统不会将其误判为无样品任务，也已隐藏旧追溯链路以避免错配。
            </p>
          </div>
          <div className={styles.headingGroup}>
            <h2 id={mainHeadingId} className={styles.pageTitle}>
              样品上下文待加载
            </h2>
            <p className={styles.mutedText}>
              请确认目标样品记录是否已同步或重新选择有效样品后再查看状态与追溯链路。
            </p>
          </div>
        </section>
      </div>
    )
  }

  // Explicit no-sample task mode (AC19 / AC20).
  if (!isSampleMode) {
    // Guard against stale sample traces when switching from sample mode to no_sample mode.
    const effectiveTrace: ReverseTraceSectionData | undefined =
      noSampleTask === undefined
        ? undefined
        : reverseTrace !== undefined && !traceContainsSampleNode(reverseTrace)
          ? reverseTrace
          : noSampleTask.reverseTrace !== undefined &&
              !traceContainsSampleNode(noSampleTask.reverseTrace)
            ? noSampleTask.reverseTrace
            : undefined

    return (
      <div className={styles.root} data-testid="samples-view" data-view-mode="no_sample">
        <div role="status" aria-live="polite" className={styles.liveRegion}>
          {announcement}
        </div>

        {invalidatedBanner}

        <section
          className={styles.card}
          aria-labelledby={mainHeadingId}
          data-testid="no-sample-context-section"
        >
          <div
            className={`${styles.banner} ${styles.bannerInfo}`}
            data-testid="no-sample-context-banner"
          >
            <p className={styles.bannerTitle}>无样品任务上下文</p>
            <p className={styles.bannerText}>
              本任务不含实体样品，按配置/站点与原件上下文追溯，不补造样品节点
            </p>
          </div>

          {noSampleTask ? (
            <div className={styles.cardHeader}>
              <div className={styles.headingGroup}>
                <h2 id={mainHeadingId} className={styles.pageTitle}>
                  <bdi>{formatSafeDisplayText(noSampleTask.title)}</bdi>
                </h2>
                <p className={styles.mutedText}>
                  <bdi>{formatSafeDisplayText(noSampleTask.reason)}</bdi>
                </p>
              </div>
              <div className={styles.badgeRow}>
                <span className={`${styles.badge} ${styles.badgePrimary}`}>
                  <span>
                    站点 / 配置：<bdi>{formatSafeDisplayText(noSampleTask.siteOrConfigName)}</bdi>
                  </span>
                </span>
                <span className={`${styles.badge} ${styles.badgeMuted}`}>
                  {noSampleTask.observations.length} 条记录
                </span>
              </div>
            </div>
          ) : (
            <div className={styles.headingGroup}>
              <h2 id={mainHeadingId} className={styles.pageTitle}>
                无样品任务上下文
              </h2>
              <p className={styles.mutedText}>
                当前未关联实体样品，也未传入具体观测任务详情；系统不会自动补造空白样品记录，也不会显示旧追溯链路。
              </p>
            </div>
          )}
        </section>

        {noSampleTask ? (
          <section className={styles.card} aria-labelledby={observationsHeadingId}>
            <div className={styles.cardHeader}>
              <h3 id={observationsHeadingId} className={styles.sectionTitle}>
                观测与计算记录
              </h3>
              <span className={styles.mutedText}>
                按原始配置、运行与多图采集顺序保留上下文
              </span>
            </div>

            {noSampleTask.observations.length === 0 ? (
              <p className={styles.mutedText}>当前无样品任务尚无观测或计算记录。</p>
            ) : (
              <ul role="list" className={styles.list}>
                {noSampleTask.observations.map((entry) => (
                  <NoSampleObservationCard
                    key={`${contextKey}:${entry.observationId}`}
                    contextKey={contextKey}
                    entry={entry}
                    onSelectAnalysisVersion={onSelectAnalysisVersion}
                    onAnnounce={setAnnouncement}
                  />
                ))}
              </ul>
            )}
          </section>
        ) : null}

        {effectiveTrace ? (
          <ReverseTracePanel
            data={effectiveTrace}
            onSelectTraceNode={onSelectTraceNode}
            onAnnounce={setAnnouncement}
          />
        ) : null}
      </div>
    )
  }

  const activeSample: SampleContextRecord = sample
  const resolvedSnapshot = resolvePinnedSampleSnapshot(activeSample, pinnedVersion)
  const selectableSnapshots = buildSelectableSnapshots(activeSample)
  const usageSummary = detectRepeatedSampleUsages(activeSample.usages)
  const confirmedConsumed = canDisplaySampleConsumed(activeSample)
  const unconfirmedConsumePending = activeSample.consumed === true && !confirmedConsumed
  const hasParents = (activeSample.parentSamples?.length ?? 0) > 0
  const hasChildren = (activeSample.childSamples?.length ?? 0) > 0
  const canConfirmConsume = !confirmedConsumed && onConfirmConsume !== undefined

  function handlePinVersion(version: number | null) {
    if (!onPinVersion) return
    try {
      onPinVersion(version)
    } catch {
      setAnnouncement('切换样品历史状态失败，当前视图未变更。')
      return
    }
    if (version === null) {
      setAnnouncement(
        `已返回当前状态：v${activeSample.currentVersion} ${formatSafeDisplayText(activeSample.currentState)}。`,
      )
    } else {
      const target = resolvePinnedSampleSnapshot(activeSample, version)
      setAnnouncement(
        `已切换查看样品状态：v${target.version} ${formatSafeDisplayText(target.stateLabel)}。`,
      )
    }
  }

  function handleJumpUsage(usage: SampleUsageRef) {
    if (!onSelectUsage && !onPinVersion) return
    try {
      onSelectUsage?.(usage)
      onPinVersion?.(usage.sampleVersion)
    } catch {
      setAnnouncement('切换到该次运行的历史状态失败，当前视图未变更。')
      return
    }
    const safeRunLabel = formatSafeDisplayText(usage.runLabel)
    const safeStateAtUse = formatSafeDisplayText(usage.stateAtUse)
    if (onPinVersion) {
      setAnnouncement(
        `已回到 ${safeRunLabel} 使用时的样品历史状态：v${usage.sampleVersion} ${safeStateAtUse}。`,
      )
    } else if (onSelectUsage) {
      setAnnouncement(
        `已选择运行使用记录：${safeRunLabel}（v${usage.sampleVersion} ${safeStateAtUse}）。`,
      )
    }
  }

  function handleOpenConsumeDialog() {
    if (!canConfirmConsume || isUncertainConsumeStillActive) return
    setConsumeInvalidatedNotice(null)
    setConsumeError(null)
    setConsumeSubmitting(false)
    setPendingConsume({
      contextKey,
      sampleId: activeSample.sampleId,
      expectedVersion: activeSample.currentVersion,
      stateAtOpen: activeSample.currentState,
      codeAtOpen: activeSample.code,
      labelAtOpen: activeSample.label,
      upstreamBatchAtOpen: activeSample.upstreamBatchLabel,
      parentLineageAtOpen: serializeLineage(activeSample.parentSamples),
    })
  }

  function handleCloseConsumeDialog() {
    if (consumeSubmitting) return
    setPendingConsume(null)
    setConsumeError(null)
  }

  function handleSubmitConsume() {
    if (
      consumeSubmitting ||
      pendingConsume === null ||
      !onConfirmConsume ||
      isUncertainConsumeStillActive
    ) {
      return
    }
    const token = pendingConsume

    // Re-verify live validity right before invoking the callback.
    if (
      !isPendingConsumeValid(token, liveConsumeContext) ||
      !isPendingConsumeValid(token, liveConsumeCheckRef.current)
    ) {
      setPendingConsume(null)
      setConsumeSubmitting(false)
      setConsumeError(null)
      setConsumeInvalidatedNotice(
        '样品版本、状态、来源或确认权限已变更，旧确认已废弃，请核对最新状态后重新确认。',
      )
      setAnnouncement('样品版本、状态或确认权限已变更，旧确认已废弃，请核对最新状态后重新确认。')
      return
    }

    const request: ConfirmConsumeRequest = {
      sampleId: token.sampleId,
      expectedVersion: token.expectedVersion,
    }
    const gen = ++consumeGenRef.current
    setConsumeError(null)

    const handleConsumeFailure = (error: unknown) => {
      const failureKind = classifyMutationFailure(error)
      setConsumeSubmitting(false)
      if (failureKind === 'definite_rejection') {
        setConsumeError({
          kind: 'definite_rejection',
          message: '消耗确认被拒绝，样品状态未变更。请核对后重试或取消。',
        })
        setAnnouncement('消耗确认被拒绝，样品状态未变更。')
        return
      }
      setUncertainConsumeLock({
        contextKey: token.contextKey,
        sampleId: token.sampleId,
        expectedVersion: token.expectedVersion,
        stateAtAttempt: token.stateAtOpen,
        codeAtAttempt: token.codeAtOpen,
        labelAtAttempt: token.labelAtOpen,
      })
      setConsumeError({
        kind: 'uncertain',
        message:
          '未收到消耗确认回执，当前无法判断服务端是否已写入，请勿假设成功或失败。请先刷新并核对最新样品状态，已锁定本轮提交以避免直接重发。',
      })
      setAnnouncement('未收到消耗确认回执，无法判断是否已写入，请先核对最新样品状态，已阻止直接重发。')
    }

    let outcome: void | Promise<void>
    try {
      outcome = onConfirmConsume(request)
    } catch (error) {
      handleConsumeFailure(error)
      return
    }

    if (isPromiseLike(outcome)) {
      setConsumeSubmitting(true)
      void Promise.resolve(outcome).then(
        () => {
          if (
            !mountedRef.current ||
            consumeGenRef.current !== gen ||
            !isPendingConsumeValid(token, liveConsumeCheckRef.current)
          ) {
            return
          }
          setPendingConsume(null)
          setConsumeSubmitting(false)
          setUncertainConsumeLock(null)
          setConsumeError(null)
          setAnnouncement(
            `已收到样品 ${formatSafeDisplayText(token.codeAtOpen)}（v${token.expectedVersion}）的消耗确认回执。`,
          )
        },
        (error) => {
          if (
            !mountedRef.current ||
            consumeGenRef.current !== gen ||
            !isPendingConsumeValid(token, liveConsumeCheckRef.current)
          ) {
            return
          }
          handleConsumeFailure(error)
        },
      )
      return
    }

    setPendingConsume(null)
    setConsumeSubmitting(false)
    setUncertainConsumeLock(null)
    setConsumeError(null)
    setAnnouncement(
      `已收到样品 ${formatSafeDisplayText(token.codeAtOpen)}（v${token.expectedVersion}）的消耗确认回执。`,
    )
  }

  const dialogOpen = pendingConsume !== null && !isPendingConsumeInvalid && canConfirmConsume

  return (
    <div
      className={styles.root}
      data-testid="samples-view"
      data-view-mode="sample"
      data-sample-id={activeSample.sampleId}
    >
      <div role="status" aria-live="polite" className={styles.liveRegion}>
        {announcement}
      </div>

      {invalidatedBanner}

      {/* 1. Header: sample identity, lineage, current state, and consumption confirmation */}
      <section className={styles.card} aria-labelledby={mainHeadingId}>
        <div className={styles.cardHeader}>
          <div className={styles.headingGroup}>
            <div className={styles.badgeRow}>
              <span className={`${styles.badge} ${styles.badgeCode}`}>
                <bdi>{formatSafeDisplayText(activeSample.code)}</bdi>
              </span>
              <span className={`${styles.badge} ${styles.badgePrimary}`}>
                <span>
                  当前状态：v{activeSample.currentVersion} ·{' '}
                  <bdi>{formatSafeDisplayText(activeSample.currentState)}</bdi>
                </span>
              </span>
              {confirmedConsumed ? (
                <span
                  className={`${styles.badge} ${styles.badgeDanger}`}
                  data-testid="sample-consumed-badge"
                >
                  已确认消耗
                </span>
              ) : unconfirmedConsumePending ? (
                <span
                  className={`${styles.badge} ${styles.badgeWarning}`}
                  data-testid="sample-consume-unconfirmed-badge"
                >
                  待确认消耗（未标记为已消耗）
                </span>
              ) : (
                <span
                  className={`${styles.badge} ${styles.badgeSuccess}`}
                  data-testid="sample-active-badge"
                >
                  在用（未消耗）
                </span>
              )}
            </div>
            <h2
              ref={sampleHeadingRef}
              id={mainHeadingId}
              tabIndex={-1}
              className={styles.pageTitle}
            >
              <bdi>{formatSafeDisplayText(activeSample.label)}</bdi>
            </h2>
            {activeSample.upstreamBatchLabel ? (
              <p className={styles.mutedText}>
                上游批次：<bdi>{formatSafeDisplayText(activeSample.upstreamBatchLabel)}</bdi>
              </p>
            ) : null}
          </div>

          {canConfirmConsume ? (
            <div className={styles.buttonRow}>
              <button
                ref={consumeTriggerRef}
                type="button"
                className={`${styles.button} ${styles.buttonAmber}`}
                disabled={isUncertainConsumeStillActive}
                onClick={handleOpenConsumeDialog}
              >
                {isUncertainConsumeStillActive ? '待核对消耗状态' : '确认消耗'}
              </button>
            </div>
          ) : null}
        </div>

        {isUncertainConsumeStillActive && !dialogOpen ? (
          <div
            role="alert"
            className={`${styles.banner} ${styles.bannerAmber}`}
            data-testid="consume-uncertain-banner"
            data-outcome-status="uncertain"
          >
            <p className={styles.bannerTitle}>
              <FailedAlertIcon size={16} /> 消耗确认结果待核对（已阻止直接重发）
            </p>
            <p className={styles.bannerText}>
              上一轮针对 v{uncertainConsumeLock?.expectedVersion} 的消耗确认未收到回执，当前无法判断服务端是否已写入，请勿假设成功或失败。请先刷新并核对最新样品状态。
            </p>
          </div>
        ) : null}

        {unconfirmedConsumePending ? (
          <div className={`${styles.banner} ${styles.bannerAmber}`}>
            <p className={styles.bannerTitle}>尚未完成人工消耗确认</p>
            <p className={styles.bannerText}>
              当前样品存在待核实的消耗标记，但未经明确确认前不展示为「已确认消耗」状态。
            </p>
          </div>
        ) : null}

        {hasParents || hasChildren ? (
          <div className={styles.lineageGrid} data-testid="sample-lineage-section">
            {hasParents ? (
              <div className={styles.lineageBox}>
                <h3 className={styles.itemTitle}>上游来源样品（分装 / 合批来源）</h3>
                <ul role="list" className={styles.compactList}>
                  {activeSample.parentSamples?.map((parent) => (
                    <li key={`parent-${parent.sampleId}`} className={styles.badge}>
                      <bdi>{formatSafeDisplayText(parent.label)}</bdi>
                      <span className={`${styles.badge} ${styles.badgeInfo}`}>
                        <bdi>{formatSafeDisplayText(parent.relation)}</bdi>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {hasChildren ? (
              <div className={styles.lineageBox}>
                <h3 className={styles.itemTitle}>下游衍生样品（分装 / 合批去向）</h3>
                <ul role="list" className={styles.compactList}>
                  {activeSample.childSamples?.map((child) => (
                    <li key={`child-${child.sampleId}`} className={styles.badge}>
                      <bdi>{formatSafeDisplayText(child.label)}</bdi>
                      <span className={`${styles.badge} ${styles.badgePrimary}`}>
                        <bdi>{formatSafeDisplayText(child.relation)}</bdi>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* 2. Historical State Pin Bar */}
      <section
        className={styles.card}
        aria-labelledby={pinHeadingId}
        data-testid="historical-pin-section"
      >
        <div className={styles.cardHeader}>
          <div className={styles.headingGroup}>
            <h3 id={pinHeadingId} className={styles.sectionTitle}>
              历史状态回看
            </h3>
            <p className={styles.mutedText}>
              选择任意历史快照版本，按当时真实状态核查，不被当前状态覆盖。
            </p>
          </div>
          {!resolvedSnapshot.isHistoricalView && resolvedSnapshot.isPinned ? (
            <button
              type="button"
              className={`${styles.button} ${styles.buttonSoft}`}
              disabled={!onPinVersion}
              onClick={() => handlePinVersion(null)}
            >
              取消固定
            </button>
          ) : null}
        </div>

        <div className={styles.buttonRow} role="group" aria-label="样品历史状态版本切换">
          {selectableSnapshots.map((snap) => {
            const isSelected = resolvedSnapshot.version === snap.version
            const isCurrent = snap.version === activeSample.currentVersion
            const isHistoricalActive = isSelected && !isCurrent

            return (
              <button
                key={`snap-v${snap.version}`}
                type="button"
                className={`${styles.button} ${
                  isHistoricalActive
                    ? styles.buttonActiveHistorical
                    : isSelected
                      ? styles.buttonActive
                      : ''
                }`}
                aria-pressed={isSelected}
                disabled={!onPinVersion}
                onClick={() => handlePinVersion(snap.version)}
              >
                <span>
                  v{snap.version} · <bdi>{formatSafeDisplayText(snap.stateLabel)}</bdi>
                  {isCurrent ? '（当前）' : ''}
                </span>
              </button>
            )
          })}
        </div>

        {resolvedSnapshot.isHistoricalView ? (
          <div
            className={`${styles.banner} ${styles.bannerAmber}`}
            data-testid="historical-pin-banner"
          >
            <div className={styles.bannerRow}>
              <p className={styles.bannerTitle}>
                正在查看历史状态：v{resolvedSnapshot.version} ·{' '}
                <bdi>{formatSafeDisplayText(resolvedSnapshot.stateLabel)}</bdi> — 未被当前状态替换
              </p>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonAmber}`}
                disabled={!onPinVersion}
                onClick={() => handlePinVersion(null)}
              >
                返回当前状态
              </button>
            </div>
            <p className={styles.bannerText}>
              {resolvedSnapshot.missingRequestedVersion !== null ? (
                <>
                  未找到 v{resolvedSnapshot.missingRequestedVersion}{' '}
                  的历史状态快照，系统未以当前状态（v{activeSample.currentVersion} ·{' '}
                  <bdi>{formatSafeDisplayText(activeSample.currentState)}</bdi>）替代显示。
                </>
              ) : (
                <>
                  对照提示：当前最新状态为 v{activeSample.currentVersion} ·{' '}
                  <bdi>{formatSafeDisplayText(activeSample.currentState)}</bdi>
                  ，本视图已锁定回看历史状态 v{resolvedSnapshot.version} ·{' '}
                  <bdi>{formatSafeDisplayText(resolvedSnapshot.stateLabel)}</bdi>。
                </>
              )}
            </p>
            <div className={styles.metaGrid}>
              {resolvedSnapshot.occurred ? (
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>发生时间：</span>
                  <span>{formatOccurredSpec(resolvedSnapshot.occurred)}</span>
                </span>
              ) : null}
              {resolvedSnapshot.recordedAt ? (
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>快照记录：</span>
                  <span>{formatTimestampText(resolvedSnapshot.recordedAt)}</span>
                </span>
              ) : null}
              {resolvedSnapshot.note ? (
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>说明：</span>
                  <bdi>{formatSafeDisplayText(resolvedSnapshot.note)}</bdi>
                </span>
              ) : null}
            </div>
          </div>
        ) : (
          <div className={styles.banner} data-testid="current-state-banner">
            <p className={styles.bannerTitle}>
              当前查看：v{resolvedSnapshot.version} ·{' '}
              <bdi>{formatSafeDisplayText(resolvedSnapshot.stateLabel)}</bdi>（当前状态）
            </p>
            {resolvedSnapshot.note ? (
              <p className={styles.bannerText}>
                <bdi>{formatSafeDisplayText(resolvedSnapshot.note)}</bdi>
              </p>
            ) : null}
          </div>
        )}
      </section>

      {/* 3. Repeated-Usage Context Panel */}
      <section
        className={styles.card}
        aria-labelledby={usagesHeadingId}
        data-testid="repeated-usages-section"
      >
        <div className={styles.cardHeader}>
          <div className={styles.headingGroup}>
            <h3 id={usagesHeadingId} className={styles.sectionTitle}>
              多次运行使用记录
            </h3>
            <p className={styles.mutedText}>
              记录同一份样品在不同运行中被引用时的精确版本与状态，点击可直接回到当时状态。
            </p>
          </div>
          {usageSummary.isRepeated ? (
            <span
              className={`${styles.badge} ${styles.badgeWarning}`}
              data-testid="repeated-usage-badge"
            >
              同样品多次输入（共 {usageSummary.totalUsages} 次）
            </span>
          ) : null}
        </div>

        {usageSummary.hasDistinctStates ? (
          <div className={`${styles.banner} ${styles.bannerInfo}`}>
            <p className={styles.bannerTitle}>
              同一份样品在 {usageSummary.totalUsages} 次运行中处于{' '}
              {usageSummary.distinctStates.length} 个不同历史状态
            </p>
            <div className={styles.badgeRow}>
              {usageSummary.distinctStates.map((distinct) => (
                <span
                  key={`distinct-v${distinct.sampleVersion}-${distinct.stateAtUse}`}
                  className={`${styles.badge} ${styles.badgePrimary}`}
                >
                  <span>
                    v{distinct.sampleVersion} ·{' '}
                    <bdi>{formatSafeDisplayText(distinct.stateAtUse)}</bdi>（{distinct.usageCount}{' '}
                    次）
                  </span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {usageSummary.orderedUsages.length === 0 ? (
          <p className={styles.mutedText}>尚无运行使用记录。</p>
        ) : (
          <ul role="list" className={styles.list}>
            {usageSummary.orderedUsages.map((usage) => {
              const isPinnedToUsage =
                resolvedSnapshot.isPinned && resolvedSnapshot.version === usage.sampleVersion
              const safeRunLabel = formatSafeDisplayText(usage.runLabel)
              const safeRole = formatSafeDisplayText(usage.role)
              const safeStateAtUse = formatSafeDisplayText(usage.stateAtUse)

              return (
                <li
                  key={usage.usageId}
                  className={`${styles.itemCard} ${
                    isPinnedToUsage ? styles.itemCardHighlighted : ''
                  }`}
                  data-testid={`usage-item-${usage.usageId}`}
                >
                  <div className={styles.itemCardRow}>
                    <div className={styles.badgeRow}>
                      <span className={`${styles.badge} ${styles.badgeCode}`}>
                        <bdi>{safeRunLabel}</bdi>
                      </span>
                      <span className={`${styles.badge} ${styles.badgeInfo}`}>
                        <bdi>{safeRole}</bdi>
                      </span>
                      <span className={`${styles.badge} ${styles.badgeWarning}`}>
                        <span>
                          v{usage.sampleVersion} · <bdi>{safeStateAtUse}</bdi>
                        </span>
                      </span>
                      {isPinnedToUsage ? (
                        <span className={`${styles.badge} ${styles.badgePrimary}`}>
                          当前正在回看此状态
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className={`${styles.button} ${styles.buttonSoft}`}
                      aria-label={`回到当时状态：${safeRunLabel} v${usage.sampleVersion} ${safeStateAtUse}`}
                      disabled={!onSelectUsage && !onPinVersion}
                      onClick={() => handleJumpUsage(usage)}
                    >
                      回到当时状态
                    </button>
                  </div>
                  <div className={styles.metaGrid}>
                    <span className={styles.metaItem}>
                      <span className={styles.metaLabel}>发生时间：</span>
                      <span>{formatOccurredSpec(usage.occurred)}</span>
                    </span>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {/* 4. State Timeline & 5. Measurements & Analysis Version Selector */}
      <div className={styles.twoColGrid}>
        <section
          className={styles.card}
          aria-labelledby={timelineHeadingId}
          data-testid="sample-timeline-section"
        >
          <div className={styles.cardHeader}>
            <div className={styles.headingGroup}>
              <h3 id={timelineHeadingId} className={styles.sectionTitle}>
                历史状态时间线
              </h3>
              <p className={styles.mutedText}>
                按发生与演进顺序记录制备、分装、合批、转移、取样、使用与消耗确认事件。
              </p>
            </div>
            <span className={`${styles.badge} ${styles.badgeMuted}`}>
              {activeSample.timeline.length} 条事件
            </span>
          </div>

          {activeSample.timeline.length === 0 ? (
            <p className={styles.mutedText}>尚无状态流转事件。</p>
          ) : (
            <ol role="list" className={styles.list}>
              {activeSample.timeline.map((event) => {
                const matchesPinned =
                  resolvedSnapshot.isPinned &&
                  resolvedSnapshot.version === event.snapshotVersion
                const safeEventLabel = formatSafeDisplayText(event.label)

                return (
                  <li
                    key={event.eventId}
                    className={`${styles.itemCard} ${
                      matchesPinned ? styles.itemCardHighlighted : ''
                    }`}
                    data-testid={`timeline-event-${event.eventId}`}
                  >
                    <div className={styles.itemCardRow}>
                      <div className={styles.badgeRow}>
                        <span className={`${styles.badge} ${styles.badgePrimary}`}>
                          {formatSampleEventKind(event.kind)}
                        </span>
                        <h4 className={styles.itemTitle}>
                          <bdi>{safeEventLabel}</bdi>
                        </h4>
                        <span className={`${styles.badge} ${styles.badgeMuted}`}>
                          v{event.snapshotVersion}
                        </span>
                        {event.kind === 'consume' ? (
                          event.consumedConfirmed === true ? (
                            <span className={`${styles.badge} ${styles.badgeDanger}`}>
                              已确认消耗
                            </span>
                          ) : (
                            <span className={`${styles.badge} ${styles.badgeWarning}`}>
                              待确认消耗
                            </span>
                          )
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className={styles.button}
                        aria-label={`回看 v${event.snapshotVersion}（${safeEventLabel}）`}
                        disabled={!onPinVersion}
                        onClick={() => handlePinVersion(event.snapshotVersion)}
                      >
                        回看 v{event.snapshotVersion}
                      </button>
                    </div>

                    <p className={styles.transitionText}>
                      状态变化：
                      {event.stateBefore ? (
                        <>
                          <bdi>{formatSafeDisplayText(event.stateBefore)}</bdi>
                          {' → '}
                          <bdi>{formatSafeDisplayText(event.stateAfter)}</bdi>
                        </>
                      ) : (
                        <>
                          {'→ '}
                          <bdi>{formatSafeDisplayText(event.stateAfter)}</bdi>
                        </>
                      )}
                    </p>

                    <div className={styles.metaGrid}>
                      <span className={styles.metaItem}>
                        <span className={styles.metaLabel}>发生时间：</span>
                        <span>{formatOccurredSpec(event.occurred)}</span>
                      </span>
                      <span className={styles.metaItem}>
                        <span className={styles.metaLabel}>记录时间：</span>
                        <span>{formatTimestampText(event.recordedAt)}</span>
                      </span>
                      {event.relatedRunLabel ? (
                        <span className={styles.metaItem}>
                          <span className={styles.metaLabel}>关联运行：</span>
                          <bdi>{formatSafeDisplayText(event.relatedRunLabel)}</bdi>
                        </span>
                      ) : null}
                    </div>

                    {(event.parentSampleIds && event.parentSampleIds.length > 0) ||
                    (event.childSampleIds && event.childSampleIds.length > 0) ? (
                      <div className={styles.metaGrid}>
                        {event.parentSampleIds && event.parentSampleIds.length > 0 ? (
                          <span className={styles.metaItem}>
                            <span className={styles.metaLabel}>来源样品：</span>
                            <span className={styles.mono}>
                              {event.parentSampleIds.map((id, idx) => (
                                <span key={`${event.eventId}-parent-${idx}`}>
                                  {idx > 0 ? '、' : null}
                                  <bdi>{formatSafeDisplayText(id)}</bdi>
                                </span>
                              ))}
                            </span>
                          </span>
                        ) : null}
                        {event.childSampleIds && event.childSampleIds.length > 0 ? (
                          <span className={styles.metaItem}>
                            <span className={styles.metaLabel}>衍生样品：</span>
                            <span className={styles.mono}>
                              {event.childSampleIds.map((id, idx) => (
                                <span key={`${event.eventId}-child-${idx}`}>
                                  {idx > 0 ? '、' : null}
                                  <bdi>{formatSafeDisplayText(id)}</bdi>
                                </span>
                              ))}
                            </span>
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ol>
          )}
        </section>

        <section
          className={styles.card}
          aria-labelledby={measurementsHeadingId}
          data-testid="sample-measurements-section"
        >
          <div className={styles.cardHeader}>
            <div className={styles.headingGroup}>
              <h3 id={measurementsHeadingId} className={styles.sectionTitle}>
                测量与分析版本
              </h3>
              <p className={styles.mutedText}>
                区分初测与重测，并显式选定采用的分析版本；重测不覆盖原测，最新处理不自动作为最终结论。
              </p>
            </div>
            <span className={`${styles.badge} ${styles.badgeMuted}`}>
              {activeSample.measurements.length} 项测量
            </span>
          </div>

          {activeSample.measurements.length === 0 ? (
            <p className={styles.mutedText}>当前样品尚无测量与分析记录。</p>
          ) : (
            <ul role="list" className={styles.list}>
              {activeSample.measurements.map((measurement) => {
                const isRetest = measurement.isRetest === true

                return (
                  <li
                    key={`${contextKey}:${measurement.measurementId}`}
                    className={`${styles.itemCard} ${isRetest ? styles.itemCardRetest : ''}`}
                    data-testid={`measurement-item-${measurement.measurementId}`}
                  >
                    <div className={styles.itemCardRow}>
                      <div className={styles.badgeRow}>
                        <span
                          className={`${styles.badge} ${
                            isRetest ? styles.badgeInfo : styles.badgePrimary
                          }`}
                        >
                          {isRetest ? '重测' : '初测'}
                        </span>
                        <h4 className={styles.itemTitle}>
                          <bdi>{formatSafeDisplayText(measurement.label)}</bdi>
                        </h4>
                      </div>
                      {measurement.sampleVersion !== undefined &&
                      measurement.stateAtMeasurement !== undefined ? (
                        <span className={`${styles.badge} ${styles.badgeWarning}`}>
                          <span>
                            测量时：v{measurement.sampleVersion} ·{' '}
                            <bdi>{formatSafeDisplayText(measurement.stateAtMeasurement)}</bdi>
                          </span>
                        </span>
                      ) : null}
                    </div>

                    {isRetest ? (
                      <p className={styles.mutedText}>重测新增测量，不覆盖原测。</p>
                    ) : null}

                    <div className={styles.metaGrid}>
                      <span className={styles.metaItem}>
                        <span className={styles.metaLabel}>发生时间：</span>
                        <span>{formatOccurredSpec(measurement.occurred)}</span>
                      </span>
                    </div>

                    {measurement.fileLabels.length > 0 ? (
                      <div className={styles.badgeRow}>
                        <span className={styles.mutedText}>原始数据：</span>
                        {measurement.fileLabels.map((fileLabel, index) => (
                          <span
                            key={`${measurement.measurementId}-raw-${index}`}
                            className={`${styles.badge} ${styles.mono}`}
                          >
                            <bdi>{formatSafeDisplayText(fileLabel)}</bdi>
                          </span>
                        ))}
                      </div>
                    ) : null}

                    <AnalysisSelectorBlock
                      contextKey={contextKey}
                      targetId={measurement.measurementId}
                      targetLabel={measurement.label}
                      analyses={measurement.analyses}
                      selectedAnalysisRef={measurement.selectedAnalysisRef}
                      selectedAnalysisVersion={measurement.selectedAnalysisVersion}
                      onSelectAnalysisVersion={onSelectAnalysisVersion}
                      onAnnounce={setAnnouncement}
                    />
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>

      {/* 6. Reverse Trace Panel */}
      {reverseTrace ? (
        <ReverseTracePanel
          data={reverseTrace}
          onSelectTraceNode={onSelectTraceNode}
          onAnnounce={setAnnouncement}
        />
      ) : null}

      {/* Consumption Confirmation Dialog (R09) */}
      <Dialog
        open={dialogOpen}
        title="确认样品已消耗"
        description={
          pendingConsume !== null
            ? `确认提交样品「${formatSafeDisplayText(pendingConsume.codeAtOpen)} · ${formatSafeDisplayText(pendingConsume.labelAtOpen)}」（期望版本 v${pendingConsume.expectedVersion} · ${formatSafeDisplayText(pendingConsume.stateAtOpen)}）的消耗确认请求吗？`
            : undefined
        }
        dismissible={!consumeSubmitting}
        initialFocusRef={cancelConsumeBtnRef}
        getFallbackFocusTarget={() => consumeTriggerRef.current ?? sampleHeadingRef.current}
        onClose={handleCloseConsumeDialog}
        footer={
          <div className={styles.buttonRow}>
            <button
              ref={cancelConsumeBtnRef}
              type="button"
              className={styles.button}
              disabled={consumeSubmitting}
              onClick={handleCloseConsumeDialog}
            >
              取消
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonDanger}`}
              disabled={consumeSubmitting || isUncertainConsumeStillActive}
              onClick={handleSubmitConsume}
            >
              {consumeSubmitting
                ? '等待回执…'
                : isUncertainConsumeStillActive
                  ? '待核对结果（不可直接重发）'
                  : '确认已消耗'}
            </button>
          </div>
        }
      >
        <div className={styles.list}>
          <p className={styles.bodyText}>
            依据实验记录规范，仅当人工明确核实并收到服务端确认回执后，界面才会展示为「已确认消耗」；请求将携带期望版本{' '}
            <span className={styles.mono}>
              v{pendingConsume?.expectedVersion ?? activeSample.currentVersion}
            </span>
            ，若提交途中网络异常未收到回执，请先刷新并核对最新状态再操作。
          </p>

          {consumeSubmitting ? (
            <div
              role="status"
              aria-live="polite"
              className={`${styles.banner} ${styles.bannerInfo}`}
              data-testid="consume-submitting-status"
            >
              <p className={styles.bannerText}>
                正在提交消耗确认，等待回执…
              </p>
            </div>
          ) : null}

          {consumeError !== null ? (
            <div
              role="alert"
              className={`${styles.banner} ${
                consumeError.kind === 'uncertain' ? styles.bannerAmber : styles.bannerDanger
              }`}
              data-testid="consume-error-alert"
              data-outcome-status={consumeError.kind}
            >
              <p className={styles.bannerTitle}>
                <FailedAlertIcon size={16} />{' '}
                {consumeError.kind === 'uncertain' ? '消耗确认结果待核对' : '消耗确认未完成'}
              </p>
              <p className={styles.bannerText}>{consumeError.message}</p>
            </div>
          ) : null}
        </div>
      </Dialog>
    </div>
  )
}
