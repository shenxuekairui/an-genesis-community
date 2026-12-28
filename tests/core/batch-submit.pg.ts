import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { isBatchPreview, isBatchReceipt, type BatchPreview } from '../../contracts/batches.ts'
import type { NewBatchWrite } from '../../server/src/batches/apply.ts'
import { readBackupBatches, type saveBatchGroup } from '../../server/src/batches/ledger.ts'
import { batch, business, clearLedger, type Actor, type Fixture } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const endpoint = '/api/v1/batches'
type Receipt = Awaited<ReturnType<typeof saveBatchGroup>>
let f: Fixture

beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => {
  if (!f) return
  try {
    // The consumption event also references its input state.
    await f.owner.query('DELETE FROM sample_parents WHERE space_id=$1', [f.alpha.spaceId])
    await clearLedger(f)
  } finally { await f.close() }
})

async function post(payload: object, status: number | number[], options: {
  actor?: Actor | null, key?: string | null, url?: string, code?: string
} = {}) {
  const { actor = f.alpha, key = randomUUID(), url = endpoint, code } = options
  const reply = await f.app.inject({
    method: 'POST', url, payload,
    headers: { origin: f.origin, ...(actor && { cookie: actor.cookie, 'x-csrf-token': actor.csrf }),
      ...(key && { 'idempotency-key': key }) },
  })
  if (Array.isArray(status)) expect(status).toContain(reply.statusCode)
  else expect(reply.statusCode).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (code) expect(reply.json()).toMatchObject({ error: { code } })
  return reply
}

async function inventory(actor = f.alpha) {
  const result = await f.owner.query<{
    groups: number, members: number, receipts: number, records: number, revisions: number,
    runs: number, uses: number, events: number, states: number, readings: number
  }>(`SELECT
    (SELECT count(*)::int FROM batch_groups WHERE space_id=$1) AS groups,
    (SELECT count(*)::int FROM batch_rows WHERE space_id=$1) AS members,
    (SELECT count(*)::int FROM operations WHERE space_id=$1) AS receipts,
    (SELECT count(*)::int FROM records WHERE space_id=$1) AS records,
    (SELECT count(*)::int FROM revisions WHERE space_id=$1) AS revisions,
    (SELECT count(*)::int FROM runs WHERE space_id=$1) AS runs,
    (SELECT count(*)::int FROM run_samples WHERE space_id=$1) AS uses,
    (SELECT count(*)::int FROM sample_events WHERE space_id=$1) AS events,
    (SELECT count(*)::int FROM sample_states WHERE space_id=$1) AS states,
    (SELECT count(*)::int FROM measurements WHERE space_id=$1) AS readings`, [actor.spaceId])
  return result.rows[0]!
}

async function preview(input: NewBatchWrite) {
  const reply = await post(input.request, 200, { key: null, url: endpoint + '/preview' })
  return reply.json<BatchPreview>()
}

