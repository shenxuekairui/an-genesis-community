import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { CatalogPort, Folder, FolderCommand } from '../../contracts/catalog.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { localPool } from '../../infra/local/database.ts'
import { inSpace } from '../../server/src/platform/database.ts'
import { catalog } from '../../server/src/records/catalog.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Account = Fixture['alpha']
let fixture: Fixture
let pool: Pool
let one: string, two: string, three: string, other: string

async function note(account: Account, body: string) {
  const response = await fixture.app.inject({
    method: 'POST', url: '/api/v1/records',
    headers: {
      origin: fixture.origin, cookie: account.cookie, 'x-csrf-token': account.csrf, 'idempotency-key': randomUUID(),
    },
    payload: { kind: 'note', body },
  })
  expect(response.statusCode).toBe(201)
  return response.json<RecordReceipt>().recordId
}

beforeAll(async () => {
  fixture = await sourceFixture()
  pool = await localPool('test', 2)
  one = await note(fixture.alpha, '甲一')
  two = await note(fixture.alpha, '甲二')
  three = await note(fixture.alpha, '甲三')
  other = await note(fixture.beta, '乙的独立记录')
})
afterAll(async () => {
  await pool?.end()
  await fixture?.close()
})

function run<T>(account: Account, action: (port: CatalogPort) => Promise<T>) {
  return inSpace(pool, account.spaceId, db => action(catalog(db, account.spaceId)))
}

function mutate(input: FolderCommand, actor = fixture.alpha) {
  return run(actor, port => port.mutate(input))
}

function create(kind: Folder['kind']) {
  return mutate({ action: 'create', kind, label: '目录 ' + randomUUID() })
}

const notFound = { status: 404, message: 'NOT_FOUND' }
const invalid = { status: 400, message: 'INVALID_INPUT' }
const stale = { status: 409, message: 'STALE_PREVIEW' }

test('cursor remains bound to its original space, folder and boundary', async () => {
  const { alpha, beta } = fixture
  const first = await run(alpha, port => port.list({ limit: 2 }))
  const after = first.nextCursor!
  expect(first.items).toHaveLength(2)
  expect(after).toBeTruthy()
  const last = await run(alpha, port => port.list({ after, limit: 2 }))
  expect(last.nextCursor).toBeNull()
  expect([...first.items, ...last.items].map(item => item.recordId)).toEqual([one, two, three].sort())
  await expect(run(beta, port => port.list({ after }))).rejects.toMatchObject(invalid)
  const forged = after.slice(0, -1) + (after.endsWith('x') ? 'y' : 'x')
  await expect(run(alpha, port => port.list({ after: forged }))).rejects.toMatchObject(invalid)
  const { id } = await create('project')
  await mutate({ action: 'link', id, baseVersion: 1, recordIds: [one, two] })
  await expect(run(alpha, port => port.list({ folderId: id, after }))).rejects.toMatchObject(invalid)
  const page = await run(alpha, port => port.list({ folderId: id, limit: 1 }))
  expect(page.nextCursor).toBeTruthy()
  await expect(run(alpha, port => port.list({ after: page.nextCursor! }))).rejects.toMatchObject(invalid)
  const tail = await run(alpha, port => port.list({ folderId: id, after: page.nextCursor! }))
  expect([...page.items, ...tail.items].map(item => item.body).sort()).toEqual(['甲一', '甲二'].sort())
  expect(tail.nextCursor).toBeNull()
})

test('foreign folders and records are invisible, including in mixed batches', async () => {
  const { alpha, beta } = fixture
  const folder = await create('tag')
  const command = { action: 'link' as const, id: folder.id, baseVersion: 1 }
  await expect(mutate({ ...command, recordIds: [one, other] })).rejects.toMatchObject(notFound)
  await expect(mutate({ ...command, recordIds: [other] }, beta)).rejects.toMatchObject(notFound)
  await expect(run(beta, port => port.list({ folderId: folder.id }))).rejects.toMatchObject(notFound)
  expect(await run(beta, port => port.folders())).toEqual([])
  const onlyBeta = await run(beta, port => port.list({}))
  expect(onlyBeta.items.map(item => item.recordId)).toEqual([other])
  expect(await run(alpha, port => port.folders())).toContainEqual(folder)
})

test('unlink and confirmed removal preserve records and membership in other folders', async () => {
  const { alpha } = fixture
  const { id } = await create('folder')
  const second = await create('series')
  const linked = await mutate({ action: 'link', id, baseVersion: 1, recordIds: [one, two, three] })
  expect(linked.recordIds).toEqual([one, two, three].sort())
  await mutate({ action: 'link', id: second.id, baseVersion: 1, recordIds: [one, two] })
  const reduced = await mutate({ action: 'unlink', id, baseVersion: 2, recordIds: [three] })
  expect(reduced).toMatchObject({ version: 3, recordIds: [one, two].sort() })
  const remove = { action: 'remove' as const, id, baseVersion: 3 }
  for (const recordIds of [[one], [one, three], [one, two, three]]) {
    await expect(mutate({ ...remove, recordIds })).rejects.toMatchObject(stale)
  }
  expect(await run(alpha, port => port.folders())).toContainEqual(reduced)
  const removed = await mutate({ ...remove, recordIds: [two, one] })
  expect(removed).toMatchObject({ version: 4, removed: true, recordIds: [] })
  await expect(run(alpha, port => port.list({ folderId: id }))).rejects.toMatchObject(notFound)
  expect((await run(alpha, port => port.folders())).map(item => item.id)).not.toContain(id)
  const kept = await run(alpha, port => port.list({ folderId: second.id }))
  expect(kept.items.map(item => item.recordId)).toEqual([one, two].sort())
  expect((await run(alpha, port => port.list({}))).items.map(item => item.recordId)).toEqual([one, two, three].sort())
})

test('one concurrent writer wins a shared baseline, stale writes and duplicate links do not change membership', async () => {
  const { id } = await create('folder')
  const command = { action: 'link' as const, id, baseVersion: 1 }
  const results = await Promise.allSettled([one, two].map(item => mutate({ ...command, recordIds: [item] })))
  const current = (await run(fixture.alpha, port => port.folders())).find(folder => folder.id === id)!
  expect(current.version).toBe(2)
  expect(current.recordIds).toHaveLength(1)
  expect(results.filter(result => result.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: current }])
  expect(results.find(result => result.status === 'rejected')).toMatchObject({
    reason: { status: 409, message: 'VERSION_CONFLICT', details: { currentVersion: 2, current } },
  })
  await expect(mutate({ ...command, baseVersion: 2, recordIds: [...current.recordIds, three] })).rejects.toMatchObject(stale)
  expect(await run(fixture.alpha, port => port.folders())).toContainEqual(current)
})

test('invalid limits, labels and ambiguous record selections are rejected', async () => {
  for (const limit of [0, 1.5, 101]) {
    await expect(run(fixture.alpha, port => port.list({ limit }))).rejects.toMatchObject(invalid)
  }
  await expect(mutate({ action: 'create', kind: 'tag', label: '  ' })).rejects.toMatchObject(invalid)
  const folder = await create('tag')
  for (const recordIds of [[], [one, one]]) {
    await expect(mutate({ action: 'link', id: folder.id, baseVersion: 1, recordIds })).rejects.toMatchObject(invalid)
  }
  const removed = await mutate({ action: 'remove', id: folder.id, baseVersion: 1, recordIds: [] })
  expect(removed.removed).toBe(true)
})
