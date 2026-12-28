import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { enterBusiness } from '../../server/src/identity/service.ts'
import { catalog } from '../../server/src/records/catalog.ts'
import { sourceFixture } from './source-fixture.ts'
import { catalogReads } from '../../web/src/platform/catalog-reads.ts'
import { catalogWrites } from '../../web/src/platform/catalog-requests.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

function bridge(who: typeof fixture.alpha) {
  const { app, origin } = fixture
  let interrupted = false
  async function send(path: string, options: {
    method: 'GET' | 'POST' | 'PATCH', operationId?: string, body?: unknown,
  }, status: number) {
    const reply = await app.inject({
      method: options.method, url: '/api/v1' + path,
      headers: { origin, cookie: who.cookie, 'x-csrf-token': who.csrf,
        ...(options.operationId ? { 'idempotency-key': options.operationId } : {}) },
      ...(options.body ? { payload: options.body as object } : {}),
    })
    expect(reply.statusCode, path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    if (interrupted) { interrupted = false; throw new Error('LOST_REPLY') }
    return reply.json()
  }
  const guard = () => {}
  return {
    ...catalogReads(send, guard), ...catalogWrites(send, guard), send,
    loseReply() { interrupted = true },
  }
}

test('browser ports preserve pinned evidence and one operation after a lost reply, edit and undo', async () => {
  const view = bridge(fixture.alpha)
  const { sourceId } = await view.send('/sources', {
    method: 'POST', operationId: randomUUID(), body: { kind: 'text', text: '第一段🧪原始记录' },
  }, 201)
  const note = { kind: 'note' as const, body: '合成整链复核', sourceRefs: [{ sourceId, version: 1 }] }
  view.loseReply()
  await expect(view.createRecord!(note)).rejects.toThrow('LOST_REPLY')
  const created = await view.createRecord!(note)
  const found = await view.search({ query: note.body, mode: 'literal', filters: {} })
  expect(found.items.map(hit => hit.id)).toEqual([created.recordId])
  const patched = await view.patchRecord!(created.recordId, { baseVersion: 1, changes: { body: '合成编辑' } })
  expect((await view.readRecord(created.recordId)).body).toBe('合成编辑')
  const revisions = await view.listRecordRevisions(created.recordId)
  expect(revisions.map(r => r.version)).toEqual([1, 2])
  const impact = await view.getUndoImpact(patched.revisionId)
  const undone = await view.undoRevision!(patched.revisionId, {
    baseVersion: impact.baseVersion, preview: impact.preview, reason: '撤销改动',
  })
  expect(undone.items).toHaveLength(1)
  expect(await view.readRecord(created.recordId)).toMatchObject({ ...note, version: 3 })
  await bridge(fixture.beta).send('/records/' + created.recordId, { method: 'GET' }, 404)
})

test('search and calendar isolate accounts, scope cursors to the login and validate filters', async () => {
  const alpha = bridge(fixture.alpha)
  const beta = bridge(fixture.beta)
  const date = '2026-12-23'
  const ids = []
  for (let i = 0; i < 3; i++) {
    const row = await alpha.createRecord!({ kind: 'note', body: '多页合成检索' + i,
      occurred: { localDate: date, precision: 'day' } })
    ids.push(row.recordId)
  }
  const filter = { query: '多页合成检索', mode: 'smart' as const, filters: {}, limit: 2 }
  const first = await alpha.search(filter)
  expect(first.nextCursor).toBeTruthy()
  const next = { ...filter, cursor: first.nextCursor! }
  const second = await alpha.search(next)
  const explicit = { ...filter, filters: { unfiledOnly: false } }
  expect((await alpha.search(explicit)).nextCursor).toBe(first.nextCursor)
  expect((await alpha.search({ ...explicit, cursor: first.nextCursor! })).items).toEqual(second.items)
  const kinds = ['note', 'source'] as const
  const sorted = await alpha.search({ ...filter, filters: { kinds: [...kinds] } })
  expect(sorted.nextCursor).toBeTruthy()
  const reversed = await alpha.search({ ...filter, filters: { kinds: [...kinds].reverse() }, cursor: sorted.nextCursor! })
  expect(reversed.items).toEqual(second.items)
  await expect(alpha.search({ ...next, filters: { unfiledOnly: true } })).rejects.toThrow('INVALID_INPUT')
  expect([...first.items, ...second.items].map(x => x.id).sort()).toEqual([...ids].sort())
  expect((await beta.search(filter)).items).toHaveLength(0)
  const request = { method: 'POST' as const, body: next }
  await beta.send('/search', request, 400)
  await alpha.send('/search', { ...request, body: { ...next, query: '其他' } }, 400)
  await alpha.send('/search', { ...request, body: { ...filter, filters: { spaceId: fixture.beta.spaceId } } }, 400)
  await bridge({ ...fixture.alpha, csrf: randomUUID() }).send('/search', request, 403)
  const login = await fixture.app.inject({ method: 'POST', url: '/api/v1/sessions',
    headers: { origin: fixture.origin }, payload: fixture.admin })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  const same = bridge({ ...fixture.alpha, cookie: cookie.name + '=' + cookie.value,
    csrf: String(login.headers['x-csrf-token']) })
  await same.send('/search', request, 400)
  const range = { from: date, to: date }
  expect((await alpha.getCalendar(range)).entriesByDate[date]?.map(row => row.recordId).sort()).toEqual([...ids].sort())
  expect((await beta.getCalendar(range)).entriesByDate[date] ?? []).toHaveLength(0)
  const page = await alpha.listRecords({ limit: 1 })
  expect(page.items).toHaveLength(1)
  expect(page.nextCursor).toBeTruthy()
  await beta.send('/catalog/records?limit=1&cursor=' + page.nextCursor, { method: 'GET' }, 400)
  await alpha.send('/catalog/records?limit=2&limit=3', { method: 'GET' }, 400)
})

test('a filename match cannot borrow another original’s locator or device', async () => {
  const alpha = bridge(fixture.alpha)
  async function external(locator: string, device?: string) {
    const source = await alpha.send('/sources', { method: 'POST', operationId: randomUUID(),
      body: { kind: 'external', locator, details: { filename: locator.split('/').at(-1), device } } }, 201)
    return { sourceId: source.sourceId, version: 1 }
  }
  const a = '/synthetic-A/alpha.raw'
  const b = '/synthetic-B/beta.csv'
  const first = await external(a)
  const second = await external(b, '合成设备乙')
  const body = '两份外链并列的合成观察'
  const { recordId } = await alpha.createRecord!({ kind: 'note', body, sourceRefs: [first, second] })
  async function find(query: string) {
    const result = await alpha.search({ query, filters: {}, mode: 'literal' })
    return result.items.find(item => item.id === recordId)
  }
  const primary = await find(body)
  expect(primary).toMatchObject({ externalLocator: a, filename: 'alpha.raw' })
  expect(primary).not.toHaveProperty('externalDevice')
  const matched = await find('beta.csv')
  // Filename matching retains the exact locator, while a device match
  // shows the filename saved in that same source's metadata.
  expect(matched).toMatchObject({ externalLocator: b, externalDevice: '合成设备乙', filename: b })
  expect(await find('合成设备乙')).toMatchObject({
    externalLocator: b, externalDevice: '合成设备乙', filename: 'beta.csv', matchKind: 'source_text',
  })
  expect(matched?.sourceRefs?.[0]).toEqual(second)
  expect((await alpha.readRecord(recordId)).sourceRefs).toEqual([first, second])
})

test('a stale source after linking rolls back the target and never advertises unpublished membership', async () => {
  const alpha = bridge(fixture.alpha)
  const { recordId } = await alpha.createRecord!({ kind: 'note', body: '目录移动回滚' })
  const left = await alpha.mutateFolder({ action: 'create', kind: 'folder', label: '竞争来源' })
  const right = await alpha.mutateFolder({ action: 'create', kind: 'folder', label: '竞争目标' })
  await alpha.mutateFolder({ action: 'link', baseVersion: 1, id: left.id, recordIds: [recordId] })
  const body = { recordId, fromFolderId: left.id, toFolderId: right.id, fromBaseVersion: 2, toBaseVersion: 1 }
  const db = await fixture.pool.connect()
  let move: Promise<unknown> | undefined
  try {
    // Hold the destination until both preflight checks have read their original versions.
    await db.query('BEGIN')
    await db.query("SELECT set_config('eln.space_id',$1,true)", [fixture.alpha.spaceId])
    await enterBusiness(db)
    const lock = await db.query('SELECT pg_backend_pid() AS pid FROM folders WHERE id=$1 FOR UPDATE', [right.id])
    const pid = lock.rows[0].pid
    move = alpha.send('/folders/move', { method: 'POST', operationId: randomUUID(), body }, 409)
    await vi.waitFor(async () => {
      const blocked = await fixture.owner.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))`, [pid])
      expect(blocked.rowCount).toBeGreaterThan(0)
    }, { timeout: 3000 })
    await catalog(db, fixture.alpha.spaceId).mutate({
      action: 'unlink', id: left.id, baseVersion: 2, recordIds: [recordId],
    })
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK')
    await move?.catch(() => {})
    throw error
  } finally {
    db.release()
  }
  const result = await move
  const folders = await alpha.listFolders()
  expect(folders.find(f => f.id === right.id)).toEqual(right)
  expect(folders.find(f => f.id === left.id)).toMatchObject({ version: 3, recordIds: [] })
  expect(result).toMatchObject({ error: { code: 'VERSION_CONFLICT', details: {
    targetId: left.id, baseVersion: 2, currentVersion: 3, current: { id: left.id, version: 3, recordIds: [] },
  } } })
  expect(result).not.toHaveProperty('error.details.linkedTargetFolder')
  expect(JSON.stringify(result)).not.toContain(right.id)
})

test('an atomic folder move replays across a lost receipt, refuses stale versions and preserves tags', async () => {
  const alpha = bridge(fixture.alpha)
  const { recordId } = await alpha.createRecord!({ kind: 'note', body: '移动合成记录' })
  const left = await alpha.mutateFolder({ action: 'create', kind: 'folder', label: '移动前' })
  const right = await alpha.mutateFolder({ action: 'create', kind: 'folder', label: '移动后' })
  const tag = await alpha.mutateFolder({ action: 'create', kind: 'tag', label: '保留' })
  for (const { id } of [left, tag]) await alpha.mutateFolder({ action: 'link', baseVersion: 1, id, recordIds: [recordId] })
  const move = { recordId, fromFolderId: left.id, toFolderId: right.id, fromBaseVersion: 2, toBaseVersion: 1 }
  const options = { method: 'POST' as const, operationId: randomUUID(), body: move }
  await bridge(fixture.beta).send('/folders/move', options, 404)
  alpha.loseReply()
  await expect(alpha.moveRecordBetweenFolders!(move)).rejects.toThrow('LOST_REPLY')
  const result = await alpha.moveRecordBetweenFolders!(move)
  expect(result.fromFolder.recordIds).toEqual([])
  expect(result.toFolder.recordIds).toEqual([recordId])
  expect((await alpha.send('/folders/move', options, 409)).error.code).toBe('VERSION_CONFLICT')
  expect((await alpha.listFolders()).find(f => f.id === tag.id)?.recordIds).toEqual([recordId])
})
