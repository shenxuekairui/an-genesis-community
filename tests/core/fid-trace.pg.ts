import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { AnalysisEvent, AnalysisHistory } from '../../contracts/analyses.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SampleEvent, SampleRef } from '../../contracts/samples.ts'
import { isTraceSnapshot, type TraceRef, type TraceSnapshot } from '../../contracts/trace.ts'
import type { ReverseTraceProjection } from '../../server/src/features/trace/index.ts'
import { sourceFixture } from './source-fixture.ts'

const ref = (kind: TraceRef['kind'], id: string, version = 1): TraceRef => ({ kind, id, version })
const trace = (root: TraceRef) => '/trace/' + root.kind + '/' + root.id
const reverse = (root: TraceRef) => '/reverse-trace/' + root.kind + '/' + root.id + '?version=' + root.version

test('AC14 HTTP trace separates same-name spectra, state at measurement and analysis selection', async () => {
  const f = await sourceFixture()
  const { app, origin, alpha, beta, owner } = f
  async function send(path: string, status: number, payload?: object, actor = alpha) {
    const method = payload ? 'POST' : 'GET'
    const response = await app.inject({
      method, url: '/api/v1' + path,
      headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': randomUUID() }) },
      ...(payload && { payload }),
    })
    expect(response.statusCode, method + ' ' + path).toBe(status)
    expect(response.headers['cache-control']).toBe('no-store')
    return response
  }
  async function createSample(label: string, state: string): Promise<SampleRef> {
    const reply = await send('/sample-events', 201, { action: 'create', value: { label, state } })
    const { sampleId, version } = reply.json<SampleEvent>().outputs[0]!
    return { sampleId, version }
  }
  async function measure(label: string, folder: string, sample: SampleRef) {
    const { sourceId, version } = (await send('/sources', 201, {
      kind: 'external', locator: 'PRIVATE_PATH/' + folder + '/fid', details: { filename: 'fid' },
    })).json<SourceReceipt>()
    const pin = { sourceId, version }
    const record = (await send('/records', 201, {
      kind: 'measurement', body: 'PRIVATE_MEASUREMENT', sourceRefs: [pin],
    })).json<RecordReceipt>()
    expect(record.runId).toBeUndefined()
    const { measurementId } = (await send('/measurements', 201, {
      record, label, sample, assets: [{ ...pin, role: 'original' }], readings: [],
    })).json<Measurement>()
    return { source: ref('source', sourceId, version), result: ref('measurement', measurementId) }
  }
  try {
    const experiment = { kind: 'experiment', execution: 'ended', confirmExecution: true }
    const prep = (await send('/records', 201, { ...experiment, body: 'P-06 PRIVATE_PREP' })).json<RecordReceipt>()
    const electrode = await createSample('T-18', '使用时')
    await send('/run-samples', 201, { role: 'output', run: prep, sample: electrode })
    const testRun = (await send('/records', 201, { ...experiment, body: 'E-018 PRIVATE_RUN' })).json<RecordReceipt>()
    await send('/run-samples', 201, { role: 'input', run: testRun, sample: electrode })
    const sample = await createSample('L-18', '取样后')
    await send('/run-samples', 201, { role: 'output', run: testRun, sample })
    const first = await measure('初测', '甲', sample)
    const next = (await send('/sample-events', 201, {
      action: 'transfer', base: sample, value: { label: 'L-18', state: '转移后' }, reason: 'PRIVATE_TRANSFER',
    })).json<SampleEvent>().outputs[0]!
    expect(next).toMatchObject({ sampleId: sample.sampleId, version: 2 })
    const repeat = await measure('重测', '乙', { sampleId: next.sampleId, version: next.version })
    expect(first.source.id).not.toBe(repeat.source.id)
    expect(first.result.id).not.toBe(repeat.result.id)
    expect((await send('/records', 200)).json().distinctRunCount).toBe(2)

    const command = { action: 'revise', baseSequence: 0, inputs: { measurementIds: [first.result.id], runs: [] },
      label: '处理', body: 'PRIVATE_ANALYSIS', readings: [] }
    const { analysisId } = (await send('/analysis-events', 201, command)).json<AnalysisEvent>()
    await send('/analysis-events', 201, { ...command, analysisId, baseSequence: 1, label: '重新处理' })
    await send('/analysis-events', 201, {
      action: 'select', analysisId, baseSequence: 2, version: 1, reason: 'PRIVATE_REASON',
    })
    const history = (await send('/analyses/' + analysisId, 200)).json<AnalysisHistory>()
    expect(history).toMatchObject({ sequence: 3, latestVersion: 2, selectedVersion: 1 })
    expect((await send('/records', 200)).json().distinctRunCount).toBe(2)

    const p = ref('run', prep.runId!), t = ref('sample', electrode.sampleId), e = ref('run', testRun.runId!)
    const before = ref('sample', sample.sampleId), after = ref('sample', sample.sampleId, 2)
    const v1 = ref('analysis', analysisId), v2 = ref('analysis', analysisId, 2)
    const operations = async () => (await owner.query(
      'SELECT count(*) FROM operations WHERE space_id=$1', [alpha.spaceId])).rows[0].count
    const writes = await operations()
    for (const root of [first.source, repeat.source]) {
      const url = trace(root)
      await send(url, 400)
      await send(url + '?version=1&spaceId=' + alpha.spaceId, 400)
      await send(url + '?version=2', 404)
      const hidden = await send(url + '?version=1', 404, undefined, beta)
      expect(hidden.body).not.toContain(first.result.id)
      const graph = (await send(url + '?version=1', 200)).json<TraceSnapshot>()
      expect(isTraceSnapshot(graph, root)).toBe(true)
      expect(graph.truncated).toBe(false)
      expect(JSON.stringify(graph)).not.toContain('PRIVATE_')
      expect(graph.nodes).toEqual(expect.arrayContaining([
        { ...first.source, label: 'fid', availability: 'external' },
        { ...repeat.source, label: 'fid', availability: 'external' },
        { ...first.result, label: '初测' }, { ...repeat.result, label: '重测' },
        { ...p, label: 'P-06' }, { ...t, label: 'T-18', state: '使用时' }, { ...e, label: 'E-018' },
        { ...before, label: 'L-18', state: '取样后' }, { ...after, label: 'L-18', state: '转移后' },
        { ...v1, label: '处理' }, { ...v2, label: '重新处理' },
      ]))
      expect(graph.nodes.filter(node => node.kind === 'analysis')).toHaveLength(2)
      // Walk upstream by exact typed endpoints. Reject cross-wired sibling
      // measurements even if all expected objects are present in the graph.
      const links = [[p, t], [t, e], [e, before], [before, after],
        [before, first.result], [after, repeat.result], [first.result, first.source],
        [repeat.result, repeat.source], [first.result, v1], [first.result, v2]] as const
      for (const [from, to] of links) {
        const parents = graph.edges.filter(edge => edge.to.kind === to.kind && edge.to.id === to.id &&
          edge.to.version === to.version && edge.from.kind === from.kind)
        expect(parents.map(edge => edge.from)).toEqual([from])
      }

      const path = reverse(root)
      await send(path.split('?')[0]!, 400)
      await send(path + '&spaceId=' + beta.spaceId, 400)
      await send(path + '&maxPaths=999', 400)
      await send(reverse({ ...root, version: 2147483648 }), 400)
      await send(reverse({ ...root, version: 2 }), 404)
      const absent = await send(path, 404, undefined, beta)
      expect(absent.json().error.code).toBe('NOT_FOUND')
      expect(absent.body).not.toContain(first.result.id)
      const result = await send(path, 200)
      expect(result.headers['content-type']).toMatch(/^application\/json/)
      expect(result.rawPayload.byteLength).toBeLessThanOrEqual(4 * 1024 * 1024)
      expect(result.body).not.toMatch(/PRIVATE_|locator|sha256|recordId|spaceId/)
      const projection = result.json<ReverseTraceProjection>()
      expect(projection.root).toEqual(root)
      expect(projection.truncated).toBe(false)
      expect(projection.nodes).toEqual(graph.nodes)
      expect(projection.edges).toEqual(graph.edges)
      const original = root.id === first.source.id
      const measurement = original ? first.result : repeat.result
      const chain = [root, measurement, ...(original ? [] : [after]), before, e, t, p]
      const upstream = projection.paths.find(item => item.steps.at(-1)?.ref.id === p.id)
      expect(upstream?.reachedOrigin).toBe(true)
      expect(upstream?.steps.map(step => step.ref)).toEqual(chain)
      expect(upstream?.steps.map(step => step.label)).toEqual([
        'fid', original ? '初测' : '重测', ...(original ? [] : ['L-18']), 'L-18', 'E-018', 'T-18', 'P-06',
      ])
      const sameName = projection.sameNameGroups.find(group => group.label === 'fid')!
      expect(sameName.members).toHaveLength(2)
      expect(sameName.members.filter(row => row.onReversePath).map(row => row.ref)).toEqual([root])
      const matched = projection.measurements.filter(item => item.onReversePath)
      expect(matched.map(item => item.ref)).toEqual([measurement])
      expect(matched[0]!.sampleStates).toEqual([{
        ref: original ? before : after, label: 'L-18', state: original ? '取样后' : '转移后',
      }])
      expect(matched[0]!.assetRefs).toEqual([root])
      expect(projection.analysisGroups).toMatchObject([{ analysisId, latestVersion: 2, selectedVersion: null }])
    }
    const fromSample = (await send(reverse(before), 200)).json<ReverseTraceProjection>()
    expect(fromSample.paths.map(path => path.steps.map(step => step.ref))).toContainEqual([before, e, t, p])
    expect(fromSample.downstreamPaths.map(path => path.steps.map(step => step.ref)))
      .toContainEqual([before, first.result, first.source])
    await send(reverse(before), 404, undefined, beta)
    expect(await operations()).toBe(writes)

    const isolated = (await send('/sources', 201, { kind: 'text', text: 'PRIVATE_TEXT' })).json<SourceReceipt>()
    const target = ref('source', isolated.sourceId, isolated.version)
    const visible = await send(reverse(target), 200)
    expect(visible.json().isolatedRoot).toBe(true)
    expect(visible.body).not.toContain('PRIVATE_TEXT')
    const preview = (await send('/trash/preview', 200, target)).json()
    const { trashId } = (await send('/trash', 201, { preview, confirm: true })).json()
    try {
      expect((await send(reverse(target), 404)).json().error.code).toBe('NOT_FOUND')
    } finally {
      await send('/trash/' + trashId + '/restore', 200, { confirm: true })
    }
    expect((await send(reverse(target), 200)).json()).toEqual(visible.json())

    // The service bounds path expansion independently of the snapshot.
    const parent = await createSample('分装组', '待分装')
    await send('/sample-events', 201, { action: 'split', parent,
      children: Array.from({ length: 33 }, (_, i) => ({ label: '分装 ' + (i + 1), state: '独立保存' })) })
    const wide = (await send(reverse(ref('sample', parent.sampleId)), 200)).json<ReverseTraceProjection>()
    expect(wide.nodes).toHaveLength(34)
    expect(wide.downstreamPaths).toHaveLength(32)
    expect(wide).toMatchObject({ truncated: true, pathsTruncated: true, snapshotTruncated: false })
  } finally {
    try {
      for (const table of ['analysis_events', 'measurements', 'run_samples', 'sample_parents', 'sample_states', 'sample_events']) {
        await owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
      }
    } finally { await f.close() }
  }
})
