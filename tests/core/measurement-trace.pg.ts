import { createHash, randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SampleUse } from '../../contracts/run-samples.ts'
import type { SampleEvent } from '../../contracts/samples.ts'
import { isTraceSnapshot, type TraceRef } from '../../contracts/trace.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { sampleTracePort } from '../../server/src/lineage/sample-trace.ts'
import { sourceFixture } from './source-fixture.ts'

const ref = (kind: TraceRef['kind'], id: string, version = 1): TraceRef => ({ kind, id, version })

test('fid traces the pinned original through L-18, E-018 and T-18 to P-06, including after file damage', async () => {
  const f = await sourceFixture()
  const { app, origin, alpha, beta, owner } = f
  async function send(path: string, payload: object, method: 'POST' | 'PUT' | 'PATCH' = 'POST',
    status = method === 'POST' ? 201 : 200) {
    const response = await app.inject({
      method, url: '/api/v1' + path, payload, headers: {
        origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID(),
        ...(method === 'PUT' && { 'content-type': 'application/octet-stream' }),
      },
    })
    expect(response.statusCode, method + ' ' + path).toBe(status)
    expect(response.headers['cache-control']).toBe('no-store')
    return response
  }
  const read = (root: TraceRef, who = alpha) =>
    authorized(f.pool, who.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return sampleTracePort(db, f.storage).read(root)
    })
  async function upload(bytes: Buffer, previous?: string) {
    const source = { kind: 'managed', files: [{
      localFileId: randomUUID(), name: 'fid', mediaType: 'application/octet-stream',
      bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    }] }
    const reserved = previous
      ? await send('/sources/' + previous + '/versions', { baseVersion: 1, change: { kind: 'derive', source } })
      : await send('/sources', source)
    const { sourceId, version, files } = reserved.json<SourceReceipt>()
    const id = files[0]!.fileId
    const done = await send('/sources/' + sourceId + '/files/' + id, bytes, 'PUT')
    expect(done.json<SourceReceipt>().files).toMatchObject([{ fileId: id, state: 'verified' }])
    return { pin: { sourceId, version }, file: ref('file', id) }
  }
  async function hide(target: TraceRef, check: () => Promise<void>) {
    const preview = (await send('/trash/preview', target, 'POST', 200)).json()
    const { trashId } = (await send('/trash', { preview, confirm: true })).json()
    try { await check() } finally {
      await send('/trash/' + trashId + '/restore', { confirm: true }, 'POST', 200)
    }
  }
  try {
    const bytes = Buffer.from('SYNTHETIC_FID_A')
    const { pin, file } = await upload(bytes)
    const experiment = { kind: 'experiment', execution: 'ended', confirmExecution: true }
    const prep = (await send('/records', { ...experiment, body: 'P-06 PRIVATE_BODY' })).json<RecordReceipt>()
    const initial = (await send('/sample-events', {
      action: 'create', value: { label: 'T-18', state: '制备后' },
    })).json<SampleEvent>().outputs[0]!
    const sample = { sampleId: initial.sampleId, version: initial.version }
    await send('/run-samples', { role: 'output', run: prep, sample })
    const record = (await send('/records', {
      ...experiment, body: 'E-018 PRIVATE_BODY', sourceRefs: [pin],
    })).json<RecordReceipt>()
    const use = (await send('/run-samples', { role: 'input', run: record, sample })).json<SampleUse>()
    await send('/sample-events', { action: 'consume', base: sample, confirmed: true, reason: 'PRIVATE_REASON' })
    const result = (await send('/measurements', {
      record, label: 'L-18', sample: { ...sample, useEventId: use.eventId },
      assets: [{ role: 'original', ...pin }], readings: [],
    })).json<Measurement>()

    // A new head has the same filename and byte length but no measurement.
    const other = await upload(Buffer.from('SYNTHETIC_FID_B'), pin.sourceId)
    expect(other.pin).toEqual({ sourceId: pin.sourceId, version: 2 })
    expect(other.file.id).not.toBe(file.id)
    const parent = ref('run', prep.runId!), pinned = ref('sample', sample.sampleId)
    const run = ref('run', record.runId!), measurement = ref('measurement', result.measurementId)
    const source = ref('source', pin.sourceId)
    const graph = (await read(file))!
    expect(isTraceSnapshot(graph, file)).toBe(true)
    expect(graph.truncated).toBe(false)
    expect(graph.nodes).toEqual(expect.arrayContaining([
      { ...file, label: 'fid', availability: 'managed' }, expect.objectContaining({ ...source, availability: 'managed' }),
      { ...measurement, label: 'L-18' }, { ...run, label: 'E-018' }, { ...parent, label: 'P-06' },
      { ...pinned, label: 'T-18', state: '制备后' },
    ]))
    const links = [[parent, pinned], [pinned, run], [run, measurement], [pinned, measurement],
      [measurement, source], [source, file]] as const
    for (const [from, to] of links) expect(graph.edges).toContainEqual(expect.objectContaining({ from, to }))
    expect(graph.edges.filter(edge => edge.from.kind === 'sample' && edge.from.version !== 1 &&
      (edge.to.kind === 'run' || edge.to.kind === 'measurement'))).toEqual([])
    expect(JSON.stringify(graph)).not.toMatch(/PRIVATE_|SYNTHETIC_FID_/)
    expect(JSON.stringify(graph)).not.toContain(other.file.id)
    expect(graph.nodes).not.toContainEqual(expect.objectContaining({ ...source, version: 2 }))
    const alternate = (await read(other.file))!
    expect(isTraceSnapshot(alternate, other.file)).toBe(true)
    expect(alternate.nodes.map(node => node.kind).sort()).toEqual(['file', 'source'])
    for (const root of [file, source, measurement, run, pinned, parent]) {
      expect(await read(root, beta)).toBeNull()
      expect((await read(root))!.edges).toEqual(expect.arrayContaining([...graph.edges]))
    }
    for (const root of [file, measurement]) expect(await read({ ...root, version: 2 })).toBeNull()

    await hide(ref('record', record.recordId), async () => {
      expect(await read(measurement)).toBeNull()
      expect(await read(run)).toBeNull()
      expect((await read(file))!.nodes.map(node => node.kind).sort()).toEqual(['file', 'source'])
      expect(JSON.stringify(await read(pinned))).not.toContain(measurement.id)
    })
    expect(await read(file)).toEqual(graph)
    await send('/records/' + record.recordId, { baseVersion: 1, changes: { sourceRefs: [] } }, 'PATCH')
    await hide(ref('source', pin.sourceId, other.pin.version), async () => {
      for (const root of [file, other.file, source]) expect(await read(root)).toBeNull()
      const visible = (await read(measurement))!
      expect(isTraceSnapshot(visible, measurement)).toBe(true)
      expect(JSON.stringify(visible)).not.toContain(file.id)
      expect(JSON.stringify(visible)).not.toContain(pin.sourceId)
    })
    expect(await read(file)).toEqual(graph)

    // Simulate corruption only in this fixture's synthetic object. Keep the verified receipt intact.
    const physical = join(f.root, alpha.spaceId, file.id)
    try {
      await writeFile(physical, Buffer.from('SYNTHETIC_FID_X'), { flag: 'r+' })
      const damaged = (await read(file))!
      expect(isTraceSnapshot(damaged, file)).toBe(true)
      expect(damaged.nodes).toContainEqual({ ...file, label: 'fid', availability: 'missing' })
      expect(damaged.edges).toEqual(graph.edges)
      expect(await read(other.file)).toEqual(alternate)
    } finally { await writeFile(physical, bytes, { flag: 'r+' }) }
    expect(await read(file)).toEqual(graph)
  } finally {
    try {
      for (const table of ['measurements', 'run_samples', 'sample_parents', 'sample_states', 'sample_events']) {
        await owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
      }
    } finally { await f.close() }
  }
})
