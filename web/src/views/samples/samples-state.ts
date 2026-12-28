import type {
  AnalysisVersionItem,
  AnalysisVersionRef,
  NoSampleObservationKind,
  NoSampleObservationPhoto,
  ReverseTraceAvailability,
  ReverseTraceDirection,
  ReverseTracePathStep,
  ReverseTracePathView,
  ReverseTraceSectionData,
  SampleContextRecord,
  SampleEventKind,
  SampleOccurredSpec,
  SampleUsageRef,
  TraceEdge,
  TraceNode,
  TraceRef,
  TraceSnapshot,
} from './types.ts'

export type ResolvedSampleSnapshot = {
  readonly version: number
  readonly stateLabel: string
  readonly recordedAt: string | null
  readonly occurred: SampleOccurredSpec | null
  readonly note: string | null
  readonly isHistoricalView: boolean
  readonly isPinned: boolean
  readonly missingRequestedVersion: number | null
  readonly currentVersion: number
  readonly currentState: string
}

export type DistinctSampleUsageState = {
  readonly sampleVersion: number
  readonly stateAtUse: string
  readonly usageCount: number
  readonly usages: readonly SampleUsageRef[]
}

export type RepeatedSampleUsageSummary = {
  readonly totalUsages: number
  readonly isRepeated: boolean
  readonly hasDistinctStates: boolean
  readonly distinctStates: readonly DistinctSampleUsageState[]
  readonly orderedUsages: readonly SampleUsageRef[]
}

export type AnalysisSelectionStatus =
  | 'confirmed'
  | 'unselected'
  | 'newer_available'
  | 'invalid_selection'
  | 'ambiguous'

export type AnalysisSelectionEvaluation = {
  readonly status: AnalysisSelectionStatus
  readonly selected: AnalysisVersionItem | null
  readonly latest: AnalysisVersionItem | null
  readonly latestByAnalysisId: Readonly<Record<string, AnalysisVersionItem>>
  readonly hasMultipleVersions: boolean
  readonly hasMultipleAnalysisIds: boolean
  readonly availableVersions: readonly AnalysisVersionItem[]
}

export type OrderedObservationPhoto = NoSampleObservationPhoto & {
  readonly sequenceNumber: number
  readonly capturedLabel: string
  readonly occurredLabel: string
  readonly syncedLabel: string
}

const SAMPLE_EVENT_KIND_LABELS: Readonly<Record<SampleEventKind, string>> = {
  prepare: '制备',
  split: '分装',
  blend: '合批',
  transfer: '转移',
  sampling: '取样',
  use: '使用',
  consume: '消耗确认',
  rename: '更名',
}

const TRACE_NODE_KIND_LABELS: Readonly<Record<TraceRef['kind'], string>> = {
  source: '原件',
  file: '文件',
  run: '运行',
  measurement: '测量',
  analysis: '分析',
  record: '记录',
  sample: '样品',
}

const AVAILABILITY_LABELS: Readonly<Record<ReverseTraceAvailability, string>> = {
  managed: '托管原件',
  external: '外部原件',
  missing: '原件缺失',
  text: '文本原件',
}

const NO_SAMPLE_KIND_LABELS: Readonly<Record<NoSampleObservationKind, string>> = {
  compute_run: '计算运行',
  field_observation: '现场观测',
  config_task: '配置任务',
}

const ISO_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/

