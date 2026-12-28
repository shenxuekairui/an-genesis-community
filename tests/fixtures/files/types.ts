import type { CreateSource } from '../../../contracts/core.ts'

export const CORPUS_FORMAT = 'eln-file-fixtures/1' as const
export const CORPUS_FORMAT_VERSION = 1 as const
export const DEFAULT_CORPUS_SEED = 'eln-a14-default-v1' as const

export const DEFAULT_PROMPT_BYTES = 26_214_400 // 25 MiB
export const DEFAULT_MAX_FILE_BYTES = 104_857_600 // 100 MiB
export const SCALED_PROMPT_BYTES = 100
export const SCALED_MAX_FILE_BYTES = 200
export const EMPTY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' as const

export type FixtureCategory =
  | 'same_name_different_content'
  | 'same_name_same_content'
  | 'zero_byte'
  | 'corrupted'
  | 'valid_sample'
  | 'filename_boundary'
  | 'size_boundary_scaled'
  | 'oversized_on_demand'

export type OversizedPreset =
  | 'prompt_minus_1'
  | 'prompt_exact'
  | 'prompt_plus_1'
  | 'hard_exact'
  | 'hard_plus_1'

export type ExpectedK2Validity = 'valid' | 'invalid_name_too_long' | 'over_hard_limit'

export type ExpectedLimitBand =
  | 'within_limit'
  | 'over_prompt_threshold'
  | 'over_hard_limit'

export type FixtureFileEntry = {
  id: string
  category: FixtureCategory
  localFileId: string
  /** Logical filename reported in K2 manifest (may test 255/256 code points or intentional whitespace). */
  logicalName: string
  /** Safe POSIX relative path inside `<outDir>/files/`. */
  relativePath: string
  mediaType: string
  bytes: number
  sha256: string
  corrupted: boolean
  expectedValidity: ExpectedK2Validity
  /** Limit band evaluated against either default K2 limits (25/100 MiB) or scaled limits (100/200 B). */
  limitScale: 'default_k2' | 'scaled_100_200'
  expectedLimitBand: ExpectedLimitBand
  description: string
  /** Valid K2 CreateSource preview when expectedValidity === 'valid'. */
  k2SourcePreview?: CreateSource | undefined
}

export type ExternalLocatorCase = {
  id: string
  locator: string
  device?: string | undefined
  title?: string | undefined
  locatorCodePoints: number
  expectedValid: boolean
  expectedFailureReason?:
    | 'empty'
    | 'empty_device'
    | 'empty_title'
    | 'locator_too_long'
    | 'device_too_long'
    | 'title_too_long'
    | 'nul_byte'
    | 'lone_surrogate'
    | undefined
  description: string
  k2SourcePreview?: CreateSource | undefined
}

export type OversizedPresetInfo = {
  preset: OversizedPreset
  name: string
  bytes: number
  mediaType: string
  expectedLimitBand: ExpectedLimitBand
  description: string
}

export type OversizedSampleSpec = {
  id: string
  name: string
  bytes: number
  mediaType?: string | undefined
  seed?: string | undefined
}

export type CorpusManifest = {
  format: typeof CORPUS_FORMAT
  formatVersion: typeof CORPUS_FORMAT_VERSION
  seed: string
  limits: {
    promptBytes: number
    maxFileBytes: number
    scaledPromptBytes: number
    scaledMaxFileBytes: number
    maxNameCodePoints: number
    maxLocatorCodePoints: number
  }
  totalFiles: number
  totalBytes: number
  containsOversized: boolean
  corpusDigest: string
  files: FixtureFileEntry[]
  externalCases: ExternalLocatorCase[]
  oversizedPresetsAvailable: OversizedPresetInfo[]
}

export type GenerateCorpusOptions = {
  outDir: string
  seed?: string | undefined
  includeOversized?: readonly OversizedPreset[] | undefined
  customOversized?: readonly OversizedSampleSpec[] | undefined
  maxAllowedBytes?: number | undefined
  allowNonEmpty?: boolean | undefined
  signal?: AbortSignal | undefined
}

export type GeneratedCorpusResult = {
  outDir: string
  manifestPath: string
  manifest: CorpusManifest
}

export type GenerateOversizedOptions = {
  outDir: string
  preset?: OversizedPreset | undefined
  custom?: OversizedSampleSpec | undefined
  seed?: string | undefined
  allowNonEmpty?: boolean | undefined
  maxAllowedBytes?: number | undefined
  signal?: AbortSignal | undefined
  onProgress?: ((writtenBytes: number, totalBytes: number) => void) | undefined
}

export type OversizedSampleResult = {
  id: string
  localFileId: string
  name: string
  relativePath: string
  absolutePath: string
  mediaType: string
  bytes: number
  sha256: string
  expectedLimitBand: ExpectedLimitBand
  cleanup: () => Promise<void>
}

export type CorpusVerifyIssue = {
  code:
    | 'MANIFEST_MISSING'
    | 'MANIFEST_TOO_LARGE'
    | 'MANIFEST_INVALID_UTF8'
    | 'MANIFEST_INVALID_JSON'
    | 'MANIFEST_DUPLICATE_KEY'
    | 'MANIFEST_SCHEMA_ERROR'
    | 'PATH_UNSAFE'
    | 'SYMLINK_FORBIDDEN'
    | 'FILE_MISSING'
    | 'UNEXPECTED_FILE'
    | 'SIZE_MISMATCH'
    | 'SHA256_MISMATCH'
    | 'ZERO_BYTE_INVARIANT'
    | 'SAME_NAME_INVARIANT'
    | 'PNG_STRUCTURE_ERROR'
    | 'CORRUPTION_INVARIANT'
    | 'EXTERNAL_CASE_INVARIANT'
    | 'CORPUS_DIGEST_MISMATCH'
  path?: string | undefined
  detail: string
}

export type CorpusVerifyResult = {
  ok: boolean
  outDir: string
  checkedFiles: number
  checkedExternalCases: number
  manifest?: CorpusManifest | undefined
  issues: CorpusVerifyIssue[]
}
