export {
  CandidateNormalizationError,
  type CandidateErrorCode,
  type HostileInstructionCheck,
  type NormalizeCandidatesInput,
  type NormalizeCandidatesOptions,
  type NormalizeCandidatesResult,
  type NormalizedCandidateAudit,
  type NormalizedRoleAdjustment,
  type RawAdapterSuggestion,
  type RawMockCandidateResponse,
  type RawMockSuggestion,
  type RawScopedSuggestion,
  type SemanticCandidateSignature,
  type SemanticClassification,
  type SortMode,
  type TargetRefPolicy,
} from './types.ts'

export {
  classifyCandidateSemantics,
  detectHostileInstructionText,
  isParaphraseMarkerText,
} from './classifier.ts'

export {
  createDeterministicSuggestionId,
  extractSemanticSignature,
  reviewCandidates,
  // Offline compatibility only. Product consumers must use reviewCandidates.
  normalizeCandidates,
  normalizeCandidatesDetailed,
} from './normalizer.ts'
