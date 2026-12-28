import { Check } from '@sinclair/typebox/value'
import {
  isTraceSnapshot,
  traceRef,
  type TraceEdge,
  type TraceNode,
  type TracePort,
  type TraceRef,
  type TraceSnapshot,
} from '../../../../contracts/trace.ts'
import type {
  DownstreamTracePath,
  G12ReverseTracePathStep,
  G12ReverseTracePathView,
  G12ReverseTraceSectionData,
  ProjectedAnalysisGroup,
  ProjectedAnalysisInputNode,
  ProjectedAnalysisVersion,
  ProjectedMeasurement,
  ProjectedMeasurementAsset,
  ProjectedMeasurementAttachedFile,
  ProjectedMeasurementSampleState,
  ProjectedRetestEvidence,
  ProjectedRetestEvidenceEdge,
  ProjectedSampleRelationScope,
  ProjectedSampleState,
  ReverseTracePath,
  ReverseTraceProjection,
  ReverseTraceStep,
  SameNameNodeGroup,
  SameNameNodeMember,
  TraceController,
  TraceControllerListener,
  TraceControllerState,
  TraceErrorCode,
  TraceNodeKey,
  TraceProjectionOptions,
  TraceWorkspaceError,
  TraceWorkspacePort,
} from './types.ts'

const DEFAULT_MAX_PATHS = 128
const MAX_ALLOWED_PATHS = 1024
const DEFAULT_MAX_DEPTH = 64
const MAX_ALLOWED_DEPTH = 256

const ALLOWED_TRACE_REF_KEYS = new Set(['kind', 'id', 'version'])
const ALLOWED_OPTIONS_KEYS = new Set(['maxPaths', 'maxDepth'])
const ALLOWED_PROJECTION_KEYS = new Set([
  'root',
  'rootKey',
  'rootNode',
  'truncated',
  'snapshotTruncated',
  'pathsTruncated',
  'cycleDetected',
  'hasSamples',
  'hasReversePathSamples',
  'isolatedRoot',
  'paths',
  'downstreamPaths',
  'sampleStates',
  'measurements',
  'analysisGroups',
  'sameNameGroups',
  'nodes',
  'edges',
])
const ALLOWED_UPSTREAM_PATH_KEYS = new Set([
  'pathId',
  'steps',
  'reachedOrigin',
  'reachedSnapshotBoundary',
  'stoppedByCycle',
  'stoppedByDepthLimit',
  'cycleTargetKey',
])
const ALLOWED_DOWNSTREAM_PATH_KEYS = new Set([
  'pathId',
  'steps',
  'reachedTerminal',
  'reachedSnapshotBoundary',
  'stoppedByCycle',
  'stoppedByDepthLimit',
  'cycleTargetKey',
])
const ALLOWED_STEP_KEYS = new Set([
  'ref',
  'key',
  'label',
  'state',
  'availability',
  'edgeIdFromPrev',
  'edgeRoleFromPrev',
])
const EXPLICIT_RETEST_ROLES = new Set(['重测', '复测', 'retest'])

// Rejects ASCII/C1 controls, lone surrogates, Unicode line/paragraph separators,
// and bidirectional control/override/isolate characters that can spoof display text.
const FORBIDDEN_DISPLAY_CHARS_RE = /[\p{Cc}\p{Cs}\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/u

type CodedTraceFailure = Error & {
  readonly code: TraceErrorCode
  readonly status: number
}

type GraphIndexes = {
  readonly nodeByKey: Map<TraceNodeKey, TraceNode>
  readonly edgeById: Map<string, TraceEdge>
  readonly incomingByKey: Map<TraceNodeKey, TraceEdge[]>
  readonly outgoingByKey: Map<TraceNodeKey, TraceEdge[]>
}

type DerivedTraceCollections = {
  readonly hasSamples: boolean
  readonly hasReversePathSamples: boolean
  readonly sampleStates: readonly ProjectedSampleState[]
  readonly measurements: readonly ProjectedMeasurement[]
  readonly analysisGroups: readonly ProjectedAnalysisGroup[]
  readonly sameNameGroups: readonly SameNameNodeGroup[]
}

function createCodedFailure(code: TraceErrorCode, status: number): CodedTraceFailure {
  const error = new Error(code) as CodedTraceFailure
  Object.defineProperty(error, 'code', { value: code, enumerable: true })
  Object.defineProperty(error, 'status', { value: status, enumerable: true })
  return error
}

function isCodedTraceFailure(err: unknown): err is CodedTraceFailure {
  return (
    err instanceof Error &&
    'code' in err &&
    'status' in err &&
    typeof (err as { code?: unknown }).code === 'string' &&
    typeof (err as { status?: unknown }).status === 'number'
  )
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  if (Object.getOwnPropertySymbols(record).length > 0) return false
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false
  }
  return true
}

function deepEqualStrict(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualStrict(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a !== 'object' || typeof b !== 'object') return false
  if (
    Object.getOwnPropertySymbols(a).length > 0 ||
    Object.getOwnPropertySymbols(b).length > 0
  ) {
    return false
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA)
  const keysB = Object.keys(recB)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(recB, key)) return false
    if (!deepEqualStrict(recA[key], recB[key])) return false
  }
  return true
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isSafeDisplayText(text: string): boolean {
  return !FORBIDDEN_DISPLAY_CHARS_RE.test(text) && /[^\s\p{Cf}]/u.test(text)
}

function isExplicitRetestRole(role: string): boolean {
  return EXPLICIT_RETEST_ROLES.has(role.trim().toLowerCase())
}

export function traceRefKey(ref: Pick<TraceRef, 'kind' | 'id' | 'version'>): TraceNodeKey {
  return `${ref.kind}/${ref.id}/${ref.version}`
}

function toTraceRef(node: Pick<TraceRef, 'kind' | 'id' | 'version'>): TraceRef {
  return { kind: node.kind, id: node.id, version: node.version }
}

export function validateTraceRefInput(raw: unknown): TraceRef {
  if (!isPlainRecord(raw)) {
    throw createCodedFailure('INVALID_INPUT', 400)
  }
  let keys: string[]
  try {
    if (Object.getOwnPropertySymbols(raw).length > 0) {
      throw createCodedFailure('INVALID_INPUT', 400)
    }
    keys = Object.keys(raw)
  } catch (err) {
    if (isCodedTraceFailure(err)) throw err
    throw createCodedFailure('INVALID_INPUT', 400)
  }
  const snapshot: Record<string, unknown> = {}
  for (const key of keys) {
    if (!ALLOWED_TRACE_REF_KEYS.has(key)) {
      throw createCodedFailure('INVALID_INPUT', 400)
    }
    try {
      snapshot[key] = raw[key]
    } catch {
      throw createCodedFailure('INVALID_INPUT', 400)
    }
  }
  if (!Check(traceRef, snapshot)) {
    throw createCodedFailure('INVALID_INPUT', 400)
  }
  return {
    kind: snapshot.kind,
    id: snapshot.id,
    version: snapshot.version,
  }
}