function compareStringsLex(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function isUnsafeDisplayCodeUnit(code: number): boolean {
  return (
    code <= 0x001f ||
    (code >= 0x007f && code <= 0x009f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  )
}

const DEFINITE_REJECTION_HTTP_STATUSES = new Set<number>([
  400, 401, 403, 404, 405, 409, 410, 412, 422,
])

const DEFINITE_REJECTION_CODES = new Set<string>([
  'BAD_REQUEST',
  'CONFLICT',
  'FORBIDDEN',
  'INVALID_ARGUMENT',
  'INVALID_INPUT',
  'INVALID_STATE',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
  'REJECTED',
  'UNAUTHORIZED',
  'UNPROCESSABLE_ENTITY',
  'VALIDATION_ERROR',
  'VERSION_CONFLICT',
])

const UNCERTAIN_ERROR_NAMES = new Set<string>([
  'TypeError',
  'AbortError',
  'TimeoutError',
  'NetworkError',
])

const UNCERTAIN_CODE_RE =
  /(?:TIMEOUT|TIMEDOUT|NETWORK|ABORT|ECONN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EPIPE|EAI_AGAIN|FETCH|SOCKET|RESET|UNAVAILABLE|GATEWAY|INTERNAL|UNKNOWN)/i

const UNCERTAIN_MESSAGE_RE =
  /(?:failed to fetch|network\s*(?:error|fail)|fetch\s*failed|load failed|timed?\s*out|abort(?:ed)?|econnreset|etimedout|socket hang up|50[0234]|gateway timeout|service unavailable)/i

export type MutationFailureClassification = 'definite_rejection' | 'uncertain'

/**
 * Classifies a failed mutation callback fail-closed:
 * - Returns `'uncertain'` for TypeError('Failed to fetch'), timeouts, 5xx/408/0,
 *   plain Errors without definite rejection metadata, mixed/conflicting wrappers,
 *   or unreadable/throwing getters (bounded depth + WeakSet cycle guard).
 * - Returns `'definite_rejection'` ONLY when explicit structured 4xx/non-persistence metadata
 *   is present AND zero uncertain/transport/5xx/unreadable signals appear anywhere in the graph.
 */
export function classifyMutationFailure(error: unknown): MutationFailureClassification {
  if (error === null || error === undefined || typeof error !== 'object') {
    return 'uncertain'
  }

  const visited = new WeakSet<object>()
  let sawDefiniteRejection = false
  let sawUncertain = false

  const inspect = (node: unknown, depth: number): void => {
    if (sawUncertain || depth > 6) {
      if (depth > 6) sawUncertain = true
      return
    }
    if (node === null || node === undefined || typeof node !== 'object') return
    if (visited.has(node)) return
    visited.add(node)

    const safeRead = (
      key: string,
    ): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
      try {
        return { ok: true, value: Reflect.get(node, key) }
      } catch {
        return { ok: false }
      }
    }

    const nameProp = safeRead('name')
    if (!nameProp.ok) {
      sawUncertain = true
      return
    }
    if (typeof nameProp.value === 'string' && UNCERTAIN_ERROR_NAMES.has(nameProp.value)) {
      sawUncertain = true
      return
    }

    const persistedProp = safeRead('persisted')
    if (!persistedProp.ok) {
      sawUncertain = true
      return
    }
    if (persistedProp.value === true) {
      sawUncertain = true
      return
    }
    if (persistedProp.value === false) {
      sawDefiniteRejection = true
    }

    for (const statusKey of ['status', 'statusCode', 'httpStatus']) {
      const prop = safeRead(statusKey)
      if (!prop.ok) {
        sawUncertain = true
        return
      }
      if (typeof prop.value === 'number') {
        if (!Number.isFinite(prop.value) || prop.value <= 0 || prop.value === 408 || prop.value >= 500) {
          sawUncertain = true
          return
        }
        if (DEFINITE_REJECTION_HTTP_STATUSES.has(prop.value)) {
          sawDefiniteRejection = true
        } else {
          sawUncertain = true
          return
        }
      }
    }

    const codeProp = safeRead('code')
    if (!codeProp.ok) {
      sawUncertain = true
      return
    }
    if (typeof codeProp.value === 'string' && codeProp.value.trim().length > 0) {
      const normalizedCode = codeProp.value.trim().toUpperCase()
      if (UNCERTAIN_CODE_RE.test(normalizedCode)) {
        sawUncertain = true
        return
      }
      if (DEFINITE_REJECTION_CODES.has(normalizedCode)) {
        sawDefiniteRejection = true
      }
    }

    const messageProp = safeRead('message')
    if (!messageProp.ok) {
      sawUncertain = true
      return
    }
    if (typeof messageProp.value === 'string' && UNCERTAIN_MESSAGE_RE.test(messageProp.value)) {
      sawUncertain = true
      return
    }

    for (const childKey of ['cause', 'error', 'response', 'originalError']) {
      const childProp = safeRead(childKey)
      if (!childProp.ok) {
        sawUncertain = true
        return
      }
      if (childProp.value !== null && childProp.value !== undefined && typeof childProp.value === 'object') {
        inspect(childProp.value, depth + 1)
        if (sawUncertain) return
      }
    }
  }

  inspect(error, 0)
  return !sawUncertain && sawDefiniteRejection ? 'definite_rejection' : 'uncertain'
}

export function formatSafeDisplayText(text: string): string {
  let result = ''
  let lastIndex = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (isUnsafeDisplayCodeUnit(code)) {
      if (i > lastIndex) {
        result += text.slice(lastIndex, i)
      }
      result += `[U+${code.toString(16).toUpperCase().padStart(4, '0')}]`
      lastIndex = i + 1
    }
  }
  if (lastIndex === 0) return text
  if (lastIndex < text.length) {
    result += text.slice(lastIndex)
  }
  return result
}

