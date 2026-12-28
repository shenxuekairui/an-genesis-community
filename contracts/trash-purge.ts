import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'
import { trashHolds } from './trash-holds.ts'
import { trashPreviewRequest } from './trash-preview.ts'

const closed = { additionalProperties: false }
export const trashPurgeRequest = T.Object({
  preview: trashHolds,
  confirmPermanent: T.Literal(true),
  acknowledgeCopies: T.Literal(true),
}, closed)
export type TrashPurgeRequest = Static<typeof trashPurgeRequest>

export const trashPurged = T.Object({
  trashId: id,
  target: T.Object({ ...trashPreviewRequest.properties, kind: T.Literal('record') }, closed),
  purged: T.Literal(true),
}, closed)