function resolveTraceLimits(options?: TraceProjectionOptions): {
  readonly maxPaths: number
  readonly maxDepth: number
} {
  if (options === undefined) {
    return {
      maxPaths: DEFAULT_MAX_PATHS,
      maxDepth: DEFAULT_MAX_DEPTH,
    }
  }
  if (!isPlainRecord(options)) {
    throw createCodedFailure('INVALID_INPUT', 400)
  }
  let keys: string[]
  try {
    if (Object.getOwnPropertySymbols(options).length > 0) {
      throw createCodedFailure('INVALID_INPUT', 400)
    }
    keys = Object.keys(options)
  } catch (err) {
    if (isCodedTraceFailure(err)) throw err
    throw createCodedFailure('INVALID_INPUT', 400)
  }
  const snapshot: Record<string, unknown> = {}
  for (const key of keys) {
    if (!ALLOWED_OPTIONS_KEYS.has(key)) {
      throw createCodedFailure('INVALID_INPUT', 400)
    }
    try {
      snapshot[key] = (options as Record<string, unknown>)[key]
    } catch {
      throw createCodedFailure('INVALID_INPUT', 400)
    }
  }

  const rawMaxPaths = snapshot['maxPaths']
  let maxPaths = DEFAULT_MAX_PATHS
  if (rawMaxPaths !== undefined) {
    if (
      typeof rawMaxPaths !== 'number' ||
      !Number.isFinite(rawMaxPaths) ||
      !Number.isInteger(rawMaxPaths) ||
      rawMaxPaths < 1 ||
      rawMaxPaths > MAX_ALLOWED_PATHS
    ) {
      throw createCodedFailure('INVALID_INPUT', 400)
    }
    maxPaths = rawMaxPaths
  }

  const rawMaxDepth = snapshot['maxDepth']
  let maxDepth = DEFAULT_MAX_DEPTH
  if (rawMaxDepth !== undefined) {
    if (
      typeof rawMaxDepth !== 'number' ||
      !Number.isFinite(rawMaxDepth) ||
      !Number.isInteger(rawMaxDepth) ||
      rawMaxDepth < 1 ||
      rawMaxDepth > MAX_ALLOWED_DEPTH
    ) {
      throw createCodedFailure('INVALID_INPUT', 400)
    }
    maxDepth = rawMaxDepth
  }

  return { maxPaths, maxDepth }
}

