LOCK TABLE model_jobs IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM model_jobs) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty model jobs';
  END IF;
END $$;
DROP TABLE model_jobs;
