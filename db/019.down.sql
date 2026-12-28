LOCK TABLE measurements IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM measurements) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty measurements';
  END IF;
END $$;
DROP TABLE measurements;
DROP FUNCTION check_measurement();
