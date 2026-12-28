-- A run is not recreated when an input changes state or a recording is edited.
CREATE TABLE run_samples (
  space_id uuid NOT NULL,
  event_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  author_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK (isfinite(committed_at)),
  record_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  record_version integer NOT NULL,
  run_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('input','output')),
  sample_id uuid NOT NULL,
  sample_version integer NOT NULL,
  PRIMARY KEY(space_id,event_id),
  UNIQUE(space_id,operation_id),
  UNIQUE(space_id,run_id,role,sample_id,sample_version),
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors,
  FOREIGN KEY(space_id,run_id) REFERENCES runs,
  FOREIGN KEY(space_id,revision_id) REFERENCES revisions,
  FOREIGN KEY(space_id,record_id,record_version) REFERENCES revisions(space_id,record_id,version),
  FOREIGN KEY(space_id,sample_id,sample_version) REFERENCES sample_states
);
CREATE INDEX run_sample_pages ON run_samples(space_id,record_id,event_id);
CREATE INDEX sample_uses ON run_samples(space_id,sample_id,sample_version);
ALTER TABLE run_samples ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON run_samples USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT ON run_samples TO eln_app;

-- Live writes must use current heads. A restored author has no login and
-- may reference older, still verifiable versions in the reconstructed space.
CREATE FUNCTION check_sample_use() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.revisions v
    JOIN public.runs r ON r.space_id=v.space_id AND r.record_id=v.record_id
    JOIN public.records h ON h.space_id=v.space_id AND h.id=v.record_id
    JOIN public.space_authors a ON a.space_id=v.space_id AND a.id=NEW.author_id
    JOIN public.sample_states s ON s.space_id=v.space_id AND s.sample_id=NEW.sample_id AND s.version=NEW.sample_version
    JOIN public.sample_events e ON e.space_id=s.space_id AND e.event_id=s.event_id
    WHERE v.space_id=NEW.space_id AND v.id=NEW.revision_id AND v.record_id=NEW.record_id
      AND v.version=NEW.record_version AND r.id=NEW.run_id AND v.snapshot->>'runId'=r.id::text
      AND v.snapshot->>'execution' IN ('running','ended','aborted')
      AND e.snapshot->'outputs'->(s.position-1)->'consumed'='false'::jsonb
      AND (a.account_id IS NULL OR (h.version=v.version AND NOT public.is_trashed('record',v.record_id)
        AND NOT EXISTS (SELECT FROM public.sample_states newer
          WHERE newer.space_id=s.space_id AND newer.sample_id=s.sample_id AND newer.version>s.version)))
  ) THEN RAISE EXCEPTION 'Invalid sample use' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_sample_use BEFORE INSERT ON run_samples
  FOR EACH ROW EXECUTE FUNCTION check_sample_use();
