export {
  matchesTableInput,
  parsedTable,
  rowKind,
  tableFormat,
} from '../../contracts/table.ts'
export type {
  ParseTable,
  ParsedTable,
  RowKind,
  TableCell,
  TableFormat,
  TableIssue,
} from '../../contracts/table.ts'

export {
  DEFAULT_TABLE_PARSE_LIMITS,
  measureUtf8Bytes,
  resolveParseLimits,
} from './limits.ts'
export type { TableParseLimits } from './limits.ts'

export {
  createTableIssue,
  detectForbiddenTextReason,
  formatColumnCountMessage,
  formatDuplicateHeaderMessage,
  formatEmptyMessage,
  formatFormulaLikeMessage,
  formatInvalidQuoteMessage,
  formatInvalidSeparatorMessage,
  formatInvalidTextMessage,
  formatLimitMessage,
  formatMissingHeaderMessage,
  isFormulaLikeText,
  isLegalNegativeNumericText,
  normalizeHeaderKey,
} from './diagnostics.ts'
export type { ForbiddenTextReason, LimitKind } from './diagnostics.ts'

export { parseTable, parseTableWithOptions } from './parser.ts'
export type { ParseTableOptions } from './parser.ts'

export {
  cellCoordKey,
  classifyCellEdit,
  planRowIntentImport,
  previewCommonValueBatch,
} from './row-intent.ts'
export type {
  CellCoordinate,
  CellEditAction,
  CellEditOperation,
  CommonBatchInputRow,
  CommonBatchPreview,
  CommonBatchPreviewOptions,
  CommonBatchPreviewRow,
  PlannedImportRow,
  RowIntentCounts,
  RowIntentImportPlan,
  RowIntentPlanOptions,
} from './row-intent.ts'
