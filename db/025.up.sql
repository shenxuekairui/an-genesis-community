CREATE TABLE structured_views (
  space_id uuid NOT NULL REFERENCES spaces,
  view_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  previous integer GENERATED ALWAYS AS (nullif(version - 1, 0)) STORED,
  operation_id uuid NOT NULL,
  payload jsonb NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY(space_id,view_id,version),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,view_id,previous) REFERENCES structured_views(space_id,view_id,version),
  CHECK ((snapshot->>'id'=view_id::text AND snapshot->'version'=to_jsonb(version)
    AND jsonb_typeof(snapshot->'settings')='object'
    AND jsonb_typeof(snapshot->'removed')='boolean') IS TRUE)
);
ALTER TABLE structured_views ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON structured_views USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT(space_id,view_id,version,operation_id,payload,snapshot) ON structured_views TO eln_app;
CREATE INDEX structured_field_heads ON revisions(space_id,record_id,version) WHERE field_bindings IS NOT NULL;
