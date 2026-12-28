import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import {
  isRejectionReceipt, type RejectionBasis, type RejectionHistory, type RejectionReceipt,
} from '../../contracts/review-rejections.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashPreview, TrashPreviewRequest } from '../../contracts/trash-preview.ts'
import { business, type Actor, type Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const historyPath = '/review/rejections/history'
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const keys = new Set<string>()
const lifetime = new AbortController()
let f: Fixture
let pending = Promise.resolve()

function phase(run: () => Promise<void>) {
  return () => {
    const work = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return run()
    })
    pending = work.catch(() => {})
    return work
  }
}

beforeAll(phase(async () => { f = await sourceFixture() }))
afterAll(async () => {
  lifetime.abort()
  await pending
  if (!f) return
  try {
    for (const alpha of [f.alpha, f.beta]) {
      for (const table of ['review_rejection_undos', 'review_rejections', 'trash_entries']) {
        await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
      }
      await clearSynthetic({ ...f, alpha }, [...keys])
    }
  } finally { await f.close() }
})

async function post(user: Actor, path: string, payload: object, status: number) {
  lifetime.signal.throwIfAborted()
  const key = path === historyPath || path === '/trash/preview' ? null : randomUUID()
  if (key) keys.add(key)
  const response = await f.app.inject({
    method: 'POST', url: '/api/v1' + path, payload,
    headers: { origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf, ...(key && { 'idempotency-key': key }) },
  })
  expect(response.statusCode, path).toBe(status)
  expect(response.headers['cache-control']).toBe('no-store')
  return response
}

async function source(user: Actor, text: string) {
  const { sourceId, version } = (await post(user, '/sources', { kind: 'text', text }, 201)).json<SourceReceipt>()
  return { sourceId, version, locator: { kind: 'text' as const, start: 0, end: 2 } }
}

// The order is specified before insertion. The first page ends inside an
// exact timestamp tie. The second ends just before a larger UUID at an
// earlier microsecond. All 43 receipts display the same API millisecond.
function cohort(high: number, count: number, micros: string) {
  return Array.from({ length: count }, (_, i) => ({ n: high - i, micros }))
}
const ordered = [
  ...cohort(119, 19, '900'), ...cohort(220, 2, '700'),
  ...cohort(319, 19, '400'), ...cohort(403, 3, '100'),
]

async function seed(user: Actor, order: typeof ordered, basisOf: (n: number) => RejectionBasis) {
  const author = randomUUID()
  await f.owner.query('INSERT INTO space_authors(space_id,id) VALUES ($1,$2)', [user.spaceId, author])
  return business(f, user, async ({ db }) => {
    // Use the next whole database millisecond after the HTTP writes, so
    // even the earliest synthetic decision follows its actual pin versions.
    const { rows: [clock] } = await db.query<{ stamp: string }>(`
      SELECT to_char((statement_timestamp() + interval '1 millisecond') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS') AS stamp`)
    const recordedAt = clock!.stamp + 'Z'
    const items: RejectionReceipt[] = order.map(({ n }) => ({
      rejectionId: id(n), reason: '合成拒绝 ' + n, basis: basisOf(n), recordedAt, origin: null,
      reversal: n === 220 || n === 401 ? { reason: '合成撤销 ' + n, recordedAt } : null,
    }))
    // Seed only restored human decisions. There is no model task, live
    // operation or source text in these rows. Insert in reverse page order.
    for (const [index, row] of [...items.entries()].reverse()) {
      expect(isRejectionReceipt(row)).toBe(true)
      await db.query(`INSERT INTO review_rejections
        (space_id,id,job_id,suggestion_id,basis,reason,author_id,operation_id,committed_at)
        VALUES(current_space(),$1,NULL,NULL,$2,$3,$4,$5,$6)`,
      [row.rejectionId, row.basis, row.reason, author, randomUUID(), clock!.stamp + order[index]!.micros + 'Z'])
      if (row.reversal) {
        await db.query(`INSERT INTO review_rejection_undos
          (space_id,rejection_id,reason,author_id,operation_id,committed_at)
          VALUES(current_space(),$1,$2,$3,$4,$5)`,
        [row.rejectionId, row.reversal.reason, author, randomUUID(), clock!.stamp + '999Z'])
      }
    }
    return items
  })
}

