import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { countedHolds, type TrashHolds } from '../../../contracts/trash-holds.ts'
import { trashPreviewRequest, type TrashImpactCounts, type TrashPreviewRequest } from '../../../contracts/trash-preview.ts'
import { hasRejectionPins, rejectionPins } from '../records/rejection-dependencies.ts'
import { hasReportHistory, reportRevisionRefs } from '../records/report-dependencies.ts'
import { verifyRestoreIndexes } from './restore-indexes.ts'

// Internal, read-only impact counts. Require authorized()'s account lock
// and eln_app RLS. No count, including zero, grants permission to delete.
export async function inspectImpact(db: PoolClient, input: unknown) {
  return measure(db, input, false)
}

// Compare the ordered manifests with both relational tables. Counting file
// slots alone misses an unlinked older version or an extra, unowned slot.
async function verifyFileIndex(db: PoolClient, key: string) {
  const { rows: [check] } = await db.query<{ valid: boolean }>(`WITH manifests AS (
      SELECT version,source->'files' AS files FROM source_versions
      WHERE space_id=current_space() AND source_id=$1 AND source->>'kind'='managed'
    ), slots AS (
      SELECT id, jsonb_build_object('localFileId',local_file_id,'name',name,
        'mediaType',media_type,'bytes',bytes,'sha256',sha256) ||
        CASE WHEN relative_path IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('relativePath',relative_path) END ||
        CASE WHEN captured_at IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('capturedAt',captured_at) END AS metadata
      FROM files WHERE space_id=current_space() AND source_id=$1
    ), indexed AS (
      SELECT l.version, l.file_id, l.position, s.metadata
      FROM source_files l JOIN slots s ON s.id=l.file_id
      WHERE l.space_id=current_space() AND l.source_id=$1
    ), ordered AS (
      SELECT version, jsonb_agg(metadata ORDER BY position) AS files,
        min(position)=0 AND max(position)=count(*)-1 AS dense
      FROM indexed GROUP BY version
    )
    SELECT NOT EXISTS (
      SELECT FROM manifests m FULL JOIN ordered o USING(version)
      WHERE m.version IS NULL OR o.version IS NULL OR NOT o.dense OR m.files IS DISTINCT FROM o.files
    ) AND NOT EXISTS (SELECT id FROM slots EXCEPT SELECT file_id FROM indexed) AS valid`, [key])
  if (check?.valid !== true) throw new Error('INVALID_RESTORE_INDEXES')
}

