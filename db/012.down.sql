LOCK TABLE trash_entries IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM trash_entries) THEN
    RAISE EXCEPTION 'Restore all trash entries before rolling back 012';
  END IF;
END $$;
DROP FUNCTION is_trashed(text,uuid);
DROP TABLE trash_entries;
ALTER TABLE records DROP CONSTRAINT trash_record_head;
ALTER TABLE sources DROP CONSTRAINT trash_source_head;
