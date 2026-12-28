-- One immutable submission per account operation. Group and row order are
-- part of the history. The replayable HTTP receipts are not restored by K7.
CREATE TABLE batch_groups (
  space_id uuid NOT NULL REFERENCES spaces,
  batch_id uuid NOT NULL,
  row_kind text NOT NULL CHECK (row_kind IN ('run','sample','reading')),
  ordinal integer NOT NULL CHECK (ordinal>0),
  previous integer GENERATED ALWAYS AS (nullif(ordinal-1,0)) STORED,
  operation_id uuid NOT NULL CHECK (operation_id<>batch_id),
  row_count integer NOT NULL CHECK (row_count BETWEEN 1 AND 5000),
  reading_record_id uuid,
  reading_revision_id uuid,
  reading_run_id uuid,
  reading_version integer,
  PRIMARY KEY(space_id,batch_id,ordinal),
  UNIQUE(space_id,operation_id),
  UNIQUE(space_id,batch_id,ordinal,row_kind),
  UNIQUE(space_id,batch_id,ordinal,row_kind,row_count),
  FOREIGN KEY(space_id,batch_id,previous,row_kind)
    REFERENCES batch_groups(space_id,batch_id,ordinal,row_kind),
  FOREIGN KEY(space_id,reading_record_id,reading_version) REFERENCES revisions(space_id,record_id,version),
  FOREIGN KEY(space_id,reading_revision_id) REFERENCES revisions,
  FOREIGN KEY(space_id,reading_run_id) REFERENCES runs,
  CHECK (CASE WHEN row_kind='reading' THEN
    reading_record_id IS NOT NULL AND reading_revision_id IS NOT NULL
    AND reading_run_id IS NOT NULL AND reading_version IS NOT DISTINCT FROM 1
    ELSE num_nonnulls(reading_record_id,reading_revision_id,reading_run_id,reading_version)=0 END)
);
CREATE UNIQUE INDEX batch_reading_anchor ON batch_groups(space_id,reading_run_id) WHERE ordinal=1;
CREATE INDEX batch_reading_record ON batch_groups(space_id,reading_record_id) WHERE reading_record_id IS NOT NULL;

CREATE TABLE batch_rows (
  space_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  ordinal integer NOT NULL,
  row_kind text NOT NULL,
  group_size integer NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND group_size),
  previous integer GENERATED ALWAYS AS (nullif(position-1,0)) STORED,
  row_id uuid NOT NULL CHECK (row_id<>batch_id),
  child_operation_id uuid NOT NULL,
  run_id uuid,
  sample_id uuid,
  sample_version integer GENERATED ALWAYS AS (CASE WHEN sample_id IS NOT NULL THEN 1 END) STORED,
  measurement_id uuid,
  use_event_id uuid,
  PRIMARY KEY(space_id,batch_id,row_id),
  UNIQUE(space_id,batch_id,ordinal,position),
  UNIQUE(space_id,child_operation_id),
  UNIQUE(space_id,run_id),
  UNIQUE(space_id,sample_id),
  UNIQUE(space_id,measurement_id),
  UNIQUE(space_id,use_event_id),
  FOREIGN KEY(space_id,batch_id,ordinal,row_kind,group_size)
    REFERENCES batch_groups(space_id,batch_id,ordinal,row_kind,row_count),
  FOREIGN KEY(space_id,batch_id,ordinal,previous)
    REFERENCES batch_rows(space_id,batch_id,ordinal,position),
  FOREIGN KEY(space_id,run_id) REFERENCES runs,
  FOREIGN KEY(space_id,sample_id,sample_version) REFERENCES sample_states,
  FOREIGN KEY(space_id,measurement_id) REFERENCES measurements,
  FOREIGN KEY(space_id,use_event_id) REFERENCES run_samples,
  CHECK ((row_kind='run')=(run_id IS NOT NULL)
    AND (row_kind='sample')=(sample_id IS NOT NULL)
    AND (row_kind='reading')=(measurement_id IS NOT NULL)
    AND (row_kind='run' OR use_event_id IS NULL))
);
-- A prefix is not a completed submission. The tail must exist at commit.
ALTER TABLE batch_groups ADD CONSTRAINT batch_tail
  FOREIGN KEY(space_id,batch_id,ordinal,row_count) REFERENCES batch_rows(space_id,batch_id,ordinal,position)
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE batch_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE batch_rows ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON batch_groups USING(space_id=current_space()) WITH CHECK(space_id=current_space());
CREATE POLICY scope ON batch_rows USING(space_id=current_space()) WITH CHECK(space_id=current_space());
GRANT SELECT, INSERT ON batch_groups,batch_rows TO eln_app;
