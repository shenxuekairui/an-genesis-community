import type { TraceRef } from '../../../../contracts/trace.ts'
import type {
  AmbiguityResolutionDecision,
  DirectoryIntakePreview,
  PathEntryAvailability,
  PathHierarchyNode,
  PathIssue,
  PathMatchCandidate,
  PathMatchCandidateRef,
  PathMatchStatus,
  PathPreviewLimits,
  PathPreviewSummary,
  PathSizeBand,
  PathTimestampRecord,
  PreviewedPathEntry,
  RawPathFileInput,
} from '../../../../modules/paths/index.ts'

export type {
  AmbiguityResolutionDecision,
  DirectoryIntakePreview,
  PathEntryAvailability,
  PathHierarchyNode,
  PathIssue,
  PathMatchCandidate,
  PathMatchCandidateRef,
  PathMatchStatus,
  PathPreviewLimits,
  PathPreviewSummary,
  PathSizeBand,
  PathTimestampRecord,
  PreviewedPathEntry,
  RawPathFileInput,
  TraceRef,
}

export type ExistingFileAvailability = 'managed' | 'external' | 'missing'

export type ExistingFileRelocationRecord = {
  readonly fromLocator: string
  readonly toLocator: string
  readonly changedAt: string
  readonly reason?: string | undefined
}

export type ExistingFileReference = {
  readonly id: string
  readonly sourceId: string
  readonly version: number
  readonly label: string
  readonly basename: string
  readonly relativePath: string
  readonly device: string
  readonly availability: ExistingFileAvailability
  readonly isCurrentDevice?: boolean | undefined
  readonly bytes?: number | null | undefined
  readonly relocationHistory?: readonly ExistingFileRelocationRecord[] | undefined
  readonly timestamps?: PathTimestampRecord | undefined
  readonly orderIndex?: number | undefined
  readonly traceRoot?: TraceRef | undefined
}

export type FilesHierarchyMode = 'flat' | 'tree'

export type FilesPreviewFilter =
  | 'all'
  | 'same_name'
  | 'ambiguous'
  | 'needs_manual'
  | 'permission_denied'
  | 'external_only'
  | 'managed_candidate'
  | 'invalid'

export type ExistingFilesFilter =
  | 'all'
  | 'managed'
  | 'external'
  | 'other_device'
  | 'missing'

export type StagedManagedFileHandoff = {
  readonly entry: PreviewedPathEntry
  readonly file: File | null
}

export type RelocateExternalRequest = {
  readonly fileId: string
  readonly expectedVersion: number
  readonly sourceId: string
  readonly newLocator: string
  readonly device?: string | undefined
  readonly reason?: string | undefined
}

export type ReverseTraceTarget = {
  readonly entryId?: string | undefined
  readonly fileId?: string | undefined
  readonly traceRoot?: TraceRef | undefined
  readonly label: string
}

export type FilesViewProps = {
  readonly inputs: readonly RawPathFileInput[]
  readonly batchKey?: string | number | undefined
  readonly initialManagedFiles?: ReadonlyMap<string, File> | undefined
  readonly onInputsChange?: ((next: readonly RawPathFileInput[]) => void) | undefined
  readonly candidates?: readonly PathMatchCandidate[] | undefined
  readonly limits?: PathPreviewLimits | undefined
  readonly existingFiles?: readonly ExistingFileReference[] | undefined
  readonly initialMode?: FilesHierarchyMode | undefined
  readonly resolutions?: Readonly<Record<string, AmbiguityResolutionDecision>> | undefined
  readonly onResolveAmbiguity?:
    | ((entryId: string, decision: AmbiguityResolutionDecision) => void | Promise<void>)
    | undefined
  readonly onStageManaged?:
    | ((
        entries: readonly PreviewedPathEntry[],
        filesByEntryId: ReadonlyMap<string, File>,
      ) => void | Promise<void>)
    | undefined
  readonly onStageExternal?:
    | ((entries: readonly PreviewedPathEntry[]) => void | Promise<void>)
    | undefined
  readonly onRelocateExternal?:
    | ((req: RelocateExternalRequest) => void | Promise<void>)
    | undefined
  readonly onCopyLocator?: ((locator: string) => void | Promise<void>) | undefined
  readonly onOpenReverseTrace?: ((target: ReverseTraceTarget) => void | Promise<void>) | undefined
  readonly onCancel?: (() => void | Promise<void>) | undefined
  readonly heading?: string | undefined
  readonly disabled?: boolean | undefined
}
