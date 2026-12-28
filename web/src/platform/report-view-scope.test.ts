import { expect, test } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { StructuredPage, StructuredRequest } from '../../../contracts/structured-search.ts'
import type { StoredView, ViewQuery } from '../../../contracts/structured-views.ts'
import { catalogReads } from './catalog-reads.ts'
import { reportViewScope } from './report-view-scope.ts'
import { SessionRequestError } from './request-error.ts'

const now = '2026-12-24T17:00:00.000Z'
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const token = (kind: string, offset: number) => kind + offset + '.' + 'x'.repeat(43)
const signal = new AbortController().signal

function record(n: number): RecordDetail {
  return {
    recordId: id(n), revisionId: id(n + 1000), version: 2, createdAt: now, modifiedAt: now, kind: 'note',
    body: '合成正文'.repeat(50) + n, sourceRefs: [], occurred: { localDate: null, precision: 'unknown' },
    execution: 'draft', sections: {}, relatedIds: [], events: [], filing: 'unfiled', mergedInto: null, mergedIds: [],
  }
}

// Exercise the same cursor validation and record decoding as bindCatalog.
function fixture(count = 2, viewCount = 1) {
  const state = {
    views: Array.from({ length: viewCount }, (_, i): StoredView => ({
      id: id(2000 + i), version: 3, removed: false,
      settings: { label: '合成范围' + i, criteria: { folderId: id(3000 + i), execution: 'draft' },
        mode: i ? 'original' : 'confirmed', pinned: i === viewCount - 1, presentation: 'cards',
        columns: null, showCommon: true },
    })),
    rows: Array.from({ length: count }, (_, i) => record(i + 1)),
    queries: [] as StructuredRequest[],
    reads: [] as string[],
    onQuery: (_page: StructuredPage, _active: AbortSignal) => {},
    onRead: (row: RecordDetail, _active: AbortSignal) => row,
  }
  const reads = catalogReads(async (path, options, status) => {
    expect(status).toBe(200)
    expect(options.operationId).toBeUndefined()
    const active = options.signal!
    expect(active.aborted).toBe(false)
    if (path === '/search/views/list' && options.method === 'POST') {
      const { cursor } = options.body as ViewQuery
      const offset = cursor ? 30 : 0
      if (cursor) expect(cursor).toBe(token('views', 30))
      return { items: structuredClone(state.views.slice(offset, offset + 30)),
        nextCursor: state.views.length > offset + 30 ? token('views', offset + 30) : null }
    }
    if (path === '/search/structured' && options.method === 'POST') {
      const request = options.body as StructuredRequest
      state.queries.push(request)
      const { criteria, mode, cursor } = request
      const offset = cursor ? 50 : 0
      if (cursor) expect(cursor).toBe(token('hits', 50))
      const page: StructuredPage = {
        criteria, mode, totalMatched: state.rows.length, distinctRunCount: 0,
        nextCursor: state.rows.length > offset + 50 ? token('hits', offset + 50) : null,
        asOf: offset ? '2026-12-24T17:00:01.000Z' : now,
        items: state.rows.slice(offset, offset + 50).map(row => ({
          recordId: row.recordId, version: row.version, kind: row.kind, execution: row.execution,
          occurred: row.occurred, filing: row.filing, title: row.body.slice(0, 160), modifiedAt: row.modifiedAt,
          sources: [], sourceCount: 0,
        })),
      }
      state.onQuery(page, active)
      return page
    }
    const row = state.rows.find(item => path === '/records/' + item.recordId)
    if (!row || options.method !== 'GET') throw new Error('UNEXPECTED_REQUEST')
    state.reads.push(row.recordId)
    return state.onRead(structuredClone(row), active)
  }, () => {})
  const scope = reportViewScope({ ...reads, mutateFolder: async () => { throw new Error('UNEXPECTED_WRITE') } })!
  return { scope, state }
}

