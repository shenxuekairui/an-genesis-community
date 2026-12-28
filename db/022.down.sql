LOCK TABLE files,source_versions IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM files WHERE captured_at IS NOT NULL)
    OR EXISTS (SELECT FROM source_versions WHERE source->'files' @? '$[*].capturedAt') THEN
    RAISE EXCEPTION 'Cannot roll back capture metadata';
  END IF;
END $$;
ALTER TABLE files DROP COLUMN captured_at;
