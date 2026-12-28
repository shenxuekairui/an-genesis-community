-- Preserve the acquisition clock string with its explicit offset. No backfill
-- from upload time or inferred file dates when the client has no observation.
ALTER TABLE files ADD COLUMN captured_at text;
ALTER TABLE files ADD CONSTRAINT capture_instant CHECK (captured_at IS NULL OR
  captured_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$');
