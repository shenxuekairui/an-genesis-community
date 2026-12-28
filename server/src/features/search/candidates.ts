import type { PoolClient } from 'pg'
import type { StructuredCriteria, StructuredHit } from '../../../../contracts/structured-search.ts'

export type Candidate = Omit<StructuredHit, 'sources' | 'sourceCount'>

// Iterate only current record heads, joining definitions by the pinned ID.
// Measurement readings keep their identity and their own sample version.
// A record with several measurements must not match a reading on another sample.
const selectCandidates = `
  SELECT r.id AS "recordId", r.version, r.snapshot->>'kind' AS kind,
    r.snapshot->'occurred' AS occurred, r.snapshot->>'execution' AS execution,
    r.snapshot->>'filing' AS filing, r.snapshot->>'runId' AS "runId",
    left(r.snapshot->>'body',160) AS title, r.snapshot->>'modifiedAt' AS "modifiedAt",
    hit.value, reason.why AS "keywordReason"
  FROM records r
  JOIN revisions v ON (v.space_id,v.record_id,v.version)=(r.space_id,r.id,r.version)
  CROSS JOIN LATERAL (
    SELECT NULL::jsonb AS value, NULL::uuid AS sample, NULL::int AS sample_version,
      NULL::text AS measurement_label, 0 AS pos WHERE $1::text IS NULL
    UNION ALL
    SELECT jsonb_strip_nulls(jsonb_build_object(
      'label',d.definition->>'label','fieldVersionId',d.field_version_id,
      'raw',a.entry#>>'{value,raw}','unit',d.definition#>>'{input,unit}',
      'timepoint',a.entry->>'timepoint','reference',a.entry->>'reference',
      'detection',coalesce(a.entry->>'detection','quantified'),
      'status',CASE WHEN a.entry->>'disputed'='true' THEN 'disputed'
        WHEN a.entry->>'role'='planned' OR r.snapshot->>'execution' IN ('planned','cancelled')
          OR (r.snapshot->>'kind'='plan' AND NOT (r.snapshot ? 'runId')) THEN 'planned'
        WHEN a.entry->>'status'<>'confirmed' THEN a.entry->>'status'
        WHEN a.entry->>'role' IN ('actual','result') THEN 'confirmed' ELSE 'other' END)),
      NULL,NULL,NULL,s.n
    FROM jsonb_array_elements(v.field_bindings->'fields') WITH ORDINALITY AS s(slot,n)
    JOIN field_versions d ON d.space_id=v.space_id AND d.field_version_id=(s.slot->>'fieldVersionId')::uuid
    CROSS JOIN LATERAL (SELECT s.slot->'entry' AS entry) a
    WHERE d.definition->>'label'=$1 AND d.definition#>>'{input,kind}'='quantity'
      AND a.entry IS NOT NULL AND (a.entry#>>'{value,kind}'='quantity' OR a.entry ? 'detection')
      AND ($2::text IS NULL OR d.definition#>>'{input,unit}'=$2)
    UNION ALL
    SELECT jsonb_strip_nulls(jsonb_build_object('measurementId',m.measurement_id,
      'label',t.item->>'label','timepoint',t.item->>'timepoint','unit',t.item->>'unit',
      'raw',t.item->>'raw','status','confirmed','detection',t.item->>'status')),
      m.sample_id,m.sample_version,m.snapshot->>'label',t.n
    FROM measurements m
    CROSS JOIN LATERAL jsonb_array_elements(m.snapshot->'readings') WITH ORDINALITY AS t(item,n)
    WHERE (m.space_id,m.record_id)=(r.space_id,r.id) AND t.item->>'label'=$1
      AND NOT is_trashed('measurement',m.measurement_id)
      AND ($2::text IS NULL OR t.item->>'unit'=$2)
  ) hit
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN $3::text IS NULL THEN NULL
      WHEN strpos(lower(r.snapshot->>'body'),lower($3))>0 THEN '正文'
      WHEN EXISTS (SELECT FROM jsonb_each_text(r.snapshot->'sections') p
        WHERE p.key<>'plan' AND strpos(lower(p.value),lower($3))>0) THEN '记录分节'
      WHEN strpos(lower(hit.measurement_label),lower($3))>0 OR ($1 IS NULL AND EXISTS (
        SELECT FROM measurements mx
        LEFT JOIN sample_states sx ON (sx.space_id,sx.sample_id,sx.version)=(mx.space_id,mx.sample_id,mx.sample_version)
          AND NOT is_trashed('sample',sx.sample_id)
        LEFT JOIN sample_events ex ON (ex.space_id,ex.event_id)=(sx.space_id,sx.event_id)
        WHERE (mx.space_id,mx.record_id)=(r.space_id,r.id)
          AND NOT is_trashed('measurement',mx.measurement_id)
          AND strpos(lower(mx.snapshot->>'label'),lower($3))>0
          AND ($6::text IS NULL OR strpos(lower(ex.snapshot->'outputs'->(sx.position-1)->>'label'),lower($6))>0)
      )) THEN '测量名称'
      WHEN EXISTS (SELECT FROM jsonb_array_elements(v.field_bindings->'fields') x(slot)
        WHERE x.slot#>>'{entry,status}'='confirmed' AND x.slot#>>'{entry,disputed}'='false'
          AND x.slot#>>'{entry,role}' IN ('actual','result','observation')
          AND x.slot#>>'{entry,value,kind}' IN ('text','single','multiple')
          AND strpos(lower(x.slot#>>'{entry,value,raw}'),lower($3))>0) THEN '已确认文字字段'
      WHEN $7::boolean AND (strpos(lower(r.snapshot#>>'{sections,plan}'),lower($3))>0 OR EXISTS (
        SELECT FROM jsonb_array_elements(v.field_bindings->'fields') x(slot)
        WHERE x.slot#>>'{entry,value,kind}' IN ('text','single','multiple')
          AND strpos(lower(x.slot#>>'{entry,value,raw}'),lower($3))>0
      )) THEN '计划或未核准的文字'
      WHEN EXISTS (SELECT FROM folder_records fr JOIN folders f ON (f.space_id,f.id)=(fr.space_id,fr.folder_id)
        WHERE (fr.space_id,fr.record_id)=(r.space_id,r.id) AND NOT f.removed
          AND strpos(lower(f.label),lower($3))>0) THEN '目录或标签'
    END AS why
  ) reason
  WHERE r.space_id=current_space() AND NOT is_trashed('record',r.id)
    AND r.snapshot->>'mergedInto' IS NULL
    AND ($3::text IS NULL OR reason.why IS NOT NULL)
    AND ($4::text IS NULL OR r.snapshot->>'execution'=$4)
    AND ($5::uuid IS NULL OR EXISTS (
      SELECT FROM folder_records fr JOIN folders f ON (f.space_id,f.id)=(fr.space_id,fr.folder_id)
      WHERE (fr.space_id,fr.record_id)=(r.space_id,r.id) AND f.id=$5 AND NOT f.removed))
    AND ($6::text IS NULL OR EXISTS (
      SELECT FROM (
        SELECT hit.sample AS id,hit.sample_version AS ver WHERE hit.sample IS NOT NULL
        UNION ALL
        SELECT u.sample_id,u.sample_version FROM run_samples u
        WHERE (u.space_id,u.record_id)=(r.space_id,r.id) AND NOT coalesce(hit.value ? 'measurementId',false)
        UNION ALL
        SELECT m.sample_id,m.sample_version FROM measurements m
        WHERE (m.space_id,m.record_id)=(r.space_id,r.id) AND $1 IS NULL
          AND NOT is_trashed('measurement',m.measurement_id)
      ) p JOIN sample_states st ON (st.space_id,st.sample_id,st.version)=(r.space_id,p.id,p.ver)
      JOIN sample_events e USING (space_id,event_id)
      WHERE NOT is_trashed('sample',st.sample_id)
        AND strpos(lower(e.snapshot->'outputs'->(st.position-1)->>'label'),lower($6))>0))
  ORDER BY r.id, hit.value->>'measurementId' NULLS FIRST, hit.pos`

