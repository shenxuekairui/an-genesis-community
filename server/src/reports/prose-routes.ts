import { isDeepStrictEqual as same } from 'node:util'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { id, target } from '../../../contracts/identity.ts'
import { modelJob } from '../../../contracts/model-job.ts'
import { confirmation, modelList, modelPreview, type Confirmation } from '../../../contracts/model-preview.ts'
import { isReportProseRequest, reportProsePlan, reportProseRequest, type ReportProseRequest } from '../../../contracts/report-prose.ts'
import type { Deployments } from '../ai/deployments.ts'
import { authorizeProse } from '../ai/policy.ts'
import type { PreviewAuthority, previewStore } from '../ai/previews.ts'
import { attemptProse, type ProseAttempt } from '../ai/prose-attempt.ts'
import type { ModelAccess, ModelActor } from '../ai/routes.ts'
import { enterBusiness, Failure, preferences } from '../identity/service.ts'
import type { ModelLimits } from '../jobs/model-routes.ts'
import { conflict, expire, finishProse, invalid, load, loadProsePlan, remember, replay, reserveProse } from '../jobs/model-store.ts'
import { stale } from '../records/store.ts'
import { createReportHistory, type ReportAccess } from './history.ts'
import { pgReportHistoryStore } from './history-store.ts'
import { prepareReportProse } from './prose.ts'

const empty = T.Object({}, { additionalProperties: false })
const history = createReportHistory(pgReportHistoryStore)
const changed: ProseAttempt = { status: 'failed', failure: 'scope_changed' }
type Tickets = ReturnType<typeof previewStore>
type Approved = Awaited<ReturnType<Tickets['takeProse']>>
type Passage = Awaited<ReturnType<typeof passage>>

// Always resolve the visible head, not a historical version supplied by the caller.
async function passage(ctx: ReportAccess, scope: ReportProseRequest) {
  const head = await history.read(ctx, scope.selection.reportId)
  if (head.version !== scope.selection.version) throw stale()
  try {
    return { head, prepared: prepareReportProse(head, scope.selection) }
  } catch { throw invalid() }
}

