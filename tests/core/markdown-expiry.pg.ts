import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { MarkdownPreview, MarkdownResult, MarkdownSelection } from '../../contracts/markdown-export.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { localPool, migrate } from '../../infra/local/database.ts'
import { inSpace } from '../../server/src/platform/database.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
let restricted: Pool
type Actor = typeof fixture.alpha

beforeAll(async () => {
  fixture = await sourceFixture()
  restricted = await localPool('test', 1)
})

afterAll(async () => {
  await restricted?.end()
  await fixture?.close()
})

async function request(actor: Actor, path: string, status: number, payload?: object, key = randomUUID()) {
  const reply = await fixture.app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1' + path,
    headers: {
      origin: fixture.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload ? { 'idempotency-key': key } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status === 404) expect(reply.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
  return reply
}

async function seed(actor: Actor) {
  const body = '合成记录 ' + randomUUID()
  const record = (await request(actor, '/records', 201, { kind: 'note', body })).json<RecordReceipt>()
  const selection: MarkdownSelection = {
    kind: 'record', targets: [record.recordId], versions: [record.version],
    formats: ['markdown'], includeFileIds: [], excludeRefs: [], redactions: [],
  }
  const previewKey = randomUUID()
  const preview = (await request(actor, '/exports/preview', 201, selection, previewKey)).json<MarkdownPreview>()
  const confirmKey = randomUUID()
  const confirmation = { previewId: preview.previewId, allowMissing: false }
  const job = (await request(actor, '/exports', 201, confirmation, confirmKey)).json<MarkdownResult>()
  const path = '/exports/' + job.resultId + '/download'
  expect((await request(actor, path, 200)).body).toContain(body)
  return { actor, record, preview, resultId: job.resultId, path, selection, confirmation, previewKey, confirmKey }
}

async function expectGone(item: Awaited<ReturnType<typeof seed>>) {
  const { actor, path, selection, confirmation, previewKey, confirmKey } = item
  await request(actor, '/exports/preview', 404, selection, previewKey)
  await request(actor, '/exports', 404, confirmation, confirmKey)
  await request(actor, '/exports', 404, confirmation)
  await request(actor, path, 404)
}

function inventory(actor: Actor, previewId: string) {
  return inSpace(restricted, actor.spaceId, async db => {
    const { rows } = await db.query(`SELECT
      (SELECT count(*)::int FROM markdown_previews WHERE preview_id=$1) AS previews,
      (SELECT count(*)::int FROM markdown_exports WHERE preview_id=$1) AS exports`, [previewId])
    return rows[0]
  })
}

test('008 isolates both tables on one pooled connection and protects active bytes and links', async () => {
  const { alpha, beta } = fixture
  const a = await seed(alpha)
  const b = await seed(beta)
  const id = a.preview.previewId
  expect(await inventory(alpha, id)).toEqual({ previews: 1, exports: 1 })
  expect(await inventory(beta, id)).toEqual({ previews: 0, exports: 0 })
  expect((await restricted.query('SELECT 1 FROM markdown_previews')).rows).toEqual([])
  expect((await restricted.query('SELECT 1 FROM markdown_exports')).rows).toEqual([])
  const query = (sql: string, params: string[]) => inSpace(restricted, alpha.spaceId, db => db.query(sql, params))
  await expect(query('UPDATE markdown_previews SET content=content WHERE preview_id=$1', [id]))
    .rejects.toMatchObject({ code: '42501' })
  expect((await query('DELETE FROM markdown_previews WHERE preview_id=$1', [id])).rowCount).toBe(0)
  await expect(query('DELETE FROM markdown_exports WHERE preview_id=$1', [id])).rejects.toMatchObject({ code: '42501' })
  const copy = (recordId: string, corrupt: boolean) => query(`INSERT INTO markdown_previews
    (space_id,actor_id,preview_id,snapshot_id,record_id,version,content,sha256,counts,external_count,missing_count,warnings)
    SELECT space_id,actor_id,$2,$3,$4,version,content,
      CASE WHEN $5::boolean THEN repeat('0',64) ELSE sha256 END,counts,external_count,missing_count,warnings
    FROM markdown_previews WHERE preview_id=$1`, [id, randomUUID(), randomUUID(), recordId, String(corrupt)])
  await expect(copy(a.record.recordId, true)).rejects.toMatchObject({ code: '23514' })
  await expect(copy(b.record.recordId, false)).rejects.toMatchObject({ code: '23503' })
  await expect(query(`INSERT INTO markdown_exports(space_id,actor_id,preview_id,job_id,result_id)
    SELECT space_id,actor_id,$2,$3,$4 FROM markdown_previews WHERE preview_id=$1`,
  [id, b.preview.previewId, randomUUID(), randomUUID()])).rejects.toMatchObject({ code: '23503' })
  expect((await request(alpha, a.path, 200)).body).toBe(a.preview.markdown)
})

test('expiry denies original operations before cleanup and a new preview removes only expired local bytes', async () => {
  const { alpha, beta, owner } = fixture
  const old = await seed(alpha)
  const live = await seed(alpha)
  const other = await seed(beta)
  const id = old.preview.previewId
  const aged = await owner.query(`UPDATE markdown_previews
    SET created_at=created_at-interval '2 days', expires_at=expires_at-interval '2 days'
    WHERE space_id=$1 AND preview_id=$2`, [alpha.spaceId, id])
  expect(aged.rowCount).toBe(1)
  await expectGone(old)
  const fresh = (await request(alpha, '/exports/preview', 201, old.selection)).json<MarkdownPreview>()
  expect(fresh.previewId).not.toBe(id)
  expect(fresh.markdown).toBe(old.preview.markdown)
  expect(await inventory(alpha, id)).toEqual({ previews: 0, exports: 0 })
  // Expired content must not survive in a successful operation replay.
  const receipts = await inSpace(restricted, alpha.spaceId, db => db.query(
    'SELECT operation_id, result FROM operations WHERE operation_id IN ($1,$2)', [old.previewKey, old.confirmKey]))
  expect(receipts.rows).toEqual(expect.arrayContaining([
    { operation_id: old.previewKey, result: { previewId: id } },
    { operation_id: old.confirmKey, result: { resultId: old.resultId } },
  ]))
  await expectGone(old)
  for (const item of [live, other]) {
    expect(await inventory(item.actor, item.preview.previewId)).toEqual({ previews: 1, exports: 1 })
    expect((await request(item.actor, item.path, 200)).body).toBe(item.preview.markdown)
  }
})

test('rolling 008 back to 007 removes temporary handles without losing the source revision', async () => {
  const local = cluster('test')
  const { alpha } = fixture
  const item = await seed(alpha)
  const path = '/records/' + item.record.recordId
  const before = (await request(alpha, path, 200)).json()
  await migrate(local, 7)
  try {
    expect((await request(alpha, path, 200)).json()).toEqual(before)
    const { rows } = await fixture.owner.query(`SELECT to_regclass('markdown_previews') AS previews,
      to_regclass('markdown_exports') AS exports`)
    expect(rows).toEqual([{ previews: null, exports: null }])
  } finally {
    await migrate(local)
  }
  await expectGone(item)
  expect((await request(alpha, path, 200)).json()).toEqual(before)
  const next = (await request(alpha, '/exports/preview', 201, item.selection)).json<MarkdownPreview>()
  expect(next.previewId).not.toBe(item.preview.previewId)
  expect(next.markdown).toBe(item.preview.markdown)
})
