import type { PoolClient } from 'pg'

// The schema-013 upgrade drill must still work without these tables.
export async function hasRejections(db: PoolClient) {
  const { rows: [schema] } = await db.query<{ present: number }>(`SELECT num_nonnulls(
    to_regclass('review_rejections'),to_regclass('review_rejection_undos')) AS present`)
  if (schema?.present === 0) return false
  if (schema?.present !== 2) throw new Error('INVALID_RESTORE_INDEXES')
  return true
}

// A reversal reopens a candidate. It never removes the decision or the
// evidence it relied on. Keep source-only decisions and restored decisions
// (no job or suggestion ID), even when another pin is temporarily hidden.
export const rejectionPins = `
  SELECT d.space_id,d.id,d.operation_id,d.basis->'sourceRefs' AS sources,
    d.basis->'targetRef' <> 'null'::jsonb AS targeted,
    (d.basis#>>'{targetRef,recordId}')::uuid AS record_id,
    (d.basis#>>'{targetRef,version}')::int AS version
  FROM review_rejections d WHERE d.space_id=current_space()`

// Check physical history, not the visible latest version. Never treat a
// broken pin as permission to undo a group or erase its remaining evidence.
export async function hasRejectionPins(db: PoolClient) {
  if (!await hasRejections(db)) return false
  const { rows: [check] } = await db.query<{ valid: boolean }>(`SELECT NOT EXISTS (
    SELECT FROM (${rejectionPins}) p
    WHERE (p.targeted AND NOT EXISTS (
      SELECT FROM revisions v WHERE (v.space_id,v.record_id,v.version)=(p.space_id,p.record_id,p.version)))
      OR EXISTS (SELECT FROM jsonb_array_elements(p.sources) AS s(ref) WHERE NOT EXISTS (
        SELECT FROM source_versions v WHERE (v.space_id,v.source_id,v.version)=
          (p.space_id,(s.ref->>'sourceId')::uuid,(s.ref->>'version')::int)))
  ) AS valid`)
  if (check?.valid !== true) throw new Error('INVALID_RESTORE_INDEXES')
  return true
}
