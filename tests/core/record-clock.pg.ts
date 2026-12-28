import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import { sourceFixture } from './source-fixture.ts'

let f: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => { await f?.close() })

async function send(path: string, status: number, payload?: object, method: 'POST' | 'PATCH' = 'POST') {
  const reply = await f.app.inject({
    method: payload ? method : 'GET', url: '/api/v1' + path, ...(payload ? { payload } : {}),
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': randomUUID() },
  })
  expect(reply.statusCode, path).toBe(status)
  return reply
}

async function clock() {
  const { rows: [row] } = await f.owner.query<{ time: Date }>('SELECT statement_timestamp() AS time')
  return row!.time.getTime()
}

test('database time orders the source, pinned revisions and appended event even with a skewed app clock', async () => {
  const { sourceId, version } = (await send('/sources', 201, { kind: 'text', text: '合成来源' })).json<SourceReceipt>()
  const start = await clock()
  const pin = { sourceId, version }
  let id: string
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(start - 60_000)
    const receipt = (await send('/records', 201, {
      kind: 'experiment', body: '记录原文', sourceRefs: [pin],
    })).json<RecordReceipt>()
    id = receipt.recordId
    await send('/exports/preview', 201, {
      kind: 'record', targets: [id], versions: [1], formats: ['markdown'],
      includeFileIds: [], excludeRefs: [], redactions: [],
    })
    vi.setSystemTime(start + 60_000)
    await send('/records/' + id, 200, { baseVersion: 1, changes: {
      event: { kind: 'measurement', occurred: { precision: 'unknown', localDate: null }, body: '读数', sourceRefs: [pin] },
    } }, 'PATCH')
    vi.setSystemTime(start - 60_000)
    await send('/records/' + id, 200, { baseVersion: 2, changes: { body: '复测' } }, 'PATCH')
  } finally { vi.useRealTimers() }

  const end = await clock()
  const { items } = (await send('/records/' + id + '/revisions', 200)).json<{ items: { snapshot: RecordDetail }[] }>()
  expect(items).toHaveLength(3)
  const [v1, v2, v3] = items.map(item => item.snapshot)
  expect(v1!.modifiedAt).toBe(v1!.createdAt)
  expect(Date.parse(v1!.createdAt)).toBeGreaterThanOrEqual(start)
  expect(v2!.createdAt).toBe(v1!.createdAt)
  expect(v2!.events[0]!.recordedAt).toBe(v2!.modifiedAt)
  expect(v3!.events).toEqual(v2!.events)
  expect(Date.parse(v2!.modifiedAt)).toBeGreaterThanOrEqual(Date.parse(v1!.modifiedAt))
  expect(Date.parse(v3!.modifiedAt)).toBeGreaterThanOrEqual(Date.parse(v2!.modifiedAt))
  expect(Date.parse(v3!.modifiedAt)).toBeLessThanOrEqual(end)
  await send('/exports/preview', 201, {
    kind: 'record', targets: [id], versions: [3], formats: ['markdown'],
    includeFileIds: [], excludeRefs: [], redactions: [],
  })
})
