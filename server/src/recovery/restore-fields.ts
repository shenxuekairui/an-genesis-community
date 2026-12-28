import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { fieldVersion, type FieldVersion } from '../../../contracts/field-definition.ts'
import { id } from '../../../contracts/identity.ts'
import { isFieldHistory } from '../fields/versions.ts'
import type { planRestoreIds } from './restore-ids.ts'

const fieldRow = T.Object({
  authorId: id, operationId: id, snapshot: fieldVersion,
  committedAt: T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' }),
}, { additionalProperties: false })
type Row = Static<typeof fieldRow>
type Plan = ReturnType<typeof planRestoreIds>

export async function readBackupFields(db: PoolClient) {
  const { rows } = await db.query<Row>(`SELECT author_id AS "authorId", operation_id AS "operationId",
      to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt",
      jsonb_build_object('fieldId',field_id,'fieldVersionId',field_version_id,
        'version',version,'definition',definition) AS snapshot
    FROM field_versions WHERE space_id=current_space() ORDER BY field_id,version`)
  return rows
}

export function remapFields(plan: Plan, rows: readonly Row[]): Row[] {
  const groups = new Map<string, FieldVersion[]>()
  const mapped = rows.map(row => {
    if (!Check(fieldRow, row)) throw new Error('INVALID_FIELD_HISTORY')
    const { snapshot, authorId, operationId, committedAt } = row
    const fieldId = plan.remap('field', snapshot.fieldId)
    const fieldVersionId = plan.privateId('fieldVersion', snapshot.fieldVersionId)
    const next = { ...structuredClone(snapshot), fieldId, fieldVersionId }
    const history = groups.get(fieldId) ?? []
    history.push(next)
    groups.set(fieldId, history)
    return {
      snapshot: next, authorId: plan.remap('actor', authorId),
      operationId: plan.privateId('operation', operationId), committedAt,
    }
  })
  for (const history of groups.values()) {
    if (!isFieldHistory(history)) throw new Error('INVALID_FIELD_HISTORY')
  }
  return mapped
}

export async function publishFields(db: PoolClient, rows: readonly Row[], signal: AbortSignal) {
  for (const { snapshot, authorId, operationId, committedAt } of rows) {
    signal.throwIfAborted()
    await db.query(`INSERT INTO field_versions
      (space_id,field_id,version,field_version_id,author_id,operation_id,committed_at,definition)
      VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7)`,
    [snapshot.fieldId, snapshot.version, snapshot.fieldVersionId, authorId, operationId, committedAt, snapshot.definition])
  }
}
