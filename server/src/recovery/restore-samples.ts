import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { sampleEvent, type SampleEvent } from '../../../contracts/samples.ts'
import { isSampleHistory } from '../lineage/samples.ts'
import type { planRestoreIds } from './restore-ids.ts'

const sampleRow = T.Object({
  authorId: id, operationId: id, snapshot: sampleEvent,
  committedAt: T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' }),
}, { additionalProperties: false })
type Row = Static<typeof sampleRow>
type Plan = ReturnType<typeof planRestoreIds>

// Array order is authoritative. Timestamps need not be strictly increasing.
export async function readBackupSamples(db: PoolClient) {
  const { rows } = await db.query<Row>(`SELECT author_id AS "authorId", operation_id AS "operationId",
    to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt", snapshot
    FROM sample_events WHERE space_id=current_space() ORDER BY ordinal`)
  return rows
}

// Reuse this projection for the independent comparison. Do not rewrite strings
// inside the label, description or reason even if they look like UUIDs.
export function mapSampleEvent(input: SampleEvent, sample: (id: string) => string,
  event: (id: string) => string): SampleEvent {
  const copy = structuredClone(input)
  const cmd = copy.command
  if ('base' in cmd) cmd.base.sampleId = sample(cmd.base.sampleId)
  if (cmd.action === 'split') cmd.parent.sampleId = sample(cmd.parent.sampleId)
  if (cmd.action === 'combine') for (const ref of cmd.parents) ref.sampleId = sample(ref.sampleId)
  copy.eventId = event(copy.eventId)
  for (const row of copy.outputs) {
    row.eventId = event(row.eventId)
    row.sampleId = sample(row.sampleId)
  }
  return copy
}

export function remapSamples(plan: Plan, rows: readonly Row[]): Row[] {
  if (!rows.every(row => Check(sampleRow, row)) || !isSampleHistory(rows.map(r => r.snapshot))) {
    throw new Error('INVALID_SAMPLE_HISTORY')
  }
  const mapped = rows.map(({ snapshot, committedAt, operationId, authorId }) => ({
    snapshot: mapSampleEvent(snapshot, id => plan.remap('sample', id), id => plan.privateId('event', id)),
    authorId: plan.remap('actor', authorId), operationId: plan.privateId('operation', operationId), committedAt,
  }))
  if (!isSampleHistory(mapped.map(r => r.snapshot))) throw new Error('INVALID_SAMPLE_HISTORY')
  return mapped
}

export async function publishSamples(db: PoolClient, rows: readonly Row[], signal: AbortSignal) {
  for (const [i, { snapshot, authorId, committedAt, operationId }] of rows.entries()) {
    signal.throwIfAborted()
    await db.query(`INSERT INTO sample_events(space_id,ordinal,event_id,author_id,operation_id,committed_at,snapshot)
      VALUES(current_space(),$1,$2,$3,$4,$5,$6)`, [i+1, snapshot.eventId, authorId, operationId, committedAt, snapshot])
  }
}
