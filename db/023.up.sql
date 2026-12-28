-- Private runtime receipts. The approved image and context stay in the
-- short-lived in-process ticket. Never persist a provider credential.
CREATE TABLE model_jobs (
  space_id uuid NOT NULL REFERENCES spaces,
  id uuid NOT NULL,
  session_id uuid NOT NULL,
  model_id text NOT NULL,
  retry_of uuid,
  scope_hash text NOT NULL CHECK (scope_hash ~ '^[0-9a-f]{64}$'),
  source_refs jsonb NOT NULL CHECK (jsonb_typeof(source_refs)='array'),
  target_versions jsonb NOT NULL CHECK (jsonb_typeof(target_versions)='array'),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('running','cancelled','succeeded','failed')),
  elapsed_ms bigint NOT NULL DEFAULT 0 CHECK (elapsed_ms>=0),
  failure text CHECK (failure IN ('timeout','quota','unavailable','invalid_response','scope_changed')),
  suggestions jsonb,
  PRIMARY KEY (space_id,id),
  UNIQUE (space_id,retry_of),
  FOREIGN KEY (space_id,retry_of) REFERENCES model_jobs(space_id,id),
  CHECK ((status='failed')=(failure IS NOT NULL)),
  CHECK ((status='succeeded')=(suggestions IS NOT NULL))
);
CREATE INDEX model_jobs_recent ON model_jobs(space_id,started_at);
ALTER TABLE model_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON model_jobs USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT, UPDATE(status,elapsed_ms,failure,suggestions) ON model_jobs TO eln_app;
