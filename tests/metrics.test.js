const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

process.env.METRICS_BEARER_TOKEN = 'monitoring-test-token';
const metricsAuth = require('../src/middleware/metrics-auth');
const {
  httpMetrics,
  renderHttpMetrics,
  recordDatabaseError,
  recordDependencyError,
} = require('../src/middleware/metrics');
const guestMetrics = require('../src/middleware/guest-metrics');

test('metrics auth accepts only the dedicated constant-time machine bearer', () => {
  const invoke = (authorization) =>
    new Promise((resolve) => {
      const req = { get: () => authorization };
      metricsAuth(req, {}, (error) => resolve(error));
    });
  return Promise.all([invoke(undefined), invoke('Bearer user-jwt'), invoke('Bearer monitoring-test-token')]).then(
    ([missing, wrong, valid]) => {
      assert.equal(missing.statusCode, 401);
      assert.equal(missing.code, 'METRICS_AUTH_REQUIRED');
      assert.equal(wrong.statusCode, 401);
      assert.equal(wrong.code, 'METRICS_TOKEN_INVALID');
      assert.equal(valid, undefined);
    },
  );
});

test('Monitoring v2 counter, histogram and error series use bounded labels', () => {
  const res = new EventEmitter();
  res.statusCode = 204;
  const req = { method: 'POST', route: { path: '/:sessionId/guest-connections' } };
  httpMetrics(req, res, () => {});
  res.emit('finish');
  recordDatabaseError();
  recordDependencyError('identity');
  guestMetrics.admission('accepted');
  guestMetrics.admission('capacity');
  guestMetrics.observe('prayer_guest_admission_transaction_duration_seconds', 0.01);
  const body = [...renderHttpMetrics(), ...guestMetrics.renderGuestMetrics()].join('\n');
  assert.match(
    body,
    /prayer_http_requests_total\{method="POST",route="\/:sessionId\/guest-connections",status_class="2xx"\} 1/,
  );
  assert.match(body, /prayer_http_request_duration_seconds_bucket\{[^\n]*status_class="2xx",le="\+Inf"\} 1/);
  assert.match(body, /prayer_guest_admissions_total\{result="accepted"\} 1/);
  assert.match(body, /prayer_guest_admissions_total\{result="capacity"\} 1/);
  assert.match(body, /prayer_guest_admission_transaction_duration_seconds_bucket\{le="\+Inf"\} 1/);
  assert.match(body, /prayer_database_errors_total 1/);
  assert.match(body, /prayer_dependency_errors_total\{dependency="identity"\} 1/);
  assert.doesNotMatch(body, /sessionId="|guestId="|userId="/);
});
