import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashHolds } from '../../contracts/trash-holds.ts'
import type { TrashPreview } from '../../contracts/trash-preview.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import type { NewBatchWrite } from '../../server/src/batches/apply.ts'
import { readBackupBatches } from '../../server/src/batches/ledger.ts'
import { enterBusiness } from '../../server/src/identity/service.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { command, create } from '../../server/src/records/store.ts'
import { sourceFixture } from './source-fixture.ts'
import { batch, business, clearLedger, write, type Actor, type Fixture } from './batch-fixture.ts'

test('024 preserves 023 records and receipts, refuses a lossy downgrade and replays on empty history', async () => {
  const local = cluster('test')
  const f = await sourceFixture()
  const { owner, alpha } = f
  const absent = async () => expect((await owner.query(
    "SELECT to_regclass('batch_groups') AS groups, to_regclass('batch_rows') AS rows",
  )).rows).toEqual([{ groups: null, rows: null }])
  const counts = async () => (await owner.query(`SELECT (SELECT count(*)::int FROM batch_groups) AS groups,
    (SELECT count(*)::int FROM batch_rows) AS rows`)).rows[0]
  const history = () => business(f, alpha, ({ db }) => readBackupBatches(db, new AbortController().signal))
  try {
    await migrate(local, 23)
    await absent()
    const key = randomUUID()
    const input = { kind: 'experiment', body: '升级前的合成运行', execution: 'ended', confirmExecution: true } as const
    const result = await business(f, alpha, ctx =>
      command(ctx, 'POST /api/v1/records', input, () => create(ctx, input)), key)
    const legacy = async () => (await owner.query(`SELECT r.id, v.snapshot, o.payload, o.result FROM runs r
      JOIN revisions v USING(space_id,record_id) JOIN operations o ON o.space_id=r.space_id AND o.operation_id=$2
      WHERE r.space_id=$1 ORDER BY r.id`, [alpha.spaceId, key])).rows
    const before = await legacy()
    expect(before).toMatchObject([{ id: expect.any(String), snapshot: { ...result, body: input.body }, payload: input, result }])
    await migrate(local, 24)
    expect(await counts()).toEqual({ groups: 0, rows: 0 })
    expect(await history()).toEqual([])
    expect(await legacy()).toEqual(before)
    const fresh = batch('sample'), operation = randomUUID()
    const saved = await write(f, alpha, fresh, operation)
    expect(await counts()).toEqual({ groups: 1, rows: 2 })
    const backup = await history()
    expect(backup).toMatchObject([{ batchId: fresh.request.batchId, rowKind: 'sample',
      groups: [{ operationId: operation, rowCount: 2, rows: saved.rows }] }])
    await expect(migrate(local, 23)).rejects.toThrow('Cannot roll back nonempty batch history')
    expect(await write(f, alpha, fresh, operation)).toEqual(saved)
    await expect(write(f, alpha, fresh)).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
    await expect(write(f, alpha, batch('sample'), operation)).rejects.toMatchObject({ status: 409, message: 'OPERATION_REUSED' })
    expect(await history()).toEqual(backup)
    expect(await counts()).toEqual({ groups: 1, rows: 2 })
    expect(await legacy()).toEqual(before)
    await clearLedger(f)
    await migrate(local, 23)
    await absent()
    expect(await legacy()).toEqual(before)
    await migrate(local)
    expect(await counts()).toEqual({ groups: 0, rows: 0 })
    expect(await history()).toEqual([])
    expect(await legacy()).toEqual(before)
  } finally {
    try { await migrate(local); await clearLedger(f) } finally { await f.close() }
  }
})

const groupFields = `space_id,batch_id,row_kind,ordinal,operation_id,row_count,
  reading_record_id,reading_revision_id,reading_run_id,reading_version`
const rowFields = `space_id,batch_id,ordinal,row_kind,group_size,position,row_id,
  child_operation_id,run_id,sample_id,measurement_id,use_event_id`

