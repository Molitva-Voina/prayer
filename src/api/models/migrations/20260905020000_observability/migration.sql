CREATE TABLE prayer.metric_counters (
    name VARCHAR(120) PRIMARY KEY,
    value BIGINT NOT NULL DEFAULT 0 CHECK (value >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE prayer.metric_counters IS 'Durable low-cardinality counters updated by API and standalone worker processes.';