function validateAndCloneSnapshot(snapshot: unknown, requestedRoot: TraceRef): TraceSnapshot {
  let cloned: TraceSnapshot
  try {
    if (!isTraceSnapshot(snapshot, requestedRoot)) {
      throw createCodedFailure('INVALID_GRAPH', 422)
    }
    cloned = structuredClone(snapshot)
    if (!isTraceSnapshot(cloned, requestedRoot)) {
      throw createCodedFailure('INVALID_GRAPH', 422)
    }
  } catch (err) {
    if (isCodedTraceFailure(err)) throw err
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  for (const node of cloned.nodes) {
    if (!isSafeDisplayText(node.label)) {
      throw createCodedFailure('INVALID_GRAPH', 422)
    }
    if (node.kind === 'sample' && !isSafeDisplayText(node.state)) {
      throw createCodedFailure('INVALID_GRAPH', 422)
    }
  }

  for (const edge of cloned.edges) {
    if (!isSafeDisplayText(edge.role)) {
      throw createCodedFailure('INVALID_GRAPH', 422)
    }
  }

  return cloned
}

function buildGraphIndexes(cloned: TraceSnapshot): GraphIndexes {
  const nodeByKey = new Map<TraceNodeKey, TraceNode>()
  const edgeById = new Map<string, TraceEdge>()
  const incomingByKey = new Map<TraceNodeKey, TraceEdge[]>()
  const outgoingByKey = new Map<TraceNodeKey, TraceEdge[]>()

  for (const node of cloned.nodes) {
    const key = traceRefKey(node)
    nodeByKey.set(key, node)
    incomingByKey.set(key, [])
    outgoingByKey.set(key, [])
  }

  for (const edge of cloned.edges) {
    edgeById.set(edge.id, edge)
    const fromKey = traceRefKey(edge.from)
    const toKey = traceRefKey(edge.to)
    outgoingByKey.get(fromKey)?.push(edge)
    incomingByKey.get(toKey)?.push(edge)
  }

  for (const edges of incomingByKey.values()) {
    edges.sort((a, b) => {
      const byId = compareLex(a.id, b.id)
      if (byId !== 0) return byId
      const byFrom = compareLex(traceRefKey(a.from), traceRefKey(b.from))
      if (byFrom !== 0) return byFrom
      return compareLex(a.role, b.role)
    })
  }

  for (const edges of outgoingByKey.values()) {
    edges.sort((a, b) => {
      const byId = compareLex(a.id, b.id)
      if (byId !== 0) return byId
      const byTo = compareLex(traceRefKey(a.to), traceRefKey(b.to))
      if (byTo !== 0) return byTo
      return compareLex(a.role, b.role)
    })
  }

  return { nodeByKey, edgeById, incomingByKey, outgoingByKey }
}

function uniqueSortedStrings(values: readonly string[]): readonly string[] {
  return [...new Set<string>(values)].sort(compareLex)
}

function uniqueSortedRefs(refs: readonly TraceRef[]): readonly TraceRef[] {
  const byKey = new Map<TraceNodeKey, TraceRef>()
  for (const ref of refs) {
    const key = traceRefKey(ref)
    if (!byKey.has(key)) {
      byKey.set(key, toTraceRef(ref))
    }
  }
  return [...byKey.entries()]
    .sort(([keyA], [keyB]) => compareLex(keyA, keyB))
    .map(([, ref]) => ref)
}

function buildAnalysisInputNodes(
  incomingEdges: readonly TraceEdge[],
  nodeByKey: ReadonlyMap<TraceNodeKey, TraceNode>,
): readonly ProjectedAnalysisInputNode[] {
  const byKey = new Map<TraceNodeKey, { node: TraceNode; roles: Set<string> }>()
  for (const edge of incomingEdges) {
    const fromKey = traceRefKey(edge.from)
    const fromNode = nodeByKey.get(fromKey)
    if (!fromNode) continue
    const existing = byKey.get(fromKey)
    if (existing) {
      existing.roles.add(edge.role)
    } else {
      byKey.set(fromKey, { node: fromNode, roles: new Set([edge.role]) })
    }
  }
  return [...byKey.entries()]
    .sort(([keyA], [keyB]) => compareLex(keyA, keyB))
    .map(([key, entry]) => ({
      ref: toTraceRef(entry.node),
      key,
      label: entry.node.label,
      roles: [...entry.roles].sort(compareLex),
    }))
}

function mergeAnalysisInputNodes(
  versions: readonly ProjectedAnalysisVersion[],
): readonly ProjectedAnalysisInputNode[] {
  const byKey = new Map<TraceNodeKey, { ref: TraceRef; label: string; roles: Set<string> }>()
  for (const ver of versions) {
    for (const inputNode of ver.inputNodes) {
      const existing = byKey.get(inputNode.key)
      if (existing) {
        for (const role of inputNode.roles) {
          existing.roles.add(role)
        }
      } else {
        byKey.set(inputNode.key, {
          ref: toTraceRef(inputNode.ref),
          label: inputNode.label,
          roles: new Set(inputNode.roles),
        })
      }
    }
  }
  return [...byKey.entries()]
    .sort(([keyA], [keyB]) => compareLex(keyA, keyB))
    .map(([key, entry]) => ({
      ref: entry.ref,
      key,
      label: entry.label,
      roles: [...entry.roles].sort(compareLex),
    }))
}

function buildDerivedCollections(
  cloned: TraceSnapshot,
  nodeByKey: ReadonlyMap<TraceNodeKey, TraceNode>,
  incomingByKey: ReadonlyMap<TraceNodeKey, readonly TraceEdge[]>,
  outgoingByKey: ReadonlyMap<TraceNodeKey, readonly TraceEdge[]>,
  onReversePathKeys: ReadonlySet<TraceNodeKey>,
  downstreamPathKeys: ReadonlySet<TraceNodeKey>,
  pathsTruncated: boolean,
): DerivedTraceCollections {
  const snapshotTruncated = cloned.truncated

  const reversePathSampleIds = new Set<string>()
  for (const key of onReversePathKeys) {
    const node = nodeByKey.get(key)
    if (node && node.kind === 'sample') {
      reversePathSampleIds.add(node.id)
    }
  }

  // 1. Sample historical state-at-use projections (sorted deterministically by (sampleId, version))
  const sampleStates: ProjectedSampleState[] = []
  for (const node of cloned.nodes) {
    if (node.kind !== 'sample') continue
    const key = traceRefKey(node)
    const incoming = incomingByKey.get(key) ?? []
    const outgoing = outgoingByKey.get(key) ?? []
    const onReversePath = onReversePathKeys.has(key)
    const relationScope: ProjectedSampleRelationScope = onReversePath
      ? 'on_reverse_path'
      : downstreamPathKeys.has(key)
        ? 'downstream_of_root'
        : reversePathSampleIds.has(node.id)
          ? 'same_sample_other_version'
          : snapshotTruncated || pathsTruncated
            ? 'truncated_or_unconfirmed'
            : 'shared_context_other_sample'
    sampleStates.push({
      ref: toTraceRef(node),
      key,
      sampleId: node.id,
      version: node.version,
      label: node.label,
      stateAtUse: node.state,
      onReversePath,
      relationScope,
      upstreamRoles: uniqueSortedStrings(incoming.map((e) => e.role)),
      downstreamRoles: uniqueSortedStrings(outgoing.map((e) => e.role)),
    })
  }
  sampleStates.sort((a, b) => {
    const byId = compareLex(a.sampleId, b.sampleId)
    return byId !== 0 ? byId : a.version - b.version
  })

  // 2. Analysis versions & groups (grouped by analysisId, sorted asc, never auto-select latest,
  //    never assert global latest when snapshot is truncated)
  const analysisById = new Map<string, TraceNode[]>()
  for (const node of cloned.nodes) {
    if (node.kind !== 'analysis') continue
    const list = analysisById.get(node.id)
    if (list) list.push(node)
    else analysisById.set(node.id, [node])
  }

  const projectedAnalysisByKey = new Map<TraceNodeKey, ProjectedAnalysisVersion>()
  const analysisGroups: ProjectedAnalysisGroup[] = []

  const sortedAnalysisIds = [...analysisById.keys()].sort(compareLex)
  for (const analysisId of sortedAnalysisIds) {
    const nodesForId = analysisById.get(analysisId) ?? []
    nodesForId.sort((a, b) => a.version - b.version)
    let highestVersionInSnapshot = 0
    for (const node of nodesForId) {
      if (node.version > highestVersionInSnapshot) {
        highestVersionInSnapshot = node.version
      }
    }

    const isCompleteVersionSet = !snapshotTruncated
    const versions: ProjectedAnalysisVersion[] = []
    for (const node of nodesForId) {
      const key = traceRefKey(node)
      const incoming = incomingByKey.get(key) ?? []
      const isHighestInSnapshot = node.version === highestVersionInSnapshot
      const projected: ProjectedAnalysisVersion = {
        ref: toTraceRef(node),
        key,
        analysisId: node.id,
        version: node.version,
        label: node.label,
        isLatest: !snapshotTruncated && isHighestInSnapshot,
        isHighestInSnapshot,
        inputRefs: uniqueSortedRefs(incoming.map((e) => e.from)),
        inputRoles: uniqueSortedStrings(incoming.map((e) => e.role)),
        inputNodes: buildAnalysisInputNodes(incoming, nodeByKey),
      }
      projectedAnalysisByKey.set(key, projected)
      versions.push(projected)
    }

    const groupInputNodes = mergeAnalysisInputNodes(versions)
    const onRootLineage =
      versions.some((v) => onReversePathKeys.has(v.key) || downstreamPathKeys.has(v.key)) ||
      groupInputNodes.some(
        (inputNode) =>
          onReversePathKeys.has(inputNode.key) || downstreamPathKeys.has(inputNode.key),
      )

    analysisGroups.push({
      analysisId,
      versions,
      latestVersion: isCompleteVersionSet ? highestVersionInSnapshot : null,
      highestVersionInSnapshot,
      isCompleteVersionSet,
      onRootLineage,
      inputNodes: groupInputNodes,
      selectedVersion: null,
    })
  }

  // 3. Measurements with explicit edge-role retest evidence & directional source/file assets
  const measurementNodes = cloned.nodes
    .filter((node) => node.kind === 'measurement')
    .sort((a, b) => compareLex(traceRefKey(a), traceRefKey(b)))

  const measurements: ProjectedMeasurement[] = measurementNodes.map((mNode) => {
    const mKey = traceRefKey(mNode)
    const incoming = incomingByKey.get(mKey) ?? []
    const outgoing = outgoingByKey.get(mKey) ?? []

    const sampleByKey = new Map<TraceNodeKey, TraceNode & { kind: 'sample' }>()
    const inputAssets: ProjectedMeasurementAsset[] = []

    for (const edge of incoming) {
      const fromKey = traceRefKey(edge.from)
      const fromNode = nodeByKey.get(fromKey)
      if (!fromNode) continue
      if (fromNode.kind === 'sample') {
        if (!sampleByKey.has(fromKey)) {
          sampleByKey.set(fromKey, fromNode)
        }
      } else if (fromNode.kind === 'source' || fromNode.kind === 'file') {
        inputAssets.push({
          ref: toTraceRef(fromNode),
          key: fromKey,
          label: fromNode.label,
          availability: fromNode.availability,
          direction: 'input',
          role: edge.role,
          edgeId: edge.id,
        })
      }
    }

    inputAssets.sort(
      (a, b) =>
        compareLex(a.key, b.key) ||
        compareLex(a.edgeId, b.edgeId) ||
        compareLex(a.role, b.role),
    )

    const sortedSamples = [...sampleByKey.entries()]
      .sort(([keyA], [keyB]) => compareLex(keyA, keyB))
      .map(([, sampleNode]) => sampleNode)

    const sampleRefs: TraceRef[] = []
    const sampleStatesForM: ProjectedMeasurementSampleState[] = []
    for (const sampleNode of sortedSamples) {
      sampleRefs.push(toTraceRef(sampleNode))
      sampleStatesForM.push({
        ref: toTraceRef(sampleNode),
        label: sampleNode.label,
        state: sampleNode.state,
      })
    }

    const rawAssetRefs: TraceRef[] = []
    const outputAssets: ProjectedMeasurementAsset[] = []
    const analysisVersionByKey = new Map<TraceNodeKey, ProjectedAnalysisVersion>()

    for (const edge of outgoing) {
      const toKey = traceRefKey(edge.to)
      const toNode = nodeByKey.get(toKey)
      if (!toNode) continue
      if (toNode.kind === 'source' || toNode.kind === 'file') {
        rawAssetRefs.push(toTraceRef(toNode))
        outputAssets.push({
          ref: toTraceRef(toNode),
          key: toKey,
          label: toNode.label,
          availability: toNode.availability,
          direction: 'output',
          role: edge.role,
          edgeId: edge.id,
        })
      } else if (toNode.kind === 'analysis') {
        const projected = projectedAnalysisByKey.get(toKey)
        if (projected && !analysisVersionByKey.has(toKey)) {
          analysisVersionByKey.set(toKey, structuredClone(projected))
        }
      }
    }

    outputAssets.sort(
      (a, b) =>
        compareLex(a.key, b.key) ||
        compareLex(a.edgeId, b.edgeId) ||
        compareLex(a.role, b.role),
    )

    const attachedSourceMetaByKey = new Map<
      TraceNodeKey,
      {
        readonly ref: TraceRef
        hasInput: boolean
        hasOutput: boolean
        readonly roles: Set<string>
      }
    >()
    for (const asset of outputAssets) {
      if (asset.ref.kind !== 'source') continue
      const existing = attachedSourceMetaByKey.get(asset.key)
      if (existing) {
        existing.hasOutput = true
        existing.roles.add(asset.role)
      } else {
        attachedSourceMetaByKey.set(asset.key, {
          ref: toTraceRef(asset.ref),
          hasInput: false,
          hasOutput: true,
          roles: new Set([asset.role]),
        })
      }
    }
    for (const asset of inputAssets) {
      if (asset.ref.kind !== 'source') continue
      const existing = attachedSourceMetaByKey.get(asset.key)
      if (existing) {
        existing.hasInput = true
        existing.roles.add(asset.role)
      } else {
        attachedSourceMetaByKey.set(asset.key, {
          ref: toTraceRef(asset.ref),
          hasInput: true,
          hasOutput: false,
          roles: new Set([asset.role]),
        })
      }
    }

    const attachedFiles: ProjectedMeasurementAttachedFile[] = []
    for (const [sourceKey, sourceMeta] of attachedSourceMetaByKey.entries()) {
      const sourceDirection: 'input' | 'output' | 'both' =
        sourceMeta.hasInput && sourceMeta.hasOutput
          ? 'both'
          : sourceMeta.hasInput
            ? 'input'
            : 'output'
      const sourceRoles = [...sourceMeta.roles].sort(compareLex)
      const sourceOutgoing = outgoingByKey.get(sourceKey) ?? []
      for (const fileEdge of sourceOutgoing) {
        const fileKey = traceRefKey(fileEdge.to)
        const fileNode = nodeByKey.get(fileKey)
        if (!fileNode || fileNode.kind !== 'file') continue
        attachedFiles.push({
          ref: toTraceRef(fileNode),
          key: fileKey,
          label: fileNode.label,
          availability: fileNode.availability,
          fromSourceRef: toTraceRef(sourceMeta.ref),
          fromSourceKey: sourceKey,
          sourceDirection,
          sourceRoles,
          role: fileEdge.role,
          edgeId: fileEdge.id,
        })
      }
    }

    attachedFiles.sort(
      (a, b) =>
        compareLex(a.key, b.key) ||
        compareLex(a.fromSourceKey, b.fromSourceKey) ||
        compareLex(a.edgeId, b.edgeId),
    )

    const analyses = [...analysisVersionByKey.values()].sort((a, b) => {
      const byVersion = a.version - b.version
      return byVersion !== 0 ? byVersion : compareLex(a.analysisId, b.analysisId)
    })

    // Explicit edge-role retest evidence ONLY (never infer from UUID, sample reuse/version, or free-text label)
    const explicitRoleEdges: ProjectedRetestEvidenceEdge[] = incoming
      .filter((edge) => isExplicitRetestRole(edge.role))
      .map(
        (edge): ProjectedRetestEvidenceEdge => ({
          edgeId: edge.id,
          from: toTraceRef(edge.from),
          to: toTraceRef(edge.to),
          role: edge.role,
        }),
      )
      .sort((a, b) => compareLex(a.edgeId, b.edgeId))

    const retestEvidence: ProjectedRetestEvidence = {
      status: explicitRoleEdges.length > 0 ? 'explicit_edge_role' : 'none',
      explicitRoleEdges,
    }

    return {
      ref: toTraceRef(mNode),
      key: mKey,
      label: mNode.label,
      onReversePath: onReversePathKeys.has(mKey),
      isRetestCandidate: explicitRoleEdges.length > 0,
      retestEvidence,
      incomingRoles: uniqueSortedStrings(incoming.map((edge) => edge.role)),
      outgoingRoles: uniqueSortedStrings(outgoing.map((edge) => edge.role)),
      sampleRefs,
      sampleStates: sampleStatesForM,
      assetRefs: uniqueSortedRefs(rawAssetRefs),
      inputAssets,
      outputAssets,
      attachedFiles,
      analyses,
      selectedAnalysisVersion: null,
    }
  })

  // 4. Same-name node groups for disambiguation (sorted by label & canonical key)
  const byLabel = new Map<string, TraceNode[]>()
  for (const node of cloned.nodes) {
    const group = byLabel.get(node.label)
    if (group) group.push(node)
    else byLabel.set(node.label, [node])
  }

  const sameNameGroups: SameNameNodeGroup[] = []
  const sortedLabels = [...byLabel.keys()].sort(compareLex)
  for (const label of sortedLabels) {
    const groupNodes = byLabel.get(label) ?? []
    if (groupNodes.length < 2) continue
    const members: SameNameNodeMember[] = groupNodes
      .map((node): SameNameNodeMember => {
        const key = traceRefKey(node)
        return {
          ref: toTraceRef(node),
          key,
          ...(node.kind === 'sample' ? { state: node.state } : {}),
          ...(node.kind === 'source' || node.kind === 'file'
            ? { availability: node.availability }
            : {}),
          onReversePath: onReversePathKeys.has(key),
        }
      })
      .sort((a, b) => compareLex(a.key, b.key))
    sameNameGroups.push({ label, members })
  }

  return {
    hasSamples: sampleStates.length > 0,
    hasReversePathSamples: sampleStates.some((s) => s.onReversePath),
    sampleStates,
    measurements,
    analysisGroups,
    sameNameGroups,
  }
}

function validateTracePath(
  rawPath: unknown,
  direction: 'upstream' | 'downstream',
  requestedKey: TraceNodeKey,
  snapshotTruncated: boolean,
  pathsTruncated: boolean,
  indexes: GraphIndexes,
): { readonly stepKeys: readonly TraceNodeKey[]; readonly stoppedByCycle: boolean } | null {
  if (!isPlainRecord(rawPath)) return null
  const allowedKeys =
    direction === 'upstream' ? ALLOWED_UPSTREAM_PATH_KEYS : ALLOWED_DOWNSTREAM_PATH_KEYS
  if (!hasOnlyAllowedKeys(rawPath, allowedKeys)) return null

  const endFlagKey = direction === 'upstream' ? 'reachedOrigin' : 'reachedTerminal'
  const pathId = rawPath['pathId']
  const reachedEnd = rawPath[endFlagKey]
  const reachedSnapshotBoundary = rawPath['reachedSnapshotBoundary']
  const stoppedByCycle = rawPath['stoppedByCycle']
  const stoppedByDepthLimit = rawPath['stoppedByDepthLimit']
  const rawSteps = rawPath['steps']

  if (
    typeof pathId !== 'string' ||
    !isSafeDisplayText(pathId) ||
    typeof reachedEnd !== 'boolean' ||
    typeof reachedSnapshotBoundary !== 'boolean' ||
    typeof stoppedByCycle !== 'boolean' ||
    typeof stoppedByDepthLimit !== 'boolean' ||
    !Array.isArray(rawSteps) ||
    rawSteps.length < 1
  ) {
    return null
  }

  const seenStepKeys = new Set<TraceNodeKey>()
  const stepKeys: TraceNodeKey[] = []

  for (let i = 0; i < rawSteps.length; i += 1) {
    const rawStep = rawSteps[i]
    if (!isPlainRecord(rawStep) || !hasOnlyAllowedKeys(rawStep, ALLOWED_STEP_KEYS)) {
      return null
    }
    const rawRef = rawStep['ref']
    if (!Check(traceRef, rawRef)) return null
    const stepKey = traceRefKey(rawRef)
    if (rawStep['key'] !== stepKey) return null
    if (seenStepKeys.has(stepKey)) return null
    const node = indexes.nodeByKey.get(stepKey)
    if (!node) return null

    if (rawStep['label'] !== node.label) return null
    const expectedState = node.kind === 'sample' ? node.state : undefined
    if (rawStep['state'] !== expectedState) return null
    const expectedAvailability =
      node.kind === 'source' || node.kind === 'file' ? node.availability : undefined
    if (rawStep['availability'] !== expectedAvailability) return null

    if (i === 0) {
      if (
        stepKey !== requestedKey ||
        rawStep['edgeIdFromPrev'] !== undefined ||
        rawStep['edgeRoleFromPrev'] !== undefined
      ) {
        return null
      }
    } else {
      const edgeId = rawStep['edgeIdFromPrev']
      const edgeRole = rawStep['edgeRoleFromPrev']
      if (typeof edgeId !== 'string' || typeof edgeRole !== 'string') return null
      const edge = indexes.edgeById.get(edgeId)
      if (!edge || edge.role !== edgeRole) return null
      const prevKey = stepKeys[i - 1]!
      const expectedFromKey = direction === 'upstream' ? stepKey : prevKey
      const expectedToKey = direction === 'upstream' ? prevKey : stepKey
      if (traceRefKey(edge.from) !== expectedFromKey || traceRefKey(edge.to) !== expectedToKey) {
        return null
      }
    }

    seenStepKeys.add(stepKey)
    stepKeys.push(stepKey)
  }

  const trueTerminationCount =
    (reachedEnd ? 1 : 0) + (stoppedByCycle ? 1 : 0) + (stoppedByDepthLimit ? 1 : 0)
  if (trueTerminationCount > 1) return null
  if (!reachedSnapshotBoundary && !stoppedByCycle && !stoppedByDepthLimit) return null

  const lastKey = stepKeys[stepKeys.length - 1]!
  const nextEdges =
    (direction === 'upstream'
      ? indexes.incomingByKey.get(lastKey)
      : indexes.outgoingByKey.get(lastKey)) ?? []

  if (stoppedByCycle) {
    if (reachedEnd || reachedSnapshotBoundary || stoppedByDepthLimit) return null
    const cycleTargetKey = rawPath['cycleTargetKey']
    if (typeof cycleTargetKey !== 'string' || !seenStepKeys.has(cycleTargetKey)) return null
    const hasCycleEdge = nextEdges.some((edge) =>
      direction === 'upstream'
        ? traceRefKey(edge.from) === cycleTargetKey
        : traceRefKey(edge.to) === cycleTargetKey,
    )
    if (!hasCycleEdge) return null
  } else {
    if (rawPath['cycleTargetKey'] !== undefined) return null
  }

  if (stoppedByDepthLimit) {
    if (reachedEnd || reachedSnapshotBoundary || !pathsTruncated || nextEdges.length === 0) {
      return null
    }
  }

  if (reachedSnapshotBoundary) {
    if (stoppedByCycle || stoppedByDepthLimit || nextEdges.length !== 0) return null
    if (reachedEnd !== !snapshotTruncated) return null
  }

  if (reachedEnd) {
    if (
      snapshotTruncated ||
      stoppedByCycle ||
      stoppedByDepthLimit ||
      !reachedSnapshotBoundary ||
      nextEdges.length !== 0
    ) {
      return null
    }
  }

  return { stepKeys, stoppedByCycle }
}

function validateReturnedProjectionForRoot(
  value: unknown,
  requestedRoot: TraceRef,
): ReverseTraceProjection {
  let clonedRaw: unknown
  try {
    if (!isPlainRecord(value)) {
      throw createCodedFailure('INVALID_GRAPH', 422)
    }
    clonedRaw = structuredClone(value)
  } catch (err) {
    if (isCodedTraceFailure(err)) throw err
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  if (!isPlainRecord(clonedRaw) || !hasOnlyAllowedKeys(clonedRaw, ALLOWED_PROJECTION_KEYS)) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  const requestedKey = traceRefKey(requestedRoot)

  if (
    typeof clonedRaw['truncated'] !== 'boolean' ||
    typeof clonedRaw['snapshotTruncated'] !== 'boolean' ||
    typeof clonedRaw['pathsTruncated'] !== 'boolean' ||
    typeof clonedRaw['cycleDetected'] !== 'boolean' ||
    typeof clonedRaw['hasSamples'] !== 'boolean' ||
    typeof clonedRaw['hasReversePathSamples'] !== 'boolean' ||
    typeof clonedRaw['isolatedRoot'] !== 'boolean'
  ) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  const snapshotTruncated = clonedRaw['snapshotTruncated']
  const pathsTruncated = clonedRaw['pathsTruncated']
  if (clonedRaw['truncated'] !== (snapshotTruncated || pathsTruncated)) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  // 1. Validate projection.root & projection.rootKey strictly match requestedRoot
  if (!Check(traceRef, clonedRaw['root']) || traceRefKey(clonedRaw['root']) !== requestedKey) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }
  if (typeof clonedRaw['rootKey'] !== 'string' || clonedRaw['rootKey'] !== requestedKey) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  if (
    !Array.isArray(clonedRaw['nodes']) ||
    !Array.isArray(clonedRaw['edges']) ||
    !Array.isArray(clonedRaw['paths']) ||
    !Array.isArray(clonedRaw['downstreamPaths']) ||
    !Array.isArray(clonedRaw['sampleStates']) ||
    !Array.isArray(clonedRaw['measurements']) ||
    !Array.isArray(clonedRaw['analysisGroups']) ||
    !Array.isArray(clonedRaw['sameNameGroups'])
  ) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  // 2. Reconstruct & validate full snapshot graph against requestedRoot (including bidi/control char checks)
  const reconstructedSnapshot = {
    root: clonedRaw['root'],
    nodes: clonedRaw['nodes'],
    edges: clonedRaw['edges'],
    truncated: snapshotTruncated,
  }
  const validatedSnapshot = validateAndCloneSnapshot(reconstructedSnapshot, requestedRoot)
  const indexes = buildGraphIndexes(validatedSnapshot)

  // 3. Validate projection.rootNode matches the validated root node in snapshot
  const expectedRootNode = indexes.nodeByKey.get(requestedKey)
  if (!expectedRootNode || !deepEqualStrict(clonedRaw['rootNode'], expectedRootNode)) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  const rootIncoming = indexes.incomingByKey.get(requestedKey) ?? []
  const rootOutgoing = indexes.outgoingByKey.get(requestedKey) ?? []
  const expectedIsolatedRoot = rootIncoming.length === 0 && rootOutgoing.length === 0
  if (clonedRaw['isolatedRoot'] !== expectedIsolatedRoot) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  // 4. Validate upstream & downstream paths against real snapshot edges, node metadata, and termination rules
  const rawPaths = clonedRaw['paths']
  const rawDownstreamPaths = clonedRaw['downstreamPaths']
  if (rawPaths.length < 1) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }
  if (rootOutgoing.length === 0 ? rawDownstreamPaths.length !== 0 : rawDownstreamPaths.length < 1) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  const onReversePathKeys = new Set<TraceNodeKey>()
  let anyCycleDetected = false

  for (const rawPath of rawPaths) {
    const validatedPath = validateTracePath(
      rawPath,
      'upstream',
      requestedKey,
      snapshotTruncated,
      pathsTruncated,
      indexes,
    )
    if (!validatedPath) {
      throw createCodedFailure('INVALID_GRAPH', 422)
    }
    if (validatedPath.stoppedByCycle) {
      anyCycleDetected = true
    }
    for (const stepKey of validatedPath.stepKeys) {
      onReversePathKeys.add(stepKey)
    }
  }

  const downstreamPathKeys = new Set<TraceNodeKey>()
  for (const rawPath of rawDownstreamPaths) {
    const validatedPath = validateTracePath(
      rawPath,
      'downstream',
      requestedKey,
      snapshotTruncated,
      pathsTruncated,
      indexes,
    )
    if (!validatedPath) {
      throw createCodedFailure('INVALID_GRAPH', 422)
    }
    if (validatedPath.stoppedByCycle) {
      anyCycleDetected = true
    }
    for (const stepKey of validatedPath.stepKeys) {
      downstreamPathKeys.add(stepKey)
    }
  }

  if (clonedRaw['cycleDetected'] !== anyCycleDetected) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  // 5. Recompute canonical derived collections from (validatedSnapshot, onReversePathKeys, downstreamPathKeys, pathsTruncated)
  //    and require exact deep equality to reject any forged/malformed projection fields.
  const expectedDerived = buildDerivedCollections(
    validatedSnapshot,
    indexes.nodeByKey,
    indexes.incomingByKey,
    indexes.outgoingByKey,
    onReversePathKeys,
    downstreamPathKeys,
    pathsTruncated,
  )

  if (
    clonedRaw['hasSamples'] !== expectedDerived.hasSamples ||
    clonedRaw['hasReversePathSamples'] !== expectedDerived.hasReversePathSamples ||
    !deepEqualStrict(clonedRaw['sampleStates'], expectedDerived.sampleStates) ||
    !deepEqualStrict(clonedRaw['measurements'], expectedDerived.measurements) ||
    !deepEqualStrict(clonedRaw['analysisGroups'], expectedDerived.analysisGroups) ||
    !deepEqualStrict(clonedRaw['sameNameGroups'], expectedDerived.sameNameGroups)
  ) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  return clonedRaw as unknown as ReverseTraceProjection
}

