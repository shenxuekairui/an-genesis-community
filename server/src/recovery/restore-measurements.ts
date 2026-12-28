import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { isMeasurement, measurement, type Measurement } from '../../../contracts/measurements.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SampleUse } from '../../../contracts/run-samples.ts'
import type { SampleEvent } from '../../../contracts/samples.ts'
import type { planRestoreIds } from './restore-ids.ts'

const rowSchema = T.Object({
  authorId: id, operationId: id, committedAt: T.String(), snapshot: measurement,
}, { additionalProperties: false })
type Row = Static<typeof rowSchema>
type Plan = ReturnType<typeof planRestoreIds>
type Reference = 'measurement' | 'record' | 'revision' | 'run' | 'sample' | 'source'

export async function readBackupMeasurements(db: PoolClient) {
  const { rows } = await db.query<Row>(`SELECT author_id AS "authorId", operation_id AS "operationId",
    to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt", snapshot
    FROM measurements WHERE space_id=current_space() ORDER BY measurement_id`)
  return rows
}

// Labels and reading strings can look like IDs. Only rewrite typed references.
export function mapMeasurement(m: Measurement, ref: (kind: Reference, id: string) => string,
  event: (id: string) => string): Measurement {
  const copy = structuredClone(m)
  copy.measurementId = ref('measurement', m.measurementId)
  const { record, sample } = copy
  record.recordId = ref('record', record.recordId)
  record.revisionId = ref('revision', record.revisionId)
  if (record.runId) record.runId = ref('run', record.runId)
  if (sample) {
    sample.sampleId = ref('sample', sample.sampleId)
    if (sample.useEventId) sample.useEventId = event(sample.useEventId)
  }
  for (const asset of copy.assets) asset.sourceId = ref('source', asset.sourceId)
  return copy
}

function invalid(): never { throw new Error('INVALID_MEASUREMENT_HISTORY') }

export function remapMeasurements(plan: Plan, rows: readonly Row[], revisions: readonly { snapshot: RecordDetail }[],
  events: readonly { snapshot: SampleEvent }[], uses: readonly { snapshot: SampleUse }[]): Row[] {
  const records = new Map(revisions.map(r => [r.snapshot.revisionId, r.snapshot]))
  const inputs = new Map(uses.map(u => [u.snapshot.eventId, u.snapshot]))
  const available = new Set(events.flatMap(e => e.snapshot.outputs
    .filter(s => !s.consumed).map(s => s.sampleId + '/' + s.version)))
  const seen = new Set<string>()
  const assets = new Map<string, Set<string>>()
  return rows.map(row => {
    if (!Check(rowSchema, row) || !isMeasurement(row.snapshot)) invalid()
    const { measurementId, record, sample } = row.snapshot
    if (seen.has(measurementId)) invalid()
    seen.add(measurementId)
    const revision = records.get(record.revisionId)
    if (!revision || revision.recordId !== record.recordId || revision.version !== record.version ||
      revision.runId !== record.runId) invalid()
    if (revision.kind === 'experiment' || revision.kind === 'plan') {
      if (!revision.runId || !['running', 'ended', 'aborted'].includes(revision.execution)) invalid()
    } else if (revision.kind !== 'observation' && revision.kind !== 'measurement') invalid()
    if (sample) {
      if (!available.has(sample.sampleId + '/' + sample.version)) invalid()
      if (sample.useEventId) {
        const use = inputs.get(sample.useEventId)
        if (!use || use.run.runId !== record.runId || use.run.recordId !== record.recordId || use.run.version > record.version ||
          use.sample.sampleId !== sample.sampleId || use.sample.version !== sample.version) invalid()
      }
    }
    if (row.snapshot.assets.length) {
      let pins = assets.get(record.revisionId)
      if (!pins) {
        pins = new Set(revision.sourceRefs.map(pin => pin.sourceId + '/' + pin.version))
        assets.set(record.revisionId, pins)
      }
      for (const asset of row.snapshot.assets) if (!pins.has(asset.sourceId + '/' + asset.version)) invalid()
    }
    return {
      authorId: plan.remap('actor', row.authorId), operationId: plan.privateId('operation', row.operationId),
      committedAt: row.committedAt, snapshot: mapMeasurement(row.snapshot, plan.remap, id => plan.privateId('event', id)),
    }
  })
}

export async function publishMeasurements(db: PoolClient, rows: readonly Row[], signal: AbortSignal) {
  for (const row of rows) {
    signal.throwIfAborted()
    await db.query(`INSERT INTO measurements(space_id,author_id,operation_id,committed_at,snapshot)
      VALUES(current_space(),$1,$2,$3,$4)`, [row.authorId, row.operationId, row.committedAt, row.snapshot])
  }
}
