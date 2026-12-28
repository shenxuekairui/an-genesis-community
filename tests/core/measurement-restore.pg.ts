import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement, MeasurementPage } from '../../contracts/measurements.ts'
import type { RecordDetail, RecordReceipt, SourceRef } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { SampleUse, SampleUsePage } from '../../contracts/run-samples.ts'
import type { SampleEvent } from '../../contracts/samples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { sampleTracePort } from '../../server/src/lineage/sample-trace.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

async function clear(f: Fixture, keys: string[]) {
  for (const table of ['measurements', 'run_samples', 'sample_parents', 'sample_states', 'sample_events', 'runs']) {
    await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
  }
  await clearSynthetic(f, keys)
}

test('restored repeat measurements retain their input state, ordered same-name sources and distinct readings', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'measurement-restore-')))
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
    const { app, origin, alpha, beta } = fixture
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
    const sources = ['合成配置', '合成原始读数'].map(text => ({ kind: 'text', text, title: '同名' }))
    const sourceRefs: SourceRef[] = []
    for (const source of sources) {
      const { sourceId, version } = (await send('/sources', 201, source)).json<SourceReceipt>()
      sourceRefs.push({ sourceId, version })
    }
    const input = { label: '合成输入', state: '运行当时' }
    const created = (await send('/sample-events', 201, { action: 'create', value: input })).json<SampleEvent>()
    const sample = { sampleId: created.outputs[0]!.sampleId, version: 1 }
    const run = (await send('/records', 201, {
      kind: 'experiment', body: '合成实验', execution: 'ended', confirmExecution: true, sourceRefs,
    })).json<RecordReceipt>()
    const bound = (await send('/run-samples', 201, { role: 'input', run, sample })).json<SampleUse>()
    await send('/sample-events', 201, {
      action: 'transfer', base: sample, reason: '转移', value: { ...input, state: '转移后' },
    })
    const assets = [{ role: 'original', ...sourceRefs[1]! }, { role: 'configuration', ...sourceRefs[0]! }]
    const readings = [
      { label: '读数', timepoint: '开始', status: 'quantified', raw: '0.00', unit: 'mV' },
      { label: '读数', timepoint: '结束', status: 'not_detected' },
    ]
    const old: string[] = []
    const repeated = [{ ...readings[0]!, raw: '1.20' }, readings[1]!]
    for (const label of ['初测', '重测']) {
      const body = { record: run, sample: { ...sample, useEventId: bound.eventId }, label, assets,
        readings: label === '初测' ? readings : repeated }
      const item = (await send('/measurements', 201, body)).json<Measurement>()
      expect(item).toEqual({ ...body, measurementId: expect.any(String) })
      old.push(item.measurementId)
    }
    expect(new Set(old).size).toBe(2)
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const data = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(data)).toBe(job.sha256)
    await send('/restores/validate', 404, data, beta)
    await clear(fixture, keys)
    const probe = (await send('/restores/validate', 201, data)).json<RestoreValidated>()
    const done = (await send('/restores', 201, { validationId: probe.validationId, confirmEmpty: true }))
      .json<RestoreCompleted>()
    expect(done).toMatchObject({ stage: 'verified', counts: probe.counts })
    const records = (await send('/records', 200)).json<{ items: RecordDetail[], distinctRunCount: number }>()
    expect(records.distinctRunCount).toBe(1)
    expect(records.items).toHaveLength(1)
    const { recordId, revisionId, version, runId, sourceRefs: fresh } = records.items[0]!
    const path = '/records/' + recordId
    const { use, state } = (await send(path + '/samples', 200)).json<SampleUsePage>().items[0]!
    expect(state).toMatchObject({ ...input, version: 1 })
    expect((await send('/samples/' + state.sampleId, 200)).json()).toMatchObject({ version: 2, state: '转移后' })
    const priorIds = [run.recordId, run.revisionId, run.runId, sample.sampleId, bound.eventId, ...sourceRefs.map(s => s.sourceId)]
    for (const id of [recordId, revisionId, runId, state.sampleId, use.eventId, ...fresh.map(s => s.sourceId)]) {
      expect(id).toBeTruthy()
      expect(priorIds).not.toContain(id)
    }
    expect(fresh).toHaveLength(2)
    for (const [i, ref] of fresh.entries()) {
      expect((await send('/sources/' + ref.sourceId + '?version=1', 200)).json().source).toEqual(sources[i])
    }
    for (const id of old) await send('/measurements/' + id, 404)
    await send('/records/' + run.recordId + '/measurements', 404)
    await send(path + '/measurements', 404, undefined, beta)
    const page = (await send(path + '/measurements?limit=2', 200)).json<MeasurementPage>()
    expect(page.next).toBeNull()
    expect(page.items.map(m => m.label).sort()).toEqual(['初测', '重测'])
    expect(new Set(page.items.map(m => m.measurementId)).size).toBe(2)
    const graph = await authorized(fixture.pool, alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return sampleTracePort(db).read({ kind: 'source', id: fresh[1]!.sourceId, version: 1 })
    })
    expect(graph!.nodes.filter(node => node.kind === 'measurement')).toHaveLength(2)
    expect(graph!.nodes).toContainEqual({ kind: 'sample', id: state.sampleId, version: 1, ...input })
    expect(JSON.stringify(graph)).not.toContain('合成配置')
    for (const id of [...priorIds, ...old]) expect(JSON.stringify(graph)).not.toContain(id!)
    for (const item of page.items) {
      const target = { kind: 'measurement', id: item.measurementId, version: 1 }
      expect(graph!.edges).toContainEqual(expect.objectContaining({
        from: { kind: 'source', id: fresh[0]!.sourceId, version: 1 }, to: target, role: '配置',
      }))
      expect(graph!.edges).toContainEqual(expect.objectContaining({
        from: target, to: graph!.root, role: '原始数据',
      }))
      const url = '/measurements/' + item.measurementId
      expect((await send(url, 200)).json()).toEqual(item)
      await send(url, 404, undefined, beta)
      expect(item).toEqual({ label: item.label, measurementId: item.measurementId,
        readings: item.label === '初测' ? readings : repeated,
        record: { recordId, revisionId, version, runId }, sample: { ...use.sample, useEventId: use.eventId },
        assets: [{ role: 'original', ...fresh[1]! }, { role: 'configuration', ...fresh[0]! }] })
    }
  } finally {
    try { if (fixture) await clear(fixture, keys) } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true }) }
    }
  }
})
