import type { TraceEdge, TraceNode, TraceRef } from '../../../../contracts/trace.ts'

export type TraceErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'SESSION_EXPIRED'
  | 'INVALID_GRAPH'
  | 'TEMPORARY_FAILURE'

export type TraceNodeKey = string

export type TraceAssetAvailability = 'managed' | 'external' | 'missing' | 'text'

export type ReverseTraceStep = {
  readonly ref: TraceRef
  readonly key: TraceNodeKey
  readonly label: string
  readonly state?: string | undefined
  readonly availability?: TraceAssetAvailability | undefined
  readonly edgeIdFromPrev?: string | undefined
  readonly edgeRoleFromPrev?: string | undefined
}

export type ReverseTracePath = {
  readonly pathId: string
  readonly steps: readonly ReverseTraceStep[]
  readonly reachedOrigin: boolean
  readonly reachedSnapshotBoundary: boolean
  readonly stoppedByCycle: boolean
  readonly stoppedByDepthLimit: boolean
  readonly cycleTargetKey?: TraceNodeKey | undefined
}

export type DownstreamTracePath = {
  readonly pathId: string
  readonly steps: readonly ReverseTraceStep[]
  readonly reachedTerminal: boolean
  readonly reachedSnapshotBoundary: boolean
  readonly stoppedByCycle: boolean
  readonly stoppedByDepthLimit: boolean
  readonly cycleTargetKey?: TraceNodeKey | undefined
}

export type ProjectedSampleRelationScope =
  | 'on_reverse_path'
  | 'same_sample_other_version'
  | 'downstream_of_root'
  | 'truncated_or_unconfirmed'
  | 'shared_context_other_sample'

export type ProjectedSampleState = {
  readonly ref: TraceRef
  readonly key: TraceNodeKey
  readonly sampleId: string
  readonly version: number
  readonly label: string
  readonly stateAtUse: string
  readonly onReversePath: boolean
  readonly relationScope: ProjectedSampleRelationScope
  readonly upstreamRoles: readonly string[]
  readonly downstreamRoles: readonly string[]
}

export type ProjectedAnalysisInputNode = {
  readonly ref: TraceRef
  readonly key: TraceNodeKey
  readonly label: string
  readonly roles: readonly string[]
}

export type ProjectedAnalysisVersion = {
  readonly ref: TraceRef
  readonly key: TraceNodeKey
  readonly analysisId: string
  readonly version: number
  readonly label: string
  readonly isLatest: boolean
  readonly isHighestInSnapshot: boolean
  readonly inputRefs: readonly TraceRef[]
  readonly inputRoles: readonly string[]
  readonly inputNodes: readonly ProjectedAnalysisInputNode[]
}

export type ProjectedAnalysisGroup = {
  readonly analysisId: string
  readonly versions: readonly ProjectedAnalysisVersion[]
  /**
   * Global latest version ONLY when `!snapshot.truncated` (`isCompleteVersionSet === true`);
   * strictly `null` when the snapshot is truncated so partial results never assert global latest.
   */
  readonly latestVersion: number | null
  readonly highestVersionInSnapshot: number
  readonly isCompleteVersionSet: boolean
  readonly onRootLineage: boolean
  readonly inputNodes: readonly ProjectedAnalysisInputNode[]
  readonly selectedVersion: null
}

export type ProjectedMeasurementSampleState = {
  readonly ref: TraceRef
  readonly label: string
  readonly state: string
}

export type ProjectedRetestEvidenceEdge = {
  readonly edgeId: string
  readonly from: TraceRef
  readonly to: TraceRef
  readonly role: string
}

export type ProjectedRetestEvidence = {
  readonly status: 'explicit_edge_role' | 'none'
  readonly explicitRoleEdges: readonly ProjectedRetestEvidenceEdge[]
}

export type ProjectedMeasurementAsset = {
  readonly ref: TraceRef
  readonly key: TraceNodeKey
  readonly label: string
  readonly availability: TraceAssetAvailability
  readonly direction: 'input' | 'output'
  readonly role: string
  readonly edgeId: string
}

export type ProjectedMeasurementAttachedFile = {
  readonly ref: TraceRef
  readonly key: TraceNodeKey
  readonly label: string
  readonly availability: TraceAssetAvailability
  readonly fromSourceRef: TraceRef
  readonly fromSourceKey: TraceNodeKey
  readonly sourceDirection: 'input' | 'output' | 'both'
  readonly sourceRoles: readonly string[]
  readonly role: string
  readonly edgeId: string
}

