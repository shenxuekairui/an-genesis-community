-- Relative hierarchy is display metadata. Blob addressing remains space/file UUIDs.
ALTER TABLE files ADD COLUMN relative_path text;
ALTER TABLE files ADD CONSTRAINT directory_slot CHECK (relative_path IS NULL OR (
  length(relative_path) BETWEEN 1 AND 4096
  AND relative_path !~ '(^|/)([.]{1,2}|)(/|$)'
  AND relative_path !~ '[[:cntrl:]\\:*?"<>|]'
  AND split_part(relative_path,'/',-1)=name
));
