import { isRejectionBasis, validRejectionReason } from '../../contracts/review-rejections.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import type { Inventory } from './inventory.ts'

type Decision = NonNullable<Inventory['rejections']>[number]

// The envelope fixes the UTC spelling to six decimals. Keep those digits
// for ordering: two distinct decisions can be less than a millisecond apart.
function validDecision(row: Pick<Decision, 'reason' | 'operationId' | 'committedAt'>, operations: Set<string>) {
  const { committedAt, operationId, reason } = row
  const at = Date.parse(committedAt)
  if (!validRejectionReason(reason) || operations.has(operationId) || committedAt.startsWith('0000-') ||
      !Number.isFinite(at) || new Date(at).toISOString() !== committedAt.slice(0, 23) + 'Z') return false
  operations.add(operationId)
  return true
}

function existed(createdAt: string, decision: string) {
  // Older source versions may have fewer fractional digits.
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(createdAt) || createdAt.startsWith('0000-')) return false
  const time = Date.parse(createdAt)
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== createdAt.slice(0, 19)) return false
  return createdAt.slice(0, 19) + '.' + createdAt.slice(20, -1).padEnd(6, '0').slice(0, 6) + 'Z' <= decision
}

// Rejection IDs share the private event namespace, not the operation ID
// namespace. Record heads contain the accumulated events exactly once.
function eventIds(data: Inventory) {
  const ids = new Set<string>()
  for (const head of data.records.heads) for (const event of head.events) ids.add(event.id)
  for (const rows of [data.sampleEvents, data.runSamples]) {
    for (const row of rows ?? []) {
      if (!row || typeof row !== 'object' || !('snapshot' in row)) continue
      const { snapshot } = row
      if (snapshot && typeof snapshot === 'object' && 'eventId' in snapshot && typeof snapshot.eventId === 'string') {
        ids.add(snapshot.eventId)
      }
    }
  }
  return ids
}

export function validRejections(data: Inventory, sources: ReadonlyMap<string, SourceDetail>, operations: Set<string>) {
  const events = eventIds(data)
  const records = new Map(data.records.revisions.map(({ snapshot, createdAt }) =>
    [snapshot.recordId + '/' + snapshot.version, createdAt]))
  const lengths = new Map<string, number>()
  for (const row of data.rejections ?? []) {
    const { rejectionId, basis, committedAt, reversal } = row
    if (events.has(rejectionId) || !validDecision(row, operations) || !isRejectionBasis(basis)) return false
    events.add(rejectionId)
    if (reversal && (!validDecision(reversal, operations) || reversal.committedAt < committedAt)) return false
    // A historical author may exist only on this decision. The wire schema
    // validates both UUIDs independently; the backup contains no login map.
    const target = basis.targetRef
    if (target) {
      const created = records.get(target.recordId + '/' + target.version)
      if (!created || !existed(created, committedAt)) return false
    }
    for (const { sourceId, version, locator } of basis.sourceRefs) {
      const key = sourceId + '/' + version
      const detail = sources.get(key)
      if (!detail || !existed(detail.createdAt, committedAt)) return false
      const { source } = detail
      // The contract already checks distinct, explicit ranges and normalized
      // rectangles. Bound them to this exact version, never the latest one.
      if (locator.kind === 'text') {
        if (source.kind !== 'text') return false
        let length = lengths.get(key)
        if (length === undefined) {
          if (/[\u0000\p{Cs}]/u.test(source.text)) return false
          length = 0
          for (const _ of source.text) length++
          lengths.set(key, length)
        }
        if (locator.end > length) return false
      } else if (source.kind !== 'managed' || locator.page > source.files.length) return false
    }
  }
  return true
}
