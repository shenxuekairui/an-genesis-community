import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { Measurement } from '../../../contracts/measurements.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { planSamples } from '../lineage/samples.ts'
import { planRestoreIds } from './restore-ids.ts'
import { mapMeasurement, remapMeasurements } from './restore-measurements.ts'

function fixture() {
  const authorId = randomUUID(), operationId = randomUUID(), sourceId = randomUUID()
  const run = { recordId: randomUUID(), revisionId: randomUUID(), runId: randomUUID(), version: 2 }
  const createdAt = '2026-12-24T11:20:00.123Z'
  const revision: RecordDetail = {
    ...run, kind: 'experiment', execution: 'ended', filing: 'unfiled', createdAt, modifiedAt: createdAt,
    occurred: { precision: 'unknown', localDate: null }, events: [], relatedIds: [], mergedIds: [],
    mergedInto: null, sections: {}, sourceRefs: [{ sourceId, version: 2 }], body: '合成运行',
  }
  const start = planSamples({ action: 'create', value: { label: '样品', state: '使用时' } }, new Map())
  const first = start.outputs[0]!
  const sample = { sampleId: first.sampleId, version: 1 }
  const consume = planSamples({ action: 'consume', base: sample, confirmed: true, reason: '已使用' },
    new Map([[first.sampleId, first]]))
  const events = [{ snapshot: start }, { snapshot: consume }]
  const use = { eventId: randomUUID(), role: 'input' as const, run, sample }
  const m: Measurement = {
    measurementId: randomUUID(), label: run.runId, record: run, sample: { ...sample, useEventId: use.eventId },
    assets: [{ role: 'original', sourceId, version: 2 }],
    readings: [{ label: sourceId, status: 'quantified', raw: '0.00', unit: 'mV' },
      { label: '合成', status: 'not_detected' }],
  }
  const plan = planRestoreIds([
    { kind: 'measurement', id: m.measurementId }, { kind: 'actor', id: authorId }, { kind: 'source', id: sourceId },
    { kind: 'record', id: run.recordId }, { kind: 'revision', id: run.revisionId },
    { kind: 'run', id: run.runId }, { kind: 'sample', id: sample.sampleId },
  ], undefined, { operationIds: [operationId], eventIds: [use.eventId] })
  const row = { operationId, authorId, snapshot: m, committedAt: '2026-12-24T11:20:00.123456Z' }
  const restore = (snapshot: Measurement, record = revision, binding = use) =>
    remapMeasurements(plan, [{ ...row, snapshot }], [{ snapshot: record }], events, [{ snapshot: binding }])[0]!
  return { m, row, plan, restore, revision, sample, use, sourceId }
}

test('measurement mapping preserves historic inputs, literal ID text, exact decimals and evidence order', () => {
  const { m, row, plan, restore, sample, use, sourceId } = fixture()
  const before = structuredClone(m)
  const mapped = restore(m)
  expect(mapped).toEqual({
    committedAt: row.committedAt, authorId: plan.remap('actor', row.authorId),
    operationId: plan.privateId('operation', row.operationId),
    snapshot: {
      ...before, measurementId: plan.remap('measurement', m.measurementId),
      record: { version: 2, recordId: plan.remap('record', m.record.recordId),
        revisionId: plan.remap('revision', m.record.revisionId), runId: plan.remap('run', m.record.runId!) },
      assets: [{ role: 'original', version: 2, sourceId: plan.remap('source', sourceId) }],
      sample: { version: 1, sampleId: plan.remap('sample', sample.sampleId), useEventId: plan.privateId('event', use.eventId) },
    },
  })
  expect(m).toEqual(before)
  expect(restore({ ...m, sample }).snapshot.sample).not.toHaveProperty('useEventId')
  const evidence = mapMeasurement(m, (kind, id) => plan.before(kind, id).ref, () => 'event-1')
  expect(evidence.sample?.useEventId).toBe('event-1')
  expect(evidence.label).toBe(m.record.runId)
  expect(evidence.readings).toEqual(before.readings)
})

test('preflight rejects invalid revisions, substituted source or input versions and missing real runs', () => {
  const { m, revision, restore, sample, use } = fixture()
  for (const change of [
    { record: { ...m.record, version: 1 } }, { record: { ...m.record, revisionId: randomUUID() } },
    { record: { ...m.record, recordId: randomUUID() } }, { record: { ...m.record, runId: randomUUID() } },
    { sample: { ...sample, version: 2 } }, { sample: { ...sample, useEventId: randomUUID() } },
    { assets: [{ ...m.assets[0]!, version: 1 }] }, { readings: [{ label: '合成', status: 'quantified', raw: '0' }] },
    { hidden: 'unexpected' },
  ]) expect(() => restore({ ...m, ...change } as Measurement)).toThrow('INVALID_MEASUREMENT_HISTORY')
  for (const binding of [
    { ...use, sample: { ...sample, version: 2 } }, { ...use, run: { ...use.run, version: 3 } },
    { ...use, run: { ...use.run, runId: randomUUID() } },
  ]) expect(() => restore(m, revision, binding)).toThrow('INVALID_MEASUREMENT_HISTORY')
  const { recordId, revisionId, version } = m.record
  const standalone = { ...m, record: { recordId, revisionId, version } }
  delete standalone.sample
  const draft: RecordDetail = { ...revision, execution: 'draft' }
  delete draft.runId
  expect(() => restore(standalone, draft)).toThrow('INVALID_MEASUREMENT_HISTORY')
  expect(restore(standalone, { ...draft, kind: 'observation' }).snapshot.record).not.toHaveProperty('runId')
})
