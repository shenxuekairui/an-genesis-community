LOCK TABLE template_versions IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM template_versions) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty record templates';
  END IF;
END $$;
DROP TABLE template_versions;
DROP FUNCTION check_record_template();
