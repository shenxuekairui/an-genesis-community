-- Decisions survive job expiry and restoration. Only a live host knows the
-- transient identifiers needed to keep the same candidate from being used.
CREATE TABLE review_rejections (
  space_id uuid NOT NULL REFERENCES spaces,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  job_id uuid,
  suggestion_id uuid,
  basis jsonb NOT NULL,
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 2000 AND btrim(reason)<>''),
  author_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK(isfinite(committed_at)),
  target_record_id uuid GENERATED ALWAYS AS ((basis#>>'{targetRef,recordId}')::uuid) STORED,
  target_version integer GENERATED ALWAYS AS ((basis#>>'{targetRef,version}')::integer) STORED,
  PRIMARY KEY(space_id,id),
  FOREIGN KEY(space_id,target_record_id,target_version) REFERENCES revisions(space_id,record_id,version),
  CHECK ((basis->'targetRef'='null'::jsonb) OR (target_record_id IS NOT NULL AND target_version IS NOT NULL)),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors,
  CHECK ((job_id IS NULL)=(suggestion_id IS NULL)),
  CHECK ((jsonb_typeof(basis)='object' AND basis - 'targetRef' - 'sourceRefs'='{}'::jsonb
    AND jsonb_typeof(basis->'sourceRefs')='array' AND jsonb_array_length(basis->'sourceRefs') BETWEEN 1 AND 16
    AND jsonb_typeof(basis->'targetRef') IN ('object','null')) IS TRUE)
);
CREATE INDEX review_rejection_origin ON review_rejections(space_id,job_id,suggestion_id) WHERE job_id IS NOT NULL;
CREATE INDEX review_rejection_history ON review_rejections(space_id,committed_at DESC,id DESC);
CREATE INDEX review_rejection_target ON review_rejections(space_id,target_record_id,target_version);

CREATE TABLE review_rejection_undos (
  space_id uuid NOT NULL,
  rejection_id uuid NOT NULL,
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 2000 AND btrim(reason)<>''),
  author_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK(isfinite(committed_at)),
  PRIMARY KEY(space_id,rejection_id),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,rejection_id) REFERENCES review_rejections,
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors
);
ALTER TABLE review_rejections ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_rejection_undos ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON review_rejections USING(space_id=current_space()) WITH CHECK(space_id=current_space());
CREATE POLICY scope ON review_rejection_undos USING(space_id=current_space()) WITH CHECK(space_id=current_space());
GRANT SELECT, INSERT ON review_rejections,review_rejection_undos TO eln_app;