function makeStep(node: TraceNode, viaEdge?: TraceEdge): ReverseTraceStep {
  return {
    ref: toTraceRef(node),
    key: traceRefKey(node),
    label: node.label,
    ...(node.kind === 'sample' ? { state: node.state } : {}),
    ...(node.kind === 'source' || node.kind === 'file' ? { availability: node.availability } : {}),
    ...(viaEdge !== undefined
      ? { edgeIdFromPrev: viaEdge.id, edgeRoleFromPrev: viaEdge.role }
      : {}),
  }
}

function cloneSteps(steps: readonly ReverseTraceStep[]): readonly ReverseTraceStep[] {
  return steps.map((step) => ({
    ...step,
    ref: toTraceRef(step.ref),
  }))
}

export function buildProjectionFromSnapshot(
  snapshot: TraceSnapshot,
  requestedRoot: TraceRef,
  options?: TraceProjectionOptions,
): ReverseTraceProjection {
  const cleanRoot = validateTraceRefInput(requestedRoot)
  const { maxPaths, maxDepth } = resolveTraceLimits(options)
  const cloned = validateAndCloneSnapshot(snapshot, cleanRoot)
  const snapshotTruncated = cloned.truncated
  const { nodeByKey, incomingByKey, outgoingByKey } = buildGraphIndexes(cloned)

  const rootKey = traceRefKey(cleanRoot)
  const rootNode = nodeByKey.get(rootKey)
  if (!rootNode) {
    throw createCodedFailure('INVALID_GRAPH', 422)
  }

  const rootIncoming = incomingByKey.get(rootKey) ?? []
  const rootOutgoing = outgoingByKey.get(rootKey) ?? []
  const isolatedRoot = rootIncoming.length === 0 && rootOutgoing.length === 0

  let pathsTruncated = false
  let cycleDetected = false

  // 1. Reverse (upstream) paths: follow incoming edges (edge.to === here -> edge.from)
  const paths: ReverseTracePath[] = []
  const reverseVisited = new Set<TraceNodeKey>([rootKey])
  const reverseSteps: ReverseTraceStep[] = [makeStep(rootNode)]

  const walkUpstream = (currentKey: TraceNodeKey, depth: number): void => {
    const incoming = incomingByKey.get(currentKey) ?? []
    if (incoming.length === 0) {
      if (paths.length >= maxPaths) {
        pathsTruncated = true
        return
      }
      paths.push({
        pathId: `reverse-${paths.length + 1}`,
        steps: cloneSteps(reverseSteps),
        reachedOrigin: !snapshotTruncated,
        reachedSnapshotBoundary: true,
        stoppedByCycle: false,
        stoppedByDepthLimit: false,
      })
      return
    }

    if (depth >= maxDepth) {
      pathsTruncated = true
      if (paths.length >= maxPaths) {
        return
      }
      paths.push({
        pathId: `reverse-${paths.length + 1}`,
        steps: cloneSteps(reverseSteps),
        reachedOrigin: false,
        reachedSnapshotBoundary: false,
        stoppedByCycle: false,
        stoppedByDepthLimit: true,
      })
      return
    }

    for (const edge of incoming) {
      if (paths.length >= maxPaths) {
        pathsTruncated = true
        return
      }
      const prevKey = traceRefKey(edge.from)
      const prevNode = nodeByKey.get(prevKey)
      if (!prevNode) continue

      if (reverseVisited.has(prevKey)) {
        cycleDetected = true
        paths.push({
          pathId: `reverse-${paths.length + 1}`,
          steps: cloneSteps(reverseSteps),
          reachedOrigin: false,
          reachedSnapshotBoundary: false,
          stoppedByCycle: true,
          stoppedByDepthLimit: false,
          cycleTargetKey: prevKey,
        })
        continue
      }

      reverseVisited.add(prevKey)
      reverseSteps.push(makeStep(prevNode, edge))
      walkUpstream(prevKey, depth + 1)
      reverseSteps.pop()
      reverseVisited.delete(prevKey)
    }
  }

  walkUpstream(rootKey, 0)

  // 2. Downstream forward paths: follow outgoing edges from root (only when root has outgoing edges)
  const downstreamPaths: DownstreamTracePath[] = []
  if (rootOutgoing.length > 0) {
    const downVisited = new Set<TraceNodeKey>([rootKey])
    const downSteps: ReverseTraceStep[] = [makeStep(rootNode)]

    const walkDownstream = (currentKey: TraceNodeKey, depth: number): void => {
      const outgoing = outgoingByKey.get(currentKey) ?? []
      if (outgoing.length === 0) {
        if (downstreamPaths.length >= maxPaths) {
          pathsTruncated = true
          return
        }
        downstreamPaths.push({
          pathId: `downstream-${downstreamPaths.length + 1}`,
          steps: cloneSteps(downSteps),
          reachedTerminal: !snapshotTruncated,
          reachedSnapshotBoundary: true,
          stoppedByCycle: false,
          stoppedByDepthLimit: false,
        })
        return
      }

      if (depth >= maxDepth) {
        pathsTruncated = true
        if (downstreamPaths.length >= maxPaths) {
          return
        }
        downstreamPaths.push({
          pathId: `downstream-${downstreamPaths.length + 1}`,
          steps: cloneSteps(downSteps),
          reachedTerminal: false,
          reachedSnapshotBoundary: false,
          stoppedByCycle: false,
          stoppedByDepthLimit: true,
        })
        return
      }

      for (const edge of outgoing) {
        if (downstreamPaths.length >= maxPaths) {
          pathsTruncated = true
          return
        }
        const nextKey = traceRefKey(edge.to)
        const nextNode = nodeByKey.get(nextKey)
        if (!nextNode) continue

        if (downVisited.has(nextKey)) {
          cycleDetected = true
          downstreamPaths.push({
            pathId: `downstream-${downstreamPaths.length + 1}`,
            steps: cloneSteps(downSteps),
            reachedTerminal: false,
            reachedSnapshotBoundary: false,
            stoppedByCycle: true,
            stoppedByDepthLimit: false,
            cycleTargetKey: nextKey,
          })
          continue
        }

        downVisited.add(nextKey)
        downSteps.push(makeStep(nextNode, edge))
        walkDownstream(nextKey, depth + 1)
        downSteps.pop()
        downVisited.delete(nextKey)
      }
    }

    walkDownstream(rootKey, 0)
  }

  const onReversePathKeys = new Set<TraceNodeKey>()
  for (const path of paths) {
    for (const step of path.steps) {
      onReversePathKeys.add(step.key)
    }
  }

  const downstreamPathKeys = new Set<TraceNodeKey>()
  for (const path of downstreamPaths) {
    for (const step of path.steps) {
      downstreamPathKeys.add(step.key)
    }
  }

  const derived = buildDerivedCollections(
    cloned,
    nodeByKey,
    incomingByKey,
    outgoingByKey,
    onReversePathKeys,
    downstreamPathKeys,
    pathsTruncated,
  )

  return {
    root: structuredClone(cleanRoot),
    rootKey,
    rootNode: structuredClone(rootNode),
    truncated: snapshotTruncated || pathsTruncated,
    snapshotTruncated,
    pathsTruncated,
    cycleDetected,
    hasSamples: derived.hasSamples,
    hasReversePathSamples: derived.hasReversePathSamples,
    isolatedRoot,
    paths,
    downstreamPaths,
    sampleStates: derived.sampleStates,
    measurements: derived.measurements,
    analysisGroups: derived.analysisGroups,
    sameNameGroups: derived.sameNameGroups,
    nodes: structuredClone(cloned.nodes),
    edges: structuredClone(cloned.edges),
  }
}

