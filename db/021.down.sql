LOCK TABLE files,source_versions IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM files WHERE relative_path IS NOT NULL)
    OR EXISTS (SELECT FROM source_versions
      WHERE source#>'{details,missing}' IS NOT NULL OR source->'files' @? '$[*].relativePath') THEN
    RAISE EXCEPTION 'Cannot roll back directory or missing source metadata';
  END IF;
END $$;
ALTER TABLE files DROP COLUMN relative_path;
