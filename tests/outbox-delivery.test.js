const test = require('node:test');
const assert = require('node:assert/strict');
const { OutboxWorker } = require('../src/workers/outbox-worker');
const settings = require('../src/config/settings');

test('claim, dispatch and completion use only the injected database and bounded failures', async () => {
  let topic = 'prayer.storage.delete';
  const writes = [];
  const removed = [];
  let attempts = 1;
  const db = {
    $transaction: (fn) => fn(db),
    $queryRaw: async () => [{ id: 'id' }],
    outboxEvent: {
      update: async ({ data }) => ({
        id: 'id',
        topic,
        attemptCount: attempts,
        payload: { objectKey: 'key' },
        lockToken: data.lockToken,
      }),
      updateMany: async (args) => writes.push(args),
    },
  };
  const worker = new OutboxWorker({ prisma: db, storage: { remove: async (key) => removed.push(key) } });
  await worker.tick();
  assert.deepEqual(removed, ['key']);
  assert.ok(writes[0].where.lockToken);
  assert.equal(writes[0].data.status, 'DELIVERED');
  topic = 'prayer.future.unknown';
  await worker.tick();
  assert.equal(writes[1].data.lastError, 'OUTBOX_UNKNOWN_TOPIC');
  assert.equal(writes[1].data.status, 'PENDING');
  attempts = settings.runtime.outboxMaxAttempts;
  await worker.tick();
  assert.equal(writes[2].data.status, 'FAILED');
  attempts = 1;
  topic = 'prayer.media.guest_connection_revoked';
  await worker.tick();
  assert.equal(writes[3].data.status, 'FAILED');
  assert.equal(writes[3].data.lastError, 'MEDIA_PROVIDER_CAPABILITY_UNAVAILABLE');
  topic = 'prayer.realtime.changed';
  await worker.tick();
  assert.equal(writes[4].data.status, 'DELIVERED');
});

test('a successful cleanup cannot conceal a stalled outbox', () => {
  const { WORKER_TASK_NAMES, taskHealth } = require('../src/workers/task-health');
  const rows = WORKER_TASK_NAMES.map((task) => ({ name: 'worker_' + task + '_last_success', value: 100000 }));
  rows.push({ name: 'worker_last_success', value: 100000 });
  rows.find((row) => row.name === 'worker_cleanup_uploads_last_success').value -= 120;
  assert.equal(taskHealth(rows, 100001).ready, true);
  rows.find((row) => row.name === 'worker_outbox_last_success').value -= 300;
  assert.equal(taskHealth(rows, 100001).ready, false);
  assert.deepEqual(
    taskHealth(rows, 100001)
      .tasks.filter((x) => !x.ready)
      .map((x) => x.task),
    ['outbox'],
  );
});
