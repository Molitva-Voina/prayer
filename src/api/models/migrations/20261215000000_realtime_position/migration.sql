BEGIN;
ALTER TABLE prayer.outbox ADD COLUMN stream_position bigint;
CREATE SEQUENCE prayer.realtime_position OWNED BY prayer.outbox.stream_position;
CREATE FUNCTION prayer.assign_realtime_position() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A later writer for this session cannot allocate a position before we commit.
  PERFORM pg_advisory_xact_lock(hashtextextended('sse:' || NEW.session_id::text, 0));
  NEW.stream_position := nextval('prayer.realtime_position');
  RETURN NEW;
END;
$$;
CREATE TRIGGER outbox_realtime_position BEFORE INSERT ON prayer.outbox
  FOR EACH ROW WHEN (NEW.topic = 'prayer.realtime.changed')
  EXECUTE FUNCTION prayer.assign_realtime_position();
CREATE INDEX idx_prayer_outbox_stream ON prayer.outbox(session_id, stream_position)
  WHERE stream_position IS NOT NULL;
COMMIT;
