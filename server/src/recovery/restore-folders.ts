import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { folder, type Folder } from '../../../contracts/catalog.ts'
import type { planRestoreIds } from './restore-ids.ts'

type Plan = ReturnType<typeof planRestoreIds>
function invalid(): never { throw new Error('INVALID_RESTORE_FOLDERS') }

// Only inside an already authorized, account-locked backup transaction.
// Unlike the normal folder list, the backup must retain removed folders.
export async function readBackupFolders(db: PoolClient): Promise<Folder[]> {
  const { rows } = await db.query<Folder>(`SELECT f.id, f.kind, f.label, f.version, f.removed,
    ARRAY(SELECT m.record_id FROM folder_records m
      WHERE m.space_id=f.space_id AND m.folder_id=f.id ORDER BY m.record_id) AS "recordIds"
    FROM folders f WHERE f.space_id=current_space() ORDER BY f.id`)
  return rows
}

// The plan includes all records, including archived ones. A missing member
// invalidates the entire restore instead of silently shrinking the folder.
export function remapFolders(plan: Plan, input: readonly Folder[]): Folder[] {
  try {
    if (!Array.isArray(input) || input.length !== plan.count('folder')) invalid()
    const seen = new Set<string>()
    const mapped: Folder[] = []
    for (const item of input) {
      const row: Folder = structuredClone(item)
      // JSON Schema limits count Unicode code points. Measure supplementary
      // characters once and return the exact original label, including spaces.
      if (typeof row.label !== 'string' || !row.label.trim() || /[\u0000\ud800-\udfff]/u.test(row.label) ||
          !Check(folder, { ...row, label: row.label.replace(/[\u{10000}-\u{10ffff}]/gu, '_') }) ||
          seen.has(row.id) || row.version > 2147483647 ||
          (row.removed && row.version === 1) ||
          ((row.removed || row.version === 1) && row.recordIds.length > 0)) invalid()
      seen.add(row.id)
      mapped.push({
        ...row, id: plan.remap('folder', row.id),
        recordIds: row.recordIds.map(id => plan.remap('record', id)).sort(),
      })
    }
    return mapped
  } catch { invalid() }
}
