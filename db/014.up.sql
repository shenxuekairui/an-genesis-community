-- Immutable per-space field definitions. There is no separate mutable head.
CREATE TABLE field_versions (
  space_id uuid NOT NULL REFERENCES spaces,
  field_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  previous_version integer GENERATED ALWAYS AS (nullif(version - 1, 0)) STORED,
  field_version_id uuid NOT NULL CHECK (field_version_id <> field_id),
  author_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK (isfinite(committed_at)),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition)='object'),
  PRIMARY KEY(space_id,field_id,version),
  UNIQUE(space_id,field_version_id),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors(space_id,id),
  FOREIGN KEY(space_id,field_id,previous_version) REFERENCES field_versions(space_id,field_id,version)
);
ALTER TABLE field_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY field_scope ON field_versions USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT(space_id,field_id,version,field_version_id,author_id,operation_id,committed_at,definition)
  ON field_versions TO eln_app;
