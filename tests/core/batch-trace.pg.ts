import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SampleEvent } from '../../contracts/samples.ts'
import type { TraceRef } from '../../contracts/trace.ts'
import {
  createTracePortWorkspaceAdapter, toG12ReverseTraceSectionData,
} from '../../web/src/features/trace/trace-controller.ts'
import { createSessionClient } from '../../web/src/platform/session-client.ts'
import { sourceFixture } from './source-fixture.ts'

let f: Awaited<ReturnType<typeof sourceFixture>>
let source: TraceRef, measurement: TraceRef, before: TraceRef, after: TraceRef

// Delay delivery only after Fastify has finished its authorized transaction.
function browser(cookie: string) {
  const wire = { cookie, statuses: [] as number[], afterTrace: async () => {} }
  const client = createSessionClient(async (url, init) => {
    const method = init?.method
    if (method !== 'GET' && method !== 'POST') throw new Error('unexpected method')
    const response = await f.app.inject({
      method, url: String(url),
      headers: { ...Object.fromEntries(new Headers(init?.headers)), origin: f.origin, cookie: wire.cookie },
      ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
    })
    const next = response.cookies[0]
    if (next) wire.cookie = next.name + '=' + next.value
    if (String(url).startsWith('/api/v1/trace/')) {
      wire.statuses.push(response.statusCode)
      await wire.afterTrace()
    }
    const csrf = response.headers['x-csrf-token']
    return new Response(response.statusCode === 204 ? null : response.body, {
      status: response.statusCode, headers: typeof csrf === 'string' ? { 'x-csrf-token': csrf } : {},
    })
  })
  const post = <T>(path: string, body: object) =>
    client.request<T>(path, { method: 'POST', body, operationId: randomUUID() })
  return { wire, client, post }
}

beforeAll(async () => {
  f = await sourceFixture()
  const { client, post } = browser(f.alpha.cookie)
  await client.current()
  const created = await post<SampleEvent>('/sample-events', {
    action: 'create', value: { label: 'L-18', state: '取样后' },
  })
  const { sampleId, version } = created.outputs[0]!
  const sample = { sampleId, version }
  const asset = await post<SourceReceipt>('/sources', {
    kind: 'external', locator: 'PRIVATE_PATH/fid', details: { filename: 'fid' },
  })
  const pin = { sourceId: asset.sourceId, version: asset.version }
  const record = await post<RecordReceipt>('/records', {
    kind: 'measurement', body: 'PRIVATE_RECORD', sourceRefs: [pin],
  })
  const result = await post<Measurement>('/measurements', {
    record, label: '初测', sample, assets: [{ ...pin, role: 'original' }], readings: [],
  })
  await post('/sample-events', {
    action: 'transfer', base: sample, value: { label: 'L-18', state: '转移后' }, reason: 'PRIVATE_REASON',
  })
  source = { kind: 'source', id: pin.sourceId, version: pin.version }
  measurement = { kind: 'measurement', id: result.measurementId, version: 1 }
  before = { kind: 'sample', id: sampleId, version: 1 }
  after = { ...before, version: 2 }
})

afterAll(async () => {
  if (!f) return
  try {
    for (const table of ['measurements', 'sample_parents', 'sample_states', 'sample_events']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', [f.alpha.spaceId, f.beta.spaceId])
    }
  } finally { await f.close() }
})

test('G12 traces fid to the measured version and separates later sample changes from its upstream paths', async () => {
  const { client, wire } = browser(f.alpha.cookie)
  const port = client.bindTrace(await client.current(), new AbortController().signal)
  const workspace = createTracePortWorkspaceAdapter(port)
  const section = toG12ReverseTraceSectionData(await workspace.loadTrace(source))
  expect(section).toMatchObject({ root: source, rootLabel: 'fid', truncated: false, downstreamPaths: [] })
  expect(section.paths.map(path => path.steps)).toContainEqual([
    { ref: source, label: 'fid', availability: 'external' },
    { ref: measurement, label: '初测', edgeRoleFromPrev: '原始数据' },
    { ref: before, label: 'L-18', state: '取样后', edgeRoleFromPrev: '受测样品' },
  ])
  expect(JSON.stringify(section)).not.toMatch(/PRIVATE_|转移后/)
  const moved = toG12ReverseTraceSectionData(await workspace.loadTrace(after))
  expect(moved).toMatchObject({ root: after, paths: [{ direction: 'upstream', steps: [
    { ref: after, state: '转移后' }, { ref: before, state: '取样后', edgeRoleFromPrev: '转移' },
  ] }] })
  const original = toG12ReverseTraceSectionData(await workspace.loadTrace(before))
  expect(original.downstreamPaths?.map(path => path.steps.map(step => step.ref)))
    .toEqual(expect.arrayContaining([[before, measurement, source], [before, after]]))
  expect(await port.read({ ...after, version: 3 })).toBeNull()
  expect(wire.statuses).toEqual([200, 200, 200, 404])
})

test('a foreign root is absent and a real 200 arriving after logout and replacement cannot reach the new account', async () => {
  const { client, wire, post } = browser(f.beta.cookie)
  let account = await client.current()
  const lifetime = new AbortController()
  const old = client.bindTrace(account, lifetime.signal)
  expect(await old.read(source)).toBeNull()
  await expect(createTracePortWorkspaceAdapter(old).loadTrace(before))
    .rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })
  const own = await post<SampleEvent>('/sample-events', {
    action: 'create', value: { label: 'L-18', state: '乙的样品' },
  })
  const other: TraceRef = { kind: 'sample', id: own.outputs[0]!.sampleId, version: 1 }
  wire.afterTrace = async () => {
    wire.afterTrace = async () => {}
    await client.logout()
    account = await client.login(f.admin.login, f.admin.password)
  }
  await expect(old.read(other)).rejects.toMatchObject({ code: 'STALE_SESSION', details: undefined })
  expect(account.spaceId).toBe(f.alpha.spaceId)
  await expect(old.read(source)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  const current = client.bindTrace(account, lifetime.signal)
  expect(await current.read(other)).toBeNull()
  expect((await current.read(source))?.root).toEqual(source)
  expect(wire.statuses).toEqual([404, 404, 200, 404, 200])
})

test('closing the view discards a late 404 and a missing cookie expires a fresh binding', async () => {
  const { client, wire } = browser(f.alpha.cookie)
  const account = await client.current()
  const lifetime = new AbortController()
  const port = client.bindTrace(account, lifetime.signal)
  wire.afterTrace = async () => lifetime.abort()
  await expect(port.read({ ...after, version: 3 })).rejects.toMatchObject({ name: 'AbortError' })
  await expect(port.read(source)).rejects.toMatchObject({ name: 'AbortError' })
  const expiry = client.expirySignal(account)
  const fresh = client.bindTrace(account, new AbortController().signal)
  wire.cookie = ''
  await expect(fresh.read(source)).rejects.toMatchObject({ status: 401, code: 'SESSION_EXPIRED' })
  expect(expiry.aborted).toBe(true)
  expect(wire.statuses).toEqual([404, 401])
})