export function createTracePortWorkspaceAdapter(
  port: TracePort,
  options?: TraceProjectionOptions,
): TraceWorkspacePort {
  const limits = resolveTraceLimits(options)
  return {
    async loadTrace(root: TraceRef, signal?: AbortSignal): Promise<ReverseTraceProjection> {
      const cleanRoot = validateTraceRefInput(root)
      signal?.throwIfAborted()

      let snapshot: TraceSnapshot | null
      try {
        snapshot = await port.read(structuredClone(cleanRoot), signal)
      } catch (err: unknown) {
        if (signal?.aborted) {
          signal.throwIfAborted()
        }
        if (isAbortError(err)) {
          throw createCodedFailure('TEMPORARY_FAILURE', 503)
        }
        throw err
      }

      signal?.throwIfAborted()
      if (snapshot === null) {
        throw createCodedFailure('NOT_FOUND', 404)
      }
      return buildProjectionFromSnapshot(snapshot, cleanRoot, limits)
    },
  }
}

function toG12Step(step: ReverseTraceStep): G12ReverseTracePathStep {
  return {
    ref: toTraceRef(step.ref),
    label: step.label,
    ...(step.state !== undefined ? { state: step.state } : {}),
    ...(step.availability !== undefined ? { availability: step.availability } : {}),
    ...(step.edgeRoleFromPrev !== undefined ? { edgeRoleFromPrev: step.edgeRoleFromPrev } : {}),
  }
}

