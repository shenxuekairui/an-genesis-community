import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { PatchWithBindings, RecordBindings } from '../../../contracts/record-bindings.ts'
import { nextGroup } from '../fields/revisions.ts'
import type { CreateRecord, PatchRecord, RecordDetail, RecordReceipt, SourceRef } from '../../../contracts/records.ts'
import { Failure } from '../identity/service.ts'
import { detail, reconcile, type Storage } from '../sources/service.ts'
import { validateOccurred, validateLocator, validateExecution } from './validation.ts'

export type Access = {
  db: PoolClient
  actor: { id: string, spaceId: string }
  storage: Storage
}
export type Context = Access & { operation: string }
export const missing = () => new Failure(404, 'NOT_FOUND')
export const invalid = () => new Failure(400, 'INVALID_INPUT')
export const stale = (details?: object) => new Failure(409, 'STALE_PREVIEW', details)

export async function command(ctx: Context, route: string, input: object, work: () => Promise<object>) {
  const { db, operation } = ctx
  const { rows: [previous] } = await db.query(`SELECT route=$2 AND payload=$3::jsonb AS same,result
    FROM operations WHERE operation_id=$1`, [operation, route, input])
  if (previous) {
    if (!previous.same) throw new Failure(409, 'OPERATION_REUSED')
    return previous.result as object
  }
  const result = await work()
  await db.query('INSERT INTO operations VALUES (current_space(),$1,$2,$3,$4)', [operation, route, input, result])
  return result
}

export async function read(db: PoolClient, id: string, version?: number): Promise<RecordDetail> {
  // Historic schema rollback drills still read the same immutable snapshot.
  // 012 cannot be rolled back with any hidden heads. Never swallow a missing
  // function, permission error or other failure on a database with the table.
  const { rows: [schema] } = await db.query<{ legacy: boolean }>(
    "SELECT to_regclass('trash_entries') IS NULL AS legacy")
  const query = version === undefined
    ? 'SELECT snapshot FROM records WHERE id=$1'
    : 'SELECT snapshot FROM revisions WHERE record_id=$1 AND version=$2'
  const filter = schema?.legacy === true ? '' : " AND NOT is_trashed('record',$1)"
  const { rows: [row] } = await db.query(query + filter, version === undefined ? [id] : [id, version])
  if (!row) throw missing()
  return row.snapshot
}

export async function baseline(db: PoolClient, id: string, version: number) {
  const current = await read(db, id)
  if (current.version !== version) {
    throw new Failure(409, 'VERSION_CONFLICT', {
      targetId: id, baseVersion: version, currentVersion: current.version, current,
      base: version < current.version ? await read(db, id, version) : null,
      actions: ['compare', 'merge', 'save-as'],
    })
  }
  return current
}

async function linkSources(ctx: Context, revision: string, usage: string, refs: SourceRef[]) {
  const checked = new Map<string, Awaited<ReturnType<typeof detail>>>()
  for (const [i, ref] of refs.entries()) {
    const key = ref.sourceId + '/' + ref.version
    let view = checked.get(key)
    if (!view) {
      view = await detail(ctx.db, ref.sourceId, ref.version)
      await reconcile(ctx.db, ctx.actor, view, ctx.storage)
      if (view.files.some(file => file.state !== 'verified')) throw new Failure(409, 'ATTACHMENT_MISSING')
      checked.set(key, view)
    }
    if (ref.locator) validateLocator(view.source, ref.locator)
    await ctx.db.query('INSERT INTO record_sources VALUES (current_space(),$1,$2,$3,$4,$5,$6)',
      [revision, usage, i, ref.sourceId, ref.version, ref.locator ?? null])
  }
}

