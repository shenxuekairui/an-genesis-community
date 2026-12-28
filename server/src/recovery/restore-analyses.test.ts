import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { AnalysisEvent } from '../../../contracts/analyses.ts'
import type { Measurement } from '../../../contracts/measurements.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { mapAnalysis, remapAnalyses } from './restore-analyses.ts'
import { planRestoreIds } from './restore-ids.ts'

function fixture() {
  const analysisId = randomUUID(), otherId = randomUUID(), authorId = randomUUID(), reviewer = randomUUID()
  const pin = () => ({ recordId: randomUUID(), revisionId: randomUUID(), runId: randomUUID(), version: 2 })
  const first = pin(), retry = pin(), runs = [first, retry]
  const createdAt = '2026-12-24T11:20:00.123Z'
  const revisions = runs.map((run, i): { snapshot: RecordDetail } => ({ snapshot: {
    ...run, kind: 'experiment', execution: i ? 'ended' : 'aborted', filing: 'unfiled', createdAt, modifiedAt: createdAt,
    occurred: { precision: 'unknown', localDate: null }, events: [], relatedIds: [], mergedIds: [],
    mergedInto: null, sections: {}, sourceRefs: [], body: '合成运行',
  } }))
  const measurement: Measurement = { measurementId: randomUUID(), record: retry, assets: [], label: '合成测量',
    readings: [{ label: '合成读数', status: 'quantified', raw: '0.00', unit: 'mV' }] }
  const measurements = [{ snapshot: measurement }]
  const original = {
    analysisId, action: 'revise' as const, sequence: 1, baseSequence: 0, version: 1,
    inputs: { measurementIds: [measurement.measurementId], runs },
    label: retry.runId, body: analysisId, readings: measurement.readings,
  }
  const selected = { action: 'select' as const, analysisId, baseSequence: 1, sequence: 2, version: 1, reason: first.recordId }
  const repeated = { ...original, baseSequence: 2, sequence: 3, version: 2, body: '重分析' }
  const events: AnalysisEvent[] = [
    original, { ...original, analysisId: otherId, inputs: { measurementIds: [], runs } },
    selected, repeated, { ...selected, baseSequence: 3, sequence: 4 },
    { ...original, baseSequence: 4, sequence: 5, version: 3, body: '追加分析' },
  ]
  const rows = events.map(snapshot => ({
    snapshot: structuredClone(snapshot), authorId: snapshot.action === 'select' ? reviewer : authorId,
    operationId: randomUUID(), committedAt: '2026-12-24T11:20:00.123456Z',
  }))
  const plan = planRestoreIds([
    { kind: 'analysis', id: analysisId }, { kind: 'analysis', id: otherId },
    { kind: 'measurement', id: measurement.measurementId },
    { kind: 'actor', id: authorId }, { kind: 'actor', id: reviewer },
    ...runs.flatMap(run => [
      { kind: 'record' as const, id: run.recordId }, { kind: 'revision' as const, id: run.revisionId },
      { kind: 'run' as const, id: run.runId },
    ]),
  ], undefined, { operationIds: rows.map(row => row.operationId), eventIds: [] })
  const restore = () => remapAnalyses(plan, rows, revisions, measurements)
  return { rows, restore, plan, original, selected, runs, measurement, measurements, revisions }
}

test('analysis restore keeps aborted and retried pins, separate choices and literal text through ID changes', () => {
  const { rows, restore, plan, original, selected, runs, measurement } = fixture()
  const untouched = structuredClone(rows)
  const result = restore()
  const mapped = plan.remap('analysis', original.analysisId)
  expect(result.map(r => [r.snapshot.sequence, r.snapshot.version, r.snapshot.action])).toEqual([
    [1, 1, 'revise'], [1, 1, 'revise'], [2, 1, 'select'], [3, 2, 'revise'], [4, 1, 'select'], [5, 3, 'revise'],
  ])
  expect(result[0]!.snapshot).toEqual({ ...original, analysisId: mapped, inputs: {
    measurementIds: [plan.remap('measurement', measurement.measurementId)],
    runs: runs.map(pin => ({ version: pin.version, recordId: plan.remap('record', pin.recordId),
      revisionId: plan.remap('revision', pin.revisionId), runId: plan.remap('run', pin.runId) })),
  } })
  expect(result[2]!.snapshot).toEqual({ ...selected, analysisId: mapped })
  for (const [i, row] of rows.entries()) {
    expect(result[i]).toMatchObject({ committedAt: row.committedAt, authorId: plan.remap('actor', row.authorId),
      operationId: plan.privateId('operation', row.operationId) })
    expect(mapAnalysis(result[i]!.snapshot, (kind, id) => plan.after(kind, id).ref))
      .toEqual(mapAnalysis(row.snapshot, (kind, id) => plan.before(kind, id).ref))
  }
  expect(rows).toEqual(untouched)
})

test('analysis preflight rejects missing, reordered, reused or discontinuous revisions and invented selections', () => {
  type Rows = ReturnType<typeof fixture>['rows']
  const mutations: ((rows: Rows) => void)[] = [
    rows => rows.splice(0, 1), rows => rows.splice(2, 1), rows => rows.reverse(),
    rows => { rows[2]!.operationId = rows[0]!.operationId },
    rows => { rows[3]!.snapshot.baseSequence = 1 },
    rows => { rows[3]!.snapshot.version = 3 },
    rows => { rows[4]!.snapshot.version = 3 },
    rows => { rows[5]!.snapshot.version = 2 },
    rows => { Object.assign(rows[4]!.snapshot, { reason: '  ' }) },
    rows => { Object.assign(rows[3]!, { session: 'secret' }) },
  ]
  for (const mutate of mutations) {
    const { rows, restore } = fixture()
    mutate(rows)
    expect(restore).toThrow('INVALID_ANALYSIS_HISTORY')
  }
})

test('analysis input pins must resolve against the exact history and cannot change after first submission', () => {
  type Data = ReturnType<typeof fixture>
  function revision(data: Data, i: number) {
    const event = data.rows[i]!.snapshot
    if (event.action !== 'revise') throw new Error('INVALID_FIXTURE')
    return event
  }
  const mutations: ((data: Data) => void)[] = [
    data => data.measurements.pop(),
    data => { data.revisions[1]!.snapshot.execution = 'draft' },
    data => { data.revisions[0]!.snapshot.kind = 'note' },
    data => { revision(data, 0).inputs.runs[0]!.version = 1 },
    data => { revision(data, 0).inputs.runs[0]!.revisionId = data.runs[1]!.revisionId },
    data => { revision(data, 0).inputs.runs[0]!.recordId = data.runs[1]!.recordId },
    data => { revision(data, 0).inputs.runs[0]!.runId = randomUUID() },
    data => { revision(data, 0).inputs.measurementIds.push(data.measurement.measurementId) },
    data => { revision(data, 3).inputs.runs.reverse() },
    data => { revision(data, 5).inputs.measurementIds = [] },
    data => { revision(data, 1).inputs.runs = [] },
    data => { revision(data, 3).readings[0]!.label = '\u200b' },
  ]
  for (const mutate of mutations) {
    const data = fixture()
    mutate(data)
    expect(data.restore).toThrow('INVALID_ANALYSIS_HISTORY')
  }
})
