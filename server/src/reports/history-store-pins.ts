import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import type { RecordReceipt } from '../../../contracts/records.ts'
import { missing } from '../records/store.ts'
import type { ReportAccess, ReportTarget } from './history.ts'

// A server-issued preview projects the very same columns as a saved index.
const pinColumns = `n::int AS position,p->>'code' AS code,
      (p#>>'{record,recordId}')::uuid AS record_id,(p#>>'{record,revisionId}')::uuid AS revision_id,
      (p->>'measurementId')::uuid AS measurement_id,(p->>'analysisId')::uuid AS analysis_id,
      (p->>'sequence')::int AS sequence,(p->>'selectedVersion')::int AS selected_version`

// Also usable after K7 has inserted the remapped baseline. Live visibility
// is checked separately: a backup can legitimately include hidden history.
export async function insertReportPins(db: PoolClient, reportId: string, count: number) {
  const result = await db.query(`INSERT INTO report_pins(space_id,report_id,position,code,
      record_id,revision_id,measurement_id,analysis_id,sequence,selected_version)
    SELECT current_space(),b.report_id,${pinColumns}
    FROM report_baselines b CROSS JOIN LATERAL jsonb_array_elements(b.targets) WITH ORDINALITY AS t(p,n)
    WHERE b.space_id=current_space() AND b.report_id=$1 ORDER BY n`, [reportId])
  if (!count || result.rowCount !== count) throw missing()
}

type PinRow = {
  position: number, code: string,
  record_id: string | null, revision_id: string | null, measurement_id: string | null,
  analysis_id: string | null, sequence: number | null, selected_version: number | null,
  record_version: number | null, run_id: string | null, measured: RecordReceipt | null,
  visible_sequence: number | null, choice: number | null,
}

// Saved reports must still resolve their independent retention index. For a
// transient preview only the server's cached targets can supply this relation.
const retained = 'SELECT * FROM report_pins WHERE space_id=current_space() AND report_id=$3'
const transient = `SELECT current_space() AS space_id,${pinColumns}
    FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS t(p,n) WHERE current_space() IS NOT NULL`

// Never discard a single hidden pin and return a subset.
// Run inputs may refer to an older revision than the R citation. Check those
// revisions and their sources too, including events inherited from prior edits.
const resolve = (saved: boolean) => `WITH pins AS (
    ${saved ? retained : transient}
      AND current_space()=$1::uuid AND current_user='eln_app'
      AND EXISTS (SELECT FROM space_authors WHERE space_id=current_space() AND account_id=$2)
  ), inputs AS (
    SELECT i.* FROM analysis_inputs i JOIN pins p USING(space_id,analysis_id)
  ), refs AS (
    SELECT record_id,revision_id FROM pins WHERE record_id IS NOT NULL
    UNION SELECT record_id,revision_id FROM inputs
  ), history AS (
    SELECT r.record_id,r.id AS revision_id,r.version,r.snapshot->>'runId' AS run_id
    FROM refs f JOIN revisions r ON (r.record_id,r.id)=(f.record_id,f.revision_id)
    WHERE r.space_id=current_space() AND NOT is_trashed('record',r.record_id)
      AND NOT EXISTS (SELECT FROM record_sources s WHERE s.space_id=r.space_id
        AND s.revision_id=r.id AND is_trashed('source',s.source_id))
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(r.snapshot->'events') e
        CROSS JOIN LATERAL jsonb_array_elements(e->'sourceRefs') ref
        WHERE is_trashed('source',(ref->>'sourceId')::uuid))
  ), analyses AS (
    SELECT p.analysis_id,e.seq, (SELECT s.version FROM analysis_events s
      WHERE (s.space_id,s.analysis_id)=(p.space_id,p.analysis_id) AND s.seq<=p.sequence
        AND s.snapshot->>'action'='select' ORDER BY s.seq DESC LIMIT 1) AS choice
    FROM pins p JOIN visible_analyses v USING(space_id,analysis_id)
    JOIN analysis_events e ON (e.space_id,e.analysis_id,e.seq)=(p.space_id,p.analysis_id,p.sequence)
  )
  SELECT p.position,p.code,p.record_id,p.revision_id,p.measurement_id,p.analysis_id,p.sequence,p.selected_version,
    h.version AS record_version,h.run_id,m.snapshot->'record' AS measured,a.seq AS visible_sequence,a.choice
  FROM pins p LEFT JOIN history h USING(record_id,revision_id)
  LEFT JOIN measurements m ON (m.space_id,m.measurement_id,m.record_id,m.revision_id)=
    (p.space_id,p.measurement_id,p.record_id,p.revision_id) AND NOT is_trashed('measurement',m.measurement_id)
  LEFT JOIN analyses a ON a.analysis_id=p.analysis_id
  WHERE NOT EXISTS (
    SELECT FROM inputs i LEFT JOIN history v USING(record_id,revision_id)
    WHERE v.revision_id IS NULL OR NOT EXISTS (
      SELECT FROM pins owner JOIN history head USING(record_id,revision_id)
      WHERE owner.record_id=i.record_id AND (
        (i.kind='measurement' AND owner.measurement_id=i.input_id AND owner.revision_id=i.revision_id)
        OR (i.kind='run' AND owner.measurement_id IS NULL AND head.version>=v.version
          AND head.run_id=i.input_id::text AND v.run_id=head.run_id))))
  ORDER BY p.position`

// The caller must compare the entire reconstructed array with its frozen
// targets. In particular, a missing trailing row is not OK.
export async function visibleReportTargets({ db, actor }: ReportAccess, source: string | readonly ReportTarget[]) {
  const saved = typeof source === 'string'
  const { rows } = await db.query<PinRow>(resolve(saved),
    [actor.spaceId, actor.id, saved ? source : JSON.stringify(source)])
  if (!rows.length || rows.length > 4096) return null
  const targets: ReportTarget[] = []
  for (const [i, p] of rows.entries()) {
    if (p.position !== i + 1) return null
    const { code, record_id: recordId, revision_id: revisionId, measurement_id: measurementId,
      analysis_id: analysisId, sequence, selected_version: selectedVersion, record_version: version } = p
    if (analysisId !== null) {
      if (recordId !== null || revisionId !== null || measurementId !== null ||
          sequence === null || sequence !== p.visible_sequence || selectedVersion !== p.choice) return null
      targets.push({ code, kind: 'analysis', analysisId, sequence, selectedVersion })
    } else {
      if (sequence !== null || selectedVersion !== null || !recordId || !revisionId || !version) return null
      const record = { recordId, revisionId, version, ...(p.run_id && { runId: p.run_id }) }
      if (measurementId === null) targets.push({ code, kind: 'record', record })
      else {
        if (!same(record, p.measured)) return null
        targets.push({ code, kind: 'measurement', measurementId, record })
      }
    }
  }
  return targets
}
