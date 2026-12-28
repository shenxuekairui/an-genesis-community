import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { isBatchPreview, isBatchPreviewRequest } from '../../contracts/batches.ts'
import type { Reading } from '../../contracts/measurements.ts'
import type { SampleCommand, SampleEvent } from '../../contracts/samples.ts'
import { sourceFixture } from './source-fixture.ts'
import { createSessionClient } from '../../web/src/platform/session-client.ts'
import { createBatchIdentity } from '../../web/src/platform/batch-identity.ts'
import { mapBatchPreview } from '../../web/src/platform/batch-mapping.ts'
import {
  buildBatchCommitPlan, deepFreezeBatchCommitPayload, evaluateRawTable, generateClientToken, materializeCommitPayload,
} from '../../web/src/views/batch/batch-state.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
let f: Fixture
const endpoint = '/api/v1/batches/preview'
const zero = { addedRuns: 0, addedSamples: 0, addedReadings: 0 }
const reading: Reading = { label: '合成读数', status: 'quantified', raw: '0.00', unit: 'mV' }
const row = (changes: object) => ({ rowId: randomUUID(), changes })

beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => {
  if (!f) return
  try {
    for (const table of ['sample_parents', 'sample_states', 'sample_events']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', [f.alpha.spaceId, f.beta.spaceId])
    }
  } finally { await f.close() }
})

async function inventory() {
  const { rows } = await f.owner.query(`SELECT s.id,
    (SELECT count(*) FROM operations WHERE space_id=s.id) AS receipts,
    (SELECT count(*) FROM records WHERE space_id=s.id) AS records,
    (SELECT count(*) FROM revisions WHERE space_id=s.id) AS revisions,
    (SELECT count(*) FROM runs WHERE space_id=s.id) AS runs,
    (SELECT count(*) FROM run_samples WHERE space_id=s.id) AS uses,
    (SELECT count(*) FROM sample_events WHERE space_id=s.id) AS events,
    (SELECT count(*) FROM sample_states WHERE space_id=s.id) AS states,
    (SELECT count(*) FROM measurements WHERE space_id=s.id) AS measurements
    FROM unnest($1::uuid[]) AS s(id) ORDER BY s.id`, [[f.alpha.spaceId, f.beta.spaceId]])
  return rows
}

async function preview(payload: object, status = 200, actor: Fixture['alpha'] | null = f.alpha, query = '') {
  const before = await inventory()
  // No Idempotency-Key. Preview never reserves a command or creates a target.
  const reply = await f.app.inject({
    method: 'POST', url: endpoint + query, payload,
    headers: { origin: f.origin, ...(actor ? { cookie: actor.cookie, 'x-csrf-token': actor.csrf } : {}) },
  })
  expect(reply.statusCode).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  expect(await inventory()).toEqual(before)
  const result = reply.json<unknown>()
  if (status === 200) expect(isBatchPreviewRequest(payload) && isBatchPreview(result, payload)).toBe(true)
  return result
}

async function sampleEvent(payload: SampleCommand) {
  const reply = await f.app.inject({
    method: 'POST', url: '/api/v1/sample-events', payload,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': randomUUID() },
  })
  expect(reply.statusCode).toBe(201)
  const { sampleId, version } = reply.json<SampleEvent>().outputs[0]!
  return { sampleId, version }
}

test.each([
  { rowKind: 'run', counts: { ...zero, addedRuns: 3 }, changes: ['甲', '乙', '丙'].map(body => ({ body })) },
  { rowKind: 'sample', counts: { ...zero, addedSamples: 3 },
    changes: ['甲', '乙', '丙'].map(label => ({ label, state: '初始' })) },
  { rowKind: 'reading', counts: { ...zero, addedRuns: 1, addedReadings: 3 },
    changes: [{ reading }, { reading: { ...reading, raw: '−1.5' } }, { reading: { label: '合成读数', status: 'not_detected' } }] },
])('three selected $rowKind rows count only the objects that would be created', async ({ rowKind, counts, changes }) => {
  const batchId = randomUUID(), rows = changes.map(row)
  const request = { batchId, rowKind, rows, selectedRowIds: rows.map(r => r.rowId) }
  expect(await preview(request)).toEqual({
    batchId, rowKind, rows: rows.map(({ rowId }) => ({ rowId, status: 'ready' })), canCommit: true, counts,
  })
})

