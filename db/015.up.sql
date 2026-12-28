-- Preserve the exact layout, including hidden sections and display order.
CREATE TABLE template_versions (
  space_id uuid NOT NULL REFERENCES spaces,
  template_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  previous_version integer GENERATED ALWAYS AS (nullif(version - 1, 0)) STORED,
  author_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK (isfinite(committed_at)),
  snapshot jsonb NOT NULL,
  PRIMARY KEY(space_id,template_id,version),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors(space_id,id),
  FOREIGN KEY(space_id,template_id,previous_version) REFERENCES template_versions(space_id,template_id,version),
  CHECK ((snapshot->>'templateId'=template_id::text AND snapshot->'version'=to_jsonb(version)
    AND jsonb_typeof(snapshot->'removed')='boolean'
    AND jsonb_typeof(snapshot#>'{content,modules}')='array'
    AND jsonb_typeof(snapshot->'pins')='array'
    AND jsonb_array_length(snapshot->'pins')<=256
    AND (version>1 OR snapshot->'removed'='false'::jsonb)) IS TRUE)
);
ALTER TABLE template_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY template_scope ON template_versions USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT(space_id,template_id,version,author_id,operation_id,committed_at,snapshot)
  ON template_versions TO eln_app;

-- Both the referenced definitions and the template rows are append-only.
-- Check ordinal, identity and definition even for writes outside the HTTP handler.
CREATE FUNCTION check_record_template() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE prior jsonb;
BEGIN
  IF NEW.version>1 THEN
    SELECT snapshot INTO STRICT prior FROM public.template_versions
      WHERE space_id=NEW.space_id AND template_id=NEW.template_id AND version=NEW.version-1;
    IF prior->'removed'<>'false'::jsonb OR (NEW.snapshot->'removed'='true'::jsonb
      AND NEW.snapshot - 'version' - 'removed' <> prior - 'version' - 'removed') THEN
      RAISE EXCEPTION 'Invalid template transition' USING ERRCODE='23514';
    END IF;
  END IF;
  IF EXISTS (
    WITH slots AS (
      SELECT row_number() OVER (ORDER BY m.n, s.n) AS pos, s.slot
      FROM jsonb_array_elements(NEW.snapshot#>'{content,modules}') WITH ORDINALITY AS m(section,n)
      CROSS JOIN LATERAL jsonb_array_elements(m.section->'fields') WITH ORDINALITY AS s(slot,n)
    ), pins AS (
      SELECT pos, pin, count(*) OVER (PARTITION BY pin->>'fieldId') AS uses
      FROM jsonb_array_elements(NEW.snapshot->'pins') WITH ORDINALITY AS p(pin,pos)
    )
    SELECT FROM slots FULL JOIN pins USING(pos)
    LEFT JOIN public.field_versions f ON f.space_id=NEW.space_id AND f.field_version_id=(pin->>'fieldVersionId')::uuid
    WHERE (uses=1 AND f.field_id IS NOT NULL AND slot->'definition'=f.definition
      AND pin=jsonb_build_object('key',slot->'key','fieldId',f.field_id,'version',f.version,
        'fieldVersionId',f.field_version_id)) IS NOT TRUE
  ) THEN
    RAISE EXCEPTION 'Template field mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_record_template BEFORE INSERT ON template_versions
  FOR EACH ROW EXECUTE FUNCTION check_record_template();