export function analysisVersionRefKey(ref: AnalysisVersionRef): string {
  return `${ref.analysisId}@v${ref.version}`
}

export function formatSampleEventKind(kind: SampleEventKind): string {
  return SAMPLE_EVENT_KIND_LABELS[kind]
}

export function formatTraceNodeKind(kind: TraceRef['kind']): string {
  return TRACE_NODE_KIND_LABELS[kind]
}

export function formatAvailabilityLabel(availability: ReverseTraceAvailability): string {
  return AVAILABILITY_LABELS[availability]
}

export function formatNoSampleObservationKind(kind: NoSampleObservationKind): string {
  return NO_SAMPLE_KIND_LABELS[kind]
}

export function formatTimestampText(
  raw: string | null | undefined,
  emptyLabel = '未记录',
): string {
  if (raw === null || raw === undefined) return emptyLabel
  const trimmed = raw.trim()
  if (trimmed.length === 0) return emptyLabel

  const match = ISO_TIMESTAMP_RE.exec(trimmed)
  if (!match) return trimmed

  const datePart = match[1]
  const timePart = match[2]
  const zonePart = match[3]
  if (!datePart || !timePart) return trimmed

  if (!zonePart) return `${datePart} ${timePart}`
  const zoneDisplay = zonePart === 'Z' ? 'UTC' : zonePart
  return `${datePart} ${timePart} (${zoneDisplay})`
}

export function formatOccurredSpec(occurred: SampleOccurredSpec | null | undefined): string {
  if (!occurred || occurred.precision === 'unknown') {
    return '时间未知（未推断发生日）'
  }
  const datePart = occurred.localDate?.trim() ?? ''
  if (datePart.length === 0) {
    return '时间未知（未推断发生日）'
  }
  if (occurred.precision === 'day') {
    return datePart
  }
  const timePart = occurred.localTime?.trim() ?? ''
  const zonePart = occurred.zone?.trim() ?? ''
  if (timePart.length === 0) {
    return zonePart.length > 0 ? `${datePart} (${zonePart})` : datePart
  }
  return zonePart.length > 0 ? `${datePart} ${timePart} (${zonePart})` : `${datePart} ${timePart}`
}

