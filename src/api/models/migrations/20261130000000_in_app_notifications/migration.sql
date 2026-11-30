CREATE TABLE prayer.in_app_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_user_id BIGINT NOT NULL CHECK (recipient_user_id > 0),
  type VARCHAR(80) NOT NULL CHECK (length(btrim(type)) > 0),
  title VARCHAR(200) NOT NULL CHECK (length(btrim(title)) > 0),
  body TEXT NOT NULL CHECK (length(btrim(body)) > 0),
  action_url VARCHAR(500),
  payload JSONB NOT NULL DEFAULT '{}'::JSONB CHECK (jsonb_typeof(payload) = 'object'),
  deduplication_key VARCHAR(250) NOT NULL UNIQUE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ,
  CHECK (action_url IS NULL OR action_url LIKE '/%'),
  CHECK (read_at IS NULL OR read_at >= created_at),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);

CREATE INDEX idx_in_app_notifications_recipient
  ON prayer.in_app_notifications (recipient_user_id, created_at DESC);
CREATE INDEX idx_in_app_notifications_inbox
  ON prayer.in_app_notifications (recipient_user_id, read_at, created_at DESC);
CREATE INDEX idx_in_app_notifications_unread
  ON prayer.in_app_notifications (recipient_user_id, created_at DESC)
  WHERE read_at IS NULL;
