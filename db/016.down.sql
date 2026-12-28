LOCK TABLE revisions IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM revisions WHERE field_bindings IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty record bindings';
  END IF;
END $$;
DROP TRIGGER validate_revision_fields ON revisions;
DROP FUNCTION check_revision_fields();
ALTER TABLE revisions DROP COLUMN field_bindings;
