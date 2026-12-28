import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { isBatchReceipt, type BatchReceipt, type NewBatchWrite } from '../../contracts/batches.ts'
import { matchesImpact, type UndoImpact } from '../../contracts/batch-undo.ts'
import type { Measurement, MeasurementPage } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SamplePage } from '../../contracts/samples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { batch, business, clearLedger, type Actor, type Fixture } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

let f: Fixture
beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => {
  if (!f) return
  try {
    await f.owner.query('DELETE FROM sample_parents WHERE space_id IN ($1,$2)', [f.alpha.spaceId, f.beta.spaceId])
    await clearLedger(f)
  } finally { await f.close() }
})

const undo = '/batches/undo'
type Options = { actor?: Actor | null, key?: string | null, code?: string }
async function send(path: string, status: number | number[], payload?: object, options: Options = {}) {
  const { actor = f.alpha, key = payload ? randomUUID() : null, code } = options
  const reply = await f.app.inject({
    method: !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST',
    url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, ...(actor && { cookie: actor.cookie, 'x-csrf-token': actor.csrf }),
      ...(key && { 'idempotency-key': key }) },
  })
  if (Array.isArray(status)) expect(status, path).toContain(reply.statusCode)
  else expect(reply.statusCode, path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (code) expect(reply.json()).toMatchObject({ error: { code } })
  return reply
}

async function submit(input: NewBatchWrite, ordinal = 1, actor = f.alpha, key: string = randomUUID()) {
  const saved = (await send('/batches', 201, input, { actor, key })).json<BatchReceipt>()
  expect(isBatchReceipt(saved, input)).toBe(true)
  const ref = { batchId: saved.batchId, operationId: key }
  return { saved, ordinal, ref, actor, body: { ...ref, confirmed: true } }
}

type Group = Awaited<ReturnType<typeof submit>>
async function preview({ ref, saved, actor, ordinal }: Group) {
  const reply = await send(undo + '-preview', 200, ref, { actor, key: null })
  const impact = reply.json<UndoImpact>()
  expect(matchesImpact(impact, saved, ref.operationId, ordinal)).toBe(true)
  expect(impact.blockers).toEqual([])
  return impact
}

// Inspect row versions in the synthetic owner connection, including originals
// now hidden from application reads. Only the compensation and its receipt may change.
async function originals() {
  const tables = ['batch_groups', 'batch_rows', 'records', 'revisions', 'runs', 'run_samples',
    'sample_events', 'sample_states', 'sample_parents', 'measurements', 'trash_entries', 'operations']
  const columns = tables.map(table =>
    `ARRAY(SELECT xmin::text || ':' || ctid::text FROM ${table} WHERE space_id IN ($1,$2)
      ${table === 'operations' ? "AND route <> 'POST /api/v1/batches/undo'" : ''} ORDER BY ctid) AS ${table}`)
  return (await f.owner.query('SELECT ' + columns.join(','), [f.alpha.spaceId, f.beta.spaceId])).rows[0]
}

async function ledger() {
  // FULL JOIN also exposes an orphan key or a missing operation receipt.
  const { rows } = await f.owner.query(`SELECT space_id, batch_id, ordinal, operation_id, payload, result
    FROM batch_compensations FULL JOIN (SELECT space_id,operation_id,payload,result FROM operations
      WHERE route='POST /api/v1/batches/undo') o USING(space_id,operation_id)
    WHERE space_id IN ($1,$2) ORDER BY space_id,operation_id`, [f.alpha.spaceId, f.beta.spaceId])
  return rows
}

async function unchanged(work: () => Promise<void>) {
  const before = await originals(), receipts = await ledger()
  await work()
  expect(await originals()).toEqual(before)
  expect(await ledger()).toEqual(receipts)
}

async function compensate(group: Group) {
  const { actor, ref, body, ordinal } = group
  const key = randomUUID()
  const impact = await preview(group)
  const expected = { ...impact, undoOperationId: key }
  const before = await originals(), receipts = await ledger()
  const reply = await send(undo, 201, body, { actor, key })
  expect(reply.json()).toEqual(expected)
  const after = await ledger()
  expect(after).toHaveLength(receipts.length + 1)
  expect(after).toContainEqual({ space_id: actor.spaceId, batch_id: ref.batchId,
    ordinal, operation_id: key, payload: body, result: expected })
  expect(after.filter(item => item.operation_id !== key)).toEqual(receipts)
  expect(await originals()).toEqual(before)
  await unchanged(async () => {
    expect((await send(undo, 201, body, { actor, key })).json()).toEqual(expected)
    await send(undo, 409, body, { actor, code: 'STALE_PREVIEW' })
    await send(undo + '-preview', 409, ref, { actor, key: null, code: 'STALE_PREVIEW' })
  })
  return { key, expected }
}

