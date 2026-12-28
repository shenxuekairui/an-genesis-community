import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'
import { sampleRef, sampleState } from './samples.ts'
import { recordReceipt } from './records.ts'

const closed = { additionalProperties: false }
export const executedRevision = T.Object({ ...recordReceipt.properties, runId: id }, closed)
export const sampleUseCommand = T.Object({
  role: T.Union([T.Literal('input'), T.Literal('output')]), run: executedRevision, sample: sampleRef,
}, closed)
export const sampleUse = T.Object({ ...sampleUseCommand.properties, eventId: id }, closed)
export const sampleUsePage = T.Object({
  items: T.Array(T.Object({ use: sampleUse, state: sampleState }, closed), { maxItems: 100 }),
  next: T.Union([id, T.Null()]),
}, closed)
export type SampleUseCommand = Static<typeof sampleUseCommand>
export type SampleUse = Static<typeof sampleUse>
export type SampleUsePage = Static<typeof sampleUsePage>
