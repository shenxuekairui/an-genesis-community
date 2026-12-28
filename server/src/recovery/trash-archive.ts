import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { planRestoreIds } from './restore-ids.ts'

const entry = T.Object({
  kind: T.Union([T.Literal('record'), T.Literal('source')]),
  objectId: id,
  version: T.Integer({ minimum: 1, maximum: 2147483647 }),
  deletedAt: T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{6}Z$' }),
}, { additionalProperties: false })

export type BackupTrash = Static<typeof entry>
type Heads = {
  records: readonly { recordId: string, version: number }[]
  sources: readonly { sourceId: string, version: number }[]
}

function invalid(): never { throw new Error('INVALID_RESTORE_TRASH') }

// Trash membership refers to the current head. Handles and operation
// keys belong to the issuing host and cannot be replayed on the target.
export function remapTrash(rows: unknown, heads: Heads, plan: ReturnType<typeof planRestoreIds>): BackupTrash[] {
  try {
    if (!Array.isArray(rows) || rows.length > heads.records.length + heads.sources.length) invalid()
    const versions = new Map<string, number>()
    function add(kind: BackupTrash['kind'], key: string, version: number) {
      const name = kind + '/' + key
      if (versions.has(name)) invalid()
      versions.set(name, version)
    }
    for (const head of heads.records) add('record', head.recordId, head.version)
    for (const head of heads.sources) add('source', head.sourceId, head.version)

    const mapped: BackupTrash[] = []
    for (const input of rows) {
      const row: unknown = structuredClone(input)
      if (!Check(entry, row)) invalid()
      const { kind, objectId, version, deletedAt } = row
      const name = kind + '/' + objectId
      if (versions.get(name) !== version) invalid()
      // Consume each matching head once, without conflating namespaces.
      versions.delete(name)
      // Round-trip the calendar portion only, preserving all six digits.
      const ms = deletedAt.slice(0, 23) + 'Z'
      if (deletedAt.startsWith('0000-') || new Date(ms).toISOString() !== ms) invalid()
      mapped.push({ kind, objectId: plan.remap(kind, objectId), version, deletedAt })
    }
    return mapped
  } catch { invalid() }
}
