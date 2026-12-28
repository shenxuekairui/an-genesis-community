import type { PoolClient } from 'pg'
import { hasRejectionPins, rejectionPins } from '../records/rejection-dependencies.ts'
import { hasReportHistory } from '../records/report-dependencies.ts'
import { stale } from '../records/store.ts'

type Blocker = 'recordChanged' | 'sampleChanged' | 'referenced'

// The caller verifies receipts and the latest live group under the account lock.
// Recheck at compensation time. Never accept a list of targets from the client.
export async function undoDependencies(db: PoolClient, batchId: string, ordinal: number, historical = false): Promise<Blocker[]> {
  const check = await prepareUndoDependencies(db)
  return check(batchId, ordinal, historical)
}

// A K7 pass may check many compensated groups while holding the same account
// lock. Reuse the verified schema only within that pass, never across requests.
export async function prepareUndoDependencies(db: PoolClient) {
  // A continuation owns its measurements but not the shared record. The
  // analysis_inputs checks below already cover every pinned analysis input.
  const reports = await hasReportHistory(db) ? `
      OR EXISTS (SELECT FROM owned JOIN report_pins USING(space_id,record_id))
      OR EXISTS (SELECT FROM members JOIN report_pins USING(space_id,measurement_id))` : ''
  const rejections = await hasRejectionPins(db) ? `
      OR EXISTS (SELECT FROM owned JOIN (${rejectionPins}) d USING(space_id,record_id))` : ''
  return (batchId: string, ordinal: number, historical: boolean) =>
    inspectDependencies(db, batchId, ordinal, historical, reports + rejections)
}

async function inspectDependencies(db: PoolClient, batchId: string, ordinal: number, historical: boolean, history: string) {
  const { rows: [flags] } = await db.query<Record<Blocker, boolean>>(`WITH selected AS (
      SELECT * FROM batch_groups WHERE space_id=current_space() AND batch_id=$1 AND ordinal=$2
    ), members AS (
      SELECT b.* FROM selected g JOIN batch_rows b USING(space_id,batch_id,ordinal)
    ), anchors AS (
      SELECT b.space_id,b.run_id,x.record_id,b.use_event_id,true AS owns_run
      FROM members b JOIN runs x ON (x.space_id,x.id)=(b.space_id,b.run_id)
      UNION ALL
      SELECT space_id,reading_run_id,reading_record_id,NULL::uuid,ordinal=1
      FROM selected WHERE row_kind='reading'
    ), owned AS (
      SELECT * FROM anchors WHERE owns_run
    ), samples AS (
      SELECT space_id,sample_id FROM members WHERE row_kind='sample'
    )
    SELECT EXISTS (
      SELECT FROM anchors a
      LEFT JOIN records r ON (r.space_id,r.id)=(a.space_id,a.record_id)
      LEFT JOIN revisions v ON (v.space_id,v.record_id,v.version)=(a.space_id,a.record_id,1)
      LEFT JOIN runs x ON (x.space_id,x.id,x.record_id)=(a.space_id,a.run_id,a.record_id)
      WHERE (a.owns_run OR NOT $3::boolean) AND (
        r.version IS DISTINCT FROM 1 OR EXISTS (SELECT FROM trash_entries t
          WHERE t.space_id=a.space_id AND t.kind='record' AND t.object_id=a.record_id)
        OR v.snapshot IS DISTINCT FROM r.snapshot OR v.field_bindings IS NOT NULL
        OR v.snapshot->>'runId' IS DISTINCT FROM a.run_id::text
        OR v.snapshot->>'execution' IS DISTINCT FROM x.execution)
    ) AS "recordChanged", EXISTS (
      SELECT FROM samples JOIN sample_states s USING(space_id,sample_id) WHERE s.version>1
    ) AS "sampleChanged", (
      -- Splitting or combining a sample need not advance the parent version.
      EXISTS (SELECT FROM samples JOIN sample_parents USING(space_id,sample_id))
      OR EXISTS (SELECT FROM samples JOIN run_samples USING(space_id,sample_id))
      OR EXISTS (SELECT FROM samples JOIN measurements USING(space_id,sample_id))
      -- A continuation removes only its own readings. Other readings and
      -- dependencies on the shared run survive. Include hidden analyses too.
      OR EXISTS (SELECT FROM members b JOIN analysis_inputs i
        ON (i.space_id,i.input_id)=(b.space_id,b.measurement_id) WHERE i.kind='measurement')
      OR EXISTS (SELECT FROM owned JOIN analysis_inputs USING(space_id,record_id))${history}
      OR EXISTS (SELECT FROM owned a JOIN record_links l ON (l.space_id,l.target_id)=(a.space_id,a.record_id))
      OR EXISTS (SELECT FROM owned JOIN workflow_pins USING(space_id,record_id))
      OR EXISTS (SELECT FROM owned JOIN markdown_previews USING(space_id,record_id))
      OR EXISTS (SELECT FROM owned JOIN folder_records f USING(space_id,record_id)
        JOIN folders d ON (d.space_id,d.id)=(f.space_id,f.folder_id) WHERE NOT d.removed)
      OR EXISTS (SELECT FROM owned a JOIN model_jobs j ON j.space_id=a.space_id
        WHERE j.status IN ('running','succeeded')
          AND j.target_versions @> jsonb_build_array(jsonb_build_object('recordId',a.record_id)))
      -- Exempt only the original per-row input event, never another use
      -- of the same sample. Earlier compensated readings retain their IDs.
      OR EXISTS (SELECT FROM owned a JOIN run_samples u USING(space_id,record_id)
        WHERE u.event_id IS DISTINCT FROM a.use_event_id)
      OR EXISTS (SELECT FROM owned JOIN measurements m USING(space_id,record_id)
        WHERE NOT EXISTS (SELECT FROM batch_rows b
          WHERE (b.space_id,b.batch_id,b.measurement_id)=(m.space_id,$1,m.measurement_id)))
    ) AS referenced FROM selected`, [batchId, ordinal, historical])
  if (!flags) throw stale()
  const reasons: Blocker[] = []
  if (flags.recordChanged) reasons.push('recordChanged')
  if (flags.sampleChanged) reasons.push('sampleChanged')
  if (flags.referenced) reasons.push('referenced')
  return reasons
}
