import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement, MeasurementPage } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SampleUse } from '../../contracts/run-samples.ts'
import type { SampleEvent } from '../../contracts/samples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { verifyRestoreIndexes } from '../../server/src/recovery/restore-indexes.ts'
import { sourceFixture } from './source-fixture.ts'

const endpoint = '/measurements'
type Options = { key?: string, actor?: Awaited<ReturnType<typeof sourceFixture>>['alpha'], patch?: boolean }

test('repeated measurements retain original assets, exact readings and the sample state used by the run', async () => {
  const f = await sourceFixture()
  const { app, alpha, beta, owner, origin } = f
  async function send(path: string, status: number, payload?: object, options: Options = {}) {
    const { actor = alpha, key = randomUUID(), patch } = options
    const method = patch ? 'PATCH' : payload ? 'POST' : 'GET'
    const response = await app.inject({
      method, url: '/api/v1' + path,
      headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }) },
      ...(payload && { payload }),
    })
    expect(response.statusCode, method + ' ' + path).toBe(status)
    expect(response.headers['cache-control']).toBe('no-store')
    if (status >= 400) expect(response.json()).toMatchObject({ error: { code: expect.any(String) } })
    return response
  }
  async function source(locator: string) {
    const { sourceId, version } = (await send('/sources', 201, {
      kind: 'external', locator, details: { filename: 'fid' },
    })).json<SourceReceipt>()
    return { sourceId, version }
  }
  try {
    const left = await source('合成目录甲/fid'), right = await source('合成目录乙/fid')
    expect(left.sourceId).not.toBe(right.sourceId)
    const config = (await send('/sources', 201, { kind: 'text', text: '合成配置' })).json<SourceReceipt>()
    const configRef = { sourceId: config.sourceId, version: config.version }
    const original = (await send('/records', 201, {
      kind: 'experiment', execution: 'ended', confirmExecution: true, body: '合成运行',
      sourceRefs: [left, right, configRef],
    })).json<RecordReceipt>()
    const path = '/records/' + original.recordId
    const list = path + endpoint
    const record = (await send(path, 200, { baseVersion: 1, changes: { body: '补充合成编号' } },
      { patch: true })).json<RecordReceipt>()
    const revision = '/revisions/' + record.revisionId
    const before = (await send(revision + '/impact', 200)).json()
    expect(before).toMatchObject({ blocked: null, compensationRequired: false })
    const initial = (await send('/sample-events', 201, { action: 'create', value: { label: '合成项', state: '起始' } }))
      .json<SampleEvent>().outputs[0]!
    const sample = { sampleId: initial.sampleId, version: initial.version }
    const zero = { label: '合成读数', status: 'quantified', raw: '0.00', unit: 'mV', timepoint: '10 min' }
    const absent = { label: '另一指标', status: 'not_detected' }
    const data = { record, label: '合成测量', sample, assets: [{ ...left, role: 'original' }], readings: [zero, absent] }
    for (const bad of [
      { readings: [], assets: [] }, { readings: [{ ...absent, raw: '0', unit: 'mV' }] },
      { readings: [{ ...zero, unit: undefined }] }, { readings: [{ ...zero, raw: 'NaN' }] },
      { assets: [{ ...left, role: 'other' }] }, { assets: [{ ...await source('未登记/fid'), role: 'original' }] },
      { assets: [{ ...left, role: 'original', version: 2 }] }, { spaceId: beta.spaceId },
    ]) await send(endpoint, 400, { ...data, ...bad })
    await send(endpoint, 409, { ...data, record: original })
    expect((await send(list, 200)).json()).toEqual({ items: [], next: null })
    const key = randomUUID()
    const [created, replay] = await Promise.all([send(endpoint, 201, data, { key }), send(endpoint, 201, data, { key })])
    const first = created.json<Measurement>()
    expect(first).toEqual({ ...data, measurementId: expect.any(String) })
    expect(replay.json()).toEqual(first)
    const repeat = { ...data, assets: [{ ...right, role: 'original' }] }
    expect((await send(endpoint, 409, repeat, { key })).json().error.code).toBe('OPERATION_REUSED')
    const second = (await send(endpoint, 201, repeat)).json<Measurement>()
    expect(second).toEqual({ ...repeat, measurementId: expect.any(String) })
    expect(second.measurementId).not.toBe(first.measurementId)
    const items = [first, second].sort((a, b) => a.measurementId.localeCompare(b.measurementId))
    const page = (await send(list + '?limit=1', 200)).json<MeasurementPage>()
    expect(page).toEqual({ items: items.slice(0, 1), next: items[0]!.measurementId })
    expect((await send(list + '?limit=1&after=' + page.next, 200)).json()).toEqual({ items: items.slice(1), next: null })
    const direct = (actor: typeof alpha, snapshot: object) =>
      authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async (db, who) => {
        await enterBusiness(db)
        await db.query(`INSERT INTO measurements(space_id,author_id,operation_id,snapshot)
          VALUES(current_space(),$1,$2,$3)`, [who.id, randomUUID(), { ...snapshot, measurementId: randomUUID() }])
      })
    // The space-qualified FK runs before the AFTER INSERT integrity trigger.
    await expect(direct(beta, data)).rejects.toMatchObject({ code: '23503', table: 'measurements' })
    for (const changes of [
      { readings: [{ ...absent, raw: '0', unit: 'mV' }] }, { record: original },
      { readings: [{ ...zero, unit: '  ' }] }, { assets: [{ ...left, role: 'original', version: 2 }] },
    ]) await expect(direct(alpha, { ...data, ...changes })).rejects.toMatchObject({ code: '23514' })
    await expect(migrate(cluster('test'), 18)).rejects.toThrow('Cannot roll back nonempty measurements')
    const detail = endpoint + '/' + first.measurementId
    await send(detail, 404, undefined, { actor: beta })
    await send(list, 404, undefined, { actor: beta })
    await send(endpoint, 404, data, { actor: beta, key })
    // No run-sample link exists yet. These holds must come from measurements themselves.
    const after = (await send(revision + '/impact', 200)).json()
    expect(after.preview).not.toBe(before.preview)
    expect(after.compensationRequired).toBe(true)
    await send(revision + '/undo', 409, { baseVersion: record.version, preview: before.preview,
      reason: '合成过期预览', confirmCompensation: true })
    const target = { id: record.recordId, version: record.version, kind: 'record' }
    const preview = (await send('/trash/preview', 200, target)).json()
    expect(preview.counts.historicalRecords).toBe(1)
    const entry = (await send('/trash', 201, { preview, confirm: true })).json()
    const bin = '/trash/' + entry.trashId
    try {
      await send(detail, 404)
      await send(list, 404)
      const holds = (await send(bin + '/holds', 200)).json()
      expect(holds.holds).toContain('HISTORY')
      await send(bin + '/purge', 409, { preview: holds, confirmPermanent: true, acknowledgeCopies: true })
    } finally { await send(bin + '/restore', 200, { confirm: true }) }
    const use = (await send('/run-samples', 201, { role: 'input', run: record, sample })).json<SampleUse>()
    await send('/sample-events', 201, { action: 'consume', base: sample, confirmed: true, reason: '合成消耗' })
    await send(endpoint, 409, data)
    await send(endpoint, 409, { ...data, sample: { ...sample, version: 2 } })
    expect((await send(endpoint, 201, data, { key })).json()).toEqual(first)
    const historical = { ...data, sample: { ...sample, useEventId: use.eventId } }
    expect((await send(endpoint, 201, historical)).json()).toEqual({ ...historical, measurementId: expect.any(String) })
    expect((await send(detail, 200)).json()).toEqual(first)
    const observation = (await send('/records', 201, {
      kind: 'observation', body: '合成站点', sourceRefs: [configRef, left],
    })).json<RecordReceipt>()
    expect(observation.runId).toBeUndefined()
    const standalone = { record: observation, label: '无样品配置', assets: [
      { ...configRef, role: 'configuration' }, { ...left, role: 'station' },
    ], readings: [] }
    expect((await send(endpoint, 201, standalone)).json()).toEqual({ ...standalone, measurementId: expect.any(String) })
    await send(endpoint, 400, { ...standalone, sample: historical.sample })
    expect((await send(list, 200)).json<MeasurementPage>().items).toHaveLength(3)
    expect((await send('/records/' + observation.recordId + endpoint, 200)).json<MeasurementPage>().items).toHaveLength(1)
    expect((await send('/records', 200)).json().distinctRunCount).toBe(1)
    const inspect = () => authorized(f.pool, alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      await verifyRestoreIndexes(db)
    })
    await inspect()
    const lost = await owner.query('DELETE FROM measurements WHERE space_id=$1 AND measurement_id=$2',
      [alpha.spaceId, second.measurementId])
    expect(lost.rowCount).toBe(1)
    await expect(inspect()).rejects.toThrow('INVALID_RESTORE_INDEXES')
  } finally {
    try {
      for (const table of ['measurements', 'run_samples', 'sample_parents', 'sample_states', 'sample_events']) {
        await owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
      }
    } finally { await f.close() }
  }
})
