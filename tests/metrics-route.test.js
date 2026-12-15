const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_MODE = 'trusted_headers';
process.env.DATABASE_URL = 'postgresql://prayer:example@localhost:5432/prayer?schema=prayer';
process.env.METRICS_BEARER_TOKEN = 'route-monitoring-token';

test('/metrics bypasses user Identity and requires the monitoring bearer', async () => {
  const { prisma } = require('../src/api/models');
  prisma.outboxEvent.count = async () => 0;
  prisma.outboxEvent.findFirst = async () => null;
  prisma.sessionConnection.count = async () => 0;
  prisma.guestConnection.count = async () => 0;
  prisma.guestConnection.groupBy = async () => [];
  prisma.guestConnection.findFirst = async () => null;
  prisma.mediaJob.count = async () => 0;
  prisma.sessionApproval.count = async () => 0;
  prisma.assetUploadSession.count = async () => 0;
  prisma.metricCounter.findMany = async () => [
    { name: 'broker_confirm_failures', value: 4n },
    { name: 'guest_connections_expired', value: 1n },
  ];
  prisma.$queryRaw = async ([sql]) =>
    sql.includes('max(delivered_at)') ? [{ failed: 2n, acknowledged: 123n }] : [{ value: 1n }];
  const app = require('../src/app');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await fetch(`${base}/health`);
    const missing = await fetch(`${base}/metrics`);
    assert.equal(missing.status, 401);
    const userJwt = await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer ordinary-user-jwt' } });
    assert.equal(userJwt.status, 401);
    const valid = await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer route-monitoring-token' } });
    assert.equal(valid.status, 200);
    assert.match(valid.headers.get('content-type'), /^text\/plain/);
    assert.match(valid.headers.get('cache-control'), /no-store/);
    const body = await valid.text();
    assert.match(body, /prayer_broker_confirm_failures_total 4\n/);
    assert.match(body, /prayer_guest_connections_expired_total 1\n/);
    assert.match(body, /prayer_outbox_failed 2\n/);
    assert.match(body, /prayer_outbox_last_ack_timestamp_seconds 123\n/);
    for (const series of [
      'prayer_guest_connections_active',
      'prayer_guest_sessions_active',
      'prayer_guest_cleanup_lag_seconds',
      'prayer_guest_session_connections_max',
      'prayer_database_errors_total',
      'prayer_dependency_errors_total',
      'prayer_event_outbox_pending',
      'prayer_notification_dead',
    ])
      assert.match(body, new RegExp(series));
    assert.match(body, /prayer_http_request_duration_seconds_bucket\{[^\n]*status_class="2xx"[^\n]*le="\+Inf"\}/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await prisma.$disconnect();
  }
});
