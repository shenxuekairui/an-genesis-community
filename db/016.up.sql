-- One optional immutable field group per revision. The ordinary record
-- snapshot stays compatible with existing mobile and desktop clients.
ALTER TABLE revisions ADD COLUMN field_bindings jsonb;
ALTER TABLE revisions ADD CONSTRAINT field_group_shape CHECK (field_bindings IS NULL OR
  (jsonb_typeof(field_bindings)='object' AND jsonb_typeof(field_bindings->'fields')='array'
   AND jsonb_array_length(field_bindings->'fields')<=256
   AND (field_bindings ? 'template' OR jsonb_array_length(field_bindings->'fields')>0)) IS TRUE);

CREATE FUNCTION check_revision_fields() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  slots jsonb := NEW.field_bindings->'fields';
  layout jsonb;
BEGIN
  IF NEW.field_bindings ? 'template' THEN
    SELECT snapshot->'pins' INTO layout FROM public.template_versions
      WHERE space_id=NEW.space_id AND template_id=(NEW.field_bindings#>>'{template,templateId}')::uuid
        AND to_jsonb(version)=NEW.field_bindings#>'{template,version}'
        AND snapshot->'removed'='false'::jsonb;
    IF layout IS NULL OR EXISTS (
      SELECT FROM jsonb_array_elements(layout) WITH ORDINALITY AS p(pin,n)
      WHERE pin->'fieldVersionId' IS DISTINCT FROM slots->(n::int-1)->'fieldVersionId'
    ) THEN RAISE EXCEPTION 'Revision template mismatch' USING ERRCODE='23514'; END IF;
  END IF;
  IF EXISTS (
    SELECT FROM jsonb_array_elements(slots) AS s(slot)
    LEFT JOIN public.field_versions f ON f.space_id=NEW.space_id AND f.field_version_id=(slot->>'fieldVersionId')::uuid
    GROUP BY f.field_id
    HAVING f.field_id IS NULL OR count(*)>1 OR bool_or(slot ? 'entry' AND
      slot#>'{entry,fieldVersionId}' IS DISTINCT FROM slot->'fieldVersionId')
  ) THEN RAISE EXCEPTION 'Revision field mismatch' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_revision_fields BEFORE INSERT ON revisions
  FOR EACH ROW WHEN (NEW.field_bindings IS NOT NULL) EXECUTE FUNCTION check_revision_fields();
