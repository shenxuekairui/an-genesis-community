CREATE TABLE spaces (
  space_id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE preferences (
  space_id uuid PRIMARY KEY REFERENCES spaces,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  home text NOT NULL DEFAULT 'workbench'
);

CREATE FUNCTION current_space() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('eln.space_id', true), '')::uuid $$;

ALTER TABLE spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON spaces USING (space_id = current_space()) WITH CHECK (space_id = current_space());
CREATE POLICY scope ON preferences USING (space_id = current_space()) WITH CHECK (space_id = current_space());
GRANT SELECT ON spaces TO eln_app;
GRANT SELECT, INSERT, UPDATE ON preferences TO eln_app;
