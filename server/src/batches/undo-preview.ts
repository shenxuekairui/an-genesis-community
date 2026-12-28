import type { PoolClient } from 'pg'
import { undoCounts, type UndoImpact, type UndoSelection } from '../../../contracts/batch-undo.ts'
import { markUndo } from './compensations.ts'
import type { UndoBatch, UndoneBatch } from '../../../contracts/batch-undo.ts'
import { stale, invalid, type Context } from '../records/store.ts'
import { auditBatch, storedGroups } from './audit.ts'
import { undoDependencies } from './undo-dependencies.ts'

// Run inside the same scoped account lock as submission. A restored group is
// historical evidence only. It cannot stand in for a local operation receipt.
export async function previewUndo(db: PoolClient, { batchId, operationId }: UndoSelection, key?: string): Promise<UndoImpact> {
  const groups = await storedGroups(db, batchId)
  const tail = groups.findLast(g => !g.undoOperationId)
  if (!tail?.local || tail.operationId !== operationId) throw stale()
  try {
    const { order } = auditBatch(groups)
    if (key && (order?.has(key) || groups.some(group => group.rows.some(row => row.rowId === key)))) throw invalid()
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_BATCH_LEDGER') throw stale()
    throw error
  }
  const { ordinal, rowKind } = tail
  const rows = tail.rows.map(({ rowId, targetId }) => ({ rowId, targetId }))
  const blockers = await undoDependencies(db, batchId, ordinal)
  return { batchId, operationId, ordinal, rowKind, rows, counts: undoCounts(rowKind, rows.length, ordinal), blockers }
}

// The new operation ID is separate from the submitted operation. The outer
// command records this result and the marker in the same account transaction.
export async function undoGroup(ctx: Context, input: UndoBatch): Promise<UndoneBatch> {
  const { db, operation } = ctx
  if (input.confirmed !== true || operation === input.batchId || operation === input.operationId) throw invalid()
  const impact = await previewUndo(db, input, operation)
  if (impact.blockers.length) throw stale()
  const prior = await db.query(`SELECT FROM batch_groups WHERE space_id=current_space() AND operation_id=$1
    UNION ALL SELECT FROM batch_rows WHERE space_id=current_space() AND child_operation_id=$1
    UNION ALL SELECT FROM batch_compensations WHERE space_id=current_space() AND operation_id=$1`, [operation])
  if (prior.rowCount) throw stale()
  await markUndo(db, impact.batchId, impact.ordinal, operation)
  return { ...impact, undoOperationId: operation }
}
