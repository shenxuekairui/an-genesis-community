import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { isRelationAdoption, relationshipEdit, type RelationDecision } from '../../../contracts/review-relation.ts'
import {
  isWorkflowDetail, workflowList, workflowReceipt, type WorkflowDetail, type WorkflowList,
} from '../../../contracts/workflows.ts'
import { SessionRequestError } from './request-error.ts'

type Send = (path: string, options: {
  method?: 'POST', signal: AbortSignal, operationId?: string, body?: unknown
}, status: 200) => Promise<unknown>

export type RelationAttempt = { readonly confirmed: boolean, save(signal: AbortSignal): Promise<WorkflowDetail> }
export type RelationPort = ReturnType<typeof relationRequests>

function invalid(): never { throw new SessionRequestError('INVALID_INPUT', 0, false, undefined, 0, false) }
function unexpected(): never { throw new SessionRequestError('INVALID_RESPONSE') }

export function relationRequests(send: Send) {
  async function listWorkflows(signal: AbortSignal): Promise<WorkflowList> {
    signal.throwIfAborted()
    const result = await send('/workflows', { signal }, 200)
    signal.throwIfAborted()
    if (!Check(workflowList, result)) unexpected()
    const seen = new Set<string>()
    for (const row of result.items) {
      if (!row || seen.has(row.workflowId) || /[\u0000\p{Cs}]/u.test(row.title)) unexpected()
      seen.add(row.workflowId)
    }
    return result
  }

  async function read(workflowId: string, signal: AbortSignal, expected?: WorkflowDetail) {
    if (!Check(id, workflowId)) invalid()
    signal.throwIfAborted()
    const path = '/workflows/' + workflowId + (expected ? '?version=' + expected.version : '')
    const detail = await send(path, { signal }, 200)
    signal.throwIfAborted()
    if (!isWorkflowDetail(detail) || detail.workflowId !== workflowId || (expected && !Equal(detail, expected))) unexpected()
    return detail
  }

  function prepareRelation(job: ModelJob, scope: PreviewRequest, flow: WorkflowDetail,
    decision: RelationDecision): RelationAttempt {
    if (!Check(modelJob, job) || job.status !== 'succeeded' || !isRelationAdoption({ scope, decision }) ||
        scope.modelId !== job.modelId) invalid()
    const edit = relationshipEdit(flow, decision)
    if (!edit) invalid()

    // Only send the original scope and the human decision. The K5 edit is
    // local proof for readback, including every unchanged pin, step and method.
    const expected = structuredClone({ ...flow, ...edit.changes, version: flow.version + 1 })
    if (!isWorkflowDetail(expected)) invalid()
    const body = structuredClone({ scope, decision })
    const path = '/ai/jobs/' + job.jobId + '/relation'
    return submission(path, body, expected)
  }

  function prepareRelationUndo(job: ModelJob, suggestionId: string, before: WorkflowDetail,
    saved: WorkflowDetail): RelationAttempt {
    if (!Check(modelJob, job) || job.status !== 'succeeded' || !Check(id, suggestionId) ||
        !isWorkflowDetail(before) || !isWorkflowDetail(saved) || saved.version !== before.version + 1 ||
        saved.workflowId !== before.workflowId || !saved.graph || saved.code !== before.code) invalid()
    const expected = structuredClone({ ...before, version: saved.version + 1,
      graph: before.graph ?? before.steps.map(() => ({ dependsOn: [] })) })
    if (!isWorkflowDetail(expected)) invalid()
    const body = { saved: { workflowId: saved.workflowId, version: saved.version }, suggestionId }
    return submission('/ai/jobs/' + job.jobId + '/relation/undo', body, expected)
  }

  function submission(path: string, body: object, expected: WorkflowDetail): RelationAttempt {
    const operationId = crypto.randomUUID()
    let confirmed = false
    let sending: AbortSignal | undefined
    return {
      get confirmed() { return confirmed },
      async save(signal) {
        signal.throwIfAborted()
        if (sending && !sending.aborted) throw new SessionRequestError('BUSY')
        sending = signal
        try {
          if (!confirmed) {
            const receipt = await send(path, { method: 'POST', operationId, body: structuredClone(body), signal }, 200)
            if (!Check(workflowReceipt, receipt) || receipt.workflowId !== expected.workflowId ||
                receipt.version !== expected.version) unexpected()
            confirmed = true
          }
          // A valid receipt is final even if the read is interrupted or a
          // later edit is already at the head. Never submit a second edit.
          return await read(expected.workflowId, signal, expected)
        } finally {
          if (sending === signal) sending = undefined
        }
      },
    }
  }

  return { listWorkflows, readWorkflow: (workflowId: string, signal: AbortSignal) => read(workflowId, signal),
    prepareRelation, prepareRelationUndo }
}
