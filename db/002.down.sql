REVOKE eln_app FROM eln_identity;
REVOKE INSERT ON spaces, preferences FROM eln_identity;
ALTER TABLE preferences DROP COLUMN pins, DROP COLUMN ai_enabled, DROP COLUMN text_model_id, DROP COLUMN vision_model_id;
DROP TABLE operations;
DROP TABLE reset_tokens, invitations, sessions, users;
