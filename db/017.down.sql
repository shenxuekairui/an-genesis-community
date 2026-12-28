LOCK TABLE sample_events,sample_states,sample_parents IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM sample_events) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty sample history';
  END IF;
END $$;
DROP TABLE sample_parents,sample_states,sample_events;
DROP FUNCTION index_sample_event();
DROP FUNCTION check_sample_projection();
