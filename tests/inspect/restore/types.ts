import type { RestoreEvidence, RestoreSnapshot } from '../../../contracts/restore-snapshot.ts'

export type RestoreEntityKind =
  | 'record'
  | 'run'
  | 'source'
  | 'workflow'
  | 'folder'
  | 'revision'
  | 'actor'
  | 'field'
  | 'template'
  | 'sample'
  | 'measurement'
  | 'analysis'
  | 'report'

export type ValidatedRestoreEntity = Omit<RestoreSnapshot['objects'][number], 'kind'> & {
  kind: RestoreEntityKind
}

export type ValidatedRestoreSnapshot = Omit<RestoreSnapshot, 'objects'> & {
  objects: ValidatedRestoreEntity[]
}

export type ValidatedRestoreEvidence = Omit<RestoreEvidence, 'before' | 'after'> & {
  before: ValidatedRestoreSnapshot
  after: ValidatedRestoreSnapshot
}

export type SnapshotCounts = {
  objects: number
  versions: number
  files: number
  links: number
  external: number
}

export type ValidationIssueCode =
  | 'CLI_USAGE_ERROR'
  | 'FILE_READ_ERROR'
  | 'FILE_TOO_LARGE'
  | 'INVALID_UTF8'
  | 'JSON_PARSE_ERROR'
  | 'DUPLICATE_JSON_KEY'
  | 'FORBIDDEN_KEY'
  | 'UNSAFE_INTEGER'
  | 'UNKNOWN_FORMAT'
  | 'SCHEMA_INVALID'

export type ValidationIssue = {
  code: ValidationIssueCode
  path: string
  message: string
}

export type DiscrepancySide = 'before' | 'after' | 'mapping' | 'pair'

export type DiscrepancyCode =
  | 'EMPTY_EVIDENCE'
  | 'COUNT_MISMATCH'
  | 'COUNT_PARITY_MISMATCH'
  | 'DUPLICATE_ENTITY_REF'
  | 'DUPLICATE_ENTITY_ALIAS'
  | 'DUPLICATE_MAPPING_REF'
  | 'DUPLICATE_MAPPING_BEFORE_ALIAS'
  | 'DUPLICATE_MAPPING_AFTER_ALIAS'
  | 'MAPPING_DANGLING_BEFORE'
  | 'MAPPING_DANGLING_AFTER'
  | 'MAPPING_ALIAS_MISMATCH'
  | 'UNMAPPED_ENTITY'
  | 'ENTITY_CATEGORY_MISMATCH'
  | 'OBJECT_MISSING_AFTER'
  | 'OBJECT_UNEXPECTED_AFTER'
  | 'FILE_MISSING_AFTER'
  | 'FILE_UNEXPECTED_AFTER'
  | 'OBJECT_KIND_MISMATCH'
  | 'DUPLICATE_OBJECT_VERSION'
  | 'OBJECT_CURRENT_NOT_IN_VERSIONS'
  | 'OBJECT_VERSION_EXCEEDS_CURRENT'
  | 'OBJECT_VERSION_GAP'
  | 'OBJECT_CURRENT_MISMATCH'
  | 'OBJECT_VERSION_MISSING'
  | 'OBJECT_VERSION_UNEXPECTED'
  | 'OBJECT_VERSION_DIGEST_MISMATCH'
  | 'FILE_BYTES_MISMATCH'
  | 'FILE_DIGEST_MISMATCH'
  | 'LINK_ENDPOINT_DANGLING'
  | 'LINK_ENDPOINT_AMBIGUOUS'
  | 'LINK_FILE_VERSION_INVALID'
  | 'LINK_ENDPOINT_VERSION_MISSING'
  | 'LINK_SELF_LOOP'
  | 'LINK_ENDPOINT_KIND_INVALID'
  | 'LINK_STEP_POSITION_INVALID'
  | 'LINK_EXECUTION_POSITION_INVALID'
  | 'LINK_EXECUTION_MULTIPLE'
  | 'LINK_EXECUTION_RUN_MISMATCH'
  | 'LINK_EXECUTION_RUN_LOST'
  | 'LINK_EXECUTION_RUN_SHARED'
  | 'LINK_ATTACHMENT_POSITION_INVALID'
  | 'LINK_ATTACHMENT_DUPLICATE_FILE'
  | 'LINK_ATTACHMENT_FILE_SHARED'
  | 'FILE_UNATTACHED'
  | 'LINK_MISSING_AFTER'
  | 'LINK_UNEXPECTED_AFTER'
  | 'EXTERNAL_SOURCE_DANGLING'
  | 'EXTERNAL_SOURCE_AMBIGUOUS'
  | 'EXTERNAL_SOURCE_NOT_SOURCE_KIND'
  | 'EXTERNAL_SOURCE_VERSION_MISSING'
  | 'DUPLICATE_EXTERNAL_ENTRY'
  | 'SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT'
  | 'EXTERNAL_REVIEW_MISSING'
  | 'EXTERNAL_MISSING_AFTER'
  | 'EXTERNAL_UNEXPECTED_AFTER'

export type ReconciliationDiscrepancy = {
  code: DiscrepancyCode
  side: DiscrepancySide
  path: string
  ref?: string
  message: string
}

export type ReconciliationSummary = {
  beforeCounts: SnapshotCounts
  afterCounts: SnapshotCounts
  mappedRefs: number
  discrepancyCount: number
}

export type InvalidReconciliationReport = {
  status: 'invalid'
  ok: false
  exitCode: 2
  format: null
  validationIssues: readonly ValidationIssue[]
  summary: null
  discrepancies: readonly []
}

export type ValidReconciliationReport = {
  status: 'reconciled' | 'discrepancy'
  ok: boolean
  exitCode: 0 | 1
  format: 'restore-evidence/1'
  validationIssues: readonly []
  summary: ReconciliationSummary
  discrepancies: readonly ReconciliationDiscrepancy[]
}

export type ReconciliationReport = InvalidReconciliationReport | ValidReconciliationReport

export type CliResult = {
  exitCode: 0 | 1 | 2
  stdout: string
  stderr: string
}
