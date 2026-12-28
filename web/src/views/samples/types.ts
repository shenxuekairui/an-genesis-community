import type {
  TraceEdge,
  TraceNode,
  TraceRef,
  TraceSnapshot,
} from '../../../../contracts/trace.ts'

export type { TraceEdge, TraceNode, TraceRef, TraceSnapshot }

export type SampleOccurredPrecision = 'unknown' | 'day' | 'minute' | 'second'

export type SampleOccurredSpec = {
  readonly localDate: string | null
  readonly localTime?: string | undefined
  readonly zone?: string | undefined
  readonly precision: SampleOccurredPrecision
}

export type SampleEventKind =
  | 'prepare'
  | 'split'
  | 'blend'
  | 'transfer'
  | 'sampling'
  | 'use'
  | 'consume'
  | 'rename'

export type SampleStateSnapshot = {
  readonly version: number
  readonly stateLabel: string
  readonly recordedAt: string
  readonly occurred?: SampleOccurredSpec | undefined
  readonly note?: string | undefined
}

export type SampleTimelineEvent = {
  readonly eventId: string
  readonly kind: SampleEventKind
  readonly label: string
  readonly stateBefore?: string | undefined
  readonly stateAfter: string
  readonly snapshotVersion: number
  readonly occurred: SampleOccurredSpec
  readonly recordedAt: string
  readonly relatedRunId?: string | undefined
  readonly relatedRunLabel?: string | undefined
  readonly parentSampleIds?: readonly string[] | undefined
  readonly childSampleIds?: readonly string[] | undefined
  readonly consumedConfirmed?: boolean | undefined
}

export type SampleUsageRef = {
  readonly usageId: string
  readonly runId: string
  readonly runLabel: string
  readonly role: string
  readonly sampleVersion: number
  readonly stateAtUse: string
  readonly occurred: SampleOccurredSpec
}

export type AnalysisVersionRef = {
  readonly analysisId: string
  readonly version: number
}

export type AnalysisVersionItem = {
  readonly analysisId: string
  readonly version: number
  readonly label: string
  readonly createdAt: string
  readonly summary?: string | undefined
  readonly isLatest?: boolean | undefined
  readonly sourceFileLabels?: readonly string[] | undefined
}

export type MeasurementItem = {
  readonly measurementId: string
  readonly label: string
  readonly isRetest?: boolean | undefined
  readonly sampleVersion?: number | undefined
  readonly stateAtMeasurement?: string | undefined
  readonly occurred: SampleOccurredSpec
  readonly fileLabels: readonly string[]
  readonly analyses: readonly AnalysisVersionItem[]
  readonly selectedAnalysisRef?: AnalysisVersionRef | null | undefined
  readonly selectedAnalysisVersion?: number | null | undefined
}

export type ReverseTraceAvailability = 'managed' | 'external' | 'missing' | 'text'

export type ReverseTraceDirection = 'upstream' | 'downstream'

export type ReverseTracePathStep = {
  readonly ref: TraceRef
  readonly label: string
  readonly state?: string | undefined
  readonly availability?: ReverseTraceAvailability | undefined
  readonly edgeRoleFromPrev?: string | undefined
}

export type ReverseTracePathView = {
  readonly pathId: string
  readonly direction?: ReverseTraceDirection | undefined
  readonly steps: readonly ReverseTracePathStep[]
}

export type ReverseTraceSectionData = {
  readonly root: TraceRef
  readonly rootLabel: string
  readonly truncated: boolean
  readonly paths: readonly ReverseTracePathView[]
  readonly downstreamPaths?: readonly ReverseTracePathView[] | undefined
}

export type SampleLineageRef = {
  readonly sampleId: string
  readonly label: string
  readonly relation: string
}

export type SampleContextRecord = {
  readonly sampleId: string
  readonly code: string
  readonly label: string
  readonly currentVersion: number
  readonly currentState: string
  readonly consumed: boolean
  readonly consumedConfirmed?: boolean | undefined
  readonly upstreamBatchLabel?: string | undefined
  readonly parentSamples?: readonly SampleLineageRef[] | undefined
  readonly childSamples?: readonly SampleLineageRef[] | undefined
  readonly historicalSnapshots: readonly SampleStateSnapshot[]
  readonly timeline: readonly SampleTimelineEvent[]
  readonly usages: readonly SampleUsageRef[]
  readonly measurements: readonly MeasurementItem[]
}

export type ConfirmConsumeRequest = {
  readonly sampleId: string
  readonly expectedVersion: number
}

export type NoSamplePhotoAvailability = 'managed' | 'external' | 'missing'

export type NoSampleObservationPhoto = {
  readonly photoId: string
  readonly orderIndex: number
  readonly filename: string
  readonly availability: NoSamplePhotoAvailability
  readonly capturedAt?: string | null | undefined
  readonly occurred: SampleOccurredSpec
  readonly syncedAt?: string | null | undefined
}

export type NoSampleObservationKind = 'compute_run' | 'field_observation' | 'config_task'

export type NoSampleObservationEntry = {
  readonly observationId: string
  readonly label: string
  readonly kind: NoSampleObservationKind
  readonly runLabel?: string | undefined
  readonly siteOrConfigLabel: string
  readonly occurred: SampleOccurredSpec
  readonly note?: string | undefined
  readonly photos: readonly NoSampleObservationPhoto[]
  readonly analyses?: readonly AnalysisVersionItem[] | undefined
  readonly selectedAnalysisRef?: AnalysisVersionRef | null | undefined
  readonly selectedAnalysisVersion?: number | null | undefined
}

export type NoSampleTaskContext = {
  readonly taskId: string
  readonly title: string
  readonly siteOrConfigName: string
  readonly reason: string
  readonly observations: readonly NoSampleObservationEntry[]
  readonly reverseTrace?: ReverseTraceSectionData | undefined
}

export type SamplesViewMode = 'sample' | 'no_sample'

export type SamplesViewProps = {
  readonly mode: SamplesViewMode
  readonly contextKey?: string | number | undefined
  readonly sample?: SampleContextRecord | undefined
  readonly noSampleTask?: NoSampleTaskContext | undefined
  readonly reverseTrace?: ReverseTraceSectionData | undefined
  readonly pinnedVersion?: number | null | undefined
  readonly onPinVersion?: ((version: number | null) => void) | undefined
  readonly onSelectAnalysisVersion?:
    | ((measurementId: string, selection: AnalysisVersionRef) => void | Promise<void>)
    | undefined
  readonly onSelectTraceNode?: ((ref: TraceRef) => void) | undefined
  readonly onConfirmConsume?: ((request: ConfirmConsumeRequest) => void | Promise<void>) | undefined
  readonly onSelectUsage?: ((usage: SampleUsageRef) => void) | undefined
}