async function catalog(actor = f.alpha) {
  const response = await send('/catalog/records?limit=100&sort=id_asc', 200, undefined, { actor })
  const { items, totalMatched, distinctRunCount } = response.json<{
    items: { record: RecordReceipt }[], totalMatched: number, distinctRunCount: number,
  }>()
  expect(items).toHaveLength(totalMatched)
  return { records: items.map(item => item.record), totalMatched, distinctRunCount }
}

test('undo requires an authenticated, confirmed, account-local tail and its own operation key', async () => {
  const group = await submit(batch('run'))
  const { body, ref } = group
  await unchanged(async () => {
    await send(undo, 401, body, { actor: null, code: 'SESSION_EXPIRED' })
    await send(undo, 403, body, { actor: { ...f.alpha, csrf: f.beta.csrf }, code: 'FORBIDDEN' })
    await send(undo, 400, body, { key: null, code: 'INVALID_INPUT' })
    for (const invalid of [ref, { ...body, confirmed: false }, { ...body, operationId: 'bad' },
      { ...body, batchId: 'bad' }, { ...body, rows: group.saved.rows }, { ...body, spaceId: f.beta.spaceId }]) {
      await send(undo, 400, invalid, { code: 'INVALID_INPUT' })
    }
    await send(undo, 409, body, { actor: f.beta, code: 'STALE_PREVIEW' })
    await send(undo, 409, { ...body, operationId: randomUUID() }, { code: 'STALE_PREVIEW' })
    await send(undo, 409, { ...body, batchId: randomUUID() }, { code: 'STALE_PREVIEW' })
  })
  await preview(group)
})

test('run compensation is scoped even with identical source and submission IDs in two spaces', async () => {
  const baseline = await catalog()
  const source = batch('run')
  const a = await submit(source)
  const b = await submit(source, 1, f.beta, a.ref.operationId)
  const before = await catalog(f.beta)
  const added = await catalog()
  expect(added.distinctRunCount).toBe(baseline.distinctRunCount + 2)
  expect(added.totalMatched).toBe(baseline.totalMatched + 2)
  const records = added.records.filter(row => a.saved.rows.some(item => item.targetId === row.runId))
  expect(records).toHaveLength(2)
  const { key } = await compensate(a)
  expect(await catalog()).toEqual(baseline)
  for (const record of records) await send('/records/' + record.recordId, 404)
  expect(await catalog(f.beta)).toEqual(before)
  await preview(b)
  const visible = (actor: Actor) => business(f, actor, async ({ db }) =>
    (await db.query('SELECT operation_id FROM batch_compensations WHERE batch_id=$1', [a.ref.batchId])).rows)
  expect(await visible(f.alpha)).toEqual([{ operation_id: key }])
  expect(await visible(f.beta)).toEqual([])
})

async function samples() {
  return (await send('/samples?limit=100', 200)).json<SamplePage>().items
}

test('compensated samples leave the active list and cannot seed a state change or another batch', async () => {
  const baseline = await samples()
  const group = await submit(batch('sample'))
  const rows = (await samples()).filter(row => group.saved.rows.some(item => item.targetId === row.sampleId))
  expect(rows).toHaveLength(2)
  await compensate(group)
  expect(await samples()).toEqual(baseline)
  await unchanged(async () => {
    for (const { sampleId, eventId, version } of rows) {
      await send('/samples/' + sampleId, 404)
      await send('/samples/' + sampleId + '?version=1', 404)
      await send('/sample-events/' + eventId, 404)
      const base = { sampleId, version }
      await send('/sample-events', 404, { action: 'consume', base, confirmed: true, reason: '合成消耗' })
      const next = batch('run')
      next.request.rows[1]!.changes = { body: '合成用样', sample: base }
      await send('/batches/preview', 404, next.request, { key: null })
      await send('/batches', 404, next)
    }
  })
})

