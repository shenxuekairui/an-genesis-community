import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { create } from '../../server/src/records/store.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
type Account = typeof fixture.alpha
const token = (account: Account) => account.cookie.split('=')[1]!
const rollback = new Error('end synthetic author probe')
const insertAuthor = 'INSERT INTO space_authors(space_id,id) VALUES ($1,$2)'

beforeAll(async () => {
  fixture = await sourceFixture()
  const { app, origin, alpha } = fixture
  async function post(path: string, payload: object) {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/' + path, payload,
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
    })
    expect(res.statusCode, path).toBe(201)
    return res
  }
  const { sourceId, version } = (await post('sources', { kind: 'text', text: '迁移前的合成原件' })).json<SourceReceipt>()
  const note = (await post('records', {
    kind: 'note', body: '合成手记', sourceRefs: [{ sourceId, version }],
  })).json<RecordReceipt>()
  await post('workflows', { question: '保留原作者和固定引用？', steps: [{
    id: randomUUID(), order: 1, state: 'done', action: '合成复核',
    recordRefs: [{ recordId: note.recordId, version: note.version }],
  }] })
})
afterAll(async () => { await fixture?.close() })

async function ownAuthor(account: Account) {
  return authorized(fixture.pool, token(account), 'web', async (db, actor) => {
    await enterBusiness(db)
    const { rows } = await db.query('SELECT space_id,id,account_id FROM space_authors')
    expect(rows).toEqual([{ space_id: account.spaceId, id: actor.id, account_id: actor.id }])
    return actor.id
  })
}

// Roll back even if a forbidden command unexpectedly succeeds. Force every
// deferred constraint before signaling success to the caller.
function probe(work: (db: PoolClient) => Promise<unknown>) {
  return authorized(fixture.pool, token(fixture.alpha), 'web', async db => {
    await work(db)
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    throw rollback
  })
}

test('new login authors are created automatically and both roles have only their scoped privileges', async () => {
  const { alpha, beta } = fixture
  const accountId = await ownAuthor(alpha)
  expect(await ownAuthor(beta)).not.toBe(accountId)
  const denied = { code: '42501' }
  await expect(probe(db => db.query(insertAuthor, [beta.spaceId, randomUUID()]))).rejects.toMatchObject(denied)
  await expect(probe(db => db.query(
    'INSERT INTO space_authors(space_id,id,account_id) VALUES ($1,$2,NULL)', [alpha.spaceId, randomUUID()],
  ))).rejects.toMatchObject(denied)
  await expect(probe(db => db.query('SELECT * FROM space_authors'))).rejects.toMatchObject(denied)
  await expect(probe(async db => {
    await enterBusiness(db)
    await db.query(insertAuthor, [alpha.spaceId, randomUUID()])
  })).rejects.toMatchObject(denied)
  for (const business of [false, true]) {
    for (const sql of ['UPDATE space_authors SET account_id=NULL', 'DELETE FROM space_authors']) {
      await expect(probe(async db => {
        if (business) await enterBusiness(db)
        await db.query(sql)
      })).rejects.toMatchObject(denied)
    }
  }
})

const references = {
  async source_versions(db: PoolClient, author: string) {
    const source = randomUUID()
    await db.query('INSERT INTO sources(space_id,id,version) VALUES (current_space(),$1,1)', [source])
    await db.query(`INSERT INTO source_versions(space_id,source_id,version,author_id,source)
      VALUES (current_space(),$1,1,$2,$3)`, [source, author, { kind: 'text', text: '历史原件' }])
  },
  async revisions(db: PoolClient, author: string) {
    await create({ db, actor: { id: author, spaceId: fixture.alpha.spaceId },
      storage: fixture.storage, operation: randomUUID() }, { kind: 'note', body: '历史手记' })
  },
  async workflow_versions(db: PoolClient, author: string) {
    const row = { workflowId: randomUUID(), code: 'WF-909', version: 1, title: '合成流程',
      question: '核对历史归属？', steps: [], gaps: [], todos: [] }
    await db.query(`INSERT INTO workflow_versions(space_id,workflow_id,version,code,author_id,operation_id,snapshot)
      VALUES (current_space(),$1,1,$2,$3,$4,$5)`, [row.workflowId, row.code, author, randomUUID(), row])
  },
}

test('history-only attribution is valid for all three histories and never creates a login', async () => {
  const author = randomUUID()
  const { alpha } = fixture
  await expect(probe(async db => {
    await db.query(insertAuthor, [alpha.spaceId, author])
    expect((await db.query('SELECT id FROM users WHERE id=$1', [author])).rows).toEqual([])
    await enterBusiness(db)
    expect((await db.query('SELECT account_id FROM space_authors WHERE id=$1', [author])).rows)
      .toEqual([{ account_id: null }])
    for (const insert of Object.values(references)) await insert(db, author)
  })).rejects.toBe(rollback)
  await ownAuthor(alpha)
})

test('a foreign login author cannot be used as a local historical author', async () => {
  const foreign = await ownAuthor(fixture.beta)
  for (const [table, insert] of Object.entries(references)) {
    await expect(probe(async db => {
      await enterBusiness(db)
      await insert(db, foreign)
    })).rejects.toMatchObject({ code: '23503', table, ...(table === 'revisions' && { constraint: 'local_author' }) })
  }
})

test('009 down to 008 and replay preserve all original rows, authors and evidence positions', async () => {
  const { alpha, beta } = fixture
  const alice = await ownAuthor(alpha)
  const bob = await ownAuthor(beta)
  const inventory = () => authorized(fixture.pool, token(alpha), 'web', async db => {
    await enterBusiness(db)
    return (await db.query(`SELECT
      (SELECT jsonb_agg(s) FROM source_versions s) AS sources,
      (SELECT jsonb_agg(r) FROM records r) AS records,
      (SELECT jsonb_agg(v) FROM revisions v) AS revisions,
      (SELECT jsonb_agg(e) FROM record_sources e) AS evidence,
      (SELECT jsonb_agg(w) FROM workflow_versions w) AS workflows,
      (SELECT jsonb_agg(p) FROM workflow_pins p) AS pins`)).rows[0]
  })
  const before = await inventory()
  for (const key of ['sources', 'records', 'revisions', 'evidence', 'workflows', 'pins']) {
    expect(before[key]).toHaveLength(1)
  }
  for (const key of ['sources', 'revisions', 'workflows']) expect(before[key][0].author_id).toBe(alice)
  // 016 only permits rollback when every revision has a NULL group.
  // Require its absence on 008 and its exact restoration on upgrade.
  const expected008 = structuredClone(before)
  expect(expected008.revisions[0].field_bindings).toBeNull()
  delete expected008.revisions[0].field_bindings
  const local = cluster('test')
  try {
    await migrate(local, 8)
    expect((await fixture.owner.query("SELECT to_regclass('public.space_authors') AS authors")).rows)
      .toEqual([{ authors: null }])
    expect(await inventory()).toEqual(expected008)
  } finally {
    await migrate(local)
  }
  expect(await ownAuthor(alpha)).toBe(alice)
  expect(await ownAuthor(beta)).toBe(bob)
  expect(await inventory()).toEqual(before)
})
