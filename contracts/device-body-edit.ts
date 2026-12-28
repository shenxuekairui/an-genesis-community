import { Type as T, type Static } from '@sinclair/typebox'
import { confirmedHistoryRequest } from './device-history.ts'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
const base = {
  baseVersion: T.Integer({ minimum: 1, maximum: 2147483646 }),
  baseRevisionId: id, body: T.String({ maxLength: 65536 }),
}
const target = { operationId: id, recordId: id }

// The edit key is generated and retained natively. The WebView never selects
// a record ID, endpoint or account and cannot supply a second idempotency key.
export const bodyEditRequest = T.Object({ ...confirmedHistoryRequest.properties, ...base }, closed)
export const bodyEditStatus = T.Object({
  ...target, change: T.Union([T.Null(), T.Object({
    ...base, state: T.Union([T.Literal('pending'), T.Literal('conflict'), T.Literal('confirmed'),
      T.Literal('rejected')]),
  }, closed)]),
}, closed)
export const bodyEditReceipt = T.Object({
  ...target, version: T.Integer({ minimum: 2, maximum: 2147483647 }), revisionId: id,
}, closed)
export type BodyEditRequest = Static<typeof bodyEditRequest>
export type BodyChange = NonNullable<Static<typeof bodyEditStatus>['change']>
