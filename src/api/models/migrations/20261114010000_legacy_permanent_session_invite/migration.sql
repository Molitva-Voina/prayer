ALTER TABLE prayer.session_invitations
    ADD COLUMN token_ciphertext TEXT,
    ADD COLUMN legacy_permanent BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE prayer.session_invitations AS invitation
SET legacy_permanent = TRUE
FROM prayer.legacy_invite_exports AS legacy
WHERE legacy.session_id = invitation.session_id
  AND invitation.token_hash = encode(sha256(convert_to(legacy.token, 'UTF8')), 'hex')
  AND invitation.revoked_at IS NULL;

CREATE UNIQUE INDEX uq_prayer_session_legacy_permanent_invite
    ON prayer.session_invitations (session_id)
    WHERE legacy_permanent = TRUE AND revoked_at IS NULL;
