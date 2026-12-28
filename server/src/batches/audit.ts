import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import type { BatchPreviewRequest, NewBatchWrite } from '../../../contracts/batches.ts'
import { useProjection } from '../lineage/run-samples.ts'
import type { BatchHistory } from './history.ts'
import { loadUndos, checkUndos } from './compensations.ts'
import { checkReceipt, corrupt, type StoredGroup } from './receipts.ts'

// Only the full backup scans the space. Continuations verify the same facts
// for one batch, with the account lock still held by the route.
export async function storedGroups(db: PoolClient, batchId?: string) {
  const { rows } = await db.query<StoredGroup>(`SELECT g.batch_id AS "batchId", g.row_kind AS "rowKind",
      g.ordinal, g.operation_id AS "operationId", g.row_count AS "rowCount",
      CASE WHEN g.row_kind='reading' THEN jsonb_build_object('recordId',g.reading_record_id,
        'revisionId',g.reading_revision_id,'runId',g.reading_run_id,'version',g.reading_version) END AS "readingRun",
      o.route,o.payload,o.result, detail.*,
      CASE WHEN g.row_kind='reading' THEN jsonb_build_object('route',ao.route,'payload',ao.payload,
        'result',ao.result,'snapshot',anchor.snapshot) END AS anchor
    FROM batch_groups g LEFT JOIN operations o USING(space_id,operation_id)
    LEFT JOIN revisions anchor ON (anchor.space_id,anchor.id)=(g.space_id,g.reading_revision_id)
    LEFT JOIN operations ao ON (ao.space_id,ao.operation_id)=(anchor.space_id,anchor.operation_id)
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('rowId',b.row_id,
          'targetId',coalesce(b.run_id,b.sample_id,b.measurement_id),'childOperationId',b.child_operation_id,
          'useEventId',b.use_event_id)) ORDER BY b.position) AS rows,
        bool_or(a.account_id IS NOT NULL) AS local,
        bool_or((a.account_id IS NOT NULL)<>(c.operation_id IS NOT NULL)
          OR (a.account_id IS NULL AND uo.operation_id IS NOT NULL)
          OR r.field_bindings IS NOT NULL OR anchor.field_bindings IS NOT NULL
          OR (b.row_kind='reading' AND a.id IS DISTINCT FROM anchor.author_id)) AS mixed,
        jsonb_agg(jsonb_build_object('route',c.route,'payload',c.payload,'result',c.result,
          'snapshot',coalesce(r.snapshot,s.snapshot,m.snapshot),'usage',CASE WHEN u.event_id IS NOT NULL
            THEN jsonb_build_object('route',uo.route,'payload',uo.payload,'result',uo.result,
              'snapshot',${useProjection}) END) ORDER BY b.position)
          FILTER (WHERE a.account_id IS NOT NULL) AS facts
      FROM batch_rows b
      LEFT JOIN operations c ON (c.space_id,c.operation_id)=(b.space_id,b.child_operation_id)
      LEFT JOIN revisions r ON b.row_kind='run' AND (r.space_id,r.operation_id)=(b.space_id,b.child_operation_id)
      LEFT JOIN sample_events s ON b.row_kind='sample' AND (s.space_id,s.operation_id)=(b.space_id,b.child_operation_id)
      LEFT JOIN measurements m ON b.row_kind='reading' AND (m.space_id,m.operation_id)=(b.space_id,b.child_operation_id)
      LEFT JOIN run_samples u ON (u.space_id,u.event_id)=(b.space_id,b.use_event_id)
      LEFT JOIN operations uo ON (uo.space_id,uo.operation_id)=(u.space_id,u.operation_id)
      JOIN space_authors a ON (a.space_id,a.id)=(b.space_id,coalesce(r.author_id,s.author_id,m.author_id))
      WHERE (b.space_id,b.batch_id,b.ordinal)=(g.space_id,g.batch_id,g.ordinal)
    ) detail WHERE g.space_id=current_space()
      ${batchId === undefined ? '' : 'AND g.batch_id=$1'} ORDER BY g.batch_id,g.ordinal`,
  batchId === undefined ? [] : [batchId])
  await loadUndos(db, rows, batchId)
  return rows
}

// A negative position marks a consumed ID. Keep it reserved against reuse
// as an operation ID. Checkbox order is independent of source order.
export function inSourceOrder(order: Map<string, number>, rows: BatchPreviewRequest['rows']) {
  let last = -1
  for (const { rowId } of rows) {
    const position = order.get(rowId)
    if (position === undefined || position <= last) return false
    last = position
  }
  return true
}

export function auditBatch(items: StoredGroup[], signal?: AbortSignal) {
  const first = items[0]
  if (!first) corrupt()
  const { batchId, rowKind, readingRun } = first
  const history: BatchHistory = { batchId, rowKind, ...(readingRun ? { readingRun } : {}), groups: [] }
  let order: Map<string, number> | undefined
  let execution: NewBatchWrite['execution']
  for (const item of items) {
    signal?.throwIfAborted()
    const { operationId, rowCount, rows, ordinal } = item
    if (batchId !== item.batchId || rowKind !== item.rowKind || ordinal !== history.groups.length + 1 ||
        !same(item.readingRun, readingRun) || item.local !== first.local || !Array.isArray(rows)) corrupt()
    const written = checkReceipt(item)
    if (written) {
      const { request } = written
      if (ordinal === 1) {
        execution = written.execution
        if (request.sourceRowIds) order = new Map(request.sourceRowIds.map((id, i) => [id, i]))
      } else if (!order || request.sourceRowIds) corrupt()
      if (request.afterOperationId !== history.groups.at(-1)?.operationId ||
          request.rows.some(row => row.rowId === operationId) ||
          (order && (order.has(operationId) || !inSourceOrder(order, request.rows)))) corrupt()
      for (const { rowId } of rows) order?.set(rowId, -1)
    }
    const { undoOperationId } = item
    if (!undoOperationId && history.groups.at(-1)?.undoOperationId) corrupt()
    if (undoOperationId && order?.has(undoOperationId)) corrupt()
    history.groups.push({ operationId, rowCount, rows, ...(undoOperationId ? { undoOperationId } : {}) })
  }
  return { history, order, execution }
}

export async function readBackupBatches(db: PoolClient, signal: AbortSignal): Promise<BatchHistory[]> {
  const orphan = await db.query(`SELECT FROM operations o LEFT JOIN batch_groups g USING(space_id,operation_id)
    WHERE o.space_id=current_space() AND o.route=$1 AND g.batch_id IS NULL LIMIT 1`, ['POST /api/v1/batches'])
  if (orphan.rowCount) corrupt()
  const rows = await storedGroups(db)
  const batches: BatchHistory[] = []
  for (let start = 0; start < rows.length;) {
    let end = start + 1
    while (end < rows.length && rows[end]!.batchId === rows[start]!.batchId) end++
    // Never export the manifest, previous operation pointer or execution consent.
    batches.push(auditBatch(rows.slice(start, end), signal).history)
    start = end
  }
  await checkUndos(db, batches, signal)
  return batches
}
