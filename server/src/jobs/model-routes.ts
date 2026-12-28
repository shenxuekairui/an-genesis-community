import { isDeepStrictEqual } from 'node:util'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { target, id as operationId } from '../../../contracts/identity.ts'
import { matchesReviewFields, reviewFields } from '../../../contracts/review-fields.ts'
import { reviewFieldOptions } from '../review/field-options.ts'
import {
  rejectSuggestion, isRejectSuggestion, undoRejection, isUndoRejection, rejectionQuery, rejectionReceipt,
  rejectionHistory, type RejectSuggestion, type RejectionQuery, type UndoRejection,
} from '../../../contracts/review-rejections.ts'
import { history, reject, requireAvailable, reverse } from '../review/rejections.ts'
import { adoptField } from '../review/adopt.ts'
import { adoptBatch } from '../review/batch-adopt.ts'
import { correctField } from '../review/correct.ts'
import { fieldCorrection, isFieldCorrection, type FieldCorrection } from '../../../contracts/review-adoption.ts'
import { batchAdoption, isBatchAdoption, type BatchAdoption } from '../../../contracts/review-adoption.ts'
import { adoptRelation } from '../review/relation.ts'
import { undoRelation } from '../review/undo-relation.ts'
import { relationUndo, type RelationUndo } from '../../../contracts/review-relation.ts'
import { relationAdoption, isRelationAdoption, type RelationAdoption } from '../../../contracts/review-relation.ts'
import { workflowReceipt } from '../../../contracts/workflows.ts'
import { fieldAdoption, isFieldAdoption, type FieldAdoption } from '../../../contracts/review-adoption.ts'
import { recordReceipt } from '../../../contracts/records.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import { confirmation, isPreviewRequest, previewRequest, type Confirmation, type PreviewRequest } from '../../../contracts/model-preview.ts'
import { isModelSuggestions, modelSuggestions, type ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { attemptModel, type Attempt } from '../ai/attempt.ts'
import type { Deployments } from '../ai/deployments.ts'
import { reviewCandidates } from '../features/candidates/index.ts'
import { renderSelections } from '../ai/render.ts'
import { reviewMaterials, selectedMaterials } from '../ai/materials.ts'
import { evidenceIndex } from '../review/evidence.ts'
import { authorizePreview } from '../ai/policy.ts'
import type { previewStore, PreviewAuthority } from '../ai/previews.ts'
import type { ModelAccess, ModelActor } from '../ai/routes.ts'
import { enterBusiness, preferences } from '../identity/service.ts'
import type { Storage } from '../sources/service.ts'
import { proseRoutes } from '../reports/prose-routes.ts'
import { conflict, expire, finish, invalid, load, remember, replay, reserve, scopeHash } from './model-store.ts'

type Tickets = ReturnType<typeof previewStore>
type Approved = Awaited<ReturnType<Tickets['take']>>
type Params = { id: string }
const response = { 200: modelJob }
const changed: Attempt = { status: 'failed', failure: 'scope_changed' }
const keyPattern = new RegExp(operationId.pattern!)
function key(req: FastifyRequest) {
  const value = req.headers['idempotency-key']
  if (typeof value !== 'string' || !keyPattern.test(value)) throw invalid()
  return value
}

async function intact(db: PoolClient, space: string, storage: Storage, scope: PreviewRequest, signal: AbortSignal) {
  try {
    const reader = await selectedMaterials(db, space, storage, scope)
    for (const ref of scope.sourceRefs) {
      if (ref.locator.kind !== 'text') await reader(ref, signal)
    }
    return !signal.aborted
  } catch { return false }
}

export type ModelLimits = { timeoutMs: number, perMinute: number }

export function jobRoutes(app: FastifyInstance, access: ModelAccess, storage: Storage, registry: Deployments,
  tickets: Tickets, limits: ModelLimits = { timeoutMs: 60000, perMinute: 10 }) {
  const { timeoutMs, perMinute } = limits
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000 ||
      !Number.isInteger(perMinute) || perMinute < 1 || perMinute > 1000) throw new Error('INVALID_MODEL_LIMITS')
  const active = new Map<string, { controller: AbortController, authority: PreviewAuthority }>()
  proseRoutes(app, access, registry, tickets, limits, active)

  async function run(req: FastifyRequest, jobId: string, authority: PreviewAuthority, approved: Approved, deadline: number) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())))])
    const binding = registry.resolve(approved.request.modelId)
    active.set(jobId, { controller, authority })
    // Reauthenticate in short transactions. In particular a slow adapter must
    // not hold the account lock while the user is trying to revoke access.
    async function check(db: PoolClient, actor: ModelActor) {
      const pref = await preferences(db, actor)
      await expire(db)
      const actual = authorizePreview(registry, { ...actor, userId: actor.id }, pref, approved.request)
      if (signal.aborted || !isDeepStrictEqual(actual, authority) ||
          (await load(db, jobId)).receipt.status !== 'running' ||
          !await intact(db, actor.spaceId, storage, approved.request, signal)) return false
      await expire(db)
      return (await load(db, jobId)).receipt.status === 'running' && performance.now() < actor.sessionDeadline
    }
    try {
      const result = binding ? await attemptModel(approved, binding.adapter, signal, timeoutMs,
        () => access(req, check), deadline) : changed
      await access(req, async (db, actor) => {
        let allowed: boolean
        if (result.status === 'succeeded') allowed = await check(db, actor)
        else {
          await enterBusiness(db)
          allowed = !signal.aborted
        }
        const outcome: Attempt = performance.now() >= deadline ? { status: 'failed', failure: 'timeout' } :
          allowed ? result : changed
        await finish(db, jobId, outcome)
      })
    } finally {
      active.delete(jobId)
    }
  }

  async function submit(req: FastifyRequest, proof: Confirmation, retryOf?: string) {
    const operation = key(req)
    const route = retryOf ? 'POST /jobs/' + retryOf + '/retry' : 'POST /ai/jobs'
    const result = await access(req, async (db, actor) => {
      const pref = await preferences(db, actor)
      await expire(db)
      const prior = await replay(db, operation, route, proof)
      if (prior) return { receipt: prior }
      const scope = tickets.pending(actor.sessionId, proof)
      if (!scope) throw invalid()
      const authority = authorizePreview(registry, { ...actor, userId: actor.id }, pref, scope)
      if (!authority) throw invalid()
      const start = performance.now()
      const deadline = Math.min(start + timeoutMs, actor.sessionDeadline)
      const remaining = Math.floor(deadline - start)
      if (!Number.isFinite(remaining) || remaining < 1) throw invalid()
      const signal = AbortSignal.timeout(remaining)
      const jobId = await reserve(db, actor.sessionId, scope, retryOf, remaining, perMinute)
      const approved = await tickets.take(authority, proof,
        original => intact(db, actor.spaceId, storage, original, signal), signal).catch(() => { throw invalid() })
      await remember(db, operation, route, proof, jobId)
      return { receipt: (await load(db, jobId)).receipt, authority, approved, deadline }
    })
    if (result.approved && result.authority) {
      // A revoked session or lost DB connection cannot authorize publication.
      // The persistent deadline settles interrupted jobs without re-sending.
      void run(req, result.receipt.jobId, result.authority, result.approved, result.deadline).catch(() => undefined)
    }
    return result.receipt
  }

  app.post<{ Body: Confirmation }>('/ai/jobs', {
    schema: { body: confirmation, response: { 202: modelJob } },
  }, async (req, reply) => {
    const job = await submit(req, req.body)
    return reply.code(202).send(job)
  })
  app.post<{ Body: Confirmation, Params: Params }>('/jobs/:id/retry', {
    schema: { params: target, body: confirmation, response: { 202: modelJob } },
  }, async (req, reply) => {
    const job = await submit(req, req.body, req.params.id)
    return reply.code(202).send(job)
  })
  app.get<{ Params: Params }>('/jobs/:id', {
    schema: { params: target, response },
  }, req => access(req, async db => {
    await enterBusiness(db)
    await expire(db)
    return (await load(db, req.params.id)).receipt
  }))
  app.post<{ Params: Params }>('/jobs/:id/cancel', {
    schema: { params: target, response },
  }, async req => {
    const operation = key(req)
    const id = req.params.id
    const route = 'POST /jobs/' + id + '/cancel'
    const receipt = await access(req, async db => {
      await enterBusiness(db)
      await expire(db)
      const prior = await replay(db, operation, route, {})
      if (prior) return prior
      const { receipt } = await load(db, id)
      if (receipt.status === 'running') await finish(db, id, { status: 'cancelled' })
      await remember(db, operation, route, {}, id)
      return (await load(db, id)).receipt
    })
    if (receipt.status === 'cancelled') active.get(id)?.controller.abort()
    return receipt
  })
  // Always reconstruct C04 from the original authorized materials. No
  // provider is involved and the transient context is never persisted.
  async function recheck(db: PoolClient, actor: ModelActor, jobId: string, scope: PreviewRequest, writes?: string[]) {
    const stored = await load(db, jobId)
    if (writes) await requireAvailable(db, jobId, writes)
    const deployment = registry.resolve(scope.modelId)
    if (!deployment || stored.receipt.status !== 'succeeded' ||
        stored.receipt.modelId !== scope.modelId || scopeHash(scope) !== stored.scopeHash ||
        !isDeepStrictEqual(stored.sourceRefs, scope.sourceRefs) ||
        !isDeepStrictEqual(stored.targetVersions, scope.targetVersions) ||
        !isModelSuggestions(stored.suggestions, scope)) throw conflict()
    const signal = AbortSignal.timeout(timeoutMs)
    let result: ModelSuggestions
    try {
      const { reader, heads } = await reviewMaterials(db, actor.spaceId, storage, scope)
      const renderedInputs = await renderSelections(scope, deployment.model, reader, signal)
      const { suggestions: reviewed } = reviewCandidates({ scope, renderedInputs, response: stored.suggestions,
        options: { targetRefPolicy: 'reject_untrusted', sortMode: 'source_order' } })
      // Both the review screen and a direct K5 adoption re-enter here.
      // A quotation can still be read but cannot validate a dependency.
      const evidence = evidenceIndex(actor.spaceId, heads)
      const suggestions = { ...reviewed, suggestions: reviewed.suggestions.map(item => {
        if (item.role !== 'relationship' || item.uncertain || !item.sourceRefs.some(evidence.referenceOnly)) return item
        const { value: _value, ...rest } = item
        return { ...rest, uncertain: true, reason: '整理或转述的内容仅供引用，请选择原始依据核对步骤关系。' }
      }) }
      if (signal.aborted || performance.now() >= actor.sessionDeadline || !isModelSuggestions(suggestions, scope) ||
          suggestions.suggestions.some(item => item.uncertain && item.value !== undefined)) throw conflict()
      result = suggestions
    } catch { throw conflict() }
    return { receipt: stored.receipt, suggestions: result, signal }
  }

  async function reviewed<T>(req: FastifyRequest, jobId: string, scope: PreviewRequest,
    consume: (db: PoolClient, actor: ModelActor, job: ModelJob, result: ModelSuggestions) => Promise<T>) {
    if (!isPreviewRequest(scope)) throw invalid()
    return access(req, async (db, actor) => {
      await enterBusiness(db)
      await expire(db)
      const { receipt, suggestions, signal } = await recheck(db, actor, jobId, scope)
      const projection = await consume(db, actor, receipt, suggestions)
      if (signal.aborted || performance.now() >= actor.sessionDeadline) throw conflict()
      return projection
    })
  }

  app.post<{ Params: Params, Body: RejectSuggestion }>('/ai/jobs/:id/reject', {
    schema: { params: target, body: rejectSuggestion, response: { 200: rejectionReceipt } },
  }, req => {
    const operation = key(req)
    if (!isRejectSuggestion(req.body)) throw invalid()
    return access(req, async (db, actor) => {
      await enterBusiness(db)
      await expire(db)
      return reject({ db, actor, operation, storage }, req.params.id, req.body,
        () => recheck(db, actor, req.params.id, req.body.scope, [req.body.decision.suggestionId]), actor.sessionDeadline)
    })
  })

  app.post<{ Params: Params, Body: UndoRejection }>('/review/rejections/:id/undo', {
    schema: { params: target, body: undoRejection, response: { 200: rejectionReceipt } },
  }, req => {
    const operation = key(req)
    if (!isUndoRejection(req.body)) throw invalid()
    return access(req, async (db, actor) => {
      await enterBusiness(db)
      return reverse({ db, actor, operation, storage }, req.params.id, req.body, actor.sessionDeadline)
    })
  })

  app.post<{ Body: RejectionQuery }>('/review/rejections/history', {
    schema: { body: rejectionQuery, response: { 200: rejectionHistory } },
  }, req => access(req, async db => {
    await enterBusiness(db)
    return history(db, req.body)
  }))

  app.post<{ Params: Params, Body: FieldAdoption }>('/ai/jobs/:id/adopt', {
    schema: { params: target, body: fieldAdoption, response: { 200: recordReceipt } },
  }, req => {
    const operation = key(req)
    if (!isFieldAdoption(req.body)) throw invalid()
    return access(req, async (db, actor) => {
      await enterBusiness(db)
      await expire(db)
      return adoptField({ db, actor, operation, storage }, req.params.id, req.body,
        () => recheck(db, actor, req.params.id, req.body.scope, [req.body.decision.suggestionId]), actor.sessionDeadline)
    })
  })

  app.post<{ Params: Params, Body: FieldCorrection }>('/ai/jobs/:id/correct', {
    schema: { params: target, body: fieldCorrection, response: { 200: recordReceipt } },
  }, req => {
    const operation = key(req)
    if (!isFieldCorrection(req.body)) throw invalid()
    return access(req, async (db, actor) => {
      await enterBusiness(db)
      await expire(db)
      return correctField({ db, actor, operation, storage }, req.params.id, req.body,
        () => recheck(db, actor, req.params.id, req.body.scope, [req.body.decision.suggestionId]), actor.sessionDeadline)
    })
  })

  app.post<{ Params: Params, Body: BatchAdoption }>('/ai/jobs/:id/adopt-batch', {
    schema: { params: target, body: batchAdoption, response: { 200: recordReceipt } },
  }, req => {
    const operation = key(req)
    if (!isBatchAdoption(req.body)) throw invalid()
    return access(req, async (db, actor) => {
      await enterBusiness(db)
      await expire(db)
      return adoptBatch({ db, actor, operation, storage }, req.params.id, req.body,
        () => recheck(db, actor, req.params.id, req.body.scope, req.body.decision.choices.map(row => row.suggestionId)),
        actor.sessionDeadline)
    })
  })

  app.post<{ Params: Params, Body: RelationAdoption }>('/ai/jobs/:id/relation', {
    schema: { params: target, body: relationAdoption, response: { 200: workflowReceipt } },
  }, req => {
    const operation = key(req)
    if (!isRelationAdoption(req.body)) throw invalid()
    return access(req, async (db, actor) => {
      await enterBusiness(db)
      await expire(db)
      return adoptRelation({ db, actor, operation, storage }, req.params.id, req.body,
        () => recheck(db, actor, req.params.id, req.body.scope, [req.body.decision.suggestionId]), actor.sessionDeadline)
    })
  })

  app.post<{ Params: Params, Body: RelationUndo }>('/ai/jobs/:id/relation/undo', {
    schema: { params: target, body: relationUndo, response: { 200: workflowReceipt } },
  }, req => {
    const operation = key(req)
    return access(req, async (db, actor) => {
      await enterBusiness(db)
      await expire(db)
      return undoRelation({ db, actor, operation, storage }, req.params.id, req.body, actor.sessionDeadline)
    })
  })

  app.post<{ Params: Params, Body: PreviewRequest }>('/ai/jobs/:id/review', {
    schema: { params: target, body: previewRequest, response: { 200: modelSuggestions } },
  }, req => reviewed(req, req.params.id, req.body, async (_db, _actor, _job, result) => result))

  app.post<{ Params: Params, Body: PreviewRequest }>('/ai/jobs/:id/fields', {
    schema: { params: target, body: previewRequest, response: { 200: reviewFields } },
  }, req => reviewed(req, req.params.id, req.body, async (db, actor, job, result) => {
    const fields = await reviewFieldOptions({ db, actor }, job, req.body, result)
    if (!matchesReviewFields(fields, job.jobId, req.body, result)) throw conflict()
    return fields
  }))

  app.get<{ Params: Params }>('/ai/jobs/:id/suggestions', {
    schema: { params: target, response: { 200: modelSuggestions } },
  }, async req => {
    const result = await access(req, async (db, actor) => {
      await enterBusiness(db)
      await expire(db)
      const { receipt, sourceRefs, targetVersions, suggestions } = await load(db, req.params.id)
      if (receipt.status !== 'succeeded') return null
      const scope = { modelId: receipt.modelId, sourceRefs, targetVersions, context: '' }
      if (!isModelSuggestions(suggestions, scope) ||
          !await intact(db, actor.spaceId, storage, scope, AbortSignal.timeout(timeoutMs)) ||
          performance.now() >= actor.sessionDeadline) throw conflict()
      return suggestions
    })
    // Deliver 409 after committing settlement of an interrupted, overdue job.
    if (!result) throw conflict()
    return result
  })

  app.addHook('onClose', async () => {
    for (const { controller } of active.values()) controller.abort()
  })
  return {
    settings(spaceId: string, version: number) {
      tickets.invalidate(spaceId, version)
      for (const { controller, authority } of active.values()) {
        if (authority.spaceId === spaceId && authority.preferencesVersion < version) controller.abort()
      }
    },
    revoke(sessionId: string) {
      tickets.discard(sessionId)
      for (const { controller, authority } of active.values()) {
        if (authority.sessionId === sessionId) controller.abort()
      }
    },
  }
}
