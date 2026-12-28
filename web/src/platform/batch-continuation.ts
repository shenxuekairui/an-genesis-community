import type { BatchPreviewRequest, NewBatchWrite } from '../../../contracts/batches.ts'
import type { BatchIdentitySnapshot } from './batch-identity.ts'

export type ExecutionDraft = { body: string, execution: 'ended' | 'running' }
export type Continuation = { snapshot: BatchIdentitySnapshot, afterOperationId: string }

export function batchWrite(request: BatchPreviewRequest, draft: ExecutionDraft): NewBatchWrite {
  const input: NewBatchWrite = { request }
  if (request.rowKind !== 'sample') input.execution = {
    confirmedRowIds: [...request.selectedRowIds], state: draft.execution,
    ...(request.rowKind === 'reading' && { body: draft.body }),
  }
  return input
}

// Include the consent list and UTF-8 body in the budget, even though preview only sends the request.
export function fitsBatchWrite(request: BatchPreviewRequest, draft: ExecutionDraft) {
  return new TextEncoder().encode(JSON.stringify(batchWrite(request, draft))).byteLength <= 64 * 1024
}