test('undo walks reading groups backwards, freezes continuation and retires the shared run only with its owner', async () => {
  const baseline = await catalog()
  const source = batch('reading')
  source.request.rows.push({ rowId: randomUUID(), changes: { reading: { label: '尚未提交', status: 'pending' } } })
  const sourceRowIds = source.request.rows.map(row => row.rowId)
  function input(index: number, afterOperationId?: string): NewBatchWrite {
    const row = source.request.rows[index]!
    const selectedRowIds = [row.rowId]
    return {
      request: { ...source.request, rows: [row], selectedRowIds,
        ...(afterOperationId ? { afterOperationId } : { sourceRowIds }) },
      execution: { ...source.execution!, confirmedRowIds: selectedRowIds },
    }
  }
  const first = await submit(input(0))
  await preview(first)
  const tail = await submit(input(1, first.ref.operationId), 2)
  const firstId = first.saved.rows[0]!.targetId, lastId = tail.saved.rows[0]!.targetId
  const measurement = (await send('/measurements/' + firstId, 200)).json<Measurement>()
  const record = '/records/' + measurement.record.recordId
  const readings = async () => (await send(record + '/measurements', 200)).json<MeasurementPage>()
    .items.map(row => row.measurementId).sort()
  expect(await readings()).toEqual([firstId, lastId].sort())
  const before = await catalog()
  expect(before.distinctRunCount).toBe(baseline.distinctRunCount + 1)
  await unchanged(async () => {
    await send(undo, 409, first.body, { code: 'STALE_PREVIEW' })
  })
  const { key, expected } = await compensate(tail)
  expect(expected.counts).toEqual({ runs: 0, samples: 0, readings: 1 })
  expect(await catalog()).toEqual(before)
  expect(await readings()).toEqual([firstId])
  expect((await send('/measurements/' + firstId, 200)).json()).toEqual(measurement)
  await send('/measurements/' + lastId, 404)
  await unchanged(async () => {
    for (const previous of [tail, first]) {
      const next = input(2, previous.ref.operationId)
      await send('/batches/preview', 409, next.request, { key: null, code: 'STALE_PREVIEW' })
      await send('/batches', 409, next, { code: 'STALE_PREVIEW' })
    }
    await send(undo, 409, first.body, { key, code: 'OPERATION_REUSED' })
  })
  const original = await compensate(first)
  expect(original.expected.counts).toEqual({ runs: 1, samples: 0, readings: 1 })
  expect(await catalog()).toEqual(baseline)
  await send(record, 404)
  await send('/measurements/' + firstId, 404)
  await unchanged(async () => {
    expect((await send(undo, 201, tail.body, { key })).json()).toEqual(expected)
  })
})

test('a later edit or a new dependent row invalidates an earlier clean preview atomically', async () => {
  const runs = await submit(batch('run'))
  const states = await submit(batch('sample'))
  const used = await submit(batch('sample'))
  const measured = await submit(batch('reading'))
  for (const group of [runs, states, used, measured]) await preview(group)
  const record = (await catalog()).records.find(row => row.runId === runs.saved.rows[1]!.targetId)!
  await send('/records/' + record.recordId, 200, {
    baseVersion: record.version, reason: '合成补录', changes: { body: '后续修订' },
  })
  await send('/sample-events', 201, {
    action: 'transfer', base: { sampleId: states.saved.rows[1]!.targetId, version: 1 },
    value: { label: '合成组1', state: '转移后' }, reason: '合成转移',
  })
  const next = batch('run')
  next.request.rows[1]!.changes = { body: '合成用样', sample: { sampleId: used.saved.rows[1]!.targetId, version: 1 } }
  await submit(next)
  const anchor = (await send('/measurements/' + measured.saved.rows[1]!.targetId, 200)).json<Measurement>()
  const extra = (await send('/measurements', 201, {
    record: anchor.record, label: '后续独立测量', readings: [{ label: '复测', status: 'pending' }], assets: [],
  })).json<Measurement>()
  const before = await catalog(), original = await samples()
  await unchanged(async () => {
    for (const group of [runs, states, used, measured]) await send(undo, 409, group.body, { code: 'STALE_PREVIEW' })
  })
  expect((await send('/measurements/' + extra.measurementId, 200)).json()).toEqual(extra)
  expect(await catalog()).toEqual(before)
  expect(await samples()).toEqual(original)
})

test.each([true, false])('concurrent undo commits one compensation and one receipt (same key: %s)', async same => {
  const group = await submit(batch('sample'))
  const impact = await preview(group)
  const before = await originals(), receipts = await ledger()
  const key = randomUUID()
  const keys = [key, same ? key : randomUUID()]
  const replies = await Promise.all(keys.map(key => send(undo, [201, 409], group.body, { key })))
  expect(replies.map(reply => reply.statusCode).sort()).toEqual(same ? [201, 201] : [201, 409])
  const winner = keys[replies.findIndex(reply => reply.statusCode === 201)]!
  const expected = { ...impact, undoOperationId: winner }
  for (const reply of replies) {
    if (reply.statusCode === 201) expect(reply.json()).toEqual(expected)
    else expect(reply.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
  }
  expect(await originals()).toEqual(before)
  const after = await ledger()
  expect(after).toHaveLength(receipts.length + 1)
  expect(after).toContainEqual({ space_id: f.alpha.spaceId, batch_id: group.ref.batchId,
    ordinal: 1, operation_id: winner, payload: group.body, result: expected })
})

test('026 refuses a downgrade with compensation history and preserves the original replay', async () => {
  const local = cluster('test')
  const group = await submit(batch('sample'))
  const { key, expected } = await compensate(group)
  try {
    await unchanged(async () => {
      await expect(migrate(local, 25)).rejects.toThrow('Cannot roll back nonempty batch compensations')
      expect((await send(undo, 201, group.body, { key })).json()).toEqual(expected)
    })
  } finally { await migrate(local) }
})
