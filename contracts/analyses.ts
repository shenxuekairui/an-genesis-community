import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { executedRevision } from './run-samples.ts'
import { sourceRef } from './records.ts'
import { reading, usableLabel, validReading } from './measurements.ts'

const closed = { additionalProperties: false }
const version = sourceRef.properties.version
const inputs = T.Object({
  measurementIds: T.Array(id, { maxItems: 64 }),
  runs: T.Array(executedRevision, { maxItems: 64 }),
}, closed)
const revise = {
  action: T.Literal('revise'), inputs,
  label: T.String({ minLength: 1, maxLength: 256, pattern: '\\S' }),
  body: T.String({ maxLength: 65536 }), readings: T.Array(reading, { maxItems: 256 }),
}
const select = {
  action: T.Literal('select'), analysisId: id, version,
  reason: T.String({ minLength: 1, maxLength: 1024, pattern: '\\S' }),
}
const base = T.Integer({ minimum: 0, maximum: 2147483646 })
export const analysisCommand = T.Union([
  T.Object({ ...revise, baseSequence: T.Literal(0) }, closed),
  T.Object({ ...revise, baseSequence: version, analysisId: id }, closed),
  T.Object({ ...select, baseSequence: version }, closed),
])
export const analysisEvent = T.Union([
  T.Object({ ...revise, analysisId: id, baseSequence: base, sequence: version, version }, closed),
  T.Object({ ...select, baseSequence: version, sequence: version }, closed),
])
const summary = {
  analysisId: id, sequence: version, latestVersion: version, selectedVersion: T.Union([version, T.Null()]),
}
export const analysisHistory = T.Object({
  ...summary, items: T.Array(analysisEvent, { maxItems: 100 }), next: T.Union([version, T.Null()]),
}, closed)
export const analysisPage = T.Object({
  items: T.Array(T.Object(summary, closed), { maxItems: 100 }), next: T.Union([id, T.Null()]),
}, closed)
export const analysisQuery = T.Object({
  after: T.Optional(T.String({ pattern: '^[1-9][0-9]{0,9}$' })),
  limit: T.Optional(T.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })),
}, closed)
export type AnalysisCommand = Static<typeof analysisCommand>
export type AnalysisEvent = Static<typeof analysisEvent>
export type AnalysisPage = Static<typeof analysisPage>
export type AnalysisHistory = Static<typeof analysisHistory>
export type AnalysisQuery = Static<typeof analysisQuery>

function valid(cmd: AnalysisCommand | AnalysisEvent) {
  if (cmd.baseSequence >= 2147483647) return false
  if (cmd.action === 'select') return usableLabel(cmd.reason)
  const { measurementIds, runs } = cmd.inputs
  return measurementIds.length + runs.length > 0 && new Set(measurementIds).size === measurementIds.length &&
    new Set(runs.map(r => r.runId)).size === runs.length && usableLabel(cmd.label) &&
    !/[\u0000\p{Cs}]/u.test(cmd.body) && (/[^\s\p{Cf}\p{Cc}]/u.test(cmd.body) || cmd.readings.length > 0) &&
    cmd.readings.every(validReading)
}

export function isAnalysisCommand(value: unknown): value is AnalysisCommand {
  return Check(analysisCommand, value) && valid(value)
}

export function isAnalysisEvent(value: unknown): value is AnalysisEvent {
  return Check(analysisEvent, value) && valid(value) && value.sequence === value.baseSequence + 1 &&
    value.version <= value.sequence && (value.action === 'revise' || value.version < value.sequence)
}
