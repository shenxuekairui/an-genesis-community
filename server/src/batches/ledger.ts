import type { PoolClient } from 'pg'
import { invalid, stale, type Context } from '../records/store.ts'
import { isNewBatchWrite, materializeBatch, type NewBatchWrite } from './apply.ts'
import type { BatchGroup, BatchHistory } from './history.ts'
import { markUndo } from './compensations.ts'
import { corrupt } from './receipts.ts'

export { readBackupBatches } from './audit.ts'

type Header = Omit<BatchHistory, 'groups'>

async function insertGroup(db: PoolClient, header: Header, ordinal: number, group: BatchGroup) {
  const { batchId, rowKind, readingRun: run } = header
  await db.query(`INSERT INTO batch_groups(space_id,batch_id,row_kind,ordinal,operation_id,row_count,
    reading_record_id,reading_revision_id,reading_run_id,reading_version)
    VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7,$8,$9)`, [batchId, rowKind, ordinal, group.operationId,
    group.rowCount, run?.recordId, run?.revisionId, run?.runId, run?.version])
  const result = await db.query(`INSERT INTO batch_rows(space_id,batch_id,ordinal,row_kind,group_size,position,
      row_id,child_operation_id,run_id,sample_id,measurement_id,use_event_id)
    SELECT current_space(),$1,$2,$3,$4,n,(item->>'rowId')::uuid,(item->>'childOperationId')::uuid,
      CASE WHEN $3='run' THEN (item->>'targetId')::uuid END,
      CASE WHEN $3='sample' THEN (item->>'targetId')::uuid END,
      CASE WHEN $3='reading' THEN (item->>'targetId')::uuid END,(item->>'useEventId')::uuid
    FROM jsonb_array_elements($5) WITH ORDINALITY AS entries(item,n) ORDER BY n`,
  [batchId, ordinal, rowKind, group.rowCount, JSON.stringify(group.rows)])
  if (result.rowCount !== group.rowCount) corrupt()
}

// Called inside the authenticated account lock and outer command. A new
// operation key cannot repeat a batch or silently attach to a previous run.
export async function saveBatchGroup(ctx: Context, input: NewBatchWrite) {
  const copy = structuredClone(input)
  if (!isNewBatchWrite(copy)) throw invalid()
  const { batchId, rowKind } = copy.request
  // Restored parents and children have private operation IDs but no operations rows.
  const prior = await ctx.db.query(`SELECT 1 FROM batch_groups WHERE space_id=current_space() AND operation_id=$1
    UNION ALL SELECT 1 FROM batch_rows WHERE space_id=current_space() AND child_operation_id=$1`, [ctx.operation])
  if (prior.rowCount) throw stale()
  if ((await ctx.db.query("SELECT to_regclass('batch_compensations') AS installed")).rows[0].installed &&
      (await ctx.db.query('SELECT FROM batch_compensations WHERE space_id=current_space() AND operation_id=$1',
        [ctx.operation])).rowCount) throw stale()
  const { result, group, sharedRun, ordinal } = await materializeBatch(ctx, copy)
  await insertGroup(ctx.db, { batchId, rowKind, ...(sharedRun ? { readingRun: sharedRun } : {}) }, ordinal, group)
  return result
}

export async function publishBatches(db: PoolClient, batches: readonly BatchHistory[], signal: AbortSignal) {
  for (const batch of batches) {
    for (const [i, group] of batch.groups.entries()) {
      signal.throwIfAborted()
      await insertGroup(db, batch, i + 1, group)
      if (group.undoOperationId) await markUndo(db, batch.batchId, i + 1, group.undoOperationId)
    }
  }
}
