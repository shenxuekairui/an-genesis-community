import { expect, test } from 'vitest'
import type { PoolClient } from 'pg'
import type { NewBatchWrite } from '../../server/src/batches/apply.ts'
import { readBackupBatches } from '../../server/src/batches/ledger.ts'
import { saveUse } from '../../server/src/lineage/run-samples.ts'
import { command } from '../../server/src/records/store.ts'
import { batch, business, clearLedger, write } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Receipt = { operation_id: string, route: string, payload: unknown, result: unknown }
type Copies = {
  operations: Receipt[]
  revisions: { operation_id: string, snapshot: { runId?: string, sections: object, occurred: object, filing: string } }[]
  rows: { batch_id: string, position: number, child_operation_id: string, use_event_id: string | null }[]
}

// Only the SELECT sees the altered copies. The joins, RLS, original domain
// histories and the transaction are real. No write privileges are added.
function project(db: PoolClient, copy: Copies) {
  return new Proxy(db, {
    get(client, key) {
      if (key !== 'query') return Reflect.get(client, key)
      return (sql: string, values: unknown[] = []) => client.query(`WITH
        operations AS (SELECT * FROM jsonb_populate_recordset(NULL::operations, $${values.length + 1}::jsonb)),
        batch_rows AS (SELECT * FROM jsonb_populate_recordset(NULL::batch_rows, $${values.length + 2}::jsonb)),
        revisions AS (SELECT * FROM jsonb_populate_recordset(NULL::revisions, $${values.length + 3}::jsonb))
        ${sql}`, [...values, JSON.stringify(copy.operations), JSON.stringify(copy.rows), JSON.stringify(copy.revisions)])
    },
  })
}

test('backup compares original requests, child receipts and historical facts independently', async () => {
  const f = await sourceFixture()
  try {
    const samples = await write(f, f.alpha, batch('sample'))
    const sample = (i: number) => ({ sampleId: samples.rows[i]!.targetId, version: 1 })
    const first = batch('run')
    first.request.rows[0]!.changes = { body: '首行运行', sample: sample(0) }
    const runs = await write(f, f.alpha, first)
    const readings = await write(f, f.alpha, batch('reading'))
    const signal = new AbortController().signal
    const original = await business(f, f.alpha, ({ db }) => readBackupBatches(db, signal))
    const runRows = original.find(b => b.rowKind === 'run')!.groups[0]!.rows
    const other = await business(f, f.alpha, async ctx => {
      const { rows: [record] } = await ctx.db.query('SELECT result FROM operations WHERE operation_id=$1',
        [runRows[0]!.childOperationId])
      const data = { run: record.result, sample: sample(1), role: 'input' as const }
      await command(ctx, 'POST /api/v1/run-samples', data, () => saveUse(ctx, data))
      const { rows: [use] } = await ctx.db.query('SELECT event_id FROM run_samples WHERE operation_id=$1', [ctx.operation])
      return use.event_id as string
    })
    await business(f, f.alpha, async ({ db }) => {
      const clean: Copies = {
        operations: (await db.query('SELECT * FROM operations')).rows,
        revisions: (await db.query('SELECT * FROM revisions')).rows,
        rows: (await db.query('SELECT * FROM batch_rows')).rows,
      }
      const read = (copy: Copies) => readBackupBatches(project(db, copy), signal)
      expect(await read(clean)).toEqual(original)
      const parent = (c: Copies, id: string) => c.operations.find(r =>
        r.route === 'POST /api/v1/batches' && (r.payload as NewBatchWrite).request.batchId === id)!.payload as NewBatchWrite
      const child = (c: Copies, i: number) => c.operations.find(r => r.operation_id === runRows[i]!.childOperationId)!
      const row = (c: Copies) => c.rows.find(r => r.batch_id === runs.batchId && r.position === 1)!
      const revision = (c: Copies, id: string) => c.revisions.find(r => r.snapshot.runId === id)!.snapshot
      const shared = original.find(b => b.rowKind === 'reading')!.readingRun!.runId
      const cases: Record<string, (copy: Copies) => void> = {
        'unreported result': c => { revision(c, runRows[0]!.targetId).sections = { result: '未记录结果' } },
        'unreported occurrence': c => {
          revision(c, shared).occurred = { precision: 'day', localDate: '2026-12-21' }
        },
        'unreported filing': c => { revision(c, shared).filing = 'archived' },
        'sample columns': c => {
          const rows = parent(c, samples.batchId).request.rows
          rows[0]!.changes = rows[1]!.changes
        },
        'input sample': c => {
          parent(c, runs.batchId).request.rows[0]!.changes = { body: '首行运行', sample: sample(1) }
        },
        'raw reading': c => {
          const data = parent(c, readings.batchId).request.rows[0]!.changes
          if ('reading' in data) data.reading.raw = '7.30'
        },
        'execution state': c => { parent(c, readings.batchId).execution!.state = 'running' },
        'missing link': c => { row(c).use_event_id = null },
        'different valid input on the same revision': c => { row(c).use_event_id = other },
        'lost input receipt': c => {
          c.operations = c.operations.filter(r => (r.result as { eventId?: string }).eventId !== runRows[0]!.useEventId)
        },
        'lost anchor receipt': c => {
          const anchor = original.find(b => b.rowKind === 'reading')!.readingRun!
          c.operations = c.operations.filter(r => (r.result as { revisionId?: string }).revisionId !== anchor.revisionId)
        },
        'child payload': c => { child(c, 0).payload = child(c, 1).payload },
        'child result': c => { child(c, 0).result = child(c, 1).result },
        'parent and child agree but differ from saved body': c => {
          parent(c, runs.batchId).request.rows[0]!.changes = { body: '另一份正文', sample: sample(0) }
          Object.assign(child(c, 0).payload as object, { body: '另一份正文' })
        },
      }
      for (const [name, change] of Object.entries(cases)) {
        const copy = structuredClone(clean)
        change(copy)
        expect(copy, name).not.toEqual(clean)
        await expect.soft(read(copy), name).rejects.toThrow('INVALID_BATCH_LEDGER')
      }
      expect(await readBackupBatches(db, signal)).toEqual(original)
    })
  } finally {
    try { await clearLedger(f) } finally { await f.close() }
  }
})
