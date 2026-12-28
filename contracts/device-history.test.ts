import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { confirmedHistoryRequest, matchesConfirmedHistory } from './device-history.ts'

const selected = { draftId: randomUUID(), operationId: randomUUID(), version: 7, recordId: randomUUID() }
const createdAt = '2026-12-24T05:00:00.000Z'
const revisionId = randomUUID()
const initial = {
  recordId: selected.recordId, kind: 'note', revisionId, version: 1, createdAt, modifiedAt: createdAt,
  body: '初稿', sourceRefs: [{ sourceId: randomUUID(), version: 1 }], sections: {}, events: [],
  execution: 'draft', filing: 'unfiled', occurred: { precision: 'unknown', localDate: null },
  mergedInto: null, mergedIds: [], relatedIds: [],
}
const first = {
  snapshot: initial, authorId: randomUUID(), revisionId, version: 1, createdAt,
  reason: null, undoes: null, restores: null, action: 'create', evidence: [],
}
const edited = { ...initial, body: '电脑编辑', version: 2, revisionId: randomUUID() }
const second = { ...first, version: 2, revisionId: edited.revisionId, snapshot: edited, action: 'edit' }
const result = { ...selected, revisionId, history: { items: [first, second] } }

test('native history accepts only an operation within one authenticated generation', () => {
  const input = { generation: randomUUID(), operationId: selected.operationId }
  expect(Check(confirmedHistoryRequest, input)).toBe(true)
  for (const extra of ['spaceId', 'recordId', 'url', 'token', 'path']) {
    expect(Check(confirmedHistoryRequest, { ...input, [extra]: randomUUID() })).toBe(false)
  }
  expect(Check(confirmedHistoryRequest, { ...input, generation: 'old' })).toBe(false)
})

test('binding draft seven to remote revisions one and two does not accept another receipt', () => {
  expect(matchesConfirmedHistory(selected, result)).toBe(true)
  for (const key of ['draftId', 'operationId', 'recordId', 'revisionId', 'extra']) {
    expect(matchesConfirmedHistory(selected, { ...result, [key]: randomUUID() })).toBe(false)
  }
  expect(matchesConfirmedHistory(selected, { ...result, version: 2 })).toBe(false)
})

test('rejects reordered or mixed history, unexpected events and references to future revisions', () => {
  for (const items of [[], [second], [first, first], [second, first],
    [first, { ...second, undoes: second.revisionId }], [first, { ...second, action: 'event' }],
    [first, { ...second, snapshot: { ...edited, recordId: randomUUID() } }],
    [first, { ...second, snapshot: { ...edited, modifiedAt: '2026-01-01T05:00:00.000Z' } }],
    [first, { ...second, snapshot: { ...edited, extra: true } }]]) {
    expect(matchesConfirmedHistory(selected, { ...result, history: { items } })).toBe(false)
  }
})
