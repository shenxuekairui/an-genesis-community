import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { afterAll, expect, test } from 'vitest'
import { calendarQuery, catalogRecords, moveFolderRecord, searchQuery } from './catalog-query.ts'

// Match the secure API's wire format. In particular, GET uses URL strings
// while the two POST bodies must preserve native JSON numbers and booleans.
const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } })
app.get('/catalog/records', { schema: { querystring: catalogRecords } }, async req => req.query)
app.get('/calendar', { schema: { querystring: calendarQuery } }, async req => req.query)
app.post('/search', { schema: { body: searchQuery } }, async req => req.body)
app.post('/folders/move', { schema: { body: moveFolderRecord } }, async req => req.body)
afterAll(async () => { await app.close() })

test('K4 query strings keep one explicit value per field, with account scope supplied only by the host', async () => {
  const folderId = randomUUID()
  const list = '/catalog/records?folderId=' + folderId + '&sort=id_asc&limit=100'
  const range = '/calendar?from=2026-12-25&to=2027-01-04'
  expect((await app.inject(list)).json()).toEqual({ folderId, limit: '100', sort: 'id_asc' })
  const day = await app.inject(range + '&includeUndated=false')
  expect(day.json()).toEqual({ from: '2026-12-25', to: '2027-01-04', includeUndated: 'false' })
  for (const url of [list + '&limit=1', list + '&spaceId=' + randomUUID(), '/catalog/records?limit=00',
    '/catalog/records?limit=101', range + '&includeUndated=0', range + '&from=2025-10-01',
    range + '&userId=' + randomUUID(), '/calendar?from=2026-12-25']) {
    expect((await app.inject(url)).statusCode).toBe(400)
  }
})

test('K4 search accepts 512 Unicode code points and rejects injected selectors and ambiguous filters', async () => {
  const post = (payload: object) => app.inject({ method: 'POST', url: '/search', payload })
  const query = '🧪'.repeat(512)
  const request = { query, mode: 'literal', filters: { kinds: ['note', 'file'], unfiledOnly: false }, limit: 1 }
  expect((await post(request)).json()).toEqual(request)
  expect((await post({ query: '' })).statusCode).toBe(200)
  for (const invalid of [{ query: query + '甲' }, { limit: '1' }, { limit: 0 }, { limit: 101 }, { cursor: '' },
    { mode: 'remote' }, { spaceId: randomUUID() }, { filters: { spaceId: randomUUID() } },
    { filters: { kinds: ['note', 'note'] } }, { filters: { unfiledOnly: 'false' } }]) {
    expect((await post({ ...request, ...invalid })).statusCode).toBe(400)
  }
})

test('K4 moves carry both folder versions and exactly one record', async () => {
  const post = (payload: object) => app.inject({ method: 'POST', url: '/folders/move', payload })
  const request = { fromFolderId: randomUUID(), fromBaseVersion: 1, toFolderId: randomUUID(),
    toBaseVersion: 3, recordId: randomUUID() }
  expect((await post(request)).json()).toEqual(request)
  for (const invalid of [{ fromBaseVersion: undefined }, { toBaseVersion: 0 }, { fromBaseVersion: '1' },
    { toBaseVersion: 2147483648 }, { recordId: 'unknown' }, { recordIds: [request.recordId] },
    { spaceId: randomUUID() }]) {
    expect((await post({ ...request, ...invalid })).statusCode).toBe(400)
  }
})
