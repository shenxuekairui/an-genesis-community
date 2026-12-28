import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { recordReceipt, sourceRef } from './records.ts'
import { sampleRef } from './samples.ts'

const closed = { additionalProperties: false }
const label = T.String({ minLength: 1, maxLength: 256, pattern: '\\S' })
const quantity = T.String({ maxLength: 256, pattern: '^[+−-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?$' })
const marker = { label, timepoint: T.Optional(label) }
export const reading = T.Union([
  T.Object({ ...marker, status: T.Literal('quantified'), raw: quantity, unit: label }, closed),
  T.Object({ ...marker, status: T.Union([
    T.Literal('unrecorded'), T.Literal('pending'), T.Literal('received'), T.Literal('failed'),
    T.Literal('not_detected'), T.Literal('below_loq'),
  ]) }, closed),
])
const asset = T.Object({
  role: T.Union([T.Literal('original'), T.Literal('configuration'), T.Literal('station')]),
  sourceId: id, version: sourceRef.properties.version,
}, closed)
export const measurementCommand = T.Object({
  record: recordReceipt, label,
  sample: T.Optional(T.Object({ ...sampleRef.properties, useEventId: T.Optional(id) }, closed)),
  assets: T.Array(asset, { maxItems: 128 }), readings: T.Array(reading, { maxItems: 256 }),
}, closed)
export const measurement = T.Object({ ...measurementCommand.properties, measurementId: id }, closed)
export const measurementPage = T.Object({
  items: T.Array(measurement, { maxItems: 100 }), next: T.Union([id, T.Null()]),
}, closed)
export type Reading = Static<typeof reading>
export type MeasurementCommand = Static<typeof measurementCommand>
export type Measurement = Static<typeof measurement>
export type MeasurementPage = Static<typeof measurementPage>

export function usableLabel(value: string) {
  return !/[\p{Cc}\p{Cs}\u2028-\u202E\u2066-\u2069]/u.test(value) && /[^\s\p{Cf}]/u.test(value)
}

export function validReading(input: unknown): input is Reading {
  return Check(reading, input) && usableLabel(input.label) &&
    (input.timepoint === undefined || usableLabel(input.timepoint)) &&
    (input.status !== 'quantified' || (usableLabel(input.unit) && !/\s/u.test(input.raw)))
}

function valid(input: MeasurementCommand) {
  if (!usableLabel(input.label) || (!input.assets.length && !input.readings.length)) return false
  if (input.sample?.useEventId && !input.record.runId) return false
  const refs = input.assets.map(a => [a.role, a.sourceId, a.version].join('/'))
  return new Set(refs).size === refs.length && input.readings.every(validReading)
}

export function isMeasurementCommand(input: unknown): input is MeasurementCommand {
  return Check(measurementCommand, input) && valid(input)
}

export function isMeasurement(input: unknown): input is Measurement {
  return Check(measurement, input) && valid(input)
}
