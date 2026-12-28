import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { sampleUse } from '../../../contracts/run-samples.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SampleEvent } from '../../../contracts/samples.ts'
import { insertUse, useProjection } from '../lineage/run-samples.ts'
import type { planRestoreIds } from './restore-ids.ts'

const rowSchema = T.Object({
  authorId: id, operationId: id, committedAt: T.String(), snapshot: sampleUse,
}, { additionalProperties: false })
type Row = Static<typeof rowSchema>
type Plan = ReturnType<typeof planRestoreIds>

export async function readBackupUses(db: PoolClient) {
  const { rows } = await db.query<Row>(`SELECT author_id AS "authorId",operation_id AS "operationId",
    to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt",
    ${useProjection} AS snapshot FROM run_samples u WHERE space_id=current_space() ORDER BY event_id`)
  return rows
}

export function remapUses(plan: Plan, rows: readonly Row[], revisions: readonly { snapshot: RecordDetail }[],
  events: readonly { snapshot: SampleEvent }[]) {
  const records = new Map(revisions.map(r => [r.snapshot.revisionId, r.snapshot]))
  const available = new Set(events.flatMap(e => e.snapshot.outputs
    .filter(s => !s.consumed).map(s => s.sampleId + '/' + s.version)))
  const seen = new Set<string>()
  return rows.map(row => {
    if (!Check(rowSchema, row)) throw new Error('INVALID_SAMPLE_USE')
    const { run, sample, role, eventId } = row.snapshot
    const record = records.get(run.revisionId)
    const state = sample.sampleId + '/' + sample.version
    const key = [run.runId, role, state].join('/')
    if (!record || record.recordId !== run.recordId || record.runId !== run.runId || record.version !== run.version ||
      !available.has(state) || seen.has(key)) throw new Error('INVALID_SAMPLE_USE')
    seen.add(key)
    return {
      authorId: plan.remap('actor', row.authorId), operationId: plan.privateId('operation', row.operationId),
      committedAt: row.committedAt,
      snapshot: {
        role, eventId: plan.privateId('event', eventId),
        run: { runId: plan.remap('run', run.runId), recordId: plan.remap('record', run.recordId),
          revisionId: plan.remap('revision', run.revisionId), version: run.version },
        sample: { sampleId: plan.remap('sample', sample.sampleId), version: sample.version },
      },
    }
  })
}

export async function publishUses(db: PoolClient, rows: readonly Row[], signal: AbortSignal) {
  for (const row of rows) {
    signal.throwIfAborted()
    await insertUse(db, row.snapshot, row.authorId, row.operationId, row.committedAt)
  }
}
