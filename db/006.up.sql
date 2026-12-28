LOCK TABLE records, revisions, runs IN SHARE ROW EXCLUSIVE MODE;
-- Validate the final state, not the intermediate state between the head, run and revision writes.
CREATE FUNCTION record_consistent(tenant uuid, target uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM records r
    JOIN revisions v ON (v.space_id,v.record_id,v.version)=(r.space_id,r.id,r.version)
    LEFT JOIN runs x ON (x.space_id,x.record_id)=(r.space_id,r.id)
    WHERE r.space_id=tenant AND r.id=target
      AND v.snapshot=r.snapshot AND v.id=r.revision_id
      AND NOT EXISTS (SELECT 1 FROM revisions later WHERE later.space_id=tenant
        AND later.record_id=target AND later.version>r.version)
      AND (r.snapshot->>'execution') IN ('draft','planned','running','ended','aborted','cancelled')
      AND CASE WHEN x.id IS NULL THEN
        NOT (r.snapshot ? 'runId') AND r.snapshot->>'execution' IN ('draft','planned','cancelled')
      ELSE x.id::text=r.snapshot->>'runId' AND x.execution=r.snapshot->>'execution' END
  )
$$;

-- Refuse an upgrade that would conceal an earlier mismatch or a gap. Never synthesize missing history.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM records WHERE NOT record_consistent(space_id,id)) OR
     EXISTS (SELECT 1 FROM revisions r WHERE r.version<1 OR (r.version>1 AND NOT EXISTS (
       SELECT 1 FROM revisions p WHERE (p.space_id,p.record_id,p.version)=(r.space_id,r.record_id,r.version-1)))) THEN
    RAISE EXCEPTION 'Existing record history mismatch' USING ERRCODE='23514', CONSTRAINT='record_consistency';
  END IF;
END $$;

CREATE FUNCTION check_record_history() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  target uuid;
BEGIN
  IF TG_TABLE_NAME='records' THEN
    target := NEW.id;
  ELSE
    target := NEW.record_id;
  END IF;
  IF TG_TABLE_NAME='revisions' THEN
    IF NEW.version<1 OR (NEW.version>1 AND NOT EXISTS (SELECT 1 FROM revisions p
        WHERE (p.space_id,p.record_id,p.version)=(NEW.space_id,target,NEW.version-1))) THEN
      RAISE EXCEPTION 'Missing preceding revision' USING ERRCODE='23514', CONSTRAINT='record_consistency';
    END IF;
  END IF;
  IF NOT record_consistent(NEW.space_id,target) THEN
    RAISE EXCEPTION 'Record history mismatch' USING ERRCODE='23514', CONSTRAINT='record_consistency';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER check_head AFTER INSERT OR UPDATE ON records
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_record_history();
CREATE CONSTRAINT TRIGGER check_run AFTER INSERT OR UPDATE ON runs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_record_history();
CREATE CONSTRAINT TRIGGER check_revision AFTER INSERT ON revisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_record_history();
