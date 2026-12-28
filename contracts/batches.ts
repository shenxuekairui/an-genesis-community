import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { isSampleCommand, sampleRef } from './samples.ts'
import { validReading } from './measurements.ts'
import { rowKind } from './table.ts'

// These are explicit column mappings for new objects. Never infer a sample,
// an execution or a measurement from a row number, filename or field label.
const closed = { additionalProperties: false }
const sample = T.Optional(sampleRef)
const draftReading = T.Object({
  label: T.String(), status: T.String(), timepoint: T.Optional(T.String()),
  raw: T.Optional(T.String()), unit: T.Optional(T.String()),
}, closed)
const changes = T.Union([
  T.Object({ body: T.String(), sample }, closed),
  T.Object({ label: T.String(), state: T.String() }, closed),
  T.Object({ reading: draftReading, sample }, closed),
])
const maxItems = 5000
const identity = { batchId: id, rowKind }
export const batchPreviewRequest = T.Object({
  ...identity,
  rows: T.Array(T.Object({ rowId: id, changes }, closed), { minItems: 1, maxItems }),
  selectedRowIds: T.Array(id, { maxItems }),
  // Initial group: ordered row identities only, including rows still under repair.
  // Later groups: refer to the immediately preceding acknowledged operation.
  sourceRowIds: T.Optional(T.Array(id, { minItems: 1, maxItems })),
  afterOperationId: T.Optional(id),
}, closed)
export type BatchPreviewRequest = Static<typeof batchPreviewRequest>

const count = T.Integer({ minimum: 0, maximum: maxItems })
const previewRow = T.Union([
  T.Object({ rowId: id, status: T.Union([T.Literal('ready'), T.Literal('skipped')]) }, closed),
  T.Object({ rowId: id, status: T.Literal('invalid'),
    error: T.Union([T.Literal('INVALID_INPUT'), T.Literal('SAMPLE_UNAVAILABLE')]) }, closed),
])
export const batchPreview = T.Object({
  ...identity, canCommit: T.Boolean(),
  rows: T.Array(previewRow, { minItems: 1, maxItems }),
  counts: T.Object({ addedRuns: count, addedSamples: count, addedReadings: count }, closed),
}, closed)
export type BatchPreview = Static<typeof batchPreview>

export function validBatchChange(kind: BatchPreviewRequest['rowKind'], value: BatchPreviewRequest['rows'][number]['changes']) {
  if (kind === 'sample') return isSampleCommand({ action: 'create', value })
  if (kind === 'reading') return 'reading' in value && validReading(value.reading)
  return 'body' in value && /[^\s\p{Cf}]/u.test(value.body) && !/[\0\p{Cs}]/u.test(value.body)
}

export function isBatchPreviewRequest(value: unknown): value is BatchPreviewRequest {
  if (!Check(batchPreviewRequest, value)) return false
  const ids = new Set(value.rows.map(row => row.rowId))
  const { sourceRowIds, afterOperationId } = value
  if (afterOperationId && (sourceRowIds || ids.has(afterOperationId) || value.batchId === afterOperationId)) return false
  if (sourceRowIds) {
    const source = new Set(sourceRowIds)
    if (source.has(value.batchId) || source.size !== sourceRowIds.length) return false
    let next = 0
    for (const rowId of sourceRowIds) {
      if (value.rows[next]?.rowId === rowId) next++
    }
    if (next !== value.rows.length) return false
  }
  const selected = value.selectedRowIds
  return !ids.has(value.batchId) && ids.size === value.rows.length &&
    new Set(selected).size === selected.length && selected.every(rowId => ids.has(rowId))
}

// Increment counts describe one atomic selection, never a partial write.
export function previewCounts(kind: BatchPreviewRequest['rowKind'], size: number, continuing = false) {
  return {
    addedRuns: kind === 'run' ? size : Number(kind === 'reading' && size > 0 && !continuing),
    addedSamples: kind === 'sample' ? size : 0,
    addedReadings: kind === 'reading' ? size : 0,
  }
}

