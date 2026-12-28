import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { calendarQuery, catalogRecords, moveFolderRecord, searchQuery } from '../../../contracts/catalog-query.ts'
import { id } from '../../../contracts/identity.ts'
import { folder } from '../../../contracts/catalog.ts'
import { CatalogFeatureError, createCatalogService, type CatalogService } from '../features/catalog/index.ts'
import { Failure } from '../identity/service.ts'
import { catalog } from '../records/catalog.ts'
import { command, invalid, type Access } from '../records/store.ts'
import { withSourceCatalog } from './source-catalog.ts'

type Context = Access & { actor: { sessionId: string } }
type Authorized = <T>(req: FastifyRequest, work: (ctx: Context) => Promise<T>) => Promise<T>

// A failed move may include an intermediate link that rolls back with the
// transaction. Only expose the persisted conflict snapshot for reloading.
function conflict(error: CatalogFeatureError) {
  if (error.status !== 409 || error.code !== 'VERSION_CONFLICT' ||
      !error.details || typeof error.details !== 'object') return
  const { targetId, baseVersion, currentVersion, current } = error.details as Record<string, unknown>
  if (!Check(folder, current) || current.id !== targetId || current.version !== currentVersion ||
      !Check(moveFolderRecord.properties.fromBaseVersion, baseVersion)) return
  return { targetId, baseVersion, currentVersion, current, base: null, actions: ['reload'] }
}

export function catalogRoutes(app: FastifyInstance, scoped: Authorized) {
  // Stable across transactions, invalid after restarting this application.
  const cursorSecret = randomBytes(32)
  function query<T>(req: FastifyRequest, work: (service: CatalogService, ctx: Context) => Promise<T>) {
    return scoped(req, ctx => withSourceCatalog(ctx, async sources => {
      const { db, actor } = ctx
      const service = createCatalogService({
        catalog: catalog(db, actor.spaceId), sources, cursorSecret,
        scopeBinding: actor.spaceId + '/' + actor.sessionId,
      })
      try {
        return await work(service, ctx)
      } catch (error) {
        // Propagate through the transaction so a partially executed move rolls back.
        if (!(error instanceof CatalogFeatureError)) throw error
        throw new Failure(error.status, error.code, conflict(error))
      }
    }))
  }

  app.post<{ Body: Static<typeof searchQuery> }>('/search', { schema: { body: searchQuery } },
    req => query(req, service => service.search(req.body)))
  app.get<{ Querystring: Static<typeof calendarQuery> }>('/calendar', { schema: { querystring: calendarQuery } },
    req => query(req, service => {
      const { includeUndated, ...range } = req.query
      return service.getCalendar({ ...range, includeUndated: includeUndated === undefined ? undefined : includeUndated === 'true' })
    }))
  app.get<{ Querystring: Static<typeof catalogRecords> }>('/catalog/records', { schema: { querystring: catalogRecords } },
    req => query(req, service => {
      const { limit, ...criteria } = req.query
      return service.listRecords({ ...criteria, limit: limit === undefined ? undefined : Number(limit) })
    }))
  app.post<{ Body: Static<typeof moveFolderRecord> }>('/folders/move', { schema: { body: moveFolderRecord } },
    req => query(req, (service, ctx) => {
      const operation = req.headers['idempotency-key']
      if (!Check(id, operation)) throw invalid()
      return command({ ...ctx, operation }, 'POST /api/v1/folders/move', req.body,
        () => service.moveRecordBetweenFolders(req.body))
    }))
}
