import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import { isModelList, isPreviewRequest, modelPreview, type ModelPreview, type PreviewRequest } from '../../../contracts/model-preview.ts'
import { matchesReviewFields } from '../../../contracts/review-fields.ts'
import { adoptionRequests } from './adoption-requests.ts'
import { rejectionRequests } from './rejection-requests.ts'
import { relationRequests, type RelationPort } from './relation-requests.ts'
import { isModelSuggestions, type ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { SessionRequestError } from './request-error.ts'

type Send = (path: string, options: {
  method?: 'POST', signal: AbortSignal, operationId?: string, body?: unknown
}, status: 200 | 202) => Promise<unknown>

function invalid(code = 'INVALID_RESPONSE'): never { throw new SessionRequestError(code) }
function job(result: unknown, modelId: string, jobId?: string, parent?: string): ModelJob {
  if (!Check(modelJob, result) || result.modelId !== modelId ||
    (jobId && result.jobId !== jobId) || result.retryOf !== parent) invalid()
  return result
}

// Each instance belongs to one authenticated Web session. Neither the provider
// endpoint nor an arbitrary request payload is accepted by the send action.
export function modelRequests(send: Send) {
  let epoch = 0
  let active: ModelPreview | undefined
  function discard() { epoch++; active = undefined }

  async function preview(input: PreviewRequest, signal: AbortSignal) {
    discard()
    const issued = epoch
    const request = structuredClone(input)
    if (!isPreviewRequest(request)) invalid('INVALID_INPUT')
    const result = await send('/ai/previews', { method: 'POST', body: request, signal }, 200)
    if (issued !== epoch || signal.aborted) invalid('STALE_RESPONSE')
    if (!Check(modelPreview, result) || result.modelId !== request.modelId ||
        result.renderedInputs.context !== request.context || !Number.isFinite(Date.parse(result.expiresAt)) ||
        Date.parse(result.expiresAt) <= Date.now() || result.renderedInputs.items.length !== request.sourceRefs.length ||
        result.renderedInputs.items.some((item, index) =>
          item.kind === 'image' ? request.sourceRefs[index]!.locator.kind === 'text' ||
          !item.pngBase64.startsWith('iVBORw0KGgo') || /[^A-Za-z0-9+/=]/.test(item.pngBase64) :
          request.sourceRefs[index]!.locator.kind !== 'text')) invalid()
    const copy = structuredClone(result)
    const proof = { previewId: copy.previewId, scopeDigest: copy.scopeDigest }
    active = copy
    let first: { operationId: string, parent?: string } | undefined
    let sending = false
    async function confirm(operationId: string, life: AbortSignal, retryOf?: string) {
      // The server checks the original operation receipt before ticket
      // expiry. A lost response may be recovered only for that exact POST.
      if (active !== copy || issued !== epoch || (!first && Date.now() >= Date.parse(copy.expiresAt)) ||
          !Check(id, operationId) || (retryOf !== undefined && !Check(id, retryOf)) || sending ||
          (first && (first.operationId !== operationId || first.parent !== retryOf))) invalid('INVALID_INPUT')
      life.throwIfAborted()
      first = { operationId, ...(retryOf && { parent: retryOf }) }
      sending = true
      try {
        const path = retryOf ? '/jobs/' + retryOf + '/retry' : '/ai/jobs'
        const result = await send(path, { method: 'POST', body: proof, operationId, signal: life }, 202)
        const receipt = job(result, request.modelId, undefined, retryOf)
        if (active === copy) discard()
        return receipt
      } finally { sending = false }
    }
    return { display: structuredClone(copy), request: structuredClone(request), confirm }
  }
  return {
    discard, preview, ...adoptionRequests(send), ...relationRequests(send), ...rejectionRequests(send),
    async list(signal: AbortSignal) {
      const result = await send('/models', { signal }, 200)
      if (!isModelList(result)) invalid()
      return result.items
    },
    async read(prior: ModelJob, signal: AbortSignal) {
      if (!Check(modelJob, prior)) invalid('INVALID_INPUT')
      return job(await send('/jobs/' + prior.jobId, { signal }, 200), prior.modelId, prior.jobId, prior.retryOf)
    },
    async cancel(prior: ModelJob, operationId: string, signal: AbortSignal) {
      if (!Check(modelJob, prior) || !Check(id, operationId)) invalid('INVALID_INPUT')
      return job(await send('/jobs/' + prior.jobId + '/cancel', { method: 'POST', operationId, signal }, 200),
        prior.modelId, prior.jobId, prior.retryOf)
    },
    async fields(prior: ModelJob, request: PreviewRequest, result: ModelSuggestions, signal: AbortSignal) {
      if (!Check(modelJob, prior) || prior.status !== 'succeeded' || !isPreviewRequest(request) ||
          prior.modelId !== request.modelId || request.targetVersions.length !== 1 ||
          !isModelSuggestions(result, request)) invalid('INVALID_INPUT')
      const scope = structuredClone(request)
      const jobId = prior.jobId
      const snapshot = structuredClone(result)
      const fields = await send('/ai/jobs/' + jobId + '/fields', { method: 'POST', body: structuredClone(scope), signal }, 200)
      if (!matchesReviewFields(fields, jobId, scope, snapshot)) invalid()
      return fields
    },
    // Review values can be deliberately hidden. An editable, unexecuted
    // photo draft uses the same job's transcript and excerpts as Android.
    async photoDraft(prior: ModelJob, request: PreviewRequest, signal: AbortSignal) {
      if (!Check(modelJob, prior) || prior.status !== 'succeeded' || !isPreviewRequest(request) ||
          prior.modelId !== request.modelId || request.context || request.targetVersions.length ||
          request.sourceRefs.length > 4 || request.sourceRefs.some(r => r.locator.kind !== 'page')) invalid('INVALID_INPUT')
      const scope = structuredClone(request)
      const result = await send('/ai/jobs/' + prior.jobId + '/suggestions', { signal }, 200)
      if (!isModelSuggestions(result, scope)) invalid()
      return result
    },
    async suggestions(prior: ModelJob, request: PreviewRequest, signal: AbortSignal) {
      if (!Check(modelJob, prior) || prior.status !== 'succeeded' || prior.modelId !== request.modelId ||
          !isPreviewRequest(request)) invalid('INVALID_INPUT')
      const scope = structuredClone(request)
      const result = await send('/ai/jobs/' + prior.jobId + '/review', { method: 'POST', body: structuredClone(scope), signal }, 200)
      if (!isModelSuggestions(result, scope) || result.suggestions.some(s => s.uncertain && s.value !== undefined)) invalid()
      return result
    },
  }
}
// Existing review-only hosts can omit workflow actions. The authenticated
// factory always provides all three on the same session-bound transport.
type OptionalActions = RelationPort & Pick<ReturnType<typeof modelRequests>, 'photoDraft'>
export type ModelPort = Omit<ReturnType<typeof modelRequests>, keyof OptionalActions> & Partial<OptionalActions>
export type PreparedModelRequest = Awaited<ReturnType<ModelPort['preview']>>
