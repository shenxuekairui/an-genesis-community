import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'
import { modelOption } from './model-preview.ts'

const closed = { additionalProperties: false }
const common = {
  jobId: id, modelId: modelOption.properties.modelId, retryOf: T.Optional(id),
  elapsedMs: T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
}
export const modelFailure = T.Union([
  T.Literal('timeout'), T.Literal('quota'), T.Literal('unavailable'),
  T.Literal('invalid_response'), T.Literal('scope_changed'),
])
export const modelJob = T.Union([
  T.Object({ ...common, status: T.Literal('failed'), failure: modelFailure }, closed),
  T.Object({ ...common, failure: T.Null(), status: T.Union([
    T.Literal('queued'), T.Literal('running'), T.Literal('succeeded'), T.Literal('cancelled'),
  ]) }, closed),
])
export type ModelFailure = Static<typeof modelFailure>
export type ModelJob = Static<typeof modelJob>
