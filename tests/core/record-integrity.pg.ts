import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Session } from '../../contracts/core.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { localPool, migrate } from '../../infra/local/database.ts'
import { inSpace } from '../../server/src/platform/database.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
let restricted: Pool
let current: RecordDetail
let original: RecordReceipt
let author: string
let foreignAuthor: string

beforeAll(async () => {
  fixture = await sourceFixture()
  restricted = await localPool('test', 1)
  const { app, origin, alpha, beta } = fixture
  const headers = ({ cookie, csrf }: typeof alpha) =>
    ({ origin, cookie, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() })
  async function user(browser: typeof alpha) {
    const reply = await app.inject({ method: 'GET', url: '/api/v1/session', headers: headers(browser) })
    expect(reply.statusCode).toBe(200)
    return reply.json<Session>().userId
  }
  author = await user(alpha)
  foreignAuthor = await user(beta)
  expect(author).not.toBe(foreignAuthor)
  const created = await app.inject({
    method: 'POST', url: '/api/v1/records', headers: headers(alpha),
    payload: { kind: 'experiment', body: '合成实验', execution: 'running', confirmExecution: true },
  })
  expect(created.statusCode).toBe(201)
  original = created.json<RecordReceipt>()
  const url = '/api/v1/records/' + original.recordId
  const edited = await app.inject({
    method: 'PATCH', url, headers: headers(alpha), payload: {
      baseVersion: 1, changes: {
        event: { kind: 'observation', body: '合成观测', occurred: { precision: 'day', localDate: '2026-12-23' } },
      },
    },
  })
  expect(edited.statusCode).toBe(200)
  const detail = await app.inject({ method: 'GET', url, headers: headers(alpha) })
  expect(detail.statusCode).toBe(200)
  current = detail.json<RecordDetail>()
  expect(current.version).toBe(2)
  expect(current.events).toHaveLength(1)
})
afterAll(async () => {
  await restricted?.end()
  await fixture?.close()
})

// Force deferred checks while the transaction can still be rolled back, even on an unexpected success.
const rollback = new Error('end synthetic integrity probe')
function probe(work: (db: PoolClient) => Promise<unknown>) {
  return inSpace(restricted, fixture.alpha.spaceId, async db => {
    await work(db)
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    throw rollback
  })
}

function replaceSnapshot(snapshot: object) {
  return probe(db => db.query('UPDATE records SET snapshot=$1 WHERE id=$2', [snapshot, current.recordId]))
}

function appendRevision(userId: string, mutate: (snapshot: Record<string, unknown>) => void = () => {}, advance = true) {
  const revisionId = randomUUID()
  const version = current.version + 1
  const snapshot = { ...current, revisionId, version }
  mutate(snapshot)
  return probe(async db => {
    await db.query(`
    INSERT INTO revisions(space_id,id,record_id,version,operation_id,action,author_id,snapshot)
    VALUES (current_space(),$1,$2,$3,$4,'edit',$5,$6)`,
    [revisionId, current.recordId, version, randomUUID(), userId, snapshot])
    if (advance) await db.query('UPDATE records SET snapshot=$1, version=$2 WHERE id=$3', [snapshot, version, current.recordId])
  })
}

test.each(['recordId', 'revisionId', 'version'])('both tables reject missing or null snapshot %s', async field => {
  for (const remove of [true, false]) {
    function mutate(snapshot: Record<string, unknown>) {
      if (remove) delete snapshot[field]
      else snapshot[field] = null
    }
    const snapshot = { ...current }
    mutate(snapshot)
    await expect(replaceSnapshot(snapshot)).rejects.toMatchObject({
      code: field === 'revisionId' ? '23502' : '23514', table: 'records',
    })
    await expect(appendRevision(author, mutate)).rejects.toMatchObject({ code: '23514', table: 'revisions' })
  }
})

