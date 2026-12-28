import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Type as T } from '@sinclair/typebox'
import { structuredPage, structuredRequest, type StructuredRequest } from '../../../../contracts/structured-search.ts'
import { storedView, viewCommand, viewPage, viewQuery, type ViewCommand, type ViewQuery } from '../../../../contracts/structured-views.ts'
import { listViews, saveView } from './views.ts'
import type { Access } from '../../records/store.ts'
import { attachSources, candidates } from './candidates.ts'
import { queryPage, searchScope } from './query.ts'

type Context = Access & { actor: { sessionId: string } }
type Authorized = <T>(req: FastifyRequest, work: (ctx: Context) => Promise<T>) => Promise<T>
const querystring = T.Object({}, { additionalProperties: false })

export function structuredSearchRoutes(app: FastifyInstance, scoped: Authorized) {
  const key = randomBytes(32)
  app.post<{ Body: ViewQuery }>('/search/views/list', {
    schema: { body: viewQuery, querystring, response: { 200: viewPage } },
  }, req => scoped(req, ({ db, actor }) => listViews(db, searchScope(key, actor), req.body)))

  app.post<{ Body: ViewCommand }>('/search/views', {
    schema: { body: viewCommand, querystring, response: { 201: storedView } },
  }, async (req, reply) => {
    const result = await scoped(req, ({ db }) => saveView(db, req.headers['idempotency-key'], req.body))
    return reply.code(201).send(result)
  })

  app.post<{ Body: StructuredRequest }>('/search/structured', {
    schema: { body: structuredRequest, querystring, response: { 200: structuredPage } },
  }, async (req, reply) => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    reply.raw.once('close', abort)
    try {
      return await scoped(req, async ({ db, actor }) => {
        const page = await queryPage(req.body, searchScope(key, actor), candidates(db, req.body.criteria, req.body.mode === 'original', controller.signal))
        controller.signal.throwIfAborted()
        await attachSources(db, page.items)
        return page
      })
    } finally { reply.raw.off('close', abort) }
  })
}
