import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { isTraceSnapshot, type TraceRef, type TraceSnapshot } from '../../contracts/trace.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { readInventory } from '../../server/src/recovery/recovery-inventory.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const ref = (kind: TraceRef['kind'], id: string): TraceRef => ({ kind, id, version: 1 })
const path = (root: TraceRef) => '/trace/' + root.kind + '/' + root.id + '?version=' + root.version
const pin = ({ sourceId, version }: SourceReceipt) => ({ sourceId, version })

test('one station keeps two delayed photos in capture order and a distinct observation the next day', async () => {
  const f = await sourceFixture()
  const { app, alpha, beta, origin } = f
  const keys: string[] = []
  async function send(url: string, status: number, payload?: object, actor = alpha, key: string = randomUUID()) {
    const method = Buffer.isBuffer(payload) ? 'PUT' : payload ? 'POST' : 'GET'
    if (payload) keys.push(key)
    const response = await app.inject({
      method, url: '/api/v1' + url, headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(payload && { 'idempotency-key': key }),
        ...(method === 'PUT' && { 'content-type': 'application/octet-stream' }),
      }, ...(payload && { payload }),
    })
    expect(response.statusCode, method + ' ' + url).toBe(status)
    expect(response.headers['cache-control']).toBe('no-store')
    if (status >= 400) expect(response.json()).toMatchObject({ error: { code: expect.any(String) } })
    return response
  }
  try {
    const station = pin((await send('/sources', 201, {
      kind: 'text', text: 'PRIVATE_STATION',
    })).json<SourceReceipt>())
    const bytes = await Promise.all(['#3355aa', '#229955'].map(background =>
      sharp({ create: { width: 2, height: 2, channels: 3, background } }).png().toBuffer()))
    const files = ['2025-12-20T00:03:00.121+08:00', '2025-12-20T00:04:15+08:00'].map((capturedAt, i) => ({
      capturedAt, name: 'station.png', localFileId: randomUUID(), mediaType: 'image/png',
      bytes: bytes[i]!.length, sha256: createHash('sha256').update(bytes[i]!).digest('hex'),
    }))
    const manifest = { kind: 'managed', files }
    for (const capturedAt of ['2025-12-20T00:03:00', '2025-02-29T01:00:00Z', '2025-12-20T01:00:00+25:00']) {
      await send('/sources', 400, { ...manifest, files: [{ ...files[0], capturedAt }] })
    }
    // Reconnect with an unacknowledged reservation. Upload slot 2 first, replay
    // each operation and verify that the server never reports slot 1 early.
    const key = randomUUID()
    const pending = (await send('/sources', 201, manifest, alpha, key)).json<SourceReceipt>()
    const source = '/sources/' + pending.sourceId
    const ids = pending.files.map(slot => slot.fileId)
    expect(new Set(ids).size).toBe(2)
    for (const i of [1, 0]) {
      const slot = source + '/files/' + ids[i]
      const upload = randomUUID()
      const saved = (await send(slot, 200, bytes[i]!, alpha, upload)).json<SourceReceipt>()
      expect(saved.files.map(item => item.state)).toEqual(i ? ['pending', 'verified'] : ['verified', 'verified'])
      expect((await send(slot, 200, bytes[i]!, alpha, upload)).json()).toEqual(saved)
      expect((await send('/sources', 201, manifest, alpha, key)).json()).toEqual(saved)
      expect((await send('/files/' + ids[i] + '/content', 200)).rawPayload).toEqual(bytes[i])
    }
    const detail = (await send(source, 200)).json<SourceDetail>()
    expect(detail.source).toEqual(manifest)
    expect(detail.files.map(slot => slot.fileId)).toEqual(ids)
    const { rows: [server] } = await f.owner.query<{ created_at: Date }>(
      'SELECT created_at FROM source_versions WHERE space_id=$1 AND source_id=$2 AND version=1',
      [alpha.spaceId, pending.sourceId])
    expect(detail.createdAt).toBe(server!.created_at.toISOString())

    async function observe(localDate: string, withPhotos: boolean) {
      const occurred = { precision: 'day', localDate }
      const sourceRefs = withPhotos ? [station, pin(pending)] : [station]
      const data = { kind: 'observation', body: 'PRIVATE_BODY', occurred, sourceRefs }
      const op = randomUUID()
      const record = (await send('/records', 201, data, alpha, op)).json<RecordReceipt>()
      expect((await send('/records', 201, data, alpha, op)).json()).toEqual(record)
      expect(record.runId).toBeUndefined()
      expect((await send('/records/' + record.recordId, 200)).json<RecordDetail>().occurred).toEqual(occurred)
      const entry = { record, label: withPhotos ? '首次观测' : '次日复测',
        assets: sourceRefs.map((item, i) => ({ ...item, role: i ? 'original' : 'station' })),
        readings: [{ label: '温度', status: 'quantified', raw: withPhotos ? '22.0' : '23.1', unit: '°C' }] }
      const measurement = (await send('/measurements', 201, entry)).json<Measurement>()
      expect(measurement).toEqual({ ...entry, measurementId: expect.any(String) })
      return { record: ref('record', record.recordId), measurement: ref('measurement', measurement.measurementId) }
    }
    const first = await observe('2025-12-20', true)
    const next = await observe('2025-12-21', false)
    expect(next.record.id).not.toBe(first.record.id)
    const list = (await send('/records', 200)).json<{ items: RecordDetail[], distinctRunCount: number }>()
    expect(list.items).toHaveLength(2)
    expect(list.distinctRunCount).toBe(0)
    const root = ref('file', ids[0]!)
    await send('/trace/file/' + root.id, 400)
    await send(path({ ...root, version: 2 }), 404)
    await send(path(root) + '&spaceId=' + beta.spaceId, 400)
    const graph = (await send(path(root), 200)).json<TraceSnapshot>()
    expect(isTraceSnapshot(graph, root)).toBe(true)
    expect(graph.truncated).toBe(false)
    expect(graph.nodes.some(n => n.kind === 'sample' || n.kind === 'run')).toBe(false)
    expect(JSON.stringify(graph)).not.toContain('PRIVATE_')
    const photos = ref('source', pending.sourceId)
    const site = ref('source', station.sourceId)
    for (const id of ids) {
      const file = ref('file', id)
      expect(graph.nodes).toContainEqual({ ...file, availability: 'managed', label: 'station.png' })
      expect(graph.edges).toContainEqual(expect.objectContaining({ from: photos, to: file }))
    }
    expect(graph.edges).toContainEqual(expect.objectContaining({ from: first.measurement, to: photos }))
    expect(graph.edges).not.toContainEqual(expect.objectContaining({ from: next.measurement, to: photos }))
    for (const { record, measurement } of [first, next]) {
      expect(graph.edges).toContainEqual(expect.objectContaining({ from: site, to: measurement, role: '站点' }))
      expect(graph.edges).toContainEqual(expect.objectContaining({ from: record, to: measurement }))
      expect(isTraceSnapshot((await send(path(record), 200)).json(), record)).toBe(true)
    }
    for (const node of graph.nodes) await send(path(node), 404, undefined, beta)
    const preview = (await send('/trash/preview', 200, first.record)).json()
    const { trashId } = (await send('/trash', 201, { preview, confirm: true })).json()
    try {
      await send(path(first.record), 404)
      await send(path(first.measurement), 404)
      const hidden = (await send(path(site), 200)).json<TraceSnapshot>()
      expect(hidden.nodes).toContainEqual(expect.objectContaining(next.measurement))
      for (const item of [first.record, first.measurement, photos, root]) expect(JSON.stringify(hidden)).not.toContain(item.id)
    } finally { await send('/trash/' + trashId + '/restore', 200, { confirm: true }) }
    expect((await send(path(root), 200)).json()).toEqual(graph)

    const data = await authorized(f.pool, alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return readInventory(db, f.root, new AbortController().signal)
    })
    const backup = data.sources.versions.find(v => v.detail.sourceId === pending.sourceId)!.detail
    expect(backup.source).toEqual(manifest)
    expect(Date.parse(backup.createdAt)).toBe(Date.parse(detail.createdAt))
    expect(data.records.revisions.map(r => r.snapshot.occurred.localDate).sort()).toEqual(['2025-12-20', '2025-12-21'])
    expect(data.sources.files).toHaveLength(2)
    for (const file of data.sources.files) expect(Date.parse(file.verifiedAt)).toBeGreaterThanOrEqual(Date.parse(detail.createdAt))
    await expect(migrate(cluster('test'), 21)).rejects.toThrow('Cannot roll back capture metadata')
  } finally {
    try {
      await f.owner.query('DELETE FROM measurements WHERE space_id=$1', [alpha.spaceId])
      await clearSynthetic(f, keys)
    } finally { await f.close() }
  }
})