test('current revision must match the same record and version, not just an existing revision ID', async () => {
  await expect(replaceSnapshot({ ...current, revisionId: original.revisionId }))
    .rejects.toMatchObject({ code: '23503', constraint: 'current_revision' })
  await expect(replaceSnapshot({ ...current, version: String(current.version) }))
    .rejects.toMatchObject({ code: '23514', table: 'records' })
})

test('the same insert succeeds for the local author and fails for a different account', async () => {
  await expect(appendRevision(author)).rejects.toBe(rollback)
  await expect(appendRevision(author, undefined, false)).rejects.toMatchObject({ code: '23514', constraint: 'record_consistency' })
  await expect(appendRevision(foreignAuthor)).rejects.toMatchObject({ code: '23503', constraint: 'local_author' })
})

test('the application role cannot edit or remove even its own earlier revision', async () => {
  await expect(probe(db => db.query("UPDATE revisions SET reason='changed' WHERE id=$1", [original.revisionId])))
    .rejects.toMatchObject({ code: '42501' })
  await expect(probe(db => db.query('DELETE FROM revisions WHERE id=$1', [original.revisionId])))
    .rejects.toMatchObject({ code: '42501' })
})

test('unfiltered records, runs, events and revisions remain isolated on the same pooled connection', async () => {
  const inventory = (spaceId: string) => inSpace(restricted, spaceId, async db => {
    const result = await db.query(`
      SELECT current_user AS role, pg_backend_pid() AS pid,
        (SELECT count(*)::int FROM records) AS records, (SELECT count(*)::int FROM runs) AS runs,
        (SELECT count(*)::int FROM events) AS events, (SELECT count(*)::int FROM revisions) AS revisions`)
    return result.rows[0]
  })
  const alpha = await inventory(fixture.alpha.spaceId)
  expect(alpha).toMatchObject({ role: 'eln_app', records: 1, runs: 1, events: 1, revisions: 2 })
  expect(await inventory(fixture.beta.spaceId)).toEqual({
    role: 'eln_app', pid: alpha.pid, records: 0, runs: 0, events: 0, revisions: 0,
  })
  expect(await inventory(fixture.alpha.spaceId)).toEqual(alpha)
})

test('current content must be identical to its immutable revision', async () => {
  await expect(replaceSnapshot({ ...current, body: '未留修订的篡改' }))
    .rejects.toMatchObject({ code: '23514', constraint: 'record_consistency' })
})

test('an application writer cannot repoint the head to an earlier revision or change a run alone', async () => {
  await expect(probe(db => db.query(`UPDATE records r SET snapshot=v.snapshot,version=v.version
    FROM revisions v WHERE r.id=v.record_id AND v.id=$1`, [original.revisionId])))
    .rejects.toMatchObject({ code: '23514', constraint: 'record_consistency' })
  await expect(probe(db => db.query("UPDATE runs SET execution='ended' WHERE id=$1", [current.runId])))
    .rejects.toMatchObject({ code: '23514', constraint: 'record_consistency' })
})

test('006 refuses mismatched 005 data atomically and a verified repair allows a retry', async () => {
  const local = cluster('test')
  await migrate(local, 5)
  const write = (snapshot: RecordDetail) => inSpace(restricted, fixture.alpha.spaceId, db =>
    db.query('UPDATE records SET snapshot=$1 WHERE id=$2', [snapshot, current.recordId]))
  const damaged = { ...current, body: '合成不一致正文' }
  try {
    await write(damaged)
    await expect(migrate(local, 6)).rejects.toMatchObject({ code: '23514', constraint: 'record_consistency' })
    const state = await fixture.owner.query(`SELECT r.snapshot AS head,v.snapshot AS history,
      (SELECT max(version) FROM migrations) AS schema FROM records r JOIN revisions v
      ON (r.space_id,r.revision_id)=(v.space_id,v.id) WHERE r.id=$1`, [current.recordId])
    expect(state.rows).toEqual([{ head: damaged, history: current, schema: 5 }])
  } finally {
    await write(current)
    await migrate(local)
  }
  await expect(replaceSnapshot(damaged)).rejects.toMatchObject({ code: '23514', constraint: 'record_consistency' })
})
