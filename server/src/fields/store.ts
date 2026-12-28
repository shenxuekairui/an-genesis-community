import type { PoolClient } from 'pg'
import { isFieldPage, type FieldPage, type FieldQuery } from '../../../contracts/field-catalog.ts'
import { isFieldVersion, type FieldVersion, type WriteField } from '../../../contracts/field-definition.ts'
import { Failure } from '../identity/service.ts'
import { invalid, missing, type Context } from '../records/store.ts'
import { defineField } from './versions.ts'

export async function listFields(db: PoolClient, query: FieldQuery) {
  const size = Number(query.limit ?? '50')
  if (!Number.isInteger(size) || size < 1 || size > 100) throw invalid()
  const { rows } = await db.query<FieldPage['items'][number]>(`SELECT DISTINCT ON (field_id)
      field_id AS "fieldId", field_version_id AS "fieldVersionId", version,
      definition->>'label' AS label, definition->>'meaning' AS meaning,
      definition->>'subject' AS subject, definition->>'method' AS method, definition->>'role' AS role
    FROM field_versions WHERE space_id=current_space() AND ($1::uuid IS NULL OR field_id>$1)
    ORDER BY field_id, version DESC LIMIT $2`, [query.after ?? null, size + 1])
  const items = rows.slice(0, size)
  const page = { items, next: rows.length > size ? items[size - 1]!.fieldId : null }
  if (!isFieldPage(page)) throw new Error('INVALID_FIELD_HISTORY')
  return page
}

export async function readField(db: PoolClient, key: string, version?: number) {
  if (version !== undefined && (!Number.isInteger(version) || version < 1 || version > 2147483647)) throw invalid()
  const { rows: [row] } = await db.query<FieldVersion>(`SELECT field_id AS "fieldId", field_version_id AS "fieldVersionId",
    version, definition FROM field_versions WHERE space_id=current_space() AND field_id=$1
    AND ($2::int IS NULL OR version=$2) ORDER BY version DESC LIMIT 1`, [key, version])
  if (!row) throw missing()
  if (!isFieldVersion(row)) throw new Error('INVALID_FIELD_HISTORY')
  return row
}

// Called only inside the common authenticated account lock and command.
export async function saveField(ctx: Context, input: WriteField) {
  const previous = 'fieldId' in input ? await readField(ctx.db, input.fieldId) : null
  const baseline = 'baseVersion' in input ? input.baseVersion : 0
  if (previous && previous.version !== baseline) {
    throw new Failure(409, 'VERSION_CONFLICT', {
      targetId: previous.fieldId, baseVersion: baseline, currentVersion: previous.version,
      current: previous, base: baseline < previous.version ? await readField(ctx.db, previous.fieldId, baseline) : null,
      actions: ['reload', 'save-as'],
    })
  }
  let next: FieldVersion
  try { next = defineField(previous, baseline, input.definition) } catch (error) {
    if (error instanceof Error && ['NEW_FIELD_REQUIRED', 'INVALID_FIELD'].includes(error.message)) throw invalid()
    throw error
  }
  await ctx.db.query(`INSERT INTO field_versions
      (space_id,field_id,version,field_version_id,author_id,operation_id,definition)
    VALUES(current_space(),$1,$2,$3,$4,$5,$6)`,
  [next.fieldId, next.version, next.fieldVersionId, ctx.actor.id, ctx.operation, next.definition])
  return next
}
