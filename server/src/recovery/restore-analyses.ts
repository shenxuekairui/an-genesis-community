import { isDeepStrictEqual } from 'node:util'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { analysisEvent, isAnalysisEvent, type AnalysisEvent } from '../../../contracts/analyses.ts'
import { id } from '../../../contracts/identity.ts'
import type { Measurement } from '../../../contracts/measurements.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { planRestoreIds } from './restore-ids.ts'

const rowSchema = T.Object({
  authorId: id, operationId: id, snapshot: analysisEvent,
  committedAt: T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' }),
}, { additionalProperties: false })
type Row = Static<typeof rowSchema>
type Plan = ReturnType<typeof planRestoreIds>
type Reference = 'analysis' | 'measurement' | 'record' | 'revision' | 'run'
type Inputs = Extract<AnalysisEvent, { action: 'revise' }>['inputs']

export async function readBackupAnalyses(db: PoolClient) {
  const { rows } = await db.query<Row>(`SELECT author_id AS "authorId", operation_id AS "operationId",
    to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt", snapshot
    FROM analysis_events WHERE space_id=current_space() ORDER BY analysis_id,seq`)
  return rows
}

export function mapAnalysis(event: AnalysisEvent, ref: (kind: Reference, id: string) => string): AnalysisEvent {
  const copy = structuredClone(event)
  copy.analysisId = ref('analysis', event.analysisId)
  if (copy.action === 'revise') {
    copy.inputs.measurementIds = copy.inputs.measurementIds.map(value => ref('measurement', value))
    for (const run of copy.inputs.runs) {
      run.recordId = ref('record', run.recordId)
      run.revisionId = ref('revision', run.revisionId)
      run.runId = ref('run', run.runId)
    }
  }
  return copy
}

function invalid(): never { throw new Error('INVALID_ANALYSIS_HISTORY') }

// The source revision and measurement inventories use the original IDs.
// Sequence counts every decision. Only a revision creates a new selectable version.
export function remapAnalyses(plan: Plan, rows: readonly Row[], revisions: readonly { snapshot: RecordDetail }[],
  measurements: readonly { snapshot: Measurement }[]): Row[] {
  const records = new Map(revisions.map(r => [r.snapshot.revisionId, r.snapshot]))
  const measured = new Set(measurements.map(m => m.snapshot.measurementId))
  const histories = new Map<string, { sequence: number, latest: number, inputs: Inputs }>()
  const operations = new Set<string>()
  return rows.map(row => {
    if (!Check(rowSchema, row) || !isAnalysisEvent(row.snapshot) || operations.has(row.operationId)) invalid()
    operations.add(row.operationId)
    const e = row.snapshot
    const prior = histories.get(e.analysisId)
    if (e.baseSequence !== (prior?.sequence ?? 0)) invalid()
    if (e.action === 'revise') {
      if (e.version !== (prior?.latest ?? 0) + 1) invalid()
      if (prior) {
        if (!isDeepStrictEqual(e.inputs, prior.inputs)) invalid()
      } else {
        if (e.inputs.measurementIds.some(key => !measured.has(key))) invalid()
        for (const pin of e.inputs.runs) {
          const record = records.get(pin.revisionId)
          if (!record || record.recordId !== pin.recordId || record.runId !== pin.runId ||
            record.version !== pin.version || !['experiment', 'plan'].includes(record.kind) ||
            !['running', 'ended', 'aborted'].includes(record.execution)) invalid()
        }
      }
      histories.set(e.analysisId, { sequence: e.sequence, latest: e.version, inputs: e.inputs })
    } else {
      if (!prior || e.version > prior.latest) invalid()
      prior.sequence = e.sequence
    }
    return {
      authorId: plan.remap('actor', row.authorId), operationId: plan.privateId('operation', row.operationId),
      committedAt: row.committedAt, snapshot: mapAnalysis(e, plan.remap),
    }
  })
}

// Preflight requires strictly increasing sequence within each analysis. Preserve
// that order even when remapped analysis IDs sort differently in the target.
export async function publishAnalyses(db: PoolClient, rows: readonly Row[], signal: AbortSignal) {
  for (const row of rows) {
    signal.throwIfAborted()
    await db.query(`INSERT INTO analysis_events(space_id,author_id,operation_id,committed_at,snapshot)
      VALUES(current_space(),$1,$2,$3,$4)`, [row.authorId, row.operationId, row.committedAt, row.snapshot])
  }
}