export function resolvePinnedSampleSnapshot(
  sample: SampleContextRecord,
  pinnedVersion: number | null | undefined,
): ResolvedSampleSnapshot {
  const currentSnap =
    sample.historicalSnapshots.find((item) => item.version === sample.currentVersion) ?? null

  if (pinnedVersion === null || pinnedVersion === undefined) {
    return {
      version: sample.currentVersion,
      stateLabel: sample.currentState,
      recordedAt: currentSnap?.recordedAt ?? null,
      occurred: currentSnap?.occurred ?? null,
      note: currentSnap?.note ?? null,
      isHistoricalView: false,
      isPinned: false,
      missingRequestedVersion: null,
      currentVersion: sample.currentVersion,
      currentState: sample.currentState,
    }
  }

  const exactSnap =
    sample.historicalSnapshots.find((item) => item.version === pinnedVersion) ?? null
  if (exactSnap) {
    const isHistoricalView = exactSnap.version !== sample.currentVersion
    return {
      version: exactSnap.version,
      stateLabel: exactSnap.stateLabel,
      recordedAt: exactSnap.recordedAt,
      occurred: exactSnap.occurred ?? null,
      note: exactSnap.note ?? null,
      isHistoricalView,
      isPinned: true,
      missingRequestedVersion: null,
      currentVersion: sample.currentVersion,
      currentState: sample.currentState,
    }
  }

  // Fallback to timeline/usage history for the exact requested version without substituting currentState.
  const matchingEvents = sample.timeline.filter((item) => item.snapshotVersion === pinnedVersion)
  const latestMatchingEvent = matchingEvents[matchingEvents.length - 1] ?? null
  if (latestMatchingEvent) {
    return {
      version: pinnedVersion,
      stateLabel: latestMatchingEvent.stateAfter,
      recordedAt: latestMatchingEvent.recordedAt,
      occurred: latestMatchingEvent.occurred,
      note: latestMatchingEvent.label,
      isHistoricalView: pinnedVersion !== sample.currentVersion,
      isPinned: true,
      missingRequestedVersion: null,
      currentVersion: sample.currentVersion,
      currentState: sample.currentState,
    }
  }

  const matchingUsage =
    sample.usages.find((item) => item.sampleVersion === pinnedVersion) ?? null
  if (matchingUsage) {
    return {
      version: pinnedVersion,
      stateLabel: matchingUsage.stateAtUse,
      recordedAt: null,
      occurred: matchingUsage.occurred,
      note: `${matchingUsage.runLabel} · ${matchingUsage.role}`,
      isHistoricalView: pinnedVersion !== sample.currentVersion,
      isPinned: true,
      missingRequestedVersion: null,
      currentVersion: sample.currentVersion,
      currentState: sample.currentState,
    }
  }

  if (pinnedVersion === sample.currentVersion) {
    return {
      version: sample.currentVersion,
      stateLabel: sample.currentState,
      recordedAt: null,
      occurred: null,
      note: null,
      isHistoricalView: false,
      isPinned: true,
      missingRequestedVersion: null,
      currentVersion: sample.currentVersion,
      currentState: sample.currentState,
    }
  }

  // Never silently replace a missing historical version with currentState.
  return {
    version: pinnedVersion,
    stateLabel: '未找到历史快照',
    recordedAt: null,
    occurred: null,
    note: null,
    isHistoricalView: true,
    isPinned: true,
    missingRequestedVersion: pinnedVersion,
    currentVersion: sample.currentVersion,
    currentState: sample.currentState,
  }
}

export function detectRepeatedSampleUsages(
  usages: readonly SampleUsageRef[],
): RepeatedSampleUsageSummary {
  const orderedUsages = [...usages]
  const grouped = new Map<
    string,
    { sampleVersion: number; stateAtUse: string; usages: SampleUsageRef[] }
  >()

  for (const usage of orderedUsages) {
    const key = `${usage.sampleVersion}::${usage.stateAtUse}`
    const existing = grouped.get(key)
    if (existing) {
      existing.usages.push(usage)
    } else {
      grouped.set(key, {
        sampleVersion: usage.sampleVersion,
        stateAtUse: usage.stateAtUse,
        usages: [usage],
      })
    }
  }

  const distinctStates: DistinctSampleUsageState[] = Array.from(grouped.values())
    .sort((a, b) => a.sampleVersion - b.sampleVersion)
    .map((entry) => ({
      sampleVersion: entry.sampleVersion,
      stateAtUse: entry.stateAtUse,
      usageCount: entry.usages.length,
      usages: entry.usages,
    }))

  return {
    totalUsages: orderedUsages.length,
    isRepeated: orderedUsages.length > 1,
    hasDistinctStates: distinctStates.length > 1,
    distinctStates,
    orderedUsages,
  }
}

