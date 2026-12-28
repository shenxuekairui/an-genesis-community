import { randomUUID } from 'node:crypto'
import type { NewBatchWrite } from '../../server/src/batches/apply.ts'
import { saveBatchGroup } from '../../server/src/batches/ledger.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { command, type Context } from '../../server/src/records/store.ts'
import type { sourceFixture } from './source-fixture.ts'

export type Fixture = Awaited<ReturnType<typeof sourceFixture>>
export type Actor = Fixture['alpha']
type Kind = NewBatchWrite['request']['rowKind']

export function batch(rowKind: Kind): NewBatchWrite {
  const rows = ['0.00', '1.20'].map((raw, i) => {
    const label = '合成组' + i
    const changes = rowKind === 'sample' ? { label, state: '初始' } : rowKind === 'run' ? { body: label } :
      { reading: { label, status: 'quantified', raw, unit: 'mV' } }
    return { rowId: randomUUID(), changes }
  })
  const selectedRowIds = rows.map(r => r.rowId)
  const request = { batchId: randomUUID(), rowKind, rows, selectedRowIds }
  if (rowKind === 'sample') return { request }
  return { request, execution: { state: 'ended', confirmedRowIds: [...selectedRowIds],
    ...(rowKind === 'reading' && { body: '合成共用运行' }) } }
}

export function business<T>(f: Fixture, actor: Actor, work: (ctx: Context) => Promise<T>, operation = randomUUID()) {
  return authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async (db, user) => {
    await enterBusiness(db)
    return work({ db, actor: user, storage: f.storage, operation })
  })
}

export function write(f: Fixture, actor: Actor, input: NewBatchWrite, key = randomUUID()) {
  return business(f, actor, async ctx => {
    const result = await command(ctx, 'POST /api/v1/batches', input, () => saveBatchGroup(ctx, input))
    return result as Awaited<ReturnType<typeof saveBatchGroup>>
  }, key)
}

// Both spaces belong exclusively to this sourceFixture. The deferred tail FK
// requires removing rows and groups together, even after a failed downgrade.
export async function clearLedger(f: Fixture) {
  await transaction(f.owner, async db => {
    if ((await db.query("SELECT to_regclass('batch_compensations') AS present")).rows[0].present) {
      const spaces = [f.alpha.spaceId, f.beta.spaceId]
      await db.query(`DELETE FROM operations o USING batch_compensations c
        WHERE (o.space_id,o.operation_id)=(c.space_id,c.operation_id)
          AND c.space_id IN ($1,$2) AND o.route='POST /api/v1/batches/undo'`, spaces)
      await db.query('DELETE FROM batch_compensations WHERE space_id IN ($1,$2)', spaces)
    }
    await db.query(`DELETE FROM operations o USING batch_groups g
      WHERE (o.space_id,o.operation_id)=(g.space_id,g.operation_id)
        AND g.space_id IN ($1,$2) AND o.route='POST /api/v1/batches'`, [f.alpha.spaceId, f.beta.spaceId])
    for (const table of ['batch_rows', 'batch_groups', 'measurements', 'run_samples', 'sample_states', 'sample_events']) {
      await db.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', [f.alpha.spaceId, f.beta.spaceId])
    }
  })
}
