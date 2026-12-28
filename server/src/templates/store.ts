import type { PoolClient } from 'pg'
import { isFieldVersion, type FieldVersion } from '../../../contracts/field-definition.ts'
import { isTemplatePage, type TemplatePage, type TemplateQuery } from '../../../contracts/template-catalog.ts'
import {
  isTemplateVersion, isWriteTemplate, type TemplateVersion, type WriteTemplate,
} from '../../../contracts/template-version.ts'
import { Failure } from '../identity/service.ts'
import { invalid, missing, type Context } from '../records/store.ts'
import { defineTemplate } from './versions.ts'

export async function listTemplates(db: PoolClient, query: TemplateQuery) {
  const size = Number(query.limit ?? '50')
  if (!Number.isInteger(size) || size < 1 || size > 100) throw invalid()
  // Filtering before head selection would expose the last live version of
  // every removed template. Apply both visibility and page size afterwards.
  const { rows } = await db.query<TemplatePage['items'][number]>(`WITH heads AS (
      SELECT DISTINCT ON (template_id) template_id, version, snapshot
      FROM template_versions WHERE space_id=current_space() AND ($1::uuid IS NULL OR template_id>$1)
      ORDER BY template_id, version DESC
    )
    SELECT template_id AS "templateId", version, snapshot#>>'{content,title}' AS title, snapshot->'removed' AS removed
    FROM heads WHERE $2::boolean OR snapshot->'removed'='false'::jsonb
    ORDER BY template_id LIMIT $3`, [query.after ?? null, query.includeRemoved === 'true', size + 1])
  const items = rows.slice(0, size)
  const page = { items, next: rows.length > size ? items[size - 1]!.templateId : null }
  if (!isTemplatePage(page)) throw new Error('INVALID_TEMPLATE_HISTORY')
  return page
}

export async function readTemplate(db: PoolClient, key: string, version?: number) {
  if (version !== undefined && (!Number.isInteger(version) || version < 1 || version > 2147483647)) throw invalid()
  const { rows: [row] } = await db.query<{ version: number, snapshot: TemplateVersion }>(`SELECT version, snapshot
    FROM template_versions WHERE space_id=current_space() AND template_id=$1 AND ($2::int IS NULL OR version=$2)
    ORDER BY version DESC LIMIT 1`, [key, version])
  if (!row) throw missing()
  const { snapshot } = row
  if (!isTemplateVersion(snapshot) || snapshot.templateId !== key || snapshot.version !== row.version) {
    throw new Error('INVALID_TEMPLATE_HISTORY')
  }
  return snapshot
}

// A revision may switch units or drop slots. Resolve pins from both layouts
// in the same authorized transaction, including hidden and historical fields.
async function pinnedFields(db: PoolClient, head: TemplateVersion | null, input: WriteTemplate) {
  const ids = new Set(head?.pins.map(pin => pin.fieldVersionId))
  if (input.action !== 'remove') for (const pin of input.pins) ids.add(pin.fieldVersionId)
  const fields = new Map<string, FieldVersion>()
  if (!ids.size) return fields
  const { rows } = await db.query<FieldVersion>(`SELECT field_id AS "fieldId", field_version_id AS "fieldVersionId",
    version, definition FROM field_versions WHERE space_id=current_space() AND field_version_id=ANY($1::uuid[])`,
  [[...ids]])
  for (const row of rows) {
    if (!isFieldVersion(row)) throw new Error('INVALID_FIELD_HISTORY')
    fields.set(row.fieldVersionId, row)
  }
  return fields
}

// The common command wrapper holds the account lock and owns replay.
export async function saveTemplate(ctx: Context, input: WriteTemplate) {
  if (!isWriteTemplate(input)) throw invalid()
  const head = input.action === 'create' ? null : await readTemplate(ctx.db, input.templateId)
  const baseline = input.action === 'create' ? 0 : input.baseVersion
  if (head && (head.version !== baseline || head.removed)) {
    throw new Failure(409, 'VERSION_CONFLICT', {
      targetId: head.templateId, baseVersion: baseline, currentVersion: head.version, current: head,
      base: baseline < head.version ? await readTemplate(ctx.db, head.templateId, baseline) : null,
      actions: ['reload', 'save-as'],
    })
  }
  const fields = await pinnedFields(ctx.db, head, input)
  let next: TemplateVersion
  try { next = defineTemplate(head, input, fields) } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_TEMPLATE') throw invalid()
    throw error
  }
  await ctx.db.query(`INSERT INTO template_versions
      (space_id,template_id,version,author_id,operation_id,snapshot)
    VALUES(current_space(),$1,$2,$3,$4,$5)`,
  [next.templateId, next.version, ctx.actor.id, ctx.operation, next])
  return next
}