export function evaluateAnalysisSelection(target: {
  readonly analyses?: readonly AnalysisVersionItem[] | undefined
  readonly selectedAnalysisRef?: AnalysisVersionRef | null | undefined
  readonly selectedAnalysisVersion?: number | null | undefined
}): AnalysisSelectionEvaluation {
  // Deterministic order-independent sort: (analysisId lex, version asc, createdAt lex, label lex).
  const availableVersions = [...(target.analyses ?? [])].sort((left, right) => {
    const idOrder = compareStringsLex(left.analysisId, right.analysisId)
    if (idOrder !== 0) return idOrder
    if (left.version !== right.version) return left.version - right.version
    const createdOrder = compareStringsLex(left.createdAt, right.createdAt)
    if (createdOrder !== 0) return createdOrder
    return compareStringsLex(left.label, right.label)
  })

  const latestMap: Record<string, AnalysisVersionItem> = Object.create(null) as Record<
    string,
    AnalysisVersionItem
  >
  for (const item of availableVersions) {
    const existing = Object.hasOwn(latestMap, item.analysisId)
      ? latestMap[item.analysisId]
      : undefined
    if (!existing || item.version >= existing.version) {
      latestMap[item.analysisId] = item
    }
  }

  const distinctAnalysisIds = Object.keys(latestMap)
  const hasMultipleVersions = availableVersions.length > 1
  const hasMultipleAnalysisIds = distinctAnalysisIds.length > 1
  const firstAnalysisId = distinctAnalysisIds[0]
  const singleGroupLatest =
    distinctAnalysisIds.length === 1 &&
    firstAnalysisId !== undefined &&
    Object.hasOwn(latestMap, firstAnalysisId)
      ? (latestMap[firstAnalysisId] ?? null)
      : null

  // Authoritative full reference (analysisId, version) path.
  const selectedRef = target.selectedAnalysisRef ?? null
  if (selectedRef !== null) {
    const matches = availableVersions.filter(
      (item) =>
        item.analysisId === selectedRef.analysisId && item.version === selectedRef.version,
    )
    if (matches.length === 0) {
      return {
        status: 'invalid_selection',
        selected: null,
        latest: singleGroupLatest,
        latestByAnalysisId: latestMap,
        hasMultipleVersions,
        hasMultipleAnalysisIds,
        availableVersions,
      }
    }
    if (matches.length > 1) {
      // Ambiguous duplicate (analysisId, version): fail closed and never guess.
      return {
        status: 'ambiguous',
        selected: null,
        latest: singleGroupLatest,
        latestByAnalysisId: latestMap,
        hasMultipleVersions,
        hasMultipleAnalysisIds,
        availableVersions,
      }
    }

    const matched = matches[0]!
    const latestInGroup = Object.hasOwn(latestMap, matched.analysisId)
      ? (latestMap[matched.analysisId] ?? matched)
      : matched
    if (latestInGroup.version > matched.version) {
      return {
        status: 'newer_available',
        selected: matched,
        latest: latestInGroup,
        latestByAnalysisId: latestMap,
        hasMultipleVersions,
        hasMultipleAnalysisIds,
        availableVersions,
      }
    }
    return {
      status: 'confirmed',
      selected: matched,
      latest: latestInGroup,
      latestByAnalysisId: latestMap,
      hasMultipleVersions,
      hasMultipleAnalysisIds,
      availableVersions,
    }
  }

  // Legacy bare numeric version input: MUST fail closed to 'ambiguous' if >1 item matches.
  const selectedVersion = target.selectedAnalysisVersion ?? null
  if (selectedVersion !== null) {
    const matches = availableVersions.filter((item) => item.version === selectedVersion)
    if (matches.length === 0) {
      return {
        status: 'invalid_selection',
        selected: null,
        latest: singleGroupLatest,
        latestByAnalysisId: latestMap,
        hasMultipleVersions,
        hasMultipleAnalysisIds,
        availableVersions,
      }
    }
    if (matches.length > 1) {
      return {
        status: 'ambiguous',
        selected: null,
        latest: singleGroupLatest,
        latestByAnalysisId: latestMap,
        hasMultipleVersions,
        hasMultipleAnalysisIds,
        availableVersions,
      }
    }

    const matched = matches[0]!
    const latestInGroup = Object.hasOwn(latestMap, matched.analysisId)
      ? (latestMap[matched.analysisId] ?? matched)
      : matched
    if (latestInGroup.version > matched.version) {
      return {
        status: 'newer_available',
        selected: matched,
        latest: latestInGroup,
        latestByAnalysisId: latestMap,
        hasMultipleVersions,
        hasMultipleAnalysisIds,
        availableVersions,
      }
    }
    return {
      status: 'confirmed',
      selected: matched,
      latest: latestInGroup,
      latestByAnalysisId: latestMap,
      hasMultipleVersions,
      hasMultipleAnalysisIds,
      availableVersions,
    }
  }

  // Rule: Never silently promote `latest` to `confirmed` when no explicit choice exists.
  return {
    status: 'unselected',
    selected: null,
    latest: singleGroupLatest,
    latestByAnalysisId: latestMap,
    hasMultipleVersions,
    hasMultipleAnalysisIds,
    availableVersions,
  }
}

