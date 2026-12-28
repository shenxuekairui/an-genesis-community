import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { WorkflowDetail } from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { localPool, migrate } from '../../infra/local/database.ts'
import { workflowEvidence } from '../../server/src/exports/workflow-evidence.ts'
import { inSpace } from '../../server/src/platform/database.ts'
import { revision } from '../../server/src/workflows/store.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
let restricted: Pool
let author: string
let foreignAuthor: string
let local: string
let foreign: string
const localDb = cluster('test')
const workflowId = randomUUID()
const stepId = randomUUID()

function probe<T>(work: (db: PoolClient) => Promise<T>) {
  return inSpace(restricted, fixture.alpha.spaceId, work)
}

beforeAll(async () => {
  fixture = await sourceFixture()
  restricted = await localPool('test', 1)
  await migrate(localDb, 6)
  async function seed(actor: typeof fixture.alpha) {
    const headers = {
      origin: fixture.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': randomUUID(),
    }
    const session = await fixture.app.inject({ method: 'GET', url: '/api/v1/session', headers })
    const result = await fixture.app.inject({
      method: 'POST', url: '/api/v1/records', headers, payload: { kind: 'note', body: '升级前的合成记录' },
    })
    expect(result.statusCode).toBe(201)
    return [session.json<{ userId: string }>().userId, result.json<RecordReceipt>().recordId] as const
  }
  const alpha = await seed(fixture.alpha)
  const beta = await seed(fixture.beta)
  author = alpha[0]
  local = alpha[1]
  foreignAuthor = beta[0]
  foreign = beta[1]
  await migrate(localDb)
})

afterAll(async () => {
  await restricted?.end()
  await fixture?.close()
})

function flow(version: number, recordId = local, size = 2): WorkflowDetail {
  return {
    version, workflowId, code: 'WF-01', title: '历史版本', question: '是否保留编号？', gaps: [], todos: [],
    steps: Array.from({ length: size }, (_, i) => ({
      id: i ? randomUUID() : stepId, order: i + 1, state: 'done', action: '保留引用',
      recordRefs: [{ recordId, version: 1 }],
    })),
  }
}

function insert(row: WorkflowDetail, actor = author) {
  return probe(db => db.query(`INSERT INTO workflow_versions
    (space_id,workflow_id,version,code,author_id,operation_id,snapshot)
    VALUES(current_space(),$1,$2,$3,$4,$5,$6)`, [row.workflowId, row.version, row.code, actor, randomUUID(), row]))
}

test('007 protects ancestry, pin order, author, tenant and immutable data even on direct app-role writes', async () => {
  const first = flow(1)
  await expect(insert(first, foreignAuthor)).rejects.toMatchObject({ code: '23503' })
  await expect(insert(flow(1, foreign))).rejects.toMatchObject({ code: '23503' })
  const bad = flow(1)
  bad.steps[0]!.order = 2
  await expect(insert(bad)).rejects.toMatchObject({ code: '23514' })
  await insert(first)
  await expect(insert(flow(3))).rejects.toMatchObject({ code: '23503' })
  await expect(insert({ ...flow(2), code: 'WF-1' })).rejects.toMatchObject({ code: '23503' })
  await expect(probe(db => db.query('INSERT INTO workflow_pins VALUES(current_space(),$1,1,1,2,$2,1)',
    [workflowId, local]))).rejects.toMatchObject({ code: '23505' })
  await expect(probe(db => db.query('INSERT INTO workflow_pins VALUES(current_space(),$1,1,3,1,$2,1)',
    [workflowId, local]))).rejects.toMatchObject({ code: '23514' })
  await expect(probe(db => db.query('DELETE FROM workflow_pins'))).rejects.toMatchObject({ code: '42501' })
  await expect(probe(db => db.query('UPDATE workflow_versions SET snapshot=snapshot'))).rejects.toMatchObject({ code: '42501' })
  for (const table of ['workflow_versions', 'workflow_pins']) {
    const result = await inSpace(restricted, fixture.beta.spaceId, db => db.query('SELECT * FROM ' + table))
    expect(result.rows).toEqual([])
  }
  expect((await probe(db => revision(db, workflowId))).detail).toEqual(first)
})

test('006 rollback and 007 replay preserve K3 and reconstruct the exact history and ordered evidence', async () => {
  const id = randomUUID()
  const history = [1, 2].map(version => ({ ...flow(version), workflowId: id, code: 'WF-02' }))
  const inspect = async () => probe(async db => {
    const { rows } = await db.query(`SELECT version,step_order,ref_order,record_id,record_version
      FROM workflow_pins WHERE workflow_id=$1 ORDER BY version,step_order,ref_order`, [id])
    const versions = []
    for (const row of history) versions.push(await revision(db, id, row.version))
    const snapshots = versions.map(row => row.detail)
    const evidence = workflowEvidence({ workflowId: id, ref: 'ref-1', alias: 'obj-1', current: 2 },
      snapshots, new Map([[local, { kind: 'record', ref: 'ref-2', alias: 'obj-2', current: 1,
        versions: [{ version: 1, sha256: '0'.repeat(64) }] }]]))
    return { rows, snapshots, versions, evidence }
  })
  for (const row of history) await insert(row)
  const before = await inspect()
  expect(before.snapshots).toEqual(history)
  expect(before.evidence.links).toHaveLength(4)
  expect(before.rows).toEqual([1, 2].flatMap(version => [1, 2].map(order => ({
    version, step_order: order, ref_order: 1, record_id: local, record_version: 1,
  }))))
  await migrate(localDb, 6)
  await migrate(localDb)
  await probe(async db => {
    for (const { detail, committedAt } of before.versions) {
      await db.query(`INSERT INTO workflow_versions
        (space_id,workflow_id,version,code,author_id,operation_id,snapshot,committed_at)
        VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7)`, [id, detail.version, detail.code, author, randomUUID(), detail, committedAt])
    }
  })
  expect(await inspect()).toEqual(before)
})

test('a high imported identifier does not prevent creating a workflow in the remaining range', async () => {
  await insert({ ...flow(1), workflowId: randomUUID(), code: 'WF-999999999999' })
  const { app, origin, alpha } = fixture
  const reply = await app.inject({
    method: 'POST', url: '/api/v1/workflows',
    headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
    payload: { question: '新问题', steps: [] },
  })
  expect(reply.statusCode).toBe(201)
  const id = reply.json<{ workflowId: string }>().workflowId
  expect((await probe(db => revision(db, id))).detail.code).toBe('WF-1')
})

test('many steps sharing one revision retain every occurrence', async () => {
  for (const size of [100, 1000, 3000]) {
    const row = { ...flow(1, local, size), workflowId: randomUUID(), code: 'WF-' + size }
    await insert(row)
    const result = await probe(db => db.query(`SELECT count(*)::int AS n FROM workflow_pins
      WHERE workflow_id=$1 AND record_id=$2 AND step_order BETWEEN 1 AND $3 AND ref_order=1`,
    [row.workflowId, local, size]))
    expect(result.rows).toEqual([{ n: size }])
  }
})
