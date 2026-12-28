-- One immutable server projection. New prose and restores never reselect data.
CREATE TABLE report_baselines (
  space_id uuid NOT NULL REFERENCES spaces,
  report_id uuid NOT NULL,
  snapshot jsonb NOT NULL,
  targets jsonb NOT NULL,
  PRIMARY KEY(space_id,report_id),
  CHECK ((jsonb_typeof(snapshot)='object' AND snapshot->'version'='1'::jsonb
    AND jsonb_typeof(snapshot->'asOf')='string' AND jsonb_typeof(snapshot->'citations')='array'
    AND jsonb_typeof(targets)='array' AND jsonb_array_length(targets) BETWEEN 1 AND 4096
    AND jsonb_array_length(targets)=jsonb_array_length(snapshot->'citations')) IS TRUE)
);

CREATE TABLE report_revisions (
  space_id uuid NOT NULL,
  report_id uuid NOT NULL,
  version integer NOT NULL CHECK(version>=1),
  previous integer GENERATED ALWAYS AS (CASE WHEN version>1 THEN version-1 END) STORED,
  body text NOT NULL CHECK(length(body)<=65536),
  restores integer,
  author_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK(isfinite(committed_at)),
  PRIMARY KEY(space_id,report_id,version),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,report_id) REFERENCES report_baselines,
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors,
  FOREIGN KEY(space_id,report_id,previous) REFERENCES report_revisions,
  FOREIGN KEY(space_id,report_id,restores) REFERENCES report_revisions,
  CHECK (version>1 OR body=''),
  CHECK (restores IS NULL OR (restores>=1 AND restores<version-1))
);

-- sequence names an event, selected_version a scientific revision within
-- that prefix. A null selection does not imply the last available revision.
CREATE TABLE report_pins (
  space_id uuid NOT NULL,
  report_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 4096),
  code text NOT NULL CHECK (code ~ '^[RMA]-[1-9][0-9]{0,3}$'),
  record_id uuid,
  revision_id uuid,
  measurement_id uuid,
  analysis_id uuid,
  sequence integer,
  selected_version integer,
  PRIMARY KEY(space_id,report_id,position),
  UNIQUE(space_id,report_id,code),
  FOREIGN KEY(space_id,report_id) REFERENCES report_baselines,
  FOREIGN KEY(space_id,record_id) REFERENCES records,
  FOREIGN KEY(space_id,revision_id) REFERENCES revisions,
  FOREIGN KEY(space_id,measurement_id) REFERENCES measurements,
  FOREIGN KEY(space_id,analysis_id,sequence) REFERENCES analysis_events,
  CHECK (CASE left(code,1)
    WHEN 'A' THEN record_id IS NULL AND revision_id IS NULL AND measurement_id IS NULL
      AND analysis_id IS NOT NULL AND sequence IS NOT NULL
      AND (selected_version IS NULL OR selected_version BETWEEN 1 AND sequence)
    ELSE record_id IS NOT NULL AND revision_id IS NOT NULL
      AND (measurement_id IS NOT NULL)=(left(code,1)='M')
      AND analysis_id IS NULL AND sequence IS NULL AND selected_version IS NULL END)
);
CREATE INDEX report_record_pins ON report_pins(space_id,record_id,revision_id) WHERE record_id IS NOT NULL;
CREATE INDEX report_measurement_pins ON report_pins(space_id,measurement_id) WHERE measurement_id IS NOT NULL;
CREATE INDEX report_analysis_pins ON report_pins(space_id,analysis_id,sequence) WHERE analysis_id IS NOT NULL;

ALTER TABLE report_baselines ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_pins ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON report_baselines USING(space_id=current_space()) WITH CHECK(space_id=current_space());
CREATE POLICY scope ON report_revisions USING(space_id=current_space()) WITH CHECK(space_id=current_space());
CREATE POLICY scope ON report_pins USING(space_id=current_space()) WITH CHECK(space_id=current_space());
GRANT SELECT, INSERT ON report_baselines,report_pins TO eln_app;
GRANT SELECT, INSERT(space_id,report_id,version,body,restores,author_id,operation_id,committed_at)
  ON report_revisions TO eln_app;
