import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id, target } from '../../../contracts/identity.ts'
import {
  createWorkflow, editWorkflow, workflowDetail, workflowReceipt, workflowList, type WorkflowList,
  isCreateWorkflow, isEditWorkflow, type CreateWorkflow, type EditWorkflow,
} from '../../../contracts/workflows.ts'
import { command, invalid, type Access, type Context } from '../records/store.ts'
import { processSnapshot } from '../../../contracts/process.ts'
import { pinnedMarkdown } from '../exports/pinned-markdown.ts'
import { create, patch, read } from './store.ts'
import { saveMethod, startPlan } from '../../../contracts/workflow-method.ts'
import { methodMarkdown, newPlan, saveWorkflowMethod } from './methods.ts'

type Target = { Params: Static<typeof target> }
const noQuery = T.Object({}, { additionalProperties: false })
const versionQuery = T.Object({
  version: T.Optional(T.String({ pattern: '^[1-9][0-9]{0,9}$' })),
}, { additionalProperties: false })

export function workflowRoutes(app: FastifyInstance, scoped: <T>(req: FastifyRequest,
  work: (ctx: Access) => Promise<T>) => Promise<T>) {
  function write(req: FastifyRequest, route: string, input: object, work: (ctx: Context) => Promise<object>) {
    return scoped(req, access => {
      const operation = req.headers['idempotency-key']
      if (!Check(id, operation)) throw invalid()
      const ctx = { ...access, operation }
      return command(ctx, route, input, () => work(ctx))
    })
  }

  app.post<{ Body: CreateWorkflow }>('/workflows', {
    schema: { body: createWorkflow, querystring: noQuery, response: { 201: workflowReceipt } },
  }, async (req, reply) => {
    if (!isCreateWorkflow(req.body)) throw invalid()
    const receipt = await write(req, 'POST /workflows', req.body, ctx => create(ctx, req.body))
    return reply.code(201).send(receipt)
  })

  app.post<Target & { Body: Static<typeof saveMethod> }>('/workflows/:id/methods', {
    schema: { params: target, body: saveMethod, querystring: noQuery, response: { 201: workflowReceipt } },
  }, async (req, reply) => {
    const receipt = await write(req, 'POST /workflows/' + req.params.id + '/methods', req.body,
      ctx => saveWorkflowMethod(ctx, req.params.id, req.body))
    return reply.code(201).send(receipt)
  })

  app.post<Target & { Body: Static<typeof startPlan> }>('/workflows/:id/plans', {
    schema: { params: target, body: startPlan, querystring: noQuery, response: { 201: workflowReceipt } },
  }, async (req, reply) => {
    const receipt = await write(req, 'POST /workflows/' + req.params.id + '/plans', req.body,
      ctx => newPlan(ctx, req.params.id, req.body.version, req.body.groups))
    return reply.code(201).send(receipt)
  })

  app.get<Target & { Querystring: { version: string } }>('/workflows/:id/template', {
    schema: { params: target, querystring: T.Required(versionQuery),
      response: { 200: T.Object({ markdown: T.String() }, { additionalProperties: false }) } },
  }, req => scoped(req, async ({ db }) => {
    const version = Number(req.query.version)
    if (!Check(workflowReceipt.properties.version, version)) throw invalid()
    return methodMarkdown(await read(db, req.params.id, version))
  }))

  app.get('/workflows', {
    schema: { querystring: noQuery, response: { 200: workflowList } },
  }, req => scoped(req, async ({ db }) => {
    const { rows } = await db.query<WorkflowList['items'][number]>(`SELECT workflow_id AS "workflowId",
        version, code, title FROM (
      SELECT DISTINCT ON (workflow_id) workflow_id, version, code, snapshot->>'title' AS title, committed_at
      FROM workflow_versions WHERE space_id=current_space()
      ORDER BY workflow_id, version DESC
    ) heads ORDER BY committed_at DESC, workflow_id`)
    return { items: rows }
  }))

  // Use the same authorized, pinned revisions and evidence for the timeline and export.
  app.get<Target & { Querystring: { version: string } }>('/workflows/:id/process', {
    schema: { params: target, querystring: T.Required(versionQuery), response: { 200: processSnapshot.anyOf[1] } },
  }, req => scoped(req, async access => {
    const version = Number(req.query.version)
    if (!Check(workflowReceipt.properties.version, version)) throw invalid()
    const { snapshot } = await pinnedMarkdown(access, { scope: 'workflow', id: req.params.id, version })
    if (snapshot.scope !== 'workflow') throw invalid()
    return snapshot
  }))

  app.get<Target & { Querystring: Static<typeof versionQuery> }>('/workflows/:id', {
    schema: { params: target, querystring: versionQuery, response: { 200: workflowDetail } },
  }, req => scoped(req, async ({ db }) => {
    const version = req.query.version === undefined ? undefined : Number(req.query.version)
    if (version !== undefined && !Check(workflowReceipt.properties.version, version)) throw invalid()
    return read(db, req.params.id, version)
  }))

  app.patch<Target & { Body: EditWorkflow }>('/workflows/:id', {
    schema: { params: target, body: editWorkflow, querystring: noQuery, response: { 200: workflowReceipt } },
  }, req => {
    if (!isEditWorkflow(req.body)) throw invalid()
    const workflowId = req.params.id
    return write(req, 'PATCH /workflows/' + workflowId, req.body, ctx => patch(ctx, workflowId, req.body))
  })
}
