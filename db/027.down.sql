LOCK TABLE report_baselines, report_revisions, report_pins IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM report_baselines) OR EXISTS (SELECT FROM report_revisions)
    OR EXISTS (SELECT FROM report_pins) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty report history';
  END IF;
END $$;
DROP TABLE report_pins;
DROP TABLE report_revisions;
DROP TABLE report_baselines;
