import type { CreateSource } from '../../contracts/core.ts'
import type {
  CreateRecord,
  Execution,
  Locator,
  Occurred,
  PatchRecord,
  RecordDetail,
  RecordKind,
  SourceRef,
} from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'

export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8

export type NormalizedPoint = {
  readonly x: number
  readonly y: number
}

export type NormalizedRect = {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export type PixelRect = {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export type ImageDimensions = {
  readonly width: number
  readonly height: number
}

export type PageImageGeometry = {
  readonly page: number
  readonly rawWidth: number
  readonly rawHeight: number
  readonly orientation?: ExifOrientation | undefined
}

export type Utf16Range = {
  readonly start: number
  readonly end: number
}

export type TextLocatorExcerpt = {
  readonly locator: Extract<Locator, { kind: 'text' }>
  readonly text: string
  readonly utf16Range: Utf16Range
  readonly codePointCount: number
  readonly totalCodePoints: number
  readonly beforeContext: string
  readonly afterContext: string
}

export type EvidenceValidationErrorCode =
  | 'INVALID_SOURCE_ID'
  | 'INVALID_SOURCE_VERSION'
  | 'INVALID_LOCATOR_SCHEMA'
  | 'FORBIDDEN_UNICODE'
  | 'SOURCE_KIND_MISMATCH'
  | 'TEXT_RANGE_OUT_OF_BOUNDS'
  | 'UTF16_SURROGATE_BOUNDARY'
  | 'PAGE_OUT_OF_RANGE'
  | 'INVALID_REGION_BOUNDS'
  | 'REGION_COLLAPSED_PIXELS'
  | 'INVALID_ORIENTATION'
  | 'INVALID_DIMENSIONS'
  | 'INVALID_CELL_COORDINATES'
  | 'SOURCE_MISMATCH'
  | 'VERSION_MISSING'

export type EvidenceResult<T> =
  | { readonly ok: true, readonly value: T }
  | { readonly ok: false, readonly code: EvidenceValidationErrorCode, readonly message: string }

export type ResolvedPinnedSourceRef =
  | {
      readonly ok: true
      readonly precision: 'none'
      readonly pinnedRef: SourceRef
      readonly sourceDetail: SourceDetail
      readonly summary: string
    }
  | {
      readonly ok: true
      readonly precision: 'text'
      readonly pinnedRef: SourceRef
      readonly sourceDetail: SourceDetail
      readonly excerpt: TextLocatorExcerpt
      readonly summary: string
    }
  | {
      readonly ok: true
      readonly precision: 'page'
      readonly pinnedRef: SourceRef
      readonly sourceDetail: SourceDetail
      readonly page: number
      readonly fileId: string
      readonly localFileId: string
      readonly fileName: string
      readonly mediaType: string
      readonly orientedDimensions?: ImageDimensions | undefined
      readonly summary: string
    }
  | {
      readonly ok: true
      readonly precision: 'region'
      readonly pinnedRef: SourceRef
      readonly sourceDetail: SourceDetail
      readonly page: number
      readonly fileId: string
      readonly localFileId: string
      readonly fileName: string
      readonly mediaType: string
      readonly orientedRegion: NormalizedRect
      readonly rawRegion?: NormalizedRect | undefined
      readonly orientation?: ExifOrientation | undefined
      readonly orientedDimensions?: ImageDimensions | undefined
      readonly orientedPixelBounds?: PixelRect | undefined
      readonly rawPixelBounds?: PixelRect | undefined
      readonly summary: string
    }
  | {
      readonly ok: true
      readonly precision: 'cell'
      readonly pinnedRef: SourceRef
      readonly sourceDetail: SourceDetail
      readonly sheet: string
      readonly row: number
      readonly column: number
      readonly a1Address: string
      readonly summary: string
    }
  | {
      readonly ok: false
      readonly code: EvidenceValidationErrorCode
      readonly message: string
    }

export type VersionProjectionStatus =
  | 'exact'
  | 'whole_source'
  | 'unchanged_position'
  | 'reordered'
  | 'unchanged_text'
  | 'unchanged_cell'
  | 'unmappable'

export type VersionProjectionUnmappableReason =
  | 'TARGET_VERSION_MISSING'
  | 'FILE_NOT_IN_TARGET_VERSION'
  | 'AMBIGUOUS_FILE_IN_TARGET_VERSION'
  | 'TEXT_CHANGED_IN_TARGET_VERSION'
  | 'SOURCE_KIND_CHANGED'
  | 'SOURCE_CONTENT_CHANGED'

export type CrossVersionProjection =
  | {
      readonly ok: true
      readonly status: Exclude<VersionProjectionStatus, 'unmappable'>
      readonly pinnedRef: SourceRef
      readonly targetVersion: number
      readonly projectedRef: SourceRef
      readonly fileId?: string | undefined
      readonly fromPage?: number | undefined
      readonly toPage?: number | undefined
      readonly note: string
    }
  | {
      readonly ok: true
      readonly status: 'unmappable'
      readonly reason: VersionProjectionUnmappableReason
      readonly pinnedRef: SourceRef
      readonly targetVersion: number
      readonly projectedRef: null
      readonly note: string
    }
  | {
      readonly ok: false
      readonly code: EvidenceValidationErrorCode
      readonly message: string
    }

export type RecordSectionKey = keyof RecordDetail['sections']

export type RevisionDiffFieldKey =
  | 'body'
  | `section:${RecordSectionKey}`
  | 'occurred'
  | 'execution'
  | 'filing'
  | 'sourceRefs'
  | 'relatedIds'

export type ThreeWayFieldStatus =
  | 'unchanged'
  | 'local_only'
  | 'remote_only'
  | 'converged'
  | 'conflict'
  | 'missing_base_diff'

export type TextDiffHunk = {
  readonly kind: 'equal' | 'removed' | 'added'
  readonly text: string
}

export type RecordRevisionSnapshot = {
  readonly body: string
  readonly sections: RecordDetail['sections']
  readonly occurred: Occurred
  readonly execution: Execution
  readonly filing: RecordDetail['filing']
  readonly sourceRefs: readonly SourceRef[]
  readonly relatedIds: readonly string[]
  readonly runId?: string | undefined
  readonly events?: RecordDetail['events'] | undefined
  readonly mergedInto?: string | null | undefined
  readonly mergedIds?: readonly string[] | undefined
  readonly modifiedAt?: string | undefined
  readonly authorLabel?: string | undefined
}

export type SubsequentRevisionSummary = {
  readonly revisionId: string
  readonly version: number
  readonly action: string
  readonly authorLabel: string
  readonly createdAt: string
  readonly reason?: string | null | undefined
  readonly evidence?: readonly SourceRef[] | undefined
}

export type SourceRefDiffBreakdown = {
  readonly addedLocally: readonly SourceRef[]
  readonly removedLocally: readonly SourceRef[]
  readonly addedRemotely: readonly SourceRef[]
  readonly removedRemotely: readonly SourceRef[]
  readonly union: readonly SourceRef[]
}

export type RelatedIdDiffBreakdown = {
  readonly addedLocally: readonly string[]
  readonly removedLocally: readonly string[]
  readonly addedRemotely: readonly string[]
  readonly removedRemotely: readonly string[]
  readonly union: readonly string[]
}

export type ThreeWayFieldDiff = {
  readonly key: RevisionDiffFieldKey
  readonly label: string
  readonly kind: 'text' | 'occurred' | 'execution' | 'filing' | 'sourceRefs' | 'relatedIds'
  readonly status: ThreeWayFieldStatus
  readonly requiresExplicitChoice: boolean
  readonly defaultChoice: FieldResolutionChoice | null
  readonly baseDisplay: string
  readonly localDisplay: string
  readonly currentDisplay: string
  readonly baseText?: string | undefined
  readonly localText?: string | undefined
  readonly currentText?: string | undefined
  readonly localVsBaseHunks?: readonly TextDiffHunk[] | undefined
  readonly currentVsBaseHunks?: readonly TextDiffHunk[] | undefined
  readonly localVsCurrentHunks?: readonly TextDiffHunk[] | undefined
  readonly sourceRefBreakdown?: SourceRefDiffBreakdown | undefined
  readonly relatedIdBreakdown?: RelatedIdDiffBreakdown | undefined
}

export type ThreeWayRevisionDiffResult =
  | {
      readonly ok: true
      readonly recordId: string
      readonly recordKind: RecordKind
      readonly baseVersion: number
      readonly currentVersion: number
      readonly hasBaseSnapshot: boolean
      readonly fields: readonly ThreeWayFieldDiff[]
      readonly changedFields: readonly ThreeWayFieldDiff[]
      readonly conflictKeys: readonly RevisionDiffFieldKey[]
      readonly subsequentRevisions: readonly SubsequentRevisionSummary[]
      readonly preservedRunId: string | null
      readonly preservedEventCount: number
      readonly base: RecordRevisionSnapshot | null
      readonly local: RecordRevisionSnapshot
      readonly current: RecordRevisionSnapshot
    }
  | {
      readonly ok: false
      readonly code:
        | 'INVALID_RECORD_ID'
        | 'INVALID_VERSION_RANGE'
        | 'INVALID_SNAPSHOT'
        | 'FORBIDDEN_UNICODE'
      readonly message: string
    }

export type FieldResolutionChoice = 'local' | 'server' | 'custom' | 'union'

export type PendingRevisionSelection = {
  readonly strategy: 'adopt_server' | 'merge_selected' | 'save_as_new'
  readonly fieldChoices?: Readonly<Partial<Record<RevisionDiffFieldKey, FieldResolutionChoice>>> | undefined
  readonly customTexts?: Readonly<Partial<Record<RevisionDiffFieldKey, string>>> | undefined
  readonly confirmExecution?: boolean | undefined
  readonly reason?: string | undefined
  readonly evidence?: readonly SourceRef[] | undefined
}

export type PendingRevisionSubmissionResult =
  | {
      readonly ok: true
      readonly kind: 'adopt_server'
      readonly targetVersion: number
      readonly resolvedSnapshot: RecordRevisionSnapshot
    }
  | {
      readonly ok: true
      readonly kind: 'no_op'
      readonly targetVersion: number
      readonly resolvedSnapshot: RecordRevisionSnapshot
    }
  | {
      readonly ok: true
      readonly kind: 'patch'
      readonly targetVersion: number
      readonly patch: PatchRecord
      readonly changedFields: readonly RevisionDiffFieldKey[]
      readonly resolvedSnapshot: RecordRevisionSnapshot
    }
  | {
      readonly ok: true
      readonly kind: 'save_as_new'
      readonly createPayload: CreateRecord
      readonly resolvedSnapshot: RecordRevisionSnapshot
    }
  | {
      readonly ok: false
      readonly code:
        | 'UNRESOLVED_CONFLICTS'
        | 'INVALID_CHOICE'
        | 'FORBIDDEN_UNICODE'
        | 'INVALID_REASON'
        | 'INVALID_OCCURRED'
        | 'INVALID_EXECUTION_TRANSITION'
        | 'CONFIRM_EXECUTION_REQUIRED'
        | 'INVALID_EVIDENCE'
        | 'INVALID_RELATED_IDS'
        | 'CONTRACT_INVALID'
      readonly message: string
      readonly unresolvedKeys?: readonly RevisionDiffFieldKey[] | undefined
    }

export type SourceContentForValidation = CreateSource
