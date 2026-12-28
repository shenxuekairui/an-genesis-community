import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { templateVersion, type TemplateVersion } from '../../../contracts/template-version.ts'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { id } from '../../../contracts/identity.ts'
import { isTemplateHistory } from '../templates/versions.ts'
import type { planRestoreIds } from './restore-ids.ts'

const templateRow = T.Object({
  authorId: id, operationId: id, snapshot: templateVersion,
  committedAt: T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' }),
}, { additionalProperties: false })
type Row = Static<typeof templateRow>
type Plan = ReturnType<typeof planRestoreIds>

export async function readBackupTemplates(db: PoolClient) {
  const { rows } = await db.query<Row>(`SELECT author_id AS "authorId", operation_id AS "operationId",
      to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt", snapshot
    FROM template_versions WHERE space_id=current_space() ORDER BY template_id,version`)
  return rows
}

// Rebind only against the already verified and remapped definitions, never
// against the latest field head or an unverified layout supplied by the client.
export function remapTemplates(plan: Plan, rows: readonly Row[], fields: readonly { snapshot: FieldVersion }[]): Row[] {
  const definitions = new Map(fields.map(({ snapshot }) => [snapshot.fieldVersionId, snapshot]))
  const groups = new Map<string, TemplateVersion[]>()
  const mapped = rows.map(row => {
    if (!Check(templateRow, row)) throw new Error('INVALID_TEMPLATE_HISTORY')
    const { authorId, operationId, committedAt } = row
    const snapshot = structuredClone(row.snapshot)
    snapshot.templateId = plan.remap('template', snapshot.templateId)
    for (const pin of snapshot.pins) {
      pin.fieldId = plan.remap('field', pin.fieldId)
      pin.fieldVersionId = plan.privateId('fieldVersion', pin.fieldVersionId)
    }
    const history = groups.get(snapshot.templateId) ?? []
    history.push(snapshot)
    groups.set(snapshot.templateId, history)
    return {
      snapshot, authorId: plan.remap('actor', authorId),
      operationId: plan.privateId('operation', operationId), committedAt,
    }
  })
  for (const history of groups.values()) {
    if (!isTemplateHistory(history, definitions)) throw new Error('INVALID_TEMPLATE_HISTORY')
  }
  return mapped
}

export async function publishTemplates(db: PoolClient, rows: readonly Row[], signal: AbortSignal) {
  for (const { snapshot, authorId, operationId, committedAt } of rows) {
    signal.throwIfAborted()
    await db.query(`INSERT INTO template_versions
      (space_id,template_id,version,author_id,operation_id,committed_at,snapshot)
      VALUES(current_space(),$1,$2,$3,$4,$5,$6)`,
    [snapshot.templateId, snapshot.version, authorId, operationId, committedAt, snapshot])
  }
}
