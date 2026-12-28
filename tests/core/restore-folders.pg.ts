import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { catalog } from '../../server/src/records/catalog.ts'
import { readBackupFolders, remapFolders } from '../../server/src/recovery/restore-folders.ts'
import { planRestoreIds } from '../../server/src/recovery/restore-ids.ts'
import { sourceFixture } from './source-fixture.ts'

test('the private folder inventory includes removed folders but no foreign memberships', async () => {
  const fixture = await sourceFixture()
  try {
    const { app, origin, alpha, beta } = fixture
    async function create(who: typeof alpha) {
      const result = await app.inject({
        method: 'POST', url: '/api/v1/records',
        headers: { origin, cookie: who.cookie, 'x-csrf-token': who.csrf, 'idempotency-key': randomUUID() },
        payload: { kind: 'note', body: '合成归档', filing: 'archived' },
      })
      expect(result.statusCode).toBe(201)
      return result.json<{ recordId: string }>().recordId
    }
    const collect = (who: typeof alpha, recordId: string) =>
      authorized(fixture.pool, who.cookie.slice(who.cookie.indexOf('=') + 1), 'web', async (db, actor) => {
        await enterBusiness(db)
        const port = catalog(db, actor.spaceId)
        const project = await port.mutate({ action: 'create', kind: 'project', label: '两边同名' })
        const retired = await port.mutate({ action: 'create', kind: 'tag', label: '两边同名' })
        for (const { id } of [project, retired]) {
          await port.mutate({ action: 'link', baseVersion: 1, id, recordIds: [recordId] })
        }
        await port.mutate({ action: 'remove', id: retired.id, baseVersion: 2, recordIds: [recordId] })
        expect((await port.folders()).map(f => f.id)).toEqual([project.id])
        return { project, retired, inventory: await readBackupFolders(db) }
      })

    const foreign = await collect(beta, await create(beta))
    const record = await create(alpha)
    const { project, retired, inventory } = await collect(alpha, record)
    expect(inventory).toHaveLength(2)
    expect(inventory).toEqual(expect.arrayContaining([
      { ...project, version: 2, recordIds: [record] },
      { ...retired, version: 3, recordIds: [], removed: true },
    ]))
    const plan = planRestoreIds([
      { kind: 'folder', id: project.id }, { kind: 'folder', id: retired.id }, { kind: 'record', id: record },
    ])
    const mapped = remapFolders(plan, inventory)
    expect(mapped.find(f => f.kind === 'project')).toMatchObject({
      id: plan.remap('folder', project.id), recordIds: [plan.remap('record', record)],
    })
    expect(mapped.find(f => f.kind === 'tag')).toEqual({
      ...retired, id: plan.remap('folder', retired.id), version: 3, removed: true,
    })
    expect(() => remapFolders(plan, foreign.inventory)).toThrow('INVALID_RESTORE_FOLDERS')
  } finally {
    await fixture.close()
  }
})
