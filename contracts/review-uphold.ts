import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'
import { selectedSource } from './model-preview.ts'
import { recordReceipt } from './records.ts'

// The reviewer confirms an existing value, never a replacement value or
// status. The server derives the original field and its evidence from K3.
export const upholdInput = T.Object({
  target: recordReceipt, fieldVersionId: id,
  evidence: T.Array(selectedSource, { minItems: 1, maxItems: 256, uniqueItems: true }),
  reason: T.String({ minLength: 1, maxLength: 4096 }),
}, { additionalProperties: false })
export type UpholdRequest = Static<typeof upholdInput>
