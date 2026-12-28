import type { PoolClient } from 'pg'
import {
  isBatchPreviewRequest, previewCounts, validBatchChange, type BatchPreview, type BatchPreviewRequest,
} from '../../../contracts/batches.ts'
import { readSampleHeads } from '../lineage/store.ts'
import { invalid } from '../records/store.ts'
import { nextGroup, type BatchAttempt } from './continuation.ts'

// Read-only planning. A write must run these checks again under its own
// account lock. This result is neither a reservation nor execution consent.
export async function previewBatch(db: PoolClient, input: BatchPreviewRequest): Promise<BatchPreview> {
  return (await planBatch(db, input)).preview
}

export async function planBatch(db: PoolClient, input: BatchPreviewRequest, attempt?: BatchAttempt) {
  if (!isBatchPreviewRequest(input)) throw invalid()
  const group = await nextGroup(db, input, attempt)
  const selected = new Set(input.selectedRowIds)
  const ids = input.rows.flatMap(({ changes }) =>
    'sample' in changes && changes.sample ? [changes.sample.sampleId] : [])
  const heads = await readSampleHeads(db, ids)
  let canCommit = selected.size > 0
  const rows = input.rows.map<BatchPreview['rows'][number]>(({ rowId, changes }) => {
    const chosen = selected.has(rowId)
    const sample = 'sample' in changes ? changes.sample : undefined
    const head = sample && heads.get(sample.sampleId)
    const error = !validBatchChange(input.rowKind, changes) ? 'INVALID_INPUT' :
      sample && (!head || head.version !== sample.version || head.consumed) ? 'SAMPLE_UNAVAILABLE' : null
    if (error) {
      if (chosen) canCommit = false
      return { rowId, status: 'invalid', error }
    }
    return { rowId, status: chosen ? 'ready' : 'skipped' }
  })
  const preview: BatchPreview = {
    batchId: input.batchId, rowKind: input.rowKind, canCommit, rows,
    counts: previewCounts(input.rowKind, canCommit ? selected.size : 0, group.ordinal > 1),
  }
  return { ...group, preview }
}
