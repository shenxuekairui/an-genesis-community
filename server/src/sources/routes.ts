import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Static } from '@sinclair/typebox'
import type { PoolClient } from 'pg'
import type { Readable } from 'node:stream'
import { createSource, sourceReceipt, type CreateSource } from '../../../contracts/core.ts'
import { id, target } from '../../../contracts/identity.ts'
import { slot, sourceDetail, sourceVersion, versionQuery, type SourceVersion } from '../../../contracts/sources.ts'
import { Failure } from '../identity/service.ts'
import * as sources from './service.ts'

type Target = { Params: Static<typeof target> }
type Scoped = <T>(req: FastifyRequest, work: (db: PoolClient, actor: {
  id: string, spaceId: string
}) => Promise<T>) => Promise<T>

function key(req: FastifyRequest) {
  const value = req.headers['idempotency-key']
  if (typeof value !== 'string' || !new RegExp(id.pattern!).test(value)) throw new Failure(400, 'INVALID_INPUT')
  return value
}

export function sourceRoutes(app: FastifyInstance, storage: sources.Storage, scoped: Scoped) {
  app.addHook('preHandler', async req => {
    if (!req.routeOptions.url?.startsWith('/api/v1/sources') || req.method !== 'POST') return
    // After closed schema validation this is a bounded tree. PostgreSQL JSONB cannot store NUL or lone surrogates.
    const invalid = (value: unknown): boolean => typeof value === 'string'
      ? /[\u0000\ud800-\udfff]/u.test(value)
      : Boolean(value && typeof value === 'object' && Object.values(value).some(invalid))
    if (invalid(req.body)) throw new Failure(400, 'INVALID_INPUT')
  })
  app.addContentTypeParser('application/octet-stream', (request, payload, done) => {
    if (request.method !== 'PUT') return done(new Failure(400, 'INVALID_INPUT'))
    done(null, payload)
  })
  app.post<{ Body: CreateSource }>('/sources', {
    schema: { body: createSource, response: { 201: sourceReceipt } },
  }, async (req, reply) => {
    const result = await scoped(req, (db, actor) => sources.create(db, actor, key(req), req.body, storage))
    return reply.code(201).send(result)
  })
  app.post<Target & { Body: SourceVersion }>('/sources/:id/versions', {
    schema: { params: target, body: sourceVersion, response: { 201: sourceReceipt } },
  }, async (req, reply) => {
    const result = await scoped(req, (db, actor) => sources.revise(db, actor, key(req), req.params.id, req.body, storage))
    return reply.code(201).send(result)
  })
  for (const full of [true, false]) {
    app.get<Target & { Querystring: Static<typeof versionQuery> }>(full ? '/sources/:id' : '/sources/:id/receipt', {
      schema: { params: target, querystring: versionQuery, response: { 200: full ? sourceDetail : sourceReceipt } },
    }, req => scoped(req, async (db, actor) => {
      const version = req.query.version ? Number(req.query.version) : undefined
      const view = await sources.detail(db, req.params.id, version)
      await sources.reconcile(db, actor, view, storage)
      if (full) return view
      return { sourceId: view.sourceId, version: view.version, files: view.files }
    }))
  }
  app.put<{ Params: Static<typeof slot>, Body: Readable }>('/sources/:id/files/:fileId', {
    schema: { params: slot, response: { 200: sourceReceipt } },
  }, async req => {
    if (req.headers['content-type'] !== 'application/octet-stream' || !req.body?.iterator) {
      throw new Failure(400, 'INVALID_INPUT')
    }
    req.raw.setTimeout?.(60_000, () => req.raw.destroy())
    try {
      return await scoped(req, (db, actor) => sources.upload(db, actor, key(req), req.params.id, req.params.fileId,
        req.body.iterator({ destroyOnReturn: false }), storage))
    } finally {
      req.body.resume()
    }
  })
  for (const preview of [true, false]) {
    app.get<Target>(preview ? '/files/:id/thumbnail' : '/files/:id/content', {
      schema: { params: target },
    }, async (req, reply) => {
      const bytes = await scoped(req, (db, actor) => sources.download(db, actor, req.params.id, preview, storage))
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
      if (!preview) reply.header('Content-Disposition', 'attachment')
      return reply.type(preview ? 'image/jpeg' : 'application/octet-stream').send(bytes)
    })
  }
}
