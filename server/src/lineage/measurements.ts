import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  isMeasurement, isMeasurementCommand, type Measurement, type MeasurementCommand, type MeasurementPage,
} from '../../../contracts/measurements.ts'
import type { SampleQuery } from '../../../contracts/samples.ts'
import { baseline, invalid, missing, read, stale, type Context } from '../records/store.ts'
import { Failure } from '../identity/service.ts'
import { detail, reconcile } from '../sources/service.ts'
import { readSample } from './store.ts'

export async function saveMeasurement(ctx: Context, cmd: MeasurementCommand) {
  if (!isMeasurementCommand(cmd)) throw invalid()
  const { db, actor, operation } = ctx
  const { record, sample } = cmd
  const revision = await baseline(db, record.recordId, record.version)
  if (revision.revisionId !== record.revisionId || revision.runId !== record.runId) throw invalid()
  if (revision.kind === 'experiment' || revision.kind === 'plan') {
    if (!revision.runId) throw invalid()
  } else if (revision.kind !== 'measurement' && revision.kind !== 'observation') throw invalid()
  if (sample) {
    if (sample.useEventId) {
      const used = await db.query(`SELECT 1 FROM run_samples WHERE space_id=current_space() AND event_id=$1
        AND sample_id=$2 AND sample_version=$3 AND run_id=$4 AND record_id=$5 AND record_version<=$6
        AND NOT is_trashed('sample',sample_id)`,
      [sample.useEventId, sample.sampleId, sample.version, record.runId, record.recordId, record.version])
      if (!used.rowCount) throw missing()
    } else {
      const state = await readSample(db, sample.sampleId)
      if (state.version !== sample.version || state.consumed) throw stale()
    }
  }
  const pins = new Set(revision.sourceRefs.map(p => p.sourceId + '/' + p.version))
  const checked = new Set<string>()
  for (const asset of cmd.assets) {
    const key = asset.sourceId + '/' + asset.version
    if (!pins.has(key)) throw invalid()
    if (checked.has(key)) continue
    const view = await detail(db, asset.sourceId, asset.version)
    await reconcile(db, actor, view, ctx.storage)
    if (view.files.some(file => file.state !== 'verified')) throw new Failure(409, 'ATTACHMENT_MISSING')
    checked.add(key)
  }
  const result: Measurement = { ...cmd, measurementId: randomUUID() }
  await db.query(`INSERT INTO measurements(space_id,author_id,operation_id,snapshot)
    VALUES(current_space(),$1,$2,$3)`, [actor.id, operation, result])
  return result
}

export async function readMeasurement(db: PoolClient, measurementId: string) {
  const { rows: [row] } = await db.query<{ snapshot: Measurement }>(`SELECT snapshot FROM measurements
    WHERE space_id=current_space() AND measurement_id=$1 AND NOT is_trashed('record',record_id)
      AND NOT is_trashed('measurement',measurement_id)`, [measurementId])
  if (!row) throw missing()
  if (!isMeasurement(row.snapshot) || row.snapshot.measurementId !== measurementId) throw new Error('INVALID_MEASUREMENT')
  return row.snapshot
}

export async function listMeasurements(db: PoolClient, recordId: string, query: SampleQuery): Promise<MeasurementPage> {
  const size = Number(query.limit ?? '50')
  if (!Number.isInteger(size) || size < 1 || size > 100) throw invalid()
  await read(db, recordId)
  // A compensated continuation leaves the shared run visible.
  const { rows } = await db.query<{ snapshot: Measurement }>(`SELECT snapshot FROM measurements
    WHERE space_id=current_space() AND record_id=$1 AND ($2::uuid IS NULL OR measurement_id>$2)
      AND NOT is_trashed('measurement',measurement_id)
    ORDER BY measurement_id LIMIT $3`, [recordId, query.after ?? null, size + 1])
  const items = rows.slice(0, size).map(row => row.snapshot)
  if (!items.every(isMeasurement)) throw new Error('INVALID_MEASUREMENT')
  return { items, next: rows.length > size ? items[size - 1]!.measurementId : null }
}
