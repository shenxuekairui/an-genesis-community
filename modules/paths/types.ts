export const MAX_PATH_LOCATOR_CODE_POINTS = 4096 as const
export const MAX_PATH_PREVIEW_ENTRIES = 2000 as const

export type PathIssueCode =
  | 'empty_path'
  | 'nul_byte'
  | 'lone_surrogate'
  | 'control_char'
  | 'bidi_control'
  | 'locator_too_long'
  | 'path_traversal'
  | 'permission_denied'
  | 'no_real_path'
  | 'browser_fakepath'
  | 'duplicate_path'
  | 'same_name_different_folder'
  | 'duplicate_digest'
  | 'over_prompt_threshold'
  | 'over_hard_limit'
  | 'invalid_size'
  | 'invalid_timestamp'
  | 'entry_limit_exceeded'
  | 'duplicate_entry_id'

export type PathIssueSeverity = 'error' | 'warning' | 'info'

export type PathIssue = {
  readonly code: PathIssueCode
  readonly severity: PathIssueSeverity
  readonly entryId?: string | undefined
  readonly line?: number | undefined
  readonly message: string
}

export type PathSizeBand = 'within_prompt' | 'over_prompt' | 'over_hard_limit' | 'unknown'

export type PathInputOrigin =
  | 'directory_picker'
  | 'file_picker'
  | 'pasted_text'
  | 'drag_drop'
  | 'manual_locator'

export type PathEntryAvailability =
  | 'managed_candidate'
  | 'external_only'
  | 'needs_manual_locator'
  | 'permission_denied'
  | 'invalid'

export type PathMatchStatus = 'matched' | 'ambiguous' | 'unmatched'

export type PathTimestampRecord = {
  /** Device capture time (ISO-8601 or null if unknown). Never conflated with occurred/sync time. */
  readonly capturedAt?: string | null | undefined
  /** Scientific occurrence date/time spec (preserved verbatim, never replaced by sync time). */
  readonly occurred?: {
    readonly localDate: string | null
    readonly localTime?: string | undefined
    readonly zone?: string | undefined
    readonly precision: 'unknown' | 'day' | 'minute' | 'second'
  } | undefined
  /** Server sync acknowledgement time (null if not yet synced). */
  readonly syncedAt?: string | null | undefined
}

export type RawPathFileInput = {
  readonly id?: string | undefined
  /** Display filename provided by picker or user. */
  readonly name: string
  /** Browser webkitRelativePath or OS-provided relative/locator path; omit/null if browser did not supply a real path. */
  readonly relativePath?: string | null | undefined
  /** Explicit locator string (e.g. pasted path or external device path). */
  readonly locator?: string | null | undefined
  /** Optional device or instrument host label (e.g. Bruker-400). */
  readonly device?: string | undefined
  /** Byte length if known (null/undefined for pure location reference). */
  readonly bytes?: number | null | undefined
  readonly mediaType?: string | undefined
  /** Optional content SHA-256 (only for already-hashed managed files; never read bytes for external-only). */
  readonly sha256?: string | undefined
  /** True when the browser/OS explicitly exposed a trustworthy path; false triggers manual-path guidance without fabricating absolute paths. */
  readonly hasRealPath?: boolean | undefined
  /** True when the OS/browser denied read permission on this file or folder entry. */
  readonly permissionDenied?: boolean | undefined
  /** True when caller intentionally registers location-only without uploading bytes. */
  readonly externalOnly?: boolean | undefined
  readonly origin?: PathInputOrigin | undefined
  readonly line?: number | undefined
  readonly timestamps?: PathTimestampRecord | undefined
}

export type PathMatchCandidate = {
  readonly targetId: string
  readonly targetKind: 'sample' | 'measurement' | 'run' | 'record' | 'folder' | 'site'
  readonly label: string
  /** Explicit tokens or relative path patterns that identify this candidate. */
  readonly matchTokens: readonly string[]
  readonly contextLabel?: string | undefined
}

