import type { FieldDefinition, FieldInput } from '../../contracts/field-definition.ts'
import type { StarterTemplate } from '../../contracts/record-template.ts'
import type { RowKind } from '../../contracts/table.ts'

export const BUILT_IN_STARTER_TEMPLATE_KEYS = [
  'blank_record',
  'general_experiment_run',
  'sample_preparation_batch',
  'measurement_reading_sheet',
  'computational_simulation_nosample',
  'field_station_observation',
] as const

export type StarterTemplateKey = (typeof BUILT_IN_STARTER_TEMPLATE_KEYS)[number]

export type StarterTemplateCategory =
  | 'blank'
  | 'wet_lab'
  | 'characterization'
  | 'computational'
  | 'field_observation'

export type StarterTemplateCatalogEntry = {
  readonly key: StarterTemplateKey
  readonly title: string
  readonly category: StarterTemplateCategory
  readonly description: string
  readonly requiresPhysicalSample: boolean
  readonly removable: true
  readonly rowKind?: RowKind | undefined
  readonly moduleCount: number
  readonly fieldCount: number
  readonly inputKinds: readonly FieldInput['kind'][]
}

export type StarterTemplateAuditIssueCode =
  | 'INVALID_CONTRACT_SHAPE'
  | 'DUPLICATE_MODULE_KEY'
  | 'DUPLICATE_FIELD_KEY'
  | 'DUPLICATE_COLUMN_KEY'
  | 'EXCESSIVE_MODULES'
  | 'EXCESSIVE_FIELDS'
  | 'EXCESSIVE_COLUMNS'
  | 'FORBIDDEN_KEY_OR_PAYLOAD'
  | 'FORBIDDEN_UUID'
  | 'FORBIDDEN_EMAIL'
  | 'FORBIDDEN_PRIVATE_PATH'
  | 'FORBIDDEN_HISTORICAL_CODE'
  | 'FORBIDDEN_HISTORICAL_DATE'
  | 'INVALID_FIELD_DEFINITION'

export type StarterTemplateAuditIssue = {
  readonly code: StarterTemplateAuditIssueCode
  readonly path: string
  readonly message: string
}

export type StarterTemplateValidationResult =
  | { readonly ok: true; readonly template: StarterTemplate }
  | { readonly ok: false; readonly issues: readonly StarterTemplateAuditIssue[] }

export type StarterFieldDescriptor = {
  readonly moduleIndex: number
  readonly moduleKey: string
  readonly moduleLabel: string
  readonly moduleHidden: boolean
  readonly fieldIndex: number
  readonly globalOrder: number
  readonly key: string
  readonly hidden: boolean
  readonly compare: boolean
  readonly archivePrompt: boolean
  readonly hint?: string | undefined
  readonly definition: FieldDefinition
}

export type StarterBatchTemplateHint = {
  readonly templateId?: string | undefined
  readonly templateName: string
  readonly defaultRowKind: RowKind
  readonly suggestedCommonHeaders: readonly string[]
}

export type StarterG11FieldChoiceOption = {
  readonly value: string
  readonly label: string
}

export type StarterG11TableColumnBlueprint = {
  readonly columnKey: string
  readonly columnVersionId: string
  readonly version: number
  readonly label: string
  readonly kind: Exclude<FieldInput['kind'], 'table'>
  readonly unit?: string | undefined
  readonly options?: readonly StarterG11FieldChoiceOption[] | undefined
}

export type StarterG11FieldBlueprint = {
  readonly fieldKey: string
  readonly fieldVersionId: string
  readonly version: number
  readonly label: string
  readonly kind: FieldInput['kind']
  readonly unit?: string | undefined
  readonly meaning: string
  readonly subject: string
  readonly method: string
  readonly description?: string | undefined
  readonly archiveRecommended: boolean
  readonly showInComparison: boolean
  readonly hidden: boolean
  readonly options?: readonly StarterG11FieldChoiceOption[] | undefined
  readonly columns?: readonly StarterG11TableColumnBlueprint[] | undefined
}
