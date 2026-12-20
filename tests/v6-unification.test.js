const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('v6 baseline and common quality gates are exact', () => {
  const packageJson = JSON.parse(read('package.json'));
  assert.equal(packageJson.version, '2.0.0');
  assert.equal(packageJson.packageManager, 'pnpm@10.15.1');
  assert.equal(packageJson.engines.node, '22.14.0');
  assert.equal(packageJson.dependencies['@prisma/client'], '6.19.3');
  assert.equal(packageJson.dependencies.express, '5.2.1');
  assert.equal(packageJson.dependencies.pino, '10.3.1');
  assert.equal(packageJson.dependencies['pino-http'], '11.0.0');
  assert.equal(packageJson.devDependencies.prisma, '6.19.3');
  assert.equal(packageJson.devDependencies.eslint, '9.35.0');
  assert.equal(packageJson.devDependencies.prettier, '3.6.2');
  for (const script of ['format', 'format:check', 'lint', 'test', 'test:integration', 'verify']) {
    assert.equal(typeof packageJson.scripts[script], 'string');
  }
});

test('v6 Docker workloads are pinned and observable', () => {
  const dockerfile = read('Dockerfile');
  const compose = read('docker-compose.yml');
  assert.match(dockerfile, /node:22\.14\.0-alpine/g);
  assert.match(compose, /image: postgres:17\.5-alpine/);
  assert.match(compose, /LOG_DISCOVERY_GRACE_SECONDS/);
  assert.match(compose, /scripts\/run-migrations\.js/);
  assert.match(compose, /scripts\/check-worker-health\.js/);
  assert.match(compose, /external: true/);
  assert.match(compose, /molitva-backend/);
});

test('deprecated URL aliases resolve and reject conflicting values', () => {
  const { resolveAlias } = require('../src/config/env-compat');
  assert.equal(
    resolveAlias('IDENTITY_BASE_URL', 'IDENTITY_URL', { IDENTITY_URL: 'https://identity' }),
    'https://identity',
  );
  assert.throws(
    () =>
      resolveAlias('IDENTITY_BASE_URL', 'IDENTITY_URL', {
        IDENTITY_BASE_URL: 'https://identity-new',
        IDENTITY_URL: 'https://identity-old',
      }),
    /Conflicting configuration/,
  );
});

test('Prisma errors map to the common v6 error codes', () => {
  const { errorHandler } = require('../src/middleware/error-handler');
  const mappings = [
    ['P2002', 409, 'RESOURCE_CONFLICT'],
    ['P2003', 409, 'STATE_CONFLICT'],
    ['P2025', 404, 'RESOURCE_NOT_FOUND'],
    ['P2034', 409, 'STATE_CONFLICT'],
    ['P9999', 503, 'DATABASE_UNAVAILABLE'],
  ];
  for (const [prismaCode, statusCode, applicationCode] of mappings) {
    let responseStatus;
    let responseBody;
    const response = {
      headersSent: false,
      vary() {},
      set() {},
      status(value) {
        responseStatus = value;
        return this;
      },
      json(value) {
        responseBody = value;
      },
    };
    errorHandler({ code: prismaCode }, { id: 'request-id' }, response, () => {});
    assert.equal(responseStatus, statusCode);
    assert.equal(responseBody.error.code, applicationCode);
  }
});

test('worker observability uses bounded task fields and no error payload', async () => {
  const { startWorkers, WORKER_TASK_NAMES } = require('../src/workers');
  const records = [];
  const calledTasks = new Set();
  const logger = {
    info(fields, message) {
      records.push({ level: 'info', fields, message });
    },
    error(fields, message) {
      records.push({ level: 'error', fields, message });
    },
  };
  const schedulerTasks = Object.fromEntries(
    [
      'cleanupPresence',
      'recoverLeases',
      'syncAutomaticCommunitySchedules',
      'syncPrayerFulfillments',
      'autoStartScheduled',
      'deadlines',
      'expireApprovals',
      'reminders',
      'reconcileMedia',
      'cleanupOrphanAssets',
      'cleanupUploads',
    ].map((name) => [
      name,
      async () => {
        calledTasks.add(name);
        if (name === 'deadlines') throw Object.assign(new Error('secret payload'), { code: 'P1001' });
      },
    ]),
  );
  const workers = startWorkers({
    outboxWorker: { tick: async () => false },
    schedulerTasks,
    onTaskSuccess: async () => {},
    logger,
  });
  await new Promise((resolve) => setImmediate(resolve));
  await workers.stop();
  assert.equal(WORKER_TASK_NAMES.length, 13);
  assert.equal(calledTasks.has('syncPrayerFulfillments'), true);
  assert.equal(calledTasks.has('syncAutomaticCommunitySchedules'), true);
  assert.equal(calledTasks.has('autoStartScheduled'), true);
  assert.equal(records.filter((item) => item.message === 'prayer_worker_ready').length, 1);
  const failure = records.find((item) => item.message === 'prayer_worker_task_failed');
  assert.equal(failure.fields.taskName, 'deadlines');
  assert.equal(failure.fields.errorCode, 'P1001');
  assert.doesNotMatch(JSON.stringify(failure), /secret payload/);
});
