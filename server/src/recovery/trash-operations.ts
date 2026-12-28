import type { PoolClient } from 'pg'
import { inspectTrashHolds } from './trash-impact.ts'

// A retired operation keeps (space_id,operation_id)
// occupied with a non-HTTP route, never an empty key slot or the old payload.
// The application role cannot update operations. No plan authorizes erasure.
export const retiredOperation = { route: 'RETIRED', payload: {}, result: {} } as const

// Run under the same authorized account lock as the impact check. Select
// operation IDs only, never return the note, file name or external locator.
// Imported histories have no original write receipts. If a receipt does
// exist, its revision and the whole result group must agree.
export async function planRetiredOperations(db: PoolClient, trashId: string) {
  const current = await inspectTrashHolds(db, trashId)
  return checkedOperations(db, current)
}

export async function checkedOperations(db: PoolClient, { target, holds, trashId }: Awaited<ReturnType<typeof inspectTrashHolds>>) {
  if (holds.length) throw new Error('TRASH_PROTECTED')
  const { rows } = await db.query<{ key: string, valid: boolean }>(`
    WITH handles AS (
      SELECT $3::text AS handle
      UNION SELECT result->>'trashId' FROM operations WHERE space_id=current_space()
        AND ((result#>>'{target,kind}'=$1 AND result#>>'{target,id}'=$2::uuid::text)
          OR (route='POST /trash' AND payload#>>'{preview,target,kind}'=$1
            AND payload#>>'{preview,target,id}'=$2::uuid::text))
    ), candidates AS (
      SELECT o.operation_id, o.route, o.result, o.payload, r.id AS revision, r.version, r.action, r.restores, r.undoes,
        CASE WHEN o.result ? 'items' THEN
          CASE WHEN jsonb_typeof(o.result->'items')='array' THEN
            CASE WHEN jsonb_array_length(o.result->'items')=1 THEN o.result->'items'->0 END END
          ELSE o.result END AS receipt
      FROM operations o LEFT JOIN revisions r ON r.space_id=o.space_id AND $1='record'
        AND r.operation_id=o.operation_id AND r.record_id=$2
      WHERE o.space_id=current_space() AND (
        r.id IS NOT NULL
        OR ($1='source' AND (o.result->>'sourceId'=$2::uuid::text
          OR o.route='POST /sources/' || $2::uuid::text || '/versions'
          OR starts_with(o.route,'PUT /sources/' || $2::uuid::text || '/files/')))
        -- A folder move names the record but writes no record revision.
        -- Keep that receipt for safe replay. Do not exempt malformed moves
        -- or mask any independent revision, batch or trash match.
        OR ($1='record' AND ((o.result->>'recordId'=$2::uuid::text AND (
          o.route='POST /api/v1/folders/move' AND o.payload->>'recordId'=$2::uuid::text
          AND o.result->'moved'='true'::jsonb AND NOT (o.result ? 'revisionId')
          AND o.result#>>'{fromFolder,id}'=o.payload->>'fromFolderId'
          AND o.result#>>'{toFolder,id}'=o.payload->>'toFolderId') IS NOT TRUE)
          OR o.route='PATCH /api/v1/records/' || $2::uuid::text
          OR o.result->'items' @> jsonb_build_array(jsonb_build_object('recordId',$2::uuid))))
        OR (o.result#>>'{target,kind}'=$1 AND o.result#>>'{target,id}'=$2::uuid::text)
        OR (o.route='POST /trash' AND o.payload#>>'{preview,target,kind}'=$1
          AND o.payload#>>'{preview,target,id}'=$2::uuid::text)
        OR o.result->>'trashId' IN (SELECT handle FROM handles)
        OR o.route IN (SELECT 'POST /trash/' || handle || '/restore' FROM handles)
      )
    )
    SELECT operation_id AS key, CASE
      WHEN revision IS NOT NULL THEN receipt->>'revisionId'=revision::text
        AND receipt->>'recordId'=$2::uuid::text AND receipt->'version'=to_jsonb(version)
        AND ((route='POST /api/v1/records' AND version=1 AND action='create')
          OR (route='PATCH /api/v1/records/' || $2::uuid::text AND action IN ('edit','event'))
          OR (route='POST /api/v1/revisions/' || restores::text || '/restore' AND action='restore')
          OR (route='POST /api/v1/revisions/' || undoes::text || '/undo' AND action IN ('undo','compensate'))
          OR (result ? 'items' AND (route='POST /api/v1/record-commands'
            OR (action='reference' AND route ~ '^POST /api/v1/sources/[0-9a-f-]{36}/links$'))))
      WHEN result ? 'sourceId' THEN $1='source' AND EXISTS (
        SELECT FROM source_versions v WHERE v.space_id=current_space() AND v.source_id=$2
          AND result->'version'=to_jsonb(v.version)
          AND ((route='POST /sources' AND v.version=1)
            OR (route='POST /sources/' || $2::uuid::text || '/versions' AND v.version>1)
            OR EXISTS (SELECT FROM source_files f WHERE f.space_id=v.space_id AND f.source_id=v.source_id
              AND f.version=v.version AND route='PUT /sources/' || $2::uuid::text || '/files/' || f.file_id::text))
      )
      ELSE result->>'trashId' IS NOT NULL AND result#>>'{target,kind}'=$1 AND result#>>'{target,id}'=$2::uuid::text
        AND (result#>>'{target,version}')::int BETWEEN 1 AND $4
        AND (result->>'trashId'<>$3 OR (route='POST /trash' AND result#>'{target,version}'=to_jsonb($4::int)))
        AND ((route='POST /trash' AND payload#>'{preview,target}'=result->'target')
          OR (route='POST /trash/' || (result->>'trashId') || '/restore' AND result->'restored'='true'::jsonb
            AND NOT EXISTS (SELECT FROM operations m WHERE m.space_id=current_space() AND m.route='POST /trash'
              AND m.result->>'trashId'=c.result->>'trashId' AND m.result->'target' IS DISTINCT FROM c.result->'target')))
    END AS valid FROM candidates c ORDER BY operation_id`, [target.kind, target.id, trashId, target.version])
  if (rows.some(row => row.valid !== true)) throw new Error('INVALID_TRASH_OPERATIONS')
  return rows.map(row => row.key)
}
