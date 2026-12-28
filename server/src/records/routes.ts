import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { Type as T, type Static } from '@sinclair/typebox'
import { id, target } from '../../../contracts/identity.ts'
import { folderCommand, type FolderCommand } from '../../../contracts/catalog.ts'
import {
  linkSource, recordCommand, recordReceipt, restore, undo, type RecordCommand, type Undo,
} from '../../../contracts/records.ts'
import {
  bindingDetail, createWithBindings, patchWithBindings, type CreateWithBindings, type PatchWithBindings,
} from '../../../contracts/record-bindings.ts'
import { bindingDetails } from '../fields/revisions.ts'
import { copyPlan } from '../templates/copy.ts'
import { sampleTracePort } from '../lineage/sample-trace.ts'
import { createTraceService, TraceFeatureError, type ReverseTraceProjection } from '../features/trace/index.ts'
import { traceRef, traceSnapshot } from '../../../contracts/trace.ts'
import { command, create, history, invalid, missing, patch, read, type Access, type Context } from './store.ts'
import { impact, organize, restoreRevision, undoRevision } from './commands.ts'
import { catalog } from './catalog.ts'
import { detail } from '../sources/service.ts'
import { Failure } from '../identity/service.ts'
import { fieldVersion, writeField, type WriteField } from '../../../contracts/field-definition.ts'
import { fieldPage, fieldQuery as fieldListQuery, type FieldQuery } from '../../../contracts/field-catalog.ts'
import { listFields, readField, saveField } from '../fields/store.ts'
import { templatePage, templateQuery, type TemplateQuery } from '../../../contracts/template-catalog.ts'
import { templateVersion, writeTemplate, type WriteTemplate } from '../../../contracts/template-version.ts'
import { listTemplates, readTemplate, saveTemplate } from '../templates/store.ts'
import { installStarter, type InstallStarter } from '../../../contracts/starter-install.ts'
import { installStarterTemplate } from '../batches/starter.ts'
import {
  sampleCommand, sampleEvent, samplePage, sampleQuery, sampleState, type SampleCommand, type SampleQuery,
} from '../../../contracts/samples.ts'
import { sampleUse, sampleUseCommand, sampleUsePage, type SampleUseCommand } from '../../../contracts/run-samples.ts'
import { measurement, measurementCommand, measurementPage, type MeasurementCommand } from '../../../contracts/measurements.ts'
import { analysisCommand, analysisEvent, analysisHistory, analysisPage, analysisQuery,
  type AnalysisCommand, type AnalysisQuery } from '../../../contracts/analyses.ts'
import { analysisDetail, listAnalyses, saveAnalysis } from '../lineage/analyses.ts'
import { listMeasurements, readMeasurement, saveMeasurement } from '../lineage/measurements.ts'
import { listUses, saveUse } from '../lineage/run-samples.ts'
import { listSamples, readSample, readSampleEvent, saveSampleEvent } from '../lineage/store.ts'
import {
  batchPreview, batchPreviewRequest, batchReceipt, newBatchWrite, type BatchPreviewRequest, type NewBatchWrite,
} from '../../../contracts/batches.ts'
import { saveBatchGroup } from '../batches/ledger.ts'
import { undoSelection, undoImpact, undoBatch, undoneBatch, type UndoSelection, type UndoBatch } from '../../../contracts/batch-undo.ts'
import { previewUndo, undoGroup } from '../batches/undo-preview.ts'
import { reportRoutes } from '../reports/routes.ts'
import { previewBatch } from '../batches/preview.ts'
import { executePlansReceipt, executePlansRequest, type ExecutePlansRequest } from '../../../contracts/execute-plans.ts'
import { executePlans, verifyExecutedPlans } from '../batches/execute-plans.ts'
import { upholdInput, type UpholdRequest } from '../../../contracts/review-uphold.ts'
import { disputeField, upholdField } from '../review/uphold.ts'

type Target = { Params: Static<typeof target> }
const maxTraceBytes = 4 * 1024 * 1024

