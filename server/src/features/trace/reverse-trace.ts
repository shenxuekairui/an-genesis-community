import { Check } from '@sinclair/typebox/value'
import {
  isTraceSnapshot,
  traceRef,
  type TraceEdge,
  type TraceNode,
  type TraceRef,
  type TraceSnapshot,
} from '../../../../contracts/trace.ts'
import {
  TraceFeatureError,
  type DownstreamTracePath,
  type ProjectedAnalysisGroup,
  type ProjectedAnalysisInputNode,
  type ProjectedAnalysisVersion,
  type ProjectedMeasurement,
  type ProjectedMeasurementAsset,
  type ProjectedMeasurementAttachedFile,
  type ProjectedMeasurementSampleState,
  type ProjectedRetestEvidence,
  type ProjectedRetestEvidenceEdge,
  type ProjectedSampleRelationScope,
  type ProjectedSampleState,
  type ReverseTraceOptions,
  type ReverseTracePath,
  type ReverseTraceProjection,
  type ReverseTraceStep,
  type SameNameNodeGroup,
  type SameNameNodeMember,
  type TraceNodeKey,
} from './types.ts'

export const DEFAULT_MAX_PATHS = 128
export const MAX_ALLOWED_PATHS = 1024
export const DEFAULT_MAX_DEPTH = 64
export const MAX_ALLOWED_DEPTH = 256

const ALLOWED_TRACE_REF_KEYS = new Set(['kind', 'id', 'version'])
const ALLOWED_OPTIONS_KEYS = new Set(['maxPaths', 'maxDepth'])