export async function* candidates(db: PoolClient, c: StructuredCriteria, original: boolean, signal: AbortSignal) {
  // A transaction-local portal bounds Node memory even for broad searches.
  signal.throwIfAborted()
  await db.query('DECLARE structured_hits NO SCROLL CURSOR FOR ' + selectCandidates,
    [c.field?.label, c.field?.unit, c.keyword, c.execution, c.folderId, c.sample, original])
  for (;;) {
    signal.throwIfAborted()
    const { rows } = await db.query<Candidate>('FETCH FORWARD 256 FROM structured_hits')
    for (const { runId, keywordReason, value, ...row } of rows) {
      yield { ...row, ...(runId && { runId }), ...(keywordReason && { keywordReason }), ...(value && { value }) }
    }
    if (rows.length < 256) break
  }
  await db.query('CLOSE structured_hits')
}

export async function attachSources(db: PoolClient, hits: StructuredHit[]) {
  if (!hits.length) return
  const { rows } = await db.query<{ id: string, sourceCount: number } & StructuredHit['sources'][number]>(`
    WITH pins AS (
      SELECT DISTINCT r.id,s.source_id,s.source_version
      FROM records r JOIN record_sources s ON s.space_id=r.space_id
        AND s.revision_id=(r.snapshot->>'revisionId')::uuid
      WHERE r.space_id=current_space() AND r.id=ANY($1::uuid[]) AND NOT is_trashed('source',s.source_id)
      UNION
      SELECT m.record_id,(a.ref->>'sourceId')::uuid,(a.ref->>'version')::int
      FROM measurements m CROSS JOIN LATERAL jsonb_array_elements(m.snapshot->'assets') a(ref)
      WHERE m.space_id=current_space() AND m.record_id=ANY($1::uuid[])
        AND NOT is_trashed('measurement',m.measurement_id)
        AND NOT is_trashed('source',(a.ref->>'sourceId')::uuid)
    ), ranked AS (
      SELECT p.id,p.source_id AS "sourceId",p.source_version AS version,sv.source->>'kind' AS kind,
        left(coalesce(f.name,sv.source#>>'{details,filename}',sv.source->>'title',
          sv.source->>'text',sv.source->>'locator','来源'),160) AS label,
        count(*) OVER (PARTITION BY p.id)::int AS "sourceCount",
        row_number() OVER (PARTITION BY p.id ORDER BY p.source_id,p.source_version,sf.position) AS n
      FROM pins p JOIN source_versions sv ON (sv.space_id,sv.source_id,sv.version)=(current_space(),p.source_id,p.source_version)
      LEFT JOIN source_files sf ON (sf.space_id,sf.source_id,sf.version)=(sv.space_id,sv.source_id,sv.version)
      LEFT JOIN files f ON (f.space_id,f.source_id,f.id)=(sf.space_id,sf.source_id,sf.file_id)
    ) SELECT id,"sourceId",version,kind,label,"sourceCount" FROM ranked WHERE n<=12 ORDER BY id,n`,
  [hits.map(h => h.recordId)])
  const byId = new Map(hits.map(h => [h.recordId, h]))
  for (const { id, sourceCount, ...source } of rows) {
    const item = byId.get(id)!
    item.sources.push(source)
    item.sourceCount = sourceCount
  }
}
