-- 009 -> 010. Only an authorized session can spend a package preflight.
-- No package contents, browser filenames, cookies or bearer tokens.
ALTER TABLE sessions ADD CONSTRAINT session_owner UNIQUE (user_id,id);
CREATE TABLE restore_validations (
  space_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  session_id uuid NOT NULL,
  validation_id uuid NOT NULL,
  package_id uuid NOT NULL,
  bytes bigint NOT NULL CHECK (bytes > 0 AND bytes <= 9007199254740991),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '30 minutes',
  consumed_at timestamptz,
  PRIMARY KEY (space_id,validation_id),
  FOREIGN KEY (space_id,actor_id) REFERENCES users(space_id,id),
  FOREIGN KEY (actor_id,session_id) REFERENCES sessions(user_id,id) ON DELETE CASCADE,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 minutes'),
  CHECK (consumed_at IS NULL OR (consumed_at >= created_at AND consumed_at < expires_at))
);
CREATE INDEX validation_expiry ON restore_validations(space_id,expires_at);
ALTER TABLE restore_validations ENABLE ROW LEVEL SECURITY;
CREATE POLICY validation_read ON restore_validations FOR SELECT USING (space_id=current_space());
CREATE POLICY validation_create ON restore_validations FOR INSERT
  WITH CHECK (space_id=current_space() AND consumed_at IS NULL);
CREATE POLICY validation_consume ON restore_validations FOR UPDATE
  USING (space_id=current_space() AND consumed_at IS NULL AND expires_at > statement_timestamp())
  WITH CHECK (space_id=current_space() AND consumed_at=statement_timestamp());
CREATE POLICY validation_cleanup ON restore_validations FOR DELETE
  USING (space_id=current_space() AND expires_at <= statement_timestamp());
GRANT SELECT, DELETE, INSERT(space_id,actor_id,session_id,validation_id,package_id,bytes,sha256),
  UPDATE(consumed_at) ON restore_validations TO eln_app;
