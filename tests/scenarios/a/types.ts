import type { CreateSource, SaveState, Session } from '../../../contracts/core.ts'
import type { DeviceSnapshot } from '../../../contracts/device-snapshot.ts'
import type { Ac39Evidence } from './ac39-evidence.ts'

export const G02_MANIFEST_FORMAT = 'eln-g02-expectations/1' as const
export const DEFAULT_G02_SEED = 'eln-g02-stage-a-v1' as const
export const DEFAULT_PROMPT_BYTES = 26_214_400 as const
export const DEFAULT_MAX_FILE_BYTES = 104_857_600 as const
export const DEFAULT_INVITE_EXPIRES_DAYS = 7 as const
export const MAX_LOCATOR_CODE_POINTS = 4096 as const
export const EMPTY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' as const
export const DEBUG_PACKAGE_NAME = 'org.angenesis.eln.debug' as const

export const COUNTED_EXECUTION_STATUSES = ['running', 'ended', 'aborted'] as const

export const FORBIDDEN_AI_PATH_MARKERS = [
  '/api/v1/ai',
  '/api/v1/models',
  'dsapi',
  'openai',
  'anthropic',
  'generativelanguage',
] as const

export type AccountRole = 'admin' | 'jia' | 'yi'
export type DeviceContextId = 'admin-cli' | 'jia-mobile' | 'jia-desktop' | 'yi-browser'
export type ContractBoundary = 'K1' | 'K2' | 'K3' | 'K4' | 'K5' | 'K7'
export type NetworkState =
  | 'online'
  | 'offline'
  | 'reconnect'
  | 'interrupted_mid_upload'
  | 'lost_receipt'
export type ExecutionStatus =
  | 'draft'
  | 'planned'
  | 'running'
  | 'ended'
  | 'aborted'
  | 'cancelled'
export type RecordKind =
  | 'experiment'
  | 'observation'
  | 'measurement'
  | 'discussion'
  | 'plan'
  | 'todo'
  | 'note'
export type DetectionStatus =
  | 'unrecorded'
  | 'pending'
  | 'received'
  | 'failed'
  | 'not_detected'
  | 'below_loq'
  | 'quantified'
export type FieldStatus = 'pending' | 'confirmed' | 'disputed' | 'rejected' | 'superseded'
export type FieldRole =
  | 'planned'
  | 'actual'
  | 'observation'
  | 'result'
  | 'interpretation'
  | 'hypothesis'
export type DatePrecision = 'unknown' | 'day' | 'minute' | 'second'
export type FileAvailability =
  | 'managed_stored'
  | 'external_reference_only'
  | 'missing'
  | 'unselected'

export type DateSpec = {
  localDate: string | null
  localTime?: string | undefined
  zone?: string | undefined
  precision: DatePrecision
}

export type SyntheticAccountProfile = {
  role: AccountRole
  alias: string
  login: string
  session: Session
  devices: readonly DeviceContextId[]
}

export type SyntheticMediaKind = 'png' | 'text' | 'csv'

export type SyntheticMediaAsset = {
  assetId: string
  localFileId: string
  filename: string
  mediaType: 'image/png' | 'text/plain' | 'text/csv'
  kind: SyntheticMediaKind
  width?: number | undefined
  height?: number | undefined
  bytes: number
  sha256: string
  content: Uint8Array
  textPreview?: string | undefined
  provenanceTag: string
  k2CreateSource: CreateSource
}

export type PngValidationResult =
  | { ok: true, width: number, height: number, chunkTypes: readonly string[] }
  | { ok: false, reason: string }

export type ReceiptBindingResourceKind =
  | 'invitationId'
  | 'sourceId'
  | 'fileId'
  | 'recordId'
  | 'revisionId'
  | 'folderId'
  | 'workflowId'
  | 'exportId'
  | 'backupId'

export type ReceiptBindingSpec = {
  alias: string
  fromResponsePath: string
  resourceKind: ReceiptBindingResourceKind
  replacesLogicalAlias?: string | undefined
}

