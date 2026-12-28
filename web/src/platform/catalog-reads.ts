import { createStructuredPort, type StructuredPort } from '../features/search/port.ts'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { folder } from '../../../contracts/catalog.ts'
import { id } from '../../../contracts/identity.ts'
import { recordDetail, sourceRef, undo } from '../../../contracts/records.ts'
import { recordHistory as history } from '../../../contracts/device-history.ts'
import type { CatalogRevisionRecord, CatalogWorkspacePort } from '../features/catalog/index.ts'

type Send = (path: string, options: {
  method: 'GET' | 'POST', body?: unknown, signal?: AbortSignal | undefined, operationId?: string,
}, status: number) => Promise<unknown>
type ReadKeys = 'listFolders' | 'listRecords' | 'search' | 'getCalendar' |
  'readRecord' | 'listRecordRevisions' | 'getUndoImpact'
type Reads = { [Key in ReadKeys]: NonNullable<CatalogWorkspacePort[Key]> }

const closed = { additionalProperties: false }
const count = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const { kind, execution, filing, occurred, version } = recordDetail.properties
const text = T.String()
const strings = T.Array(text)
const ids = T.Array(id, { uniqueItems: true })
const date = T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })
const cursor = T.String({ pattern: '^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]{43}$', maxLength: 1024 })
const page = {
  nextCursor: T.Union([T.Null(), cursor]), asOf: text, distinctRunCount: count, totalMatched: count,
}
const folders = T.Object({ items: T.Array(folder) }, closed)
const records = T.Object({
  ...page,
  items: T.Array(T.Object({
    record: recordDetail, code: T.Optional(text), title: text, summary: text, folderIds: ids, folderLabels: strings,
    countsAsRun: T.Boolean(), hasUntranscribedImage: T.Boolean(), hasExternalOnly: T.Boolean(),
  }, closed)),
  scope: T.Object({
    folderId: T.Union([id, T.Null()]), kind: T.Null(), execution: T.Null(), filing: T.Null(),
    sort: T.Literal('occurred_desc'),
  }, closed),
}, closed)

const availability = T.Union([T.Literal('managed'), T.Literal('external'), T.Literal('missing')])
const search = T.Object({
  ...page,
  scope: T.Object({
    query: text, mode: T.Union([T.Literal('smart'), T.Literal('literal')]), folderId: T.Union([id, T.Null()]),
    dateFrom: T.Union([date, T.Null()]), dateTo: T.Union([date, T.Null()]),
    unfiledOnly: T.Boolean(), untranscribedImagesOnly: T.Boolean(),
  }, closed),
  parsedChips: T.Array(T.Object({
    id: text, value: text, label: text, autoParsed: T.Literal(true), removable: T.Literal(true),
    kind: T.Union([T.Literal('auto_parsed'), T.Literal('date_range'), T.Literal('unfiled_only'),
      T.Literal('untranscribed_only'), T.Literal('tag')]),
  }, closed)),
  items: T.Array(T.Object({
    id, version, code: T.Optional(text), runId: T.Optional(id), label: text, matchReason: text,
    kind: T.Union([kind, T.Literal('source'), T.Literal('file'), T.Literal('unfiled_source')]),
    matchKind: T.Union([T.Literal('exact_code'), T.Literal('filename'), T.Literal('title'), T.Literal('body'),
      T.Literal('source_text'), T.Literal('unfiled_raw'), T.Literal('thumbnail_visual'), T.Literal('tag_or_folder'),
      T.Literal('date'), T.Literal('related')]),
    availability: T.Optional(T.Union([availability, T.Literal('untranscribed_image')])),
    snippet: T.Optional(text), occurred: T.Optional(occurred), filing: T.Optional(filing), execution: T.Optional(execution),
    filename: T.Optional(text), unTranscribed: T.Optional(T.Boolean()), sourceRefs: T.Optional(T.Array(sourceRef)),
    matchedSourceRef: T.Optional(sourceRef), matchedSourceRefs: T.Optional(T.Array(sourceRef)),
    folderIds: T.Optional(ids), folderLabels: T.Optional(strings), updatedAt: T.Optional(text),
    externalDevice: T.Optional(text), externalLocator: T.Optional(text),
  }, closed)),
}, closed)

