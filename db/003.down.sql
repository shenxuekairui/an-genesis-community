DROP FUNCTION can_reserve;
ALTER TABLE sources DROP CONSTRAINT latest_source;
DROP TABLE source_files, files, source_versions, sources;
