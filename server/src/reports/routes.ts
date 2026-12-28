import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { isDeepStrictEqual } from 'node:util'
import { renderReportPdf } from './pdf.ts'
import { id, target } from '../../../contracts/identity.ts'
import {
  reportCitation, reportEdit, reportPage, reportReceipt, reportRestore, reportSelection, savedReport,
  type ReportEdit, type ReportPage, type ReportRestore, type ReportSelection,
} from '../../../contracts/report-history.ts'
import { reportSnapshot } from '../../../contracts/report.ts'
import { invalid, missing, type Access, type Context } from '../records/store.ts'
import { createReportHistory } from './history.ts'
import { pgReportHistoryStore } from './history-store.ts'
import { reportPreviews } from './previews.ts'
import { readReportFacts } from './read.ts'

type Scoped = <R>(req: FastifyRequest, run: (ctx: Access) => Promise<R>) => Promise<R>
type Write = (req: FastifyRequest, run: (ctx: Context) => Promise<object>,
  verify: (ctx: Context, result: object) => Promise<void>) => Promise<object>
type Target = { Params: Static<typeof target> }
const history = createReportHistory(pgReportHistoryStore)
const closed = { additionalProperties: false }
const empty = T.Object({}, closed)
const version = T.String({ pattern: '^[1-9][0-9]{0,9}$' })
const at = T.Object({ version: T.Optional(version) }, closed)
const edition = T.Object({ id, version }, closed)
const cursor = T.Object({ after: T.Optional(id) }, closed)
const citation = T.Object({ id, version, code: T.String({ pattern: '^[RMA]-[1-9][0-9]{0,3}$' }) }, closed)
const previewCode = T.Object({ code: citation.properties.code }, closed)
const previewScope = T.Object({ operationId: id, ...reportSelection.properties }, closed)

// Page by first save, not the mutable head or a client timestamp. A hidden
// report is omitted in its entirety, including its title, ID and cursor.
async function list(ctx: Access, after?: string): Promise<ReportPage> {
  const items: ReportPage['items'] = []
  if (after && !await pgReportHistoryStore.read(ctx, after)) throw missing()
  let start = after ?? null
  for (;;) {
    const result = await ctx.db.query<{ reportId: string }>(`SELECT report_id AS "reportId"
      FROM report_revisions WHERE space_id=current_space() AND version=1
        AND ($1::uuid IS NULL OR (committed_at,report_id)<(
          SELECT committed_at,report_id FROM report_revisions
          WHERE space_id=current_space() AND report_id=$1 AND version=1))
      ORDER BY committed_at DESC,report_id DESC LIMIT 21`, [start])
    for (const { reportId } of result.rows) {
      start = reportId
      const row = await pgReportHistoryStore.read(ctx, reportId)
      if (!row) continue
      if (items.length === 20) return { items, next: items[19]!.reportId }
      const { title, asOf } = row.baseline.snapshot
      items.push({ reportId, version: row.revision.version, title, asOf })
    }
    if (result.rows.length < 21) return { items, next: null }
  }
}

// Validate receipts on replay as well as on the initial write. Historical
// reads always recheck visibility of the whole frozen selection under RLS.
async function verify(ctx: Context, result: object) {
  if (!Check(reportReceipt, result)) throw missing()
  await history.read(ctx, result.reportId, result.version)
}

