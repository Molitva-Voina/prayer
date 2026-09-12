CREATE TABLE prayer.guest_admissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id BIGINT NOT NULL,
    token_hash VARCHAR(64) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    revoke_reason TEXT,
    CONSTRAINT guest_admissions_token_hash_key UNIQUE (token_hash),
    CONSTRAINT guest_admissions_id_session_id_key UNIQUE (id, session_id),
    CONSTRAINT guest_admissions_session_id_fkey FOREIGN KEY (session_id)
      REFERENCES prayer.prayer_sessions(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    CHECK (expires_at > created_at),
    CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE INDEX idx_guest_admissions_expiry ON prayer.guest_admissions (session_id, expires_at);

CREATE TABLE prayer.guest_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id BIGINT NOT NULL,
    admission_id UUID NOT NULL,
    connected_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    disconnected_at TIMESTAMPTZ,
    disconnect_reason TEXT,
    media_access_version BIGINT NOT NULL DEFAULT 1 CHECK (media_access_version > 0),
    CONSTRAINT guest_connections_session_id_fkey FOREIGN KEY (session_id)
      REFERENCES prayer.prayer_sessions(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
    CONSTRAINT guest_connections_admission_session_fkey FOREIGN KEY (admission_id, session_id)
      REFERENCES prayer.guest_admissions(id, session_id) ON DELETE RESTRICT ON UPDATE NO ACTION,
    CHECK (last_seen_at >= connected_at),
    CHECK ((disconnected_at IS NULL) = (disconnect_reason IS NULL)),
    CHECK (disconnected_at IS NULL OR disconnected_at >= connected_at)
);
CREATE INDEX idx_guest_connections_active
  ON prayer.guest_connections (session_id, last_seen_at)
  WHERE disconnected_at IS NULL;
CREATE UNIQUE INDEX uq_guest_connections_active_admission
  ON prayer.guest_connections (admission_id)
  WHERE disconnected_at IS NULL;
