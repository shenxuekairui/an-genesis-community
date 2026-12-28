ALTER TABLE records DROP CONSTRAINT current_revision, DROP CONSTRAINT snapshot_identity, DROP COLUMN revision_id;
ALTER TABLE revisions DROP CONSTRAINT restore_source, DROP COLUMN restores, DROP CONSTRAINT revision_identity, DROP CONSTRAINT snapshot_identity, DROP CONSTRAINT local_author;
ALTER TABLE users DROP CONSTRAINT space_author;
