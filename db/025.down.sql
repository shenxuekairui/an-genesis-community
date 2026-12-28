LOCK TABLE structured_views IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM structured_views) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty structured view history';
  END IF;
END $$;
DROP INDEX structured_field_heads;
DROP TABLE structured_views;
