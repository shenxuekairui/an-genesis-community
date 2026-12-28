import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { modelPreview, previewRequest, type PreviewRequest } from '../../../contracts/model-preview.ts'
import { Failure, preferences } from '../identity/service.ts'
import type { Storage } from '../sources/service.ts'
import type { Deployments } from './deployments.ts'
import { selectedMaterials } from './materials.ts'
import { authorizePreview } from './policy.ts'
import { previewStore } from './previews.ts'
import { jobRoutes, type ModelLimits } from '../jobs/model-routes.ts'

export type ModelActor = {
  id: string, spaceId: string, sessionId: string, canInvite: boolean, sessionDeadline: number
}
export type ModelAccess = <T>(req: FastifyRequest,
  work: (db: PoolClient, actor: ModelActor) => Promise<T>) => Promise<T>

export function modelRoutes(app: FastifyInstance, access: ModelAccess, storage: Storage, registry: Deployments,
  limits?: ModelLimits) {
  const tickets = previewStore()
  const sweep = setInterval(tickets.prune, 30000)
  sweep.unref()
  app.addHook('onClose', async () => {
    clearInterval(sweep)
    tickets.clear()
  })
  app.post<{ Body: PreviewRequest }>('/ai/previews', {
    schema: { body: previewRequest, response: { 200: modelPreview } },
  }, async (req, reply) => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    reply.raw.once('close', abort)
    try {
      return await access(req, async (db, actor) => {
        tickets.discard(actor.sessionId)
        const pref = await preferences(db, actor)
        const authority = authorizePreview(registry, { ...actor, userId: actor.id }, pref, req.body)
        if (!authority) throw new Failure(400, 'INVALID_INPUT')
        try {
          const reader = await selectedMaterials(db, actor.spaceId, storage, req.body)
          const preview = await tickets.prepare(authority, req.body, reader,
            AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]))
          if (performance.now() >= actor.sessionDeadline) {
            tickets.discard(actor.sessionId)
            throw new Error('PREVIEW_UNAVAILABLE')
          }
          return preview
        } catch {
          throw new Failure(400, 'INVALID_INPUT')
        }
      })
    } finally {
      reply.raw.off('close', abort)
    }
  })
  return jobRoutes(app, access, storage, registry, tickets, limits)
}