test.each([
  { kind: 'run', addedRuns: 2, addedSamples: 0, addedReadings: 0 },
  { kind: 'sample', addedRuns: 0, addedSamples: 1, addedReadings: 0 },
  { kind: 'reading', addedRuns: 1, addedSamples: 0, addedReadings: 2 },
] as const)('HTTP $kind commits the preview once and returns only selected targets', async ({ kind, ...counts }) => {
  const input = batch(kind), key = randomUUID()
  if (kind === 'sample') input.request.selectedRowIds.shift()
  const { batchId, selectedRowIds } = input.request
  const before = await inventory()
  expect(await preview(input)).toMatchObject({ batchId, canCommit: true, counts })
  expect(await inventory()).toEqual(before)
  const saved = (await post(input, 201, { key })).json<Receipt>()
  expect(saved).toEqual({ batchId, rowKind: kind, counts,
    rows: selectedRowIds.map(rowId => ({ rowId, targetId: expect.any(String) })) })
  expect(new Set(saved.rows.map(row => row.targetId)).size).toBe(selectedRowIds.length)
  const stored = await f.owner.query(`SELECT r.row_id AS "rowId",
    coalesce(r.run_id,r.sample_id,r.measurement_id) AS "targetId"
    FROM batch_rows r JOIN batch_groups g USING(space_id,batch_id,ordinal)
    WHERE r.space_id=$1 AND r.batch_id=$2 AND g.operation_id=$3 ORDER BY r.position`,
  [f.alpha.spaceId, batchId, key])
  expect(stored.rows).toEqual(saved.rows)
  const after = await inventory()
  const { addedRuns, addedSamples, addedReadings } = counts
  expect(after).toEqual({
    groups: before.groups + 1, members: before.members + selectedRowIds.length,
    receipts: before.receipts + 1 + addedRuns + addedSamples + addedReadings,
    records: before.records + addedRuns, revisions: before.revisions + addedRuns,
    runs: before.runs + addedRuns, uses: before.uses,
    events: before.events + addedSamples, states: before.states + addedSamples,
    readings: before.readings + addedReadings,
  })
  expect((await post(input, 201, { key })).json()).toEqual(saved)
  const changed = batch(kind)
  changed.request.batchId = batchId
  await post(changed, 409, { key, code: 'OPERATION_REUSED' })
  await post(input, 409, { code: 'STALE_PREVIEW' })
  expect(await inventory()).toEqual(after)
})

test('HTTP requires a session, CSRF, write key and exact execution consent before creating any row', async () => {
  const input = batch('run'), before = await inventory()
  await post(input, 401, { actor: null, code: 'SESSION_EXPIRED' })
  await post(input, 403, { actor: { ...f.alpha, csrf: f.beta.csrf }, code: 'FORBIDDEN' })
  await post(input, 400, { key: null, code: 'INVALID_INPUT' })
  await post({ request: input.request }, 400, { code: 'INVALID_INPUT' })
  const [first] = input.request.selectedRowIds
  for (const confirmedRowIds of [[first!], [first!, first!], [first!, randomUUID()]]) {
    await post({ ...input, execution: { ...input.execution!, confirmedRowIds } }, 400, { code: 'INVALID_INPUT' })
  }
  expect(await inventory()).toEqual(before)
})

test('a foreign or consumed sample on the second reading leaves no run, measurement or batch receipt', async () => {
  const samples = (await post(batch('sample'), 201)).json<Receipt>()
  const sample = { sampleId: samples.rows[0]!.targetId, version: 1 }
  const input = batch('reading'), second = input.request.rows[1]!
  second.changes = { reading: { label: '合成读数', status: 'not_detected' }, sample }
  expect((await preview(input)).canCommit).toBe(true)
  const other = await inventory(f.beta)
  await post(input, 404, { actor: f.beta, code: 'NOT_FOUND' })
  expect(await inventory(f.beta)).toEqual(other)
  await post({ action: 'consume', base: sample, confirmed: true, reason: '合成消耗' }, 201,
    { url: '/api/v1/sample-events' })
  const before = await inventory()
  await post(input, 409, { code: 'STALE_PREVIEW' })
  expect(await inventory()).toEqual(before)
})

// The first submission identifies the complete source order without disclosing
// unselected values. Each later request independently confirms just its own rows.
function group(source: NewBatchWrite, indexes: number[], afterOperationId?: string): NewBatchWrite {
  const rows = indexes.map(i => structuredClone(source.request.rows[i]!))
  const selectedRowIds = rows.map(row => row.rowId)
  const request = {
    batchId: source.request.batchId, rowKind: source.request.rowKind, rows, selectedRowIds,
    ...(afterOperationId ? { afterOperationId } : { sourceRowIds: source.request.rows.map(row => row.rowId) }),
  }
  return source.execution
    ? { request, execution: { ...source.execution, confirmedRowIds: [...selectedRowIds] } }
    : { request }
}

async function stale(input: NewBatchWrite, actor = f.alpha) {
  const before = await inventory(actor)
  await post(input.request, 409, { actor, key: null, url: endpoint + '/preview', code: 'STALE_PREVIEW' })
  await post(input, 409, { actor, code: 'STALE_PREVIEW' })
  expect(await inventory(actor)).toEqual(before)
}