// A path may repeat a long state or a shared analysis input many times.
// Stop early on string data alone, then enforce the exact encoded wire size.
function encodeProjection(projection: ReverseTraceProjection) {
  let remaining = maxTraceBytes
  const json = JSON.stringify(projection, (_, value) => {
    if (typeof value === 'string') remaining -= Buffer.byteLength(value)
    if (remaining < 0) throw new Failure(413, 'FILE_TOO_LARGE')
    return value
  })
  if (Buffer.byteLength(json) > maxTraceBytes) throw new Failure(413, 'FILE_TOO_LARGE')
  return Buffer.from(json)
}

const listQuery = T.Object({
  folderId: T.Optional(id), after: T.Optional(T.String({ minLength: 1, maxLength: 1024 })),
  limit: T.Optional(T.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })),
}, { additionalProperties: false })

export function recordRoutes(app: FastifyInstance, scoped: <T>(req: FastifyRequest,
  work: (ctx: Access) => Promise<T>) => Promise<T>) {
  function write(req: FastifyRequest, work: (ctx: Context) => Promise<object>,
    verify?: (ctx: Context, result: object) => Promise<void>) {
    return scoped(req, async ctx => {
      const operation = req.headers['idempotency-key']
      if (typeof operation !== 'string' || !new RegExp(id.pattern!).test(operation)) throw invalid()
      const input = req.body as object
      const bad = (value: unknown): boolean => typeof value === 'string'
        ? /[\u0000\ud800-\udfff]/u.test(value)
        : Boolean(value && typeof value === 'object' && Object.values(value).some(bad))
      if (bad(input)) throw invalid()
      const route = req.method + ' ' + req.url.split('?')[0]
      const current = { ...ctx, operation }
      const result = await command(current, route, input, () => work(current))
      if (verify) await verify(current, result)
      return result
    })
  }

  // Explicit human review remains available without a configured model.
  // The service owns its parent operation and the child K3 edit.
  for (const [path, decide] of [['/review/uphold', upholdField], ['/review/dispute', disputeField]] as const) {
    app.post<{ Body: UpholdRequest }>(path, {
      schema: { body: upholdInput, querystring: T.Object({}, { additionalProperties: false }),
        response: { 200: recordReceipt } },
    }, req => scoped(req, ctx => {
      const operation = req.headers['idempotency-key']
      if (typeof operation !== 'string') throw invalid()
      return decide({ ...ctx, operation }, req.body)
    }))
  }

  reportRoutes(app, scoped, write)

  app.post<{ Body: BatchPreviewRequest }>('/batches/preview', {
    schema: { body: batchPreviewRequest, querystring: T.Object({}, { additionalProperties: false }),
      response: { 200: batchPreview } },
  }, req => scoped(req, ctx => previewBatch(ctx.db, req.body)))

  app.post<{ Body: UndoSelection }>('/batches/undo-preview', {
    schema: { body: undoSelection, querystring: T.Object({}, { additionalProperties: false }),
      response: { 200: undoImpact } },
  }, req => scoped(req, ctx => previewUndo(ctx.db, req.body)))

  app.post<{ Body: UndoBatch }>('/batches/undo', {
    schema: { body: undoBatch, querystring: T.Object({}, { additionalProperties: false }),
      response: { 201: undoneBatch } },
  }, async (req, reply) => {
    const result = await write(req, ctx => undoGroup(ctx, req.body))
    return reply.code(201).send(result)
  })

  app.post<{ Body: NewBatchWrite }>('/batches', {
    schema: { body: newBatchWrite, querystring: T.Object({}, { additionalProperties: false }),
      response: { 201: batchReceipt } },
  }, async (req, reply) => {
    const result = await write(req, ctx => saveBatchGroup(ctx, req.body))
    return reply.code(201).send(result)
  })

  app.post<{ Body: ExecutePlansRequest }>('/batches/execute-plans', {
    schema: { body: executePlansRequest, querystring: T.Object({}, { additionalProperties: false }),
      response: { 201: executePlansReceipt } },
  }, async (req, reply) => {
    const result = await write(req, ctx => executePlans(ctx, req.body),
      (ctx, receipt) => verifyExecutedPlans(ctx, req.body, receipt))
    return reply.code(201).send(result)
  })

  app.post<{ Body: WriteField }>('/field-definitions', {
    schema: { body: writeField, querystring: T.Object({}, { additionalProperties: false }), response: { 201: fieldVersion } },
  }, async (req, reply) => {
    const result = await write(req, ctx => saveField(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.get<{ Querystring: FieldQuery }>('/field-definitions', {
    schema: { querystring: fieldListQuery, response: { 200: fieldPage } },
  }, req => scoped(req, ctx => listFields(ctx.db, req.query)))
  const versionQuery = T.Object({
    version: T.Optional(T.String({ pattern: '^[1-9][0-9]{0,9}$' })),
  }, { additionalProperties: false })
  app.get<Target & { Querystring: Static<typeof versionQuery> }>('/field-definitions/:id', {
    schema: { params: target, querystring: versionQuery, response: { 200: fieldVersion } },
  }, req => scoped(req, ctx => readField(ctx.db, req.params.id,
    req.query.version === undefined ? undefined : Number(req.query.version))))

  // Listen before waiting for the account lock. The port checks this signal
  // between queries and while verifying chunks of managed originals.
  async function scopedTrace<T>(req: FastifyRequest, raw: FastifyReply['raw'],
    work: (ctx: Access, signal: AbortSignal) => Promise<T>) {
    const cancel = new AbortController()
    const abort = () => { if (!raw.writableFinished) cancel.abort() }
    raw.once('close', abort)
    try {
      if (raw.destroyed || raw.closed) abort()
      cancel.signal.throwIfAborted()
      const result = await scoped(req, ctx => {
        cancel.signal.throwIfAborted()
        return work(ctx, cancel.signal)
      })
      cancel.signal.throwIfAborted()
      return result
    } finally {
      raw.off('close', abort)
    }
  }

  const traceParams = T.Pick(traceRef, ['kind', 'id'], { additionalProperties: false })
  const traceQuery = T.Object({ version: T.String({ pattern: '^[1-9][0-9]{0,9}$' }) }, { additionalProperties: false })
  app.get<{ Params: Static<typeof traceParams>, Querystring: Static<typeof traceQuery> }>('/trace/:kind/:id', {
    schema: { params: traceParams, querystring: traceQuery, response: { 200: traceSnapshot } },
  }, (req, reply) => scopedTrace(req, reply.raw, async (ctx, signal) => {
    const version = Number(req.query.version)
    if (!Number.isInteger(version) || version < 1 || version > 2147483647) throw invalid()
    const graph = await sampleTracePort(ctx.db, ctx.storage).read({ ...req.params, version }, signal)
    if (!graph) throw missing()
    return graph
  }))
  app.get<{ Params: Static<typeof traceParams>, Querystring: Static<typeof traceQuery> }>('/reverse-trace/:kind/:id', {
    schema: { params: traceParams, querystring: traceQuery },
  }, async (req, reply) => {
    const projection = await scopedTrace(req, reply.raw, async (ctx, signal) => {
      const version = Number(req.query.version)
      if (!Number.isInteger(version) || version < 1 || version > 2147483647) throw invalid()
      const service = createTraceService({ port: sampleTracePort(ctx.db, ctx.storage), maxPaths: 32, maxDepth: 24 })
      try {
        return await service.queryReverseTrace({ ...req.params, version }, signal)
      } catch (error) {
        if (!(error instanceof TraceFeatureError)) throw error
        if (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND') throw missing()
        throw new Failure(error.status, error.code)
      }
    })
    return reply.type('application/json; charset=utf-8').send(encodeProjection(projection))
  })

  app.post<{ Body: AnalysisCommand }>('/analysis-events', {
    schema: { body: analysisCommand, querystring: T.Object({}, { additionalProperties: false }), response: { 201: analysisEvent } },
  }, async (req, reply) => {
    const result = await write(req, ctx => saveAnalysis(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.get<Target & { Querystring: AnalysisQuery }>('/analyses/:id', {
    schema: { params: target, querystring: analysisQuery, response: { 200: analysisHistory } },
  }, req => scoped(req, ctx => analysisDetail(ctx.db, req.params.id, req.query)))
  app.get<Target & { Querystring: SampleQuery }>('/records/:id/analyses', {
    schema: { params: target, querystring: sampleQuery, response: { 200: analysisPage } },
  }, req => scoped(req, ctx => listAnalyses(ctx.db, req.params.id, req.query)))

  app.post<{ Body: MeasurementCommand }>('/measurements', {
    schema: { body: measurementCommand, querystring: T.Object({}, { additionalProperties: false }), response: { 201: measurement } },
  }, async (req, reply) => {
    const result = await write(req, ctx => saveMeasurement(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.get<Target>('/measurements/:id', {
    schema: { params: target, querystring: T.Object({}, { additionalProperties: false }), response: { 200: measurement } },
  }, req => scoped(req, ctx => readMeasurement(ctx.db, req.params.id)))
  app.get<Target & { Querystring: SampleQuery }>('/records/:id/measurements', {
    schema: { params: target, querystring: sampleQuery, response: { 200: measurementPage } },
  }, req => scoped(req, ctx => listMeasurements(ctx.db, req.params.id, req.query)))

  app.post<{ Body: SampleUseCommand }>('/run-samples', {
    schema: { body: sampleUseCommand, querystring: T.Object({}, { additionalProperties: false }), response: { 201: sampleUse } },
  }, async (req, reply) => {
    const result = await write(req, ctx => saveUse(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.get<Target & { Querystring: SampleQuery }>('/records/:id/samples', {
    schema: { params: target, querystring: sampleQuery, response: { 200: sampleUsePage } },
  }, req => scoped(req, ctx => listUses(ctx.db, req.params.id, req.query)))

  app.post<{ Body: SampleCommand }>('/sample-events', {
    schema: { body: sampleCommand, querystring: T.Object({}, { additionalProperties: false }), response: { 201: sampleEvent } },
  }, async (req, reply) => {
    const result = await write(req, ctx => saveSampleEvent(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.get<Target>('/sample-events/:id', {
    schema: { params: target, querystring: T.Object({}, { additionalProperties: false }), response: { 200: sampleEvent } },
  }, req => scoped(req, ctx => readSampleEvent(ctx.db, req.params.id)))
  app.get<{ Querystring: SampleQuery }>('/samples', {
    schema: { querystring: sampleQuery, response: { 200: samplePage } },
  }, req => scoped(req, ctx => listSamples(ctx.db, req.query)))
  app.get<Target & { Querystring: Static<typeof versionQuery> }>('/samples/:id', {
    schema: { params: target, querystring: versionQuery, response: { 200: sampleState } },
  }, req => scoped(req, ctx => readSample(ctx.db, req.params.id,
    req.query.version === undefined ? undefined : Number(req.query.version))))

  app.post<{ Body: InstallStarter }>('/record-templates/starters', {
    schema: { body: installStarter, querystring: T.Object({}, { additionalProperties: false }), response: { 201: templateVersion } },
  }, async (req, reply) => {
    const result = await write(req, ctx => installStarterTemplate(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.post<{ Body: WriteTemplate }>('/record-templates', {
    schema: { body: writeTemplate, querystring: T.Object({}, { additionalProperties: false }), response: { 201: templateVersion } },
  }, async (req, reply) => {
    const result = await write(req, ctx => saveTemplate(ctx, req.body))
    return reply.code(201).send(result)
  })
  app.get<{ Querystring: TemplateQuery }>('/record-templates', {
    schema: { querystring: templateQuery, response: { 200: templatePage } },
  }, req => scoped(req, ctx => listTemplates(ctx.db, req.query)))
  app.get<Target & { Querystring: Static<typeof versionQuery> }>('/record-templates/:id', {
    schema: { params: target, querystring: versionQuery, response: { 200: templateVersion } },
  }, req => scoped(req, ctx => readTemplate(ctx.db, req.params.id,
    req.query.version === undefined ? undefined : Number(req.query.version))))

  app.post<{ Body: CreateWithBindings }>('/records', { schema: { body: createWithBindings } }, async (req, reply) => {
    const result = await write(req, ctx => {
      const input = req.body
      if ('copyPlan' in input) return copyPlan(ctx, input.copyPlan)
      if ('record' in input) return create(ctx, input.record, 'create', undefined, input.bindings)
      return create(ctx, input)
    })
    return reply.code(201).send(result)
  })
  app.get<Target>('/records/:id', { schema: { params: target } }, req => scoped(req, ctx => read(ctx.db, req.params.id)))
  app.get<Target & { Querystring: Static<typeof versionQuery> }>('/records/:id/fields', {
    schema: { params: target, querystring: versionQuery, response: { 200: bindingDetail } },
  }, req => scoped(req, async ({ db }) => {
    const version = req.query.version === undefined ? undefined : Number(req.query.version)
    if (version !== undefined && version > 2147483647) throw invalid()
    return bindingDetails(db, await read(db, req.params.id, version))
  }))
  app.patch<Target & { Body: PatchWithBindings }>('/records/:id', { schema: { params: target, body: patchWithBindings } },
    req => write(req, ctx => patch(ctx, req.params.id, req.body)))
  app.get<Target>('/records/:id/revisions', { schema: { params: target } },
    req => scoped(req, ctx => history(ctx.db, req.params.id)))
  app.post<{ Body: RecordCommand }>('/record-commands', { schema: { body: recordCommand } },
    req => write(req, ctx => organize(ctx, req.body)))
  app.get<Target>('/revisions/:id/impact', { schema: { params: target } },
    req => scoped(req, async ctx => (await impact(ctx, req.params.id)).summary))
  app.post<Target & { Body: Static<typeof restore> }>('/revisions/:id/restore',
    { schema: { params: target, body: restore } },
    req => write(req, ctx => restoreRevision(ctx, req.params.id, req.body)))
  app.post<Target & { Body: Undo }>('/revisions/:id/undo', { schema: { params: target, body: undo } },
    req => write(req, ctx => undoRevision(ctx, req.params.id, req.body)))
  app.post<Target & { Body: Static<typeof linkSource> }>('/sources/:id/links', {
    schema: { params: target, body: linkSource },
  }, req => write(req, async ctx => {
    const source = await detail(ctx.db, req.params.id)
    if (source.version !== req.body.baseVersion) throw new Failure(409, 'VERSION_CONFLICT', {
      targetId: source.sourceId, baseVersion: req.body.baseVersion, currentVersion: source.version, current: source,
      base: req.body.baseVersion < source.version ? await detail(ctx.db, source.sourceId, req.body.baseVersion) : null,
      actions: ['reload'],
    })
    return organize(ctx, {
      action: 'reference', targets: req.body.targets,
      sourceRefs: [{ sourceId: source.sourceId, version: source.version }],
    })
  }))
  app.get<{ Querystring: Static<typeof listQuery> }>('/records', { schema: { querystring: listQuery } },
    req => scoped(req, async ({ db, actor }) => {
      const { folderId, after, limit } = req.query
      const page = await catalog(db, actor.spaceId).list({
        ...(folderId ? { folderId } : {}), ...(after ? { after } : {}), ...(limit ? { limit: Number(limit) } : {}),
      })
      const { rows: [row] } = await db.query(`SELECT count(DISTINCT r.id)::int AS count FROM runs r
        WHERE NOT is_trashed('record',r.record_id)
          AND ($1::uuid IS NULL OR EXISTS (SELECT 1 FROM folder_records f WHERE f.space_id=r.space_id
          AND f.record_id=r.record_id AND f.folder_id=$1))`, [folderId])
      return { items: page.items, nextCursor: page.nextCursor, distinctRunCount: row.count, asOf: new Date().toISOString(), scope: { folderId: folderId ?? null } }
    }))
  app.get('/folders', req => scoped(req, async ({ db, actor }) => ({ items: await catalog(db, actor.spaceId).folders() })))
  app.post<{ Body: FolderCommand }>('/folders', { schema: { body: folderCommand } },
    req => write(req, ({ db, actor }) => catalog(db, actor.spaceId).mutate(req.body)))
}
