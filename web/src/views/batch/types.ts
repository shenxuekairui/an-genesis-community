import type {
  CellCoordinate,
  CellEditAction,
  ParsedTable,
  RowIntentCounts,
  RowKind,
  TableFormat,
} from '../../../../modules/ingest/index.ts'

export type BatchTemplateHint = {
  readonly templateId?: string | undefined
  readonly templateName: string
  readonly defaultRowKind: RowKind
  readonly suggestedCommonHeaders?: readonly string[] | undefined
}

export type BatchCommitCellPayload = {
  readonly row: number
  readonly column: number
  readonly header: string
  readonly action: CellEditAction
  readonly value: string | null
  readonly isException: boolean
  readonly raw: string
  readonly text: string
}

export type BatchCommitRowPayload = {
  readonly rowNumber: number
  readonly cells: readonly BatchCommitCellPayload[]
}

export type BatchCommitPayload = {
  readonly batchId: string
  readonly clientOperationId: string
  readonly rowKind: RowKind
  readonly selectedRowNumbers: readonly number[]
  readonly rows: readonly BatchCommitRowPayload[]
  readonly expectedCounts: RowIntentCounts
  readonly explicitClears: readonly CellCoordinate[]
  readonly confirmExecutionRowNumbers?: readonly number[]
}

export type BatchCommitReceipt = {
  readonly batchCommitId: string
  readonly revisionId: string
  readonly batchId: string
  readonly clientOperationId: string
  readonly rowKind: RowKind
  readonly committedRowNumbers: readonly number[]
  readonly skippedInvalidRowNumbers?: readonly number[] | undefined
  readonly skippedInvalidCount?: number | undefined
  readonly expectedCounts: RowIntentCounts
  readonly committedAt?: string | undefined
}

export type BatchUndoPayload = {
  readonly batchCommitId: string
  readonly revisionId: string
  readonly batchId: string
  readonly clientOperationId: string
  readonly reason: string
}

export type BatchDraftSnapshot = {
  readonly rawText: string
  readonly format: TableFormat
  readonly rowKind: RowKind
  readonly parsed: ParsedTable
  readonly validInputMatch: boolean
  readonly selectedRowNumbers: readonly number[]
  readonly committedRowNumbers: readonly number[]
}

export type BatchErrorPresentation = {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
}

export type BatchViewProps = {
  readonly contextKey?: string | number | null | undefined
  readonly initialText?: string | undefined
  readonly initialFormat?: TableFormat | undefined
  readonly initialRowKind?: RowKind | undefined
  readonly commonHeaders?: readonly string[] | undefined
  readonly templateHint?: BatchTemplateHint | undefined
  readonly readOnly?: boolean | undefined
  readonly offline?: boolean | undefined
  readonly plannedToExecutionMode?: boolean | undefined
  readonly readingContinuation?: boolean | undefined
  readonly onCommitBatch?:
    | ((payload: BatchCommitPayload) => Promise<BatchCommitReceipt> | BatchCommitReceipt)
    | undefined
  readonly onUndoBatch?: ((payload: BatchUndoPayload) => Promise<void> | void) | undefined
  readonly onDraftChange?: ((snapshot: BatchDraftSnapshot) => void) | undefined
}