test.each(['run', 'sample', 'reading'] as const)('HTTP continues %s in the original batch with per-group receipts', async kind => {
  const source = batch(kind), firstKey = randomUUID(), secondKey = randomUUID()
  const first = group(source, [0])
  const initial = (await post(first, 201, { key: firstKey })).json<Receipt>()
  const second = group(source, [1], firstKey)
  const before = await inventory()
  const counts = {
    addedRuns: Number(kind === 'run'), addedSamples: Number(kind === 'sample'), addedReadings: Number(kind === 'reading'),
  }
  const planned = await preview(second)
  expect(isBatchPreview(planned, second.request)).toBe(true)
  expect(planned).toMatchObject({ canCommit: true, counts })
  if (second.execution) {
    await post({ request: second.request }, 400, { code: 'INVALID_INPUT' })
    await post({ ...second, execution: first.execution }, 400, { code: 'INVALID_INPUT' })
  }
  if (kind === 'reading') {
    for (const change of [{ body: '另一次运行' }, { state: 'running' }]) {
      await post({ ...second, execution: { ...second.execution, ...change } }, 409, { code: 'STALE_PREVIEW' })
    }
  }
  expect(await inventory()).toEqual(before)
  const saved = (await post(second, 201, { key: secondKey })).json<Receipt>()
  expect(isBatchReceipt(saved, second)).toBe(true)
  expect(saved).toEqual({ batchId: initial.batchId, rowKind: kind, counts,
    rows: [{ rowId: source.request.rows[1]!.rowId, targetId: expect.any(String) }] })
  expect(saved.rows[0]!.targetId).not.toBe(initial.rows[0]!.targetId)
  const after = await inventory()
  expect(after).toEqual({
    groups: before.groups + 1, members: before.members + 1, receipts: before.receipts + 2,
    records: before.records + counts.addedRuns, revisions: before.revisions + counts.addedRuns,
    runs: before.runs + counts.addedRuns, uses: before.uses,
    events: before.events + counts.addedSamples, states: before.states + counts.addedSamples,
    readings: before.readings + counts.addedReadings,
  })
  expect((await post(first, 201, { key: firstKey })).json()).toEqual(initial)
  expect((await post(second, 201, { key: secondKey })).json()).toEqual(saved)
  await post(second, 409, { key: firstKey, code: 'OPERATION_REUSED' })
  await stale(group(source, [0], secondKey))
  expect(await inventory()).toEqual(after)

  const history = await business(f, f.alpha, ({ db }) => readBackupBatches(db, new AbortController().signal))
  const original = history.find(entry => entry.batchId === initial.batchId)!
  expect(original.groups).toMatchObject([
    { operationId: firstKey, rowCount: 1, rows: initial.rows },
    { operationId: secondKey, rowCount: 1, rows: saved.rows },
  ])
  if (kind === 'reading') {
    const readings = await f.owner.query(`SELECT m.snapshot->'record' AS pin, m.snapshot->'readings' AS readings
      FROM batch_rows b JOIN measurements m USING(space_id,measurement_id)
      WHERE b.space_id=$1 AND b.batch_id=$2 ORDER BY b.ordinal,b.position`, [f.alpha.spaceId, initial.batchId])
    expect(original.readingRun).toMatchObject({ version: 1 })
    expect(readings.rows).toEqual(source.request.rows.map(({ changes }) => ({
      pin: original.readingRun, readings: ['reading' in changes && changes.reading],
    })))
  }
})

