import { Type as T, type Static } from '@sinclair/typebox'
import { Check, Equal } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { recordDetail, sourceRef } from './records.ts'

const closed = { additionalProperties: false }
const version = recordDetail.properties.version
const text = T.String()

// Existing K3 wire shape shared with the Windows reader.
export const recordHistory = T.Object({
  items: T.Array(T.Object({
    revisionId: id, version, authorId: id, snapshot: recordDetail, createdAt: text,
    reason: T.Union([text, T.Null()]), undoes: T.Union([id, T.Null()]), restores: T.Union([id, T.Null()]),
    action: T.Union([T.Literal('create'), T.Literal('event'), T.Literal('restore'), T.Literal('undo'),
      T.Literal('compensate'), T.Literal('split'), T.Literal('merge'), T.Literal('reference'),
      T.Literal('archive'), T.Literal('edit')]), evidence: T.Array(sourceRef),
  }, closed), { minItems: 1 }),
}, closed)

export const confirmedHistoryRequest = T.Object({ generation: id, operationId: id }, closed)
export const confirmedHistory = T.Object({
  draftId: id, operationId: id, version: T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  recordId: id, revisionId: id, history: recordHistory,
}, closed)
export type ConfirmedHistory = Static<typeof confirmedHistory>
export type ConfirmedHistoryRequest = Static<typeof confirmedHistoryRequest>
type Selection = Pick<ConfirmedHistory, 'draftId' | 'operationId' | 'version' | 'recordId'>

function instant(value: string) {
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

// The local draft number is unrelated to the remote revision count. The
// native side checks the original text and ordered source IDs against Room.
export function matchesConfirmedHistory(selected: Selection, data: unknown): data is ConfirmedHistory {
  if (!Check(confirmedHistory, data) || data.draftId !== selected.draftId || data.version !== selected.version ||
      data.operationId !== selected.operationId || data.recordId !== selected.recordId) return false
  const seen = new Set<string>()
  const { items } = data.history
  for (const [index, row] of items.entries()) {
    const current = row.snapshot
    if (row.version !== index + 1 || seen.has(row.revisionId) || row.revisionId !== current.revisionId ||
        current.recordId !== selected.recordId || current.kind !== 'note' || current.version !== row.version ||
        !instant(row.createdAt) || !instant(current.createdAt) || !instant(current.modifiedAt) ||
        (row.undoes !== null && !seen.has(row.undoes)) || (row.restores !== null && !seen.has(row.restores))) return false
    const previous = items[index - 1]?.snapshot
    if (!previous) {
      if (row.action !== 'create' || row.revisionId !== data.revisionId || current.events.length ||
          current.createdAt !== current.modifiedAt || !current.sourceRefs.length) return false
    } else {
      if (row.action === 'create' || current.createdAt !== previous.createdAt ||
          current.modifiedAt < previous.modifiedAt ||
          current.events.length !== previous.events.length + (row.action === 'event' ? 1 : 0) ||
          previous.events.some((event, i) => !Equal(event, current.events[i]))) return false
      if (row.action === 'event' && current.events.at(-1)?.recordedAt !== current.modifiedAt) return false
    }
    seen.add(row.revisionId)
  }
  return true
}
