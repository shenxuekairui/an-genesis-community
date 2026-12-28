LOCK TABLE batch_groups,batch_rows IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM batch_groups) OR EXISTS (SELECT FROM batch_rows) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty batch history';
  END IF;
END $$;
DROP TABLE batch_rows,batch_groups;
