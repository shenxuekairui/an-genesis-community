import type {
  ModelTarget,
  PreviewRequest,
  RenderedInputs,
  SelectedSource,
} from '../../../../contracts/model-preview.ts'
import type {
  ModelSuggestion,
  ModelSuggestions,
} from '../../../../contracts/model-suggestions.ts'

export type CandidateErrorCode =
  | 'INVALID_PREVIEW_SCOPE'
  | 'INVALID_RENDERED_INPUTS'
  | 'INVALID_MOCK_RESPONSE'
  | 'FORBIDDEN_ACTION_PAYLOAD'
  | 'OUT_OF_SCOPE_REFERENCE'
  | 'NORMALIZATION_INVARIANT_FAILED'

export class CandidateNormalizationError extends Error {
  readonly code: CandidateErrorCode
  readonly details?: string

  constructor(code: CandidateErrorCode, details?: string) {
    super(details !== undefined ? `${code}: ${details}` : code)
    this.name = 'CandidateNormalizationError'
    this.code = code
    if (details !== undefined) {
      this.details = details
    }
  }
}

export type TargetRefPolicy = 'preserve_in_scope' | 'reject_untrusted' | 'omit'
export type SortMode = 'canonical' | 'source_order'

export interface RawAdapterSuggestion {
  readonly inputIndices: readonly number[]
  readonly role?: string | null
  readonly value?: string | null
  readonly reason?: string | null
  readonly uncertain?: boolean | null
  readonly derivedFromIndex?: number | null
}

export interface RawScopedSuggestion {
  readonly id?: string | null
  readonly targetRef?: ModelTarget | null
  readonly sourceRefs: readonly SelectedSource[]
  readonly role?: string | null
  readonly value?: string | null
  readonly reason?: string | null
  readonly uncertain?: boolean | null
  readonly derivedFrom?: SelectedSource | null
}

export type RawMockSuggestion = RawAdapterSuggestion | RawScopedSuggestion

export interface RawMockCandidateResponse {
  readonly transcript?: string | null
  readonly suggestions?: readonly unknown[] | null
}

export interface NormalizeCandidatesOptions {
  readonly targetRefPolicy?: TargetRefPolicy
  readonly sortMode?: SortMode
}

export interface NormalizeCandidatesInput {
  readonly scope: PreviewRequest
  readonly renderedInputs?: RenderedInputs
  readonly response: string | RawMockCandidateResponse
  readonly options?: NormalizeCandidatesOptions
}

export interface NormalizedRoleAdjustment {
  readonly suggestionId: string
  readonly originalRole: string | null
  readonly normalizedRole: ModelSuggestion['role']
  readonly reason: string
}

export interface NormalizedCandidateAudit {
  readonly collapsedParaphraseCount: number
  readonly quarantinedInjectionCount: number
  readonly uncertainCount: number
  readonly missingValueCount: number
  readonly evidenceRefCount: number
  readonly roleAdjustments: readonly NormalizedRoleAdjustment[]
  readonly normalizedByRole: Readonly<Record<ModelSuggestion['role'], number>>
}

export interface NormalizeCandidatesResult {
  readonly suggestions: ModelSuggestions
  readonly audit: NormalizedCandidateAudit
}

export interface SemanticCandidateSignature {
  readonly role: ModelSuggestion['role']
  readonly value: string | null
  readonly uncertain: boolean
  readonly groundedTexts: readonly string[]
  readonly targetRef: ModelTarget | null
}

export interface SemanticClassification {
  readonly inferredRole: 'timepoint' | 'duration' | 'plan' | 'relationship' | null
  readonly ambiguousBareTime: boolean
  readonly canonicalFactKey: string | null
  readonly matchedCue: string | null
}

export interface HostileInstructionCheck {
  readonly hostile: boolean
  readonly hasBidiControl: boolean
  readonly reasons: readonly string[]
}

export type ModelRole = ModelSuggestion['role']

export const MODEL_ROLES: readonly ModelRole[] = [
  'operation',
  'observation',
  'result',
  'interpretation',
  'hypothesis',
  'plan',
  'timepoint',
  'duration',
  'relationship',
  'unknown',
] as const

export const MODEL_ROLE_SET: ReadonlySet<string> = new Set<string>(MODEL_ROLES)