// R09 guard: Only explicitly confirmed consumption marks a sample as consumed.
export function canDisplaySampleConsumed(
  sample: Pick<SampleContextRecord, 'consumed' | 'consumedConfirmed'>,
): boolean {
  return sample.consumed === true && sample.consumedConfirmed === true
}

export function sortPhotosPreservingOrder(
  photos: readonly NoSampleObservationPhoto[],
): readonly OrderedObservationPhoto[] {
  return photos
    .map((photo, originalIndex) => ({ photo, originalIndex }))
    .sort((left, right) => {
      if (left.photo.orderIndex !== right.photo.orderIndex) {
        return left.photo.orderIndex - right.photo.orderIndex
      }
      return left.originalIndex - right.originalIndex
    })
    .map(({ photo }, index) => ({
      ...photo,
      sequenceNumber: index + 1,
      capturedLabel: formatTimestampText(photo.capturedAt, '未记录'),
      occurredLabel: formatOccurredSpec(photo.occurred),
      syncedLabel: formatTimestampText(photo.syncedAt, '未同步'),
    }))
}

export function traceRefKey(ref: TraceRef): string {
  return `${ref.kind}/${ref.id}/${ref.version}`
}

export function traceContainsSampleNode(data: ReverseTraceSectionData): boolean {
  if (data.root.kind === 'sample') return true
  for (const path of data.paths) {
    if (path.steps.some((step) => step.ref.kind === 'sample')) return true
  }
  for (const path of data.downstreamPaths ?? []) {
    if (path.steps.some((step) => step.ref.kind === 'sample')) return true
  }
  return false
}

function nodeToStep(
  node: TraceNode,
  edgeRoleFromPrev?: string | undefined,
): ReverseTracePathStep {
  const ref: TraceRef = { kind: node.kind, id: node.id, version: node.version }
  return {
    ref,
    label: node.label,
    ...(node.kind === 'sample' ? { state: node.state } : {}),
    ...(node.kind === 'source' || node.kind === 'file'
      ? { availability: node.availability }
      : {}),
    ...(edgeRoleFromPrev !== undefined ? { edgeRoleFromPrev } : {}),
  }
}

