CREATE TABLE sources (
  space_id uuid NOT NULL REFERENCES spaces,
  id uuid NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(space_id,id)
);
CREATE TABLE source_versions (
  space_id uuid NOT NULL,
  source_id uuid NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  author_id uuid NOT NULL,
  parent_version int,
  source jsonb NOT NULL CHECK (source->>'kind' IN ('managed','text','external')),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(space_id,source_id,version),
  FOREIGN KEY(space_id,source_id) REFERENCES sources,
  FOREIGN KEY(space_id,source_id,parent_version) REFERENCES source_versions,
  CHECK ((version=1 AND parent_version IS NULL) OR (parent_version IS NOT NULL AND version=parent_version+1))
);
ALTER TABLE sources ADD CONSTRAINT latest_source FOREIGN KEY(space_id,id,version)
  REFERENCES source_versions DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE files (
  space_id uuid NOT NULL,
  id uuid NOT NULL,
  source_id uuid NOT NULL,
  local_file_id uuid NOT NULL,
  name text NOT NULL,
  media_type text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz,
  PRIMARY KEY(space_id,id),
  UNIQUE(space_id,source_id,local_file_id),
  UNIQUE(space_id,source_id,id),
  FOREIGN KEY(space_id,source_id) REFERENCES sources
);
CREATE TABLE source_files (
  space_id uuid NOT NULL,
  source_id uuid NOT NULL,
  version int NOT NULL,
  position int NOT NULL CHECK (position >= 0),
  file_id uuid NOT NULL,
  PRIMARY KEY(space_id,source_id,version,position),
  UNIQUE(space_id,source_id,version,file_id),
  FOREIGN KEY(space_id,source_id,version) REFERENCES source_versions,
  FOREIGN KEY(space_id,source_id,file_id) REFERENCES files(space_id,source_id,id)
);
CREATE INDEX file_digest ON files(space_id,sha256);
CREATE INDEX file_name ON files(space_id,name);
CREATE INDEX pending_files ON files(verified_at) WHERE verified_at IS NULL;
CREATE INDEX source_time ON sources(space_id,created_at,id);

ALTER TABLE sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE source_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE files ENABLE ROW LEVEL SECURITY;
ALTER TABLE source_files ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON sources USING (space_id=current_space()) WITH CHECK (space_id=current_space());
CREATE POLICY scope ON source_versions USING (space_id=current_space()) WITH CHECK (space_id=current_space());
CREATE POLICY scope ON files USING (space_id=current_space()) WITH CHECK (space_id=current_space());
CREATE POLICY scope ON source_files USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT,INSERT ON sources,source_versions,files,source_files TO eln_app;
GRANT UPDATE(version) ON sources TO eln_app;
GRANT UPDATE(verified_at) ON files TO eln_app;

-- Return only the allocation decision. Pending reservations in every space share one physical volume.
CREATE FUNCTION can_reserve(requested bigint, available bigint) RETURNS boolean
  LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT requested >= 0 AND requested + coalesce(sum(bytes),0) <= available
    FROM public.files WHERE verified_at IS NULL
  $$;
REVOKE ALL ON FUNCTION can_reserve FROM PUBLIC;
GRANT EXECUTE ON FUNCTION can_reserve TO eln_app;
