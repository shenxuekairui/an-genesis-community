LOCK TABLE handoff_exports IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM handoff_exports WHERE expires_at>statement_timestamp()) THEN
    RAISE EXCEPTION 'Cannot roll back active handoff downloads';
  END IF;
END $$;
DROP TABLE handoff_exports;
