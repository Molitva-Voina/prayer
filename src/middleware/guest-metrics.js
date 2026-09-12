const histogramBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const counters = new Map([
  ['prayer_guest_capacity_rejections_total', 0],
  ['prayer_guest_token_failures_total', 0],
  ['prayer_guest_connection_timeouts_total', 0],
  ['prayer_guest_revocations_total', 0],
]);
const admissionResults = new Map([
  ['accepted', 0],
  ['capacity', 0],
  ['invalid', 0],
  ['rate_limited', 0],
  ['error', 0],
]);
const histograms = new Map([
  [
    'prayer_guest_admission_transaction_duration_seconds',
    {
      count: 0,
      sum: 0,
      bucketCounts: histogramBuckets.map(() => 0),
    },
  ],
  [
    'prayer_guest_connection_duration_seconds',
    {
      count: 0,
      sum: 0,
      bucketCounts: histogramBuckets.map(() => 0),
    },
  ],
]);

function increment(name) {
  counters.set(name, (counters.get(name) ?? 0) + 1);
}
function admission(result) {
  if (!admissionResults.has(result)) throw new TypeError(`Unknown guest admission result: ${result}`);
  admissionResults.set(result, admissionResults.get(result) + 1);
}
function observe(name, seconds) {
  const current = histograms.get(name);
  if (!current) throw new TypeError(`Unknown guest histogram: ${name}`);
  current.count += 1;
  current.sum += seconds;
  histogramBuckets.forEach((upperBound, index) => {
    if (seconds <= upperBound) current.bucketCounts[index] += 1;
  });
}
function renderGuestMetrics() {
  const lines = [
    '# HELP prayer_guest_admissions_total Guest admission outcomes.',
    '# TYPE prayer_guest_admissions_total counter',
  ];
  for (const [result, value] of admissionResults) {
    lines.push(`prayer_guest_admissions_total{result="${result}"} ${value}`);
  }
  for (const [name, value] of counters) lines.push(`# TYPE ${name} counter`, `${name} ${value}`);
  for (const [name, value] of histograms) {
    lines.push(`# TYPE ${name} histogram`);
    histogramBuckets.forEach((upperBound, index) => {
      lines.push(`${name}_bucket{le="${upperBound}"} ${value.bucketCounts[index]}`);
    });
    lines.push(`${name}_bucket{le="+Inf"} ${value.count}`);
    lines.push(`${name}_sum ${value.sum}`, `${name}_count ${value.count}`);
  }
  return lines;
}

module.exports = { increment, admission, observe, renderGuestMetrics };