export function toG12DownstreamContextPaths(
  projection: ReverseTraceProjection,
): readonly G12ReverseTracePathView[] {
  return projection.downstreamPaths.map((path) => ({
    pathId: path.pathId,
    direction: 'downstream' as const,
    steps: path.steps.map(toG12Step),
  }))
}

export function toG12ReverseTraceSectionData(
  projection: ReverseTraceProjection,
): G12ReverseTraceSectionData {
  const upstreamPaths: readonly G12ReverseTracePathView[] = projection.paths.map((path) => ({
    pathId: path.pathId,
    direction: 'upstream' as const,
    steps: path.steps.map(toG12Step),
  }))
  const downstreamPaths = toG12DownstreamContextPaths(projection)

  return {
    root: toTraceRef(projection.root),
    rootLabel: projection.rootNode.label,
    truncated: projection.truncated,
    paths: upstreamPaths,
    downstreamPaths,
  }
}

export function isAbortError(err: unknown): boolean {
  try {
    if (!err || typeof err !== 'object') return false
    if (err instanceof DOMException && err.name === 'AbortError') return true
    if (err instanceof Error && err.name === 'AbortError') return true
    const candidate = err as { readonly name?: unknown; readonly code?: unknown }
    return candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR'
  } catch {
    return false
  }
}

