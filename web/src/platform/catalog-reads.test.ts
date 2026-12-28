import { expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import { catalogReads } from './catalog-reads.ts'

const recordId = crypto.randomUUID()
const revisionId = crypto.randomUUID()
const folderId = crypto.randomUUID()
const now = '2026-12-24T17:00:00.000Z'
const date = '2026-12-24'
const token = 'synthetic.' + 'x'.repeat(43)
const record: RecordDetail = {
  recordId, revisionId, version: 1, createdAt: now, modifiedAt: now, kind: 'note', body: '合成笔记',
  sourceRefs: [], occurred: { localDate: null, precision: 'unknown' }, execution: 'draft', sections: {},
  relatedIds: [], events: [], filing: 'unfiled', mergedInto: null, mergedIds: [],
}
const meta = { distinctRunCount: 0, totalMatched: 2, nextCursor: token, asOf: now }
const chip = { id: 'auto:tag', kind: 'tag', label: '合成', value: '合成', autoParsed: true, removable: true } as const
const first = {
  ...meta, parsedChips: [chip],
  scope: { query: 'test', mode: 'smart', folderId: null, dateFrom: null, dateTo: null,
    unfiledOnly: false, untranscribedImagesOnly: false },
  items: [{ id: recordId, version: 1, kind: 'note', label: '合成', matchKind: 'body', matchReason: '正文' }],
}
const query = { query: ' test ', filters: {}, mode: 'smart', limit: 1 } as const
const current = () => {}

test('records unwrap only valid members of the requested folder and reject forged continuations', async () => {
  const scope = { folderId, sort: 'occurred_desc', kind: null, execution: null, filing: null }
  const entry = { record, title: '', summary: '', folderIds: [folderId], folderLabels: ['合成'],
    countsAsRun: false, hasUntranscribedImage: false, hasExternalOnly: false }
  const send = vi.fn().mockResolvedValueOnce({ ...meta, scope, items: [entry] })
    .mockResolvedValueOnce({ ...meta, nextCursor: null, scope, items: [{ ...entry, folderIds: [] }] })
    .mockResolvedValueOnce({ ...meta, scope: { ...scope, folderId: null }, items: [entry] })
  const reads = catalogReads(send, current)
  const request = { folderId, limit: 1 }
  await expect(reads.listRecords({ ...request, cursor: token })).rejects.toThrow('INVALID_INPUT')
  expect((await reads.listRecords(request)).items).toEqual([record])
  expect(send.mock.calls[0]![0]).toContain('/catalog/records?')
  await expect(reads.listRecords({ ...request, cursor: token })).rejects.toThrow('INVALID_RESPONSE')
  await expect(reads.listRecords(request)).rejects.toThrow('INVALID_RESPONSE')
  expect(send).toHaveBeenCalledTimes(3)
})

test('smart pagination keeps signed criteria and exact matches, without promoting parsed chips', async () => {
  const ref = { sourceId: crypto.randomUUID(), version: 4, locator: { kind: 'page', page: 3 } }
  const second = { ...first, nextCursor: null, items: [{ ...first.items[0], id: ref.sourceId,
    kind: 'unfiled_source', version: 4, sourceRefs: [ref], matchedSourceRef: ref, matchedSourceRefs: [ref] }] }
  const send = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const reads = catalogReads(send, current)
  const page = await reads.search(query)
  const more = { ...query, cursor: page.nextCursor, filters: { chips: page.parsedChips, folderLabel: '仅显示' } }
  await expect(reads.search({ ...more, mode: 'literal' })).rejects.toThrow('INVALID_INPUT')
  await expect(catalogReads(send, current).search(more)).rejects.toThrow('INVALID_INPUT')
  expect((await reads.search(more)).items).toEqual(second.items)
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[1]![0]).toBe('/search')
  expect(JSON.parse(JSON.stringify(send.mock.calls[1]![1].body))).toEqual({
    query: 'test', mode: 'smart', limit: 1, filters: {}, cursor: token,
  })
})

test('malformed hit, leaked view fields, mismatched scope and repeated cursors never reach the view', async () => {
  const send = vi.fn().mockResolvedValueOnce({ ...first, items: [{ ...first.items[0], matchedSourceRef: {} }] })
    .mockResolvedValueOnce({ ...first, items: [{ ...first.items[0], thumbnailUrl: 'https://example.invalid/' }] })
    .mockResolvedValueOnce({ ...first, scope: { ...first.scope, query: 'other' } }).mockResolvedValue(first)
  const reads = catalogReads(send, current)
  for (let n = 0; n < 3; n++) await expect(reads.search(query)).rejects.toThrow('INVALID_RESPONSE')
  await reads.search(query)
  await expect(reads.search({ ...query, cursor: token })).rejects.toThrow('INVALID_RESPONSE')
})