async function page(user: Actor, before: string | null) {
  const response = await post(user, historyPath, before ? { before } : {}, 200)
  return response.json<RejectionHistory>()
}

async function walk(user: Actor, expected: RejectionReceipt[]) {
  const ids: string[] = []
  let cursor: string | null = null
  for (let start = 0; start < expected.length; start += 20) {
    const result = await page(user, cursor)
    const items = expected.slice(start, start + 20)
    const next = start + 20 < expected.length ? items[19]!.rejectionId : null
    expect(result).toStrictEqual({ items, next })
    ids.push(...result.items.map(item => item.rejectionId))
    cursor = result.next
  }
  expect(new Set(ids).size).toBe(expected.length)
  expect(ids).toEqual(expected.map(item => item.rejectionId))
  expect(await page(user, ids.at(-1)!)).toStrictEqual({ items: [], next: null })
}

async function unavailable(user: Actor, before: string) {
  const response = await post(user, historyPath, { before }, 404)
  expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
  expect(response.body).not.toContain(before)
  expect(response.body).not.toMatch(/合成拒绝|合成撤销|sourceRefs|targetRef|rejectionId/)
}

async function hide(target: TrashPreviewRequest) {
  const preview = (await post(f.alpha, '/trash/preview', target, 200)).json<TrashPreview>()
  expect(preview.target).toStrictEqual(target)
  const { trashId } = (await post(f.alpha, '/trash', { preview, confirm: true }, 201)).json<TrashEntry>()
  return () => post(f.alpha, '/trash/' + trashId + '/restore', { confirm: true }, 200)
}

test('029 history uses visible rows before LIMIT, exact timestamps and space-bound cursors', phase(async () => {
  const shared = await source(f.alpha, '常驻依据'), removable = await source(f.alpha, '可恢复依据')
  const { recordId, version } = (await post(f.alpha, '/records', { kind: 'note', body: '合成目标记录' }, 201))
    .json<RecordReceipt>()
  const items = await seed(f.alpha, ordered, n => ({
    sourceRefs: n <= 220 ? [shared, removable] : [shared],
    targetRef: n === 319 || n === 301 ? { recordId, version } : null,
  }))
  const separate = await source(f.beta, '独立依据')
  const other = await seed(f.beta, cohort(800, 1, '500'), () => ({ sourceRefs: [separate], targetRef: null }))
  await walk(f.alpha, items)
  await walk(f.beta, other)
  await unavailable(f.beta, id(220))
  await unavailable(f.alpha, id(800))
  await unavailable(f.alpha, randomUUID())

  // Every one of the first 21 rows now has a hidden second source. The
  // service must still fill a page and return a valid continuation.
  const restoreSource = await hide({ kind: 'source', id: removable.sourceId, version: removable.version })
  await unavailable(f.alpha, id(220))
  const visible = items.slice(21)
  await walk(f.alpha, visible)
  const restoreRecord = await hide({ kind: 'record', id: recordId, version })
  await unavailable(f.alpha, id(301))
  const exactlyTwenty = visible.filter(row => !row.basis.targetRef)
  expect(exactlyTwenty).toHaveLength(20)
  await walk(f.alpha, exactlyTwenty)
  await walk(f.beta, other)

  await restoreSource()
  await walk(f.alpha, items.filter(row => !row.basis.targetRef))
  await unavailable(f.alpha, id(301))
  await restoreRecord()
  await walk(f.alpha, items)
  await walk(f.beta, other)
}))
