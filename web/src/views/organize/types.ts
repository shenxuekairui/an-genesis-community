import type { SaveState } from '../../../../contracts/core.ts'
import type {
  Execution,
  Locator,
  Occurred,
  RecordCommand,
  RecordKind,
  SourceRef,
  Undo,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'

export type OrganizeActionMode = 'split' | 'merge' | 'reference' | 'archive'

export type OrganizeMobilePane = 'source' | 'workspace'

export type SourceSegmentStatus = 'unfiled' | 'handled' | 'deferred'

export type SourceSegment = {
  id: string
  label: string
  excerpt: string
  locator?: Locator | undefined
  status: SourceSegmentStatus
  topicHint?: string | undefined
}

export type OrganizeSourceInput = {
  sourceDetail: SourceDetail
  displayLabel: string
  textExcerpt?: string | undefined
  previewImageUrl?: string | undefined
  externalNote?: string | undefined
  segments?: readonly SourceSegment[] | undefined
}

export type OrganizeTargetSummary = {
  id: string
  code: string
  title: string
  kind: RecordKind
  execution: Execution
  version: number
  topicLabel?: string | undefined
  bodyExcerpt?: string | undefined
}

export type OrganizeRevisionAction = 'split' | 'merge' | 'reference' | 'archive' | 'edit'

export type OrganizeRevisionEntry = {
  revisionId: string
  action: OrganizeRevisionAction
  summary: string
  createdAt: string
  baseVersion: number
  canUndo: boolean
}

export type UndoImpactTarget = {
  id: string
  baseVersion: number
  label?: string | undefined
}

export type UndoImpactPreview = {
  revisionId: string
  preview: string
  baseVersion: number
  targets: readonly UndoImpactTarget[]
  references: readonly string[]
  later: readonly string[]
  blocked: readonly string[]
  compensationRequired: boolean
}

export type OccurredPrecision = Occurred['precision']

export type SplitPartDraft = {
  clientId: string
  kind: RecordKind
  execution: Execution
  confirmExecution: boolean
  body: string
  occurredPrecision: OccurredPrecision
  occurredDate: string
  occurredTime: string
  occurredZone: string
  segmentIds: readonly string[]
  /** Display-only topic grouping label; never emitted into closed CreateRecord payloads. */
  topicTag: string
  /** True once user edits or seeds this row; only pristine untouched placeholders may be reused. */
  touched: boolean
}

export type OrganizeValidationIssue = {
  field: string
  code: string
  message: string
  partIndex?: number | undefined
}

export type OrganizeCommandBuildResult =
  | { ok: true, command: RecordCommand }
  | { ok: false, issues: readonly OrganizeValidationIssue[] }

export type UndoBuildResult =
  | { ok: true, payload: Undo }
  | { ok: false, issues: readonly OrganizeValidationIssue[] }

export type SplitCountSummary = {
  totalCount: number
  countedRunCount: number
  nonRunCount: number
}

export type EffectiveSourceSegment = SourceSegment & {
  effectiveStatus: SourceSegmentStatus
}

export type SegmentStatusCounts = {
  total: number
  unfiled: number
  handled: number
  deferred: number
}

export type OrganizeViewProps = {
  organizeKey?: string | number | undefined
  source: OrganizeSourceInput
  targetRecords: readonly OrganizeTargetSummary[]
  revisions?: readonly OrganizeRevisionEntry[] | undefined
  undoImpact?: UndoImpactPreview | null | undefined
  saveState?: SaveState | undefined
  offline?: boolean | undefined
  readOnly?: boolean | undefined
  onExecuteCommand?: ((command: RecordCommand) => void | Promise<void>) | undefined
  onRequestUndoImpact?:
    | ((revisionId: string) => UndoImpactPreview | void | Promise<UndoImpactPreview | void>)
    | undefined
  onConfirmUndo?: ((revisionId: string, payload: Undo) => void | Promise<void>) | undefined
  onDeferSegment?: ((segmentId: string) => void) | undefined
  onInspectLocator?: ((ref: SourceRef) => void) | undefined
  onRetrySave?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
}