type Change = {
  bindings?: RecordBindings | null | undefined,
  action: string, reason?: string | undefined, evidence?: SourceRef[] | undefined,
  event?: PatchRecord['changes']['event'],
  undoes?: string, restores?: string, confirmed?: boolean | undefined,
}
type Draft = Omit<RecordDetail, 'createdAt' | 'modifiedAt'>
export async function commit(ctx: Context, previous: RecordDetail | null, draft: Draft, change: Change) {
  const { db } = ctx
  // Use the same clock as the source versions, after the account lock.
  // Transaction start may precede a concurrent write that we waited for.
  const { rows: [time] } = await db.query<{ stamp: Date }>('SELECT statement_timestamp() AS stamp')
  const stamp = time!.stamp.toISOString()
  if (previous && previous.modifiedAt > stamp) throw new Error('RECORD_CLOCK_ROLLBACK')
  const next: RecordDetail = { ...draft, createdAt: previous?.createdAt ?? stamp, modifiedAt: stamp }
  if (change.event) {
    next.events = [...draft.events, { ...change.event, id: randomUUID(), recordedAt: stamp }]
  }
  const { recordId, version, revisionId, execution } = next
  validateOccurred(next.occurred)
  validateExecution(next.kind, previous?.execution ?? null, execution, change.confirmed === true)
  if (['running', 'ended', 'aborted'].includes(execution)) next.runId = previous?.runId ?? randomUUID()
  if (previous?.runId && !next.runId) throw stale()
  const links = new Set([...next.relatedIds, ...next.mergedIds, ...(next.mergedInto ? [next.mergedInto] : [])])
  if (links.has(recordId)) throw invalid()
  if (links.size) {
    const found = await db.query(`SELECT id FROM records WHERE id=ANY($1::uuid[])
      AND NOT is_trashed('record',id)`, [[...links]])
    if (found.rowCount !== links.size) throw missing()
  }
  if (previous) {
    const update = await db.query(`UPDATE records SET version=$2,snapshot=$3 WHERE id=$1 AND version=$4
      AND NOT is_trashed('record',id)`, [recordId, version, next, previous.version])
    if (!update.rowCount) throw stale()
  } else {
    await db.query('INSERT INTO records(space_id,id,version,snapshot) VALUES (current_space(),$1,$2,$3)', [recordId, version, next])
  }
  if (next.runId) {
    if (previous?.runId) await db.query('UPDATE runs SET execution=$1 WHERE id=$2', [execution, next.runId])
    else await db.query('INSERT INTO runs VALUES (current_space(),$1,$2,$3)', [next.runId, recordId, execution])
  }
  const bindings = await nextGroup(db, next, previous, change)
  // Older schemas in upgrade drills can create ordinary records. A real
  // binding must always name the 016 column and fail if unavailable.
  const columns = 'space_id,id,record_id,version,operation_id,action,author_id,reason,undoes,snapshot,restores'
  const values = [revisionId, recordId, version, ctx.operation, change.action, ctx.actor.id, change.reason ?? null,
    change.undoes ?? null, next, change.restores ?? null]
  if (bindings === null) {
    await db.query(`INSERT INTO revisions(${columns}) VALUES (current_space(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, values)
  } else {
    await db.query(`INSERT INTO revisions(${columns},field_bindings)
      VALUES (current_space(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [...values, bindings])
  }
  await linkSources(ctx, revisionId, 'record', next.sourceRefs)
  await linkSources(ctx, revisionId, 'evidence', change.evidence ?? [])
  for (const id of links) {
    await db.query('INSERT INTO record_links VALUES (current_space(),$1,$2)', [revisionId, id])
  }
  for (const event of next.events.slice(previous?.events.length ?? 0)) {
    validateOccurred(event.occurred)
    await db.query('INSERT INTO events VALUES (current_space(),$1,$2,$3,$4,$5,$6)',
      [event.id, revisionId, event.kind, event.occurred, event.body, event.recordedAt])
    await linkSources(ctx, revisionId, 'event', event.sourceRefs ?? [])
  }
  const result: RecordReceipt = { recordId, version, revisionId, ...(next.runId ? { runId: next.runId } : {}) }
  return result
}

export function advance(previous: RecordDetail): RecordDetail {
  return { ...previous, revisionId: randomUUID(), version: previous.version + 1 }
}

export async function create(ctx: Context, input: CreateRecord, action = 'create', reason?: string,
  bindings?: RecordBindings | null) {
  const { confirmExecution, ...initial } = input
  const next: Draft = {
    body: '', sourceRefs: [], occurred: { precision: 'unknown', localDate: null }, execution: 'draft',
    sections: {}, relatedIds: [], events: [], mergedIds: [], mergedInto: null, filing: 'unfiled',
    ...initial, recordId: randomUUID(), version: 1, revisionId: randomUUID(),
  }
  return commit(ctx, null, next, { action, reason, confirmed: confirmExecution, bindings })
}

export async function patch(ctx: Context, id: string, input: PatchWithBindings) {
  const current = await baseline(ctx.db, id, input.baseVersion)
  if ('bindings' in input) {
    if (!input.reason.trim()) throw invalid()
    return commit(ctx, current, advance(current), { action: 'edit', reason: input.reason, bindings: input.bindings })
  }
  const { event, confirmExecution, sections, ...changes } = input.changes
  if (!event && !sections && !Object.keys(changes).length) throw invalid()
  const next = { ...advance(current), ...changes, sections: { ...current.sections, ...sections } }
  return commit(ctx, current, next, {
    action: event ? 'event' : 'edit', event, reason: input.reason, evidence: input.evidence, confirmed: confirmExecution,
  })
}

export async function history(db: PoolClient, id: string) {
  await read(db, id)
  const { rows } = await db.query(`SELECT id AS "revisionId", version, action, author_id AS "authorId",
    reason, undoes, restores, snapshot, created_at AS "createdAt",
    coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('sourceId',s.source_id,
      'version',s.source_version,'locator',s.locator)) ORDER BY position) FROM record_sources s
      WHERE s.space_id=r.space_id AND s.revision_id=r.id AND usage='evidence'),'[]') AS evidence
    FROM revisions r WHERE record_id=$1 ORDER BY version`, [id])
  return { items: rows }
}
