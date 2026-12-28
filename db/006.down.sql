DROP TRIGGER check_revision ON revisions;
DROP TRIGGER check_run ON runs;
DROP TRIGGER check_head ON records;
DROP FUNCTION check_record_history();
DROP FUNCTION record_consistent(uuid,uuid);