test('a bad row remains visible but blocks only selections containing it', async () => {
  const good = row({ label: '甲', state: '待测' }), bad = row({ label: '乙\u202E样品', state: '待测' })
  const batchId = randomUUID(), rowKind = 'sample', request = { batchId, rowKind, rows: [good, bad] }
  const ready = { rowId: good.rowId, status: 'ready' }
  const invalid = { rowId: bad.rowId, status: 'invalid', error: 'INVALID_INPUT' }
  expect(await preview({ ...request, selectedRowIds: [good.rowId, bad.rowId] })).toEqual({
    batchId, rowKind, rows: [ready, invalid], canCommit: false, counts: zero,
  })
  expect(await preview({ ...request, selectedRowIds: [good.rowId] })).toEqual({
    batchId, rowKind, rows: [ready, invalid], canCommit: true, counts: { ...zero, addedSamples: 1 },
  })
  expect(await preview({ ...request, selectedRowIds: [] })).toEqual({
    batchId, rowKind, rows: [{ rowId: good.rowId, status: 'skipped' }, invalid], canCommit: false, counts: zero,
  })
})

test('sample visibility is checked before disclosing rows and availability is rechecked on every preview', async () => {
  const value = { label: '合成样品', state: '初始' }
  const first = await sampleEvent({ action: 'create', value })
  const batchId = randomUUID(), linked = row({ body: '合成运行', sample: first }), other = row({ body: '独立运行' })
  const request = { batchId, rowKind: 'run', rows: [linked, other], selectedRowIds: [linked.rowId, other.rowId] }
  const ready = { rowId: other.rowId, status: 'ready' }
  expect(await preview(request)).toEqual({
    batchId, rowKind: 'run', rows: [{ rowId: linked.rowId, status: 'ready' }, ready],
    canCommit: true, counts: { ...zero, addedRuns: 2 },
  })
  const unknown = { ...linked, changes: { body: '合成运行', sample: { sampleId: randomUUID(), version: 1 } } }
  for (const result of [
    await preview(request, 404, f.beta),
    await preview({ ...request, selectedRowIds: [other.rowId] }, 404, f.beta),
    await preview({ ...request, rows: [unknown, other] }, 404),
  ]) {
    expect(result).toEqual({ error: { code: 'NOT_FOUND', requestId: expect.any(String),
      message: expect.any(String), retryable: false } })
  }
  const current = await sampleEvent({ action: 'transfer', base: first, value: { ...value, state: '转移后' }, reason: '合成转移' })
  const invalid = { rowId: linked.rowId, status: 'invalid', error: 'SAMPLE_UNAVAILABLE' }
  expect(await preview(request)).toEqual({ batchId, rowKind: 'run', rows: [invalid, ready], canCommit: false, counts: zero })
  expect(await preview({ ...request, selectedRowIds: [other.rowId] })).toEqual({
    batchId, rowKind: 'run', rows: [invalid, ready], canCommit: true, counts: { ...zero, addedRuns: 1 },
  })
  // Two rows pin the same sample at different versions. Only the current one is usable.
  const updated = { ...other, changes: { body: '转移后运行', sample: current } }
  expect(await preview({ ...request, rows: [linked, updated], selectedRowIds: [other.rowId] })).toEqual({
    batchId, rowKind: 'run', rows: [invalid, ready], canCommit: true, counts: { ...zero, addedRuns: 1 },
  })
  const consumed = await sampleEvent({ action: 'consume', base: current, confirmed: true, reason: '合成消耗' })
  const item = row({ reading, sample: consumed }), next = randomUUID()
  expect(await preview({ batchId: next, rowKind: 'reading', rows: [item], selectedRowIds: [item.rowId] })).toEqual({
    batchId: next, rowKind: 'reading', rows: [{ ...invalid, rowId: item.rowId }], canCommit: false, counts: zero,
  })
})

