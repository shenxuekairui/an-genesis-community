LOCK TABLE batch_compensations IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM batch_compensations) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty batch compensations';
  END IF;
END $$;

CREATE OR REPLACE VIEW visible_analyses WITH (security_invoker=true) AS
  SELECT space_id,analysis_id FROM analysis_inputs
  WHERE space_id=current_space() AND current_user='eln_app'
  GROUP BY space_id,analysis_id HAVING bool_and(record_id IS NOT NULL AND NOT is_trashed('record',record_id));
CREATE OR REPLACE FUNCTION is_trashed(text,uuid) RETURNS boolean LANGUAGE sql STABLE STRICT AS
  'SELECT EXISTS (SELECT FROM trash_entries WHERE space_id=current_space() AND kind=$1 AND object_id=$2)';
DROP TABLE batch_compensations;
