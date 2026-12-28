import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { recordDetail } from './records.ts'

// Only display references leave the authorized projection. No object IDs, URLs or file paths are required.
const closed = { additionalProperties: false }
const label = T.String({ minLength: 1, pattern: '\\S' })
const version = T.Integer({ minimum: 1 })
const lines = T.Array(label)
const evidence = T.Object({
  code: label, version, location: T.Optional(label), excerpt: T.Optional(label),
  status: T.Union([T.Literal('text'), T.Literal('external'), T.Literal('unselected'), T.Literal('missing')]),
}, closed)

const entry = T.Object({
  code: label, version, kind: recordDetail.properties.kind, occurred: recordDetail.properties.occurred,
  execution: recordDetail.properties.execution, body: T.String(), sections: recordDetail.properties.sections,
  evidence: T.Array(evidence),
  events: T.Array(T.Object({
    kind: recordDetail.properties.events.items.properties.kind, occurred: recordDetail.properties.occurred,
    body: T.String(), evidence: T.Array(evidence),
  }, closed)),
}, closed)

export const stepState = T.Union([
  T.Literal('planned'), T.Literal('running'), T.Literal('done'), T.Literal('skipped'), T.Literal('aborted'),
])
const step = T.Object({
  action: label, state: stepState, records: T.Array(label, { uniqueItems: true }),
  input: T.Optional(label), parameters: T.Optional(label), output: T.Optional(label),
  decision: T.Optional(label), reason: T.Optional(label), next: T.Optional(label),
}, closed)

const common = {
  title: label, asOf: T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$' }),
  distinctRunCount: T.Integer({ minimum: 0 }), gaps: lines, todos: lines,
}
export const processSnapshot = T.Union([
  T.Object({ ...common, scope: T.Literal('record'), record: entry }, closed),
  T.Object({
    ...common, scope: T.Literal('workflow'), code: label, version, question: label,
    records: T.Array(entry), steps: T.Array(step),
  }, closed),
])

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T
export type ProcessSnapshot = Immutable<Static<typeof processSnapshot>>
export type ProcessRecord = Immutable<Static<typeof entry>>
export type ProcessStep = Immutable<Static<typeof step>>
export type RenderProcess = (snapshot: ProcessSnapshot) => string

// A07 checks authorization, dates and counts against the pinned history before crossing this boundary.
// Reject dangling and unreferenced content. Repeating a reference across steps is intentional.
export function isProcessSnapshot(input: unknown): input is ProcessSnapshot {
  if (!Check(processSnapshot, input)) return false
  const cutoff = new Date(input.asOf)
  if (!Number.isFinite(cutoff.getTime()) || cutoff.toISOString().slice(0, 19) !== input.asOf.slice(0, 19)) return false
  if (input.scope === 'record') return input.distinctRunCount <= 1
  const codes = new Set(input.records.map(record => record.code))
  if (codes.size !== input.records.length || input.distinctRunCount > codes.size) return false
  const used = new Set(input.steps.flatMap(step => step.records))
  return used.size === codes.size && [...used].every(code => codes.has(code))
}