test('session, CSRF, closed input and row identities are enforced without writing receipts', async () => {
  const item = row({ body: '合成批次' })
  const request = { batchId: randomUUID(), rowKind: 'run', rows: [item], selectedRowIds: [item.rowId] }
  await preview(request, 401, null)
  await preview(request, 403, { ...f.alpha, csrf: f.beta.csrf })
  await preview(request, 400, f.alpha, '?spaceId=' + f.beta.spaceId)
  for (const invalid of [
    { ...request, batchId: item.rowId },
    { ...request, rows: [item, { ...item, changes: { body: '重复编号' } }] },
    { ...request, selectedRowIds: [item.rowId, item.rowId] },
    { ...request, selectedRowIds: [randomUUID()] },
    { ...request, spaceId: f.beta.spaceId },
    { ...request, rows: [{ ...item, changes: { body: '合成批次', runId: randomUUID() } }] },
  ]) await preview(invalid, 400)
})

test('bound Web preview checks CSRF without minting a write key and rejects an earlier account receipt', async () => {
  let account = f.alpha
  let switchAfterRead = false
  const observed: number[] = []
  const client = createSessionClient(async (url, init): Promise<Response> => {
    const session = url === '/api/v1/session'
    const headers = new Headers(init?.headers)
    if (!session) {
      expect(url).toBe(endpoint)
      expect(init?.method).toBe('POST')
      expect(headers.has('idempotency-key')).toBe(false)
      expect(headers.has('x-csrf-token')).toBe(true)
    }
    const response = await f.app.inject({
      method: session ? 'GET' : 'POST', url: String(url),
      headers: { ...Object.fromEntries(headers), origin: f.origin, cookie: account.cookie },
      ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
    })
    if (!session) {
      observed.push(response.statusCode)
      if (switchAfterRead) {
        switchAfterRead = false
        account = f.beta
        expect((await client.current()).spaceId).toBe(f.beta.spaceId)
      }
    }
    const token = response.headers['x-csrf-token']
    return new Response(response.body, { status: response.statusCode,
      headers: typeof token === 'string' ? { 'x-csrf-token': token } : {} })
  })
  const lifetime = new AbortController()
  const session = await client.current()
  const port = client.bindBatchPreview(session, lifetime.signal)
  const rowId = randomUUID()
  const payload = { batchId: randomUUID(), rowKind: 'reading' as const, rows: [{ rowId, changes: { reading } }],
    selectedRowIds: [rowId] }
  const initial = await inventory()
  expect(await port.preview(payload)).toMatchObject({ canCommit: true,
    rows: [{ rowId, status: 'ready' }], counts: { addedRuns: 1, addedReadings: 1, addedSamples: 0 } })
  const { parsed } = evaluateRawTable([
    '数值\t项目\t单位\t状态', '0.00\t零值\tmV\tquantified', '仅有一列',
    '0\t未检出\t\tnot_detected', '−1.0\t未选择\tmV\tquantified',
  ].join('\n'), 'tsv')
  const selected = new Set([4, 3, 2])
  const plan = buildBatchCommitPlan(parsed, 'reading', selected, new Set(), new Set(), new Set(), false, selected)
  const frozen = deepFreezeBatchCommitPayload(materializeCommitPayload(
    plan, 'reading', generateClientToken('batch'), generateClientToken('op'),
  ))
  const identity = createBatchIdentity({
    userId: session.userId, spaceId: session.spaceId, draftId: randomUUID(), generation: 1,
  })
  const ticket = identity.prepare(frozen)
  expect(ticket.rows.map(row => row.rowNumber)).toEqual([2, 4])
  expect(frozen.expectedCounts.skippedInvalidRows).toBe(1)
  const mapped = mapBatchPreview(frozen, ticket, {
    rowKind: 'reading', label: '项目', raw: '数值', unit: '单位', status: '状态',
  })
  expect(await port.preview(mapped)).toEqual({
    batchId: ticket.batchId, rowKind: 'reading', canCommit: false, counts: zero, rows: [
      { rowId: ticket.selectedRowIds[0], status: 'ready' },
      { rowId: ticket.selectedRowIds[1], status: 'invalid', error: 'INVALID_INPUT' },
    ],
  })
  expect(identity.snapshot().committedRowNumbers).toEqual([])
  identity.close()
  switchAfterRead = true
  await expect(port.preview(payload)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(port.preview(payload)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(observed).toEqual([200, 200, 200])
  expect(await inventory()).toEqual(initial)
})
