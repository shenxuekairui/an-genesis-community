import { isDeepStrictEqual } from 'node:util'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Type as T, type Static } from '@sinclair/typebox'
import type { PoolClient } from 'pg'
import { id, target } from '../../../contracts/identity.ts'
import {
  matchesTrashPreview, trashPreview, trashPreviewRequest, type TrashPreviewRequest,
} from '../../../contracts/trash-preview.ts'
import {
  moveToTrash, restoreTrash, trashEntry, trashPage, trashQuery, trashRestored, trashSummaryPage,
  type MoveToTrash, type TrashEntry, type TrashQuery,
} from '../../../contracts/trash.ts'
import { command, invalid, missing, stale, type Access } from '../records/store.ts'
import { trashHolds } from '../../../contracts/trash-holds.ts'
import { trashPurgeRequest, trashPurged, type TrashPurgeRequest } from '../../../contracts/trash-purge.ts'
import { checkedOperations } from './trash-operations.ts'
import { inspectImpact, inspectTrashHolds } from './trash-impact.ts'

type Context = Access & { actor: { sessionId: string } }
type Scope = <T>(req: FastifyRequest, work: (ctx: Context) => Promise<T>) => Promise<T>
const empty = T.Object({}, { additionalProperties: false })
const fields = `trash_id AS "trashId",
  jsonb_build_object('kind',kind,'id',object_id,'version',version) AS target,
  to_char(deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "deletedAt"`

async function preview(db: PoolClient, target: TrashPreviewRequest) {
  try {
    const result = { target, counts: await inspectImpact(db, target) }
    if (!matchesTrashPreview(target, result)) throw new Error('INVALID_IMPACT')
    return result
  } catch (e) {
    if (e instanceof Error) {
      if (e.message === 'TARGET_MISSING') throw missing()
      if (e.message === 'TARGET_STALE') throw stale()
      if (e.message === 'INVALID_TARGET') throw invalid()
    }
    throw e
  }
}

