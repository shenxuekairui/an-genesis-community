-- 004 tables keep their original column order. Require a matching, space-local revision and author.
ALTER TABLE users ADD CONSTRAINT space_author UNIQUE(space_id,id);
ALTER TABLE revisions
  ADD COLUMN restores uuid,
  ADD CONSTRAINT restore_source FOREIGN KEY(space_id,restores) REFERENCES revisions,
  ADD CONSTRAINT local_author FOREIGN KEY(space_id,author_id) REFERENCES users(space_id,id),
  ADD CONSTRAINT snapshot_identity CHECK ((snapshot->>'recordId'=record_id::text
    AND snapshot->>'revisionId'=id::text AND snapshot->'version'=to_jsonb(version)) IS TRUE),
  ADD CONSTRAINT revision_identity UNIQUE(space_id,record_id,version,id);
ALTER TABLE records
  ADD COLUMN revision_id uuid GENERATED ALWAYS AS ((snapshot->>'revisionId')::uuid) STORED NOT NULL,
  ADD CONSTRAINT snapshot_identity CHECK ((snapshot->>'recordId'=id::text
    AND snapshot->'version'=to_jsonb(version) AND snapshot->>'revisionId'=revision_id::text) IS TRUE),
  ADD CONSTRAINT current_revision FOREIGN KEY(space_id,id,version,revision_id)
    REFERENCES revisions(space_id,record_id,version,id) DEFERRABLE INITIALLY DEFERRED;