test('calendar preserves unknown dates and checks day membership and topic', async () => {
  const topicLabel = '合成 & A'
  const range = { from: date, to: date, topicLabel }
  const entry = { entryId: 'undated:' + recordId, recordId, version: 1, title: '合成', summary: '合成',
    entryKind: 'note', folderIds: [folderId], occurred: record.occurred, recordedAt: now, execution: record.execution }
  const result = { from: date, to: date, scope: { ...range, topicFolderId: null }, availableTopics: [topicLabel],
    asOf: now, entriesByDate: {}, daySummaries: {}, undatedItems: [entry], distinctRunCount: 0 }
  const send = vi.fn().mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ ...result, scope: { ...result.scope, topicLabel: null } })
    .mockResolvedValueOnce({ ...result, entriesByDate: { [date]: [{ ...entry, orderIndex: 0, countsAsRun: false,
      isCrossDayEvent: false }] }, daySummaries: { [date]: { date, totalItems: 1, distinctRunCount: 0, todoCount: 0,
      crossDayReturnCount: 0 } } })
  const reads = catalogReads(send, current)
  expect((await reads.getCalendar(range)).undatedItems).toEqual([entry])
  expect(new URL(send.mock.calls[0]![0], 'https://example.invalid').searchParams.get('topicLabel')).toBe(topicLabel)
  await expect(reads.getCalendar(range)).rejects.toThrow('INVALID_RESPONSE')
  await expect(reads.getCalendar(range)).rejects.toThrow('INVALID_RESPONSE')
})

test('undo uses the selected revision owner, not the first target or historical version', async () => {
  const row = { revisionId, version: 1, action: 'split', authorId: crypto.randomUUID(), createdAt: now,
    reason: null, undoes: null, restores: null, snapshot: record, evidence: [] }
  const target = { id: crypto.randomUUID(), baseVersion: 6 }
  const impact = { targets: [target, { id: recordId, baseVersion: 3 }], preview: 'f'.repeat(64),
    references: [], later: [recordId], blocked: 'DEPENDENT_CREATION', compensationRequired: false }
  const send = vi.fn().mockResolvedValueOnce({ items: [{ ...row, snapshot: { ...record, recordId: target.id } }] })
    .mockResolvedValueOnce({ items: [row] }).mockResolvedValueOnce(impact)
    .mockResolvedValueOnce({ ...impact, targets: [target] })
  const reads = catalogReads(send, current)
  await expect(reads.listRecordRevisions(recordId)).rejects.toThrow('INVALID_RESPONSE')
  await expect(reads.getUndoImpact(revisionId)).rejects.toThrow('INVALID_INPUT')
  expect(await reads.listRecordRevisions(recordId)).toMatchObject([{ action: 'split', canUndo: true }])
  expect(await reads.getUndoImpact(revisionId)).toMatchObject({ revisionId, baseVersion: 3, blocked: ['DEPENDENT_CREATION'] })
  await expect(reads.getUndoImpact(revisionId)).rejects.toThrow('INVALID_RESPONSE')
})

test('late success and failure are both fenced, and aborted calls cannot return another record', async () => {
  for (const failure of [false, true]) {
    let active = true
    const reads = catalogReads(async () => {
      active = false
      if (failure) throw new Error('previous account')
      return { items: [] }
    }, () => { if (!active) throw new Error('STALE_SESSION') })
    await expect(reads.listFolders()).rejects.toThrow('STALE_SESSION')
  }
  const controller = new AbortController()
  const send = vi.fn().mockImplementationOnce(async () => { controller.abort(); return record }).mockResolvedValue(record)
  const reads = catalogReads(send, current)
  await expect(reads.readRecord(recordId, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(reads.readRecord('../other')).rejects.toThrow('INVALID_INPUT')
  await expect(reads.readRecord(crypto.randomUUID())).rejects.toThrow('INVALID_RESPONSE')
  expect(send).toHaveBeenCalledTimes(2)
})

test('same source may have two distinct unfiled versions, but never two hits on the same exact pin', async () => {
  const source = { id: recordId, version: 1, kind: 'unfiled_source', label: '合成',
    matchKind: 'filename', matchReason: '同名' }
  const page = { ...first, nextCursor: null }
  const hits = [source, { ...source, version: 2 }]
  const send = vi.fn().mockResolvedValueOnce({ ...page, items: hits })
    .mockResolvedValueOnce({ ...page, items: [source, source] })
  const view = catalogReads(send, () => {})
  const criteria = { query: 'test', mode: 'smart' as const, filters: {}, limit: 2 }
  expect((await view.search(criteria)).items).toEqual(hits)
  await expect(view.search(criteria)).rejects.toThrow('INVALID_RESPONSE')
})