export function reportRoutes(app: FastifyInstance, scoped: Scoped, write: Write) {
  const previews = reportPreviews()
  app.post<{ Body: ReportSelection }>('/reports/preview', {
    schema: { body: reportSelection, querystring: empty, response: { 200: reportSnapshot } },
  }, async (req, reply) => {
    const preview = await scoped(req, async ctx => {
      const { snapshot, targets } = await readReportFacts(ctx, req.body)
      const operation = previews.issue(ctx.actor, req.body, { snapshot, targets })
      return { snapshot, operation }
    })
    reply.header('X-Report-Operation', preview.operation)
    return preview.snapshot
  })

  app.post<{ Params: Static<typeof previewCode>, Body: Static<typeof previewScope> }>(
    '/reports/preview/citations/:code', {
      schema: { params: previewCode, body: previewScope, querystring: empty, response: { 200: reportCitation } },
    }, req => scoped(req, ctx => {
      if (req.headers['idempotency-key'] !== undefined) throw invalid()
      const { operationId, ...selection } = req.body
      return previews.citation(ctx, operationId, selection, req.params.code)
    }))

  app.post<{ Body: ReportSelection }>('/reports', {
    schema: { body: reportSelection, querystring: empty, response: { 201: reportReceipt } },
  }, async (req, reply) => {
    if (req.url.split('?')[0] !== '/api/v1/reports') throw invalid()
    // command() checks for a committed receipt before consulting the cache.
    // Keep the preview on a transaction failure so the same request can retry.
    const receipt = await write(req, ctx =>
      history.freeze(ctx, previews.recall(ctx.actor, ctx.operation, req.body)), verify)
    previews.release(req.headers['idempotency-key'] as string)
    return reply.code(201).send(receipt)
  })

  app.post<Target & { Body: ReportEdit }>('/reports/:id/edit', {
    schema: { params: target, body: reportEdit, querystring: empty, response: { 201: reportReceipt } },
  }, async (req, reply) => {
    if (req.url.split('?')[0] !== '/api/v1/reports/' + req.params.id + '/edit') throw invalid()
    const receipt = await write(req, ctx => history.edit(ctx, req.params.id, req.body), verify)
    return reply.code(201).send(receipt)
  })
  app.post<Target & { Body: ReportRestore }>('/reports/:id/restore', {
    schema: { params: target, body: reportRestore, querystring: empty, response: { 201: reportReceipt } },
  }, async (req, reply) => {
    if (req.url.split('?')[0] !== '/api/v1/reports/' + req.params.id + '/restore') throw invalid()
    const receipt = await write(req, ctx => history.restore(ctx, req.params.id, req.body), verify)
    return reply.code(201).send(receipt)
  })
  app.get<{ Querystring: Static<typeof cursor> }>('/reports', {
    schema: { querystring: cursor, response: { 200: reportPage } },
  }, req => scoped(req, ctx => list(ctx, req.query.after)))
  app.get<Target & { Querystring: Static<typeof at> }>('/reports/:id', {
    schema: { params: target, querystring: at, response: { 200: savedReport } },
  }, req => scoped(req, ctx => history.read(ctx, req.params.id,
    req.query.version === undefined ? undefined : Number(req.query.version))))
  app.get<{ Params: Static<typeof edition> }>('/reports/:id/versions/:version/pdf', {
    exposeHeadRoute: false,
    schema: { params: edition, querystring: empty },
  }, async (req, reply) => {
    const ctrl = new AbortController()
    const stop = () => ctrl.abort()
    reply.raw.once('close', stop)
    try {
      if (reply.raw.destroyed || reply.raw.closed) stop()
      const load = () => scoped(req, async ctx => {
        ctrl.signal.throwIfAborted()
        const report = await history.read(ctx, req.params.id, Number(req.params.version))
        return { user: ctx.actor.id, space: ctx.actor.spaceId, report }
      })
      // Do not hold database locks or a pool client while Chromium prints.
      // Re-authorize against the exact edition before sending any bytes.
      const source = await load()
      const pdf = await renderReportPdf(source.report, ctrl.signal)
      if (!isDeepStrictEqual(source, await load())) throw missing()
      ctrl.signal.throwIfAborted()
      return reply.type('application/pdf')
        .header('Content-Disposition', 'attachment; filename="an-genesis-report-v' + source.report.version + '.pdf"')
        .header('X-Report-Id', source.report.reportId)
        .header('X-Report-Version', String(source.report.version))
        .header('Content-Length', String(pdf.byteLength)).send(pdf)
    } finally { reply.raw.off('close', stop) }
  })
  app.get<{ Params: Static<typeof citation> }>('/reports/:id/versions/:version/citations/:code', {
    schema: { params: citation, querystring: empty, response: { 200: reportCitation } },
  }, req => scoped(req, ctx => history.citation(ctx, req.params.id, Number(req.params.version), req.params.code)))
}