export type PathPreviewLimits = {
  readonly promptBytes: number
  readonly maxFileBytes: number
  readonly maxEntries?: number | undefined
}

export type NormalizedPathResult = {
  readonly ok: boolean
  readonly raw: string
  readonly normalized: string
  readonly segments: readonly string[]
  readonly directory: string
  readonly basename: string
  readonly isAbsoluteLike: boolean
  readonly isUncPath: boolean
  readonly isBrowserFakePath: boolean
  readonly codePoints: number
  readonly issues: readonly PathIssue[]
}

export type PathMatchCandidateRef = {
  readonly targetKind: PathMatchCandidate['targetKind']
  readonly targetId: string
}

export type PreviewedPathEntry = {
  readonly entryId: string
  /** Original 0-based selection/paste order (strictly preserved across multi-photo & multi-file batches). */
  readonly orderIndex: number
  readonly origin: PathInputOrigin
  readonly line?: number | undefined
  readonly rawName: string
  readonly basename: string
  /** Relative hierarchy directory ('' when top-level or path unavailable). Never fabricated as a fake absolute path. */
  readonly directory: string
  /** Normalized relative path or user-supplied external locator (null when path is unavailable or invalid). */
  readonly normalizedPath: string | null
  readonly segments: readonly string[]
  readonly device?: string | undefined
  readonly bytes: number | null
  readonly mediaType?: string | undefined
  readonly sha256?: string | undefined
  readonly sizeBand: PathSizeBand
  readonly availability: PathEntryAvailability
  readonly hasRealPath: boolean
  readonly requiresManualLocator: boolean
  readonly permissionDenied: boolean
  readonly externalOnly: boolean
  readonly duplicatePathGroup: string | null
  /** Non-null when 2+ entries share the same basename across distinct directories (never overwritten). */
  readonly sameNameGroup: string | null
  readonly duplicateDigestGroup: string | null
  readonly matchStatus: PathMatchStatus
  readonly matchCandidates: readonly PathMatchCandidate[]
  readonly selectedCandidate: PathMatchCandidateRef | null
  readonly selectedCandidateKey: string | null
  readonly selectedCandidateId: string | null
  readonly timestamps?: PathTimestampRecord | undefined
  readonly issues: readonly PathIssue[]
}

export type PathHierarchyNode = {
  readonly id: string
  readonly name: string
  readonly fullPath: string
  readonly kind: 'directory' | 'file'
  readonly depth: number
  readonly entryId?: string | undefined
  readonly hasSameNameCollision: boolean
  readonly hasIssues: boolean
  readonly children: readonly PathHierarchyNode[]
}

export type PathPreviewSummary = {
  readonly totalEntries: number
  readonly validCount: number
  readonly managedCandidateCount: number
  readonly externalOnlyCount: number
  readonly needsManualLocatorCount: number
  readonly permissionDeniedCount: number
  readonly invalidCount: number
  readonly duplicatePathCount: number
  readonly sameNameGroupCount: number
  readonly duplicateDigestGroupCount: number
  readonly matchedCount: number
  readonly ambiguousCount: number
  readonly unmatchedCount: number
  readonly knownTotalBytes: number
  readonly unknownSizeCount: number
  readonly overPromptCount: number
  readonly overHardLimitCount: number
  readonly truncated: boolean
}

export type DirectoryIntakePreview = {
  readonly entries: readonly PreviewedPathEntry[]
  readonly tree: readonly PathHierarchyNode[]
  readonly summary: PathPreviewSummary
  readonly issues: readonly PathIssue[]
}

export type ParsedPastedPathsResult = {
  readonly inputs: readonly RawPathFileInput[]
  readonly skippedBlankLines: number
  readonly issues: readonly PathIssue[]
}

export type AmbiguityResolutionDecision =
  | {
      readonly action: 'select_candidate'
      readonly candidateKind: PathMatchCandidate['targetKind']
      readonly candidateId: string
    }
  | { readonly action: 'stage_unlinked' }
  | { readonly action: 'keep_pending' }
