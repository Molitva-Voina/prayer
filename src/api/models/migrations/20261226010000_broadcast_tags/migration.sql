BEGIN;
SET LOCAL lock_timeout = '5s';
-- Existing broadcasts remain available. Interactive creation and content edits require 1–5 tags.
ALTER TABLE prayer.prayer_sessions ADD COLUMN tag_ids INTEGER[] NOT NULL DEFAULT '{}',
    ADD CONSTRAINT ck_prayer_session_tag_count CHECK (cardinality(tag_ids) <= 5);
CREATE INDEX idx_prayer_sessions_tags ON prayer.prayer_sessions USING gin (tag_ids);
COMMIT;
