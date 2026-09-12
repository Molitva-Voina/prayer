ALTER TABLE prayer.session_integrations
  ADD COLUMN media_credentials TEXT;

COMMENT ON COLUMN prayer.session_integrations.media_credentials IS
  'AES-256-GCM encrypted room PIN and TURN credential envelope returned by the legacy media server.';
