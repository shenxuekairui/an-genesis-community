import type { PoolClient } from 'pg'
import {
  isSampleCommand, isSampleEvent, isSampleState, type SampleCommand, type SampleEvent,
  type SamplePage, type SampleQuery, type SampleState,
} from '../../../contracts/samples.ts'
import { Failure } from '../identity/service.ts'
import { invalid, missing, type Context } from '../records/store.ts'
import { isSampleHistory, planSamples, sampleInputs } from './samples.ts'

type Indexed = { sample_id: string, version: number, event_id: string, item: SampleState }
function state(row: Indexed): SampleState {
  const { item } = row
  if (!isSampleState(item) || item.eventId !== row.event_id ||
    item.sampleId !== row.sample_id || item.version !== row.version) throw new Error('INVALID_SAMPLE_INDEX')
  return item
}

async function states(db: PoolClient, ids: string[], version?: number) {
  const { rows } = await db.query<Indexed>(`SELECT DISTINCT ON (s.sample_id)
      s.sample_id,s.version,s.event_id,e.snapshot->'outputs'->(s.position-1) AS item
    FROM sample_states s JOIN sample_events e USING (space_id,event_id)
    WHERE s.space_id=current_space() AND s.sample_id=ANY($1::uuid[]) AND ($2::int IS NULL OR s.version=$2)
      AND NOT is_trashed('sample',s.sample_id)
    ORDER BY s.sample_id,s.version DESC`, [ids, version ?? null])
  if (rows.length !== ids.length) throw missing()
  return rows.map(state)
}

// One statement observes all referenced heads at the same instant. Missing
// and inaccessible samples raise the same failure without identifying a row.
export async function readSampleHeads(db: PoolClient, ids: string[]) {
  const heads = ids.length ? await states(db, [...new Set(ids)]) : []
  return new Map(heads.map(item => [item.sampleId, item]))
}

export async function readSample(db: PoolClient, sampleId: string, version?: number) {
  if (version !== undefined && (!Number.isInteger(version) || version < 1 || version > 2147483647)) throw invalid()
  return (await states(db, [sampleId], version))[0]!
}

export async function readSampleEvent(db: PoolClient, eventId: string) {
  const { rows: [row] } = await db.query<{ snapshot: SampleEvent }>(
    `SELECT snapshot FROM sample_events e WHERE e.space_id=current_space() AND e.event_id=$1
      AND NOT EXISTS (SELECT FROM sample_states s WHERE (s.space_id,s.event_id)=(e.space_id,e.event_id)
        AND is_trashed('sample',s.sample_id))`, [eventId])
  if (!row) throw missing()
  if (!isSampleEvent(row.snapshot) || row.snapshot.eventId !== eventId) throw new Error('INVALID_SAMPLE_HISTORY')
  return row.snapshot
}

export async function listSamples(db: PoolClient, query: SampleQuery): Promise<SamplePage> {
  const size = Number(query.limit ?? '50')
  if (!Number.isInteger(size) || size < 1 || size > 100) throw invalid()
  const { rows } = await db.query<Indexed>(`WITH heads AS (
      SELECT DISTINCT ON (sample_id) space_id,sample_id,version,position,event_id FROM sample_states
      WHERE space_id=current_space() AND ($1::uuid IS NULL OR sample_id>$1)
        AND NOT is_trashed('sample',sample_id)
      ORDER BY sample_id,version DESC LIMIT $2
    )
    SELECT h.sample_id,h.version,h.event_id,e.snapshot->'outputs'->(h.position-1) AS item
    FROM heads h JOIN sample_events e USING(space_id,event_id) ORDER BY h.sample_id`, [query.after ?? null, size + 1])
  const items = rows.slice(0, size).map(state)
  return { items, next: rows.length > size ? items[size - 1]!.sampleId : null }
}

// History and the next ordinal include compensated creations.
export async function listSampleEvents(db: PoolClient) {
  const { rows } = await db.query<{ snapshot: SampleEvent }>(
    'SELECT snapshot FROM sample_events WHERE space_id=current_space() ORDER BY ordinal')
  const history = rows.map(row => row.snapshot)
  if (history.length && !isSampleHistory(history)) throw new Error('INVALID_SAMPLE_HISTORY')
  return history
}

// command() handles idempotency. The account lock serializes appends, so a
// stale choice fails instead of silently pinning the parent's latest state.
export async function saveSampleEvent(ctx: Context, input: SampleCommand) {
  if (!isSampleCommand(input)) throw invalid()
  const refs = sampleInputs(input)
  const current = refs.length ? await states(ctx.db, refs.map(ref => ref.sampleId)) : []
  const heads = new Map(current.map(row => [row.sampleId, row]))
  for (const { sampleId, version } of refs) {
    const head = heads.get(sampleId)!
    if (head.version !== version) throw new Failure(409, 'VERSION_CONFLICT', {
      targetId: sampleId, baseVersion: version, currentVersion: head.version, current: head,
      base: version < head.version ? await readSample(ctx.db, sampleId, version) : null, actions: ['reload'],
    })
    if (head.consumed && input.action !== 'restore') throw new Failure(409, 'STALE_PREVIEW')
  }
  const prior = input.action === 'restore' ? await readSample(ctx.db, input.base.sampleId, input.fromVersion) : undefined
  if (prior?.consumed) throw invalid()
  const next = planSamples(input, heads, prior)
  await ctx.db.query(`INSERT INTO sample_events(space_id,ordinal,event_id,author_id,operation_id,snapshot)
    SELECT current_space(),coalesce(max(ordinal),0)+1,$1,$2,$3,$4 FROM sample_events WHERE space_id=current_space()`,
  [next.eventId, ctx.actor.id, ctx.operation, next])
  return next
}
