import type { PoolClient } from 'pg'
import { useProjection } from '../lineage/run-samples.ts'
import type { BackupRevision } from './restore-records.ts'

// Run under the authenticated account lock as eln_app. Compare both directions
// in a single statement snapshot. No private row or database diagnostic escapes.
export async function verifyRestoreIndexes(db: PoolClient, revisions?: readonly BackupRevision[]): Promise<void> {
  try {
    const pins = revisions?.flatMap(row => row.evidence.map((pin, position) => ({
      revision_id: row.snapshot.revisionId, position, source_id: pin.sourceId,
      source_version: pin.version, locator: pin.locator ?? null,
    })))
    const { rows } = await db.query<{ valid: boolean }>(`
      WITH history AS (
        SELECT id, action, snapshot, operation_id,
          CASE WHEN action='event' THEN snapshot->'events'->(-1) END AS added
        FROM revisions WHERE space_id=current_space()
      ), expected_samples AS (
        SELECT e.event_id, m.role, p.n AS position, (p.row->>'sampleId')::uuid AS sample_id,
          (p.row->>'version')::int AS version
        FROM sample_events e CROSS JOIN LATERAL (VALUES
          ('output', e.snapshot->'outputs'),
          ('parent', CASE e.snapshot#>>'{command,action}'
            WHEN 'split' THEN jsonb_build_array(e.snapshot#>'{command,parent}')
            WHEN 'combine' THEN e.snapshot#>'{command,parents}' ELSE '[]'::jsonb END)
        ) AS m(role,pins)
        CROSS JOIN LATERAL jsonb_array_elements(m.pins) WITH ORDINALITY AS p(row,n)
        WHERE e.space_id=current_space()
      ), stored_samples AS (
        SELECT event_id,'output' AS role,position,sample_id,version FROM sample_states WHERE space_id=current_space()
        UNION ALL
        SELECT event_id,'parent',position,sample_id,version FROM sample_parents WHERE space_id=current_space()
      ), expected_links AS (
        -- A target can be both related and merged. K3 stores a set per revision.
        SELECT DISTINCT h.id, t.target::uuid
        FROM history h CROSS JOIN LATERAL jsonb_array_elements_text(
          (h.snapshot->'relatedIds') || (h.snapshot->'mergedIds') ||
          CASE WHEN h.snapshot->>'mergedInto' IS NULL THEN '[]'::jsonb
               ELSE jsonb_build_array(h.snapshot->'mergedInto') END
        ) AS t(target)
      ), actual_links AS (
        SELECT revision_id, target_id FROM record_links WHERE space_id=current_space()
      ), expected_events AS (
        -- Later snapshots repeat earlier events. Only the append owns a row.
        SELECT id, (added->>'id')::uuid, added->>'kind', added->'occurred',
          added->>'body', (added->>'recordedAt')::timestamptz
        FROM history WHERE action='event'
      ), actual_events AS (
        SELECT revision_id, id, kind, occurred, body, recorded_at
        FROM events WHERE space_id=current_space()
      ), expected_sources AS (
        SELECT h.id, p.category, (r.ord-1)::int, (r.pin->>'sourceId')::uuid,
          (r.pin->>'version')::int, r.pin->'locator'
        FROM history h
        CROSS JOIN LATERAL (VALUES
          ('record',h.snapshot->'sourceRefs'), ('event',h.added->'sourceRefs')
        ) AS p(category,refs)
        CROSS JOIN LATERAL jsonb_array_elements(p.refs) WITH ORDINALITY AS r(pin,ord)
      ), stored_sources AS (
        SELECT revision_id, usage, position, source_id, source_version, locator
        FROM record_sources WHERE space_id=current_space()
      ), actual_sources AS (
        SELECT * FROM stored_sources WHERE usage<>'evidence'
      ), expected_evidence AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS p(revision_id uuid, position int,
          source_id uuid, source_version int, locator jsonb)
      ), actual_evidence AS (
        SELECT revision_id, position, source_id, source_version, locator
        FROM stored_sources WHERE usage='evidence'
      ), local_edits AS (
        -- Imported revisions do not carry the original operation receipts.
        -- For a local edit, the retained request is independent of the index.
        SELECT h.id, o.payload->'evidence' AS evidence
        FROM history h JOIN operations o ON o.space_id=current_space() AND o.operation_id=h.operation_id
        WHERE h.action IN ('edit','event') AND o.result->>'revisionId'=h.id::text
      ), receipt_pins AS (
        SELECT e.id, (r.ord-1)::int, (r.pin->>'sourceId')::uuid, (r.pin->>'version')::int, r.pin->'locator'
        FROM local_edits e CROSS JOIN LATERAL jsonb_array_elements(e.evidence) WITH ORDINALITY AS r(pin,ord)
      ), local_pins AS (
        SELECT p.* FROM actual_evidence p JOIN local_edits e ON e.id=p.revision_id
      ), expected_steps AS (
        -- Workflow step and pin positions are both one-based.
        SELECT w.workflow_id, w.version, s.ord::int, p.ord::int,
          (p.pin->>'recordId')::uuid, (p.pin->>'version')::int
        FROM workflow_versions w
        CROSS JOIN LATERAL jsonb_array_elements(w.snapshot->'steps') WITH ORDINALITY AS s(step,ord)
        CROSS JOIN LATERAL jsonb_array_elements(s.step->'recordRefs') WITH ORDINALITY AS p(pin,ord)
        WHERE w.space_id=current_space()
      ), expected_runs AS (
        SELECT (snapshot->>'runId')::uuid, id, snapshot->>'execution'
        FROM records WHERE space_id=current_space() AND snapshot->>'execution' IN ('running','ended','aborted')
      ), actual_runs AS (
        SELECT id, record_id, execution FROM runs WHERE space_id=current_space()
      ), actual_steps AS (
        SELECT workflow_id, version, step_order, ref_order, record_id, record_version
        FROM workflow_pins WHERE space_id=current_space()
      )
      SELECT EXISTS (SELECT FROM spaces WHERE space_id=current_space())
        AND NOT EXISTS (TABLE expected_runs EXCEPT ALL TABLE actual_runs)
        AND NOT EXISTS (TABLE actual_runs EXCEPT ALL TABLE expected_runs)
        AND NOT EXISTS (TABLE expected_links EXCEPT ALL TABLE actual_links)
        AND NOT EXISTS (TABLE actual_links EXCEPT ALL TABLE expected_links)
        AND NOT EXISTS (TABLE expected_events EXCEPT ALL TABLE actual_events)
        AND NOT EXISTS (TABLE actual_events EXCEPT ALL TABLE expected_events)
        AND NOT EXISTS (TABLE expected_sources EXCEPT ALL TABLE actual_sources)
        AND NOT EXISTS (TABLE actual_sources EXCEPT ALL TABLE expected_sources)
        AND NOT EXISTS (TABLE expected_steps EXCEPT ALL TABLE actual_steps)
        AND NOT EXISTS (TABLE actual_steps EXCEPT ALL TABLE expected_steps)
        AND NOT EXISTS (
          SELECT FROM stored_sources WHERE locator IS NOT NULL AND jsonb_typeof(locator)<>'object'
        )
        AND ($1::jsonb IS NULL OR (
          NOT EXISTS (TABLE actual_evidence EXCEPT ALL TABLE expected_evidence)
          AND NOT EXISTS (TABLE expected_evidence EXCEPT ALL TABLE actual_evidence)
        ))
        AND NOT EXISTS (TABLE local_pins EXCEPT ALL TABLE receipt_pins)
        AND NOT EXISTS (TABLE receipt_pins EXCEPT ALL TABLE local_pins)
        -- A syntactically valid replacement value (or a missing group)
        -- must not override a saved local request. An imported revision
        -- has no receipt. Plan selections contain no client field values.
        AND NOT EXISTS (
          SELECT FROM revisions r JOIN operations o USING(space_id,operation_id)
          LEFT JOIN revisions p ON p.space_id=r.space_id AND p.record_id=r.record_id AND p.version=r.version-1
          WHERE r.space_id=current_space() AND o.result->>'revisionId'=r.id::text
            AND r.action IN ('create','edit','event') AND NOT (o.payload ? 'copyPlan')
            AND r.field_bindings IS DISTINCT FROM
              CASE WHEN o.payload ? 'bindings' THEN nullif(o.payload->'bindings','null'::jsonb)
                ELSE p.field_bindings END
        )
        AND NOT EXISTS (
          SELECT FROM field_versions f JOIN operations o USING(space_id,operation_id)
          WHERE f.space_id=current_space() AND o.route='POST /api/v1/field-definitions'
            AND (o.payload->'definition' IS DISTINCT FROM f.definition OR o.result IS DISTINCT FROM
              jsonb_build_object('fieldId',f.field_id,'fieldVersionId',f.field_version_id,
                'version',f.version,'definition',f.definition))
        )
        AND NOT EXISTS (
          SELECT FROM analysis_events e JOIN space_authors a ON (a.space_id,a.id)=(e.space_id,e.author_id)
          LEFT JOIN operations o ON (o.space_id,o.operation_id)=(e.space_id,e.operation_id)
          WHERE e.space_id=current_space() AND (a.account_id IS NOT NULL OR o.operation_id IS NOT NULL)
            AND (o.route IS DISTINCT FROM 'POST /api/v1/analysis-events' OR o.result IS DISTINCT FROM e.snapshot
              OR o.payload IS DISTINCT FROM CASE
                WHEN e.seq=1 THEN e.snapshot-ARRAY['analysisId','version','sequence']
                WHEN e.snapshot->>'action'='select' THEN e.snapshot-'sequence'
                ELSE e.snapshot-ARRAY['version','sequence'] END)
        )
        AND NOT EXISTS (
          SELECT FROM operations o LEFT JOIN analysis_events a USING(space_id,operation_id)
          WHERE o.space_id=current_space() AND o.route='POST /api/v1/analysis-events' AND a.analysis_id IS NULL
        )
        AND NOT EXISTS (
          SELECT FROM measurements m JOIN operations o USING(space_id,operation_id)
          WHERE m.space_id=current_space() AND (o.route<>'POST /api/v1/measurements'
            OR o.result IS DISTINCT FROM m.snapshot OR o.payload IS DISTINCT FROM (m.snapshot-'measurementId'))
        )
        AND NOT EXISTS (
          SELECT FROM operations o LEFT JOIN measurements m USING(space_id,operation_id)
          WHERE o.space_id=current_space() AND o.route='POST /api/v1/measurements' AND m.measurement_id IS NULL
        )
        AND NOT EXISTS (
          SELECT FROM run_samples u LEFT JOIN operations o USING(space_id,operation_id)
          JOIN revisions v ON (v.space_id,v.id)=(u.space_id,u.revision_id)
          WHERE u.space_id=current_space() AND (
            (v.record_id,v.version) IS DISTINCT FROM (u.record_id,u.record_version)
            OR v.snapshot->>'runId' IS DISTINCT FROM u.run_id::text
            OR (o.operation_id IS NOT NULL AND (o.route<>'POST /api/v1/run-samples'
              OR o.result IS DISTINCT FROM ${useProjection} OR o.payload IS DISTINCT FROM (o.result-'eventId'))))
        )
        AND NOT EXISTS (
          SELECT FROM operations o LEFT JOIN run_samples u USING(space_id,operation_id)
          WHERE o.space_id=current_space() AND o.route='POST /api/v1/run-samples' AND u.event_id IS NULL
        )
        AND NOT EXISTS (SELECT * FROM expected_samples EXCEPT ALL SELECT * FROM stored_samples)
        AND NOT EXISTS (SELECT * FROM stored_samples EXCEPT ALL SELECT * FROM expected_samples)
        AND NOT EXISTS (
          SELECT FROM operations o LEFT JOIN sample_events e USING(space_id,operation_id)
          WHERE o.space_id=current_space() AND o.route='POST /api/v1/sample-events' AND e.event_id IS NULL
        )
        AND NOT EXISTS (
          SELECT FROM sample_events e LEFT JOIN operations o USING(space_id,operation_id)
          WHERE e.space_id=current_space() AND (e.snapshot->>'eventId' IS DISTINCT FROM e.event_id::text
            OR (o.operation_id IS NOT NULL AND (o.result IS DISTINCT FROM e.snapshot
              OR o.payload IS DISTINCT FROM e.snapshot->'command')))
        )
        AND NOT EXISTS (
          SELECT FROM template_versions t JOIN operations o USING(space_id,operation_id)
          WHERE t.space_id=current_space() AND o.route='POST /api/v1/record-templates'
            AND o.result IS DISTINCT FROM t.snapshot
        )
        AND NOT EXISTS (
          SELECT FROM folder_records m JOIN folders f ON m.space_id=f.space_id AND m.folder_id=f.id
          WHERE m.space_id=current_space() AND (f.removed OR f.version=1)
        )
        AND NOT EXISTS (
          SELECT FROM revisions r JOIN revisions p ON r.space_id=p.space_id AND p.id IN (r.undoes,r.restores)
          WHERE r.space_id=current_space() AND (p.record_id<>r.record_id OR p.version>=r.version)
        )
        -- Also enforce dense evidence positions without a local receipt.
        AND NOT EXISTS (
          SELECT FROM stored_sources s JOIN history h ON h.id=s.revision_id
          WHERE s.usage='evidence' GROUP BY s.revision_id,h.action
          HAVING h.action NOT IN ('edit','event') OR min(s.position)<>0 OR max(s.position)<>count(*)-1
        ) AS valid`, [pins ? JSON.stringify(pins) : null])
    if (rows.length === 1 && rows[0]?.valid === true) return
  } catch {
    // PostgreSQL errors may quote a malformed value from a private snapshot.
  }
  throw new Error('INVALID_RESTORE_INDEXES')
}
