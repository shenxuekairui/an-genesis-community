import { Ajv } from 'ajv'
import { validDirectory } from '../../../contracts/directory.ts'
import type { RestoreSnapshot } from '../../../contracts/restore-snapshot.ts'
import { sourceDetail, type SourceDetail } from '../../../contracts/sources.ts'
import type { planRestoreIds } from './restore-ids.ts'
import { validateSourceAncestry } from './source-ancestry.ts'

type Plan = ReturnType<typeof planRestoreIds>
type Verified = ReadonlyMap<string, { bytes: number, sha256: string }>
const valid = new Ajv().compile<SourceDetail>(sourceDetail)
function invalid(): never { throw new Error('INVALID_RESTORE_SOURCES') }

// Match the K2 JSONB input rules after structural validation.
function validText(value: unknown): boolean {
  if (typeof value === 'string') return !/[\u0000\ud800-\udfff]/u.test(value)
  if (value && typeof value === 'object') return Object.values(value).every(validText)
  return value !== undefined
}

function validTime(value: string) {
  const local = value.slice(0, 19)
  const parsed = new Date(local + 'Z')
  return Number.isFinite(Date.parse(value)) && Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 19) === local
}

export function validBackupSource(row: SourceDetail) {
  if (!valid(row) || !validText(row) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(row.createdAt) ||
      !validTime(row.createdAt) || row.parentVersion !== (row.version === 1 ? null : row.version - 1)) return false
  const { source } = row
  if (source.kind === 'text') return Boolean(source.text.trim())
  if (source.kind === 'external') {
    return Boolean(source.locator.trim()) && (!source.details?.checkedAt || validTime(source.details.checkedAt)) &&
      (!source.device || !source.details?.device || source.device === source.details.device)
  }
  return validDirectory(source.files) && source.files.every(file => file.name.trim() && file.mediaType.trim() && Number.isSafeInteger(file.bytes))
}

function orderHistory(heads: ReadonlyMap<string, number>, history: readonly SourceDetail[]) {
  let count = 0
  for (const current of heads.values()) {
    if (!Number.isInteger(current) || current < 1 || current > 2147483647) invalid()
    count += current
    if (count > history.length) invalid()
  }
  if (count !== history.length) invalid()
  const versions = new Map<string, SourceDetail>()
  const oldSlots = new Set<string>()
  for (const row of history) {
    if (!validBackupSource(row)) invalid()
    const key = row.sourceId + '/' + row.version
    if (versions.has(key)) invalid()
    versions.set(key, row)
    for (const slot of row.files) oldSlots.add(slot.localFileId)
  }
  const ordered: SourceDetail[] = []
  for (const [sourceId, current] of heads) {
    for (let v = 1; v <= current; v++) ordered.push(versions.get(sourceId + '/' + v) ?? invalid())
  }
  return { ordered, oldSlots }
}

// One already authorized, bounded K2 inventory. The caller supplies sizes
// and digests measured from the staged originals, never the claims in the
// manifest alone. No paths are opened here and no restored rows are published.
export function remapSources(plan: Plan, heads: ReadonlyMap<string, number>,
  history: readonly SourceDetail[], verified: Verified) {
  try {
    if (heads.size !== plan.count('source') || verified.size !== plan.count('file')) invalid()
    const { ordered, oldSlots } = orderHistory(heads, history)
    validateSourceAncestry(ordered)
    const bySlot = new Map<string, string>()
    const byFile = new Map<string, { slot: string, name: string, mediaType: string,
      path: string | undefined, capturedAt: string | undefined }>()
    const external: RestoreSnapshot['external'] = []
    const sources: SourceDetail[] = []

    for (const [i, row] of ordered.entries()) {
      const sourceId = plan.remap('source', row.sourceId)
      if (oldSlots.has(sourceId)) invalid()
      const { version, parentVersion, note, createdAt } = row
      const source = structuredClone(row.source)
      if (source.kind === 'text' && source.derivedFrom) {
        source.derivedFrom.sourceId = plan.remap('source', source.derivedFrom.sourceId)
      }
      const files: SourceDetail['files'] = []
      if (source.kind === 'managed') {
        // A K2 reorder or note retains every file of its immediate
        // parent. A derived version can introduce only fresh files.
        if (row.files.some(file => byFile.has(file.fileId))) {
          const previous = ordered[i - 1]
          if (previous?.sourceId !== row.sourceId || previous.files.length !== row.files.length) invalid()
          const retained = new Set(previous.files.map(file => file.fileId))
          for (const file of row.files) if (!retained.delete(file.fileId)) invalid()
        }
        const slots = new Map(row.files.map(slot => [slot.localFileId, slot]))
        if (slots.size !== row.files.length || slots.size !== source.files.length) invalid()
        for (const file of source.files) {
          const old = slots.get(file.localFileId)
          if (!old || old.state !== 'verified') invalid()
          slots.delete(file.localFileId)
          const measured = verified.get(old.fileId)
          if (!measured || file.bytes !== measured.bytes || file.sha256 !== measured.sha256) invalid()
          const slot = row.sourceId + '/' + file.localFileId
          const prior = byFile.get(old.fileId)
          if (bySlot.has(slot) && bySlot.get(slot) !== old.fileId) invalid()
          if (prior && (prior.slot !== slot || prior.name !== file.name || prior.mediaType !== file.mediaType ||
              prior.path !== file.relativePath || prior.capturedAt !== file.capturedAt)) invalid()
          bySlot.set(slot, old.fileId)
          byFile.set(old.fileId, { slot, name: file.name, mediaType: file.mediaType,
            path: file.relativePath, capturedAt: file.capturedAt })

          const fileId = plan.remap('file', old.fileId)
          const localFileId = plan.slot(old.fileId)
          if (oldSlots.has(fileId) || oldSlots.has(localFileId)) invalid()
          file.localFileId = localFileId
          files.push({ fileId, localFileId, state: 'verified' })
        }
      } else {
        if (row.files.length) invalid()
        if (source.kind === 'external') {
          // Preserve the historical check time, but never trust it on this host.
          const { alias } = plan.after('source', sourceId)
          external.push({ source: { alias, version }, needsReview: true })
        }
      }
      // Duplicate suggestions are live space-local queries, not history.
      sources.push({ sourceId, version, parentVersion, note, createdAt, source, files })
    }
    if (byFile.size !== verified.size) invalid()
    return { sources, external }
  } catch {
    invalid()
  }
}
