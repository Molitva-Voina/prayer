ALTER TABLE "prayer"."prayer_sessions"
  ADD COLUMN "automatic_schedule_key" VARCHAR(180),
  ADD COLUMN "automatic_schedule_window_id" BIGINT;

ALTER TABLE "prayer"."prayer_sessions"
  ADD CONSTRAINT "prayer_sessions_automatic_schedule_key_key"
  UNIQUE ("automatic_schedule_key");
