import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { AnalysisEvent, AnalysisHistory, AnalysisPage } from '../../contracts/analyses.ts'
import type { Measurement, MeasurementPage } from '../../contracts/measurements.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { TraceRef } from '../../contracts/trace.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { sampleTracePort } from '../../server/src/lineage/sample-trace.ts'
import { verifyRestoreIndexes } from '../../server/src/recovery/restore-indexes.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

async function clear(f: Fixture, keys: string[]) {
  for (const table of ['analysis_events', 'measurements']) {
    await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
  }
  await clearSynthetic(f, keys)
}

test('empty-space restore keeps both analyses, the earlier selection and the order of measurement inputs', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'analysis-restore-')))
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Fixture | undefined
  const keys: string[] = []
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const { app, origin, alpha, beta, owner, pool, storage } = fixture
    async function send(path: string, status: number, payload?: object, actor = alpha) {
      const key = randomUUID()
      if (payload && !['/backups', '/restores/validate', '/restores'].includes(path)) keys.push(key)
      const reply = await app.inject({
        method: payload ? 'POST' : 'GET', url: '/api/v1' + path,
        headers: {
          origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }),
          ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
            'content-length': String(payload.length), 'x-backup-sha256': digest(payload) }),
        }, ...(payload && { payload }),
      })
      expect(reply.statusCode, path).toBe(status)
      expect(reply.headers['cache-control']).toBe('no-store')
      return reply
    }
    const metadata = async () => (await owner.query<{ author: string, operation: string, at: string }>(`
      SELECT author_id AS author,operation_id AS operation,
        to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM analysis_events WHERE space_id=$1 ORDER BY seq`, [alpha.spaceId])).rows
    const original = (await send('/records', 201, { kind: 'observation', body: '合成观测' })).json<RecordReceipt>()
    const ids: string[] = []
    const reading = (raw: string) => ({ label: '读数', status: 'quantified', raw, unit: 'mV' })
    for (const [label, raw] of [['对照', '0.00'], ['复测', '1.00']] as const) {
      const item = (await send('/measurements', 201, {
        label, record: original, assets: [], readings: [reading(raw)],
      })).json<Measurement>()
      ids.push(item.measurementId)
    }
    const endpoint = '/analysis-events'
    const initial = { action: 'revise', baseSequence: 0, inputs: { measurementIds: ids, runs: [] },
      label: '初步处理', body: 'PRIVATE_ANALYSIS', readings: [reading('1.00')] }
    const first = (await send(endpoint, 201, initial)).json<AnalysisEvent>()
    expect(first).toEqual({ ...initial, sequence: 1, version: 1, analysisId: expect.any(String) })
    const select = { action: 'select', baseSequence: 1, analysisId: first.analysisId, version: 1, reason: 'PRIVATE_REASON' }
    expect((await send(endpoint, 201, select)).json()).toEqual({ ...select, sequence: 2 })
    const revision = { ...initial, analysisId: first.analysisId, baseSequence: 2, label: '重新处理',
      body: '独立处理', readings: [reading('1.000')] }
    expect((await send(endpoint, 201, revision)).json()).toEqual({ ...revision, sequence: 3, version: 2 })
    const before = await metadata()
    expect(before).toHaveLength(3)
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const data = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(data)).toBe(job.sha256)
    await send('/restores/validate', 404, data, beta)
    await clear(fixture, keys)
    const probe = (await send('/restores/validate', 201, data)).json<RestoreValidated>()
    const done = (await send('/restores', 201, { validationId: probe.validationId, confirmEmpty: true }))
      .json<RestoreCompleted>()
    expect(done).toMatchObject({ stage: 'verified', counts: probe.counts })
    const after = await metadata()
    expect(after.map(row => row.at)).toEqual(before.map(row => row.at))
    expect(new Set(after.map(row => row.author)).size).toBe(1)
    expect(new Set(after.map(row => row.operation)).size).toBe(3)
    const records = (await send('/records', 200)).json<{ items: RecordDetail[], distinctRunCount: number }>()
    expect(records.distinctRunCount).toBe(0)
    expect(records.items).toHaveLength(1)
    const { recordId, revisionId } = records.items[0]!
    const record = '/records/' + recordId
    const measured = (await send(record + '/measurements', 200)).json<MeasurementPage>()
    expect(measured.items).toHaveLength(2)
    const inputs = { runs: [], measurementIds: ['对照', '复测'].map(label =>
      measured.items.find(m => m.label === label)!.measurementId) }
    const page = (await send(record + '/analyses', 200)).json<AnalysisPage>()
    const { analysisId } = page.items[0]!
    const summary = { analysisId, sequence: 3, latestVersion: 2, selectedVersion: 1 }
    expect(page).toEqual({ items: [summary], next: null })
    const prior = [original.recordId, original.revisionId, first.analysisId, ...ids,
      ...before.flatMap(row => [row.author, row.operation])]
    for (const id of [recordId, revisionId, analysisId, ...inputs.measurementIds,
      ...after.flatMap(row => [row.author, row.operation])]) expect(prior).not.toContain(id)
    const path = '/analyses/' + analysisId
    await send('/analyses/' + first.analysisId, 404)
    await send(path, 404, undefined, beta)
    await send(record + '/analyses', 404, undefined, beta)
    const history = (await send(path, 200)).json<AnalysisHistory>()
    expect(history).toEqual({ ...summary, next: null, items: [
      { ...initial, inputs, analysisId, sequence: 1, version: 1 },
      { ...select, analysisId, sequence: 2 },
      { ...revision, inputs, analysisId, sequence: 3, version: 2 },
    ] })
    const trace = (ref: TraceRef, actor = alpha) => authorized(pool, actor.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return sampleTracePort(db, storage).read(ref)
    })
    const graph = (await trace({ kind: 'measurement', id: inputs.measurementIds[0]!, version: 1 }))!
    expect(graph.truncated).toBe(false)
    expect(graph.nodes.filter(n => n.kind === 'analysis')).toHaveLength(2)
    expect(graph.nodes.some(n => n.kind === 'sample' || n.kind === 'run')).toBe(false)
    for (const literal of [...prior, 'PRIVATE_REASON', 'PRIVATE_ANALYSIS']) expect(JSON.stringify(graph)).not.toContain(literal)
    for (const version of [1, 2]) {
      const to: TraceRef = { kind: 'analysis', id: analysisId, version }
      for (const id of inputs.measurementIds) {
        expect(graph.edges).toContainEqual(expect.objectContaining({ from: { kind: 'measurement', id, version: 1 }, to }))
      }
      expect(await trace(to, beta)).toBeNull()
      expect((await trace(to))!.root).toEqual(to)
    }
    expect(await trace({ kind: 'analysis', id: analysisId, version: 3 })).toBeNull()

    const next = { ...select, analysisId, baseSequence: 3, reason: '选用重新处理版', version: 2 }
    await send(endpoint, 404, next, beta)
    const appended = { ...next, sequence: 4 }
    expect((await send(endpoint, 201, next)).json()).toEqual(appended)
    expect((await send(path, 200)).json()).toEqual({ ...history, sequence: 4, selectedVersion: 2,
      items: [...history.items, appended] })
    const inspect = () => authorized(pool, alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      await verifyRestoreIndexes(db)
    })
    await inspect()
    // A locally receipted selection must not disappear even when the remaining prefix is valid.
    const lost = await owner.query('DELETE FROM analysis_events WHERE space_id=$1 AND analysis_id=$2 AND seq=4',
      [alpha.spaceId, analysisId])
    expect(lost.rowCount).toBe(1)
    await expect(inspect()).rejects.toThrow('INVALID_RESTORE_INDEXES')
  } finally {
    try { if (fixture) await clear(fixture, keys) } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true }) }
    }
  }
})
