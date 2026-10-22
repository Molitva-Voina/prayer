const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const state = {
  startedAt: Date.now(),
  http: new Map(),
  databaseErrors: 0,
  dependencyErrors: new Map(),
  operational: new Map(),
};

const operationalNames = new Set([
  'upload_errors',
  'normalization_errors',
  'cleanup_errors',
  'broker_confirm_failures',
  'inbox_duplicates',
  'inbox_retries',
  'inbox_dlq',
  'notification_retries',
]);

const escapeLabel = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

function httpMetrics(req, res, next) {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const labels = {
      method: req.method,
      route: String(req.route?.path ?? 'unmatched'),
      statusClass: `${Math.floor(res.statusCode / 100)}xx`,
    };
    const key = `${labels.method}\0${labels.route}\0${labels.statusClass}`;
    const current = state.http.get(key) ?? {
      labels,
      count: 0,
      sum: 0,
      bucketCounts: buckets.map(() => 0),
    };
    const duration = Number(process.hrtime.bigint() - started) / 1e9;
    current.count += 1;
    current.sum += duration;
    buckets.forEach((upperBound, index) => {
      if (duration <= upperBound) current.bucketCounts[index] += 1;
    });
    state.http.set(key, current);
  });
  next();
}

function labelsFor({ method, route, statusClass }, extra = '') {
  return `{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status_class="${escapeLabel(statusClass)}"${extra}}`;
}

function recordDatabaseError() {
  state.databaseErrors += 1;
}
function recordDependencyError(dependency = 'unknown') {
  const safe = [
    'identity',
    'content',
    'media',
    'notifications',
    'storage',
    'event_bus',
    'guest_challenge',
    'name_validator',
  ].includes(dependency)
    ? dependency
    : 'unknown';
  state.dependencyErrors.set(safe, (state.dependencyErrors.get(safe) ?? 0) + 1);
}

function recordOperationalMetric(name, amount = 1) {
  if (!operationalNames.has(name)) return;
  state.operational.set(name, (state.operational.get(name) ?? 0) + amount);
}

function renderHttpMetrics() {
  const lines = [
    '# HELP prayer_http_requests_total Total HTTP requests completed by Prayer.',
    '# TYPE prayer_http_requests_total counter',
  ];
  for (const item of state.http.values()) {
    lines.push(`prayer_http_requests_total${labelsFor(item.labels)} ${item.count}`);
  }
  lines.push(
    '# HELP prayer_http_request_duration_seconds HTTP request duration in seconds.',
    '# TYPE prayer_http_request_duration_seconds histogram',
  );
  for (const item of state.http.values()) {
    buckets.forEach((upperBound, index) => {
      lines.push(
        `prayer_http_request_duration_seconds_bucket${labelsFor(item.labels, `,le="${upperBound}"`)} ${item.bucketCounts[index]}`,
      );
    });
    lines.push(`prayer_http_request_duration_seconds_bucket${labelsFor(item.labels, ',le="+Inf"')} ${item.count}`);
    lines.push(`prayer_http_request_duration_seconds_sum${labelsFor(item.labels)} ${item.sum}`);
    lines.push(`prayer_http_request_duration_seconds_count${labelsFor(item.labels)} ${item.count}`);
  }
  lines.push(
    '# HELP prayer_database_errors_total Prayer database operation errors.',
    '# TYPE prayer_database_errors_total counter',
    `prayer_database_errors_total ${state.databaseErrors}`,
    '# HELP prayer_dependency_errors_total Prayer dependency request errors.',
    '# TYPE prayer_dependency_errors_total counter',
  );
  for (const dependency of [
    'identity',
    'content',
    'media',
    'notifications',
    'storage',
    'event_bus',
    'guest_challenge',
    'name_validator',
  ]) {
    lines.push(
      `prayer_dependency_errors_total{dependency="${dependency}"} ${state.dependencyErrors.get(dependency) ?? 0}`,
    );
  }
  for (const name of operationalNames) {
    lines.push(`prayer_${name}_total ${state.operational.get(name) ?? 0}`);
  }
  lines.push(
    '# HELP prayer_process_uptime_seconds Prayer process uptime in seconds.',
    '# TYPE prayer_process_uptime_seconds gauge',
    `prayer_process_uptime_seconds ${(Date.now() - state.startedAt) / 1000}`,
  );
  return lines;
}

module.exports = {
  httpMetrics,
  renderHttpMetrics,
  recordDatabaseError,
  recordDependencyError,
  recordOperationalMetric,
};