function extractErrorCodeAndStatus(
  err: unknown,
): { code?: string | undefined; status?: number | undefined } {
  try {
    if (!err || typeof err !== 'object') return {}
    const record = err as Record<string, unknown>

    let nested: Record<string, unknown> | null = null
    try {
      const rawNested = record['error']
      if (rawNested && typeof rawNested === 'object') {
        nested = rawNested as Record<string, unknown>
      }
    } catch {
      nested = null
    }

    let codeCandidate: string | undefined
    try {
      const directCode = record['code']
      if (typeof directCode === 'string') {
        codeCandidate = directCode
      } else if (nested) {
        const nestedCode = nested['code']
        if (typeof nestedCode === 'string') {
          codeCandidate = nestedCode
        }
      }
    } catch {
      codeCandidate = undefined
    }

    let statusCandidate: number | undefined
    try {
      const directStatus = record['status']
      if (typeof directStatus === 'number' && Number.isSafeInteger(directStatus)) {
        statusCandidate = directStatus
      } else {
        const statusCode = record['statusCode']
        if (typeof statusCode === 'number' && Number.isSafeInteger(statusCode)) {
          statusCandidate = statusCode
        }
      }
    } catch {
      statusCandidate = undefined
    }

    return { code: codeCandidate, status: statusCandidate }
  } catch {
    return {}
  }
}