async function measure(db: PoolClient, input: unknown, hidden: boolean) {
  if (!Check(trashPreviewRequest, input)) throw new Error('INVALID_TARGET')
  const { kind, id: key, version } = input
  const { rows: [head] } = await db.query<{ version: number }>(`SELECT version FROM (
    SELECT version FROM sources WHERE space_id=current_space() AND id=$1 AND $2='source'
    UNION ALL
    SELECT version FROM records WHERE space_id=current_space() AND id=$1 AND $2='record'
  ) q WHERE current_user='eln_app' AND is_trashed($2,$1)=$3`, [key, kind, hidden])
  if (!head) throw new Error('TARGET_MISSING')
  if (head.version !== version) throw new Error('TARGET_STALE')
  await verifyRestoreIndexes(db)
  if (kind === 'source') await verifyFileIndex(db, key)
  const reports = await hasReportHistory(db)
  // One frozen baseline can have multiple citations, prose edits and restores.
  // Only count it once, and only at the exact revisions retained by its pins.
  const reportCount = reports ? ` + (SELECT count(DISTINCT h.report_id)
        FROM (${reportRevisionRefs}) h JOIN revisions v
          ON (v.space_id,v.record_id,v.id)=(h.space_id,h.record_id,h.revision_id)
        JOIN pins p ON (p.record_id,p.version)=(v.record_id,v.version)
        WHERE h.space_id=current_space())` : ''
  // One historical decision, even with several ranges on this source,
  // an overlapping target revision, or a subsequent reversal.
  const rejectionCount = await hasRejectionPins(db) ? ` + (SELECT count(*) FROM (${rejectionPins}) d
        WHERE ($2='source' AND EXISTS (SELECT FROM jsonb_array_elements(d.sources) AS s(ref)
          WHERE (s.ref->>'sourceId')::uuid=$1))
          OR EXISTS (SELECT FROM pins p WHERE (p.record_id,p.version)=(d.record_id,d.version)))` : ''

  // A reference in a note's body can be removed. An appended event remains
  // pinned by subsequent revisions even though it owns just one index row.
  // Evidence is a historical dependency even on a current revision.
  const { rows: [counts] } = await db.query<TrashImpactCounts>(`WITH dependencies AS (
      SELECT v.record_id, v.version, v.id=r.revision_id AS current_head, false AS evidence
      FROM record_links l JOIN revisions v ON v.space_id=l.space_id AND v.id=l.revision_id
      JOIN records r ON r.space_id=v.space_id AND r.id=v.record_id
      WHERE $2='record' AND l.space_id=current_space() AND l.target_id=$1
      UNION ALL
      -- Fixed run inputs and outputs still refer to this record's history
      -- even if the run ended and no other record links to it.
      SELECT u.record_id,u.record_version,false,true FROM run_samples u
      WHERE $2='record' AND u.space_id=current_space() AND u.record_id=$1
      UNION ALL
      SELECT i.record_id,v.version,false,true FROM analysis_inputs i
      JOIN revisions v ON (v.space_id,v.id)=(i.space_id,i.revision_id)
      WHERE $2='record' AND i.space_id=current_space() AND i.record_id=$1
      UNION ALL
      SELECT m.record_id,v.version,false,true FROM measurements m
      JOIN revisions v ON (v.space_id,v.id)=(m.space_id,m.revision_id)
      WHERE m.space_id=current_space() AND (($2='record' AND m.record_id=$1)
        OR ($2='source' AND m.snapshot->'assets' @> jsonb_build_array(jsonb_build_object('sourceId',$1::uuid))))
      UNION ALL
      SELECT v.record_id, v.version, v.id=r.revision_id, p.usage='evidence'
      FROM record_sources p JOIN revisions v ON v.space_id=p.space_id AND v.id=p.revision_id
      JOIN records r ON r.space_id=v.space_id AND r.id=v.record_id
      WHERE $2='source' AND p.space_id=current_space() AND p.source_id=$1
      UNION ALL
      SELECT v.record_id, v.version, v.id=r.revision_id, false
      FROM revisions v JOIN records r ON r.space_id=v.space_id AND r.id=v.record_id
      WHERE $2='source' AND v.space_id=current_space()
        AND v.snapshot->'events' @> jsonb_build_array(jsonb_build_object(
          'sourceRefs',jsonb_build_array(jsonb_build_object('sourceId',$1::uuid))))
    ), pins AS (
      SELECT record_id,version FROM revisions
        WHERE $2='record' AND space_id=current_space() AND record_id=$1
      UNION
      SELECT record_id,version FROM dependencies WHERE $2='source'
    ), workflows AS (
      SELECT DISTINCT w.workflow_id,w.version, NOT EXISTS (
        SELECT FROM workflow_versions h WHERE h.space_id=w.space_id
          AND h.workflow_id=w.workflow_id AND h.version>w.version
      ) AS current_head
      FROM workflow_pins w JOIN pins p ON w.record_id=p.record_id AND w.record_version=p.version
      WHERE w.space_id=current_space()
    )
    SELECT
      CASE WHEN $2='record' THEN (SELECT count(*) FROM revisions WHERE space_id=current_space() AND record_id=$1)
        ELSE (SELECT count(*) FROM source_versions WHERE space_id=current_space() AND source_id=$1) END::int AS versions,
      (SELECT count(DISTINCT record_id) FROM dependencies WHERE current_head AND NOT evidence)::int AS "activeRecords",
      ((SELECT count(DISTINCT record_id) FROM dependencies WHERE NOT current_head OR evidence)${rejectionCount})::int AS "historicalRecords",
      (SELECT count(DISTINCT workflow_id) FROM workflows WHERE current_head)::int AS "activeWorkflows",
      (SELECT count(DISTINCT workflow_id) FROM workflows WHERE NOT current_head)::int AS "historicalWorkflows",
      (SELECT count(*) FROM folder_records m JOIN folders f ON m.space_id=f.space_id AND m.folder_id=f.id
        WHERE $2='record' AND m.space_id=current_space() AND m.record_id=$1 AND NOT f.removed)::int AS folders,
      ((SELECT count(*) FROM markdown_previews m WHERE m.space_id=current_space() AND
        (EXISTS (SELECT FROM pins p WHERE p.record_id=m.record_id AND p.version=m.version)
         OR EXISTS (SELECT FROM workflows w WHERE w.workflow_id=m.workflow_id AND w.version=m.version)))${reportCount})::int AS snapshots,
      count(*)::int AS files, (count(*) FILTER (WHERE verified_at IS NULL))::int AS "pendingFiles"
      FROM files WHERE $2='source' AND space_id=current_space() AND source_id=$1`, [key, kind])
  if (!counts || counts.versions !== version) throw new Error('INVALID_TARGET_HISTORY')
  if (kind === 'source') {
    // Every version of a child keeps its parent. Count each child once,
    // including the versions that precede the parent's current head.
    const { rows: [children] } = await db.query<{ active: number, retired: number }>(`
      WITH children AS (
        SELECT DISTINCT source_id FROM source_versions WHERE space_id=current_space()
          AND source#>>'{derivedFrom,sourceId}'=$1::uuid::text
      )
      SELECT count(*) FILTER (WHERE NOT is_trashed('source',source_id))::int AS active,
             count(*) FILTER (WHERE is_trashed('source',source_id))::int AS retired FROM children`, [key])
    if (!children) throw new Error('INVALID_TARGET_HISTORY')
    if (children.active) counts.activeRetellings = children.active
    if (children.retired) counts.retiredRetellings = children.retired
  }
  return counts
}

