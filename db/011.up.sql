-- 010 -> 011. Authorization records stay on the issuing host. They are
-- excluded from the package, as are operation and session credentials.
CREATE TABLE private_backups (
  space_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  job_id uuid NOT NULL,
  package_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  bytes bigint NOT NULL CHECK (bytes > 0 AND bytes <= 9007199254740991),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '24 hours',
  PRIMARY KEY(space_id, job_id),
  UNIQUE(space_id, package_id),
  UNIQUE(space_id, operation_id),
  FOREIGN KEY(space_id,actor_id) REFERENCES users(space_id,id),
  FOREIGN KEY(space_id,operation_id) REFERENCES operations DEFERRABLE INITIALLY DEFERRED,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours')
);
CREATE INDEX private_backup_digest ON private_backups(space_id,actor_id,sha256,bytes);
CREATE INDEX private_backup_expiry ON private_backups(space_id,expires_at);
ALTER TABLE private_backups ENABLE ROW LEVEL SECURITY;
CREATE POLICY backup_read ON private_backups FOR SELECT USING (space_id=current_space());
CREATE POLICY backup_create ON private_backups FOR INSERT WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT(space_id,actor_id,job_id,package_id,operation_id,bytes,sha256)
  ON private_backups TO eln_app;
