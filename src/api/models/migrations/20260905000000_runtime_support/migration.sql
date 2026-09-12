CREATE TABLE prayer.api_commands (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subject_user_id BIGINT NOT NULL CHECK (subject_user_id > 0),
    operation VARCHAR(120) NOT NULL CHECK (length(btrim(operation)) > 0),
    idempotency_key UUID NOT NULL,
    request_hash VARCHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    state VARCHAR(20) NOT NULL DEFAULT 'processing' CHECK (state IN ('processing', 'completed', 'failed')),
    resource_type VARCHAR(80),
    resource_id VARCHAR(120),
    response_status INTEGER CHECK (response_status BETWEEN 200 AND 599),
    result JSONB CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMPTZ,
    CONSTRAINT api_commands_scope_key UNIQUE (subject_user_id, operation, idempotency_key),
    CHECK ((state = 'completed') = (completed_at IS NOT NULL))
);
CREATE INDEX idx_api_commands_expiry ON prayer.api_commands (expires_at);

CREATE TABLE prayer.inbox_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source VARCHAR(64) NOT NULL CHECK (length(btrim(source)) > 0),
    event_id VARCHAR(160) NOT NULL CHECK (length(btrim(event_id)) > 0),
    payload_hash VARCHAR(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
    type VARCHAR(120) NOT NULL CHECK (length(btrim(type)) > 0),
    entity_id VARCHAR(160),
    event_version BIGINT CHECK (event_version >= 0),
    occurred_at TIMESTAMPTZ NOT NULL,
    state VARCHAR(20) NOT NULL DEFAULT 'processing' CHECK (state IN ('processing', 'processed', 'failed')),
    result JSONB CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at TIMESTAMPTZ,
    CONSTRAINT inbox_events_source_event_id_key UNIQUE (source, event_id),
    CHECK ((state = 'processed') = (processed_at IS NOT NULL))
);
CREATE INDEX idx_inbox_events_state ON prayer.inbox_events (state, created_at);

CREATE TABLE prayer.identity_subject_states (
    user_id BIGINT PRIMARY KEY CHECK (user_id > 0),
    version BIGINT NOT NULL CHECK (version >= 0),
    blocked BOOLEAN NOT NULL DEFAULT FALSE,
    deleted BOOLEAN NOT NULL DEFAULT FALSE,
    occurred_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE prayer.rate_limit_buckets (
    bucket_key VARCHAR(250) PRIMARY KEY,
    window_start TIMESTAMPTZ NOT NULL,
    count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
    expires_at TIMESTAMPTZ NOT NULL,
    CHECK (expires_at > window_start)
);
CREATE INDEX idx_rate_limit_buckets_expiry ON prayer.rate_limit_buckets (expires_at);

ALTER TABLE prayer.media_jobs ADD COLUMN source_job_id UUID;
ALTER TABLE prayer.media_jobs
  ADD CONSTRAINT media_jobs_source_job_id_fkey FOREIGN KEY (source_job_id)
  REFERENCES prayer.media_jobs(id) ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE prayer.media_jobs
  ADD CONSTRAINT media_jobs_kind_source_job_id_key UNIQUE (kind, source_job_id);
ALTER TABLE prayer.media_jobs
  ADD CONSTRAINT media_jobs_source_shape_check CHECK (
    (kind = 'recording' AND source_job_id IS NULL)
    OR (kind = 'transcription' AND source_job_id IS NOT NULL)
  ) NOT VALID;

CREATE FUNCTION prayer.validate_media_job_source() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE source prayer.media_jobs;
BEGIN
  IF NEW.kind = 'transcription' THEN
    SELECT * INTO source FROM prayer.media_jobs WHERE id = NEW.source_job_id FOR UPDATE;
    IF NOT FOUND OR source.kind <> 'recording' OR source.session_id <> NEW.session_id THEN
      RAISE EXCEPTION 'Transcription source must be a recording from the same session';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER validate_media_job_source BEFORE INSERT OR UPDATE ON prayer.media_jobs
  FOR EACH ROW EXECUTE FUNCTION prayer.validate_media_job_source();
