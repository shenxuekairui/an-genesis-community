-- Isolated test rollback only. Retain 007 when rolling application code back.
DROP TABLE workflow_pins;
DROP TABLE workflow_versions;
DROP FUNCTION check_workflow_pin();
DROP FUNCTION index_workflow_steps();
