import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { TraceNode, TraceRef } from '../../../../contracts/trace.ts'
import { FailedAlertIcon, SyncingIcon, WorkflowIcon } from '../../ui/index.ts'
import { createTraceController, traceRefKey, validateTraceRefInput } from './trace-controller.ts'
import styles from './trace.module.css'
import type {
  ProjectedAnalysisInputNode,
  ProjectedSampleRelationScope,
  ReverseTraceStep,
  TraceAssetAvailability,
  TraceController,
  TraceControllerState,
  TraceNodeKey,
  TraceWorkspacePort,
  TraceWorkspaceProps,
} from './types.ts'

const EMPTY_NUM_RECORD: Readonly<Record<string, number>> = {}
const EMPTY_STR_RECORD: Readonly<Record<string, string>> = {}

function formatKindLabel(kind: TraceRef['kind']): string {
  switch (kind) {
    case 'source':
      return '来源'
    case 'file':
      return '托管文件'
    case 'sample':
      return '样品'
    case 'run':
      return '实验运行'
    case 'measurement':
      return '测量'
    case 'analysis':
      return '分析'
    case 'record':
      return '记录'
  }
}

function formatAvailabilityLabel(availability: TraceAssetAvailability): string {
  switch (availability) {
    case 'managed':
      return '托管原件'
    case 'external':
      return '外部原件'
    case 'missing':
      return '原件缺失'
    case 'text':
      return '文本'
  }
}

function availabilityBadgeClass(availability: TraceAssetAvailability): string {
  switch (availability) {
    case 'managed':
      return `${styles.badge} ${styles.badgeSuccess}`
    case 'external':
      return `${styles.badge} ${styles.badgeRef}`
    case 'missing':
      return `${styles.badge} ${styles.badgeDanger}`
    case 'text':
      return styles.badge ?? ''
  }
}

function formatShortId(id: string): string {
  if (id.length <= 10) return id
  return `…${id.slice(-4)}`
}

function formatCompactRefIdentity(ref: TraceRef): string {
  return `${ref.kind}/${formatShortId(ref.id)}/v${ref.version}`
}

function formatFullRefIdentity(ref: TraceRef): string {
  return `${ref.kind}/${ref.id}/v${ref.version}`
}

function safeRootKey(raw: TraceRef | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  try {
    return traceRefKey(validateTraceRefInput(raw))
  } catch {
    return '__invalid_root__'
  }
}

function formatInputNodeSummary(inputNodes: readonly ProjectedAnalysisInputNode[]): string {
  return inputNodes
    .map((node) => `${node.label}（${formatFullRefIdentity(node.ref)}）`)
    .join('、')
}

function renderBdiList(items: readonly string[], separator: string) {
  return items.map((item, idx) => (
    <Fragment key={`${idx}-${item}`}>
      {idx > 0 ? separator : null}
      <bdi>{item}</bdi>
    </Fragment>
  ))
}

function formatSampleRelationBadge(scope: ProjectedSampleRelationScope): {
  readonly label: string
  readonly className: string
} {
  switch (scope) {
    case 'on_reverse_path':
      return {
        label: '当前反向链路当时状态',
        className: `${styles.badge} ${styles.badgeSuccess}`,
      }
    case 'same_sample_other_version':
      return {
        label: '关联历史/后续状态',
        className: `${styles.badge} ${styles.badgeAmber}`,
      }
    case 'downstream_of_root':
      return {
        label: '下游关联样品状态',
        className: `${styles.badge} ${styles.badgeRef}`,
      }
    case 'truncated_or_unconfirmed':
      return {
        label: '快照内关联样品（已截断，未证实是否在主链）',
        className: `${styles.badge} ${styles.badgeAmber}`,
      }
    case 'shared_context_other_sample':
      return {
        label: '同配置/站点其他样品（非当前主链）',
        className: `${styles.badge} ${styles.badgeAmber}`,
      }
  }
}

function formatSampleRelationHint(
  scope: ProjectedSampleRelationScope,
  truncated: boolean,
): string | null {
  switch (scope) {
    case 'on_reverse_path':
      return null
    case 'same_sample_other_version':
      return truncated
        ? '提示：该版本未出现在当前已列出的部分反向路径上（结果已截断，未必表示全局无直接反向关系）。'
        : '提示：该版本不在当前起点的直接反向路径上，未替代主链所固定状态。'
    case 'downstream_of_root':
      return '提示：该样品位于当前起点的下游关联链路上，并非上游反向来源。'
    case 'truncated_or_unconfirmed':
      return '提示：该版本未出现在当前已列出的部分反向路径上（结果已截断，未必表示全局无直接反向关系）。'
    case 'shared_context_other_sample':
      return '提示：该样品仅因共享配置/站点或上下文出现在快照中，并非当前反查主链样品。'
  }
}

function makeIdleState(scopeId: string, requestedRoot: TraceRef | null): TraceControllerState {
  return {
    scopeId,
    status: requestedRoot ? 'loading' : 'idle',
    requestedRoot,
    projection: null,
    error: null,
    selectedAnalysisVersions: {},
    activeNodeKey: null,
  }
}

type WorkspaceContext = {
  readonly scopeId: string
  readonly port: TraceWorkspacePort
  readonly initialRootKey: string | null
}

function isSameWorkspaceContext(a: WorkspaceContext | null, b: WorkspaceContext): boolean {
  return (
    a !== null &&
    a.scopeId === b.scopeId &&
    a.port === b.port &&
    a.initialRootKey === b.initialRootKey
  )
}

type BoundViewState = {
  readonly scopeId: string
  readonly port: TraceWorkspacePort
  readonly initialRootKey: string | null
  readonly controllerState: TraceControllerState
}

type AnalysisContext = {
  readonly scopeId: string
  readonly port: TraceWorkspacePort
  readonly projection: TraceControllerState['projection']
  readonly hasSelectHandler: boolean
}

function isSameAnalysisContext(a: AnalysisContext, b: AnalysisContext): boolean {
  return (
    a.scopeId === b.scopeId &&
    a.port === b.port &&
    a.projection === b.projection &&
    a.hasSelectHandler === b.hasSelectHandler
  )
}

type AnalysisUiState = {
  readonly context: AnalysisContext
  readonly pending: Readonly<Record<string, number>>
  readonly errors: Readonly<Record<string, string>>
}

type LocalViewedState = {
  readonly context: AnalysisContext
  readonly versions: Readonly<Record<string, number>>
}