const calendarCommon = {
  entryId: text, recordId: id, version, runId: T.Optional(id), code: T.Optional(text), title: text,
  summary: text, topicLabel: T.Optional(text), folderIds: ids, occurred, recordedAt: text, execution,
  availability: T.Optional(availability),
}
const calendar = T.Object({
  from: date, to: date, distinctRunCount: count, asOf: text, availableTopics: strings,
  scope: T.Object({
    from: date, to: date, topicFolderId: T.Union([id, T.Null()]), topicLabel: T.Union([text, T.Null()]),
  }, closed),
  entriesByDate: T.Record(T.String(), T.Array(T.Object({
    ...calendarCommon, entryKind: T.Union([kind, T.Literal('return_event'), T.Literal('file_append')]),
    originDate: T.Optional(date), originRecordId: T.Optional(id), originRecordCode: T.Optional(text),
    isCrossDayEvent: T.Boolean(), countsAsRun: T.Boolean(), orderIndex: count,
  }, closed))),
  daySummaries: T.Record(T.String(), T.Object({
    date, totalItems: count, distinctRunCount: count, todoCount: count, crossDayReturnCount: count,
  }, closed)),
  undatedItems: T.Array(T.Object({ ...calendarCommon, entryKind: kind }, closed)),
}, closed)

const actionNames = {
  create: '创建', event: '追加事件', restore: '恢复版本', undo: '撤销', compensate: '补偿撤销',
  split: '拆分', merge: '合并', reference: '引用', archive: '归档', edit: '编辑',
}
const impact = T.Object({
  preview: undo.properties.preview, targets: T.Array(T.Object({ id, baseVersion: version }, closed)),
  references: ids, later: ids, blocked: T.Union([T.Null(), T.String({ pattern: '^[A-Z_]+$' })]),
  compensationRequired: T.Boolean(),
}, closed)

function input(valid: boolean): asserts valid {
  if (!valid) throw new Error('INVALID_INPUT')
}
function response(valid: boolean): asserts valid {
  if (!valid) throw new Error('INVALID_RESPONSE')
}
function instant(value: string) {
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}
function day(value: string) {
  return Check(date, value) && !value.startsWith('0000-') && instant(value + 'T00:00:00.000Z')
}
function unique(values: string[]) {
  return new Set(values).size === values.length
}

