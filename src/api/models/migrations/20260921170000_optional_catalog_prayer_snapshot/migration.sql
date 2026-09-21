DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  SELECT c.conname
    INTO constraint_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = 'prayer'
     AND t.relname = 'prayer_sessions'
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) LIKE '%prayer_name_snapshot%'
   LIMIT 1;

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE prayer.prayer_sessions DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE "prayer"."prayer_sessions"
  ADD CONSTRAINT "prayer_sessions_prayer_snapshot_check"
  CHECK (
    "status" = 'draft'
    OR "prayer_source" <> 'custom'
    OR (
      NULLIF(BTRIM("prayer_name_snapshot"), '') IS NOT NULL
      AND NULLIF(BTRIM("prayer_text_snapshot"), '') IS NOT NULL
    )
  );