export function isBatchPreview(value: unknown, request: BatchPreviewRequest): value is BatchPreview {
  if (!isBatchPreviewRequest(request) || !Check(batchPreview, value) ||
    value.batchId !== request.batchId || value.rowKind !== request.rowKind ||
    value.rows.length !== request.rows.length) return false
  const selected = new Set(request.selectedRowIds)
  let count = 0
  for (const [index, row] of value.rows.entries()) {
    const original = request.rows[index]!
    if (row.rowId !== original.rowId) return false
    if (!validBatchChange(request.rowKind, original.changes)) {
      if (row.status !== 'invalid' || row.error !== 'INVALID_INPUT') return false
      continue
    }
    if (row.status === 'invalid') {
      if (row.error !== 'SAMPLE_UNAVAILABLE' || !('sample' in original.changes && original.changes.sample)) return false
      continue
    }
    if ((row.status === 'ready') !== selected.has(row.rowId)) return false
    if (row.status === 'ready') count++
  }
  const allowed = count > 0 && count === selected.size
  const expected = previewCounts(value.rowKind, allowed ? count : 0, !!request.afterOperationId)
  return allowed === value.canCommit && expected.addedRuns === value.counts.addedRuns &&
    expected.addedSamples === value.counts.addedSamples && expected.addedReadings === value.counts.addedReadings
}

export const newBatchWrite = T.Object({
  request: batchPreviewRequest,
  execution: T.Optional(T.Object({
    confirmedRowIds: T.Array(id, { minItems: 1, maxItems }),
    state: T.Union([T.Literal('running'), T.Literal('ended')]),
    body: T.Optional(T.String()),
  }, closed)),
}, closed)
export type NewBatchWrite = Static<typeof newBatchWrite>

export function isNewBatchWrite(input: unknown): input is NewBatchWrite {
  if (!Check(newBatchWrite, input) || !isBatchPreviewRequest(input.request)) return false
  const { execution, request: { rowKind, selectedRowIds } } = input
  if (!selectedRowIds.length) return false
  if (rowKind === 'sample') return !execution
  if (!execution) return false
  const ids = new Set(execution.confirmedRowIds)
  if (ids.size !== selectedRowIds.length || ids.size !== execution.confirmedRowIds.length ||
      selectedRowIds.some(rowId => !ids.has(rowId))) return false
  return rowKind === 'run' ? execution.body === undefined :
    typeof execution.body === 'string' && validBatchChange('run', { body: execution.body })
}

// A receipt describes the committed subset in source order, regardless of checkbox order.
export const batchReceipt = T.Object({
  ...identity,
  counts: batchPreview.properties.counts,
  rows: T.Array(T.Object({ rowId: id, targetId: id }, closed), { minItems: 1, maxItems }),
}, closed)
export type BatchReceipt = Static<typeof batchReceipt>

export function isBatchReceipt(value: unknown, input: NewBatchWrite): value is BatchReceipt {
  if (!isNewBatchWrite(input) || !Check(batchReceipt, value)) return false
  const { batchId, rowKind, selectedRowIds, rows } = input.request
  if (value.batchId !== batchId || value.rowKind !== rowKind || value.rows.length !== selectedRowIds.length) return false
  const selected = new Set(selectedRowIds)
  const targets = new Set(value.rows.map(row => row.targetId))
  const expected = previewCounts(rowKind, selected.size, !!input.request.afterOperationId)
  return targets.size === selected.size && value.counts.addedRuns === expected.addedRuns &&
    value.counts.addedSamples === expected.addedSamples && value.counts.addedReadings === expected.addedReadings &&
    rows.filter(row => selected.has(row.rowId)).every((row, i) =>
      value.rows[i]!.rowId === row.rowId && validBatchChange(rowKind, row.changes))
}
