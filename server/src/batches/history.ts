import { isDeepStrictEqual as same } from 'node:util'
import { Type as T, type Static } from '@sinclair/typebox'
import { id } from '../../../contracts/identity.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { executedRevision } from '../../../contracts/run-samples.ts'
import { rowKind } from '../../../contracts/table.ts'
import type { planRestoreIds } from '../recovery/restore-ids.ts'

// A restored batch keeps its ordered facts, never a reusable request or
// an execution confirmation. Domain histories own all values and versions.
const closed = { additionalProperties: false }
const row = T.Object({
  rowId: id, targetId: id, childOperationId: id, useEventId: T.Optional(id),
}, closed)
const group = T.Object({
  operationId: id, undoOperationId: T.Optional(id), rowCount: T.Integer({ minimum: 1, maximum: 5000 }),
  rows: T.Array(row, { minItems: 1, maxItems: 5000 }),
}, closed)
export const batchHistory = T.Object({
  batchId: id, rowKind, readingRun: T.Optional(executedRevision),
  groups: T.Array(group, { minItems: 1 }),
}, closed)
export type BatchHistory = Static<typeof batchHistory>
export type BatchGroup = Static<typeof group>

// The first-write command supplies only an execution state and body.
// Later versions may add facts, but importing them into v1 would backdate
// observations that the user never confirmed with this batch.
export function isBatchCreation(s: RecordDetail) {
  return s.version === 1 && s.kind === 'experiment' && !!s.runId &&
    (s.execution === 'running' || s.execution === 'ended') && s.createdAt === s.modifiedAt &&
    s.filing === 'unfiled' && s.mergedInto === null && !s.mergedIds.length && !s.events.length &&
    !s.relatedIds.length && !s.sourceRefs.length && same(s.sections, {}) &&
    same(s.occurred, { precision: 'unknown', localDate: null })
}

export function remapBatches(plan: ReturnType<typeof planRestoreIds>, batches: readonly BatchHistory[]): BatchHistory[] {
  return batches.map(({ batchId, rowKind, readingRun, groups }) => ({
    batchId: plan.privateId('batch', batchId), rowKind,
    ...(readingRun ? { readingRun: {
      version: readingRun.version, recordId: plan.remap('record', readingRun.recordId),
      revisionId: plan.remap('revision', readingRun.revisionId), runId: plan.remap('run', readingRun.runId),
    } } : {}),
    groups: groups.map(({ operationId, undoOperationId, rowCount, rows }) => ({
      operationId: plan.privateId('operation', operationId), rowCount,
      ...(undoOperationId !== undefined ? { undoOperationId: plan.privateId('operation', undoOperationId) } : {}),
      rows: rows.map(({ rowId, targetId, childOperationId, useEventId }) => ({
        rowId: plan.privateId('batchRow', rowId, batchId),
        targetId: plan.remap(rowKind === 'reading' ? 'measurement' : rowKind, targetId),
        childOperationId: plan.privateId('operation', childOperationId),
        ...(useEventId ? { useEventId: plan.privateId('event', useEventId) } : {}),
      })),
    })),
  }))
}
