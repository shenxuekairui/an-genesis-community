-- 006 -> 007. The greatest version is the head. No second mutable copy.
CREATE TABLE workflow_versions (
  space_id uuid NOT NULL REFERENCES spaces,
  workflow_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  previous_version integer GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  code text NOT NULL CHECK (code ~ '^WF-[0-9]{1,12}$'),
  author_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  snapshot jsonb NOT NULL,
  PRIMARY KEY (space_id, workflow_id, version),
  UNIQUE (space_id, operation_id),
  UNIQUE (space_id, workflow_id, version, code),
  FOREIGN KEY (space_id, author_id) REFERENCES users(space_id, id),
  FOREIGN KEY (space_id, workflow_id, previous_version, code)
    REFERENCES workflow_versions(space_id, workflow_id, version, code),
  CHECK ((snapshot->>'workflowId' = workflow_id::text AND snapshot->'version' = to_jsonb(version)
    AND snapshot->>'code' = code AND jsonb_typeof(snapshot->'steps') = 'array') IS TRUE)
);
CREATE INDEX workflow_numbers ON workflow_versions(space_id, (substr(code,4)::bigint)) WHERE version = 1;
CREATE UNIQUE INDEX workflow_codes ON workflow_versions(space_id, code) WHERE version = 1;

-- The immutable step array preserves empty steps as well as the order of
-- repeated references. Index every occurrence against the exact K3 revision.
CREATE TABLE workflow_pins (
  space_id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  version integer NOT NULL,
  step_order integer NOT NULL CHECK (step_order > 0),
  ref_order integer NOT NULL CHECK (ref_order > 0),
  record_id uuid NOT NULL,
  record_version integer NOT NULL,
  PRIMARY KEY (space_id, workflow_id, version, step_order, ref_order),
  UNIQUE (space_id, workflow_id, version, step_order, record_id, record_version),
  FOREIGN KEY (space_id, workflow_id, version) REFERENCES workflow_versions,
  FOREIGN KEY (space_id, record_id, record_version) REFERENCES revisions(space_id, record_id, version)
);
CREATE INDEX pinned_revisions ON workflow_pins(space_id, record_id, record_version);
ALTER TABLE workflow_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_pins ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON workflow_versions USING (space_id=current_space()) WITH CHECK (space_id=current_space());
CREATE POLICY scope ON workflow_pins USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT ON workflow_versions, workflow_pins TO eln_app;

CREATE FUNCTION index_workflow_steps() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'steps') WITH ORDINALITY AS s(step, pos)
    WHERE (step->'order' = to_jsonb(pos) AND jsonb_typeof(step->'recordRefs') = 'array'
      AND jsonb_typeof(step->'id') = 'string') IS NOT TRUE
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'steps') AS s(step)
    GROUP BY step->>'id' HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Invalid workflow steps' USING ERRCODE='23514';
  END IF;
  INSERT INTO workflow_pins
    SELECT NEW.space_id, NEW.workflow_id, NEW.version, s.pos, p.pos,
      (pin->>'recordId')::uuid, (pin->>'version')::integer
    FROM jsonb_array_elements(NEW.snapshot->'steps') WITH ORDINALITY AS s(step, pos)
    CROSS JOIN LATERAL jsonb_array_elements(step->'recordRefs') WITH ORDINALITY AS p(pin, pos);
  RETURN NULL;
END $$;
CREATE TRIGGER index_steps AFTER INSERT ON workflow_versions
  FOR EACH ROW EXECUTE FUNCTION index_workflow_steps();

-- Neither a direct insert nor a malformed JSON pin can extend the snapshot.
CREATE FUNCTION check_workflow_pin() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT space_id, workflow_id, version, step_order, ref_order,
      jsonb_build_object('recordId',record_id,'version',record_version)
    FROM inserted
    EXCEPT
    SELECT v.space_id, v.workflow_id, v.version, s.pos, p.pos, p.pin
    FROM (SELECT DISTINCT space_id, workflow_id, version FROM inserted) i
    JOIN workflow_versions v USING (space_id, workflow_id, version)
    CROSS JOIN LATERAL jsonb_array_elements(v.snapshot->'steps') WITH ORDINALITY AS s(step, pos)
    CROSS JOIN LATERAL jsonb_array_elements(s.step->'recordRefs') WITH ORDINALITY AS p(pin, pos)
  ) THEN
    RAISE EXCEPTION 'Workflow pin mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER match_step AFTER INSERT ON workflow_pins REFERENCING NEW TABLE AS inserted
  FOR EACH STATEMENT EXECUTE FUNCTION check_workflow_pin();
