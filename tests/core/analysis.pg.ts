import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { AnalysisEvent, AnalysisHistory, AnalysisPage } from '../../contracts/analyses.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { isTraceSnapshot, type TraceRef } from '../../contracts/trace.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { sampleTracePort } from '../../server/src/lineage/sample-trace.ts'
import { verifyRestoreIndexes } from '../../server/src/recovery/restore-indexes.ts'
import { sourceFixture } from './source-fixture.ts'

const endpoint = '/analysis-events'
const list = (run: RecordReceipt) => '/records/' + run.recordId + '/analyses'
const execution = (run: RecordReceipt): TraceRef => ({ kind: 'run', id: run.runId!, version: 1 })
type Options = { actor?: Awaited<ReturnType<typeof sourceFixture>>['alpha'], key?: string, patch?: boolean }

test('sample-free stopped and repeated computations keep both historical pins and an explicit analysis selection', async () => {
  const f = await sourceFixture()
  const { app, alpha, beta, origin, owner } = f
  async function send(path: string, status: number, payload?: object, options: Options = {}) {
    const { actor = alpha, key = randomUUID(), patch } = options
    const method = patch ? 'PATCH' : payload ? 'POST' : 'GET'
    const reply = await app.inject({
      method, url: '/api/v1' + path,
      headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }) },
      ...(payload && { payload }),
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    if (status >= 400) expect(reply.json()).toMatchObject({ error: { code: expect.any(String) } })
    return reply
  }
  const trace = (root: TraceRef, actor = alpha) =>
    authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return sampleTracePort(db, f.storage).read(root)
    })
  const edit = async (run: RecordReceipt, body: string) =>
    (await send('/records/' + run.recordId, 200, { baseVersion: run.version, changes: { body } },
      { patch: true })).json<RecordReceipt>()
  try {
    const { sourceId, version } = (await send('/sources', 201, {
      kind: 'text', text: 'PRIVATE_CONFIG',
    })).json<SourceReceipt>()
    const config = { kind: 'experiment', confirmExecution: true, sourceRefs: [{ sourceId, version }] }
    const aborted = (await send('/records', 201, {
      ...config, body: 'C-01 合成计算中止', execution: 'aborted',
    })).json<RecordReceipt>()
    const ended = (await send('/records', 201, {
      ...config, body: 'C-02 合成重跑', execution: 'ended',
    })).json<RecordReceipt>()
    expect(aborted.runId).toBeTruthy()
    expect(ended.runId).toBeTruthy()
    expect(ended.runId).not.toBe(aborted.runId)
    const corrected = await edit(aborted, '中止原因补记')
    const rerun = await edit(ended, '重跑结果补记')
    const revision = '/revisions/' + rerun.revisionId
    const before = (await send(revision + '/impact', 200)).json()
    expect(before).toMatchObject({ blocked: null, compensationRequired: false })
    const inputs = { runs: [aborted, rerun], measurementIds: [] }
    const data = {
      action: 'revise', baseSequence: 0, inputs, label: '对照分析', body: 'PRIVATE_ANALYSIS',
      readings: [{ label: '结果', status: 'quantified', raw: '0.000', unit: 's' }],
    }
    for (const runs of [[], [aborted, corrected], [{ ...aborted, revisionId: corrected.revisionId }],
      [{ ...rerun, runId: aborted.runId }]]) {
      await send(endpoint, 400, { ...data, inputs: { ...inputs, runs } })
    }
    await send(endpoint, 400, { ...data, readings: [{ label: '结果', status: 'failed', raw: '0' }] })
    await send(endpoint, 400, { ...data, spaceId: beta.spaceId })
    expect((await send(list(rerun), 200)).json()).toEqual({ items: [], next: null })
    const key = randomUUID()
    const [created, replay] = await Promise.all([send(endpoint, 201, data, { key }), send(endpoint, 201, data, { key })])
    const first = created.json<AnalysisEvent>()
    const { analysisId } = first
    expect(first).toEqual({ ...data, analysisId: expect.any(String), sequence: 1, version: 1 })
    expect(replay.json()).toEqual(first)
    const detail = '/analyses/' + analysisId
    const initial = { analysisId, sequence: 1, latestVersion: 1, selectedVersion: null }
    expect((await send(detail, 200)).json()).toEqual({ ...initial, items: [first], next: null })
    for (const run of inputs.runs) expect((await send(list(run), 200)).json()).toEqual({ items: [initial], next: null })
    await send(detail, 404, undefined, { actor: beta })
    await send(list(rerun), 404, undefined, { actor: beta })
    await send(endpoint, 404, data, { actor: beta, key })
    const choose = { action: 'select', analysisId, baseSequence: 1, version: 1, reason: 'PRIVATE_REASON' }
    await send(endpoint, 404, choose, { actor: beta })
    await send(endpoint, 400, { ...choose, version: 2 })
    expect((await send(endpoint, 409, choose, { key })).json().error.code).toBe('OPERATION_REUSED')
    // Bypass HTTP to verify that the business role cannot forge pins, sequence gaps or future selections.
    const direct = (actor: typeof alpha, snapshot: object) =>
      authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async (db, who) => {
        await enterBusiness(db)
        await db.query(`INSERT INTO analysis_events(space_id,author_id,operation_id,snapshot)
          VALUES(current_space(),$1,$2,$3)`, [who.id, randomUUID(), snapshot])
      })
    await expect(direct(beta, first)).rejects.toMatchObject({ code: '23514' })
    for (const bad of [
      { ...first, analysisId: randomUUID(), readings: [{ label: '异常', status: 'pending', raw: '0' }] },
      { ...first, analysisId: randomUUID(), readings: [{ label: '错误', status: 'quantified', raw: '0' }] },
      { ...first, analysisId: randomUUID(), inputs: { ...inputs, runs: [aborted, corrected] } },
      { ...first, analysisId: randomUUID(), inputs: { ...inputs, runs: [{ ...aborted, runId: ended.runId }] } },
      { ...first, baseSequence: 1, sequence: 2, version: 2, inputs: { ...inputs, runs: [corrected, rerun] } },
      { ...choose, sequence: 2, version: 2 }, { ...choose, baseSequence: 2, sequence: 3 },
    ]) await expect(direct(alpha, bad)).rejects.toMatchObject({ code: '23514' })
    const selectionKey = randomUUID()
    const chosen = (await send(endpoint, 201, choose, { key: selectionKey })).json<AnalysisEvent>()
    expect(chosen).toEqual({ ...choose, sequence: 2 })
    await send(endpoint, 409, choose)
    const redo = { ...data, analysisId, baseSequence: 2, body: '重新分析', readings: [{ label: '结果', status: 'failed' }] }
    await send(endpoint, 400, { ...redo, inputs: { ...inputs, runs: [corrected, rerun] } })
    await send(endpoint, 409, { ...redo, baseSequence: 1 })
    const second = (await send(endpoint, 201, redo)).json<AnalysisEvent>()
    expect(second).toEqual({ ...redo, version: 2, sequence: 3 })
    expect((await send(endpoint, 201, choose, { key: selectionKey })).json()).toEqual(chosen)
    expect((await send(endpoint, 201, data, { key })).json()).toEqual(first)
    const summary = { analysisId, sequence: 3, latestVersion: 2, selectedVersion: 1 }
    const page = (await send(detail + '?limit=2', 200)).json<AnalysisHistory>()
    expect(page).toEqual({ ...summary, items: [first, chosen], next: 2 })
    expect((await send(detail + '?after=' + page.next, 200)).json()).toEqual({ ...summary, items: [second], next: null })
    const history = { ...summary, items: [first, chosen, second], next: null }
    expect((await send(detail, 200)).json()).toEqual(history)
    const ref = (version: number): TraceRef => ({ kind: 'analysis', id: analysisId, version })
    const graph = (await trace(ref(2)))!
    expect(isTraceSnapshot(graph, ref(2))).toBe(true)
    expect(graph.truncated).toBe(false)
    expect(graph.nodes.some(node => node.kind === 'sample')).toBe(false)
    expect(graph.nodes.filter(node => node.kind === 'analysis')).toHaveLength(2)
    for (const pin of inputs.runs) {
      for (const to of [ref(1), ref(2)]) {
        expect(graph.edges).toContainEqual(expect.objectContaining({ from: execution(pin), to }))
      }
    }
    expect(JSON.stringify(graph)).not.toContain('PRIVATE_')
    expect(await trace(ref(1), beta)).toBeNull()
    expect(await trace(ref(3))).toBeNull()
    const after = (await send(revision + '/impact', 200)).json()
    expect(after.preview).not.toBe(before.preview)
    expect(after.compensationRequired).toBe(true)
    await send(revision + '/undo', 409, { baseVersion: rerun.version, preview: before.preview,
      reason: '合成旧预览', confirmCompensation: true })
    // With no measurements or sample uses, history protection must come from the analysis itself.
    for (const [hidden, visible] of [[corrected, rerun], [rerun, corrected]] as const) {
      const preview = (await send('/trash/preview', 200, {
        id: hidden.recordId, version: hidden.version, kind: 'record',
      })).json()
      expect(preview.counts.historicalRecords).toBe(1)
      const entry = (await send('/trash', 201, { preview, confirm: true })).json()
      const bin = '/trash/' + entry.trashId
      try {
        await send(detail, 404)
        await send(list(hidden), 404)
        expect((await send(list(visible), 200)).json()).toEqual({ items: [], next: null })
        await send(endpoint, 404, { ...choose, baseSequence: 3, version: 2 })
        expect(await trace(ref(1))).toBeNull()
        expect(JSON.stringify(await trace(execution(visible)))).not.toContain(analysisId)
        const holds = (await send(bin + '/holds', 200)).json()
        expect(holds.holds).toContain('HISTORY')
        await send(bin + '/purge', 409, { preview: holds, confirmPermanent: true, acknowledgeCopies: true })
      } finally { await send(bin + '/restore', 200, { confirm: true }) }
      expect((await send(detail, 200)).json()).toEqual(history)
      expect(await trace(ref(2))).toEqual(graph)
    }
    const other = (await send(endpoint, 201, { ...data, label: '另一分析' })).json<AnalysisEvent>()
    expect(other.analysisId).not.toBe(analysisId)
    const summaries = [summary, { ...initial, analysisId: other.analysisId }]
      .sort((a, b) => a.analysisId.localeCompare(b.analysisId))
    const head = (await send(list(rerun) + '?limit=1', 200)).json<AnalysisPage>()
    expect(head).toEqual({ items: summaries.slice(0, 1), next: summaries[0]!.analysisId })
    expect((await send(list(rerun) + '?after=' + head.next, 200)).json()).toEqual({ items: summaries.slice(1), next: null })
    expect((await send('/records', 200)).json().distinctRunCount).toBe(2)
    await expect(migrate(cluster('test'), 19)).rejects.toThrow('Cannot roll back nonempty analyses')
    const inspect = () => authorized(f.pool, alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      await verifyRestoreIndexes(db)
    })
    await inspect()
    const lost = await owner.query('DELETE FROM analysis_events WHERE space_id=$1 AND analysis_id=$2 AND seq=3',
      [alpha.spaceId, analysisId])
    expect(lost.rowCount).toBe(1)
    await expect(inspect()).rejects.toThrow('INVALID_RESTORE_INDEXES')
  } finally {
    try { await owner.query('DELETE FROM analysis_events WHERE space_id=$1', [alpha.spaceId]) }
    finally { await f.close() }
  }
})
