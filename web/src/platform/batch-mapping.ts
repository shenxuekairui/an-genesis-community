import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { isBatchPreviewRequest, type BatchPreviewRequest } from '../../../contracts/batches.ts'
import { id } from '../../../contracts/identity.ts'
import { DEFAULT_TABLE_PARSE_LIMITS, normalizeHeaderKey } from '../../../modules/ingest/index.ts'
import type { BatchCommitPayload } from '../views/batch/types.ts'
import type { BatchIdentityTicket } from './batch-identity.ts'

const closed = { additionalProperties: false }
const header = T.String({ minLength: 1 })
const optional = T.Optional(header)
const mappingSchema = T.Union([
  T.Object({ rowKind: T.Literal('run'), body: header }, closed),
  T.Object({ rowKind: T.Literal('sample'), label: header, state: header }, closed),
  T.Object({
    rowKind: T.Literal('reading'), label: header, status: header,
    raw: optional, unit: optional, timepoint: optional,
  }, closed),
])

// Values are exact G11 header keys chosen by the user, never constants or selectors.
export type BatchMapping = Readonly<Static<typeof mappingSchema>>

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('INVALID_BATCH_MAPPING')
}

function dataField(value: object, key: PropertyKey) {
  const field = Object.getOwnPropertyDescriptor(value, key)
  return field?.enumerable && 'value' in field
}

function record(value: object, fields?: readonly string[]) {
  requireValid(value && typeof value === 'object')
  const proto = Object.getPrototypeOf(value)
  requireValid(proto === Object.prototype || proto === null)
  const keys = Reflect.ownKeys(value)
  requireValid(!fields || keys.length === fields.length)
  for (const key of keys) {
    requireValid(typeof key === 'string' && (!fields || fields.includes(key)) && dataField(value, key))
  }
}

function list(value: readonly unknown[], size: number) {
  requireValid(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype &&
    value.length === size && Reflect.ownKeys(value).length === size + 1)
  for (let i = 0; i < size; i++) requireValid(dataField(value, i))
}

function bindColumns(mapping: BatchMapping) {
  record(mapping)
  requireValid(Check(mappingSchema, mapping))
  const byHeader = new Map<string, string>()
  for (const [field, name] of Object.entries(mapping)) {
    if (field === 'rowKind') continue
    requireValid(typeof name === 'string' && normalizeHeaderKey(name) === name && !byHeader.has(name))
    byHeader.set(name, field)
  }
  return byHeader
}

/**
 * First creation only. The owner checks that the draft has no committed rows
 * and passes the same private payload it just gave to identity.prepare().
 * The ticket carries neither draft contents nor commit history.
 */
export function mapBatchPreview(
  payload: BatchCommitPayload, ticket: BatchIdentityTicket, mapping: BatchMapping,
): BatchPreviewRequest {
  const columns = bindColumns(mapping)
  // The preview format cannot represent execution confirmations or reading continuations.
  record(payload, [
    'batchId', 'clientOperationId', 'rowKind', 'rows', 'selectedRowNumbers', 'explicitClears', 'expectedCounts',
  ])
  record(ticket, [
    'localBatchId', 'localOperationId', 'batchId', 'clientOperationId', 'rowKind', 'rows', 'selectedRowIds',
  ])
  requireValid(payload.rowKind === mapping.rowKind && ticket.rowKind === payload.rowKind &&
    typeof payload.batchId === 'string' && payload.batchId.startsWith('batch-') &&
    typeof payload.clientOperationId === 'string' && payload.clientOperationId.startsWith('op-') &&
    payload.batchId === ticket.localBatchId && payload.clientOperationId === ticket.localOperationId &&
    Check(id, ticket.clientOperationId) && ticket.clientOperationId !== ticket.batchId)
  list(payload.explicitClears, 0)
  record(payload.expectedCounts, [
    'totalDataRows', 'validRows', 'invalidRows', 'selectedValidRows', 'skippedInvalidRows',
    'addedRuns', 'addedSamples', 'addedReadings',
  ])
  const { selectedValidRows: size, totalDataRows, validRows, invalidRows } = payload.expectedCounts
  requireValid([size, totalDataRows, validRows, invalidRows].every(Number.isSafeInteger) &&
    size > 0 && size <= validRows && invalidRows >= 0 && validRows + invalidRows === totalDataRows &&
    totalDataRows <= DEFAULT_TABLE_PARSE_LIMITS.maxRows)
  list(payload.rows, size)
  list(payload.selectedRowNumbers, size)
  list(ticket.rows, size)
  list(ticket.selectedRowIds, size)

  const headers: string[] = []
  const rows = []
  let previous = 1
  for (let i = 0; i < size; i++) {
    const row = payload.rows[i]!
    const bound = ticket.rows[i]!
    record(row, ['rowNumber', 'cells'])
    record(bound, ['rowNumber', 'rowId'])
    requireValid(Number.isSafeInteger(row.rowNumber) && row.rowNumber > previous &&
      row.rowNumber <= totalDataRows + 1 && row.rowNumber === payload.selectedRowNumbers[i] &&
      bound.rowNumber === row.rowNumber && bound.rowId === ticket.selectedRowIds[i] &&
      bound.rowId !== ticket.clientOperationId)
    previous = row.rowNumber

    list(row.cells, columns.size)
    const values: Record<string, string> = {}
    for (const [j, cell] of row.cells.entries()) {
      record(cell, ['row', 'column', 'header', 'action', 'value', 'text', 'raw', 'isException'])
      const field = columns.get(cell.header)
      requireValid(field && cell.row === row.rowNumber && cell.column === j + 1)
      if (i === 0) {
        requireValid(!headers.includes(cell.header))
        headers.push(cell.header)
      } else requireValid(headers[j] === cell.header)

      // G11 already applied per-row exceptions and decoded CSV quoting. Keep
      // each original string, including zeroes, signs and invalid measurements.
      requireValid(typeof cell.text === 'string' && typeof cell.raw === 'string' && typeof cell.isException === 'boolean')
      if (cell.action === 'keep') {
        requireValid(cell.value === null && cell.text.trim() === '')
        if (field === 'raw' || field === 'unit' || field === 'timepoint') continue
      } else {
        requireValid(cell.action === 'set' && cell.value === cell.text && cell.text.trim() !== '')
      }
      values[field] = cell.text
    }
    rows.push({ rowId: bound.rowId, changes: mapping.rowKind === 'reading' ? { reading: values } : values })
  }

  const request: unknown = {
    batchId: ticket.batchId, rowKind: ticket.rowKind, rows, selectedRowIds: [...ticket.selectedRowIds],
  }
  requireValid(isBatchPreviewRequest(request))
  return request
}