test('uses the entire saved query, including page two and the original-value mode, up to the report limit', async () => {
  const { scope, state } = fixture(100, 31)
  const views = await scope.list(signal)
  expect(views).toEqual([state.views[30], ...state.views.slice(0, 30)])
  const view = views[0]!
  const pins = await scope.resolve(view, signal)
  expect(pins).toEqual(state.rows.map(row => ({
    id: row.recordId, kind: row.kind, version: 2, body: row.body, modifiedAt: now, merged: false,
  })))
  const query = { criteria: view.settings.criteria, mode: 'original', limit: 50 }
  expect(state.queries.slice(0, 2)).toEqual([query, { ...query, cursor: token('hits', 50) }])
  await scope.verify(view, pins, signal)
  expect(state.reads).toEqual(state.rows.map(row => row.recordId))
})

test('empty is distinct from an over-limit scope and neither starts any detail reads', async () => {
  const { scope, state } = fixture(0)
  const view = (await scope.list(signal))[0]!
  expect(await scope.resolve(view, signal)).toEqual([])
  expect(state.queries[0]!.mode).toBe('confirmed')
  state.rows = Array.from({ length: 101 }, (_, i) => record(i + 1))
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'VIEW_TOO_LARGE', status: 413 })
  expect(state.reads).toEqual([])
})

test('a replaced, altered or removed saved view cannot issue a query under the old selection', async () => {
  const { scope, state } = fixture()
  const view = (await scope.list(signal))[0]!
  state.views[0]!.version++
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  state.views[0]!.version--
  view.settings.criteria = {}
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  state.views = []
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  expect(state.queries).toEqual([])
})

test('changed details, merges and removed records reject the entire scope', async () => {
  const { scope, state } = fixture(5)
  const view = (await scope.list(signal))[0]!
  state.onRead = row => ({ ...row, version: 3 })
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  state.onRead = row => ({ ...row, mergedInto: id(9000) })
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  state.onRead = () => { throw new SessionRequestError('NOT_FOUND', 404) }
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  expect(state.reads).not.toContain(id(5))
})

test('an additional match or a view edit during the detail reads invalidates the entire result', async () => {
  const { scope, state } = fixture(1)
  const view = (await scope.list(signal))[0]!
  state.onRead = row => { state.rows.push(record(2)); return row }
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  state.onRead = row => { state.views[0]!.version++; return row }
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
})

test('generation must recheck version, order, membership and completeness even at constant count', async () => {
  const { scope, state } = fixture()
  const view = (await scope.list(signal))[0]!
  const pins = await scope.resolve(view, signal)
  await expect(scope.verify(view, pins.slice(1), signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  await expect(scope.verify(view, pins.toReversed(), signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  state.rows[1]!.version++
  await expect(scope.verify(view, pins, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  state.rows[1] = record(3)
  await expect(scope.verify(view, pins, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
})

test('a stale cursor or inconsistent page count cannot produce a partial selection', async () => {
  const { scope, state } = fixture(51)
  const view = (await scope.list(signal))[0]!
  state.onQuery = page => { if (!page.nextCursor) throw new SessionRequestError('STALE_PREVIEW', 409) }
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  state.onQuery = page => { if (page.nextCursor) page.totalMatched++ }
  await expect(scope.resolve(view, signal)).rejects.toMatchObject({ code: 'STALE_VIEW' })
  expect(state.reads).toEqual([])
})

test('cancellation stops pagination and session failures remain recognizable to the host', async () => {
  const { scope, state } = fixture(51)
  const view = (await scope.list(signal))[0]!
  const controller = new AbortController()
  state.onQuery = () => controller.abort()
  await expect(scope.resolve(view, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(state.queries).toHaveLength(1)
  expect(state.reads).toEqual([])
  const error = new SessionRequestError('SESSION_EXPIRED', 401)
  state.onQuery = () => { throw error }
  await expect(scope.resolve(view, signal)).rejects.toBe(error)
})