async function load(f: Fixture, actor: Actor, input: NewBatchWrite, operation: string) {
  const { rowKind, batchId } = input.request
  return business(f, actor, async ({ db }) => {
    // No space predicate. Both accounts use the very same batch, row and parent operation IDs.
    const groups = await db.query(`SELECT ${groupFields} FROM batch_groups WHERE batch_id=$1`, [batchId])
    const rows = await db.query(`SELECT ${rowFields} FROM batch_rows WHERE batch_id=$1 ORDER BY position`, [batchId])
    const base = { space_id: actor.spaceId, batch_id: batchId, ordinal: 1, row_kind: rowKind }
    expect(groups.rows).toMatchObject([{ ...base, operation_id: operation, row_count: 2 }])
    expect(rows.rows).toMatchObject(input.request.rows.map(({ rowId }, i) =>
      ({ ...base, group_size: 2, row_id: rowId, position: i + 1, child_operation_id: expect.any(String) })))
    const group = groups.rows[0]!
    const children = await db.query(`SELECT o.route, o.result FROM batch_rows b JOIN operations o
      ON (o.space_id,o.operation_id)=(b.space_id,b.child_operation_id)
      WHERE b.batch_id=$1 ORDER BY b.position`, [batchId])
    expect(children.rows).toMatchObject(rows.rows.map(row => {
      if (rowKind === 'sample') return { route: 'POST /api/v1/sample-events',
        result: { outputs: [{ sampleId: row.sample_id, version: 1 }] } }
      if (rowKind === 'run') return { route: 'POST /api/v1/records', result: { runId: row.run_id, version: 1 } }
      return { route: 'POST /api/v1/measurements', result: { measurementId: row.measurement_id,
        record: { recordId: group.reading_record_id, revisionId: group.reading_revision_id,
          runId: group.reading_run_id, version: group.reading_version } } }
    }))
    return { group, rows: rows.rows }
  })
}

type Entry = Awaited<ReturnType<typeof load>>
const accepted = new Error('synthetic rollback after constraint checks')

// Remove just one synthetic group in a private transaction. Reinsert its
// snapshot as eln_app with one change. Even an unexpectedly valid probe rolls back.
function probe(f: Fixture, entry: Entry, change: { group?: object, first?: object, omit?: number } = {}) {
  return transaction(f.owner, async db => {
    const params = [f.alpha.spaceId, entry.group.batch_id]
    await db.query('DELETE FROM batch_rows WHERE space_id=$1 AND batch_id=$2', params)
    await db.query('DELETE FROM batch_groups WHERE space_id=$1 AND batch_id=$2', params)
    await db.query("SELECT set_config('eln.space_id',$1,true)", [f.alpha.spaceId])
    await enterBusiness(db)
    await db.query(`INSERT INTO batch_groups (${groupFields}) SELECT ${groupFields}
      FROM jsonb_populate_record(NULL::batch_groups,$1::jsonb)`, [{ ...entry.group, ...change.group }])
    for (const row of entry.rows) {
      if (row.position === change.omit) continue
      await db.query(`INSERT INTO batch_rows (${rowFields}) SELECT ${rowFields}
        FROM jsonb_populate_record(NULL::batch_rows,$1::jsonb)`, [row.position === 1 ? { ...row, ...change.first } : row])
    }
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    throw accepted
  })
}

