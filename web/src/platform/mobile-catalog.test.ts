import { beforeEach, expect, test, vi } from 'vitest'
import { createMobileSearch } from './mobile-catalog.ts'

const searchCatalog = vi.hoisted(() => vi.fn())
vi.mock('./manual-delivery.ts', () => ({ searchCatalog }))
const generation = crypto.randomUUID()
const query = '🧪'.repeat(512)
const cursor = 'page.' + 'a'.repeat(43)
const scope = { query, mode: 'literal', folderId: null, dateFrom: null, dateTo: null,
  unfiledOnly: false, untranscribedImagesOnly: false }
const page = { scope, nextCursor: cursor, totalMatched: 16, distinctRunCount: 0,
  asOf: '2026-12-25T00:00:00.000Z', parsedChips: [],
  items: Array.from({ length: 15 }, () => ({ id: crypto.randomUUID(), version: 2, kind: 'note',
    label: '合成笔记', matchKind: 'body', matchReason: '正文命中' })) }
const signal = new AbortController().signal
beforeEach(() => { searchCatalog.mockReset() })

test('only the session generation and chosen criteria reach native search, with cursors scoped per session', async () => {
  searchCatalog.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, nextCursor: null,
    items: [{ ...page.items[0], id: crypto.randomUUID() }] })
  const search = createMobileSearch(generation, signal)
  expect((await search(' ' + query, 'literal', null, signal)).nextCursor).toBe(cursor)
  expect(searchCatalog).toHaveBeenCalledWith({ generation, query, mode: 'literal' })
  await expect(search('changed', 'literal', cursor, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(search(query, 'smart', cursor, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(createMobileSearch(crypto.randomUUID(), signal)(query, 'literal', cursor, signal))
    .rejects.toThrow('INVALID_INPUT')
  expect((await search(query, 'literal', cursor, signal)).items).toHaveLength(1)
  expect(searchCatalog).toHaveBeenCalledTimes(2)
  expect(searchCatalog).toHaveBeenLastCalledWith({ generation, query, mode: 'literal', cursor })
})

test('malformed selections and cancelled reads never enter the bridge', async () => {
  const search = createMobileSearch(generation, signal)
  for (const text of ['\u3000', '\0', '\ud800', query + 'a']) {
    await expect(search(text, 'smart', null, signal)).rejects.toThrow('INVALID_INPUT')
  }
  await expect(search(query, 'smart', null, AbortSignal.abort())).rejects.toThrow()
  await expect(createMobileSearch('', signal)(query, 'smart', null, signal)).rejects.toThrow('STALE_SESSION')
  expect(searchCatalog).not.toHaveBeenCalled()
})

test('a late native result cannot populate a new account or cancelled search', async () => {
  for (const expire of [true, false]) {
    const life = new AbortController(), request = new AbortController()
    const search = createMobileSearch(generation, life.signal)
    searchCatalog.mockResolvedValueOnce(page)
    const pending = search(query, 'literal', null, request.signal)
    if (expire) life.abort()
    else request.abort()
    await expect(pending).rejects.toThrow()
    if (!expire) await expect(search(query, 'literal', cursor, signal)).rejects.toThrow('INVALID_INPUT')
  }
  expect(searchCatalog).toHaveBeenCalledTimes(2)
})

test('reject mixed responses, hide arbitrary bridge errors and preserve only expiry codes', async () => {
  const search = createMobileSearch(generation, signal)
  searchCatalog.mockResolvedValueOnce({ ...page, scope: { ...scope, query: 'earlier' } })
  await expect(search(query, 'literal', null, signal)).rejects.toThrow('INVALID_RESPONSE')
  for (const code of ['SESSION_EXPIRED', 'STALE_SESSION', 'private-synthetic']) {
    searchCatalog.mockRejectedValueOnce(new Error(code))
    await expect(search(query, 'literal', null, signal))
      .rejects.toThrow(code === 'private-synthetic' ? 'SEARCH_UNAVAILABLE' : code)
  }
})
