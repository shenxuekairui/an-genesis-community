import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { isBatchReceipt, type BatchReceipt, type NewBatchWrite } from '../../contracts/batches.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { batch, clearLedger, type Actor, type Fixture } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const endpoint = '/api/v1/batches'
let f: Fixture
beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => {
  if (!f) return
  try {
    await f.owner.query('DELETE FROM sample_parents WHERE space_id=$1', [f.alpha.spaceId])
    await clearLedger(f)
  } finally { await f.close() }
})

// Compare the row versions, not only counts. An in-place edit, new receipt,
// hidden record or removed target in either synthetic space must also fail.
const tables = ['batch_groups', 'batch_rows', 'operations', 'records', 'revisions', 'runs', 'run_samples',
  'sample_events', 'sample_states', 'sample_parents', 'measurements', 'trash_entries']
async function inventory() {
  const columns = tables.map(table =>
    `ARRAY(SELECT xmin::text || ':' || ctid::text FROM ${table} WHERE space_id IN ($1,$2) ORDER BY ctid) AS ${table}`)
  return (await f.owner.query('SELECT ' + columns.join(','), [f.alpha.spaceId, f.beta.spaceId])).rows[0]
}

async function preview(payload: object, status = 200, actor: Actor | null = f.alpha) {
  const before = await inventory()
  // This POST authenticates the session but carries no new write key.
  const reply = await f.app.inject({
    method: 'POST', url: endpoint + '/undo-preview', payload,
    headers: { origin: f.origin, ...(actor && { cookie: actor.cookie, 'x-csrf-token': actor.csrf }) },
  })
  expect(reply.statusCode).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  expect(await inventory()).toEqual(before)
  const result = reply.json<unknown>()
  if (status === 409) expect(result).toEqual({ error: {
    code: 'STALE_PREVIEW', requestId: expect.any(String), message: expect.any(String), retryable: false,
  } })
  return result
}

async function write(url: string, payload: object, key = randomUUID()) {
  const patch = url.startsWith('/api/v1/records/')
  const reply = await f.app.inject({
    method: patch ? 'PATCH' : 'POST', url, payload,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': key },
  })
  expect(reply.statusCode, url).toBe(patch ? 200 : 201)
  return reply
}

async function submit(input: NewBatchWrite) {
  const key = randomUUID()
  const receipt = (await write(endpoint, input, key)).json<BatchReceipt>()
  expect(isBatchReceipt(receipt, input)).toBe(true)
  return { receipt, key, ref: { batchId: input.request.batchId, operationId: key } }
}

type Group = Awaited<ReturnType<typeof submit>>
function impact({ receipt, ref }: Group, ordinal: number, counts: { runs: number, samples: number, readings: number }) {
  return { ...ref, rowKind: receipt.rowKind, ordinal, rows: receipt.rows, counts, blockers: [] }
}

test.each([
  { kind: 'run', runs: 2, samples: 0, readings: 0 },
  { kind: 'sample', runs: 0, samples: 1, readings: 0 },
  { kind: 'reading', runs: 1, samples: 0, readings: 2 },
] as const)('undo preview returns only committed $kind rows without consuming the original receipt', async ({ kind, ...counts }) => {
  const input = batch(kind)
  if (kind === 'sample') input.request.selectedRowIds.shift()
  const saved = await submit(input)
  expect(saved.receipt.rows.map(r => r.rowId)).toEqual(input.request.selectedRowIds)
  const expected = impact(saved, 1, counts)
  expect(await preview(saved.ref)).toEqual(expected)
  expect(await preview(saved.ref)).toEqual(expected)
  expect((await write(endpoint, input, saved.key)).json()).toEqual(saved.receipt)
})

