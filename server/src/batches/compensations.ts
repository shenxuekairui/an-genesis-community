import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import { undoCounts } from '../../../contracts/batch-undo.ts'
import type { BatchHistory } from './history.ts'
import { corrupt, type StoredGroup } from './receipts.ts'
import { prepareUndoDependencies } from './undo-dependencies.ts'

const route = 'POST /api/v1/batches/undo'

// The operation receipt is local. K7 restores only the marker and private ID.
export async function markUndo(db: PoolClient, batchId: string, ordinal: number, operation: string) {
  await db.query(`INSERT INTO batch_compensations(space_id,batch_id,ordinal,operation_id)
    VALUES(current_space(),$1,$2,$3)`, [batchId, ordinal, operation])
}

export async function loadUndos(db: PoolClient, groups: StoredGroup[], batchId?: string) {
  // 024/025 historical export remains available during an upgrade.
  if (!(await db.query("SELECT to_regclass('batch_compensations') IS NOT NULL AS installed")).rows[0].installed) return
  if (!batchId) {
    const orphan = await db.query(`SELECT FROM operations o LEFT JOIN batch_compensations c USING(space_id,operation_id)
      WHERE o.space_id=current_space() AND o.route=$1 AND c.ordinal IS NULL LIMIT 1`, [route])
    if (orphan.rowCount) corrupt()
  }
  const result = await db.query(`SELECT c.batch_id,c.ordinal,c.operation_id,o.route,o.payload,o.result
    FROM batch_compensations c LEFT JOIN operations o USING(space_id,operation_id)
    WHERE c.space_id=current_space() ${batchId ? 'AND c.batch_id=$1' : ''}`, batchId ? [batchId] : [])
  if (!result.rowCount) return
  const index = new Map(groups.map(g => [g.batchId + '/' + g.ordinal, g]))
  for (const item of result.rows) {
    const group = index.get(item.batch_id + '/' + item.ordinal)
    if (!group) corrupt()
    const { batchId, ordinal, rowKind, operationId } = group
    const undoOperationId: string = item.operation_id
    if (group.local) {
      const rows = group.rows.map(({ rowId, targetId }) => ({ rowId, targetId }))
      const counts = undoCounts(rowKind, rows.length, ordinal)
      if (item.route !== route || !same(item.payload, { batchId, operationId, confirmed: true }) ||
          !same(item.result, { batchId, operationId, ordinal, rowKind, rows, counts, blockers: [], undoOperationId })) corrupt()
    } else if (item.route !== null) corrupt()
    group.undoOperationId = undoOperationId
  }
}

export async function checkUndos(db: PoolClient, batches: readonly BatchHistory[], signal: AbortSignal) {
  let check: Awaited<ReturnType<typeof prepareUndoDependencies>> | undefined
  for (const batch of batches) {
    for (const [i, group] of batch.groups.entries()) {
      if (!group.undoOperationId) continue
      signal.throwIfAborted()
      check ??= await prepareUndoDependencies(db)
      signal.throwIfAborted()
      if ((await check(batch.batchId, i + 1, true)).length) corrupt()
    }
  }
}
