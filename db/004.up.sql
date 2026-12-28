CREATE TABLE records (
  space_id uuid NOT NULL REFERENCES spaces,
  id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  snapshot jsonb NOT NULL,
  PRIMARY KEY(space_id,id),
  CHECK (snapshot->>'recordId'=id::text AND (snapshot->>'version')::integer=version)
);
CREATE TABLE runs (
  space_id uuid NOT NULL, id uuid NOT NULL, record_id uuid NOT NULL,
  execution text NOT NULL CHECK (execution IN ('running','ended','aborted')),
  PRIMARY KEY(space_id,id), UNIQUE(space_id,record_id),
  FOREIGN KEY(space_id,record_id) REFERENCES records
);
CREATE TABLE revisions (
  space_id uuid NOT NULL, id uuid NOT NULL, record_id uuid NOT NULL, version integer NOT NULL,
  operation_id uuid NOT NULL, action text NOT NULL, author_id uuid NOT NULL,
  reason text, undoes uuid, snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(space_id,id), UNIQUE(space_id,record_id,version),
  FOREIGN KEY(space_id,record_id) REFERENCES records,
  FOREIGN KEY(space_id,undoes) REFERENCES revisions,
  CHECK (snapshot->>'recordId'=record_id::text AND snapshot->>'revisionId'=id::text
    AND (snapshot->>'version')::integer=version)
);
CREATE INDEX revision_group ON revisions(space_id,operation_id);
CREATE UNIQUE INDEX single_undo ON revisions(space_id,undoes) WHERE undoes IS NOT NULL;
ALTER TABLE records ADD CONSTRAINT latest_record FOREIGN KEY(space_id,id,version)
  REFERENCES revisions(space_id,record_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE record_sources (
  space_id uuid NOT NULL, revision_id uuid NOT NULL, usage text NOT NULL, position integer NOT NULL,
  source_id uuid NOT NULL, source_version integer NOT NULL, locator jsonb,
  PRIMARY KEY(space_id,revision_id,usage,position),
  FOREIGN KEY(space_id,revision_id) REFERENCES revisions,
  FOREIGN KEY(space_id,source_id,source_version) REFERENCES source_versions
);
CREATE INDEX source_records ON record_sources(space_id,source_id,source_version);
CREATE TABLE record_links (
  space_id uuid NOT NULL, revision_id uuid NOT NULL, target_id uuid NOT NULL,
  PRIMARY KEY(space_id,revision_id,target_id),
  FOREIGN KEY(space_id,revision_id) REFERENCES revisions,
  FOREIGN KEY(space_id,target_id) REFERENCES records
);
CREATE INDEX record_references ON record_links(space_id,target_id);
CREATE TABLE events (
  space_id uuid NOT NULL, id uuid NOT NULL, revision_id uuid NOT NULL,
  kind text NOT NULL, occurred jsonb NOT NULL, body text NOT NULL, recorded_at timestamptz NOT NULL,
  PRIMARY KEY(space_id,id),
  FOREIGN KEY(space_id,revision_id) REFERENCES revisions
);
CREATE TABLE folders (
  space_id uuid NOT NULL REFERENCES spaces, id uuid NOT NULL, version integer NOT NULL DEFAULT 1,
  kind text NOT NULL CHECK (kind IN ('folder','tag','project','series')),
  label text NOT NULL, removed boolean NOT NULL DEFAULT false, PRIMARY KEY(space_id,id)
);
CREATE TABLE folder_records (
  space_id uuid NOT NULL, folder_id uuid NOT NULL, record_id uuid NOT NULL,
  PRIMARY KEY(space_id,folder_id,record_id),
  FOREIGN KEY(space_id,folder_id) REFERENCES folders,
  FOREIGN KEY(space_id,record_id) REFERENCES records
);
CREATE INDEX membership ON folder_records(space_id,record_id);
ALTER TABLE records ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON records USING (space_id=current_space()) WITH CHECK (space_id=current_space());
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON runs USING (space_id=current_space()) WITH CHECK (space_id=current_space());
ALTER TABLE revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON revisions USING (space_id=current_space()) WITH CHECK (space_id=current_space());
ALTER TABLE record_sources ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON record_sources USING (space_id=current_space()) WITH CHECK (space_id=current_space());
ALTER TABLE record_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON record_links USING (space_id=current_space()) WITH CHECK (space_id=current_space());
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON events USING (space_id=current_space()) WITH CHECK (space_id=current_space());
ALTER TABLE folders ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON folders USING (space_id=current_space()) WITH CHECK (space_id=current_space());
ALTER TABLE folder_records ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON folder_records USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT,INSERT ON records,runs,revisions,record_sources,record_links,events,folders,folder_records TO eln_app;
GRANT UPDATE(version,snapshot) ON records TO eln_app;
GRANT UPDATE(execution) ON runs TO eln_app;
GRANT UPDATE(version,removed) ON folders TO eln_app;
GRANT DELETE ON folder_records TO eln_app;
