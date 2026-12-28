import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { BatchPreviewRequest } from '../../contracts/batches.ts'
import type { SampleCommand, SampleEvent } from '../../contracts/samples.ts'
import { applyNewBatchRows, type NewBatchWrite } from '../../server/src/batches/apply.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { command } from '../../server/src/records/store.ts'
import { sourceFixture } from './source-fixture.ts'

let f: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => {
  if (!f) return
  try {
    for (const table of ['measurements', 'run_samples', 'sample_parents', 'sample_states', 'sample_events']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
    }
  } finally { await f.close() }
})

function batch(rowKind: BatchPreviewRequest['rowKind']): NewBatchWrite {
  const rows = ['0.00', '−1.50', '2.5e-3'].map((raw, i) => {
    const label = '合成组' + i
    const changes = rowKind === 'run' ? { body: label } : rowKind === 'sample' ? { label, state: '初始' } :
      { reading: { label, status: 'quantified', raw, unit: 'mV', timepoint: i + ' min' } }
    return { rowId: randomUUID(), changes }
  })
  const selectedRowIds = rows.map(row => row.rowId)
  const request = { batchId: randomUUID(), rowKind, rows, selectedRowIds }
  if (rowKind === 'sample') return { request }
  return { request, execution: rowKind === 'run'
    ? { confirmedRowIds: [...selectedRowIds], state: 'running' }
    : { confirmedRowIds: [...selectedRowIds], state: 'ended', body: '合成读数共用运行' } }
}

// Only the synthetic caller owns this receipt. The primitive creates its children.
function write(input: NewBatchWrite, operation = randomUUID(), interrupt = false) {
  return authorized(f.pool, f.alpha.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    const ctx = { db, actor, operation, storage: f.storage }
    const result = await command(ctx, 'TEST batch-apply', input, () => applyNewBatchRows(ctx, input))
    if (interrupt) throw new Error('synthetic interruption before commit')
    return result as Awaited<ReturnType<typeof applyNewBatchRows>>
  })
}

async function inventory() {
  const { rows: [counts] } = await f.owner.query<{
    records: number, revisions: number, runs: number, samples: number, states: number, measurements: number, keys: string[]
  }>(`SELECT
    (SELECT count(*)::int FROM records WHERE space_id=$1) AS records,
    (SELECT count(*)::int FROM revisions WHERE space_id=$1) AS revisions,
    (SELECT count(*)::int FROM runs WHERE space_id=$1) AS runs,
    (SELECT count(*)::int FROM sample_events WHERE space_id=$1) AS samples,
    (SELECT count(*)::int FROM sample_states WHERE space_id=$1) AS states,
    (SELECT count(*)::int FROM measurements WHERE space_id=$1) AS measurements,
    ARRAY(SELECT operation_id FROM operations WHERE space_id=$1 ORDER BY operation_id) AS keys`, [f.alpha.spaceId])
  return counts!
}