// Only an authenticated current handle can be inspected. The original
// pre-move counts are not authoritative. Keep histories of multi-record
// operations together even when their snapshots have no explicit links.
// An empty set of holds is not consent or permission to erase anything.
export async function inspectTrashHolds(db: PoolClient, handle: unknown): Promise<TrashHolds> {
  if (!Check(id, handle)) throw new Error('INVALID_TARGET')
  const { rows: [entry] } = await db.query<TrashPreviewRequest>(`SELECT kind, object_id AS id, version
    FROM trash_entries WHERE space_id=current_space() AND trash_id=$1 AND current_user='eln_app'`, [handle])
  if (!entry) throw new Error('TARGET_MISSING')
  const counts = await measure(db, entry, true)
  const holds = countedHolds(counts)
  if (entry.kind === 'record') {
    const { rows: [state] } = await db.query(`SELECT
      EXISTS(SELECT FROM revisions a JOIN revisions b
        ON a.space_id=b.space_id AND a.operation_id=b.operation_id AND a.record_id<>b.record_id
        WHERE a.space_id=current_space() AND a.record_id=$1)
        OR EXISTS(SELECT FROM batch_rows b JOIN runs r ON (r.space_id,r.id)=(b.space_id,b.run_id)
          WHERE b.space_id=current_space() AND r.record_id=$1)
        OR EXISTS(SELECT FROM batch_groups WHERE space_id=current_space() AND reading_record_id=$1) AS grouped,
      EXISTS(SELECT FROM runs WHERE space_id=current_space() AND record_id=$1 AND execution='running') AS running`,
    [entry.id])
    if (!state) throw new Error('INVALID_TARGET_HISTORY')
    if (state.grouped) holds.push('SHARED_REVISION_GROUP')
    if (state.running) holds.push('ACTIVE_RUN')
  }
  return { trashId: handle, target: entry, counts, holds }
}