test('only the latest reading group is eligible and it does not own the earlier shared run', async () => {
  const source = batch('reading')
  const sourceRowIds = source.request.rows.map(row => row.rowId)
  function group(index: number, afterOperationId?: string): NewBatchWrite {
    const row = source.request.rows[index]!
    const selectedRowIds = [row.rowId]
    return {
      request: { ...source.request, rows: [row], selectedRowIds,
        ...(afterOperationId ? { afterOperationId } : { sourceRowIds }) },
      execution: { ...source.execution!, confirmedRowIds: selectedRowIds },
    }
  }
  const first = await submit(group(0))
  expect(await preview(first.ref)).toEqual(impact(first, 1, { runs: 1, samples: 0, readings: 1 }))
  const next = await submit(group(1, first.key))
  const pins = await f.owner.query(`SELECT m.record_id, m.revision_id, g.reading_run_id
    FROM batch_groups g JOIN batch_rows b USING(space_id,batch_id,ordinal)
    JOIN measurements m USING(space_id,measurement_id)
    WHERE g.space_id=$1 AND g.batch_id=$2 ORDER BY g.ordinal`, [f.alpha.spaceId, first.ref.batchId])
  expect(pins.rows).toHaveLength(2)
  expect(pins.rows[1]).toEqual(pins.rows[0])
  await preview(first.ref, 409)
  expect(await preview(next.ref)).toEqual(impact(next, 2, { runs: 0, samples: 0, readings: 1 }))
})

test('the account, batch and operation must match, and the request cannot supply its own impact', async () => {
  const saved = await submit(batch('sample'))
  const other = await submit(batch('sample'))
  const ref = saved.ref
  await preview(ref, 401, null)
  await preview(ref, 403, { ...f.alpha, csrf: f.beta.csrf })
  for (const input of [{ batchId: ref.batchId }, { ...ref, batchId: 'bad' },
    { ...ref, operationId: 'bad' }, { ...ref, rows: saved.receipt.rows }, { ...ref, spaceId: f.beta.spaceId }]) {
    await preview(input, 400)
  }
  await preview(ref, 409, f.beta)
  await preview({ ...ref, operationId: randomUUID() }, 409)
  await preview({ ...ref, batchId: randomUUID() }, 409)
  await preview({ ...ref, operationId: other.key }, 409)
  expect(await preview(ref)).toEqual(impact(saved, 1, { runs: 0, samples: 2, readings: 0 }))
})

async function runRecord(runId: string) {
  const { rows } = await f.owner.query<RecordReceipt>(`SELECT r.record_id AS "recordId",
    r.id AS "runId", v.id AS "revisionId", v.version
    FROM runs r JOIN revisions v USING(space_id,record_id)
    WHERE r.space_id=$1 AND r.id=$2 AND v.version=1`, [f.alpha.spaceId, runId])
  expect(rows).toHaveLength(1)
  return rows[0]!
}

test('a later record edit or sample state change blocks the whole affected group', async () => {
  const runs = await submit(batch('run'))
  const samples = await submit(batch('sample'))
  const record = await runRecord(runs.receipt.rows[1]!.targetId)
  const base = { sampleId: samples.receipt.rows[1]!.targetId, version: 1 }
  await write('/api/v1/records/' + record.recordId, {
    baseVersion: record.version, reason: '合成补录', changes: { body: '后续修改的正文' },
  })
  await write('/api/v1/sample-events', {
    action: 'transfer', base, reason: '合成转移', value: { label: '合成组1', state: '转移后' },
  })
  expect(await preview(runs.ref)).toEqual({ ...impact(runs, 1, { runs: 2, samples: 0, readings: 0 }),
    blockers: expect.arrayContaining(['recordChanged']) })
  expect(await preview(samples.ref)).toEqual({ ...impact(samples, 1, { runs: 0, samples: 2, readings: 0 }),
    blockers: expect.arrayContaining(['sampleChanged']) })
})

test('a later sample use and an independent measurement protect the referenced originals', async () => {
  const samples = await submit(batch('sample'))
  const input = batch('run')
  const sample = { sampleId: samples.receipt.rows[0]!.targetId, version: 1 }
  input.request.rows[1]!.changes = { body: '合成样品使用记录', sample }
  const runs = await submit(input)
  expect(await preview(samples.ref)).toEqual({ ...impact(samples, 1, { runs: 0, samples: 2, readings: 0 }),
    blockers: ['referenced'] })
  // The link created with this run is part of its own submission.
  const expected = impact(runs, 1, { runs: 2, samples: 0, readings: 0 })
  expect(await preview(runs.ref)).toEqual(expected)
  const record = await runRecord(runs.receipt.rows[0]!.targetId)
  await write('/api/v1/measurements', {
    record, label: '后续独立测量', assets: [], readings: [{ label: '合成读数', status: 'not_detected' }],
  })
  expect(await preview(runs.ref)).toEqual({ ...expected, blockers: ['referenced'] })
})