function walkDirectionPaths(
  rootKey: string,
  rootNode: TraceNode,
  direction: ReverseTraceDirection,
  adjacency: ReadonlyMap<string, readonly TraceEdge[]>,
  nodeByKey: ReadonlyMap<string, TraceNode>,
  maxPaths: number,
  idPrefix: string,
): { readonly paths: readonly ReverseTracePathView[]; readonly truncatedByLimit: boolean } {
  const paths: ReverseTracePathView[] = []
  let truncatedByLimit = false

  function walk(
    currentKey: string,
    visited: ReadonlySet<string>,
    steps: readonly ReverseTracePathStep[],
  ) {
    if (paths.length >= maxPaths) {
      truncatedByLimit = true
      return
    }
    const edges = adjacency.get(currentKey) ?? []
    const nextMoves: { nextKey: string; nextNode: TraceNode; role: string }[] = []
    for (const edge of edges) {
      const nextKey = direction === 'upstream' ? traceRefKey(edge.from) : traceRefKey(edge.to)
      if (visited.has(nextKey)) continue
      const nextNode = nodeByKey.get(nextKey)
      if (!nextNode) continue
      nextMoves.push({ nextKey, nextNode, role: edge.role })
    }

    if (nextMoves.length === 0) {
      paths.push({
        pathId: `${idPrefix}-${paths.length + 1}`,
        direction,
        steps,
      })
      return
    }

    for (const move of nextMoves) {
      const nextVisited = new Set(visited)
      nextVisited.add(move.nextKey)
      walk(move.nextKey, nextVisited, [...steps, nodeToStep(move.nextNode, move.role)])
    }
  }

  walk(rootKey, new Set([rootKey]), [nodeToStep(rootNode)])
  return { paths, truncatedByLimit }
}

// Pure projection adapter turning a `contracts/trace.ts` TraceSnapshot into displayable
// reverse-trace paths. Keeps `paths` strictly upstream (`to -> from`) from `snapshot.root`,
// and projects forward chains (`from -> to`) separately in `downstreamPaths` without mixing roots.
export function buildReverseTraceFromSnapshot(
  snapshot: TraceSnapshot,
  maxPaths = 16,
): ReverseTraceSectionData {
  const nodeByKey = new Map<string, TraceNode>()
  for (const node of snapshot.nodes) {
    nodeByKey.set(traceRefKey(node), node)
  }

  const rootKey = traceRefKey(snapshot.root)
  const rootNode = nodeByKey.get(rootKey)
  const rootLabel = rootNode?.label ?? snapshot.root.id

  const incoming = new Map<string, TraceEdge[]>()
  const outgoing = new Map<string, TraceEdge[]>()
  for (const edge of snapshot.edges) {
    const fromKey = traceRefKey(edge.from)
    const toKey = traceRefKey(edge.to)
    const inList = incoming.get(toKey)
    if (inList) inList.push(edge)
    else incoming.set(toKey, [edge])

    const outList = outgoing.get(fromKey)
    if (outList) outList.push(edge)
    else outgoing.set(fromKey, [edge])
  }

  if (!rootNode) {
    return {
      root: snapshot.root,
      rootLabel,
      truncated: snapshot.truncated,
      paths: [],
    }
  }

  const upstreamResult = walkDirectionPaths(
    rootKey,
    rootNode,
    'upstream',
    incoming,
    nodeByKey,
    maxPaths,
    'trace-path',
  )

  const rootOutgoing = outgoing.get(rootKey) ?? []
  const downstreamResult =
    rootOutgoing.length > 0
      ? walkDirectionPaths(
          rootKey,
          rootNode,
          'downstream',
          outgoing,
          nodeByKey,
          maxPaths,
          'trace-downstream',
        )
      : { paths: [] as readonly ReverseTracePathView[], truncatedByLimit: false }

  return {
    root: snapshot.root,
    rootLabel,
    truncated:
      snapshot.truncated || upstreamResult.truncatedByLimit || downstreamResult.truncatedByLimit,
    paths: upstreamResult.paths,
    ...(downstreamResult.paths.length > 0
      ? { downstreamPaths: downstreamResult.paths }
      : {}),
  }
}
