-- Collapse the temporary three-value visibility model into the two PHP scenarios.
UPDATE prayer.prayer_sessions
SET visibility = 'invite_only'
WHERE visibility = 'private';

UPDATE prayer.prayer_sessions
SET description = name
WHERE nullif(btrim(description), '') IS NULL;

UPDATE prayer.prayer_sessions
SET visibility = 'public', format = 'regular'
WHERE urgency = 'sos';

UPDATE prayer.prayer_sessions
SET visibility = 'invite_only', urgency = 'normal'
WHERE format = 'family';

-- Every PHP translation automatically marked its creator as interested.
INSERT INTO prayer.session_likes (session_id, user_id)
SELECT id, created_by_user_id
FROM prayer.prayer_sessions
ON CONFLICT (session_id, user_id) DO NOTHING;

-- Invitation secrets are exported once by the migration operator and this staging table is then cleared.
-- PostgreSQL owner privileges only; it is never exposed by the runtime API.
CREATE TABLE prayer.legacy_invite_exports (
  session_id BIGINT PRIMARY KEY REFERENCES prayer.prayer_sessions(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  exported_at TIMESTAMPTZ(6)
);

WITH generated AS (
  SELECT session.id AS session_id,
         session.created_by_user_id,
         COALESCE(session.planned_end_at, CURRENT_TIMESTAMP + INTERVAL '30 days') AS expires_at,
         replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '') AS token
  FROM prayer.prayer_sessions AS session
  WHERE session.visibility = 'invite_only'
    AND session.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM prayer.session_invitations AS invitation
      WHERE invitation.session_id = session.id AND invitation.revoked_at IS NULL
    )
), inserted AS (
  INSERT INTO prayer.session_invitations
    (session_id, created_by_user_id, token_hash, expires_at, max_uses, use_count)
  SELECT session_id, created_by_user_id, encode(sha256(convert_to(token, 'UTF8')), 'hex'), expires_at, NULL, 0
  FROM generated
  RETURNING session_id
)
INSERT INTO prayer.legacy_invite_exports (session_id, token)
SELECT generated.session_id, generated.token
FROM generated
JOIN inserted USING (session_id);

DROP INDEX IF EXISTS prayer.idx_prayer_sessions_discovery;

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'prayer.prayer_sessions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%visibility%'
  LOOP
    EXECUTE format('ALTER TABLE prayer.prayer_sessions DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END;
$$;

ALTER TABLE prayer.prayer_sessions ALTER COLUMN visibility DROP DEFAULT;
ALTER TYPE prayer.session_visibility RENAME TO session_visibility_v2;
CREATE TYPE prayer.session_visibility AS ENUM ('public', 'invite_only');
ALTER TABLE prayer.prayer_sessions
  ALTER COLUMN visibility TYPE prayer.session_visibility
  USING visibility::text::prayer.session_visibility;
ALTER TABLE prayer.prayer_sessions ALTER COLUMN visibility SET DEFAULT 'public';
DROP TYPE prayer.session_visibility_v2;

ALTER TABLE prayer.prayer_sessions
  ADD CONSTRAINT ck_prayer_sessions_legacy_type
  CHECK (
    (format = 'regular' AND urgency = 'normal' AND visibility IN ('public', 'invite_only'))
    OR (format = 'family' AND urgency = 'normal' AND visibility = 'invite_only')
    OR (format = 'regular' AND urgency = 'sos' AND visibility = 'public')
  );

CREATE INDEX idx_prayer_sessions_discovery
  ON prayer.prayer_sessions (status, planned_at, id)
  WHERE deleted_at IS NULL AND visibility = 'public';

COMMENT ON COLUMN prayer.prayer_sessions.visibility IS
  'PHP parity: public for types 1/4; invite_only for types 2/3. private is accepted only as an HTTP input alias.';
