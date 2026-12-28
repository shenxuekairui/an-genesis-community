import type { TraceEdge, TraceNode, TracePort, TraceRef } from '../../../../contracts/trace.ts'

export type TraceErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'SESSION_EXPIRED'
  | 'INVALID_GRAPH'
  | 'TEMPORARY_FAILURE'

export class TraceFeatureError extends Error {
  readonly status: number
  readonly code: TraceErrorCode
  readonly details?: unknown

  constructor(status: number, code: TraceErrorCode, details?: unknown) {
    super(code)
    this.name = 'TraceFeatureError'
    this.status = status
    this.code = code
    if (details !== undefined) {
      this.details = details
    }
  }
}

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

export type ReverseTraceOptions = {
  readonly maxPaths?: number | undefined
  readonly maxDepth?: number | undefined
}

export type TraceServiceOptions = {
  readonly port: TracePort
  readonly maxPaths?: number | undefined
  readonly maxDepth?: number | undefined
}

export type TraceService = {
  queryReverseTrace(root: TraceRef, signal?: AbortSignal): Promise<ReverseTraceProjection>
}
