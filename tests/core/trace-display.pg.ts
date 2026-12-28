import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SampleEvent } from '../../contracts/samples.ts'
import { isTraceSnapshot, type TraceSnapshot } from '../../contracts/trace.ts'
import { sourceFixture } from './source-fixture.ts'

test('K4 visibly quotes direction marks without changing a source, pinned state, history or replay', async () => {
  const f = await sourceFixture()
  const { app, origin, alpha, beta } = f
  async function request(path: string, payload?: object, actor = alpha, key = randomUUID()) {
    const reply = await app.inject({
      method: payload ? 'POST' : 'GET', url: '/api/v1' + path,
      headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(payload && { 'idempotency-key': key }) },
      ...(payload && { payload }),
    })
    expect(reply.statusCode, path).toBe(actor === beta ? 404 : payload ? 201 : 200)
    expect(reply.headers['cache-control']).toBe('no-store')
    return reply
  }
  try {
    const value = { label: 'L\u200E-18', state: '状态\u061C\u200F一' }
    const create = { action: 'create', value }
    const key = randomUUID()
    const original = (await request('/sample-events', create, alpha, key)).json<SampleEvent>()
    const { sampleId, version } = original.outputs[0]!
    const sample = { sampleId, version }
    const filename = 'fi\u200Fd'
    const source = (await request('/sources', {
      kind: 'external', locator: 'PRIVATE_PATH/fid', details: { filename },
    })).json<SourceReceipt>()
    const pin = { sourceId: source.sourceId, version: source.version }
    const record = (await request('/records', {
      kind: 'measurement', body: 'PRIVATE_RECORD', sourceRefs: [pin],
    })).json<RecordReceipt>()
    const measurement = (await request('/measurements', {
      record, label: '测\u061C量', sample, assets: [{ ...pin, role: 'original' }], readings: [],
    })).json<Measurement>()
    const { measurementId } = measurement
    const analysis = (await request('/analysis-events', {
      action: 'revise', baseSequence: 0, inputs: { measurementIds: [measurementId], runs: [] },
      label: '测[U+061C]量', body: 'PRIVATE_ANALYSIS', readings: [],
    })).json<AnalysisEvent>()
    await request('/sample-events', { action: 'transfer', base: sample,
      value: { label: 'L[U+200E]-18', state: '甲\u200D乙' }, reason: '移交' })
    const path = '/trace/source/' + source.sourceId + '?version=' + source.version
    const denied = await request(path, undefined, beta)
    expect(denied.body).not.toContain(sampleId)
    const response = await request(path)
    const graph = response.json<TraceSnapshot>()
    expect(isTraceSnapshot(graph, { kind: 'source', id: pin.sourceId, version: pin.version })).toBe(true)
    expect(JSON.stringify(graph)).not.toMatch(/[\u061C\u200E\u200F]|PRIVATE_/u)
    expect(graph.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sampleId, version: 1, label: 'L[U+200E]-18', state: '状态[U+061C][U+200F]一' }),
      expect.objectContaining({ id: sampleId, version: 2, label: 'L[U+005B]U+200E]-18', state: '甲\u200D乙' }),
      expect.objectContaining({ id: measurementId, label: '测[U+061C]量' }),
      expect.objectContaining({ id: analysis.analysisId, label: '测[U+005B]U+061C]量' }),
      expect.objectContaining({ id: source.sourceId, label: 'fi[U+200F]d' }),
    ]))
    expect((await request(path)).json()).toEqual(graph)
    expect((await request('/samples/' + sampleId + '?version=1')).json()).toMatchObject(value)
    expect((await request('/measurements/' + measurementId)).json()).toMatchObject({ label: '测\u061C量' })
    expect((await request('/sources/' + source.sourceId)).body).toContain(filename)
    expect((await request('/sample-events', create, alpha, key)).json()).toEqual(original)
  } finally {
    try {
      for (const table of ['analysis_events', 'measurements', 'sample_parents', 'sample_states', 'sample_events']) {
        await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
      }
    } finally { await f.close() }
  }
})
