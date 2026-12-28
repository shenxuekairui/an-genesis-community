-- One immutable measurement, independent of whether a separate run exists.
-- Only the typed payload is stored. Generated keys are also foreign keys.
CREATE TABLE measurements (
  space_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  author_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK (isfinite(committed_at)),
  snapshot jsonb NOT NULL,
  measurement_id uuid GENERATED ALWAYS AS ((snapshot->>'measurementId')::uuid) STORED,
  record_id uuid GENERATED ALWAYS AS ((snapshot#>>'{record,recordId}')::uuid) STORED NOT NULL,
  revision_id uuid GENERATED ALWAYS AS ((snapshot#>>'{record,revisionId}')::uuid) STORED NOT NULL,
  sample_id uuid GENERATED ALWAYS AS ((snapshot#>>'{sample,sampleId}')::uuid) STORED,
  sample_version integer GENERATED ALWAYS AS ((snapshot#>>'{sample,version}')::integer) STORED,
  use_event_id uuid GENERATED ALWAYS AS ((snapshot#>>'{sample,useEventId}')::uuid) STORED,
  PRIMARY KEY(space_id,measurement_id),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors,
  FOREIGN KEY(space_id,record_id) REFERENCES records,
  FOREIGN KEY(space_id,revision_id) REFERENCES revisions,
  FOREIGN KEY(space_id,sample_id,sample_version) REFERENCES sample_states,
  FOREIGN KEY(space_id,use_event_id) REFERENCES run_samples,
  CHECK ((jsonb_typeof(snapshot->'assets')='array' AND jsonb_typeof(snapshot->'readings')='array'
    AND jsonb_array_length(snapshot->'assets')<=128 AND jsonb_array_length(snapshot->'readings')<=256
    AND jsonb_array_length(snapshot->'assets')+jsonb_array_length(snapshot->'readings')>0
    AND (NOT snapshot ? 'sample' OR (sample_id IS NOT NULL AND sample_version IS NOT NULL))) IS TRUE)
);
CREATE INDEX measurement_pages ON measurements(space_id,record_id,measurement_id);
CREATE INDEX measurement_record ON measurements(space_id,revision_id);
CREATE INDEX measurement_sample ON measurements(space_id,sample_id,sample_version);
CREATE INDEX measurement_assets ON measurements USING gin ((snapshot->'assets') jsonb_path_ops);
ALTER TABLE measurements ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON measurements USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT(space_id,author_id,operation_id,committed_at,snapshot) ON measurements TO eln_app;

CREATE FUNCTION check_measurement() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  revision jsonb;
  live boolean;
  current_version integer;
  pin jsonb := NEW.snapshot->'record';
BEGIN
  SELECT v.snapshot,a.account_id IS NOT NULL,h.version INTO revision,live,current_version
    FROM public.revisions v JOIN public.records h ON h.space_id=v.space_id AND h.id=v.record_id
    JOIN public.space_authors a ON a.space_id=v.space_id AND a.id=NEW.author_id
    WHERE v.space_id=NEW.space_id AND v.record_id=NEW.record_id AND v.id=NEW.revision_id;
  IF revision IS NULL OR pin->'version' IS DISTINCT FROM revision->'version'
    OR pin->'runId' IS DISTINCT FROM revision->'runId'
    OR (revision->>'kind' NOT IN ('observation','measurement') AND NOT
      (revision->>'kind' IN ('experiment','plan') AND revision ? 'runId'))
    OR (live AND (pin->'version'<>to_jsonb(current_version) OR public.is_trashed('record',NEW.record_id))) THEN
    RAISE EXCEPTION 'Invalid measurement revision' USING ERRCODE='23514';
  END IF;
  IF NEW.sample_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.sample_states s JOIN public.sample_events e USING(space_id,event_id)
    WHERE s.space_id=NEW.space_id AND s.sample_id=NEW.sample_id AND s.version=NEW.sample_version
      AND e.snapshot->'outputs'->(s.position-1)->'consumed'='false'::jsonb
      AND CASE WHEN NEW.use_event_id IS NOT NULL THEN EXISTS (
        SELECT FROM public.run_samples u WHERE u.space_id=s.space_id AND u.event_id=NEW.use_event_id
          AND u.run_id::text=pin->>'runId' AND u.sample_id=s.sample_id AND u.sample_version=s.version
          AND u.record_version<=(pin->>'version')::integer
      ) ELSE NOT live OR NOT EXISTS (
        SELECT FROM public.sample_states n WHERE n.space_id=s.space_id AND n.sample_id=s.sample_id AND n.version>s.version
      ) END
  ) THEN RAISE EXCEPTION 'Invalid measurement sample' USING ERRCODE='23514'; END IF;
  IF EXISTS (
    SELECT FROM jsonb_array_elements(NEW.snapshot->'assets') t(asset)
    WHERE (asset->>'role' IN ('original','configuration','station')
      AND revision->'sourceRefs' @> jsonb_build_array(asset-'role')) IS NOT TRUE
      OR (live AND public.is_trashed('source',(asset->>'sourceId')::uuid))
  ) OR EXISTS (
    SELECT FROM jsonb_array_elements(NEW.snapshot->'readings') t(item)
    WHERE (CASE WHEN item->>'status'='quantified' THEN
      jsonb_typeof(item->'raw')='string' AND jsonb_typeof(item->'unit')='string'
      AND item->>'unit' ~ '[^[:space:]]' AND item->>'raw' ~ '^[+−-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$'
    ELSE item->>'status' IN ('unrecorded','pending','received','failed','not_detected','below_loq')
      AND NOT (item ?| ARRAY['raw','unit']) END) IS NOT TRUE
  ) THEN RAISE EXCEPTION 'Invalid measurement evidence' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER measurement_integrity AFTER INSERT ON measurements
  FOR EACH ROW EXECUTE FUNCTION check_measurement();
