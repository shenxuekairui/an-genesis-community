export {
  isStarterTemplate,
  starterTemplate,
  type StarterTemplate,
} from '../../contracts/record-template.ts'
export {
  isFieldDefinition,
  type FieldDefinition,
  type FieldInput,
} from '../../contracts/field-definition.ts'
export {
  rowKind,
  type RowKind,
} from '../../contracts/table.ts'
export {
  isWriteTemplate,
  type TemplatePin,
  type TemplateVersion,
  type WriteTemplate,
} from '../../contracts/template-version.ts'

export {
  BUILT_IN_STARTER_TEMPLATE_KEYS,
  type StarterBatchTemplateHint,
  type StarterFieldDescriptor,
  type StarterG11FieldBlueprint,
  type StarterG11FieldChoiceOption,
  type StarterG11TableColumnBlueprint,
  type StarterTemplateAuditIssue,
  type StarterTemplateAuditIssueCode,
  type StarterTemplateCatalogEntry,
  type StarterTemplateCategory,
  type StarterTemplateKey,
  type StarterTemplateValidationResult,
} from './types.ts'

export {
  createBlankStarterTemplate,
  createComputationalNoSampleStarterTemplate,
  createFieldObservationStarterTemplate,
  createGeneralExperimentStarterTemplate,
  createMeasurementReadingStarterTemplate,
  createSamplePreparationStarterTemplate,
  getBuiltInStarterTemplate,
  listBuiltInStarterCatalog,
  listBuiltInStarterKeys,
  listBuiltInStarterTemplates,
} from './catalog.ts'

export {
  auditStarterTemplateHygiene,
  buildCreateTemplateCommand,
  buildG11FieldDraftBlueprints,
  cloneStarterTemplate,
  extractStarterFieldDescriptors,
  toBatchTemplateHint,
  validateStarterTemplate,
} from './validate.ts'
