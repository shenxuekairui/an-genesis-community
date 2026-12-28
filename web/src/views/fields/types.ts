import type { SaveState } from '../../../../contracts/core.ts'
import type { Occurred, SourceRef } from '../../../../contracts/records.ts'
import type { RecordDetailViewProps } from '../detail/index.ts'

export type { Occurred, RecordDetailViewProps, SaveState, SourceRef }

export type ScalarFieldInputKind =
  | 'text'
  | 'quantity'
  | 'datetime'
  | 'single'
  | 'multiple'
  | 'reference'

export type FieldInputKind = ScalarFieldInputKind | 'table'

export type FieldChoiceOption = {
  value: string
  label: string
  description?: string | undefined
}

export type ReferenceTargetType = 'sample' | 'record' | 'equipment' | 'reagent' | 'other'

export type ReferenceTargetOption = {
  refId: string
  label: string
  refType: ReferenceTargetType
  detail?: string | undefined
}

export type TableColumnDefinition = {
  columnKey: string
  columnVersionId: string
  version: number
  label: string
  kind: ScalarFieldInputKind
  unit?: string | undefined
  options?: readonly FieldChoiceOption[] | undefined
  referenceTargets?: readonly ReferenceTargetOption[] | undefined
}

export type TextFieldValue = {
  kind: 'text'
  value: string | null
}

export type QuantityFieldValue = {
  kind: 'quantity'
  raw: string | null
  unit?: string | undefined
}

export type DatetimeFieldValue = {
  kind: 'datetime'
  value: Occurred
}

export type SingleFieldValue = {
  kind: 'single'
  value: string | null
}

export type MultipleFieldValue = {
  kind: 'multiple'
  values: readonly string[]
}

export type ReferenceItem = {
  refId: string
  label: string
  refType: ReferenceTargetType
}

export type ReferenceFieldValue = {
  kind: 'reference'
  refs: readonly ReferenceItem[]
}

export type ScalarFieldValue =
  | TextFieldValue
  | QuantityFieldValue
  | DatetimeFieldValue
  | SingleFieldValue
  | MultipleFieldValue
  | ReferenceFieldValue

export type TableRowValue = {
  rowId: string
  cells: Readonly<Record<string, ScalarFieldValue>>
}

export type TableFieldValue = {
  kind: 'table'
  rows: readonly TableRowValue[]
}

export type FieldValue = ScalarFieldValue | TableFieldValue

export type FieldDefinition = {
  fieldKey: string
  fieldVersionId: string
  version: number
  label: string
  kind: FieldInputKind
  unit?: string | undefined
  meaning?: string | undefined
  subject?: string | undefined
  method?: string | undefined
  description?: string | undefined
  archiveRecommended?: boolean | undefined
  options?: readonly FieldChoiceOption[] | undefined
  referenceTargets?: readonly ReferenceTargetOption[] | undefined
  columns?: readonly TableColumnDefinition[] | undefined
  proposedDefault?: FieldValue | undefined
  isTemporary?: boolean | undefined
  showInComparison?: boolean | undefined
  hidden?: boolean | undefined
}

export type FieldTemplateVersion = {
  templateId: string
  title: string
  version: number
  fields: readonly FieldDefinition[]
}

export type FieldBlankDisposition = 'unset' | 'kept_blank' | 'explicitly_cleared' | 'filled'

export type FieldValueStatus = 'normal' | 'disputed' | 'estimated'

export type RecordFieldEntry = {
  fieldKey: string
  fieldVersionId: string
  version: number
  value: FieldValue
  blankDisposition?: FieldBlankDisposition | undefined
  status?: FieldValueStatus | undefined
  disputeNote?: string | undefined
  evidenceRefs?: readonly SourceRef[] | undefined
  visible?: boolean | undefined
  compareColumn?: boolean | undefined
}

export type DraftFieldEntry = {
  fieldKey: string
  fieldVersionId: string
  version: number
  value: FieldValue
  blankDisposition: FieldBlankDisposition
  status: FieldValueStatus
  disputeNote?: string | undefined
  evidenceRefs: readonly SourceRef[]
  visible: boolean
  compareColumn: boolean
  duplicateEntries?: readonly RecordFieldEntry[] | undefined
}

export type FieldsDraftState = {
  definitions: readonly FieldDefinition[]
  order: readonly string[]
  entriesByKey: Readonly<Record<string, DraftFieldEntry>>
  duplicateEntriesByKey?: Readonly<Record<string, readonly RecordFieldEntry[]>> | undefined
  duplicateDefinitionKeys?: readonly string[] | undefined
}

export type TemplateFieldDiffKind =
  | 'unit_changed'
  | 'label_changed'
  | 'kind_changed'
  | 'version_changed'
  | 'added_in_latest'
  | 'removed_in_latest'

export type TemplateFieldDiffItem = {
  fieldKey: string
  changes: readonly TemplateFieldDiffKind[]
  pinned?: FieldDefinition | undefined
  latest?: FieldDefinition | undefined
}

