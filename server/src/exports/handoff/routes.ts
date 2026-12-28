import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import {
  handoffChoices, handoffTarget, handoffBuildRequest, handoffHistory, handoffPreview,
  handoffPreviewRequest, handoffResult, type HandoffBuildRequest, type HandoffPreviewRequest,
} from '../../../../contracts/handoff-export.ts'
import { id, target } from '../../../../contracts/identity.ts'
import { invalid, stale, type Access } from '../../records/store.ts'
import { handoffPreviews } from './previews.ts'
import { confirm, download, history } from './results.ts'
import { readHandoffChoices, previewHandoffSelection } from './selection.ts'

const querystring = T.Object({}, { additionalProperties: false })
type Scoped = <T>(req: FastifyRequest, work: (ctx: Access) => Promise<T>) => Promise<T>

export function handoffRoutes(app: FastifyInstance, scoped: Scoped) {
  const cache = handoffPreviews()
  async function run<T>(req: FastifyRequest, reply: FastifyReply, work: (ctx: Access, signal: AbortSignal) => Promise<T>) {
    const control = new AbortController()
    const stop = () => control.abort()
    reply.raw.once('close', stop)
    try {
      if (reply.raw.destroyed || reply.raw.closed) stop()
      return await scoped(req, async ctx => {
        const { sessionDeadline } = ctx.actor as Access['actor'] & { sessionDeadline?: number }
        if (!sessionDeadline || performance.now() >= sessionDeadline) throw stale()
        control.signal.throwIfAborted()
        const result = await work(ctx, control.signal)
        control.signal.throwIfAborted()
        if (performance.now() >= sessionDeadline) throw stale()
        return result
      })
    } finally { reply.raw.off('close', stop) }
  }

  app.post<{ Body: Static<typeof handoffTarget> }>('/handoffs/choices', {
    schema: { querystring, body: handoffTarget, response: { 200: handoffChoices } },
  }, (req, reply) => run(req, reply, (ctx, signal) => readHandoffChoices(ctx, req.body, signal)))
  app.post<{ Body: Static<typeof handoffTarget> }>('/handoffs/history', {
    schema: { querystring, body: handoffTarget, response: { 200: handoffHistory } },
  }, (req, reply) => run(req, reply, (ctx, signal) => history(ctx, req.body, signal)))
  app.post<{ Body: HandoffPreviewRequest }>('/handoffs/preview', {
    schema: { querystring, body: handoffPreviewRequest, response: { 200: handoffPreview } },
  }, async (req, reply) => {
    const result = await run(req, reply, async (ctx, signal) => {
      const review = await previewHandoffSelection(ctx, req.body, signal)
      const { seal: _, ...display } = review
      if (!Check(handoffPreview, display)) throw stale()
      return { display, key: cache.issue(ctx.actor, req.body, review) }
    })
    reply.header('X-Handoff-Operation', result.key)
    return result.display
  })
  app.post<{ Body: HandoffBuildRequest }>('/handoffs', {
    schema: { querystring, body: handoffBuildRequest, response: { 201: handoffResult } },
  }, async (req, reply) => {
    const operation = req.headers['idempotency-key']
    if (!Check(id, operation)) throw invalid()
    const result = await run(req, reply, (ctx, signal) => confirm({ ...ctx, operation }, req.body, cache, signal))
    cache.release(operation)
    return reply.code(201).send(result)
  })
  app.get<{ Params: Static<typeof target> }>('/handoffs/:id/download', {
    exposeHeadRoute: false, schema: { querystring, params: target },
  }, async (req, reply) => {
    const bytes = await run(req, reply, (ctx, signal) => download(ctx, req.params.id, signal))
    return reply.type('application/zip')
      .header('Content-Disposition', 'attachment; filename="an-genesis-' + req.params.id + '.zip"')
      .header('Content-Length', String(bytes.length))
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('X-Content-Type-Options', 'nosniff').send(bytes)
  })
}
