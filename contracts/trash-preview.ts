import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
const count = T.Integer({ minimum: 0, maximum: 2147483647 })
const version = T.Integer({ minimum: 1, maximum: 2147483647 })

// A read-only impact estimate, never a deletion capability. The same record
// or workflow can depend on a target both now and in an older revision.
export const trashPreviewRequest = T.Object({
  kind: T.Union([T.Literal('record'), T.Literal('source')]), id, version,
}, closed)

export const trashImpactCounts = T.Object({
  versions: version, activeRecords: count, historicalRecords: count,
  activeRetellings: T.Optional(version), retiredRetellings: T.Optional(version),
  activeWorkflows: count, historicalWorkflows: count, folders: count, snapshots: count,
  files: count, pendingFiles: count,
}, closed)

export const trashPreview = T.Object({ target: trashPreviewRequest, counts: trashImpactCounts }, closed)
export type TrashPreviewRequest = Static<typeof trashPreviewRequest>
export type TrashImpactCounts = Static<typeof trashImpactCounts>
export type TrashPreview = Static<typeof trashPreview>

export function matchesTrashPreview(request: TrashPreviewRequest, response: unknown): response is TrashPreview {
  if (!Check(trashPreviewRequest, request) || !Check(trashPreview, response)) return false
  const { target, counts } = response
  return target.id === request.id && target.kind === request.kind && target.version === request.version &&
    counts.versions === target.version && counts.pendingFiles <= counts.files &&
    (target.kind === 'record' ? counts.files === 0 && !counts.activeRetellings && !counts.retiredRetellings : counts.folders === 0)
}
