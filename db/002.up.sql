CREATE TABLE users (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL UNIQUE REFERENCES spaces,
  login text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  can_invite boolean NOT NULL DEFAULT false
);
CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  kind text NOT NULL CHECK (kind IN ('web','device')),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions(user_id) WHERE revoked_at IS NULL;
CREATE TABLE invitations (
  id uuid PRIMARY KEY,
  issuer_id uuid NOT NULL REFERENCES users,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  claimed_at timestamptz,
  CHECK (revoked_at IS NULL OR claimed_at IS NULL)
);
CREATE TABLE reset_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX reset_user ON reset_tokens(user_id) WHERE used_at IS NULL;
ALTER TABLE preferences
  ADD COLUMN pins text[] NOT NULL DEFAULT '{}',
  ADD COLUMN ai_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN text_model_id text,
  ADD COLUMN vision_model_id text;

CREATE TABLE operations (
  space_id uuid NOT NULL REFERENCES spaces,
  operation_id uuid NOT NULL,
  route text NOT NULL,
  payload jsonb NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY (space_id, operation_id)
);
ALTER TABLE operations ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON operations USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT ON operations TO eln_app;

-- Only the authentication service can establish an identity. App SQL has no credential access.
GRANT SELECT, INSERT, UPDATE(password_hash) ON users TO eln_identity;
GRANT SELECT, INSERT, UPDATE(revoked_at) ON sessions TO eln_identity;
GRANT SELECT, INSERT, UPDATE(revoked_at,claimed_at) ON invitations TO eln_identity;
GRANT SELECT, UPDATE(used_at) ON reset_tokens TO eln_identity;
GRANT INSERT ON spaces, preferences TO eln_identity;
GRANT eln_app TO eln_identity WITH INHERIT FALSE;