test('024 isolates identical IDs and enforces immutable, ordered groups and space-local domain references', async () => {
  const f = await sourceFixture()
  const { alpha, beta } = f
  async function pair(input: NewBatchWrite, samples?: [Entry, Entry]) {
    const key = randomUUID()
    async function create(actor: Actor, sample?: Entry) {
      const data = structuredClone(input)
      if (sample) data.request.rows[0]!.changes = {
        body: '合成用样运行', sample: { sampleId: sample.rows[0]!.sample_id, version: 1 },
      }
      return write(f, actor, data, key)
    }
    const a = await create(alpha, samples?.[0]), b = await create(beta, samples?.[1])
    const left = await load(f, alpha, input, key), right = await load(f, beta, input, key)
    const field = input.request.rowKind === 'reading' ? 'measurement_id' : input.request.rowKind + '_id'
    expect(left.rows.map(row => row[field])).toEqual(a.rows.map(row => row.targetId))
    expect(right.rows.map(row => row[field])).toEqual(b.rows.map(row => row.targetId))
    expect(left.rows[0]![field]).not.toBe(right.rows[0]![field])
    await expect(probe(f, left)).rejects.toBe(accepted)
    return [left, right] as [Entry, Entry]
  }
  try {
    const samples = await pair(batch('sample'))
    const [runs, otherRuns] = await pair(batch('run'), samples)
    const [readings, otherReadings] = await pair(batch('reading'))
    expect(runs.rows[0]!.use_event_id).toEqual(expect.any(String))
    expect(otherRuns.rows[0]!.use_event_id).toEqual(expect.any(String))
    const uses = await business(f, alpha, ({ db }) => db.query(`SELECT event_id,run_id,sample_id,sample_version,role
      FROM run_samples WHERE event_id=$1`, [runs.rows[0]!.use_event_id]))
    expect(uses.rows).toEqual([{ event_id: runs.rows[0]!.use_event_id, run_id: runs.rows[0]!.run_id,
      sample_id: samples[0].rows[0]!.sample_id, sample_version: 1, role: 'input' }])
    expect(readings.group.reading_version).toBe(1)
    for (const table of ['batch_groups', 'batch_rows']) {
      for (const statement of ['UPDATE ' + table + ' SET row_kind=row_kind', 'DELETE FROM ' + table]) {
        await expect(business(f, alpha, ({ db }) => db.query(statement + ' WHERE batch_id=$1', [runs.group.batch_id])))
          .rejects.toMatchObject({ code: '42501' })
      }
    }
    await expect(probe(f, runs, { group: { space_id: beta.spaceId } })).rejects.toMatchObject({ code: '42501' })
    await expect(probe(f, runs, { first: { space_id: beta.spaceId } })).rejects.toMatchObject({ code: '42501' })
    await expect(probe(f, runs, { group: { operation_id: runs.group.batch_id } }))
      .rejects.toMatchObject({ code: '23514', table: 'batch_groups' })
    await expect(probe(f, runs, { first: { row_id: runs.group.batch_id } }))
      .rejects.toMatchObject({ code: '23514', table: 'batch_rows' })
    await expect(probe(f, runs, { group: { operation_id: readings.group.operation_id } }))
      .rejects.toMatchObject({ code: '23505', table: 'batch_groups' })
    for (const first of [
      { row_id: runs.rows[1]!.row_id }, { child_operation_id: readings.rows[0]!.child_operation_id },
      { run_id: runs.rows[1]!.run_id },
    ]) await expect(probe(f, runs, { first })).rejects.toMatchObject({ code: '23505', table: 'batch_rows' })
    await expect(probe(f, runs, { omit: 2 })).rejects.toMatchObject({ code: '23503', constraint: 'batch_tail' })
    await expect(probe(f, runs, { omit: 1 })).rejects.toMatchObject({ code: '23503', table: 'batch_rows' })
    await expect(probe(f, runs, { first: { group_size: 3 } }))
      .rejects.toMatchObject({ code: '23503', table: 'batch_rows' })
    await expect(probe(f, runs, { group: { ordinal: 3 } })).rejects.toMatchObject({ code: '23503', table: 'batch_groups' })
    await expect(probe(f, readings, { group: { reading_version: 2 } }))
      .rejects.toMatchObject({ code: '23514', table: 'batch_groups' })
    for (const field of ['reading_record_id', 'reading_revision_id', 'reading_run_id']) {
      await expect(probe(f, readings, { group: { [field]: otherReadings.group[field] } }))
        .rejects.toMatchObject({ code: '23503', table: 'batch_groups' })
    }
    for (const [entry, first] of [
      [runs, { run_id: otherRuns.rows[0]!.run_id }],
      [runs, { use_event_id: otherRuns.rows[0]!.use_event_id }],
      [samples[0], { sample_id: samples[1].rows[0]!.sample_id }],
      [readings, { measurement_id: otherReadings.rows[0]!.measurement_id }],
      [readings, { measurement_id: runs.rows[0]!.run_id }],
    ] as const) await expect(probe(f, entry, { first })).rejects.toMatchObject({ code: '23503', table: 'batch_rows' })
    for (const first of [{ run_id: runs.rows[0]!.run_id }, { use_event_id: runs.rows[0]!.use_event_id }]) {
      await expect(probe(f, readings, { first })).rejects.toMatchObject({ code: '23514', table: 'batch_rows' })
    }
  } finally {
    try { await clearLedger(f) } finally { await f.close() }
  }
})

