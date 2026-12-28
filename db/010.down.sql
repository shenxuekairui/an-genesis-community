-- Short-lived validation handles are intentionally invalid after rollback.
DROP TABLE restore_validations;
ALTER TABLE sessions DROP CONSTRAINT session_owner;