test.each([
  { kind: 'run', addedRuns: 3, addedSamples: 0, addedReadings: 0 },
  { kind: 'sample', addedRuns: 0, addedSamples: 3, addedReadings: 0 },
  { kind: 'reading', addedRuns: 1, addedSamples: 0, addedReadings: 3 },
] as const)('three $kind rows retain target identities, values and distinct child receipts', async ({ kind, ...counts }) => {
  const input = batch(kind), before = await inventory(), key = randomUUID()
  const { batchId, rows } = input.request
  const result = await write(input, key)
  expect(result).toEqual({ batchId, rowKind: kind, counts,
    rows: rows.map(({ rowId }) => ({ rowId, targetId: expect.any(String) })) })
  const targets = result.rows.map(r => r.targetId)
  expect(new Set(targets).size).toBe(3)
  const after = await inventory()
  const { addedRuns, addedSamples, addedReadings } = counts
  expect(after).toMatchObject({
    records: before.records + addedRuns, revisions: before.revisions + addedRuns, runs: before.runs + addedRuns,
    samples: before.samples + addedSamples, states: before.states + addedSamples,
    measurements: before.measurements + addedReadings,
  })
  const children = after.keys.filter(id => id !== key && !before.keys.includes(id))
  expect(after.keys).toContain(key)
  expect(children).toHaveLength(addedRuns + addedSamples + addedReadings)
  const params = [f.alpha.spaceId, children]
  const runs = await f.owner.query(`SELECT r.id, r.execution, v.snapshot->>'body' AS body
    FROM runs r JOIN revisions v USING(space_id,record_id) JOIN operations o USING(space_id,operation_id)
    WHERE r.space_id=$1 AND o.operation_id=ANY($2::uuid[]) AND o.route='POST /api/v1/records'
      AND o.result->>'runId'=r.id::text AND o.result->>'revisionId'=v.id::text
      AND o.payload->>'body'=v.snapshot->>'body' AND o.payload->>'execution'=r.execution
      AND o.payload->'confirmExecution'='true'::jsonb AND v.action='create'`, params)
  expect(runs.rows).toHaveLength(addedRuns)
  if (kind === 'run') {
    expect(runs.rows).toEqual(expect.arrayContaining(rows.map(({ changes }, i) =>
      ({ id: targets[i], execution: 'running', ...changes }))))
  } else if (kind === 'sample') {
    const saved = await f.owner.query(`SELECT e.snapshot#>>'{outputs,0,sampleId}' AS id, o.payload->'value' AS value
      FROM sample_events e JOIN operations o USING(space_id,operation_id)
      WHERE e.space_id=$1 AND o.operation_id=ANY($2::uuid[]) AND o.route='POST /api/v1/sample-events'
        AND o.result=e.snapshot AND o.payload=e.snapshot->'command'`, params)
    expect(saved.rows).toEqual(expect.arrayContaining(rows.map(({ changes }, i) => ({ id: targets[i], value: changes }))))
  } else {
    expect(runs.rows[0]).toMatchObject({ execution: 'ended', body: '合成读数共用运行' })
    const saved = await f.owner.query(`SELECT m.measurement_id AS id, m.snapshot#>>'{record,runId}' AS run,
        m.snapshot->'readings' AS readings FROM measurements m JOIN operations o USING(space_id,operation_id)
      WHERE m.space_id=$1 AND o.operation_id=ANY($2::uuid[]) AND o.route='POST /api/v1/measurements'
        AND o.result=m.snapshot AND o.payload=m.snapshot-'measurementId'`, params)
    expect(saved.rows).toEqual(expect.arrayContaining(rows.map(({ changes }, i) => ({
      id: targets[i], run: runs.rows[0]!.id, readings: ['reading' in changes && changes.reading],
    }))))
  }
})

test('execution requires exactly the selected rows, a reading run body and no sample execution', async () => {
  const run = batch('run'), reading = batch('reading'), sample = batch('sample'), before = await inventory()
  const ids = run.request.selectedRowIds
  const invalid: NewBatchWrite[] = [
    { request: run.request }, { request: reading.request },
    { ...run, execution: { ...run.execution!, confirmedRowIds: ids.slice(1) } },
    { ...run, execution: { ...run.execution!, confirmedRowIds: [...ids.slice(1), randomUUID()] } },
    { ...run, execution: { ...run.execution!, confirmedRowIds: [...ids, ids[0]!] } },
    { ...run, execution: { ...run.execution!, body: '替换各行正文' } },
    { ...reading, execution: { state: 'ended', confirmedRowIds: reading.request.selectedRowIds } },
    { ...reading, execution: { ...reading.execution!, body: '   ' } },
    { ...sample, execution: { state: 'ended', confirmedRowIds: sample.request.selectedRowIds } },
  ]
  for (const input of invalid) await expect(write(input)).rejects.toMatchObject({ status: 400, message: 'INVALID_INPUT' })
  expect(await inventory()).toEqual(before)
})

test('a selected invalid row blocks all writes while unselected rows never get a target', async () => {
  const input = batch('run'), before = await inventory()
  input.request.rows[1]!.changes = { body: ' ' }
  await expect(write(input)).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  expect(await inventory()).toEqual(before)
  const rowId = input.request.rows[2]!.rowId
  input.request.selectedRowIds = [rowId]
  await expect(write(input)).rejects.toMatchObject({ status: 400, message: 'INVALID_INPUT' })
  expect(await inventory()).toEqual(before)
  input.execution!.confirmedRowIds = [rowId]
  const result = await write(input)
  expect(result.rows).toEqual([{ rowId, targetId: expect.any(String) }])
  expect((await inventory()).runs - before.runs).toBe(1)
  const stored = await f.owner.query(`SELECT v.snapshot->>'body' AS body FROM runs r
    JOIN revisions v USING(space_id,record_id) WHERE r.space_id=$1 AND r.id=$2`, [f.alpha.spaceId, result.rows[0]!.targetId])
  expect(stored.rows).toEqual([{ body: '合成组2' }])
})

