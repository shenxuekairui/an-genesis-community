import { Type as T, type Static } from '@sinclair/typebox'
import { handoffDocuments } from './handoff-input.ts'
import { fieldGrant, handoffFieldChoice, handoffFields } from './handoff-fields.ts'
export type { HandoffFieldChoice, FieldGrant } from './handoff-fields.ts'
import { id } from './identity.ts'
import { processSnapshot, stepState } from './process.ts'
import { recordDetail } from './records.ts'

const closed = { additionalProperties: false }
const position = T.Integer({ minimum: 1, maximum: 2147483647 })
const record = T.String({ pattern: '^R-[0-9]{2,12}$' })

// Positions and codes refer to the complete, exact workflow revision, never
// the previous filtered result. Omission excludes all discussions. An explicit
// [] is the transfer view's opt-in to sharing every discussion in scope.
export const handoffSelection = T.Object({
  workflowId: id, version: position,
  steps: T.Optional(T.Array(position, { minItems: 1, uniqueItems: true })),
  excludeRefs: T.Optional(T.Array(record, { uniqueItems: true })),
  excludeEvents: T.Optional(T.Array(T.Object({ record, order: position }, closed), { uniqueItems: true })),
  excludeSources: T.Optional(T.Array(T.Object({
    code: T.String({ pattern: '^S-[0-9]{2,12}$' }), version: position,
  }, closed), { uniqueItems: true })),
  methodVersion: T.Optional(position),
  fields: T.Optional(T.Array(fieldGrant, { minItems: 1, uniqueItems: true })),
}, closed)
export type HandoffSelection = Static<typeof handoffSelection>

export const attachmentRef = T.Object({
  selectionCode: T.String({ pattern: '^S-[0-9]{2,12}$' }), version: position, slot: position,
}, closed)
export const attachmentRefs = T.Array(attachmentRef, { maxItems: 0xfffe - handoffDocuments.length, uniqueItems: true })
export const attachmentConfirmation = T.Object({
  selected: attachmentRefs, preview: T.String({ pattern: '^[0-9a-f]{64}$' }), confirmed: T.Literal(true),
}, closed)
export type AttachmentRef = Static<typeof attachmentRef>
export type AttachmentConfirmation = Static<typeof attachmentConfirmation>

export const handoffTarget = T.Pick(handoffSelection, ['workflowId', 'version'], closed)
export const handoffPreviewRequest = T.Object({
  selection: handoffSelection, selected: T.Optional(attachmentRefs), includeDocuments: T.Optional(T.Literal(true)),
}, closed)
export const handoffBuildRequest = T.Object({
  selection: handoffSelection, ...attachmentConfirmation.properties, allowMissing: T.Boolean(),
}, closed)
export type HandoffPreviewRequest = Static<typeof handoffPreviewRequest>
export type HandoffBuildRequest = Static<typeof handoffBuildRequest>

const amount = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const source = T.String({ pattern: '^S-[0-9]{2,12}$' })
const versionedSource = T.Object({ code: source, version: position }, closed)
const evidence = T.Array(versionedSource)
const workflow = T.Pick(processSnapshot.anyOf[1], ['code', 'version', 'asOf'], closed)
const methodVersion = T.Union([position, T.Null()])
const kinds = recordDetail.properties

// This menu uses only the full revision's display codes. A cropped preview
// may renumber them, so attachment selection always uses selectionCode.
export const handoffChoices = T.Object({
  workflow, methodVersion,
  fields: T.Optional(T.Array(handoffFieldChoice, { minItems: 1 })),
  steps: T.Array(T.Object({ order: position, state: stepState, records: T.Array(record) }, closed)),
  records: T.Array(T.Object({
    code: record, version: position, kind: kinds.kind, sources: evidence,
    events: T.Array(T.Object({
      order: position, kind: kinds.events.items.properties.kind, sources: evidence,
    }, closed)),
  }, closed)),
  discussions: T.Array(record, { uniqueItems: true }),
  sources: T.Array(T.Object({
    ...versionedSource.properties, kind: T.Union([T.Literal('text'), T.Literal('external'), T.Literal('managed')]),
    files: amount,
  }, closed)),
}, closed)
export type HandoffChoices = Static<typeof handoffChoices>

const slot = { code: source, selectionCode: source, version: position }
const attachment = T.Union([
  T.Object({ ...slot, status: T.Literal('external') }, closed),
  T.Object({
    ...slot, slot: position, name: T.String({ pattern: '^原件 [1-9][0-9]*$' }), bytes: amount,
    status: T.Union([T.Literal('included'), T.Literal('unselected'), T.Literal('missing')]),
  }, closed),
])
const text = T.String({ minLength: 1 })
const readingCopy = T.Object({
  'README.md': text, 'run.md': text, 'template.md': text, 'sources.md': text, 'runs.csv': text,
}, closed)
export const handoffPreview = T.Object({
  snapshotId: id, generatedAt: workflow.properties.asOf, methodVersion,
  documents: T.Optional(readingCopy),
  fields: T.Optional(handoffFields),
  preview: T.Object({
    token: attachmentConfirmation.properties.preview, workflow, stepOrders: T.Array(position, { uniqueItems: true }),
    items: T.Array(attachment), totals: T.Object({
      included: amount, includedBytes: amount, unselected: amount, unselectedBytes: amount,
      missing: amount, missingBytes: amount, external: amount,
    }, closed),
  }, closed),
  counts: T.Object({
    records: amount, steps: amount, distinctRuns: amount, events: amount, sources: amount,
    measurements: amount, analysisVersions: amount, discussions: amount,
  }, closed),
  external: amount, missing: amount, privateWarnings: T.Array(T.String()), bytes: amount, byteScope: T.Literal('content'),
}, closed)
export type HandoffPreview = Static<typeof handoffPreview>
export const handoffResult = T.Object({
  snapshotId: id, generatedAt: workflow.properties.asOf, bytes: position,
  sha256: T.String({ pattern: '^[0-9a-f]{64}$' }), missing: amount,
}, closed)
export type HandoffResult = Static<typeof handoffResult>
export const handoffHistory = T.Object({ items: T.Array(handoffResult, { maxItems: 32 }) }, closed)
