LOCK TABLE analysis_events IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM analysis_events) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty analyses';
  END IF;
END $$;
DROP VIEW visible_analyses;
DROP VIEW analysis_inputs;
DROP TABLE analysis_events;
DROP FUNCTION check_analysis_event();
