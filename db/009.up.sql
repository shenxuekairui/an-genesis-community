-- 008 -> 009. History can refer to an author without a login. Keep
-- the space-qualified FK for every kind of historical attribution.
LOCK TABLE users, source_versions, revisions, workflow_versions IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE space_authors (
  space_id uuid NOT NULL REFERENCES spaces,
  id uuid NOT NULL,
  account_id uuid,
  PRIMARY KEY (space_id, id),
  CHECK (account_id IS NULL OR account_id=id),
  FOREIGN KEY (space_id,account_id) REFERENCES users(space_id,id)
);
INSERT INTO space_authors(space_id,id,account_id) SELECT space_id,id,id FROM users;

CREATE FUNCTION register_account_author() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  INSERT INTO public.space_authors(space_id,id,account_id) VALUES (NEW.space_id,NEW.id,NEW.id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION register_account_author() FROM PUBLIC;
CREATE TRIGGER register_account_author AFTER INSERT ON users
  FOR EACH ROW EXECUTE FUNCTION register_account_author();

ALTER TABLE space_authors ENABLE ROW LEVEL SECURITY;
CREATE POLICY author_lookup ON space_authors FOR SELECT TO eln_app
  USING (space_id=current_space());
CREATE POLICY restore_author ON space_authors FOR INSERT TO eln_identity
  WITH CHECK (space_id=current_space() AND account_id IS NULL);
GRANT SELECT ON space_authors TO eln_app;
GRANT INSERT (space_id,id) ON space_authors TO eln_identity;

-- Validate old source authors too. Never manufacture a missing author to
-- conceal an orphan or a cross-space link during the upgrade.
ALTER TABLE source_versions ADD CONSTRAINT source_author
  FOREIGN KEY (space_id,author_id) REFERENCES space_authors;
ALTER TABLE revisions DROP CONSTRAINT local_author;
ALTER TABLE revisions ADD CONSTRAINT local_author
  FOREIGN KEY (space_id,author_id) REFERENCES space_authors;
ALTER TABLE workflow_versions DROP CONSTRAINT workflow_versions_space_id_author_id_fkey;
ALTER TABLE workflow_versions ADD CONSTRAINT workflow_author
  FOREIGN KEY (space_id,author_id) REFERENCES space_authors;
