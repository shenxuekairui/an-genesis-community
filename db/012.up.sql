-- A membership freezes the exact head. No history, folder membership,
-- file or blob is moved. Restore releases just this generation's handle.
ALTER TABLE records ADD CONSTRAINT trash_record_head UNIQUE (space_id,id,version);
ALTER TABLE sources ADD CONSTRAINT trash_source_head UNIQUE (space_id,id,version);
CREATE TABLE trash_entries (
  space_id uuid NOT NULL,
  trash_id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('record','source')),
  object_id uuid NOT NULL,
  version int NOT NULL CHECK (version > 0),
  deleted_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK (isfinite(deleted_at)),
  record_id uuid GENERATED ALWAYS AS (CASE WHEN kind='record' THEN object_id END) STORED,
  source_id uuid GENERATED ALWAYS AS (CASE WHEN kind='source' THEN object_id END) STORED,
  PRIMARY KEY(space_id,trash_id),
  UNIQUE(space_id,kind,object_id),
  FOREIGN KEY(space_id,record_id,version) REFERENCES records(space_id,id,version),
  FOREIGN KEY(space_id,source_id,version) REFERENCES sources(space_id,id,version)
);
ALTER TABLE trash_entries ENABLE ROW LEVEL SECURITY;
CREATE POLICY trash_scope ON trash_entries USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT(space_id,kind,object_id,version,deleted_at), DELETE ON trash_entries TO eln_app;

CREATE FUNCTION is_trashed(text,uuid) RETURNS boolean LANGUAGE sql STABLE STRICT AS
  'SELECT EXISTS (SELECT FROM trash_entries WHERE space_id=current_space() AND kind=$1 AND object_id=$2)';
REVOKE ALL ON FUNCTION is_trashed(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION is_trashed(text,uuid) TO eln_app;
