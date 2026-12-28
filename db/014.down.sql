LOCK TABLE field_versions IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM field_versions) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty field definitions';
  END IF;
END $$;
DROP TABLE field_versions;