export function normalizeTraceError(err: unknown): TraceWorkspaceError {
  const { code, status } = extractErrorCodeAndStatus(err)

  if (code === 'NOT_FOUND' || status === 404) {
    return {
      code: 'NOT_FOUND',
      title: '未找到追溯目标',
      message: '未找到目标或当前账号无权查看，已隐藏其他空间信息。',
      retryable: false,
    }
  }
  if (code === 'SESSION_EXPIRED' || status === 401) {
    return {
      code: 'SESSION_EXPIRED',
      title: '登录会话已失效',
      message: '当前登录会话已失效，请重新登录后再查看追溯链路。',
      retryable: false,
    }
  }
  if (code === 'FORBIDDEN' || status === 403) {
    return {
      code: 'FORBIDDEN',
      title: '当前账号无查看权限',
      message: '当前账号权限范围不允许查看该追溯对象。',
      retryable: false,
    }
  }
  if (code === 'INVALID_GRAPH' || status === 422) {
    return {
      code: 'INVALID_GRAPH',
      title: '追溯关系结构异常',
      message: '追溯快照未通过结构校验（存在断链、目标不匹配、越界或非法节点），已停止展示。',
      retryable: true,
    }
  }
  if (code === 'INVALID_INPUT' || status === 400) {
    return {
      code: 'INVALID_INPUT',
      title: '追溯目标参数无效',
      message: '目标类型、标识或版本号格式无效，请重新选择有效对象。',
      retryable: false,
    }
  }
  return {
    code: 'TEMPORARY_FAILURE',
    title: '追溯结果暂时无法加载',
    message: '读取反向追溯服务时发生临时故障，请稍后重试。',
    retryable: true,
  }
}

function makeEmptyIdleState(scopeId: string): TraceControllerState {
  return {
    scopeId,
    status: 'idle',
    requestedRoot: null,
    projection: null,
    error: null,
    selectedAnalysisVersions: {},
    activeNodeKey: null,
  }
}

export function createTraceController(options: {
  readonly scopeId: string
  readonly port: TraceWorkspacePort
}): TraceController {
  let currentScopeId = options.scopeId
  let currentPort = options.port
  let requestSeq = 0
  let activeAbort: AbortController | null = null
  let disposed = false
  const listeners = new Set<TraceControllerListener>()

  let state: TraceControllerState = makeEmptyIdleState(currentScopeId)

  const emit = (): void => {
    const snapshot = state
    for (const listener of [...listeners]) {
      listener(snapshot)
    }
  }

  const abortInFlight = (): void => {
    if (activeAbort) {
      const controllerToAbort = activeAbort
      activeAbort = null
      controllerToAbort.abort()
    }
  }

  const load = async (root: TraceRef): Promise<void> => {
    if (disposed) return
    requestSeq += 1
    const seq = requestSeq

    let clonedRoot: TraceRef
    try {
      clonedRoot = validateTraceRefInput(root)
    } catch (err: unknown) {
      state = {
        scopeId: currentScopeId,
        status: 'error',
        requestedRoot: null,
        projection: null,
        error: normalizeTraceError(err),
        selectedAnalysisVersions: {},
        activeNodeKey: null,
      }
      abortInFlight()
      if (!disposed && seq === requestSeq) {
        emit()
      }
      return
    }

    const scopeAtStart = currentScopeId
    const portAtStart = currentPort
    const abortController = new AbortController()
    const prevAbort = activeAbort
    activeAbort = abortController

    state = {
      scopeId: currentScopeId,
      status: 'loading',
      requestedRoot: toTraceRef(clonedRoot),
      projection: null,
      error: null,
      selectedAnalysisVersions: {},
      activeNodeKey: null,
    }
    if (prevAbort) {
      prevAbort.abort()
    }
    if (disposed || seq !== requestSeq) {
      return
    }
    emit()

    try {
      const rawProjection = await portAtStart.loadTrace(
        toTraceRef(clonedRoot),
        abortController.signal,
      )
      if (
        disposed ||
        seq !== requestSeq ||
        scopeAtStart !== currentScopeId ||
        portAtStart !== currentPort ||
        abortController.signal.aborted
      ) {
        return
      }
      const validatedProjection = validateReturnedProjectionForRoot(rawProjection, clonedRoot)
      if (activeAbort === abortController) {
        activeAbort = null
      }
      state = {
        scopeId: currentScopeId,
        status: 'ready',
        requestedRoot: toTraceRef(clonedRoot),
        projection: validatedProjection,
        error: null,
        selectedAnalysisVersions: {},
        activeNodeKey: validatedProjection.rootKey,
      }
      emit()
    } catch (err: unknown) {
      if (
        disposed ||
        seq !== requestSeq ||
        scopeAtStart !== currentScopeId ||
        portAtStart !== currentPort ||
        abortController.signal.aborted
      ) {
        return
      }
      if (activeAbort === abortController) {
        activeAbort = null
      }
      const normalized = normalizeTraceError(err)
      state = {
        scopeId: currentScopeId,
        status: normalized.code === 'NOT_FOUND' ? 'not_found' : 'error',
        requestedRoot: toTraceRef(clonedRoot),
        projection: null,
        error: normalized,
        selectedAnalysisVersions: {},
        activeNodeKey: null,
      }
      emit()
    }
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    load,
    retry: async () => {
      if (disposed || !state.requestedRoot) return
      await load(state.requestedRoot)
    },
    clear: () => {
      if (disposed) return
      requestSeq += 1
      const resetSeq = requestSeq
      state = makeEmptyIdleState(currentScopeId)
      abortInFlight()
      if (!disposed && requestSeq === resetSeq) {
        emit()
      }
    },
    setScope: (nextScopeId) => {
      if (disposed || nextScopeId === currentScopeId) return
      currentScopeId = nextScopeId
      requestSeq += 1
      const resetSeq = requestSeq
      state = makeEmptyIdleState(nextScopeId)
      abortInFlight()
      if (!disposed && requestSeq === resetSeq) {
        emit()
      }
    },
    setPort: (nextPort) => {
      if (disposed || nextPort === currentPort) return
      currentPort = nextPort
      requestSeq += 1
      const resetSeq = requestSeq
      state = makeEmptyIdleState(currentScopeId)
      abortInFlight()
      if (!disposed && requestSeq === resetSeq) {
        emit()
      }
    },
    selectAnalysisVersion: (analysisId, version) => {
      if (disposed || !state.projection) return
      const group = state.projection.analysisGroups.find((g) => g.analysisId === analysisId)
      if (!group || !group.onRootLineage || !group.versions.some((v) => v.version === version)) {
        return
      }
      state = {
        ...state,
        selectedAnalysisVersions: {
          ...state.selectedAnalysisVersions,
          [analysisId]: version,
        },
      }
      emit()
    },
    selectNode: (key) => {
      if (disposed) return
      if (key !== null && state.projection) {
        const exists = state.projection.nodes.some((n) => traceRefKey(n) === key)
        if (!exists) return
      }
      state = {
        ...state,
        activeNodeKey: key,
      }
      emit()
    },
    dispose: () => {
      disposed = true
      requestSeq += 1
      abortInFlight()
      listeners.clear()
    },
  }
}
