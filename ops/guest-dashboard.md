# Guest access dashboard

Recommended panels (no token, IP, connection or admission identifiers are labels):

- Current load: `prayer_guest_connections_active`, `prayer_guest_sessions_active`, `prayer_guest_session_connections_max`, `prayer_guest_capacity_limit`.
- Capacity conflicts: `rate(prayer_guest_capacity_rejections_total[5m]) / rate(prayer_http_requests_total{route="/:sessionId/guest-connections"}[5m])`.
- Credential failures: `rate(prayer_guest_token_failures_total[5m])`.
- Admission outcomes: `sum by (result) (rate(prayer_guest_admissions_total[5m]))`.
- Atomic admission p95: `histogram_quantile(0.95, sum by (le) (rate(prayer_guest_admission_transaction_duration_seconds_bucket[5m])))`.
- Cleanup: `prayer_guest_cleanup_lag_seconds` and `rate(prayer_guest_connections_expired_total[5m])`.
- Cleanup/revoke health: `prayer_guest_connections_stale`, `rate(prayer_guest_connection_timeouts_total[5m])`, `rate(prayer_guest_revocations_total[5m])`, plus pending/failed outbox gauges.

Alert rules are supplied in `ops/prayer-guest-alerts.yaml`.
