ALTER TABLE prayer.prayer_sessions
  ADD COLUMN chat_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN chat_slow_mode_seconds INTEGER NOT NULL DEFAULT 0;

ALTER TABLE prayer.prayer_sessions
  ADD CONSTRAINT ck_prayer_sessions_chat_slow_mode
  CHECK (chat_slow_mode_seconds BETWEEN 0 AND 300);

COMMENT ON COLUMN prayer.prayer_sessions.chat_enabled IS
  'Whether ordinary participants may submit commemoration names during the live session.';
COMMENT ON COLUMN prayer.prayer_sessions.chat_slow_mode_seconds IS
  'Minimum delay between participant submissions; hosts and moderators are exempt.';
