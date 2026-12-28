import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { matchesTrashPreview, trashPreview, type TrashImpactCounts } from './trash-preview.ts'
import { trashEntry, type TrashEntry } from './trash.ts'

const hold = T.Union([
  T.Literal('ACTIVE_REFERENCE'), T.Literal('HISTORY'), T.Literal('EXPORT_SNAPSHOT'),
  T.Literal('UPLOAD_INCOMPLETE'), T.Literal('FOLDER'), T.Literal('SHARED_REVISION_GROUP'),
  T.Literal('ACTIVE_RUN'),
])
export const trashHolds = T.Object({
  trashId: id, ...trashPreview.properties,
  holds: T.Array(hold, { uniqueItems: true, maxItems: hold.anyOf.length }),
}, { additionalProperties: false })
export type TrashHolds = Static<typeof trashHolds>
export type TrashHold = Static<typeof hold>

// Counts alone cannot tell whether another revision was written together
// with the record or whether the experiment is currently running.
export function countedHolds(counts: TrashImpactCounts): TrashHold[] {
  const result: TrashHold[] = []
  if (counts.activeRecords || counts.activeWorkflows || counts.activeRetellings) result.push('ACTIVE_REFERENCE')
  if (counts.historicalRecords || counts.historicalWorkflows || counts.retiredRetellings) result.push('HISTORY')
  if (counts.snapshots) result.push('EXPORT_SNAPSHOT')
  if (counts.pendingFiles) result.push('UPLOAD_INCOMPLETE')
  if (counts.folders) result.push('FOLDER')
  return result
}

export function matchesTrashHolds(entry: TrashEntry, response: unknown): response is TrashHolds {
  if (!Check(trashEntry, entry) || !Check(trashHolds, response) || response.trashId !== entry.trashId) return false
  const { target, counts, holds } = response
  if (!matchesTrashPreview(entry.target, { target, counts })) return false
  const expected = countedHolds(counts)
  return expected.every(reason => holds.includes(reason)) && holds.every(reason => expected.includes(reason) ||
    (target.kind === 'record' && (reason === 'SHARED_REVISION_GROUP' || reason === 'ACTIVE_RUN')))
}