export type TemplateDiffSummary = {
  hasDiff: boolean
  pinnedTemplateId: string
  pinnedTemplateTitle: string
  pinnedVersion: number
  latestVersion: number | null
  items: readonly TemplateFieldDiffItem[]
}

export type SameLabelGroup = {
  normalizedLabel: string
  displayLabel: string
  fields: readonly FieldDefinition[]
}

export type ArchiveCompletenessSummary = {
  totalRecommended: number
  filledRecommended: number
  missingFields: readonly FieldDefinition[]
  isComplete: boolean
}

export type CopyPlanStepOption = {
  stepId: string
  title: string
  summary?: string | undefined
  optional?: boolean | undefined
}

export type CopyPlanProposedCondition = {
  id: string
  fieldKey?: string | undefined
  label: string
  value: string
  unit?: string | undefined
  role: 'planned'
}

export type CopyPlanSourceContext = {
  sourceRecordId: string
  sourceDisplayCode?: string | undefined
  sourceTitle?: string | undefined
  steps: readonly CopyPlanStepOption[]
  proposedConditions: readonly CopyPlanProposedCondition[]
  hasActualDates?: boolean | undefined
  hasActualValues?: boolean | undefined
  sampleCount?: number | undefined
  attachmentCount?: number | undefined
  hasRunHistory?: boolean | undefined
}

export type MandatoryClearedCategory =
  | 'actual_dates'
  | 'actual_values'
  | 'sample_identities'
  | 'attachments'
  | 'observations_results_conclusions'
  | 'run_id_and_execution_history'

export type CopyPlanRetainedField = {
  fieldKey: string
  fieldVersionId: string
  version: number
  label: string
  kind: FieldInputKind
  unit?: string | undefined
}

export type CopyAsPlanPayload = {
  clientOperationId: string
  sourceRecordId: string
  sourceDisplayCode?: string | undefined
  title: string
  execution: 'planned'
  countedRuns: 0
  runId: null
  occurred: {
    localDate: null
    precision: 'unknown'
  }
  templateId: string
  templateTitle: string
  templateVersion: number
  retainedFields: readonly CopyPlanRetainedField[]
  retainedSteps: readonly { stepId: string; title: string }[]
  proposedConditions: readonly CopyPlanProposedCondition[]
  actualFieldValues: Readonly<Record<string, never>>
  sampleRefs: readonly never[]
  sourceRefs: readonly never[]
  clearedCategories: readonly MandatoryClearedCategory[]
}

export type FieldsSaveFieldPayload = {
  fieldKey: string
  fieldVersionId: string
  version: number
  label: string
  kind: FieldInputKind
  unit?: string | undefined
  isTemporary: boolean
  visible: boolean
  compareColumn: boolean
  order: number
  blankDisposition: FieldBlankDisposition
  value: FieldValue
}

export type FieldsSavePayload = {
  clientOperationId: string
  recordId: string
  templateId: string
  templateVersion: number
  fields: readonly FieldsSaveFieldPayload[]
  fieldOrder: readonly string[]
  hiddenFieldKeys: readonly string[]
  comparisonFieldKeys: readonly string[]
  keptBlankFieldKeys: readonly string[]
  clearedFieldKeys: readonly string[]
  temporaryFields: readonly FieldDefinition[]
  archiveCompleteness: {
    totalRecommended: number
    filledRecommended: number
    missingFieldKeys: readonly string[]
    isComplete: boolean
  }
}

export type FieldsValidationIssue = {
  fieldKey: string
  code: string
  message: string
  rowId?: string | undefined
  columnKey?: string | undefined
}

export type FieldsErrorContext = 'save' | 'copy_as_plan' | 'add_temp_field' | 'archive_check'

export type FieldsSaveReceipt = {
  savedAt?: string | undefined
  version?: number | undefined
}

export type CopyAsPlanReceipt = {
  newPlanRecordId?: string | undefined
  displayCode?: string | undefined
}

export type FieldsViewProps = {
  recordId: string
  contextKey?: string | number | undefined
  displayCode?: string | undefined
  title?: string | undefined
  pinnedTemplate: FieldTemplateVersion
  latestTemplate?: FieldTemplateVersion | null | undefined
  entries: readonly RecordFieldEntry[]
  temporaryFields?: readonly FieldDefinition[] | undefined
  historicalDefinitions?: readonly FieldDefinition[] | undefined
  copyPlanSource?: CopyPlanSourceContext | undefined
  detailProps?: RecordDetailViewProps | undefined
  saveState?: SaveState | undefined
  offline?: boolean | undefined
  readOnly?: boolean | undefined
  onSaveFields?:
    | ((payload: FieldsSavePayload) => Promise<FieldsSaveReceipt | void> | FieldsSaveReceipt | void)
    | undefined
  onCopyAsPlan?:
    | ((
        payload: CopyAsPlanPayload,
      ) => Promise<CopyAsPlanReceipt | void> | CopyAsPlanReceipt | void)
    | undefined
  onInspectEvidence?: ((ref: SourceRef) => void) | undefined
  onArchiveCheck?: ((summary: ArchiveCompletenessSummary) => void) | undefined
  onRetrySync?: (() => void) | undefined
}