test('trash protects an ended batch run without samples and the shared reading run through restore', async () => {
  const f = await sourceFixture()
  const { alpha } = f
  const history = () => business(f, alpha, ({ db }) => readBackupBatches(db, new AbortController().signal))
  async function request(path: string, status: number, payload?: object) {
    const reply = await f.app.inject({
      method: payload ? 'POST' : 'GET', url: '/api/v1' + path,
      headers: {
        origin: f.origin, cookie: alpha.cookie,
        ...(payload && { 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() }),
      },
      ...(payload && { payload }),
    })
    expect(reply.statusCode, path).toBe(status)
    return reply
  }
  try {
    for (const kind of ['run', 'reading'] as const) {
      const input = batch(kind), key = randomUUID()
      const result = await write(f, alpha, input, key)
      const before = await history()
      const ledger = before.find(item => item.batchId === result.batchId)!
      const runId = kind === 'run' ? result.rows[0]!.targetId : ledger.readingRun!.runId
      const { rows } = await business(f, alpha, ({ db }) => db.query<{ id: string }>(
        "SELECT record_id AS id FROM runs WHERE id=$1 AND execution='ended'", [runId]))
      expect(rows).toHaveLength(1)
      const target = { kind: 'record', id: rows[0]!.id, version: 1 }
      const record = '/records/' + target.id
      const detail = (await request(record, 200)).json()
      const impact = (await request('/trash/preview', 200, target)).json<TrashPreview>()
      expect(impact.counts).toMatchObject({ activeRecords: 0, historicalRecords: kind === 'run' ? 0 : 1 })
      const { trashId } = (await request('/trash', 201, { preview: impact, confirm: true })).json<TrashEntry>()
      const path = '/trash/' + trashId
      await request(record, 404)
      const preview = (await request(path + '/holds', 200)).json<TrashHolds>()
      expect(preview).toMatchObject({ trashId, target, counts: impact.counts })
      expect([...preview.holds].sort()).toEqual(kind === 'run'
        ? ['SHARED_REVISION_GROUP'] : ['HISTORY', 'SHARED_REVISION_GROUP'])
      const purge = await request(path + '/purge', 409, { preview, confirmPermanent: true, acknowledgeCopies: true })
      expect(purge.json().error.code).toBe('STALE_PREVIEW')
      expect((await request(path + '/holds', 200)).json()).toEqual(preview)
      expect(await history()).toEqual(before)
      expect((await request(path + '/restore', 200, { confirm: true })).json()).toEqual({ trashId, target, restored: true })
      expect((await request(record, 200)).json()).toEqual(detail)
      expect(await write(f, alpha, input, key)).toEqual(result)
      expect(await history()).toEqual(before)
    }
  } finally {
    try {
      await f.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [alpha.spaceId])
      await clearLedger(f)
    } finally { await f.close() }
  }
})
