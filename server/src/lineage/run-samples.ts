import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { isSampleState, type SampleQuery } from '../../../contracts/samples.ts'
import {
  sampleUse, sampleUseCommand, type SampleUse, type SampleUseCommand, type SampleUsePage,
} from '../../../contracts/run-samples.ts'
import { baseline, invalid, read, stale, type Context } from '../records/store.ts'
import { readSample } from './store.ts'

// Fixed alias used in both read paths and the recovery audit.
export const useProjection = `jsonb_build_object('eventId',u.event_id,'role',u.role,
  'run',jsonb_build_object('runId',u.run_id,'recordId',u.record_id,'revisionId',u.revision_id,'version',u.record_version),
  'sample',jsonb_build_object('sampleId',u.sample_id,'version',u.sample_version))`

export async function insertUse(db: PoolClient, use: SampleUse, author: string, operation: string, at?: string) {
  const { run, sample } = use
  await db.query(`INSERT INTO run_samples(space_id,event_id,operation_id,author_id,committed_at,
    record_id,revision_id,record_version,run_id,role,sample_id,sample_version)
    VALUES(current_space(),$1,$2,$3,coalesce($4::timestamptz,statement_timestamp()),$5,$6,$7,$8,$9,$10,$11)`,
  [use.eventId, operation, author, at ?? null, run.recordId, run.revisionId, run.version,
    run.runId, use.role, sample.sampleId, sample.version])
}

export async function saveUse(ctx: Context, input: SampleUseCommand) {
  if (!Check(sampleUseCommand, input)) throw invalid()
  const { db, actor, operation } = ctx
  const { run, sample, role } = input
  const record = await baseline(db, run.recordId, run.version)
  if (record.runId !== run.runId || record.revisionId !== run.revisionId) throw invalid()
  const head = await readSample(db, sample.sampleId)
  if (head.version !== sample.version || head.consumed) throw stale()
  const check = await db.query(`SELECT 1 FROM run_samples WHERE space_id=current_space()
    AND run_id=$1 AND role=$2 AND sample_id=$3 AND sample_version=$4`,
  [run.runId, role, sample.sampleId, sample.version])
  if (check.rowCount) throw stale()
  const result = { ...input, eventId: randomUUID() }
  await insertUse(db, result, actor.id, operation)
  return result
}

export async function listUses(db: PoolClient, recordId: string, query: SampleQuery): Promise<SampleUsePage> {
  const size = Number(query.limit ?? '50')
  if (!Number.isInteger(size) || size < 1 || size > 100) throw invalid()
  await read(db, recordId)
  const { rows } = await db.query<SampleUsePage['items'][number]>(`SELECT ${useProjection} AS use,
      e.snapshot->'outputs'->(s.position-1) AS state
    FROM run_samples u JOIN sample_states s ON (s.space_id,s.sample_id,s.version)=(u.space_id,u.sample_id,u.sample_version)
    JOIN sample_events e ON (e.space_id,e.event_id)=(s.space_id,s.event_id)
    WHERE u.space_id=current_space() AND u.record_id=$1 AND ($2::uuid IS NULL OR u.event_id>$2)
      AND NOT is_trashed('sample',u.sample_id)
    ORDER BY u.event_id LIMIT $3`, [recordId, query.after ?? null, size + 1])
  for (const { use, state } of rows) {
    if (!Check(sampleUse, use) || !isSampleState(state) || state.consumed ||
      use.sample.sampleId !== state.sampleId || use.sample.version !== state.version) {
      throw new Error('INVALID_SAMPLE_USE')
    }
  }
  return { items: rows.slice(0, size), next: rows.length > size ? rows[size - 1]!.use.eventId : null }
}