// Rejects ASCII/C1 controls, lone surrogates, Unicode line/paragraph separators,
// and bidirectional control/override/isolate characters that can spoof display text.
const FORBIDDEN_DISPLAY_CHARS_RE = /[\p{Cc}\p{Cs}\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/u

export type ResolvedTraceLimits = {
  readonly maxPaths: number
  readonly maxDepth: number
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isSafeDisplayText(text: string): boolean {
  return !FORBIDDEN_DISPLAY_CHARS_RE.test(text) && /[^\s\p{Cf}]/u.test(text)
}

export function traceRefKey(ref: Pick<TraceRef, 'kind' | 'id' | 'version'>): TraceNodeKey {
  return `${ref.kind}/${ref.id}/${ref.version}`
}

function toTraceRef(node: Pick<TraceRef, 'kind' | 'id' | 'version'>): TraceRef {
  return {
    kind: node.kind,
    id: node.id,
    version: node.version,
  }
}

export function validateTraceRefInput(raw: unknown): TraceRef {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TraceFeatureError(400, 'INVALID_INPUT')
  }
  let keys: string[]
  try {
    if (Object.getOwnPropertySymbols(raw).length > 0) {
      throw new TraceFeatureError(400, 'INVALID_INPUT')
    }
    keys = Object.keys(raw)
  } catch (err) {
    if (err instanceof TraceFeatureError) throw err
    throw new TraceFeatureError(400, 'INVALID_INPUT')
  }
  const snapshot: Record<string, unknown> = {}
  for (const key of keys) {
    if (!ALLOWED_TRACE_REF_KEYS.has(key)) {
      throw new TraceFeatureError(400, 'INVALID_INPUT')
    }
    try {
      snapshot[key] = (raw as Record<string, unknown>)[key]
    } catch {
      throw new TraceFeatureError(400, 'INVALID_INPUT')
    }
  }
  if (!Check(traceRef, snapshot)) {
    throw new TraceFeatureError(400, 'INVALID_INPUT')
  }
  return {
    kind: snapshot.kind,
    id: snapshot.id,
    version: snapshot.version,
  }
}

export function resolveTraceLimits(options?: ReverseTraceOptions): ResolvedTraceLimits {
  if (options === undefined) {
    return {
      maxPaths: DEFAULT_MAX_PATHS,
      maxDepth: DEFAULT_MAX_DEPTH,
    }
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TraceFeatureError(400, 'INVALID_INPUT')
  }
  let keys: string[]
  try {
    if (Object.getOwnPropertySymbols(options).length > 0) {
      throw new TraceFeatureError(400, 'INVALID_INPUT')
    }
    keys = Object.keys(options)
  } catch (err) {
    if (err instanceof TraceFeatureError) throw err
    throw new TraceFeatureError(400, 'INVALID_INPUT')
  }
  const snapshot: Record<string, unknown> = {}
  for (const key of keys) {
    if (!ALLOWED_OPTIONS_KEYS.has(key)) {
      throw new TraceFeatureError(400, 'INVALID_INPUT')
    }
    try {
      snapshot[key] = (options as Record<string, unknown>)[key]
    } catch {
      throw new TraceFeatureError(400, 'INVALID_INPUT')
    }
  }

  const rawMaxPaths = snapshot.maxPaths
  const rawMaxDepth = snapshot.maxDepth

  let maxPaths = DEFAULT_MAX_PATHS
  if (rawMaxPaths !== undefined) {
    if (
      typeof rawMaxPaths !== 'number' ||
      !Number.isFinite(rawMaxPaths) ||
      !Number.isInteger(rawMaxPaths) ||
      rawMaxPaths < 1 ||
      rawMaxPaths > MAX_ALLOWED_PATHS
    ) {
      throw new TraceFeatureError(400, 'INVALID_INPUT')
    }
    maxPaths = rawMaxPaths
  }

  let maxDepth = DEFAULT_MAX_DEPTH
  if (rawMaxDepth !== undefined) {
    if (
      typeof rawMaxDepth !== 'number' ||
      !Number.isFinite(rawMaxDepth) ||
      !Number.isInteger(rawMaxDepth) ||
      rawMaxDepth < 1 ||
      rawMaxDepth > MAX_ALLOWED_DEPTH
    ) {
      throw new TraceFeatureError(400, 'INVALID_INPUT')
    }
    maxDepth = rawMaxDepth
  }

  return { maxPaths, maxDepth }
}

function validateAndCloneSnapshot(snapshot: unknown, requestedRoot: TraceRef): TraceSnapshot {
  let cloned: TraceSnapshot
  try {
    if (!isTraceSnapshot(snapshot, requestedRoot)) {
      throw new TraceFeatureError(422, 'INVALID_GRAPH', { reason: 'INVALID_SNAPSHOT' })
    }
    cloned = structuredClone(snapshot)
    if (!isTraceSnapshot(cloned, requestedRoot)) {
      throw new TraceFeatureError(422, 'INVALID_GRAPH', { reason: 'UNSTABLE_SNAPSHOT' })
    }
  } catch (err) {
    if (err instanceof TraceFeatureError) throw err
    throw new TraceFeatureError(422, 'INVALID_GRAPH', { reason: 'UNREADABLE_SNAPSHOT' })
  }

  for (const node of cloned.nodes) {
    if (!isSafeDisplayText(node.label)) {
      throw new TraceFeatureError(422, 'INVALID_GRAPH', { reason: 'UNSAFE_NODE_LABEL' })
    }
    if (node.kind === 'sample' && !isSafeDisplayText(node.state)) {
      throw new TraceFeatureError(422, 'INVALID_GRAPH', { reason: 'UNSAFE_SAMPLE_STATE' })
    }
  }

  for (const edge of cloned.edges) {
    if (!isSafeDisplayText(edge.role)) {
      throw new TraceFeatureError(422, 'INVALID_GRAPH', { reason: 'UNSAFE_EDGE_ROLE' })
    }
  }

  return cloned
}

function buildTraceStep(node: TraceNode, viaEdge?: TraceEdge): ReverseTraceStep {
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

function uniqueSortedStrings(values: readonly string[]): readonly string[] {
  const unique = new Set<string>(values)
  return [...unique].sort(compareLex)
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

const EXPLICIT_RETEST_ROLES = new Set(['重测', '复测', 'retest'])

function isExplicitRetestRole(role: string): boolean {
  return EXPLICIT_RETEST_ROLES.has(role.trim().toLowerCase())
}

export function projectReverseTrace(
  snapshot: TraceSnapshot,
  requestedRoot: TraceRef,
  options?: ReverseTraceOptions,
): ReverseTraceProjection {
  const cleanRoot = validateTraceRefInput(requestedRoot)
  const { maxPaths, maxDepth } = resolveTraceLimits(options)
  const cloned = validateAndCloneSnapshot(snapshot, cleanRoot)
  const snapshotTruncated = cloned.truncated

  const nodeByKey = new Map<TraceNodeKey, TraceNode>()
  const incomingByKey = new Map<TraceNodeKey, TraceEdge[]>()
  const outgoingByKey = new Map<TraceNodeKey, TraceEdge[]>()

  for (const node of cloned.nodes) {
    const key = traceRefKey(node)
    nodeByKey.set(key, node)
    incomingByKey.set(key, [])
    outgoingByKey.set(key, [])
  }

  for (const edge of cloned.edges) {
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

  const rootKey = traceRefKey(cleanRoot)
  const rootNode = nodeByKey.get(rootKey)
  if (!rootNode) {
    throw new TraceFeatureError(422, 'INVALID_GRAPH', { reason: 'MISSING_ROOT' })
  }

  const rootIncoming = incomingByKey.get(rootKey) ?? []
  const rootOutgoing = outgoingByKey.get(rootKey) ?? []
  const isolatedRoot = rootIncoming.length === 0 && rootOutgoing.length === 0

  let cycleDetected = false
  let pathsTruncated = false

  // 1. Upstream reverse-path enumeration (edges point upstream -> downstream, so walk incoming).
  const paths: ReverseTracePath[] = []
  const upstreamSteps: ReverseTraceStep[] = [buildTraceStep(rootNode)]
  const upstreamVisited = new Set<TraceNodeKey>([rootKey])

  function walkUpstream(currentKey: TraceNodeKey, depth: number): void {
    const incoming = incomingByKey.get(currentKey) ?? []
    if (incoming.length === 0) {
      if (paths.length >= maxPaths) {
        pathsTruncated = true
        return
      }
      paths.push({
        pathId: `reverse-${paths.length + 1}`,
        steps: cloneSteps(upstreamSteps),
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
        steps: cloneSteps(upstreamSteps),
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
      const nextKey = traceRefKey(edge.from)
      const nextNode = nodeByKey.get(nextKey)
      if (!nextNode) continue

      if (upstreamVisited.has(nextKey)) {
        cycleDetected = true
        paths.push({
          pathId: `reverse-${paths.length + 1}`,
          steps: cloneSteps(upstreamSteps),
          reachedOrigin: false,
          reachedSnapshotBoundary: false,
          stoppedByCycle: true,
          stoppedByDepthLimit: false,
          cycleTargetKey: nextKey,
        })
        continue
      }

      upstreamVisited.add(nextKey)
      upstreamSteps.push(buildTraceStep(nextNode, edge))
      walkUpstream(nextKey, depth + 1)
      upstreamSteps.pop()
      upstreamVisited.delete(nextKey)
    }
  }

  walkUpstream(rootKey, 0)

  // 2. Downstream forward-path enumeration (walk outgoing edges; empty when root has no outgoing edges).
  const downstreamPaths: DownstreamTracePath[] = []
  if (rootOutgoing.length > 0) {
    const downstreamSteps: ReverseTraceStep[] = [buildTraceStep(rootNode)]
    const downstreamVisited = new Set<TraceNodeKey>([rootKey])

    const walkDownstream = (currentKey: TraceNodeKey, depth: number): void => {
      const outgoing = outgoingByKey.get(currentKey) ?? []
      if (outgoing.length === 0) {
        if (downstreamPaths.length >= maxPaths) {
          pathsTruncated = true
          return
        }
        downstreamPaths.push({
          pathId: `downstream-${downstreamPaths.length + 1}`,
          steps: cloneSteps(downstreamSteps),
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
          steps: cloneSteps(downstreamSteps),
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

        if (downstreamVisited.has(nextKey)) {
          cycleDetected = true
          downstreamPaths.push({
            pathId: `downstream-${downstreamPaths.length + 1}`,
            steps: cloneSteps(downstreamSteps),
            reachedTerminal: false,
            reachedSnapshotBoundary: false,
            stoppedByCycle: true,
            stoppedByDepthLimit: false,
            cycleTargetKey: nextKey,
          })
          continue
        }

        downstreamVisited.add(nextKey)
        downstreamSteps.push(buildTraceStep(nextNode, edge))
        walkDownstream(nextKey, depth + 1)
        downstreamSteps.pop()
        downstreamVisited.delete(nextKey)
      }
    }

    walkDownstream(rootKey, 0)
  }

  // Nodes participating in at least one upstream reverse path from root.
  const reversePathKeys = new Set<TraceNodeKey>()
  for (const path of paths) {
    for (const step of path.steps) {
      reversePathKeys.add(step.key)
    }
  }

  // Nodes participating in at least one downstream forward path from root.
  const downstreamPathKeys = new Set<TraceNodeKey>()
  for (const path of downstreamPaths) {
    for (const step of path.steps) {
      downstreamPathKeys.add(step.key)
    }
  }

  // Sample IDs present on at least one upstream reverse path from root.
  const reversePathSampleIds = new Set<string>()
  for (const key of reversePathKeys) {
    const node = nodeByKey.get(key)
    if (node && node.kind === 'sample') {
      reversePathSampleIds.add(node.id)
    }
  }

  // 3. Sample state-at-use projection (strictly distinct by (id, version); never fabricates samples).
  const sampleStates: ProjectedSampleState[] = []
  for (const node of cloned.nodes) {
    if (node.kind !== 'sample') continue
    const key = traceRefKey(node)
    const incoming = incomingByKey.get(key) ?? []
    const outgoing = outgoingByKey.get(key) ?? []
    const onReversePath = reversePathKeys.has(key)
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
      upstreamRoles: uniqueSortedStrings(incoming.map((edge) => edge.role)),
      downstreamRoles: uniqueSortedStrings(outgoing.map((edge) => edge.role)),
    })
  }
  sampleStates.sort((a, b) => {
    const byId = compareLex(a.sampleId, b.sampleId)
    return byId !== 0 ? byId : a.version - b.version
  })

  // 4. Analysis version groups (grouped by analysis.id, versions sorted asc, selectedVersion: null).
  const analysisNodesById = new Map<string, TraceNode[]>()
  for (const node of cloned.nodes) {
    if (node.kind !== 'analysis') continue
    const list = analysisNodesById.get(node.id)
    if (list) {
      list.push(node)
    } else {
      analysisNodesById.set(node.id, [node])
    }
  }

  const projectedAnalysisByKey = new Map<TraceNodeKey, ProjectedAnalysisVersion>()
  const analysisGroups: ProjectedAnalysisGroup[] = []

  const sortedAnalysisIds = [...analysisNodesById.keys()].sort(compareLex)
  for (const analysisId of sortedAnalysisIds) {
    const groupNodes = analysisNodesById.get(analysisId) ?? []
    groupNodes.sort((a, b) => a.version - b.version)
    let highestVersionInSnapshot = 0
    for (const node of groupNodes) {
      if (node.version > highestVersionInSnapshot) {
        highestVersionInSnapshot = node.version
      }
    }

    const versions: ProjectedAnalysisVersion[] = []
    const groupInputMap = new Map<
      TraceNodeKey,
      { readonly ref: TraceRef; readonly label: string; readonly roles: Set<string> }
    >()

    for (const node of groupNodes) {
      const key = traceRefKey(node)
      const incoming = incomingByKey.get(key) ?? []
      const versionInputMap = new Map<
        TraceNodeKey,
        { readonly node: TraceNode; readonly roles: Set<string> }
      >()

      for (const edge of incoming) {
        const fromKey = traceRefKey(edge.from)
        const fromNode = nodeByKey.get(fromKey)
        if (!fromNode) continue
        const existing = versionInputMap.get(fromKey)
        if (existing) {
          existing.roles.add(edge.role)
        } else {
          versionInputMap.set(fromKey, {
            node: fromNode,
            roles: new Set([edge.role]),
          })
        }
      }

      const inputNodes: ProjectedAnalysisInputNode[] = [...versionInputMap.entries()]
        .sort(([keyA], [keyB]) => compareLex(keyA, keyB))
        .map(([inputKey, entry]) => ({
          ref: toTraceRef(entry.node),
          key: inputKey,
          label: entry.node.label,
          roles: [...entry.roles].sort(compareLex),
        }))

      for (const inputNode of inputNodes) {
        const groupEntry = groupInputMap.get(inputNode.key)
        if (groupEntry) {
          for (const role of inputNode.roles) {
            groupEntry.roles.add(role)
          }
        } else {
          groupInputMap.set(inputNode.key, {
            ref: toTraceRef(inputNode.ref),
            label: inputNode.label,
            roles: new Set(inputNode.roles),
          })
        }
      }

      const isHighestInSnapshot = node.version === highestVersionInSnapshot
      const projected: ProjectedAnalysisVersion = {
        ref: toTraceRef(node),
        key,
        analysisId: node.id,
        version: node.version,
        label: node.label,
        isLatest: !snapshotTruncated && isHighestInSnapshot,
        isHighestInSnapshot,
        inputRefs: uniqueSortedRefs(incoming.map((edge) => edge.from)),
        inputRoles: uniqueSortedStrings(incoming.map((edge) => edge.role)),
        inputNodes,
      }
      projectedAnalysisByKey.set(key, projected)
      versions.push(projected)
    }

    const groupInputNodes: ProjectedAnalysisInputNode[] = [...groupInputMap.entries()]
      .sort(([keyA], [keyB]) => compareLex(keyA, keyB))
      .map(([inputKey, entry]) => ({
        ref: toTraceRef(entry.ref),
        key: inputKey,
        label: entry.label,
        roles: [...entry.roles].sort(compareLex),
      }))

    const onRootLineage =
      versions.some((v) => reversePathKeys.has(v.key) || downstreamPathKeys.has(v.key)) ||
      groupInputNodes.some(
        (inputNode) =>
          reversePathKeys.has(inputNode.key) || downstreamPathKeys.has(inputNode.key),
      )

    analysisGroups.push({
      analysisId,
      versions,
      latestVersion: snapshotTruncated ? null : highestVersionInSnapshot,
      highestVersionInSnapshot,
      isCompleteVersionSet: !snapshotTruncated,
      onRootLineage,
      inputNodes: groupInputNodes,
      selectedVersion: null,
    })
  }

  // 5. Measurements projection with sample snapshots, directional assets, attached files,
  //    analysis versions, and explicit incoming-edge-role retest evidence only.
  const measurementNodes = cloned.nodes
    .filter((node) => node.kind === 'measurement')
    .sort((a, b) => compareLex(traceRefKey(a), traceRefKey(b)))

  const measurements: ProjectedMeasurement[] = []
  for (const mNode of measurementNodes) {
    const mKey = traceRefKey(mNode)
    const incoming = incomingByKey.get(mKey) ?? []
    const outgoing = outgoingByKey.get(mKey) ?? []
    const onReversePath = reversePathKeys.has(mKey)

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

    const incomingSamples = [...sampleByKey.entries()]
      .sort(([keyA], [keyB]) => compareLex(keyA, keyB))
      .map(([, sampleNode]) => sampleNode)

    const sampleRefs: TraceRef[] = []
    const sampleStateEntries: ProjectedMeasurementSampleState[] = []
    for (const sampleNode of incomingSamples) {
      sampleRefs.push(toTraceRef(sampleNode))
      sampleStateEntries.push({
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
    const isRetestCandidate = explicitRoleEdges.length > 0

    measurements.push({
      ref: toTraceRef(mNode),
      key: mKey,
      label: mNode.label,
      onReversePath,
      isRetestCandidate,
      retestEvidence,
      incomingRoles: uniqueSortedStrings(incoming.map((edge) => edge.role)),
      outgoingRoles: uniqueSortedStrings(outgoing.map((edge) => edge.role)),
      sampleRefs,
      sampleStates: sampleStateEntries,
      assetRefs: uniqueSortedRefs(rawAssetRefs),
      inputAssets,
      outputAssets,
      attachedFiles,
      analyses,
      selectedAnalysisVersion: null,
    })
  }

  // 6. Same-name disambiguation groups (all nodes grouped by exact label, members.length >= 2).
  const nodesByLabel = new Map<string, TraceNode[]>()
  for (const node of cloned.nodes) {
    const list = nodesByLabel.get(node.label)
    if (list) {
      list.push(node)
    } else {
      nodesByLabel.set(node.label, [node])
    }
  }

  const sameNameGroups: SameNameNodeGroup[] = []
  const sortedLabels = [...nodesByLabel.keys()].sort(compareLex)
  for (const label of sortedLabels) {
    const groupNodes = nodesByLabel.get(label) ?? []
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
          onReversePath: reversePathKeys.has(key),
        }
      })
      .sort((a, b) => compareLex(a.key, b.key))
    sameNameGroups.push({ label, members })
  }

  const truncated = snapshotTruncated || pathsTruncated
  const hasSamples = sampleStates.length > 0
  const hasReversePathSamples = sampleStates.some((s) => s.onReversePath)

  return {
    root: structuredClone(cleanRoot),
    rootKey,
    rootNode: structuredClone(rootNode),
    truncated,
    snapshotTruncated,
    pathsTruncated,
    cycleDetected,
    hasSamples,
    hasReversePathSamples,
    isolatedRoot,
    paths,
    downstreamPaths,
    sampleStates,
    measurements,
    analysisGroups,
    sameNameGroups,
    nodes: structuredClone(cloned.nodes),
    edges: structuredClone(cloned.edges),
  }
}
