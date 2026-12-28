import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { expect, test } from 'vitest'
import { isSampleEvent, type SampleCommand, type SampleState } from '../../contracts/samples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { listSampleEvents, readSample, saveSampleEvent } from '../../server/src/lineage/store.ts'
import { command } from '../../server/src/records/store.ts'
import { verifyRestoreIndexes } from '../../server/src/recovery/restore-indexes.ts'
import { sourceFixture } from './source-fixture.ts'

const ref = ({ sampleId, version }: SampleState) => ({ sampleId, version })

test('sample history pins exact inputs across concurrent edits, replay, consumption and correction', async () => {
  const fixture = await sourceFixture()
  const { alpha, beta, pool, owner, storage } = fixture
  const token = (who: typeof alpha) => who.cookie.split('=')[1]!
  const inspect = <T>(who: typeof alpha, work: (db: PoolClient) => Promise<T>) =>
    authorized(pool, token(who), 'web', async db => {
      await enterBusiness(db)
      return work(db)
    })
  const write = (input: SampleCommand, operation = randomUUID(), who = alpha) =>
    authorized(pool, token(who), 'web', async (db, actor) => {
      await enterBusiness(db)
      const ctx = { db, actor, operation, storage }
      const result = await command(ctx, 'POST /api/v1/sample-events', input, () => saveSampleEvent(ctx, input))
      if (!isSampleEvent(result)) throw new Error('Invalid sample event receipt')
      return result
    })
  try {
    const value = { label: '合成样品', state: '初始位置' }
    const created = await write({ action: 'create', value })
    const first = created.outputs[0]!
    const base = ref(first)
    const child = { label: '同名分装', state: '独立保存' }
    const split: SampleCommand = { action: 'split', parent: base, children: [child, child] }
    const key = randomUUID()
    const [batch, retry] = await Promise.all([write(split, key), write(split, key)])
    expect(retry).toEqual(batch)
    const left = batch.outputs[0]!, right = batch.outputs[1]!
    expect(left.sampleId).not.toBe(right.sampleId)
    expect(await inspect(alpha, db => readSample(db, left.sampleId))).toEqual(left)
    expect(await inspect(alpha, db => readSample(db, right.sampleId))).toEqual(right)
    await expect(write({ ...split, children: [child] }, key)).rejects.toThrow('OPERATION_REUSED')

    const reason = '合成转移'
    const edits = await Promise.allSettled(['位置甲', '位置乙'].map(state =>
      write({ action: 'transfer', base, value: { ...value, state }, reason })))
    expect(edits.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { status: 409 } }])
    const winner = edits.find(r => r.status === 'fulfilled')
    if (!winner) throw new Error('Both edits were lost')
    const moved = winner.value.outputs[0]!
    expect(moved).toMatchObject({ sampleId: first.sampleId, version: 2, consumed: false })
    expect(await inspect(alpha, db => readSample(db, first.sampleId))).toEqual(moved)
    expect(await inspect(alpha, db => readSample(db, first.sampleId, 1))).toEqual(first)
    expect(await write(split, key)).toEqual(batch)
    await expect(write(split)).rejects.toMatchObject({ status: 409 })

    const parents = [ref(right), ref(left)]
    const merged = await write({ action: 'combine', parents, value: { label: '合批', state: '合成' } })
    expect(merged.outputs[0]).toMatchObject({ version: 1, consumed: false })
    expect(await inspect(alpha, db => db.query(`SELECT event_id AS event, sample_id AS id, version
      FROM sample_parents WHERE event_id=ANY($1::uuid[]) ORDER BY event_id=$2 DESC, position`,
    [[batch.eventId, merged.eventId], batch.eventId]).then(result => result.rows))).toEqual([
      { event: batch.eventId, id: first.sampleId, version: 1 },
      { event: merged.eventId, id: right.sampleId, version: 1 },
      { event: merged.eventId, id: left.sampleId, version: 1 },
    ])

    const consumed = await write({ action: 'consume', base: ref(moved), confirmed: true, reason: '合成消耗' })
    const used = consumed.outputs[0]!
    expect(used).toMatchObject({ sampleId: first.sampleId, version: 3, consumed: true })
    await expect(write({ ...split, parent: ref(used) })).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
    const correction = await write({ action: 'restore', base: ref(used), fromVersion: 1, reason: '更正误标' })
    expect(correction.outputs).toEqual([{ ...first, version: 4, eventId: correction.eventId }])
    expect(await inspect(alpha, db => readSample(db, first.sampleId, 3))).toEqual(used)

    await expect(inspect(beta, db => readSample(db, left.sampleId, 1))).rejects.toMatchObject({ status: 404 })
    await expect(write(split, key, beta)).rejects.toMatchObject({ status: 404 })
    await expect(write({ ...split, parent: ref(left) }, key, beta)).rejects.toMatchObject({ status: 404 })
    expect(await inspect(beta, listSampleEvents)).toEqual([])
    for (const table of ['sample_events', 'sample_states', 'sample_parents']) {
      expect((await inspect(beta, db => db.query('SELECT 1 FROM ' + table))).rowCount).toBe(0)
    }
    await expect(inspect(alpha, db => db.query(
      'UPDATE sample_events SET snapshot=$1 WHERE event_id=$2', [batch, created.eventId],
    ))).rejects.toMatchObject({ code: '42501' })
    // A one-output event cannot be used to fabricate another sample identity.
    await expect(inspect(alpha, db => db.query(`INSERT INTO sample_states
      (space_id,sample_id,version,event_id,position) VALUES(current_space(),$1,1,$2,2)`,
    [randomUUID(), created.eventId]))).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|42501)$/) })
    // Direct SQL cannot silently repoint an old split to an already consumed
    // or stale input, even if the new child itself has a valid shape.
    const forgedId = randomUUID()
    const forged = { ...batch, eventId: forgedId,
      outputs: batch.outputs.map(row => ({ ...row, eventId: forgedId, sampleId: randomUUID() })) }
    await expect(inspect(alpha, db => db.query(`INSERT INTO sample_events
      (space_id,ordinal,event_id,author_id,operation_id,snapshot)
      SELECT current_space(),7,$1,author_id,$2,$3 FROM sample_events WHERE event_id=$4`,
    [forgedId, randomUUID(), forged, created.eventId]))).rejects.toMatchObject({ code: '23514' })
    await expect(migrate(cluster('test'), 16)).rejects.toThrow('Cannot roll back nonempty sample history')
    expect(await inspect(alpha, listSampleEvents)).toEqual([
      created, batch, winner.value, merged, consumed, correction,
    ])
    expect((await inspect(alpha, db => db.query("SELECT 1 FROM operations WHERE route='POST /api/v1/sample-events'")))
      .rowCount).toBe(6)
    await inspect(alpha, db => verifyRestoreIndexes(db))
    // Synthetic owner simulates silent index damage after a successful write.
    const damaged = await owner.query('DELETE FROM sample_parents WHERE space_id=$1 AND event_id=$2 AND position=2',
      [alpha.spaceId, merged.eventId])
    expect(damaged.rowCount).toBe(1)
    await expect(inspect(alpha, db => verifyRestoreIndexes(db))).rejects.toThrow('INVALID_RESTORE_INDEXES')
    await owner.query(`INSERT INTO sample_parents(space_id,event_id,position,sample_id,version)
      VALUES($1,$2,2,$3,1)`, [alpha.spaceId, merged.eventId, left.sampleId])
    await inspect(alpha, db => verifyRestoreIndexes(db))
    // Losing both a trailing event and its index must not silently resurrect
    // a consumed sample while the native receipt still proves its existence.
    const last = await write({ action: 'consume', base: ref(left), reason, confirmed: true })
    for (const table of ['sample_states', 'sample_events']) {
      const loss = await owner.query('DELETE FROM ' + table + ' WHERE space_id=$1 AND event_id=$2',
        [alpha.spaceId, last.eventId])
      expect(loss.rowCount).toBe(1)
    }
    await expect(inspect(alpha, db => verifyRestoreIndexes(db))).rejects.toThrow('INVALID_RESTORE_INDEXES')
  } finally {
    try {
      for (const table of ['sample_parents', 'sample_states', 'sample_events']) {
        await owner.query('DELETE FROM ' + table + ' WHERE space_id=ANY($1::uuid[])', [[alpha.spaceId, beta.spaceId]])
      }
    } finally { await fixture.close() }
  }
})
