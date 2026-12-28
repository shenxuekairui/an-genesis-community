-- 008 cannot represent a non-login author. Refuse a lossy downgrade.
LOCK TABLE users, space_authors, source_versions, revisions, workflow_versions IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM space_authors WHERE account_id IS NULL) THEN
    RAISE EXCEPTION 'Historical attribution requires schema 009' USING ERRCODE='23514',
      CONSTRAINT='historical_author_required';
  END IF;
END $$;
ALTER TABLE workflow_versions DROP CONSTRAINT workflow_author;
ALTER TABLE workflow_versions ADD CONSTRAINT workflow_versions_space_id_author_id_fkey
  FOREIGN KEY (space_id,author_id) REFERENCES users(space_id,id);
ALTER TABLE revisions DROP CONSTRAINT local_author;
ALTER TABLE revisions ADD CONSTRAINT local_author
  FOREIGN KEY (space_id,author_id) REFERENCES users(space_id,id);
ALTER TABLE source_versions DROP CONSTRAINT source_author;
DROP TRIGGER register_account_author ON users;
DROP FUNCTION register_account_author();
DROP TABLE space_authors;
