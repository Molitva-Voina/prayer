const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('Prisma migrations let migrate deploy manage the outer transaction', () => {
  for (const migration of [
    'src/api/models/migrations/20260904000000_init_prayer/migration.sql',
    'src/api/models/migrations/20260905000000_runtime_support/migration.sql',
    'src/api/models/migrations/20260905010000_guest_access/migration.sql',
    'src/api/models/migrations/20260905020000_observability/migration.sql',
  ]) {
    const sql = read(migration);
    assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im);
    assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im);
  }
  assert.match(
    read('src/api/models/migrations/20260904000000_init_prayer/migration.sql'),
    /CREATE SCHEMA IF NOT EXISTS prayer;/,
  );
});

test('outbox upsert uses the Prisma create/update contract', async () => {
  let received;
  const tx = {
    outboxEvent: {
      upsert: async (value) => {
        received = value;
        return value.create;
      },
    },
  };
  const { enqueue } = require('../src/services/outbox');
  await enqueue(tx, { topic: 'test.event', key: 'test:key', payload: { ok: true } });
  assert.deepEqual(received.update, {});
  assert.equal(received.create.deduplicationKey, 'test:key');
  assert.equal(received.create.payload.version, 1);
  assert.equal('data' in received, false);
});

test('Compose, OpenAPI and environment separate Identity and monitoring credentials', () => {
  const compose = read('docker-compose.yml');
  const specification = read('openapi.yaml');
  const environment = read('.env.example');
  assert.doesNotMatch(compose, /MOLITVA_SERVICE_AUTH_SECRET/);
  assert.match(compose, /PRAYER_SERVICE_PRIVATE_KEY/);
  assert.match(compose, /METRICS_BEARER_TOKEN/);
  assert.match(environment, /SERVICE_JWT_TTL_SECONDS=120/);
  assert.match(specification, /\/metrics:[\s\S]*?security: \[\{ metricsAuth: \[\] \}\]/);
  assert.match(specification, /metricsAuth: \{ type: http, scheme: bearer/);
});

test('production deploy installs and verifies the Media API credential', () => {
  const workflow = read('.github/workflows/deploy-self-hosted.yml');
  assert.match(workflow, /MEDIA_API_PASSWORD: \$\{\{ secrets\.MEDIA_API_PASSWORD \}\}/);
  assert.match(workflow, /grep '\^MEDIA_API_PASSWORD=' "\$env_file"/);
  assert.match(workflow, /sync_media_password "\$env_file"/);
  assert.match(workflow, /sync_media_password "\$pending_env_file"/);
  assert.match(workflow, /new URL\('\/getRoomList', process\.env\.MEDIA_BASE_URL\)/);
  assert.match(workflow, /pass: process\.env\.MEDIA_API_PASSWORD/);
});
