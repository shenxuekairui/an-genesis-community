import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { isAnalysisEvent, type AnalysisEvent } from '../../../../contracts/analyses.ts'
import { isHandoffInput, type HandoffInput } from '../../../../contracts/handoff-input.ts'
import { isMeasurement } from '../../../../contracts/measurements.ts'
import type { RecordReceipt } from '../../../../contracts/records.ts'
import { Failure } from '../../identity/service.ts'
import { invalid, missing, type Access } from '../../records/store.ts'
import { label, sourceKey } from './scope-selection.ts'
import { selectedFields } from './field-proof.ts'
import { displayText, readHandoffScope, type HandoffBindings, type HandoffSelection } from './scope.ts'

type Revision = HandoffBindings['records'][number]
type RevisionView = { pin: Revision, record: HandoffInput['process']['records'][number], run?: string }
type MeasurementRow = {
  measurementId: string, recordId: string, revisionId: string, committedAt: string, snapshot: unknown
}
type EventRow = { analysisId: string, sequence: number, version: number, committedAt: string, snapshot: unknown }
type RevisionEvent = Extract<AnalysisEvent, { action: 'revise' }>
type History = {
  sequence: number, committedAt: string, revisions: RevisionEvent[], selected: number | null, choice: number | null
}

// Bound each history query like the report reader. Never publish a partial page.
const limit = 4096
function checkSize(size: number) {
  if (size > limit) throw new Failure(413, 'FILE_TOO_LARGE')
}

// The workflow, measurements and analysis events use the same PostgreSQL
// UTC format. Keep all six digits including across backup/restore.
function checkTime(stamp: string, asOf: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(stamp) || stamp > asOf) throw missing()
}

function matches(pin: Revision, ref: RecordReceipt) {
  return pin.recordId === ref.recordId && pin.revisionId === ref.revisionId &&
    pin.version === ref.version && pin.runId === ref.runId
}

async function measurementsFor(db: PoolClient, pins: HandoffBindings, views: Map<string, RevisionView>) {
  const { rows } = await db.query<MeasurementRow>(`SELECT m.measurement_id AS "measurementId",
      m.record_id AS "recordId",m.revision_id AS "revisionId",m.snapshot,
      to_char(m.committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt"
    FROM measurements m WHERE m.space_id=current_space() AND m.revision_id=ANY($1::uuid[])
      AND m.committed_at<=$2::timestamptz AND NOT is_trashed('record',m.record_id)
      AND NOT is_trashed('measurement',m.measurement_id)
      AND (m.sample_id IS NULL OR NOT is_trashed('sample',m.sample_id))
    ORDER BY m.measurement_id LIMIT $3`, [[...views.keys()], pins.asOf, limit + 1])
  checkSize(rows.length)
  const sources = new Map(pins.sources.map(s => [sourceKey(s), s.code]))
  const measurements: HandoffInput['measurements'] = []
  const codes = new Map<string, string>()
  const bindings = []
  for (const row of rows) {
    const m = row.snapshot
    checkTime(row.committedAt, pins.asOf)
    if (!isMeasurement(m) || m.measurementId !== row.measurementId || codes.has(m.measurementId) ||
        m.record.revisionId !== row.revisionId || m.record.recordId !== row.recordId) throw missing()
    const view = views.get(row.revisionId)
    if (!view) continue
    if (!matches(view.pin, m.record) || (!view.run && !['observation', 'measurement'].includes(view.record.kind))) {
      throw missing()
    }
    // An event-only citation, the same asset on a different record, and a
    // newer version of the same source cannot authorize this measurement.
    const assets = m.assets.flatMap(asset => {
      const code = sources.get(sourceKey(asset))
      return code && view.record.evidence.some(ref => ref.code === code && ref.version === asset.version)
        ? [{ code, version: asset.version, role: asset.role }] : []
    })
    if (assets.length !== m.assets.length) continue
    const code = label('M', codes.size + 1)
    codes.set(m.measurementId, code)
    const refs = new Map(assets.map(({ code, version }) => [code + '/' + version, { code, version }]))
    measurements.push({ code, label: m.label, record: view.pin.code, ...(view.run && { run: view.run }),
      readings: m.readings, sources: [...refs.values()] })
    bindings.push({ code, measurementId: m.measurementId, record: m.record, assets, committedAt: row.committedAt })
  }
  return { measurements, codes, bindings }
}

// A direct run input cites its entire revision. If even one of that revision's
// events or source references was removed, do not disclose analyses of the
// uncut run. A measurement input instead cites its own approved asset set.
const historyQuery = `WITH complete_runs AS (
    SELECT r.id,r.record_id,p.run_id FROM jsonb_to_recordset($1::jsonb)
      AS p(revision_id uuid,run_id uuid,events int,refs int)
    JOIN revisions r ON r.space_id=current_space() AND r.id=p.revision_id
    WHERE r.snapshot->>'runId'=p.run_id::text AND jsonb_array_length(r.snapshot->'events')=p.events
      AND jsonb_array_length(r.snapshot->'sourceRefs') + coalesce((
        SELECT sum(jsonb_array_length(e->'sourceRefs')) FROM jsonb_array_elements(r.snapshot->'events') e
      ),0)=p.refs
  ), eligible AS (
    SELECT v.space_id,v.analysis_id FROM visible_analyses v JOIN analysis_inputs i USING(space_id,analysis_id)
    LEFT JOIN complete_runs c ON (c.id,c.record_id,c.run_id)=(i.revision_id,i.record_id,i.input_id)
    WHERE v.space_id=current_space() GROUP BY v.space_id,v.analysis_id
    HAVING bool_and(CASE WHEN i.kind='measurement' THEN i.input_id=ANY($2::uuid[])
      ELSE i.kind='run' AND c.id IS NOT NULL END)
  )
  SELECT e.analysis_id AS "analysisId",e.seq AS sequence,e.version,e.snapshot,
    to_char(e.committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt"
  FROM eligible a JOIN analysis_events e USING(space_id,analysis_id)
  WHERE e.space_id=current_space() AND e.committed_at<=$3::timestamptz
  ORDER BY e.analysis_id,e.seq LIMIT $4`