export function proseRoutes(app: FastifyInstance, access: ModelAccess, registry: Deployments,
  tickets: Tickets, limits: ModelLimits, active: Map<string, { controller: AbortController, authority: PreviewAuthority }>) {
  const { timeoutMs, perMinute } = limits

  app.get('/reports/prose/models', {
    schema: { querystring: empty, response: { 200: modelList } },
  }, req => access(req, async (db, actor) => {
    const pref = await preferences(db, actor)
    const items = registry.listProse().items.filter(model =>
      authorizeProse(registry, { ...actor, userId: actor.id }, pref, model.modelId))
    return { items }
  }))

  app.post<{ Body: ReportProseRequest }>('/reports/prose/previews', {
    schema: { body: reportProseRequest, querystring: empty, response: { 200: modelPreview } },
  }, async (req, reply) => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    reply.raw.once('close', abort)
    try {
      return await access(req, async (db, actor) => {
        tickets.discard(actor.sessionId)
        if (!isReportProseRequest(req.body) || req.headers['idempotency-key'] !== undefined) throw invalid()
        const pref = await preferences(db, actor)
        const authority = authorizeProse(registry, { ...actor, userId: actor.id }, pref, req.body.modelId)
        if (!authority) throw invalid()
        const { head, prepared } = await passage({ db, actor }, req.body)
        const preview = await tickets.prepareProse(authority, req.body, async () => prepared.render(head),
          AbortSignal.any([controller.signal, AbortSignal.timeout(60000)])).catch(() => { throw invalid() })
        if (controller.signal.aborted || performance.now() >= actor.sessionDeadline) {
          tickets.discard(actor.sessionId)
          throw invalid()
        }
        return preview
      })
    } finally {
      reply.raw.off('close', abort)
    }
  })

  async function run(req: FastifyRequest, jobId: string, authority: PreviewAuthority,
    approved: Approved, pinned: Passage, deadline: number) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())))])
    const { request, renderedInputs } = approved
    const adapter = registry.resolve(request.modelId)?.proseAdapter
    active.set(jobId, { controller, authority })

    // Each check holds the account lock only for local reads and settlement.
    // In particular the adapter cannot delay a cancellation or revocation.
    async function current(db: PoolClient, actor: ModelActor) {
      const pref = await preferences(db, actor)
      await expire(db)
      const actual = authorizeProse(registry, { ...actor, userId: actor.id }, pref, request.modelId)
      if (signal.aborted || !same(authority, actual) || (await load(db, jobId)).receipt.status !== 'running') return false
      try {
        const head = await history.read({ db, actor }, request.selection.reportId)
        if (!same(pinned.prepared.render(head), renderedInputs)) return false
      } catch (error) {
        if (error instanceof Failure || (error instanceof Error && error.message === 'STALE_PREVIEW')) return false
        throw error
      }
      return !signal.aborted && performance.now() < Math.min(deadline, actor.sessionDeadline)
    }

    try {
      const result = adapter ? await attemptProse(renderedInputs, adapter, signal, timeoutMs,
        () => access(req, current), raw => pinned.prepared.review(pinned.head, raw), deadline) : changed
      await access(req, async (db, actor) => {
        let allowed: boolean
        if (result.status === 'succeeded') allowed = await current(db, actor)
        else {
          await enterBusiness(db)
          allowed = !signal.aborted
        }
        const outcome: ProseAttempt = performance.now() >= deadline ? { status: 'failed', failure: 'timeout' } :
          allowed ? result : changed
        await finishProse(db, jobId, outcome)
      })
    } finally {
      active.delete(jobId)
    }
  }

  app.post<{ Body: Confirmation }>('/reports/prose/jobs', {
    schema: { body: confirmation, querystring: empty, response: { 202: modelJob } },
  }, async (req, reply) => {
    const operation = req.headers['idempotency-key']
    if (!Check(id, operation)) throw invalid()
    const route = 'POST /reports/prose/jobs'
    const proof = req.body
    const result = await access(req, async (db, actor) => {
      const pref = await preferences(db, actor)
      await expire(db)
      const prior = await replay(db, operation, route, proof)
      if (prior) return { receipt: prior }
      const scope = tickets.pendingProse(actor.sessionId, proof)
      if (!scope) throw invalid()
      const authority = authorizeProse(registry, { ...actor, userId: actor.id }, pref, scope.modelId)
      if (!authority) throw invalid()
      const start = performance.now()
      const deadline = Math.min(start + timeoutMs, actor.sessionDeadline)
      const remaining = Math.floor(deadline - start)
      if (!Number.isFinite(remaining) || remaining < 1) throw invalid()
      const signal = AbortSignal.timeout(remaining)
      const jobId = await reserveProse(db, actor.sessionId, scope, remaining, perMinute)
      const checked: { passage?: Passage } = {}
      const approved = await tickets.takeProse(authority, proof, async (original, rendered) => {
        const pinned = await passage({ db, actor }, original)
        if (!same(pinned.prepared.render(pinned.head), rendered) || performance.now() >= deadline) return false
        checked.passage = pinned
        return true
      }, signal).catch(() => { throw invalid() })
      if (!checked.passage) throw invalid()
      await remember(db, operation, route, proof, jobId)
      return { receipt: (await load(db, jobId)).receipt, authority, approved, pinned: checked.passage, deadline }
    })
    // Start only after the receipt commits. If the session or process disappears,
    // the durable deadline settles the job without automatically sending again.
    if (result.approved) {
      void run(req, result.receipt.jobId, result.authority, result.approved, result.pinned, result.deadline)
        .catch(() => undefined)
    }
    return reply.code(202).send(result.receipt)
  })

  app.post<{ Params: { id: string }, Body: ReportProseRequest }>('/reports/prose/jobs/:id/review', {
    schema: { params: target, body: reportProseRequest, querystring: empty, response: { 200: reportProsePlan } },
  }, async req => {
    // Reviewing an already completed plan is local. Never resend, disclose
    // other sentences or persist a draft, even when AI is now disabled.
    const result = await access(req, async (db, actor) => {
      if (!isReportProseRequest(req.body) || req.headers['idempotency-key'] !== undefined) throw invalid()
      await enterBusiness(db)
      await expire(db)
      if ((await load(db, req.params.id)).receipt.status !== 'succeeded') return null
      const plan = await loadProsePlan(db, req.params.id, req.body)
      const { head, prepared } = await passage({ db, actor }, req.body)
      try {
        const { parts } = prepared.review(head, JSON.stringify(plan))
        return performance.now() < actor.sessionDeadline ? { parts } : null
      } catch { return null }
    })
    if (!result) throw conflict()
    return result
  })
}
