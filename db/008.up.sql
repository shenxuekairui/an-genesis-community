-- Ephemeral A-stage Markdown. Only confirmed results have a download handle.
CREATE TABLE markdown_previews (
  space_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  preview_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  record_id uuid,
  workflow_id uuid,
  version integer NOT NULL CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '24 hours',
  content bytea NOT NULL,
  bytes integer GENERATED ALWAYS AS (octet_length(content)) STORED,
  sha256 text NOT NULL CHECK (sha256 = encode(sha256(content), 'hex')),
  counts jsonb NOT NULL,
  external_count integer NOT NULL CHECK (external_count >= 0),
  missing_count integer NOT NULL CHECK (missing_count >= 0),
  warnings jsonb NOT NULL,
  PRIMARY KEY (space_id, preview_id),
  UNIQUE (space_id, snapshot_id),
  UNIQUE (space_id, actor_id, preview_id),
  FOREIGN KEY (space_id, actor_id) REFERENCES users(space_id,id),
  FOREIGN KEY (space_id, record_id, version) REFERENCES revisions(space_id,record_id,version),
  FOREIGN KEY (space_id, workflow_id, version) REFERENCES workflow_versions,
  CHECK (num_nonnulls(record_id,workflow_id) = 1),
  CHECK (bytes > 0 AND bytes <= 16777216),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours')
);
CREATE INDEX markdown_expiry ON markdown_previews(space_id, expires_at);
CREATE TABLE markdown_exports (
  space_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  preview_id uuid NOT NULL,
  job_id uuid NOT NULL,
  result_id uuid NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (space_id, result_id),
  UNIQUE (space_id, preview_id),
  UNIQUE (space_id, job_id),
  FOREIGN KEY (space_id,actor_id,preview_id)
    REFERENCES markdown_previews(space_id,actor_id,preview_id) ON DELETE CASCADE
);
ALTER TABLE markdown_previews ENABLE ROW LEVEL SECURITY;
ALTER TABLE markdown_exports ENABLE ROW LEVEL SECURITY;
CREATE POLICY preview_read ON markdown_previews FOR SELECT USING (space_id=current_space());
CREATE POLICY preview_create ON markdown_previews FOR INSERT WITH CHECK (space_id=current_space());
CREATE POLICY preview_cleanup ON markdown_previews FOR DELETE
  USING (space_id=current_space() AND expires_at <= statement_timestamp());
CREATE POLICY scope ON markdown_exports USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT, DELETE ON markdown_previews TO eln_app;
GRANT SELECT, INSERT ON markdown_exports TO eln_app;