/** Strictly write-only black-box action step. Must NEVER embed expected outcomes or oracle keys. */
export type WriteStep = {
  stepId: string
  sequence: number
  phase: string
  acRefs: readonly string[]
  actor: AccountRole
  device: DeviceContextId
  contract: ContractBoundary
  action: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'LOCAL' | 'DEVICE'
  endpoint: string
  networkState: NetworkState
  idempotencyKey?: string | undefined
  baseVersion?: number | undefined
  payload?: Readonly<Record<string, unknown>> | undefined
  mediaAssetIds?: readonly string[] | undefined
  receiptBindings?: readonly ReceiptBindingSpec[] | undefined
  note: string
}

export type BehavioralScript = {
  scenarioId:
    | 'shortest-first-path'
    | 'ac06-two-projects-four-items'
    | 'stage-a-edge-cases'
    | 'prd91-malic-acid-screening'
  title: string
  seed: string
  aiEnabled: false
  aiCredentialsConfigured: false
  acCoverage: readonly string[]
  accounts: readonly SyntheticAccountProfile[]
  mediaAssets: readonly SyntheticMediaAsset[]
  /** Pure black-box inputs only — zero expected outcomes embedded. */
  writeSteps: readonly WriteStep[]
}

export type DeviceAc34Criteria = {
  scenarioId: 'device-ac34'
  packageName: typeof DEBUG_PACKAGE_NAME
  accountAlias: 'test-jia'
  notebookPages: readonly SyntheticMediaAsset[]
  accompanyingNote: SyntheticMediaAsset
  expectedSlotOrder: readonly string[]
  thumbnailIsNotOriginal: true
  requireOfflineApiUnreachableCheck: true
  requireKillAndReopenOffline: true
  requiredReportFields: readonly string[]
  forbiddenReportFields: readonly string[]
  writeSteps: readonly WriteStep[]
}

export type DeviceAc35Criteria = {
  scenarioId: 'device-ac35'
  roundsPerMode: 3
  faultModes: readonly ['create_lost_receipt', 'mid_upload_disconnect', 'put_lost_receipt']
  concurrentTriggers: readonly ['workmanager_background', 'manual_retry', 'network_reconnect']
  reusedKeyConflictCode: 'OPERATION_REUSED'
  reusedKeyConflictStatus: 409
  partialMustNeverReportSynced: true
  rateLimitCode: 'RATE_LIMITED'
  rateLimitStatus: 429
  writeSteps: readonly WriteStep[]
}

export type DeviceAc39Criteria = {
  scenarioId: 'device-ac39'
  packageName: typeof DEBUG_PACKAGE_NAME
  uninstallReinstallForbidden: true
  validBefore: DeviceSnapshot
  validAfter: DeviceSnapshot
  negativeWrongCertAfter: DeviceSnapshot
  negativeSameVersionAfter: DeviceSnapshot
  negativeDroppedPendingKeyAfter: DeviceSnapshot
  negativeTamperedByteAfter: DeviceSnapshot
  negativeReorderedSlotsAfter: DeviceSnapshot
  writeSteps: readonly WriteStep[]
}

export type DeviceCriteriaBundle = {
  seed: string
  ac34: DeviceAc34Criteria
  ac35: DeviceAc35Criteria
  ac39: DeviceAc39Criteria
}

// --- PRD §9.1 Corpus Types ---

export type Prd91SourceSpec = {
  id: 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6'
  label: string
  recordedOn: string
  excerpt: string
  representation: 'synthetic_excerpt'
  mediaAssetId?: string | undefined
  triggersAiCall: false
  k2CreateSource: CreateSource
}

export type Prd91ExternalFileSpec = {
  id: 'F1' | 'F2'
  locator: 'NMR_L18/1/fid' | 'NMR_L18/1/acqus'
  label: string
  sourceId: 'S6'
  sampleId: 'L-18'
  runId: 'E-018'
  included: false
  availability: 'external_reference_only'
  k2CreateSource: CreateSource
}

export type Prd91ManagedAttachmentSpec = {
  id: 'M1-IMG' | 'M1-LOG'
  assetId: string
  label: string
  sourceId: 'S2' | 'S5'
  included: true
  availability: 'managed_stored'
  bytes: number
  sha256: string
  mediaType: 'image/png' | 'text/csv'
  k2CreateSource: CreateSource
}

