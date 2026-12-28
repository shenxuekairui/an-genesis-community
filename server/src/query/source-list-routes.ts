import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { sourceListQuery, sourcePage } from '../../../contracts/source-catalog.ts'
import { invalid, type Access } from '../records/store.ts'
import { listLatest } from './source-catalog.ts'

// Across HTTP requests the transaction-local A06 cursor must never escape.
// Resume by ID only for this authenticated user and space. The process-local
// signing key intentionally expires pagination on a server restart.
const signingKey = randomBytes(32)
const query = T.Object({
  after: sourceListQuery.properties.after,
  limit: T.Optional(T.String({ pattern: '^(?:[1-9][0-9]?|100)$' })),
}, { additionalProperties: false })

function cursor({ actor }: Access, last: string) {
  const message = JSON.stringify(['sources', actor.id, actor.spaceId, last])
  return last + '.' + createHmac('sha256', signingKey).update(message).digest('base64url')
}

function boundary(ctx: Access, after: string | undefined) {
  if (after === undefined) return null
  const last = after.slice(0, 36)
  if (after.length !== 80 || !Check(id, last) ||
      !timingSafeEqual(Buffer.from(after), Buffer.from(cursor(ctx, last)))) throw invalid()
  return last
}

export function sourceListRoutes(app: FastifyInstance, scoped: <T>(req: FastifyRequest,
  work: (ctx: Access) => Promise<T>) => Promise<T>) {
  app.get<{ Querystring: Static<typeof query> }>('/sources', {
    schema: { querystring: query, response: { 200: sourcePage } },
  }, req => scoped(req, ctx => {
    const { after, limit } = req.query
    const start = boundary(ctx, after)
    return listLatest(ctx, start, Number(limit ?? 30), last => cursor(ctx, last))
  }))
}
