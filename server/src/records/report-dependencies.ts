import type { PoolClient } from 'pg'

// 026 and older upgrade drills have no report tables. Do not mask a
// permission failure, a partially installed 027 or a damaged index as empty.
export async function hasReportHistory(db: PoolClient) {
  const { rows: [schema] } = await db.query<{ present: number }>(`SELECT num_nonnulls(
    to_regclass('report_baselines'),to_regclass('report_revisions'),to_regclass('report_pins')) AS present`)
  if (schema?.present === 0) return false
  if (schema?.present !== 3) throw new Error('INVALID_RESTORE_INDEXES')

  // Validate both directions before relying on any negative lookup for undo
  // or purge. Keep hidden history and never fetch the user's report prose.
  const { rows: [check] } = await db.query<{ valid: boolean }>(`WITH expected AS (
      SELECT b.space_id,b.report_id,t.n::int AS position,t.pin
      FROM report_baselines b CROSS JOIN LATERAL jsonb_array_elements(b.targets) WITH ORDINALITY AS t(pin,n)
      WHERE b.space_id=current_space()
    ), actual AS (
      SELECT * FROM report_pins WHERE space_id=current_space()
    )
    SELECT NOT EXISTS (
      SELECT FROM expected t FULL JOIN actual p USING(space_id,report_id,position)
      WHERE p.code IS NULL OR t.pin IS NULL OR
        (p.code,p.record_id::text,p.revision_id::text,p.measurement_id::text,
          p.analysis_id::text,p.sequence::text,p.selected_version::text)
        IS DISTINCT FROM (t.pin->>'code',t.pin#>>'{record,recordId}',t.pin#>>'{record,revisionId}',
          t.pin->>'measurementId',t.pin->>'analysisId',t.pin->>'sequence',t.pin->>'selectedVersion')
    ) AND NOT EXISTS (
      SELECT FROM report_baselines b WHERE b.space_id=current_space() AND NOT EXISTS (
        SELECT FROM report_revisions v WHERE (v.space_id,v.report_id,v.version)=(b.space_id,b.report_id,1))
    ) AS valid`)
  if (check?.valid !== true) throw new Error('INVALID_RESTORE_INDEXES')
  return true
}

// R and M pin revisions directly. A pins an event prefix (not a scientific
// version). All revisions retain the inputs of event 1, even with no choice
// yet. Use the physical index, including temporarily hidden dependencies.
export const reportRevisionRefs = `
  SELECT space_id,report_id,record_id,revision_id FROM report_pins
    WHERE space_id=current_space() AND revision_id IS NOT NULL
  UNION ALL
  SELECT p.space_id,p.report_id,i.record_id,i.revision_id
    FROM report_pins p JOIN analysis_events e
      ON (e.space_id,e.analysis_id,e.seq)=(p.space_id,p.analysis_id,p.sequence)
    JOIN analysis_inputs i ON (i.space_id,i.analysis_id)=(e.space_id,e.analysis_id)
    WHERE p.space_id=current_space() AND p.analysis_id IS NOT NULL`
