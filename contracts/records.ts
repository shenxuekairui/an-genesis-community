import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
const positive = T.Integer({ minimum: 1, maximum: 2147483647 })
const unit = T.Number({ minimum: 0, maximum: 1 })
const reason = T.String({ minLength: 1, maxLength: 4096 })
const kind = T.Union([
  T.Literal('experiment'), T.Literal('observation'), T.Literal('measurement'), T.Literal('discussion'),
  T.Literal('plan'), T.Literal('todo'), T.Literal('note'), T.Literal('reservation'),
])
const execution = T.Union([
  T.Literal('draft'), T.Literal('planned'), T.Literal('running'),
  T.Literal('ended'), T.Literal('aborted'), T.Literal('cancelled'),
])
const occurred = T.Object({
  localDate: T.Union([T.String(), T.Null()]), localTime: T.Optional(T.String()), zone: T.Optional(T.String()),
  precision: T.Union([T.Literal('unknown'), T.Literal('day'), T.Literal('minute'), T.Literal('second')]),
}, closed)
const locator = T.Union([
  T.Object({ kind: T.Literal('page'), page: positive }, closed),
  T.Object({ kind: T.Literal('region'), page: positive, x: unit, y: unit, w: unit, h: unit }, closed),
  T.Object({ kind: T.Literal('text'), start: T.Integer({ minimum: 0 }), end: positive }, closed),
  T.Object({ kind: T.Literal('cell'), sheet: T.String({ minLength: 1 }), row: positive, column: positive }, closed),
])
export const sourceRef = T.Object({ sourceId: id, version: positive, locator: T.Optional(locator) }, closed)
const refs = T.Array(sourceRef, { uniqueItems: true })
const ids = T.Array(id, { uniqueItems: true })
const section = T.String()
const sections = T.Object({
  purpose: T.Optional(section), plan: T.Optional(section), procedure: T.Optional(section),
  observation: T.Optional(section), materials: T.Optional(section), result: T.Optional(section),
  interpretation: T.Optional(section), todo: T.Optional(section),
}, closed)
const state = T.Union([T.Literal('unfiled'), T.Literal('partial'), T.Literal('archived')])
const editable = {
  body: T.String(), sourceRefs: refs, occurred, execution, sections, relatedIds: ids, filing: state,
}
const optional = T.Partial(T.Object(editable)).properties
export const createRecord = T.Object({
  kind, ...optional, confirmExecution: T.Optional(T.Boolean()),
}, closed)
const event = T.Object({
  kind: T.Union([T.Literal('observation'), T.Literal('measurement'), T.Literal('return'), T.Literal('note')]),
  occurred, body: T.String({ minLength: 1 }), sourceRefs: T.Optional(refs),
}, closed)
export const patchRecord = T.Object({
  baseVersion: positive, reason: T.Optional(reason), evidence: T.Optional(refs),
  changes: T.Object({
    ...optional, confirmExecution: T.Optional(T.Boolean()), event: T.Optional(event),
  }, { ...closed, minProperties: 1 }),
}, closed)
export const recordReceipt = T.Object({
  recordId: id, version: positive, revisionId: id, runId: T.Optional(id),
}, closed)
export const recordDetail = T.Object({
  ...recordReceipt.properties, kind, ...editable, createdAt: T.String(), modifiedAt: T.String(),
  events: T.Array(T.Object({ ...event.properties, id, recordedAt: T.String() }, closed)),
  mergedInto: T.Union([id, T.Null()]), mergedIds: ids,
}, closed)
const targets = T.Array(T.Object({ id, baseVersion: positive }, closed), { minItems: 1 })
export const recordCommand = T.Object({
  action: T.Union([T.Literal('merge'), T.Literal('split'), T.Literal('reference'), T.Literal('archive')]),
  targets, reason: T.Optional(reason), sourceRefs: T.Optional(refs),
  parts: T.Optional(T.Array(createRecord, { minItems: 1 })),
}, closed)
export const restore = T.Object({ baseVersion: positive, reason }, closed)
const preview = T.String({ pattern: '^[a-f0-9]{64}$' })
export const undo = T.Object({
  ...restore.properties, preview, confirmCompensation: T.Optional(T.Boolean()),
}, closed)
export const linkSource = T.Object({ baseVersion: positive, targets }, closed)
export type RecordKind = Static<typeof kind>
export type Execution = Static<typeof execution>
export type Occurred = Static<typeof occurred>
export type Locator = Static<typeof locator>
export type SourceRef = Static<typeof sourceRef>
export type CreateRecord = Static<typeof createRecord>
export type PatchRecord = Static<typeof patchRecord>
export type RecordCommand = Static<typeof recordCommand>
export type RecordReceipt = Static<typeof recordReceipt>
export type RecordDetail = Static<typeof recordDetail>
export type RecordView = RecordDetail
export type Undo = Static<typeof undo>
