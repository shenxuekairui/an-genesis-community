import type { PoolClient } from 'pg'
import type { BatchPreviewRequest, NewBatchWrite } from '../../../contracts/batches.ts'
import { invalid, stale } from '../records/store.ts'
import { auditBatch, inSourceOrder, storedGroups } from './audit.ts'
import type { BatchHistory } from './history.ts'

export type BatchAttempt = { operation: string, execution: NewBatchWrite['execution'] }

// K7 compares the original immutable revision even after edits. A new reading
// instead needs that exact revision to still be the visible, unbound head.
async function requireCurrentRun(db: PoolClient, run: NonNullable<BatchHistory['readingRun']>,
  execution: NonNullable<NewBatchWrite['execution']>) {
  const current = await db.query(`SELECT FROM records r
    JOIN revisions v ON (v.space_id,v.record_id,v.version)=(r.space_id,r.id,r.version)
    JOIN runs x ON (x.space_id,x.record_id)=(r.space_id,r.id)
    WHERE r.space_id=current_space() AND r.id=$1 AND v.id=$2 AND x.id=$3 AND r.version=1
      AND x.execution=$4 AND v.field_bindings IS NULL AND v.snapshot=r.snapshot
      AND NOT is_trashed('record',r.id)`, [run.recordId, run.revisionId, run.runId, execution.state])
  if (!current.rowCount) throw stale()
}

// Called inside the account lock for both preview and commit. The prior
// operation UUID alone grants nothing without its local, verified receipt.
export async function nextGroup(db: PoolClient, request: BatchPreviewRequest, attempt?: BatchAttempt) {
  const { batchId, rowKind, rows, sourceRowIds, afterOperationId } = request
  if (attempt && (attempt.operation === batchId || rows.some(row => row.rowId === attempt.operation) ||
      sourceRowIds?.includes(attempt.operation))) throw invalid()

  const { rows: [tail] } = await db.query<{ operation_id: string, row_kind: string, ordinal: number }>(`
    SELECT operation_id,row_kind,ordinal FROM batch_groups
    WHERE space_id=current_space() AND batch_id=$1 ORDER BY ordinal DESC LIMIT 1`, [batchId])
  if (!afterOperationId) {
    if (tail) throw stale()
    if (sourceRowIds && !inSourceOrder(new Map(sourceRowIds.map((id, i) => [id, i])), rows)) throw invalid()
    return { ordinal: 1, readingRun: undefined }
  }
  if (!tail || tail.operation_id !== afterOperationId || tail.row_kind !== rowKind) throw stale()

  const groups = await storedGroups(db, batchId)
  let audit: ReturnType<typeof auditBatch>
  try {
    audit = auditBatch(groups)
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_BATCH_LEDGER') throw stale()
    throw error
  }
  const { order, history, execution } = audit
  if (history.groups.at(-1)?.undoOperationId || !order || history.groups.length !== tail.ordinal || !inSourceOrder(order, rows) ||
      (attempt && order.has(attempt.operation))) throw stale()
  if (rowKind === 'reading') {
    if (!history.readingRun || !execution) throw stale()
    if (attempt && (attempt.execution?.state !== execution.state || attempt.execution?.body !== execution.body)) {
      throw stale()
    }
    await requireCurrentRun(db, history.readingRun, execution)
  }
  return { ordinal: tail.ordinal + 1, readingRun: history.readingRun }
}
