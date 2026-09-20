-- Link a prayer session to its source community without a cross-service FK.
ALTER TABLE "prayer"."prayer_sessions"
  ADD COLUMN "community_id" BIGINT;

CREATE INDEX "idx_prayer_sessions_community_schedule"
  ON "prayer"."prayer_sessions" ("community_id", "status", "planned_at");