export type ProjectedMeasurement = {
  readonly ref: TraceRef
  readonly key: TraceNodeKey
  readonly label: string
  readonly onReversePath: boolean
  readonly isRetestCandidate: boolean
  readonly retestEvidence: ProjectedRetestEvidence
  readonly incomingRoles: readonly string[]
  readonly outgoingRoles: readonly string[]
  readonly sampleRefs: readonly TraceRef[]
  readonly sampleStates: readonly ProjectedMeasurementSampleState[]
  /**
   * Deduplicated direct output asset refs (`measurement -> source/file`),
   * sorted by canonical node key. Preserved for backward compatibility while
   * `inputAssets`, `outputAssets`, and `attachedFiles` carry full direction
   * and role semantics.
   */
  readonly assetRefs: readonly TraceRef[]
  readonly inputAssets: readonly ProjectedMeasurementAsset[]
  readonly outputAssets: readonly ProjectedMeasurementAsset[]
  readonly attachedFiles: readonly ProjectedMeasurementAttachedFile[]
  readonly analyses: readonly ProjectedAnalysisVersion[]
  readonly selectedAnalysisVersion: null
}

export type SameNameNodeMember = {
  readonly ref: TraceRef
  readonly key: TraceNodeKey
  readonly state?: string | undefined
  readonly availability?: TraceAssetAvailability | undefined
  readonly onReversePath: boolean
}

export type SameNameNodeGroup = {
  readonly label: string
  readonly members: readonly SameNameNodeMember[]
}

export type ReverseTraceProjection = {
  readonly root: TraceRef
  readonly rootKey: TraceNodeKey
  readonly rootNode: TraceNode
  readonly truncated: boolean
  readonly snapshotTruncated: boolean
  readonly pathsTruncated: boolean
  readonly cycleDetected: boolean
  readonly hasSamples: boolean
  readonly hasReversePathSamples: boolean
  readonly isolatedRoot: boolean
  readonly paths: readonly ReverseTracePath[]
  readonly downstreamPaths: readonly DownstreamTracePath[]
  readonly sampleStates: readonly ProjectedSampleState[]
  readonly measurements: readonly ProjectedMeasurement[]
  readonly analysisGroups: readonly ProjectedAnalysisGroup[]
  readonly sameNameGroups: readonly SameNameNodeGroup[]
  readonly nodes: readonly TraceNode[]
  readonly edges: readonly TraceEdge[]
}

export type G12ReverseTracePathStep = {
  readonly ref: TraceRef
  readonly label: string
  readonly state?: string | undefined
  readonly availability?: TraceAssetAvailability | undefined
  readonly edgeRoleFromPrev?: string | undefined
}

export type G12ReverseTracePathView = {
  readonly pathId: string
  readonly direction?: 'upstream' | 'downstream' | undefined
  readonly steps: readonly G12ReverseTracePathStep[]
}

export type G12ReverseTraceSectionData = {
  readonly root: TraceRef
  readonly rootLabel: string
  readonly truncated: boolean
  readonly paths: readonly G12ReverseTracePathView[]
  readonly downstreamPaths?: readonly G12ReverseTracePathView[] | undefined
}

export type TraceProjectionOptions = {
  readonly maxPaths?: number | undefined
  readonly maxDepth?: number | undefined
}

export interface TraceWorkspacePort {
  loadTrace(root: TraceRef, signal?: AbortSignal): Promise<ReverseTraceProjection>
}

export type TraceWorkspaceError = {
  readonly code: TraceErrorCode
  readonly title: string
  readonly message: string
  readonly retryable: boolean
}

export type TraceControllerStatus = 'idle' | 'loading' | 'ready' | 'not_found' | 'error'

export type TraceControllerState = {
  readonly scopeId: string
  readonly status: TraceControllerStatus
  readonly requestedRoot: TraceRef | null
  readonly projection: ReverseTraceProjection | null
  readonly error: TraceWorkspaceError | null
  readonly selectedAnalysisVersions: Readonly<Record<string, number>>
  readonly activeNodeKey: TraceNodeKey | null
}

export type TraceControllerListener = (state: TraceControllerState) => void

export interface TraceController {
  getState(): TraceControllerState
  subscribe(listener: TraceControllerListener): () => void
  load(root: TraceRef): Promise<void>
  retry(): Promise<void>
  clear(): void
  setScope(nextScopeId: string): void
  setPort(nextPort: TraceWorkspacePort): void
  selectAnalysisVersion(analysisId: string, version: number): void
  selectNode(key: TraceNodeKey | null): void
  dispose(): void
}

export type TraceTargetOption = {
  readonly ref: TraceRef
  readonly title: string
  readonly subtitle?: string | undefined
}

export type TraceWorkspaceProps = {
  readonly scopeId: string
  readonly port: TraceWorkspacePort
  readonly initialRoot?: TraceRef | null | undefined
  readonly availableTargets?: readonly TraceTargetOption[] | undefined
  readonly onSelectNode?: ((node: TraceNode) => void) | undefined
  readonly onSelectAnalysisVersion?:
    | ((analysisId: string, version: number, root: TraceRef) => void | Promise<void>)
    | undefined
  readonly onTraceLoaded?: ((projection: ReverseTraceProjection) => void) | undefined
}
