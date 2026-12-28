import type { RefObject } from 'react'
import type { SaveState } from '../../../../contracts/core.ts'
import type {
  CreateRecord,
  PatchRecord,
  RecordDetail,
  RecordReceipt,
  SourceRef,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type {
  CrossVersionProjection,
  ExifOrientation,
  FieldResolutionChoice,
  RecordRevisionSnapshot,
  ResolvedPinnedSourceRef,
  RevisionDiffFieldKey,
  SubsequentRevisionSummary,
} from '../../../../modules/evidence/index.ts'

export type SourcePagePreviewAsset = {
  readonly sourceId: string
  readonly version: number
  readonly page: number
  readonly imageUrl: string
  readonly rawWidth: number
  readonly rawHeight: number
  readonly orientation: ExifOrientation
  readonly alt?: string | undefined
}

export type ActiveRevisionConflict = {
  readonly recordId: string
  readonly baseVersion: number
  readonly currentVersion: number
  readonly base: RecordRevisionSnapshot | null
  readonly local: RecordRevisionSnapshot
  readonly current: RecordRevisionSnapshot
  readonly subsequentRevisions?: readonly SubsequentRevisionSummary[] | undefined
}

export type RevisionEvidencePort = {
  readonly readSourceVersion?:
    | ((sourceId: string, version: number, signal?: AbortSignal) => Promise<SourceDetail>)
    | undefined
  readonly listSourceVersions?:
    | ((sourceId: string, signal?: AbortSignal) => Promise<readonly SourceDetail[]>)
    | undefined
  readonly readRecord?:
    | ((recordId: string, signal?: AbortSignal) => Promise<RecordDetail>)
    | undefined
  readonly listRecordRevisions?:
    | ((
        recordId: string,
        signal?: AbortSignal,
      ) => Promise<readonly SubsequentRevisionSummary[]>)
    | undefined
  readonly patchRecord?:
    | ((
        recordId: string,
        patch: PatchRecord,
        signal?: AbortSignal,
      ) => Promise<RecordDetail | RecordReceipt>)
    | undefined
  readonly createRecord?:
    | ((payload: CreateRecord, signal?: AbortSignal) => Promise<RecordReceipt>)
    | undefined
}

export type RevisionResolutionOutcome =
  | {
      readonly strategy: 'adopt_server'
      readonly recordId: string
      readonly targetVersion: number
      readonly resolvedSnapshot: RecordRevisionSnapshot
    }
  | {
      readonly strategy: 'merge_selected'
      readonly recordId: string
      readonly targetVersion: number
      readonly nextVersion: number
      readonly patch: PatchRecord
      readonly resolvedSnapshot: RecordRevisionSnapshot
    }
  | {
      readonly strategy: 'no_op'
      readonly recordId: string
      readonly targetVersion: number
      readonly resolvedSnapshot: RecordRevisionSnapshot
    }
  | {
      readonly strategy: 'save_as_new'
      readonly sourceRecordId: string
      readonly createdRecordId: string
      readonly createPayload: CreateRecord
    }

export type ResolvedEvidenceCard = {
  readonly key: string
  readonly ref: SourceRef
  readonly resolved: ResolvedPinnedSourceRef
  readonly availableVersions: readonly number[]
  readonly compareVersion: number
  readonly projection: CrossVersionProjection | null
  readonly previewAsset: SourcePagePreviewAsset | null
}

export type RevisionErrorContext =
  | 'load_source'
  | 'load_revisions'
  | 'patch_conflict'
  | 'save_as_new'
  | 'reload_record'

export type NormalizedRevisionError = {
  readonly code: string
  readonly message: string
  readonly conflict?: ActiveRevisionConflict | undefined
}

export type RevisionEvidenceWorkspaceStateSnapshot = {
  readonly scopeIdentity: string
  readonly recordId: string
  readonly committedVersion: number
  readonly activeTab: 'evidence' | 'revisions'
  readonly hasActiveConflict: boolean
  readonly conflictBaseVersion: number | null
  readonly conflictCurrentVersion: number | null
  readonly unresolvedConflictKeys: readonly RevisionDiffFieldKey[]
  readonly fieldChoices: Readonly<Partial<Record<RevisionDiffFieldKey, FieldResolutionChoice>>>
  readonly staleConflictPending: boolean
  readonly submitting: boolean
  readonly saveState: SaveState
  readonly createdSourceRefsCount: number
  readonly errorMessage: string | null
}

export type RevisionEvidenceWorkspaceHandle = {
  readonly getState: () => RevisionEvidenceWorkspaceStateSnapshot
  readonly focusPanel: (panel: 'evidence' | 'revisions') => void
  readonly inspectSourceRef: (ref: SourceRef) => void
  readonly openConflictDiff: () => void
}

export type RevisionEvidenceWorkspaceProps = {
  readonly scopeKey?: string | number | undefined
  readonly record: RecordDetail
  readonly displayCode?: string | undefined
  readonly title?: string | undefined
  readonly sourceVersions?: readonly SourceDetail[] | undefined
  readonly pageAssets?: readonly SourcePagePreviewAsset[] | undefined
  readonly revisions?: readonly SubsequentRevisionSummary[] | undefined
  readonly activeConflict?: ActiveRevisionConflict | null | undefined
  readonly port?: RevisionEvidencePort | null | undefined
  readonly initialTab?: 'evidence' | 'revisions' | undefined
  readonly readOnly?: boolean | undefined
  readonly offline?: boolean | undefined
  readonly saveState?: SaveState | undefined
  readonly controllerRef?: RefObject<RevisionEvidenceWorkspaceHandle | null> | undefined
  readonly onSourceRefCreated?: ((ref: SourceRef) => void) | undefined
  readonly onInspectPinnedRef?:
    | ((ref: SourceRef, resolved: ResolvedPinnedSourceRef) => void)
    | undefined
  readonly onConflictResolved?: ((outcome: RevisionResolutionOutcome) => void) | undefined
}
