import { Type as T, type Static } from '@sinclair/typebox'
import { Check, Equal } from '@sinclair/typebox/value'
import { batchReceipt, previewCounts, type BatchReceipt } from './batches.ts'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
export const undoSelection = T.Object({ batchId: id, operationId: id }, closed)
export type UndoSelection = Static<typeof undoSelection>
const count = T.Integer({ minimum: 0, maximum: 5000 })
const blocker = T.Union([T.Literal('recordChanged'), T.Literal('sampleChanged'), T.Literal('referenced')])
export const undoImpact = T.Object({
  ...undoSelection.properties,
  ordinal: T.Integer({ minimum: 1, maximum: 5000 }),
  rowKind: batchReceipt.properties.rowKind, rows: batchReceipt.properties.rows,
  counts: T.Object({ runs: count, samples: count, readings: count }, closed),
  blockers: T.Array(blocker, { uniqueItems: true, maxItems: 3 }),
}, closed)
export type UndoImpact = Static<typeof undoImpact>

export function undoCounts(kind: BatchReceipt['rowKind'], size: number, ordinal: number) {
  const { addedRuns, addedSamples, addedReadings } = previewCounts(kind, size, ordinal > 1)
  return { runs: addedRuns, samples: addedSamples, readings: addedReadings }
}

// Match the exact operation and ordered row-to-target mapping from the visible receipt.
// A later submission can have the same size and row kind under the same batch ID.
export function matchesImpact(value: unknown, receipt: BatchReceipt, operationId: string, ordinal: number):
  value is UndoImpact {
  if (!Check(undoImpact, value) || value.operationId !== operationId || value.ordinal !== ordinal ||
      value.batchId !== receipt.batchId || value.rowKind !== receipt.rowKind || !Equal(value.rows, receipt.rows)) return false
  return Equal(receipt.counts, previewCounts(value.rowKind, value.rows.length, ordinal > 1)) &&
    Equal(value.counts, undoCounts(value.rowKind, value.rows.length, ordinal))
}

export const undoBatch = T.Object({ ...undoSelection.properties, confirmed: T.Literal(true) }, closed)
export type UndoBatch = Static<typeof undoBatch>
export const undoneBatch = T.Object({ ...undoImpact.properties, undoOperationId: id }, closed)
export type UndoneBatch = Static<typeof undoneBatch>
