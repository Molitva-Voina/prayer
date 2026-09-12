-- Transcriber returns the final text to Prayer; recording files remain owned by Media.
ALTER TABLE prayer.media_jobs
  ADD COLUMN transcription_text TEXT;

ALTER TABLE prayer.media_jobs
  DROP CONSTRAINT media_jobs_result_reference_check;

ALTER TABLE prayer.media_jobs
  ADD CONSTRAINT media_jobs_result_reference_check CHECK (
    status <> 'succeeded'
    OR (kind = 'recording' AND nullif(btrim(result_storage_key), '') IS NOT NULL)
    OR (kind = 'transcription' AND nullif(btrim(transcription_text), '') IS NOT NULL)
  );
