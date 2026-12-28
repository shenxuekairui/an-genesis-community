import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import type { Static } from '@sinclair/typebox'
import type { Pool, PoolClient } from 'pg'
import * as schema from '../../../contracts/identity.ts'
import { modelList } from '../../../contracts/model-preview.ts'
import { createDeployments, type Deployments } from '../ai/deployments.ts'
import { modelRoutes } from '../ai/routes.ts'
import type { ModelLimits } from '../jobs/model-routes.ts'
import { structuredSearchRoutes } from '../features/search/routes.ts'
import { catalogRoutes } from '../query/catalog-routes.ts'
import { recordRoutes } from '../records/routes.ts'
import { trashRoutes } from '../recovery/trash-routes.ts'
import { restoreRoutes } from '../recovery/restore-routes.ts'
import { backupRoutes, type BackupOptions } from '../recovery/backup-routes.ts'
import { exportRoutes } from '../exports/routes.ts'
import { workflowRoutes } from '../workflows/routes.ts'
import { sourceListRoutes } from '../query/source-list-routes.ts'
import { sourceRoutes } from '../sources/routes.ts'
import type { Storage } from '../sources/service.ts'
import { session } from '../../../contracts/core.ts'
import { transaction } from '../platform/database.ts'
import * as auth from './service.ts'
import { csrfToken, matchesCsrf, validToken } from './secrets.ts'

export type IdentityOptions = {
  backup?: BackupOptions, storage?: Storage, pool: Pool, origin: string, limits: auth.Limits, deployments?: Deployments
  modelLimits?: ModelLimits
}
const name = '__Host-eln'
const secure = { secure: true, httpOnly: true, path: '/', sameSite: 'lax' } as const
const limited = { rateLimit: { max: 20, timeWindow: 60_000 } }
const forbidden = () => new auth.Failure(403, 'FORBIDDEN')
type Target = { Params: Static<typeof schema.target> }

function credential(request: FastifyRequest): readonly [string, 'web' | 'device'] {
  const authorization = request.headers.authorization
  if (authorization !== undefined) {
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : undefined
    if (!validToken(token)) throw new auth.Failure(401, 'SESSION_EXPIRED')
    return [token, 'device'] as const
  }
  const raw = request.cookies[name]
  if (!validToken(raw)) throw new auth.Failure(401, 'SESSION_EXPIRED')
  const header = request.headers['x-csrf-token']
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    if (!matchesCsrf(raw, header)) throw forbidden()
  } else if (header !== undefined && !matchesCsrf(raw, header)) {
    throw new auth.Failure(401, 'SESSION_EXPIRED')
  }
  return [raw, 'web'] as const
}

