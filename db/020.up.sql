-- Selections and revisions share one concurrency token. Only a revision
-- creates a scientific version. All revisions retain the original inputs.
CREATE TABLE analysis_events (
  space_id uuid NOT NULL,
  author_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK (isfinite(committed_at)),
  snapshot jsonb NOT NULL,
  analysis_id uuid GENERATED ALWAYS AS ((snapshot->>'analysisId')::uuid) STORED,
  seq integer GENERATED ALWAYS AS ((snapshot->>'sequence')::integer) STORED,
  version integer GENERATED ALWAYS AS ((snapshot->>'version')::integer) STORED NOT NULL,
  PRIMARY KEY(space_id,analysis_id,seq),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors,
  CHECK (seq>=1 AND version BETWEEN 1 AND seq),
  CHECK ((snapshot->'baseSequence'=to_jsonb(seq-1) AND snapshot->'sequence'=to_jsonb(seq)
    AND snapshot->'version'=to_jsonb(version) AND
    CASE snapshot->>'action'
    WHEN 'revise' THEN jsonb_typeof(snapshot#>'{inputs,runs}')='array'
      AND jsonb_typeof(snapshot#>'{inputs,measurementIds}')='array'
      AND jsonb_array_length(snapshot#>'{inputs,runs}')<=64
      AND jsonb_array_length(snapshot#>'{inputs,measurementIds}')<=64
      AND jsonb_array_length(snapshot#>'{inputs,runs}')+jsonb_array_length(snapshot#>'{inputs,measurementIds}')>0
      AND snapshot->>'label' ~ '[^[:space:]]' AND jsonb_typeof(snapshot->'readings')='array'
      AND jsonb_array_length(snapshot->'readings')<=256
      AND jsonb_typeof(snapshot->'body')='string'
      AND (snapshot->>'body' ~ '[^[:space:]]' OR jsonb_array_length(snapshot->'readings')>0)
    WHEN 'select' THEN seq>1 AND snapshot->>'reason' ~ '[^[:space:]]'
      AND NOT (snapshot ?| ARRAY['inputs','label','body','readings'])
    ELSE false END) IS TRUE)
);
CREATE UNIQUE INDEX analysis_revisions ON analysis_events(space_id,analysis_id,version)
  WHERE snapshot->>'action'='revise';
CREATE INDEX analysis_choices ON analysis_events(space_id,analysis_id,seq DESC)
  WHERE snapshot->>'action'='select';
ALTER TABLE analysis_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON analysis_events USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT(space_id,author_id,operation_id,committed_at,snapshot) ON analysis_events TO eln_app;

CREATE VIEW analysis_inputs WITH (security_invoker=true) AS
  SELECT a.space_id,a.analysis_id,(r->>'recordId')::uuid AS record_id,(r->>'revisionId')::uuid AS revision_id,
    (r->>'runId')::uuid AS input_id,'run'::text AS kind
  FROM analysis_events a CROSS JOIN LATERAL jsonb_array_elements(a.snapshot#>'{inputs,runs}') t(r)
  WHERE seq=1
  UNION ALL
  SELECT a.space_id,a.analysis_id,m.record_id,m.revision_id,item::uuid,'measurement'
  FROM analysis_events a CROSS JOIN LATERAL jsonb_array_elements_text(a.snapshot#>'{inputs,measurementIds}') t(item)
  LEFT JOIN measurements m ON (m.space_id,m.measurement_id)=(a.space_id,item::uuid)
  WHERE a.seq=1;
-- A hidden input hides the whole analysis, including references from other runs.
CREATE VIEW visible_analyses WITH (security_invoker=true) AS
  SELECT space_id,analysis_id FROM analysis_inputs
  WHERE space_id=current_space() AND current_user='eln_app'
  GROUP BY space_id,analysis_id HAVING bool_and(record_id IS NOT NULL AND NOT is_trashed('record',record_id));
GRANT SELECT ON analysis_inputs,visible_analyses TO eln_app;

CREATE FUNCTION check_analysis_event() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  first_inputs jsonb;
  last_version integer;
  live boolean;
BEGIN
  SELECT account_id IS NOT NULL INTO live FROM public.space_authors
    WHERE space_id=NEW.space_id AND id=NEW.author_id;
  SELECT snapshot->'inputs' INTO first_inputs FROM public.analysis_events
    WHERE space_id=NEW.space_id AND analysis_id=NEW.analysis_id AND seq=1;
  SELECT coalesce(max(version),0) INTO last_version FROM public.analysis_events
    WHERE space_id=NEW.space_id AND analysis_id=NEW.analysis_id AND seq<NEW.seq AND snapshot->>'action'='revise';
  IF first_inputs IS NULL OR (NEW.seq>1 AND NOT EXISTS (
    SELECT FROM public.analysis_events WHERE space_id=NEW.space_id AND analysis_id=NEW.analysis_id AND seq=NEW.seq-1
  )) OR (CASE WHEN NEW.snapshot->>'action'='revise'
      THEN NEW.version<>last_version+1 OR NEW.snapshot->'inputs' IS DISTINCT FROM first_inputs
      ELSE NEW.version>last_version END) THEN
    RAISE EXCEPTION 'Invalid analysis history' USING ERRCODE='23514';
  END IF;
  IF EXISTS (
    SELECT FROM jsonb_array_elements(NEW.snapshot->'readings') t(item)
    WHERE (item->>'label' ~ '[^[:space:]]' AND CASE WHEN item->>'status'='quantified' THEN
      jsonb_typeof(item->'raw')='string' AND jsonb_typeof(item->'unit')='string'
      AND item->>'unit' ~ '[^[:space:]]' AND item->>'raw' ~ '^[+−-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$'
    ELSE item->>'status' IN ('unrecorded','pending','received','failed','not_detected','below_loq')
      AND NOT (item ?| ARRAY['raw','unit']) END) IS NOT TRUE
  ) THEN RAISE EXCEPTION 'Invalid analysis reading' USING ERRCODE='23514'; END IF;
  IF EXISTS (
    SELECT FROM jsonb_array_elements(first_inputs->'runs') t(r)
    WHERE NOT EXISTS (SELECT FROM public.revisions v
      WHERE v.space_id=NEW.space_id AND v.record_id=(r->>'recordId')::uuid AND v.id=(r->>'revisionId')::uuid
        AND to_jsonb(v.version)=r->'version' AND v.snapshot->>'runId'=r->>'runId'
        AND (NOT live OR NOT public.is_trashed('record',v.record_id)))
  ) OR EXISTS (
    SELECT FROM jsonb_array_elements_text(first_inputs->'measurementIds') t(item)
    WHERE NOT EXISTS (SELECT FROM public.measurements m
      WHERE m.space_id=NEW.space_id AND m.measurement_id=item::uuid
      AND (NOT live OR NOT public.is_trashed('record',m.record_id)))
  ) OR EXISTS (
    SELECT FROM public.analysis_inputs WHERE space_id=NEW.space_id AND analysis_id=NEW.analysis_id
    GROUP BY kind,input_id HAVING count(*)>1
  ) THEN RAISE EXCEPTION 'Invalid analysis input' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER analysis_integrity AFTER INSERT ON analysis_events
  FOR EACH ROW EXECUTE FUNCTION check_analysis_event();