export type Prd91RunSpec = {
  id: 'E-017' | 'E-018' | 'E-019'
  group: 'A' | 'B' | 'C'
  occurredOn: '2026-12-22'
  status: 'ended'
  inputId: 'T-17' | 'T-18' | 'T-19'
  outputId: 'L-17' | 'L-18' | 'L-19'
  conditions: {
    pH: string
    potentialV: '-1.40'
    potentialDisplay: '−1.40 V'
    referenceElectrode: 'Ag/AgCl'
    durationH: '3'
  }
  observation: string | null
  sourceIds: readonly ('S2' | 'S3')[]
  decisionIds: readonly ('D1')[]
  followUp: {
    receivedOn: '2026-12-23' | null
    detectionStatus: 'pending' | 'received'
    statusLabel: string
    sourceIds: readonly ('S6')[]
    fileIds: readonly ('F1' | 'F2')[]
    yieldPercent: null
  }
}

export type Prd91Corpus = {
  seed: string
  asOf: '2026-12-23'
  nullMeaning: '未记录或尚未获得，不代表零'
  seriesTitle: '苹果酸筛选 · 三组对照'
  researchQuestion: '在三组不同 pH 条件下，产率有何差异？'
  preparation: {
    id: 'P-06'
    occurredOn: '2026-12-18'
    material: 'Ti/TiOx'
    state: '首次电解前'
    status: 'ended'
    outputIds: readonly ['T-17', 'T-18', 'T-19']
    sourceIds: readonly ['S1']
  }
  runs: readonly [Prd91RunSpec, Prd91RunSpec, Prd91RunSpec]
  decisionD1: {
    id: 'D1'
    runId: 'E-018'
    field: 'potential_V'
    unit: 'V'
    referenceElectrode: 'Ag/AgCl'
    candidates: readonly [
      { value: '-1.40', display: '−1.40 V', sourceId: 'S2' },
      { value: '-1.50', display: '−1.50 V', sourceId: 'S4' },
    ]
    selected: '-1.40'
    selectedDisplay: '−1.40 V'
    basisSourceId: 'S5'
    retainedSourceIds: readonly ['S2', 'S4', 'S5']
  }
  stirringSuggestion: {
    id: 'PLAN-STIR-01'
    role: 'planned'
    executionStatus: 'planned'
    countsAsRun: false
    sourceIds: readonly ['S4']
    hypothesis: '搅拌条件是否影响气泡现象？'
    text: '另建草稿讨论搅拌条件，暂不计入已完成实验。'
  }
  sources: readonly Prd91SourceSpec[]
  externalFiles: readonly [Prd91ExternalFileSpec, Prd91ExternalFileSpec]
  managedAttachments: readonly [Prd91ManagedAttachmentSpec, Prd91ManagedAttachmentSpec]
  mediaAssets: readonly SyntheticMediaAsset[]
  /** Pure write steps to construct §9.1 via normal K1–K5 APIs (zero embedded expectations). */
  writeSteps: readonly WriteStep[]
}

// --- Offline Expectation Manifest & Black-Box Observation Types ---

export type CrossAccountProbeExpectation = {
  probeId: string
  endpoint: string
  resourceAlias: string
  requireJiaPositiveControl: true
  expectedJiaControlStatus: 200
  expectedHttpStatus: 404 | 200
  expectedResultCount: 0
  expectedBytesLeaked: 0
}

export type PathExpectationManifest = {
  scenarioId: 'shortest-first-path' | 'ac06-two-projects-four-items'
  expectedTotalItems: 3 | 4
  expectedDistinctRunCount: 2
  expectedDiscussionCount: 1
  expectedAppointmentCount: 0 | 1
  expectedProjectCount: 1 | 2
  expectedSourceCount: 1 | 2
  expectedManagedFileCount: 1
  expectedExternalFileCount: 0
  expectedManagedDigests: readonly {
    assetId: string
    filename: string
    bytes: number
    sha256: string
  }[]
  expectedAllItemsTraceToSource: true
  expectedRemainderFragmentPreserved: boolean
  expectedAiNetworkCallCount: 0
  expectedExportSelectedItemCount: 3 | 4
  expectedExportReadableOffline: true
  expectedCrossAccountProbes: readonly CrossAccountProbeExpectation[]
  expectedSaveStatesObserved: readonly SaveState['state'][]
}

