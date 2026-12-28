import type { SaveState } from '../../../../contracts/core.ts'
import type {
  CreateRecord,
  Execution,
  Locator,
  Occurred,
  PatchRecord,
  RecordDetail,
  RecordKind,
  RecordReceipt,
  SourceRef,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'

export type {
  CreateRecord,
  Execution,
  Locator,
  Occurred,
  PatchRecord,
  RecordDetail,
  RecordKind,
  RecordReceipt,
  SaveState,
  SourceDetail,
  SourceRef,
}

export type RecordSections = RecordDetail['sections']
export type RecordSectionKey = keyof RecordSections
export type RecordEvent = RecordDetail['events'][number]
export type RecordEventKind = RecordEvent['kind']
export type FilingState = RecordDetail['filing']
export type SourceKind = SourceDetail['source']['kind']

export type DetailSourceSummary = {
  sourceId: string
  version: number
  kind: SourceKind
  title?: string | undefined
  excerpt?: string | undefined
  fileNames?: readonly string[] | undefined
  locator?: string | undefined
  device?: string | undefined
  note?: string | null | undefined
  checkedAt?: string | undefined
  createdAt?: string | undefined
}

export type DetailRevisionSummary = {
  revisionId: string
  version: number
  authorLabel: string
  reason?: string | null | undefined
  createdAt: string
  summary?: string | undefined
}

export type RestoreRecordPayload = {
  baseVersion: number
  reason: string
}

export type VersionConflictSnapshot = {
  body: string
  sections: RecordSections
  execution: Execution
  occurred: Occurred
  filing?: FilingState | undefined
  sourceRefs?: readonly SourceRef[] | undefined
  relatedIds?: readonly string[] | undefined
  modifiedAt?: string | undefined
  authorLabel?: string | undefined
}

export type VersionConflictAction =
  | 'adopt_server'
  | 'keep_local'
  | 'merge_fields'
  | 'save_as_new'

export type VersionConflictState = {
  targetId: string
  baseVersion: number
  currentVersion?: number | null | undefined
  base?: VersionConflictSnapshot | null | undefined
  current?: VersionConflictSnapshot | null | undefined
  actions?: readonly VersionConflictAction[] | undefined
}

export type VersionConflictFieldKey =
  | 'body'
  | 'execution'
  | 'occurred'
  | 'filing'
  | `section:${RecordSectionKey}`

export type MergeSide = 'local' | 'server'

export type VersionConflictDiffItem = {
  key: VersionConflictFieldKey
  label: string
  isText: boolean
  baseValue: string
  localValue: string
  currentValue: string
  baseDisplay: string
  localDisplay: string
  currentDisplay: string
  localChangedFromBase: boolean
  currentChangedFromBase: boolean
  localDiffersFromCurrent: boolean
}

export type VersionConflictResolution =
  | {
      strategy: 'adopt_server'
      currentVersion: number
    }
  | {
      strategy: 'keep_local'
      currentVersion: number
      patch: PatchRecord
    }
  | {
      strategy: 'merge_fields'
      currentVersion: number
      patch: PatchRecord
      choices: Readonly<Record<string, MergeSide>>
    }
  | {
      strategy: 'save_as_new'
      createPayload: CreateRecord
    }

export type DomainClaimPosition = {
  id: string
  label: string
  value: string
  sourceLabel: string
  sourceRef?: SourceRef | undefined
  excerpt?: string | undefined
}

export type DomainClaimDisputeStatus = 'open' | 'resolved' | 'deferred'

export type DomainClaimDispute = {
  id: string
  fieldLabel: string
  status: DomainClaimDisputeStatus
  positions: readonly DomainClaimPosition[]
  resolvedValue?: string | undefined
  resolutionReason?: string | undefined
}

export type DomainClaimDisputeResolution =
  | {
      disputeId: string
      action: 'choose_position'
      positionId: string
      resolvedValue: string
      reason: string
      preservedSourceRefs: readonly SourceRef[]
    }
  | {
      disputeId: string
      action: 'manual_value'
      resolvedValue: string
      reason: string
      preservedSourceRefs: readonly SourceRef[]
    }
  | {
      disputeId: string
      action: 'defer'
      reason?: string | undefined
      preservedSourceRefs: readonly SourceRef[]
    }

export type RecordOccurredDraft = {
  precision: Occurred['precision']
  localDate: string
  localTime: string
  zone: string
}

export type RecordDetailDraft = {
  body: string
  sections: Record<RecordSectionKey, string>
  execution: Execution
  confirmExecution: boolean
  occurred: RecordOccurredDraft
  filing: FilingState
}

export type AppendEventDraft = {
  kind: RecordEventKind
  occurred: RecordOccurredDraft
  body: string
  reason: string
  selectedSourceKeys: readonly string[]
}

export type DetailValidationField =
  | 'body'
  | 'execution'
  | 'confirmExecution'
  | 'occurred'
  | 'filing'
  | 'reason'
  | 'eventBody'
  | 'eventOccurred'
  | 'eventReason'
  | 'general'
  | `section:${RecordSectionKey}`

export type DetailValidationIssue = {
  field: DetailValidationField
  code: string
  message: string
}

export type DetailErrorContext =
  | 'save'
  | 'event'
  | 'restore'
  | 'save_as_new'
  | 'dispute'
  | 'reload'

export type RecordDetailViewProps = {
  record: RecordDetail
  recordKey?: string | number | undefined
  displayCode?: string | undefined
  title?: string | undefined
  topicLabel?: string | undefined
  sources?: readonly DetailSourceSummary[] | undefined
  revisions?: readonly DetailRevisionSummary[] | undefined
  disputes?: readonly DomainClaimDispute[] | undefined
  versionConflict?: VersionConflictState | null | undefined
  saveState?: SaveState | undefined
  offline?: boolean | undefined
  readOnly?: boolean | undefined
  onSaveRecord?:
    | ((
        patch: PatchRecord,
      ) => Promise<RecordDetail | RecordReceipt | void> | RecordDetail | RecordReceipt | void)
    | undefined
  onSaveAsNewRecord?:
    | ((payload: CreateRecord) => Promise<RecordReceipt | void> | RecordReceipt | void)
    | undefined
  onReloadRecord?: (() => Promise<RecordDetail | void> | RecordDetail | void) | undefined
  onResolveVersionConflict?:
    | ((resolution: VersionConflictResolution) => Promise<void> | void)
    | undefined
  onResolveDispute?:
    | ((resolution: DomainClaimDisputeResolution) => Promise<void> | void)
    | undefined
  onRestoreRevision?:
    | ((
        revisionId: string,
        payload: RestoreRecordPayload,
      ) => Promise<RecordDetail | RecordReceipt | void> | RecordDetail | RecordReceipt | void)
    | undefined
  onInspectSource?: ((ref: SourceRef) => void) | undefined
  onRetrySync?: (() => void) | undefined
}
