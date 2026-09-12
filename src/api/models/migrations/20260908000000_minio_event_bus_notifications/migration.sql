ALTER TABLE prayer.assets
  ADD COLUMN width INTEGER,
  ADD COLUMN height INTEGER,
  ADD COLUMN sha256 VARCHAR(64);

ALTER TABLE prayer.prayer_sessions
  ADD COLUMN event_subject_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE prayer.prayer_sessions
  ADD CONSTRAINT prayer_sessions_event_subject_id_key UNIQUE (event_subject_id);

-- Media owns playback URLs and transcript contents. Prayer retains only result_storage_key as an opaque external reference.
ALTER TABLE prayer.media_jobs
  DROP COLUMN result_url CASCADE,
  DROP COLUMN transcription_text CASCADE;

ALTER TABLE prayer.media_jobs
  ADD CONSTRAINT media_jobs_result_reference_check CHECK (
    status <> 'succeeded' OR nullif(btrim(result_storage_key), '') IS NOT NULL
  );

CREATE TABLE prayer.asset_upload_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id BIGINT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  expected_byte_size BIGINT NOT NULL CHECK (expected_byte_size > 0),
  expected_mime_type VARCHAR(100) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'expired', 'failed')),
  expires_at TIMESTAMPTZ NOT NULL,
  completed_asset_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TIMESTAMPTZ,
  CONSTRAINT asset_upload_sessions_completed_asset_id_fkey
    FOREIGN KEY (completed_asset_id) REFERENCES prayer.assets(id) ON DELETE SET NULL
);

CREATE INDEX idx_asset_upload_sessions_cleanup
  ON prayer.asset_upload_sessions(status, expires_at);
CREATE INDEX idx_asset_upload_sessions_owner
  ON prayer.asset_upload_sessions(owner_user_id, created_at DESC);

COMMENT ON TABLE prayer.asset_upload_sessions IS
  'Owner-bound, expiring direct uploads into the private Prayer MinIO temporary prefix.';