export function trashRoutes(app: FastifyInstance, scoped: Scope) {
  function write(req: FastifyRequest, path: string, work: (db: PoolClient, actor: Context['actor']) => Promise<object>) {
    return scoped(req, ctx => {
      const operation = req.headers['idempotency-key']
      if (typeof operation !== 'string' || !new RegExp(id.pattern!).test(operation)) throw invalid()
      return command({ ...ctx, operation }, 'POST /trash' + path, req.body as object, () => work(ctx.db, ctx.actor))
    })
  }

  app.post<{ Body: TrashPreviewRequest }>('/trash/preview', {
    schema: { querystring: empty, body: trashPreviewRequest, response: { 200: trashPreview } },
  }, req => scoped(req, ({ db }) => preview(db, req.body)))

  app.post<{ Body: MoveToTrash }>('/trash', {
    schema: { querystring: empty, body: moveToTrash, response: { 201: trashEntry } },
  }, async (req, reply) => {
    const entry = await write(req, '', async db => {
      const { target } = req.body.preview
      const current = await preview(db, target)
      if (!isDeepStrictEqual(current, req.body.preview)) throw stale()
      const { activeRecords, activeWorkflows, pendingFiles } = current.counts
      if (activeRecords || activeWorkflows || pendingFiles || current.counts.activeRetellings) throw stale()
      if (target.kind === 'record' && (await db.query(`SELECT FROM runs
        WHERE record_id=$1 AND execution='running'`, [target.id])).rowCount) throw stale()
      const { rows: [item] } = await db.query<TrashEntry>(`INSERT INTO trash_entries
        (space_id,kind,object_id,version) VALUES(current_space(),$1,$2,$3) RETURNING ${fields}`,
      [target.kind, target.id, target.version])
      if (!item) throw missing()
      return item
    })
    return reply.code(201).send(entry)
  })

  app.get<{ Querystring: TrashQuery }>('/trash', {
    schema: { querystring: trashQuery, response: { 200: T.Union([trashSummaryPage, trashPage]) } },
  }, req => scoped(req, async ({ db }) => {
    const limit = Number(req.query.limit ?? 50)
    const summary = req.query.summary === 'true'
    // Never ask the online catalog to bypass its visibility check. Only
    // project a small excerpt of the exact version held by this membership.
    const { rows } = await db.query<TrashEntry & { hint: string | null }>(`SELECT ${fields},
      CASE WHEN $3::boolean THEN CASE WHEN t.kind='record' THEN (
        SELECT left(r.snapshot->>'body',160) FROM records r
        WHERE (r.space_id,r.id,r.version)=(t.space_id,t.record_id,t.version)
      ) ELSE (
        SELECT left(coalesce(nullif(v.source->>'title',''),CASE v.source->>'kind'
          WHEN 'text' THEN v.source->>'text'
          WHEN 'managed' THEN v.source#>>'{files,0,name}'
          WHEN 'external' THEN '外部来源' END),160)
        FROM source_versions v
        WHERE (v.space_id,v.source_id,v.version)=(t.space_id,t.source_id,t.version)
      ) END END AS hint FROM trash_entries t
      WHERE space_id=current_space() AND ($1::uuid IS NULL OR trash_id>$1)
      ORDER BY trash_id LIMIT $2`, [req.query.after, limit + 1, summary])
    const items = rows.slice(0, limit).map(({ hint, ...entry }) => {
      if (!summary) return entry
      const text = (hint ?? '').replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()
      const fallback = entry.target.kind === 'record' ? '无正文记录' : '无标题来源'
      return { ...entry, summary: Array.from(text).slice(0, 80).join('').trim() || fallback }
    })
    return { items, nextCursor: rows.length > limit ? rows[limit - 1]!.trashId : null }
  }))

  app.get<{ Params: Static<typeof target> }>('/trash/:id/holds', {
    schema: { querystring: empty, params: target, response: { 200: trashHolds } },
  }, req => scoped(req, async ({ db }) => {
    try {
      return await inspectTrashHolds(db, req.params.id)
    } catch (e) {
      if (e instanceof Error && e.message === 'TARGET_MISSING') throw missing()
      throw e
    }
  }))

  app.post<{ Params: Static<typeof target>, Body: TrashPurgeRequest }>('/trash/:id/purge', {
    schema: { querystring: empty, params: target, body: trashPurgeRequest, response: { 200: trashPurged } },
  }, req => write(req, '/' + req.params.id + '/purge', async (db, actor) => {
    const { preview } = req.body
    const { trashId, target } = preview
    if (trashId !== req.params.id || target.kind !== 'record') throw invalid()
    const current = await inspectTrashHolds(db, trashId).catch(e => {
      if (e instanceof Error && e.message === 'TARGET_MISSING') throw missing()
      throw e
    })
    if (current.holds.length || !isDeepStrictEqual(current, preview)) throw stale()
    const keys = await checkedOperations(db, current)
    // Only the login role can invoke this fixed function. Any failure aborts
    // the entire transaction, including retirement and the command receipt.
    await db.query('SET LOCAL ROLE NONE')
    await db.query('SELECT public.purge_trash_record($1,$2,$3,$4,$5,$6)',
      [actor.id, actor.sessionId, trashId, target.id, target.version, keys])
    await db.query('SET LOCAL ROLE eln_app')
    return { trashId, target, purged: true }
  }))

  app.post<{ Params: Static<typeof target>, Body: Static<typeof restoreTrash> }>('/trash/:id/restore', {
    schema: { querystring: empty, params: target, body: restoreTrash, response: { 200: trashRestored } },
  }, req => write(req, '/' + req.params.id + '/restore', async db => {
    const { rows: [item] } = await db.query<TrashEntry>(`DELETE FROM trash_entries
      WHERE space_id=current_space() AND trash_id=$1 RETURNING ${fields}`, [req.params.id])
    if (!item) throw missing()
    // Restore in ancestry order. A failed check rolls back the DELETE and
    // the receipt together under the same account lock.
    if (item.target.kind === 'source' && (await db.query(`SELECT FROM source_versions child
      WHERE child.space_id=current_space() AND child.source_id=$1 AND child.version=$2
        AND child.source ? 'derivedFrom' AND NOT EXISTS (
          SELECT FROM source_versions parent WHERE parent.space_id=child.space_id
            AND parent.source_id=(child.source#>>'{derivedFrom,sourceId}')::uuid
            AND parent.version=(child.source#>>'{derivedFrom,version}')::int
            AND NOT is_trashed('source',parent.source_id))`, [item.target.id, item.target.version])).rowCount) {
      throw stale()
    }
    return { trashId: item.trashId, target: item.target, restored: true }
  }))
}
