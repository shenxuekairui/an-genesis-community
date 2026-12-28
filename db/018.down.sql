LOCK TABLE run_samples IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM run_samples) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty sample uses';
  END IF;
END $$;
DROP TABLE run_samples;
DROP FUNCTION check_sample_use();
