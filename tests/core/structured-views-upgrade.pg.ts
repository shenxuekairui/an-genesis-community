import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { saveView } from '../../server/src/features/search/views.ts'
import { business } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

test('025 allows an empty downgrade but keeps all revisions of removed views private and intact', async () => {
  const local = cluster('test')
  const fixture = await sourceFixture()
  const { alpha, beta, owner } = fixture
  const count = (actor: typeof alpha) => business(fixture, actor, async ({ db }) =>
    (await db.query('SELECT version FROM structured_views ORDER BY version')).rows.map(row => row.version))
  try {
    await migrate(local, 24)
    expect((await owner.query("SELECT to_regclass('structured_views') AS views")).rows[0].views).toBeNull()
    await migrate(local)
    const initial = await business(fixture, alpha, ({ db }) => saveView(db, randomUUID(), {
      action: 'create', settings: { label: '合成筛选', criteria: { keyword: '合成' }, mode: 'confirmed',
        pinned: true, presentation: 'cards', columns: null, showCommon: false },
    }))
    await business(fixture, alpha, ({ db }) => saveView(db, randomUUID(), {
      action: 'remove', id: initial.id, baseVersion: initial.version,
    }))
    expect(await count(beta)).toEqual([])
    expect(await count(alpha)).toEqual([1, 2])
    await expect(migrate(local, 24)).rejects.toThrow('Cannot roll back nonempty structured view history')
    expect(await count(alpha)).toEqual([1, 2])
  } finally {
    try {
      await migrate(local)
      await owner.query('DELETE FROM structured_views WHERE space_id=$1', [alpha.spaceId])
    } finally { await fixture.close() }
  }
})