test('caller rollback drops all writes and its key can retry, replay once and reject changed input', async () => {
  const input = batch('reading'), key = randomUUID(), before = await inventory()
  await expect(write(input, key, true)).rejects.toThrow('synthetic interruption before commit')
  expect(await inventory()).toEqual(before)
  const committed = await write(input, key), after = await inventory()
  expect(after.measurements - before.measurements).toBe(3)
  expect(await write(input, key)).toEqual(committed)
  await expect(write({ ...input, execution: { ...input.execution!, body: '改动后' } }, key))
    .rejects.toMatchObject({ status: 409, message: 'OPERATION_REUSED' })
  expect(await inventory()).toEqual(after)
})

test('the sample used by a run stays at the chosen version and a new stale selection writes nothing', async () => {
  async function event(payload: SampleCommand) {
    const response = await f.app.inject({
      method: 'POST', url: '/api/v1/sample-events', payload,
      headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': randomUUID() },
    })
    expect(response.statusCode).toBe(201)
    return response.json<SampleEvent>().outputs[0]!
  }
  const original = await event({ action: 'create', value: { label: '合成样品', state: '初始' } })
  const base = { sampleId: original.sampleId, version: original.version }
  const input = batch('run')
  input.request.rows[1]!.changes = { body: '测量', sample: base }
  const operation = randomUUID()
  const [first, replay] = await Promise.all([write(input, operation), write(input, operation)])
  expect(first).toEqual(replay)
  const readings = batch('reading')
  const firstChange = readings.request.rows[0]!.changes
  if (!('reading' in firstChange)) throw new Error('Expected a reading fixture')
  readings.request.rows[0]!.changes = { ...firstChange, sample: base }
  const recorded = await write(readings)
  const moved = await event({ action: 'transfer', base, value: { label: original.label, state: '已转移' }, reason: '合成转移' })
  const next = batch('reading')
  const change = next.request.rows[2]!.changes
  if (!('reading' in change)) throw new Error('Expected a reading fixture')
  next.request.rows[2]!.changes = { ...change, sample: base }
  const before = await inventory()
  await expect(write(next)).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  expect(await write(input, operation)).toEqual(first)
  expect(await inventory()).toEqual(before)
  const { rows } = await f.owner.query(`SELECT u.run_id, u.sample_version, u.role, o.route
    FROM run_samples u JOIN operations o USING(space_id, operation_id)
    WHERE u.space_id=$1 AND u.sample_id=$2`, [f.alpha.spaceId, base.sampleId])
  expect(rows).toEqual([{ run_id: first.rows[1]!.targetId, sample_version: base.version,
    role: 'input', route: 'POST /api/v1/run-samples' }])
  expect(moved.version).toBe(base.version + 1)
  const saved = await f.owner.query(`SELECT m.measurement_id AS id, m.sample_id, m.sample_version,
      m.snapshot->'sample' AS sample, o.payload->'sample' AS input FROM measurements m
    JOIN operations o USING(space_id,operation_id) WHERE m.space_id=$1 AND m.measurement_id=ANY($2::uuid[])
      AND o.result=m.snapshot AND o.route='POST /api/v1/measurements'`,
  [f.alpha.spaceId, recorded.rows.map(r => r.targetId)])
  expect(saved.rows).toHaveLength(3)
  expect(saved.rows).toEqual(expect.arrayContaining(recorded.rows.map(({ targetId }, i) => ({
    id: targetId, sample_id: i ? null : base.sampleId, sample_version: i ? null : base.version,
    sample: i ? null : base, input: i ? null : base,
  }))))
})

test('a database error on the second reading rolls back the run, first reading and child keys', async () => {
  const input = batch('reading'), operation = randomUUID(), before = await inventory()
  let attempts = 0
  const failed = authorized(f.pool, f.alpha.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    const client = new Proxy(db, {
      get(target, field) {
        if (field !== 'query') return Reflect.get(target, field)
        return (sql: string, params?: unknown[]) => {
          if (/INSERT INTO measurements\b/i.test(sql) && ++attempts === 2) return target.query('SELECT 1/0')
          return target.query(sql, params)
        }
      },
    })
    const ctx = { db: client, actor, operation, storage: f.storage }
    return command(ctx, 'TEST batch-apply', input, () => applyNewBatchRows(ctx, input))
  })
  await expect(failed).rejects.toMatchObject({ code: '22012' })
  expect(attempts).toBe(2)
  expect(await inventory()).toEqual(before)
  const retry = await write(input, operation)
  const after = await inventory()
  expect(retry.rows).toHaveLength(3)
  expect(after.runs - before.runs).toBe(1)
  expect(after.measurements - before.measurements).toBe(3)
  expect(after.keys.length - before.keys.length).toBe(5)
})