export type Prd91ExpectationManifest = {
  scenarioId: 'prd91-malic-acid-screening'
  asOf: '2026-12-23'
  expectedElectrolysisRunCount: 3
  expectedExpandedRunCountWithPrep: 4
  expectedNextDayReturnCount: 1
  expectedE018OccurredOn: '2026-12-22'
  expectedNextDayReturnDate: '2026-12-23'
  expectedBubbleObservationRunIds: readonly ['E-018']
  expectedUnrecordedBubbleRunIds: readonly ['E-017', 'E-019']
  expectedDisputeExcludedBeforeS5: true
  expectedConfirmedPotentialAfterS5: '-1.40'
  expectedRetainedSourcesAfterS5: readonly ['S2', 'S4', 'S5']
  expectedStirringRole: 'planned'
  expectedStirringCountsAsRun: false
  expectedExternalOnlyFileIds: readonly ['F1', 'F2']
  expectedManagedAttachmentIds: readonly ['M1-IMG', 'M1-LOG']
  expectedManagedDigests: readonly { id: 'M1-IMG' | 'M1-LOG', bytes: number, sha256: string }[]
  expectedYieldValues: Readonly<Record<'E-017' | 'E-018' | 'E-019', null>>
  expectedCanRankYield: false
  expectedAiNetworkCallCount: 0
}

export type DeviceExpectationManifest = {
  scenarioId: 'device-ac34-ac35-ac39'
  ac34ExpectedSlotOrder: readonly string[]
  ac34ExpectedDigests: readonly {
    assetId: string
    filename: string
    bytes: number
    sha256: string
  }[]
  ac34RejectThumbnailAsOriginal: true
  ac34RequiredReportFields: readonly string[]
  ac34ForbiddenReportFields: readonly string[]
  ac35ExpectedSourceCount: 1
  ac35ExpectedSlotCount: number
  ac35ExpectedTargetLinkCount: 1
  ac35ExpectedReusedKeyStatus: 409
  ac35ExpectedReusedKeyCode: 'OPERATION_REUSED'
  ac35PartialNeverSynced: true
  ac35ExpectedRateLimitStatus: 429
  ac35ExpectedRateLimitCode: 'RATE_LIMITED'
  ac39ExpectedVersionIncrement: true
  ac39ExpectedSameCertificate: true
  ac39ExpectedPendingKeysPreservedOffline: true
  ac39UninstallReinstallForbidden: true
  ac39RequireSyncedDraft: true
  ac39RequirePendingDraft: true
  ac39RequirePhotoSlots: true
  ac39RequireMultiRevisionHistory: true
  ac39RequireUnresolvedConflict: true
}

export type OfflineExpectationManifest = {
  format: typeof G02_MANIFEST_FORMAT
  seed: string
  aiEnabled: false
  shortestPath: PathExpectationManifest
  ac06Path: PathExpectationManifest
  prd91: Prd91ExpectationManifest
  device: DeviceExpectationManifest
}

// --- Observed Black-Box Outputs ---

export type ObservedJiaPositiveControl = {
  httpStatus: number
  resultCount: number
  bytesRead?: number | undefined
  matchedResourceAlias?: string | undefined
}

export type ObservedCrossAccountProbe = {
  probeId: string
  httpStatus: number
  resultCount: number
  bytesLeaked: number
  cacheHit: boolean
  jiaPositiveControl: ObservedJiaPositiveControl
}

export type ObservedRecordItem = {
  id: string
  kind: RecordKind
  semanticTag?: 'appointment' | undefined
  projectId: string
  executionStatus?: ExecutionStatus | undefined
  runId: string | null
  tracesToOriginalSource: boolean
}

export type ObservedManagedFile = {
  id: string
  filename: string
  bytes: number
  sha256: string
  isThumbnail: boolean
  availability: FileAvailability
}

export type ObservedPathRun = {
  scenarioId: 'shortest-first-path' | 'ac06-two-projects-four-items'
  items: readonly ObservedRecordItem[]
  reportedDistinctRunCount: number
  projectIds: readonly string[]
  sourceCount: number
  managedFiles: readonly ObservedManagedFile[]
  externalFileIds: readonly string[]
  remainderFragmentPreserved: boolean
  aiNetworkCallCount: number
  outboundHosts: readonly string[]
  exportSelectedItemCount: number
  exportMarkdownText: string
  crossAccountProbes: readonly ObservedCrossAccountProbe[]
  saveStatesObserved: readonly SaveState['state'][]
}