function histories(rows: EventRow[], asOf: string) {
  const result = new Map<string, History>()
  for (const row of rows) {
    const e = row.snapshot
    checkTime(row.committedAt, asOf)
    if (!isAnalysisEvent(e) || e.analysisId !== row.analysisId ||
        e.sequence !== row.sequence || e.version !== row.version) throw missing()
    const state: History = result.get(e.analysisId) ?? {
      sequence: 0, committedAt: '', revisions: [], selected: null, choice: null,
    }
    // A non-prefix cutoff or a clock reversal must not select a different
    // scientific version under the same workflow.
    if (e.baseSequence !== state.sequence || row.committedAt < state.committedAt) throw missing()
    if (e.action === 'revise') {
      if (e.version !== state.revisions.length + 1 ||
          (state.revisions.length && !isDeepStrictEqual(e.inputs, state.revisions[0]!.inputs))) throw missing()
      state.revisions.push(e)
    } else {
      if (e.version > state.revisions.length) throw missing()
      state.selected = e.version
      state.choice = e.sequence
    }
    state.sequence = e.sequence
    state.committedAt = row.committedAt
    result.set(e.analysisId, state)
  }
  return result
}

async function analysesFor(db: PoolClient, views: Map<string, RevisionView>, measured: Map<string, string>, asOf: string) {
  const runs = [...views.values()].flatMap(({ pin, record }) => !pin.runId ? [] : [{
    revision_id: pin.revisionId, run_id: pin.runId, events: record.events.length,
    refs: record.events.reduce((n, e) => n + e.evidence.length, record.evidence.length),
  }])
  const { rows } = runs.length || measured.size
    ? await db.query<EventRow>(historyQuery, [JSON.stringify(runs), [...measured.keys()], asOf, limit + 1])
    : { rows: [] }
  checkSize(rows.length)
  const analyses: HandoffInput['analyses'] = []
  const bindings = []
  for (const [analysisId, state] of histories(rows, asOf)) {
    const { inputs } = state.revisions[0]!
    const inputRuns = inputs.runs.map(ref => views.get(ref.revisionId))
    if (inputRuns.some((view, i) => !view?.run || !matches(view.pin, inputs.runs[i]!)) ||
        inputs.measurementIds.some(id => !measured.has(id))) continue
    const code = label('A', bindings.length + 1)
    for (const e of state.revisions) {
      analyses.push({ code, version: e.version, label: e.label, body: e.body, readings: e.readings,
        selected: e.version === state.selected, runs: inputRuns.map(view => view!.run!),
        measurements: inputs.measurementIds.map(id => measured.get(id)!) })
    }
    bindings.push({ code, analysisId, inputs, sequence: state.sequence, selectedVersion: state.selected,
      selectionSequence: state.choice, versions: state.revisions.map(({ version, sequence }) => ({ version, sequence })) })
  }
  return { analyses, bindings }
}

function publicInput(candidate: HandoffInput) {
  // Whitelist projection has removed private objects. Guard copied paths and
  // UUIDs in approved text as well. Never substitute a different numeric unit.
  const value: unknown = JSON.parse(JSON.stringify(candidate, (key, item) => {
    if (typeof item !== 'string') return item
    const text = displayText(item)
    if (key === 'unit' && text !== item) throw invalid()
    return text
  }))
  if (!isHandoffInput(value)) throw invalid()
  return value
}

// Run once inside authorized() after enterBusiness(). The workflow commit
// (inclusive) is the only cutoff. No current-head fallback, attachment bytes
// or independently supplied facts. Only input may cross the renderer boundary.
export async function readHandoffInput(ctx: Pick<Access, 'db' | 'actor'>, selection: HandoffSelection) {
  const choice = structuredClone(selection)
  const scope = await readHandoffScope(ctx, choice)
  const fields = choice.fields && await selectedFields(ctx, scope, choice.fields)
  const pins = scope.bindings()
  const runCodes = new Map(pins.runs.map(run => [run.runId, run.code]))
  const views = new Map<string, RevisionView>()
  for (const [i, pin] of pins.records.entries()) {
    const record = scope.projection.process.records[i]!
    const run = pin.runId && runCodes.get(pin.runId)
    if (record.code !== pin.code || record.version !== pin.version || (pin.runId && !run)) throw missing()
    views.set(pin.revisionId, { pin, record, ...(run && { run }) })
  }
  const measured = await measurementsFor(ctx.db, pins, views)
  const analyzed = await analysesFor(ctx.db, views, measured.codes, pins.asOf)
  const input = publicInput({ format: 'an-genesis-handoff-input', version: 1, ...scope.projection,
    measurements: measured.measurements, analyses: analyzed.analyses, ...(fields && { fields }) })
  const bindings = { ...pins, measurements: measured.bindings, analyses: analyzed.bindings }
  return { input, bindings: () => structuredClone(bindings) }
}

export type HandoffLineage = Awaited<ReturnType<typeof readHandoffInput>>
export type HandoffLineageBindings = ReturnType<HandoffLineage['bindings']>