export function TraceWorkspace({
  scopeId,
  port,
  initialRoot = null,
  availableTargets,
  onSelectNode,
  onSelectAnalysisVersion,
  onTraceLoaded,
}: TraceWorkspaceProps) {
  const headingId = useId()
  const controllerRef = useRef<TraceController | null>(null)
  const initialRootKey = safeRootKey(initialRoot)
  const hasSelectHandler = Boolean(onSelectAnalysisVersion)

  const portRef = useRef(port)
  const initialRootRef = useRef<TraceRef | null>(initialRoot ?? null)
  const initialRootKeyRef = useRef<string | null>(initialRootKey)
  const onTraceLoadedRef = useRef(onTraceLoaded)

  // Snapshot of the latest layout-committed context vs the active controller's bound context.
  // Updated strictly inside useLayoutEffect (never during render) so aborted concurrent renders
  // cannot corrupt the committed controller's active notifications or callbacks.
  const latestRenderContextRef = useRef<WorkspaceContext>({ scopeId, port, initialRootKey })

  const committedContextRef = useRef<WorkspaceContext | null>(null)
  const lastNotifiedProjectionRef = useRef<TraceControllerState['projection']>(null)

  const [boundState, setBoundState] = useState<BoundViewState>(() => ({
    scopeId,
    port,
    initialRootKey,
    controllerState: makeIdleState(scopeId, initialRoot ?? null),
  }))

  // Prevent stale cross-scope, port-switch, or target-clear flash on the synchronous render frame
  const isStateCurrent =
    boundState.scopeId === scopeId &&
    boundState.port === port &&
    boundState.initialRootKey === initialRootKey
  const effectiveState: TraceControllerState = isStateCurrent
    ? boundState.controllerState
    : makeIdleState(scopeId, initialRoot ?? null)
  const projection = effectiveState.projection

  const currentAnalysisContext: AnalysisContext = {
    scopeId: effectiveState.scopeId,
    port,
    projection,
    hasSelectHandler,
  }

  const [analysisUiState, setAnalysisUiState] = useState<AnalysisUiState>(() => ({
    context: currentAnalysisContext,
    pending: EMPTY_NUM_RECORD,
    errors: EMPTY_STR_RECORD,
  }))

  // Local viewing state (when onSelectAnalysisVersion is omitted) is strictly separate from
  // controller.selectedAnalysisVersions (which ONLY holds formal adoption choices after receipt).
  const [localViewedState, setLocalViewedState] = useState<LocalViewedState>(() => ({
    context: currentAnalysisContext,
    versions: EMPTY_NUM_RECORD,
  }))

  const pendingByAnalysisIdRef = useRef<Map<string, number>>(new Map())
  const seqByAnalysisIdRef = useRef<Map<string, number>>(new Map())
  const analysisEpochRef = useRef(0)
  const activeProjectionRef = useRef<TraceControllerState['projection']>(projection)
  const hasSelectHandlerRef = useRef<boolean>(hasSelectHandler)
  const mountedRef = useRef(true)

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Commit prop refs strictly inside layout commit (never in render body) so aborted
  // concurrent renders of another scope/root never hijack or silence the committed view.
  useLayoutEffect(() => {
    portRef.current = port
    initialRootRef.current = initialRoot ?? null
    initialRootKeyRef.current = initialRootKey
    onTraceLoadedRef.current = onTraceLoaded
    latestRenderContextRef.current = { scopeId, port, initialRootKey }
  })

  useLayoutEffect(() => {
    lastNotifiedProjectionRef.current = null
    const controller = createTraceController({
      scopeId,
      port: portRef.current,
    })
    controllerRef.current = controller
    const initialContext: WorkspaceContext = {
      scopeId,
      port: portRef.current,
      initialRootKey: initialRootKeyRef.current,
    }
    committedContextRef.current = initialContext
    setBoundState({
      ...initialContext,
      controllerState: controller.getState(),
    })

    const unsubscribe = controller.subscribe((next) => {
      if (controllerRef.current !== controller) return
      const committed = committedContextRef.current
      const latest = latestRenderContextRef.current
      if (!committed || !isSameWorkspaceContext(committed, latest)) return
      if (next.scopeId !== committed.scopeId) return

      setBoundState({
        scopeId: committed.scopeId,
        port: committed.port,
        initialRootKey: committed.initialRootKey,
        controllerState: next,
      })
      if (
        next.status === 'ready' &&
        next.projection !== null &&
        next.requestedRoot !== null &&
        traceRefKey(next.projection.root) === next.projection.rootKey &&
        traceRefKey(next.requestedRoot) === next.projection.rootKey &&
        next.projection !== lastNotifiedProjectionRef.current
      ) {
        lastNotifiedProjectionRef.current = next.projection
        onTraceLoadedRef.current?.(next.projection)
      }
    })

    return () => {
      unsubscribe()
      controller.dispose()
      if (controllerRef.current === controller) {
        controllerRef.current = null
      }
      committedContextRef.current = null
    }
  }, [scopeId])

  useLayoutEffect(() => {
    const controller = controllerRef.current
    if (!controller) return
    committedContextRef.current = {
      scopeId,
      port,
      initialRootKey,
    }
    controller.setPort(port)
    const target = initialRootRef.current
    if (target) {
      void controller.load(target)
    } else {
      controller.clear()
    }
  }, [scopeId, port, initialRootKey])

  // Synchronously invalidate in-flight analysis selections on scope switch, port switch,
  // projection reload, or handler grant/revocation inside layout commit (StrictMode-safe).
  useLayoutEffect(() => {
    analysisEpochRef.current += 1
    pendingByAnalysisIdRef.current.clear()
    seqByAnalysisIdRef.current.clear()
    activeProjectionRef.current = projection
    hasSelectHandlerRef.current = hasSelectHandler
    const nextContext: AnalysisContext = {
      scopeId: effectiveState.scopeId,
      port,
      projection,
      hasSelectHandler,
    }
    setAnalysisUiState({
      context: nextContext,
      pending: EMPTY_NUM_RECORD,
      errors: EMPTY_STR_RECORD,
    })
    setLocalViewedState({
      context: nextContext,
      versions: EMPTY_NUM_RECORD,
    })
  }, [effectiveState.scopeId, port, projection, hasSelectHandler])

  const isAnalysisUiCurrent = isSameAnalysisContext(analysisUiState.context, currentAnalysisContext)
  const activePendingByAnalysisId = isAnalysisUiCurrent ? analysisUiState.pending : EMPTY_NUM_RECORD
  const activeAnalysisSelectErrors = isAnalysisUiCurrent ? analysisUiState.errors : EMPTY_STR_RECORD

  const isLocalViewedCurrent = isSameAnalysisContext(
    localViewedState.context,
    currentAnalysisContext,
  )
  const activeLocalViewedVersions =
    !hasSelectHandler && isLocalViewedCurrent ? localViewedState.versions : EMPTY_NUM_RECORD

  const nodeByKey = useMemo(() => {
    const map = new Map<TraceNodeKey, TraceNode>()
    if (!projection) return map
    for (const node of projection.nodes) {
      map.set(traceRefKey(node), node)
    }
    return map
  }, [projection])

  const activeNode = effectiveState.activeNodeKey
    ? (nodeByKey.get(effectiveState.activeNodeKey) ?? null)
    : null

  const activeRequestedKey = safeRootKey(effectiveState.requestedRoot)

  const handleLoadTarget = (ref: TraceRef) => {
    void controllerRef.current?.load(ref)
  }

  const handleSelectStep = (key: TraceNodeKey) => {
    controllerRef.current?.selectNode(key)
    const node = nodeByKey.get(key)
    if (node) {
      onSelectNode?.(node)
    }
  }

  const handleSelectAnalysisVersion = (analysisId: string, version: number) => {
    if (!projection) return
    const group = projection.analysisGroups.find((g) => g.analysisId === analysisId)
    if (!group || !group.versions.some((v) => v.version === version)) return

    if (!onSelectAnalysisVersion) {
      // Local viewing mode ONLY: never write to controller.selectedAnalysisVersions
      const capturedContext = currentAnalysisContext
      setLocalViewedState((prev) => ({
        context: capturedContext,
        versions: {
          ...(isSameAnalysisContext(prev.context, capturedContext) ? prev.versions : {}),
          [analysisId]: version,
        },
      }))
      return
    }

    // Never formally adopt an off-chain shared-context analysis against an unrelated root.
    if (!group.onRootLineage) return

    // Synchronous re-entrant guard against double-click before React re-renders disabled state.
    if (pendingByAnalysisIdRef.current.has(analysisId)) return

    const nextSeq = (seqByAnalysisIdRef.current.get(analysisId) ?? 0) + 1
    seqByAnalysisIdRef.current.set(analysisId, nextSeq)
    pendingByAnalysisIdRef.current.set(analysisId, version)
    const capturedEpoch = analysisEpochRef.current
    const capturedProjection = projection
    const capturedContext = currentAnalysisContext
    const capturedRoot = structuredClone(projection.root)

    setAnalysisUiState((prev) => {
      const same = isSameAnalysisContext(prev.context, capturedContext)
      const nextErrors = same ? { ...prev.errors } : {}
      delete nextErrors[analysisId]
      return {
        context: capturedContext,
        pending: {
          ...(same ? prev.pending : {}),
          [analysisId]: version,
        },
        errors: nextErrors,
      }
    })

    const clearPendingForGroup = () => {
      pendingByAnalysisIdRef.current.delete(analysisId)
      setAnalysisUiState((prev) => {
        if (!isSameAnalysisContext(prev.context, capturedContext)) return prev
        if (!Object.hasOwn(prev.pending, analysisId)) return prev
        const nextPending = { ...prev.pending }
        delete nextPending[analysisId]
        return {
          ...prev,
          pending: nextPending,
        }
      })
    }

    const isStillCurrent = () =>
      mountedRef.current &&
      analysisEpochRef.current === capturedEpoch &&
      activeProjectionRef.current === capturedProjection &&
      hasSelectHandlerRef.current &&
      seqByAnalysisIdRef.current.get(analysisId) === nextSeq

    void (async () => {
      try {
        await onSelectAnalysisVersion(analysisId, version, capturedRoot)
        if (!isStillCurrent()) return
        clearPendingForGroup()
        controllerRef.current?.selectAnalysisVersion(analysisId, version)
      } catch {
        if (!isStillCurrent()) return
        pendingByAnalysisIdRef.current.delete(analysisId)
        setAnalysisUiState((prev) => {
          const same = isSameAnalysisContext(prev.context, capturedContext)
          const nextPending = same ? { ...prev.pending } : {}
          delete nextPending[analysisId]
          return {
            context: capturedContext,
            pending: nextPending,
            errors: {
              ...(same ? prev.errors : {}),
              [analysisId]: `分析版本 v${version} 选定失败，当前采用版本未变更，请稍后重试。`,
            },
          }
        })
      }
    })()
  }

  const statusAnnouncement = (() => {
    if (effectiveState.status === 'loading') {
      return '正在加载反向追溯链路，请稍候…'
    }
    if (effectiveState.status === 'not_found') {
      return effectiveState.error?.message ?? '未找到目标或当前账号无权查看。'
    }
    if (effectiveState.status === 'error') {
      return effectiveState.error?.message ?? '读取反向追溯失败。'
    }
    if (effectiveState.status === 'ready' && projection) {
      const base = projection.truncated
        ? `已加载 ${projection.rootNode.label}（${formatCompactRefIdentity(projection.root)}），当前仅展示部分截断结果（快照内共 ${projection.paths.length} 条反向路径）`
        : `已加载 ${projection.rootNode.label}（${formatCompactRefIdentity(projection.root)}），共 ${projection.paths.length} 条有效反向路径`
      if (activeNode) {
        return `${base}；当前查看节点：${activeNode.label}（${formatKindLabel(activeNode.kind)} v${activeNode.version}）`
      }
      return base
    }
    return '请选择需要反向追溯的文件、来源或样品节点。'
  })()

  const renderStepItem = (
    step: ReverseTraceStep,
    direction: 'upstream' | 'downstream',
    index: number,
  ) => {
    const isSelected = effectiveState.activeNodeKey === step.key
    const arrow = direction === 'upstream' ? '← 上游关系' : '→ 下游关系'
    return (
      <li key={`${direction}-${index}-${step.key}`} className={styles.stepItem}>
        {step.edgeRoleFromPrev && (
          <span className={styles.edgeConnector}>
            <span aria-hidden="true">{arrow}</span>
            <span>
              <bdi>{step.edgeRoleFromPrev}</bdi>
            </span>
          </span>
        )}
        <button
          type="button"
          className={
            isSelected ? `${styles.stepButton} ${styles.stepButtonActive}` : styles.stepButton
          }
          aria-pressed={isSelected}
          data-trace-kind={step.ref.kind}
          data-trace-key={step.key}
          onClick={() => handleSelectStep(step.key)}
        >
          <span className={styles.stepTitleRow}>
            <span className={styles.stepName}>
              <bdi>{step.label}</bdi>
            </span>
            <span className={styles.badge}>
              {formatKindLabel(step.ref.kind)} v{step.ref.version}
            </span>
            <span className={styles.codeBadge}>{formatCompactRefIdentity(step.ref)}</span>
          </span>
          {(step.state !== undefined || step.availability !== undefined) && (
            <span className={styles.stepMetaRow}>
              {step.state !== undefined && (
                <span className={`${styles.badge} ${styles.badgePrimary}`}>
                  当时状态：<bdi>{step.state}</bdi>
                </span>
              )}
              {step.availability !== undefined && (
                <span className={availabilityBadgeClass(step.availability)}>
                  {formatAvailabilityLabel(step.availability)}
                </span>
              )}
            </span>
          )}
        </button>
      </li>
    )
  }

  const onlySharedContextSamples =
    projection !== null &&
    projection.hasSamples &&
    projection.sampleStates.every((s) => s.relationScope === 'shared_context_other_sample')
  const showNoSampleBanner =
    projection !== null && (!projection.hasSamples || onlySharedContextSamples)

  return (
    <section
      className={styles.workspace}
      aria-labelledby={headingId}
      data-testid="trace-workspace"
      data-scope-id={effectiveState.scopeId}
    >
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.titleGroup}>
            <p className={styles.eyebrow}>文件与样品反向追溯</p>
            <h2 id={headingId} className={styles.title}>
              {projection ? <bdi>{projection.rootNode.label}</bdi> : '反向追溯工作区'}
            </h2>
            <p className={styles.subtitle}>
              {projection
                ? `当前起点：${formatKindLabel(projection.root.kind)} · v${projection.root.version} · ${formatCompactRefIdentity(projection.root)}`
                : '沿数据与原件链路反向定位当时样品状态、制备运行与分析版本'}
            </p>
          </div>
          {projection && (
            <div className={styles.rootMetaRow} data-testid="trace-root-summary">
              <span className={styles.badge}>
                <WorkflowIcon size={16} />
                {formatKindLabel(projection.rootNode.kind)} v{projection.rootNode.version}
              </span>
              {(projection.rootNode.kind === 'source' || projection.rootNode.kind === 'file') && (
                <span className={availabilityBadgeClass(projection.rootNode.availability)}>
                  {formatAvailabilityLabel(projection.rootNode.availability)}
                </span>
              )}
              {projection.rootNode.kind === 'sample' && (
                <span className={`${styles.badge} ${styles.badgePrimary}`}>
                  当时状态：<bdi>{projection.rootNode.state}</bdi>
                </span>
              )}
              <span className={styles.codeBadge}>{formatShortId(projection.root.id)}</span>
            </div>
          )}
        </div>

        {availableTargets && availableTargets.length > 0 && (
          <nav className={styles.targetNav} aria-label="可切换追溯目标">
            <p className={styles.targetNavLabel}>快速切换追溯目标</p>
            <ul className={styles.targetList} role="list">
              {availableTargets.map((target) => {
                const targetKey = traceRefKey(target.ref)
                const isActive = activeRequestedKey === targetKey
                return (
                  <li key={targetKey} className={styles.targetItem}>
                    <button
                      type="button"
                      className={
                        isActive
                          ? `${styles.targetBtn} ${styles.targetBtnActive}`
                          : styles.targetBtn
                      }
                      aria-pressed={isActive}
                      data-testid={`trace-target-${targetKey}`}
                      onClick={() => handleLoadTarget(target.ref)}
                    >
                      <span>
                        <bdi>{target.title}</bdi>
                      </span>
                      {target.subtitle && (
                        <span className={styles.targetBtnSub}>
                          <bdi>{target.subtitle}</bdi>
                        </span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          </nav>
        )}
      </header>

      <p
        className={styles.liveStatus}
        role="status"
        aria-live="polite"
        data-testid="trace-live-status"
      >
        {statusAnnouncement}
      </p>

      {effectiveState.status === 'idle' && (
        <div className={styles.stateBox} data-testid="trace-idle">
          <h3 className={styles.stateTitle}>尚未选择追溯目标</h3>
          <p className={styles.stateText}>
            请选择一个托管原件、外部数据来源、测量或样品快照，以查看其完整的反向追溯路径。
          </p>
        </div>
      )}

      {effectiveState.status === 'loading' && (
        <div className={styles.stateBox} data-testid="trace-loading">
          <h3 className={styles.stateTitle}>
            <SyncingIcon size={18} /> 正在读取反向追溯快照…
          </h3>
          <p className={styles.stateText}>正在校验节点版本与关系连通性，请稍候。</p>
        </div>
      )}

      {effectiveState.status === 'not_found' && effectiveState.error && (
        <div
          className={`${styles.stateBox} ${styles.bannerAmber}`}
          role="alert"
          data-testid="trace-not-found"
        >
          <h3 className={styles.stateTitle}>
            <FailedAlertIcon size={18} /> {effectiveState.error.title}
          </h3>
          <p className={styles.stateText}>{effectiveState.error.message}</p>
        </div>
      )}

      {effectiveState.status === 'error' && effectiveState.error && (
        <div
          className={`${styles.stateBox} ${styles.bannerDanger}`}
          role="alert"
          data-testid="trace-error"
        >
          <h3 className={styles.stateTitle}>
            <FailedAlertIcon size={18} /> {effectiveState.error.title}
          </h3>
          <p className={styles.stateText}>{effectiveState.error.message}</p>
          {effectiveState.error.retryable && (
            <button
              type="button"
              className={styles.inlineActionBtn}
              data-testid="trace-retry-btn"
              onClick={() => void controllerRef.current?.retry()}
            >
              重试加载
            </button>
          )}
        </div>
      )}

      {effectiveState.status === 'ready' && projection && (
        <>
          {(projection.truncated || projection.cycleDetected || showNoSampleBanner) && (
            <div className={styles.bannerStack}>
              {projection.truncated && (
                <div
                  className={`${styles.banner} ${styles.bannerAmber}`}
                  role="note"
                  data-testid="trace-truncated-banner"
                >
                  <span className={styles.bannerIcon}>
                    <FailedAlertIcon size={20} />
                  </span>
                  <div className={styles.bannerBody}>
                    <p className={styles.bannerTitle}>
                      仅展示部分追溯结果（快照或路径深度已截断）
                    </p>
                    <p className={styles.bannerText}>
                      {projection.snapshotTruncated && projection.pathsTruncated
                        ? '服务端返回的部分快照与当前路径遍历上限均已触发截断，边界节点、最高版本与未列分支均不代表全局完整结论。'
                        : projection.snapshotTruncated
                          ? '限域查询返回了部分快照（truncated = true），边界节点未必为全局起止点，快照内最高版本亦未必为全局最新。'
                          : '追溯链路达到路径数量或深度保护上限，已安全截断剩余分支。'}
                    </p>
                  </div>
                </div>
              )}

              {projection.cycleDetected && (
                <div
                  className={`${styles.banner} ${styles.bannerAmber}`}
                  role="note"
                  data-testid="trace-cycle-banner"
                >
                  <span className={styles.bannerIcon}>
                    <FailedAlertIcon size={20} />
                  </span>
                  <div className={styles.bannerBody}>
                    <p className={styles.bannerTitle}>检测到循环关系，已自动防环终止</p>
                    <p className={styles.bannerText}>
                      追溯遍历已跳过重复回指节点，避免无限展开，并在受影响路径标注终止位置。
                    </p>
                  </div>
                </div>
              )}

              {showNoSampleBanner && (
                <div
                  className={`${styles.banner} ${styles.bannerInfo}`}
                  role="note"
                  data-testid="trace-no-sample-banner"
                >
                  <span className={styles.bannerIcon}>
                    <WorkflowIcon size={20} />
                  </span>
                  <div className={styles.bannerBody}>
                    <p className={styles.bannerTitle}>
                      {onlySharedContextSamples
                        ? '当前反向追溯链不含样品节点（下方仅列出经共享配置/站点带出的其他样品上下文，未为当前主链补造样品）'
                        : projection.snapshotTruncated
                          ? '当前部分快照内未见样品节点（结果已截断，未补造样品关系，亦不代表全局无其他关联）'
                          : '当前追溯链不含样品节点（如纯计算/站点配置任务），未补造样品关系'}
                    </p>
                    <p className={styles.bannerText}>
                      {onlySharedContextSamples
                        ? '快照中出现的样品均属于共享配置或站点带出的其他上下文，并非当前反查主链样品，请勿将其误作当前目标来源样品。'
                        : projection.snapshotTruncated
                          ? '当前返回为截断快照，仅呈现快照内实际存在的节点，绝不为缺失数据补造样品关系，亦不代表全局不存在样品或其他关联。'
                          : '本视图仅呈现实际存在的文件、运行与分析节点，绝不为缺失或无样品任务推断样品。'}
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {projection.sameNameGroups.length > 0 && (
            <section className={styles.card} data-testid="trace-same-name-panel">
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>同名或同编号对象区分</h3>
                <p className={styles.sectionMeta}>
                  按 (类型, 完整标识, 版本) 独立区分，绝不混用同名原件、同末位标识或不同版本样品
                </p>
              </div>
              <ul className={styles.gridList} role="list">
                {projection.sameNameGroups.map((group) => (
                  <li key={group.label} className={styles.subCard}>
                    <div className={styles.subCardHeader}>
                      <h4 className={styles.subCardTitle}>
                        同名标签：<bdi>{group.label}</bdi>
                      </h4>
                      <span className={`${styles.badge} ${styles.badgeRef}`}>
                        共 {group.members.length} 个独立节点
                      </span>
                    </div>
                    <ul className={styles.sameNameMembers} role="list">
                      {group.members.map((member, index) => (
                        <li key={member.key} className={styles.sameNameMember}>
                          <span>
                            #{index + 1} {formatKindLabel(member.ref.kind)} v{member.ref.version}
                          </span>
                          <span className={styles.codeBadge}>
                            {formatCompactRefIdentity(member.ref)}
                          </span>
                          <code className={styles.fullIdCode}>{member.ref.id}</code>
                          {member.state !== undefined && (
                            <span className={`${styles.badge} ${styles.badgePrimary}`}>
                              <bdi>{member.state}</bdi>
                            </span>
                          )}
                          {member.availability !== undefined && (
                            <span className={availabilityBadgeClass(member.availability)}>
                              {formatAvailabilityLabel(member.availability)}
                            </span>
                          )}
                          <span
                            className={
                              member.onReversePath
                                ? `${styles.badge} ${styles.badgeSuccess}`
                                : styles.badge
                            }
                          >
                            {member.onReversePath ? '在当前反向链路' : '关联对照节点'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className={styles.card} data-testid="trace-paths-section">
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>反向追溯路径（自当前目标向上游）</h3>
              <p className={styles.sectionMeta}>
                {projection.truncated
                  ? `快照内共列出 ${projection.paths.length} 条反向路径（已截断，未必包含全部路径）`
                  : `共 ${projection.paths.length} 条有效反向路径`}
                {projection.isolatedRoot
                  ? projection.snapshotTruncated
                    ? ' · 部分快照仅含当前节点（结果已截断，不能断言无关系）'
                    : ' · 单个未关联节点'
                  : ''}
              </p>
            </div>
            <ul className={styles.pathList} role="list">
              {projection.paths.map((path, idx) => (
                <li
                  key={path.pathId}
                  className={styles.pathCard}
                  data-testid={`trace-path-${path.pathId}`}
                  data-trace-path-index={idx}
                >
                  <div className={styles.pathHeader}>
                    <p className={styles.pathLabel}>
                      路径 {idx + 1}（{path.steps.length} 个节点）
                    </p>
                    <div className={styles.rootMetaRow}>
                      {path.reachedOrigin && (
                        <span className={`${styles.badge} ${styles.badgeSuccess}`}>
                          {path.steps.length === 1 ? '当前节点无更上游来源' : '已追溯至起点'}
                        </span>
                      )}
                      {!path.reachedOrigin &&
                        !path.stoppedByCycle &&
                        !path.stoppedByDepthLimit &&
                        path.reachedSnapshotBoundary &&
                        projection.snapshotTruncated && (
                          <span className={`${styles.badge} ${styles.badgeAmber}`}>
                            快照内边界（结果已截断，未必为全局起点）
                          </span>
                        )}
                      {path.stoppedByCycle && (
                        <span className={`${styles.badge} ${styles.badgeAmber}`}>
                          遇环终止
                          {path.cycleTargetKey ? `（回指 ${path.cycleTargetKey}）` : ''}
                        </span>
                      )}
                      {path.stoppedByDepthLimit && (
                        <span className={`${styles.badge} ${styles.badgeAmber}`}>
                          达深度上限截断
                        </span>
                      )}
                    </div>
                  </div>
                  <ol className={styles.stepList} role="list">
                    {path.steps.map((step, stepIndex) =>
                      renderStepItem(step, 'upstream', stepIndex),
                    )}
                  </ol>
                </li>
              ))}
            </ul>
          </section>

          {projection.downstreamPaths.length > 0 && (
            <section className={styles.card} data-testid="trace-downstream-section">
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>下游关联上下文（自当前目标向下游）</h3>
                <p className={styles.sectionMeta}>
                  {projection.truncated
                    ? `快照内共列出 ${projection.downstreamPaths.length} 条下游关联链（已截断，未必包含全部下游分支）`
                    : `共 ${projection.downstreamPaths.length} 条下游关联链`}
                </p>
              </div>
              <ul className={styles.pathList} role="list">
                {projection.downstreamPaths.map((path, idx) => (
                  <li
                    key={path.pathId}
                    className={styles.pathCard}
                    data-testid={`trace-downstream-${path.pathId}`}
                    data-trace-downstream-index={idx}
                  >
                    <div className={styles.pathHeader}>
                      <p className={styles.pathLabel}>
                        下游链 {idx + 1}（{path.steps.length} 个节点）
                      </p>
                      <div className={styles.rootMetaRow}>
                        {path.reachedTerminal && (
                          <span className={`${styles.badge} ${styles.badgeRef}`}>已达下游末端</span>
                        )}
                        {!path.reachedTerminal &&
                          !path.stoppedByCycle &&
                          !path.stoppedByDepthLimit &&
                          path.reachedSnapshotBoundary &&
                          projection.snapshotTruncated && (
                            <span className={`${styles.badge} ${styles.badgeAmber}`}>
                              快照内边界（结果已截断，未必为下游终点）
                            </span>
                          )}
                        {path.stoppedByCycle && (
                          <span className={`${styles.badge} ${styles.badgeAmber}`}>
                            遇环终止
                            {path.cycleTargetKey ? `（回指 ${path.cycleTargetKey}）` : ''}
                          </span>
                        )}
                        {path.stoppedByDepthLimit && (
                          <span className={`${styles.badge} ${styles.badgeAmber}`}>
                            达深度上限截断
                          </span>
                        )}
                      </div>
                    </div>
                    <ol className={styles.stepList} role="list">
                      {path.steps.map((step, stepIndex) =>
                        renderStepItem(step, 'downstream', stepIndex),
                      )}
                    </ol>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {projection.hasSamples && (
            <section className={styles.card} data-testid="trace-samples-section">
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>样品当时状态快照</h3>
                <p className={styles.sectionMeta}>
                  按 (样品标识, 版本) 固定当时状态，后续转移或演变不会覆盖主链历史状态
                </p>
              </div>
              <ul className={styles.gridList} role="list">
                {projection.sampleStates.map((sample) => {
                  const isSelected = effectiveState.activeNodeKey === sample.key
                  const relationBadge = formatSampleRelationBadge(sample.relationScope)
                  const relationHint = formatSampleRelationHint(
                    sample.relationScope,
                    projection.truncated,
                  )
                  return (
                    <li
                      key={sample.key}
                      className={styles.subCard}
                      data-testid={`trace-sample-${sample.sampleId}-v${sample.version}`}
                      data-on-reverse-path={sample.onReversePath ? 'true' : 'false'}
                      data-relation-scope={sample.relationScope}
                    >
                      <div className={styles.subCardHeader}>
                        <h4 className={styles.subCardTitle}>
                          <bdi>{sample.label}</bdi> · v{sample.version}
                        </h4>
                        <span className={relationBadge.className}>{relationBadge.label}</span>
                      </div>
                      <div className={styles.rootMetaRow}>
                        <span className={`${styles.badge} ${styles.badgePrimary}`}>
                          当时状态：<bdi>{sample.stateAtUse}</bdi>
                        </span>
                        <span className={styles.codeBadge}>
                          {formatCompactRefIdentity(sample.ref)}
                        </span>
                      </div>
                      {relationHint && <p className={styles.metaText}>{relationHint}</p>}
                      {sample.upstreamRoles.length > 0 && (
                        <p className={styles.metaText}>
                          上游关系：{renderBdiList(sample.upstreamRoles, '、')}
                        </p>
                      )}
                      {sample.downstreamRoles.length > 0 && (
                        <p className={styles.metaText}>
                          下游关系：{renderBdiList(sample.downstreamRoles, '、')}
                        </p>
                      )}
                      <div>
                        <button
                          type="button"
                          className={styles.secondaryBtn}
                          aria-pressed={isSelected}
                          data-trace-kind="sample"
                          data-trace-key={sample.key}
                          onClick={() => handleSelectStep(sample.key)}
                        >
                          定位节点：<bdi>{sample.label}</bdi> v{sample.version}（
                          <bdi>{sample.stateAtUse}</bdi>）
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {(projection.measurements.length > 0 || projection.analysisGroups.length > 0) && (
            <section className={styles.card} data-testid="trace-analyses-section">
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>测量与分析版本</h3>
                <p className={styles.sectionMeta}>
                  {hasSelectHandler
                    ? '按显式关系呈现测量来源与输入产出资产；分析版本默认未选定，须由研究人员显式点击正式采用'
                    : '按显式关系呈现测量来源与输入产出资产；在这里切换分析版本仅供预览，正式采用情况请到“运行与测量”查看'}
                </p>
              </div>

              {projection.measurements.length > 0 && (
                <ul className={styles.gridList} role="list">
                  {projection.measurements.map((measurement) => {
                    const hasExplicitRetest =
                      measurement.retestEvidence.status === 'explicit_edge_role'
                    const explicitRetestRoles = [
                      ...new Set(
                        measurement.retestEvidence.explicitRoleEdges.map((edge) => edge.role),
                      ),
                    ]
                    const hasExplicitInitialRole = measurement.incomingRoles.includes('初测')
                    const noRetestNote = projection.snapshotTruncated
                      ? '当前部分快照内未见显式重测关系标注'
                      : '未标注重测关系'
                    const inputAttachedFiles = measurement.attachedFiles.filter(
                      (f) => f.sourceDirection === 'input' || f.sourceDirection === 'both',
                    )
                    const outputAttachedFiles = measurement.attachedFiles.filter(
                      (f) => f.sourceDirection === 'output' || f.sourceDirection === 'both',
                    )
                    return (
                      <li
                        key={measurement.key}
                        className={styles.subCard}
                        data-testid={`trace-measurement-${measurement.ref.id}-v${measurement.ref.version}`}
                      >
                        <div className={styles.subCardHeader}>
                          <h4 className={styles.subCardTitle}>
                            <bdi>{measurement.label}</bdi> · v{measurement.ref.version}
                          </h4>
                          <div className={styles.rootMetaRow}>
                            {hasExplicitRetest ? (
                              <span
                                className={`${styles.badge} ${styles.badgeAmber}`}
                                data-testid={`trace-measurement-retest-badge-${measurement.ref.id}-v${measurement.ref.version}`}
                              >
                                显式关系标注：重测
                              </span>
                            ) : (
                              <span
                                className={`${styles.badge} ${styles.badgeRef}`}
                                data-testid={`trace-measurement-kind-badge-${measurement.ref.id}-v${measurement.ref.version}`}
                              >
                                测量
                              </span>
                            )}
                            <span
                              className={
                                measurement.onReversePath
                                  ? `${styles.badge} ${styles.badgeSuccess}`
                                  : styles.badge
                              }
                            >
                              {measurement.onReversePath ? '当前反查链' : '关联测量'}
                            </span>
                          </div>
                        </div>

                        {hasExplicitRetest ? (
                          <p
                            className={styles.metaText}
                            data-testid={`trace-measurement-retest-evidence-${measurement.ref.id}-v${measurement.ref.version}`}
                          >
                            依据关系角色：{renderBdiList(explicitRetestRoles, '、')}
                          </p>
                        ) : (
                          <p
                            className={styles.metaText}
                            data-testid={`trace-measurement-roles-${measurement.ref.id}-v${measurement.ref.version}`}
                          >
                            {hasExplicitInitialRole && !projection.snapshotTruncated ? (
                              <>关系角色：{renderBdiList(measurement.incomingRoles, '、')}</>
                            ) : measurement.incomingRoles.length > 0 ? (
                              <>
                                关系角色：{renderBdiList(measurement.incomingRoles, '、')} ·{' '}
                                {noRetestNote}
                              </>
                            ) : (
                              noRetestNote
                            )}
                          </p>
                        )}

                        {measurement.sampleStates.length > 0 ? (
                          <div className={styles.rootMetaRow}>
                            {measurement.sampleStates.map((sampleState) => (
                              <bdi
                                key={traceRefKey(sampleState.ref)}
                                className={`${styles.badge} ${styles.badgePrimary}`}
                              >
                                测定样品：{sampleState.label} v{sampleState.ref.version}（
                                {sampleState.state}）
                              </bdi>
                            ))}
                          </div>
                        ) : (
                          <p className={styles.metaText}>
                            {projection.snapshotTruncated
                              ? '当前部分快照内未见关联样品（结果已截断，未必无关联）'
                              : '未关联样品状态'}
                          </p>
                        )}

                        {(measurement.inputAssets.length > 0 ||
                          inputAttachedFiles.length > 0 ||
                          measurement.outputAssets.length > 0 ||
                          outputAttachedFiles.length > 0) && (
                          <div className={styles.assetSection}>
                            {measurement.inputAssets.length > 0 && (
                              <div
                                className={styles.assetGroup}
                                data-testid={`trace-measurement-inputs-${measurement.ref.id}-v${measurement.ref.version}`}
                              >
                                <span className={styles.assetGroupLabel}>输入资产 ←</span>
                                <ul className={styles.assetList} role="list">
                                  {measurement.inputAssets.map((asset) => (
                                    <li
                                      key={`in-${asset.edgeId}-${asset.key}`}
                                      className={styles.assetItem}
                                    >
                                      <span className={`${styles.badge} ${styles.badgeRef}`}>
                                        <bdi>{asset.role}</bdi>
                                      </span>
                                      <span>
                                        <bdi>{asset.role}</bdi> · <bdi>{asset.label}</bdi>（
                                        {formatKindLabel(asset.ref.kind)} v{asset.ref.version}）
                                      </span>
                                      <span className={availabilityBadgeClass(asset.availability)}>
                                        {formatAvailabilityLabel(asset.availability)}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {inputAttachedFiles.length > 0 && (
                              <div
                                className={styles.assetGroup}
                                data-testid={`trace-measurement-input-files-${measurement.ref.id}-v${measurement.ref.version}`}
                              >
                                <span className={styles.assetGroupLabel}>输入关联原件 ←</span>
                                <ul className={styles.assetList} role="list">
                                  {inputAttachedFiles.map((file) => (
                                    <li
                                      key={`in-file-${file.edgeId}-${file.key}`}
                                      className={styles.assetItem}
                                    >
                                      {file.sourceRoles.length > 0 && (
                                        <span className={`${styles.badge} ${styles.badgeRef}`}>
                                          {renderBdiList(file.sourceRoles, ' / ')}
                                        </span>
                                      )}
                                      <span className={`${styles.badge} ${styles.badgeSuccess}`}>
                                        <bdi>{file.role}</bdi>
                                      </span>
                                      <span>
                                        <bdi>{file.role}</bdi> · <bdi>{file.label}</bdi>（
                                        {formatKindLabel(file.ref.kind)} v{file.ref.version}）
                                      </span>
                                      <span className={availabilityBadgeClass(file.availability)}>
                                        {formatAvailabilityLabel(file.availability)}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {measurement.outputAssets.length > 0 && (
                              <div
                                className={styles.assetGroup}
                                data-testid={`trace-measurement-outputs-${measurement.ref.id}-v${measurement.ref.version}`}
                              >
                                <span className={styles.assetGroupLabel}>产出数据 →</span>
                                <ul className={styles.assetList} role="list">
                                  {measurement.outputAssets.map((asset) => (
                                    <li
                                      key={`out-${asset.edgeId}-${asset.key}`}
                                      className={styles.assetItem}
                                    >
                                      <span className={`${styles.badge} ${styles.badgePrimary}`}>
                                        <bdi>{asset.role}</bdi>
                                      </span>
                                      <span>
                                        <bdi>{asset.role}</bdi> · <bdi>{asset.label}</bdi>（
                                        {formatKindLabel(asset.ref.kind)} v{asset.ref.version}）
                                      </span>
                                      <span className={availabilityBadgeClass(asset.availability)}>
                                        {formatAvailabilityLabel(asset.availability)}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {outputAttachedFiles.length > 0 && (
                              <div
                                className={styles.assetGroup}
                                data-testid={`trace-measurement-files-${measurement.ref.id}-v${measurement.ref.version}`}
                              >
                                <span className={styles.assetGroupLabel}>关联原件 →</span>
                                <ul className={styles.assetList} role="list">
                                  {outputAttachedFiles.map((file) => (
                                    <li
                                      key={`file-${file.edgeId}-${file.key}`}
                                      className={styles.assetItem}
                                    >
                                      <span className={`${styles.badge} ${styles.badgeSuccess}`}>
                                        <bdi>{file.role}</bdi>
                                      </span>
                                      <span>
                                        <bdi>{file.role}</bdi> · <bdi>{file.label}</bdi>（
                                        {formatKindLabel(file.ref.kind)} v{file.ref.version}）
                                      </span>
                                      <span className={availabilityBadgeClass(file.availability)}>
                                        {formatAvailabilityLabel(file.availability)}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        )}

                        {measurement.analyses.length > 0 && (
                          <p className={styles.metaText}>
                            衍生分析版本：
                            {measurement.analyses.map((a, idx) => (
                              <Fragment key={a.key}>
                                {idx > 0 ? ' / ' : null}v{a.version} <bdi>{a.label}</bdi>（
                                {a.analysisId}）
                              </Fragment>
                            ))}
                          </p>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}

              {projection.analysisGroups.length > 0 && (
                <ul className={styles.pathList} role="list">
                  {projection.analysisGroups.map((group) => {
                    const formalSelectedVersion =
                      hasSelectHandler &&
                      Object.hasOwn(effectiveState.selectedAnalysisVersions, group.analysisId)
                        ? effectiveState.selectedAnalysisVersions[group.analysisId]
                        : undefined
                    const localViewedVersion =
                      !hasSelectHandler &&
                      Object.hasOwn(activeLocalViewedVersions, group.analysisId)
                        ? activeLocalViewedVersions[group.analysisId]
                        : undefined
                    const activeVersion = hasSelectHandler
                      ? formalSelectedVersion
                      : localViewedVersion
                    const pendingVersion = Object.hasOwn(
                      activePendingByAnalysisId,
                      group.analysisId,
                    )
                      ? activePendingByAnalysisId[group.analysisId]
                      : undefined
                    const isGroupSubmitting = pendingVersion !== undefined
                    const isFormalAdoptionBlocked = hasSelectHandler && !group.onRootLineage
                    const groupSelectError = Object.hasOwn(
                      activeAnalysisSelectErrors,
                      group.analysisId,
                    )
                      ? activeAnalysisSelectErrors[group.analysisId]
                      : undefined
                    const hasNewerThanSelected =
                      activeVersion !== undefined && activeVersion < group.highestVersionInSnapshot
                    return (
                      <li
                        key={group.analysisId}
                        className={styles.subCard}
                        data-testid={`trace-analysis-group-${group.analysisId}`}
                        data-on-root-lineage={group.onRootLineage ? 'true' : 'false'}
                      >
                        <div className={styles.subCardHeader}>
                          <h4 className={styles.subCardTitle}>
                            分析对象（共 {group.versions.length} 版）
                          </h4>
                          <div className={styles.rootMetaRow}>
                            {!group.onRootLineage && (
                              <span
                                className={`${styles.badge} ${styles.badgeAmber}`}
                                data-testid={`trace-analysis-off-lineage-badge-${group.analysisId}`}
                              >
                                非当前主链关联分析（经共享上下文带出）
                              </span>
                            )}
                            <span
                              className={
                                isGroupSubmitting
                                  ? `${styles.badge} ${styles.badgeRef}`
                                  : activeVersion !== undefined
                                    ? hasSelectHandler
                                      ? `${styles.badge} ${styles.badgeSuccess}`
                                      : `${styles.badge} ${styles.badgeRef}`
                                    : `${styles.badge} ${styles.badgeAmber}`
                              }
                              data-testid={`trace-analysis-selection-${group.analysisId}`}
                            >
                              {hasSelectHandler
                                ? isGroupSubmitting
                                  ? `正在提交正式采用 v${pendingVersion}，等待回执…`
                                  : formalSelectedVersion !== undefined
                                    ? `已选定采用版本：v${formalSelectedVersion}（正式采用已获回执）`
                                    : '未选定采用版本（不自动将最新版本作为采用结论）'
                                : localViewedVersion !== undefined
                                  ? `仅本地查看：v${localViewedVersion}（不改变正式采用的版本）`
                                  : '在此可预览版本，正式采用情况请到“运行与测量”查看'}
                            </span>
                          </div>
                        </div>

                        <div className={styles.analysisIdRow}>
                          <span>完整标识：</span>
                          <code
                            className={styles.fullIdCode}
                            data-testid={`trace-analysis-full-id-${group.analysisId}`}
                          >
                            {group.analysisId}
                          </code>
                        </div>

                        <div
                          className={styles.analysisInputBox}
                          data-testid={`trace-analysis-inputs-${group.analysisId}`}
                        >
                          <p className={styles.analysisInputLabel}>输入来源</p>
                          {group.inputNodes.length > 0 ? (
                            <ul className={styles.assetList} role="list">
                              {group.inputNodes.map((inputNode) => (
                                <li key={inputNode.key} className={styles.assetItem}>
                                  <span>
                                    <bdi>{inputNode.label}</bdi>
                                  </span>
                                  <span className={styles.badge}>
                                    {renderBdiList(inputNode.roles, ' / ')}
                                  </span>
                                  <code className={styles.codeBadge}>
                                    {formatFullRefIdentity(inputNode.ref)}
                                  </code>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className={styles.metaText}>快照内未见显式上游输入节点</p>
                          )}
                        </div>

                        {isFormalAdoptionBlocked && (
                          <p
                            className={styles.metaText}
                            data-testid={`trace-analysis-off-lineage-note-${group.analysisId}`}
                          >
                            提示：该分析归属其他共享上下文测量，请先切换到对应原件或测量节点后再正式采用。
                          </p>
                        )}

                        <div className={styles.versionPickerRow}>
                          {group.versions.map((ver) => {
                            const isPicked = activeVersion === ver.version
                            const actionPrefix = hasSelectHandler ? '正式采用' : '本地查看'
                            const visibleLabel = `${actionPrefix} v${ver.version} · ${ver.label}`
                            const inputSummary = formatInputNodeSummary(
                              ver.inputNodes.length > 0 ? ver.inputNodes : group.inputNodes,
                            )
                            const accessibleLabel = hasSelectHandler
                              ? `${visibleLabel}，分析完整标识 ${group.analysisId}${inputSummary ? `，输入来源 ${inputSummary}` : ''}`
                              : `${visibleLabel}（仅预览，不改变正式采用的版本），分析完整标识 ${group.analysisId}${inputSummary ? `，输入来源 ${inputSummary}` : ''}`
                            return (
                              <button
                                key={ver.key}
                                type="button"
                                className={
                                  isPicked
                                    ? `${styles.versionBtn} ${styles.versionBtnSelected}`
                                    : styles.versionBtn
                                }
                                aria-label={accessibleLabel}
                                aria-pressed={isPicked}
                                aria-busy={isGroupSubmitting || undefined}
                                disabled={isGroupSubmitting || isFormalAdoptionBlocked}
                                data-testid={`trace-analysis-version-${group.analysisId}-v${ver.version}`}
                                data-trace-kind="analysis"
                                data-trace-key={ver.key}
                                onClick={() =>
                                  handleSelectAnalysisVersion(group.analysisId, ver.version)
                                }
                              >
                                <span>
                                  {actionPrefix} v{ver.version} · <bdi>{ver.label}</bdi>
                                </span>
                                {ver.isLatest && (
                                  <span
                                    className={styles.badge}
                                    data-testid={`trace-analysis-latest-badge-${group.analysisId}-v${ver.version}`}
                                  >
                                    最新
                                  </span>
                                )}
                                {!ver.isLatest &&
                                  ver.isHighestInSnapshot &&
                                  projection.snapshotTruncated && (
                                    <span
                                      className={`${styles.badge} ${styles.badgeAmber}`}
                                      data-testid={`trace-analysis-snapshot-highest-badge-${group.analysisId}-v${ver.version}`}
                                    >
                                      快照内最高版（未证实全局最新）
                                    </span>
                                  )}
                                {ver.inputNodes.length > 0 && (
                                  <span className={styles.badge}>
                                    输入：
                                    {renderBdiList(
                                      ver.inputNodes.map((n) => n.label),
                                      '、',
                                    )}
                                  </span>
                                )}
                                {ver.inputRoles.length > 0 && (
                                  <span className={styles.badge}>
                                    {renderBdiList(ver.inputRoles, ' / ')}
                                  </span>
                                )}
                              </button>
                            )
                          })}
                        </div>

                        {groupSelectError && (
                          <p
                            className={`${styles.banner} ${styles.bannerDanger}`}
                            role="alert"
                            data-testid={`trace-analysis-error-${group.analysisId}`}
                          >
                            {groupSelectError}
                          </p>
                        )}

                        {hasNewerThanSelected && (
                          <p
                            className={`${styles.banner} ${styles.bannerAmber}`}
                            role="note"
                            data-testid={`trace-analysis-newer-notice-${group.analysisId}`}
                          >
                            {projection.snapshotTruncated
                              ? `快照内存在更新版本 v${group.highestVersionInSnapshot}（结果已截断，未必为全局最新），当前仍保持您选定的 v${activeVersion}。`
                              : `存在更新版本 v${group.latestVersion ?? group.highestVersionInSnapshot}，当前仍保持您显式选定的 v${activeVersion}。`}
                          </p>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )}

          {activeNode && (
            <section className={styles.card} data-testid="trace-node-inspector">
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>当前选中节点详情</h3>
                <span className={styles.codeBadge}>{traceRefKey(activeNode)}</span>
              </div>
              <dl className={styles.inspectorList}>
                <div className={styles.inspectorRow}>
                  <dt className={styles.inspectorTerm}>显示名称</dt>
                  <dd className={styles.inspectorDef}>
                    <bdi>{activeNode.label}</bdi>
                  </dd>
                </div>
                <div className={styles.inspectorRow}>
                  <dt className={styles.inspectorTerm}>节点身份</dt>
                  <dd className={styles.inspectorDef}>
                    {formatKindLabel(activeNode.kind)} · v{activeNode.version} · {activeNode.id}
                  </dd>
                </div>
                {activeNode.kind === 'sample' && (
                  <div className={styles.inspectorRow}>
                    <dt className={styles.inspectorTerm}>当时状态</dt>
                    <dd className={styles.inspectorDef}>
                      <bdi>{activeNode.state}</bdi>
                    </dd>
                  </div>
                )}
                {(activeNode.kind === 'source' || activeNode.kind === 'file') && (
                  <div className={styles.inspectorRow}>
                    <dt className={styles.inspectorTerm}>原件可用性</dt>
                    <dd className={styles.inspectorDef}>
                      {formatAvailabilityLabel(activeNode.availability)}
                    </dd>
                  </div>
                )}
              </dl>
            </section>
          )}
        </>
      )}
    </section>
  )
}