test('manifest syntax, account, row kind, membership and original relative order fence every continuation', async () => {
  const source = batch('sample'), firstKey = randomUUID()
  source.request.rows.push(...batch('sample').request.rows)
  const ids = source.request.rows.map(row => row.rowId)
  const first = group(source, [1])
  const before = await inventory()
  for (const fields of [
    { sourceRowIds: [...ids, ids[0]] }, { sourceRowIds: [...ids, 'not-an-id'] },
    { sourceRowIds: ids, afterOperationId: randomUUID() },
  ]) await post({ request: { ...first.request, ...fields } }, 400, { code: 'INVALID_INPUT' })
  expect(await inventory()).toEqual(before)
  await post(first, 201, { key: firstKey })
  const next = group(source, [0, 2], firstKey)
  await post({ request: { ...next.request, afterOperationId: 'not-an-id' } }, 400, { code: 'INVALID_INPUT' })
  await stale(next, f.beta)
  await stale(group(source, [0], randomUUID()))
  await stale(group(source, [2, 0], firstKey))
  await stale(group(source, [0, 1], firstKey))
  const extra = structuredClone(source)
  extra.request.rows[2]!.rowId = randomUUID()
  await stale(group(extra, [0, 2], firstKey))
  const otherKind = batch('run')
  otherKind.request.batchId = source.request.batchId
  otherKind.request.rows[0]!.rowId = ids[0]!
  await stale(group(otherKind, [0], firstKey))

  next.request.rows[0]!.changes = { label: '合成补正', state: '冷藏' }
  const key = randomUUID()
  const saved = (await post(next, 201, { key })).json<Receipt>()
  expect(saved.rows.map(row => row.rowId)).toEqual([ids[0], ids[2]])
  const sample = await f.app.inject({ method: 'GET', url: '/api/v1/samples/' + saved.rows[0]!.targetId,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf } })
  expect(sample.statusCode).toBe(200)
  expect(sample.json()).toMatchObject({ label: '合成补正', state: '冷藏' })
  await stale(group(source, [3], firstKey))
  await post(group(source, [3], key), 201)
})

test('a sample consumed after continuation preview rolls back the entire group and leaves its predecessor usable', async () => {
  const samples = (await post(batch('sample'), 201)).json<Receipt>()
  const sample = { sampleId: samples.rows[0]!.targetId, version: 1 }
  const source = batch('run'), firstKey = randomUUID()
  source.request.rows.push({ rowId: randomUUID(), changes: { body: '关联样品', sample } })
  await post(group(source, [0]), 201, { key: firstKey })
  const next = group(source, [1, 2], firstKey)
  expect((await preview(next)).canCommit).toBe(true)
  await post({ action: 'consume', base: sample, confirmed: true, reason: '合成消耗' }, 201,
    { url: '/api/v1/sample-events' })
  const before = await inventory()
  await post(next, 409, { code: 'STALE_PREVIEW' })
  expect(await inventory()).toEqual(before)
  next.request.rows[1]!.changes = { body: '修正后改用另一份样品',
    sample: { sampleId: samples.rows[1]!.targetId, version: 1 } }
  await post(next, 201)
  expect(await inventory()).toMatchObject({ runs: before.runs + 2, uses: before.uses + 1, groups: before.groups + 1 })
})

test('concurrent continuations on disjoint rows cannot fork the same predecessor', async () => {
  const source = batch('sample'), firstKey = randomUUID()
  source.request.rows.push({ rowId: randomUUID(), changes: { label: '合成竞争行', state: '初始' } })
  await post(group(source, [0]), 201, { key: firstKey })
  const before = await inventory()
  const attempts = [1, 2].map(index => ({ index, key: randomUUID(), input: group(source, [index], firstKey) }))
  const replies = await Promise.all(attempts.map(({ input, key }) => post(input, [201, 409], { key })))
  expect(replies.map(reply => reply.statusCode).sort()).toEqual([201, 409])
  const won = replies.findIndex(reply => reply.statusCode === 201)
  const winner = attempts[won]!, loser = attempts[1 - won]!
  expect(replies[1 - won]!.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
  expect(await inventory()).toMatchObject({ groups: before.groups + 1, events: before.events + 1,
    members: before.members + 1, receipts: before.receipts + 2 })
  expect((await post(winner.input, 201, { key: winner.key })).json()).toEqual(replies[won]!.json())
  const repaired = group(source, [loser.index], winner.key)
  await post(repaired, 201)
  expect(await inventory()).toMatchObject({ groups: before.groups + 2, events: before.events + 2,
    members: before.members + 2, receipts: before.receipts + 4 })
})
