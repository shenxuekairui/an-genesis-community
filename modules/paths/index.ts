export {
  MAX_PATH_LOCATOR_CODE_POINTS,
  MAX_PATH_PREVIEW_ENTRIES,
} from './types.ts'
export type {
  AmbiguityResolutionDecision,
  DirectoryIntakePreview,
  NormalizedPathResult,
  ParsedPastedPathsResult,
  PathEntryAvailability,
  PathHierarchyNode,
  PathInputOrigin,
  PathIssue,
  PathIssueCode,
  PathIssueSeverity,
  PathMatchCandidate,
  PathMatchCandidateRef,
  PathMatchStatus,
  PathPreviewLimits,
  PathPreviewSummary,
  PathSizeBand,
  PathTimestampRecord,
  PreviewedPathEntry,
  RawPathFileInput,
} from './types.ts'

export {
  countPathCodePoints,
  extractBasenameFromRawName,
  hasLoneSurrogate,
  isBrowserFakePath,
  isUnsafePathSegment,
  normalizePathLocator,
  stripMatchingQuotes,
  validatePathTextCharacters,
} from './normalize.ts'

export {
  DEFAULT_PATH_PREVIEW_LIMITS,
  applyAmbiguityResolution,
  buildPathHierarchyTree,
  candidateCompositeKey,
  canonicalDirectoryPathKey,
  classifyPathSizeBand,
  isValidCaptureTimestamp,
  matchEntryAgainstCandidates,
  parsePastedPathLines,
  previewDirectoryFiles,
} from './preview.ts'
