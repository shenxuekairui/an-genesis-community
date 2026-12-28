-- Short-lived immutable downloads. Never use this table to restore user data.
CREATE TABLE handoff_exports (
  space_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  selection jsonb NOT NULL,
  lineage text NOT NULL CHECK (lineage ~ '^[0-9a-f]{64}$'),
  generated_at timestamptz NOT NULL CHECK (isfinite(generated_at)),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '24 hours',
  missing integer NOT NULL CHECK (missing >= 0),
  content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 67108864),
  bytes integer GENERATED ALWAYS AS (octet_length(content)) STORED,
  sha256 text NOT NULL CHECK (sha256 = encode(sha256(content),'hex')),
  PRIMARY KEY (space_id,snapshot_id),
  UNIQUE (space_id,operation_id),
  FOREIGN KEY (space_id,actor_id) REFERENCES users(space_id,id),
  FOREIGN KEY (space_id,workflow_id,version) REFERENCES workflow_versions,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CHECK ((selection->>'workflowId'=workflow_id::text AND selection->'version'=to_jsonb(version)) IS TRUE)
);
CREATE INDEX handoff_history ON handoff_exports(space_id,actor_id,workflow_id,version,created_at DESC);
CREATE INDEX handoff_expiry ON handoff_exports(space_id,expires_at);
ALTER TABLE handoff_exports ENABLE ROW LEVEL SECURITY;
CREATE POLICY handoff_read ON handoff_exports FOR SELECT USING (space_id=current_space());
CREATE POLICY handoff_write ON handoff_exports FOR INSERT WITH CHECK (space_id=current_space());
CREATE POLICY handoff_expire ON handoff_exports FOR DELETE
  USING (space_id=current_space() AND expires_at<=statement_timestamp());
GRANT SELECT, DELETE, INSERT(space_id,actor_id,snapshot_id,operation_id,workflow_id,version,
  selection,lineage,generated_at,missing,content,sha256) ON handoff_exports TO eln_app;