export type ObservedPrd91Run = {
  asOf: string
  electrolysisRunIds: readonly string[]
  preparationRunIds: readonly string[]
  reportedElectrolysisRunCount: number
  reportedExpandedRunCount: number
  nextDayReturnCount: number
  e018OccurredOn: string
  nextDayReturnDate: string | null
  bubbleObservationByRun: Readonly<Record<string, string | null>>
  bPotentialBeforeS5: {
    status: FieldStatus
    includedInMeasuredComparison: boolean
  }
  bPotentialAfterS5: {
    status: FieldStatus
    selectedValue: string | null
    retainedSourceIds: readonly string[]
  }
  stirringSuggestion: {
    role: FieldRole
    executionStatus: ExecutionStatus
    countedAsRun: boolean
  }
  files: readonly {
    id: string
    locator?: string | undefined
    included: boolean
    availability: FileAvailability
    bytes?: number | undefined
    sha256?: string | undefined
  }[]
  yieldByRun: Readonly<Record<string, number | null>>
  canRankYield: boolean
  yieldRanking: readonly string[] | null
  aiNetworkCallCount: number
  outboundHosts: readonly string[]
}

export type ObservedDeviceRun = {
  ac34: {
    slotOrder: readonly string[]
    downloadedFiles: readonly ObservedManagedFile[]
    reportKeysPresent: readonly string[]
    offlineReopenIntact: boolean
  }
  ac35: {
    sourceCountAfter3Retries: number
    slotCountAfter3Retries: number
    targetLinkCountAfter3Retries: number
    reusedKeyDifferentBodyStatus: number
    reusedKeyDifferentBodyCode: string
    partialReportedAsSynced: boolean
    rateLimitObservedStatus: number
    rateLimitObservedCode: string
  }
  ac39: {
    before: DeviceSnapshot
    after: DeviceSnapshot
    beforeEvidence: Ac39Evidence
    afterEvidence: Ac39Evidence
    usedUninstallReinstall: boolean
  }
}

export type ViolationCode =
  | 'ITEM_COUNT_MISMATCH'
  | 'DISTINCT_RUN_COUNT_MISMATCH'
  | 'APPOINTMENT_MISCLASSIFIED_AS_RUN'
  | 'PROJECT_COUNT_MISMATCH'
  | 'SOURCE_COUNT_MISMATCH'
  | 'SOURCE_TRACEBACK_MISSING'
  | 'REMAINDER_FRAGMENT_LOST'
  | 'CROSS_ACCOUNT_LEAK'
  | 'AI_NETWORK_CALL_DETECTED'
  | 'FILE_DIGEST_OR_BYTES_MISMATCH'
  | 'THUMBNAIL_SUBSTITUTED_FOR_ORIGINAL'
  | 'EXTERNAL_FILE_MARKED_AS_MANAGED'
  | 'MANAGED_ATTACHMENT_MISSING'
  | 'DISPUTED_VALUE_IN_MEASURED_COMPARISON'
  | 'THIRD_SOURCE_DROPPED_AFTER_S5'
  | 'STIRRING_PLAN_COUNTED_AS_RUN'
  | 'YIELD_NULL_COERCED_OR_RANKED'
  | 'BUBBLE_OBSERVATION_MISMATCH'
  | 'NEXT_DAY_RETURN_OR_DATE_MISMATCH'
  | 'EXPORT_OFFLINE_INCOMPLETE'
  | 'AC34_FORBIDDEN_FIELD_LEAKED'
  | 'AC34_REQUIRED_FIELD_MISSING'
  | 'AC34_SLOT_ORDER_MISMATCH'
  | 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE'
  | 'AC39_UPGRADE_INVARIANT_VIOLATED'
  | 'SAVE_STATE_OBSERVATION_MISSING'
  | 'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE'

export type ValidationViolation = {
  code: ViolationCode
  path: string
  message: string
}

export type ValidationResult = {
  ok: boolean
  violations: readonly ValidationViolation[]
}

export type NegativeMutationCase = {
  id: string
  target: 'shortest' | 'ac06' | 'prd91' | 'device' | 'write_steps'
  description: string
  expectedViolationCode: ViolationCode
  run: () => ValidationResult
}
