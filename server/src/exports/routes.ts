import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id, target } from '../../../contracts/identity.ts'
import {
  markdownSelection, markdownConfirmation, markdownPreview, markdownResult,
  type MarkdownSelection, type MarkdownConfirmation,
} from '../../../contracts/markdown-export.ts'
import { invalid, type Access, type Context } from '../records/store.ts'
import { confirm, download, preview } from './markdown-store.ts'
import { handoffRoutes } from './handoff/routes.ts'

const querystring = T.Object({}, { additionalProperties: false })

export function exportRoutes(app: FastifyInstance, scoped: <T>(req: FastifyRequest,
  work: (ctx: Access) => Promise<T>) => Promise<T>) {
  handoffRoutes(app, scoped)
  function write<T>(req: FastifyRequest, work: (ctx: Context) => Promise<T>) {
    return scoped(req, access => {
      const operation = req.headers['idempotency-key']
      if (!Check(id, operation)) throw invalid()
      return work({ ...access, operation })
    })
  }

  app.post<{ Body: MarkdownSelection }>('/exports/preview', {
    schema: { querystring, body: markdownSelection, response: { 201: markdownPreview } },
  }, async (req, reply) => {
    const result = await write(req, ctx => preview(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.post<{ Body: MarkdownConfirmation }>('/exports', {
    schema: { querystring, body: markdownConfirmation, response: { 201: markdownResult } },
  }, async (req, reply) => {
    const result = await write(req, ctx => confirm(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.get<{ Params: Static<typeof target> }>('/exports/:id/download', {
    schema: { querystring, params: target },
  }, async (req, reply) => {
    const bytes = await scoped(req, ctx => download(ctx, req.params.id))
    reply.header('Content-Disposition', 'attachment; filename="an-genesis-' + req.params.id + '.md"')
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
    return reply.type('text/markdown; charset=utf-8').send(bytes)
  })
}