export async function identityRoutes(app: FastifyInstance,
  { pool, origin, limits, storage, backup, deployments = createDeployments(), modelLimits }: IdentityOptions) {
  const url = new URL(origin)
  if (url.protocol !== 'https:' || url.origin !== origin) throw new Error('Require an exact HTTPS origin')
  await app.register(cookie)
  await app.register(rateLimit, { global: false })
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const deviceLogin = req.routeOptions.url === '/api/v1/device-sessions'
    if (deviceLogin || req.headers.authorization !== undefined) {
      if (req.headers.cookie !== undefined || req.headers.origin !== undefined ||
        req.headers.referer !== undefined || req.headers['x-csrf-token'] !== undefined ||
        Object.keys(req.headers).some(key => key.startsWith('sec-fetch-'))) throw forbidden()
      if (deviceLogin && req.headers.authorization !== undefined) throw forbidden()
      if (!deviceLogin && ['/api/v1/sessions', '/api/v1/password/reset', '/api/v1/invitations/claim']
        .includes(req.routeOptions.url ?? '') && req.method === 'POST') throw forbidden()
      return
    }
    if ((req.headers.cookie?.split(';').filter(part => part.trim().startsWith(name + '=')).length ?? 0) > 1) {
      throw forbidden()
    }
    if ((req.method !== 'GET' && req.method !== 'HEAD' || req.headers.origin !== undefined) &&
      req.headers.origin !== origin) throw forbidden()
    if (req.headers['sec-fetch-site'] === 'cross-site') throw forbidden()
  })
  app.addHook('preValidation', async req => {
    if (req.method !== 'PUT' && req.body !== undefined && !req.routeOptions.schema?.body) throw new auth.Failure(400, 'INVALID_INPUT')
  })
  app.setErrorHandler((error, request, reply) => {
    const status = (error as { statusCode?: number }).statusCode
    const problem = error instanceof auth.Failure ? error :
      status === 429 ? new auth.Failure(429, 'RATE_LIMITED') :
        status && status >= 400 && status < 500 ? new auth.Failure(400, 'INVALID_INPUT') :
          new auth.Failure(503, 'TEMPORARY_FAILURE')
    reply.header('Cache-Control', 'no-store').code(problem.status).send({ error: {
      code: problem.message, requestId: request.id, retryable: [429, 503].includes(problem.status),
      message: problem.status === 401 ? '请重新登录原账号' : problem.status === 429 ? '操作过于频繁，请稍后重试' :
        problem.status === 503 ? '服务暂不可用，请稍后重试' : '请求未完成，请检查输入和权限',
      ...(problem.details ? { details: problem.details } : {}),
    } })
  })

  app.get('/models', { schema: { response: { 200: modelList } } },
    req => auth.authorized(pool, ...credential(req), async () => deployments.list()))

  let models: ReturnType<typeof modelRoutes> | undefined
  if (storage) {
    models = modelRoutes(app, (req, work) => auth.authorized(pool, ...credential(req), work),
      storage, deployments, modelLimits)
    const scoped = <T>(req: FastifyRequest, work: (db: PoolClient, actor: { id: string, spaceId: string, sessionId: string }) => Promise<T>) =>
      auth.authorized(pool, ...credential(req), async (db, actor) => {
        await auth.enterBusiness(db)
        return work(db, actor)
      })
    sourceRoutes(app, storage, scoped)
    trashRoutes(app, (req, work) => scoped(req, (db, actor) => work({ db, actor, storage })))
    if (backup) backupRoutes(app, backup, (req, work) => scoped(req, (db, actor) => work({ db, actor, storage })))
    if (backup?.restore) restoreRoutes(app, backup, backup.restore, storage,
      (req, work) => auth.authorized(pool, ...credential(req), work))
    catalogRoutes(app, (req, work) => scoped(req, (db, actor) => work({ db, actor, storage })))
    structuredSearchRoutes(app, (req, work) => scoped(req, (db, actor) => work({ db, actor, storage })))
    for (const register of [recordRoutes, workflowRoutes, exportRoutes, sourceListRoutes]) {
      register(app, (req, work) => scoped(req, (db, actor) => work({ db, actor, storage })))
    }
  }

  async function establish(reply: FastifyReply, work: (db: PoolClient) => ReturnType<typeof auth.login>) {
    const { token, view } = await transaction(pool, async db => {
      const { actor, token } = await work(db)
      return { token, view: await auth.sessionView(db, actor, limits, deployments) }
    })
    reply.setCookie(name, token, { ...secure, maxAge: 7 * 86400 }).header('X-CSRF-Token', csrfToken(token))
    return view
  }

  app.post<{ Body: schema.Credentials }>('/device-sessions', {
    schema: { body: schema.credentials, response: { 201: schema.deviceReceipt } }, config: limited,
  }, async (req, reply) => {
    const result = await transaction(pool, async db => {
      const { actor, token, expiresAt } = await auth.login(db, req.body, 'device')
      return { token, expiresAt, session: await auth.sessionView(db, actor, limits, deployments) }
    })
    return reply.code(201).send(result)
  })

  app.post<{ Body: schema.Credentials }>('/sessions', {
    schema: { body: schema.credentials, response: { 200: session } }, config: limited,
  }, (req, reply) => establish(reply, db => auth.login(db, req.body, 'web')))
  app.post<{ Body: schema.Claim }>('/invitations/claim', {
    schema: { body: schema.claim, response: { 201: session } }, config: limited,
  }, (req, reply) => establish(reply.code(201), db => auth.claim(db, req.body)))
  app.get('/session', { schema: { response: { 200: session } } }, async (req, reply) => {
    const [token, kind] = credential(req)
    const view = await auth.authorized(pool, token, kind, (db, actor) => auth.sessionView(db, actor, limits, deployments))
    if (kind === 'web') reply.header('X-CSRF-Token', csrfToken(token))
    return view
  })
  app.get('/sessions', { schema: { response: { 200: schema.sessionList } } },
    req => auth.authorized(pool, ...credential(req), auth.sessions))
  app.post('/sessions/logout', async (req, reply) => {
    const sessionId = await auth.authorized(pool, ...credential(req), async (db, actor) => {
      await auth.revoke(db, actor, actor.sessionId)
      return actor.sessionId
    })
    models?.revoke(sessionId)
    if (req.headers.authorization === undefined) reply.clearCookie(name, secure)
    return reply.code(204).send()
  })
  app.post<Target>('/sessions/:id/revoke', { schema: { params: schema.target } }, async (req, reply) => {
    await auth.authorized(pool, ...credential(req), (db, actor) => auth.revoke(db, actor, req.params.id))
    models?.revoke(req.params.id)
    return reply.code(204).send()
  })
  app.get('/invitations', { schema: { response: { 200: schema.invitationList } } },
    req => auth.authorized(pool, ...credential(req), auth.invitations))
  app.post<{ Body: Static<typeof schema.invitation> }>('/invitations', {
    schema: { body: schema.invitation, response: { 201: schema.invitationReceipt } }, config: limited,
  }, async (req, reply) => {
    const result = await auth.authorized(pool, ...credential(req),
      (db, actor) => auth.invite(db, actor, req.body.expiresInDays ?? limits.inviteDays))
    return reply.code(201).send(result)
  })
  app.post<Target>('/invitations/:id/revoke', { schema: { params: schema.target } }, async (req, reply) => {
    await auth.authorized(pool, ...credential(req), (db, actor) => auth.revokeInvitation(db, actor, req.params.id))
    return reply.code(204).send()
  })
  app.post<{ Body: Static<typeof schema.change> }>('/password/change', {
    schema: { body: schema.change }, config: limited,
  }, async (req, reply) => {
    const spaceId = await auth.authorized(pool, ...credential(req),
      (db, actor) => auth.changePassword(db, actor, req.body.oldPassword, req.body.newPassword))
    models?.settings(spaceId, Infinity)
    return reply.code(204).send()
  })
  app.post<{ Body: Static<typeof schema.reset> }>('/password/reset', {
    schema: { body: schema.reset }, config: limited,
  }, async (req, reply) => {
    const spaceId = await transaction(pool, db => auth.resetPassword(db, req.body.token, req.body.newPassword))
    models?.settings(spaceId, Infinity)
    return reply.code(204).send()
  })
  const response = { 200: schema.preferences }
  app.get('/preferences', { schema: { response } },
    req => auth.authorized(pool, ...credential(req), auth.preferences))
  app.patch<{ Body: schema.EditPreferences }>('/preferences', {
    schema: { body: schema.editPreferences, response },
  }, async req => {
    const key = req.headers['idempotency-key']
    if (typeof key !== 'string' || !new RegExp(schema.id.pattern!).test(key)) {
      throw new auth.Failure(400, 'INVALID_INPUT')
    }
    const { spaceId, saved } = await auth.authorized(pool, ...credential(req), async (db, actor) => ({
      spaceId: actor.spaceId, saved: await auth.preferences(db, actor, req.body, key, deployments),
    }))
    models?.settings(spaceId, saved.version)
    return saved
  })
}