export function catalogReads(send: Send, guard: () => void): Reads & { structured: StructuredPort } {
  // Neither cursors nor revision ownership survive a new account binding.
  const cursors = new Map<string, string>()
  const owners = new Map<string, string>()

  function active(signal?: AbortSignal) {
    guard()
    signal?.throwIfAborted()
  }
  async function request(path: string, signal?: AbortSignal, body?: unknown) {
    active(signal)
    try {
      return await send(path, body === undefined ? { method: 'GET', signal } : { method: 'POST', body, signal }, 200)
    } finally { active(signal) }
  }
  function validatePage(key: string, after: string | null | undefined, limit: number, data: {
    nextCursor: string | null, totalMatched: number, asOf: string,
  }, itemIds: string[]) {
    const next = data.nextCursor
    response(instant(data.asOf) && unique(itemIds) && itemIds.length <= limit && itemIds.length <= data.totalMatched)
    if (next !== null) {
      response(next !== after && itemIds.length === limit && (!cursors.has(next) || cursors.get(next) === key))
      cursors.set(next, key)
    }
  }

  return {
    structured: createStructuredPort(send, guard),
    async listFolders(signal) {
      const data = await request('/folders', signal)
      active(signal)
      response(Check(folders, data) && unique(data.items.map(row => row.id)) && data.items.every(row => !row.removed))
      return data.items
    },
    async listRecords({ folderId, cursor: after, limit = 30 }, signal) {
      active(signal)
      const key = 'records:' + (folderId ?? '')
      input((folderId === undefined || Check(id, folderId)) && Number.isInteger(limit) && limit >= 1 && limit <= 100)
      input(after === undefined || cursors.get(after) === key)
      const query = new URLSearchParams({ limit: String(limit) })
      if (folderId) query.set('folderId', folderId)
      if (after) query.set('cursor', after)
      const data = await request('/catalog/records?' + query, signal)
      active(signal)
      response(Check(records, data) && data.scope.folderId === (folderId ?? null))
      const items = data.items.map(({ record, folderIds }) => {
        response(!folderId || folderIds.includes(folderId))
        return record
      })
      validatePage(key, after, limit, data, items.map(row => row.recordId))
      return { items, nextCursor: data.nextCursor, distinctRunCount: data.distinctRunCount, asOf: data.asOf }
    },
    async search({ query, mode, filters, cursor: after, limit = 30 }, signal) {
      active(signal)
      // Captions and server-derived chips are display state. Reapplying
      // them as explicit filters changes the criteria on subsequent pages.
      const { folderId, dateFrom, dateTo, kinds, execution, filing, unfiledOnly, untranscribedImagesOnly, availability } = filters
      const tags = filters.chips?.filter(chip => !chip.autoParsed && chip.kind === 'tag') ?? []
      input(!filters.scopeId && !kinds?.includes('workflow') && tags.length <= 1)
      input((folderId === undefined || Check(id, folderId)) && Number.isInteger(limit) && limit >= 1 && limit <= 100)
      const criteria = {
        query: query.trim(), mode,
        filters: { folderId, dateFrom, dateTo, kinds, execution, filing, unfiledOnly, untranscribedImagesOnly,
          availability, tag: tags[0]?.value },
      }
      // Mirror the service's cursor identity while preserving the user's filter order on screen.
      const key = JSON.stringify({
        ...criteria, filters: {
          ...criteria.filters, kinds: kinds?.slice().sort(), execution: execution?.slice().sort(),
          filing: filing?.slice().sort(), availability: availability?.slice().sort(),
          unfiledOnly: unfiledOnly ?? false, untranscribedImagesOnly: untranscribedImagesOnly ?? false,
          tag: criteria.filters.tag?.trim(),
        },
      })
      input(after == null || cursors.get(after) === key)
      const data = await request('/search', signal, { ...criteria, limit, ...(after ? { cursor: after } : {}) })
      active(signal)
      response(Check(search, data) && data.scope.query === criteria.query && data.scope.mode === mode &&
        data.scope.folderId === (folderId ?? null))
      validatePage(key, after, limit, data, data.items.map(row =>
        row.kind === 'source' || row.kind === 'file' || row.kind === 'unfiled_source'
          ? row.id + '@' + row.version : row.id))
      return { items: data.items, parsedChips: data.parsedChips, totalMatched: data.totalMatched,
        nextCursor: data.nextCursor, distinctRunCount: data.distinctRunCount, asOf: data.asOf }
    },
    async getCalendar({ from, to, topicFolderId, topicLabel }, signal) {
      active(signal)
      input(day(from) && day(to) && from <= to && (topicFolderId == null || Check(id, topicFolderId)))
      const query = new URLSearchParams({ from, to })
      if (topicFolderId) query.set('topicFolderId', topicFolderId)
      if (topicLabel != null) query.set('topicLabel', topicLabel)
      const data = await request('/calendar?' + query, signal)
      active(signal)
      response(Check(calendar, data) && instant(data.asOf) && data.from === from && data.to === to &&
        data.scope.from === from && data.scope.to === to && data.scope.topicFolderId === (topicFolderId ?? null) &&
        data.scope.topicLabel === (topicLabel ?? null))
      response(Object.keys(data.entriesByDate).length === Object.keys(data.daySummaries).length)
      for (const [date, entries] of Object.entries(data.entriesByDate)) {
        const summary = data.daySummaries[date]
        response(day(date) && date >= from && date <= to && summary?.date === date && summary.totalItems === entries.length)
        response(entries.every((entry, index) => entry.occurred.localDate === date && entry.orderIndex === index))
      }
      response(data.undatedItems.every(item => item.occurred.localDate === null))
      return data
    },
    async readRecord(recordId, signal) {
      active(signal)
      input(Check(id, recordId))
      const data = await request('/records/' + recordId, signal)
      active(signal)
      response(Check(recordDetail, data) && data.recordId === recordId)
      return data
    },
    async listRecordRevisions(recordId, signal) {
      active(signal)
      input(Check(id, recordId))
      const data = await request('/records/' + recordId + '/revisions', signal)
      active(signal)
      response(Check(history, data) && unique(data.items.map(item => item.revisionId)))
      const reversed = new Set(data.items.map(item => item.undoes))
      const revisions = data.items.map<CatalogRevisionRecord & { rawAction: keyof typeof actionNames }>((item, index) => {
        const { action, revisionId, version, snapshot, createdAt, reason, authorId } = item
        response(version === index + 1 && snapshot.version === version && snapshot.revisionId === revisionId &&
          snapshot.recordId === recordId && instant(createdAt) && (!owners.has(revisionId) || owners.get(revisionId) === recordId))
        // The organize view groups non-organizing changes as edits. Preserve
        // the original operation and label, including undo and compensation.
        const group = action === 'split' || action === 'merge' || action === 'archive' || action === 'reference' ? action : 'edit'
        return {
          revisionId, version, createdAt, reason, snapshot, authorLabel: authorId, rawAction: action,
          action: group, summary: actionNames[action] + (reason ? ' · ' + reason : ''),
          canUndo: action !== 'undo' && action !== 'compensate' && action !== 'create' && action !== 'event' &&
            !reversed.has(revisionId),
        }
      })
      for (const item of revisions) owners.set(item.revisionId, recordId)
      return revisions
    },
    async getUndoImpact(revisionId, signal) {
      active(signal)
      const recordId = owners.get(revisionId)
      input(recordId !== undefined)
      const data = await request('/revisions/' + revisionId + '/impact', signal)
      active(signal)
      response(Check(impact, data) && unique(data.targets.map(row => row.id)))
      // The server orders the operation group by UUID. The selected
      // revision's owner is not necessarily the first target.
      const target = data.targets.find(row => row.id === recordId)
      response(target !== undefined)
      return { ...data, revisionId, baseVersion: target.baseVersion, blocked: data.blocked ? [data.blocked] : [] }
    },
  }
}
