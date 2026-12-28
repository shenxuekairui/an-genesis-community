import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SampleEvent } from '../../contracts/samples.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { planSamples } from '../../server/src/lineage/samples.ts'
import { sourceFixture } from './source-fixture.ts'

test('SQL rejects missing reasons and an out-of-order batch deriving from an already consumed parent', async () => {
  const fixture = await sourceFixture()
  const { alpha, pool, owner } = fixture
  async function insert(...events: { ordinal: number, event: SampleEvent }[]) {
    return authorized(pool, alpha.cookie.split('=')[1]!, 'web', async (db, actor) => {
      await enterBusiness(db)
      await db.query(`INSERT INTO sample_events(space_id,ordinal,event_id,author_id,operation_id,snapshot)
        SELECT current_space(),(x->>'ordinal')::int,(x#>>'{event,eventId}')::uuid,$1,
          (x->>'op')::uuid,x->'event' FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(x,n)
        ORDER BY n`, [actor.id, JSON.stringify(events.map(item => ({ ...item, op: randomUUID() })))])
    })
  }
  try {
    const value = { label: '合成项', state: '初始' }
    const create = planSamples({ action: 'create', value }, new Map())
    const row = create.outputs[0]!
    const heads = new Map([[row.sampleId, row]])
    const parent = { sampleId: row.sampleId, version: 1 }
    const consume = planSamples({ action: 'consume', base: parent, reason: '合成测试', confirmed: true }, heads)
    const split = planSamples({ action: 'split', parent, children: [value] }, heads)
    await insert({ ordinal: 1, event: create })
    const failures = { code: '23514' }
    await expect(insert({ ordinal: 3, event: split }, { ordinal: 2, event: consume })).rejects.toMatchObject(failures)
    await expect(insert({ ordinal: 2, event: consume }, { ordinal: 3, event: split })).rejects.toMatchObject(failures)
    for (const reason of [undefined, '  ', 42, 'a'.repeat(4097)]) {
      const broken = { ...consume, command: { ...consume.command, reason } } as SampleEvent
      await expect(insert({ ordinal: 2, event: broken })).rejects.toMatchObject(failures)
    }
    await insert({ ordinal: 2, event: split }, { ordinal: 3, event: consume })
    const stored = await owner.query('SELECT snapshot FROM sample_events WHERE space_id=$1 ORDER BY ordinal', [alpha.spaceId])
    expect(stored.rows.map(r => r.snapshot)).toEqual([create, split, consume])
  } finally {
    try {
      for (const table of ['sample_parents', 'sample_states', 'sample_events']) {
        await owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
      }
    } finally { await fixture.close() }
  }
})
