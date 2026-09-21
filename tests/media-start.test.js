const test = require('node:test');
const assert = require('node:assert/strict');

const { OutboxWorker } = require('../src/workers/outbox-worker');
const { autoStartScheduled } = require('../src/workers/schedulers');

const startedSession = () => {
  const plannedAt = new Date(Date.now() - 60_000);
  const plannedEndAt = new Date(Date.now() + 60 * 60_000);
  return {
    id: 5n,
    eventSubjectId: '20000000-0000-4000-8000-000000000005',
    status: 'SCHEDULED',
    contentRevision: 3,
    plannedAt,
    plannedEndAt,
    recordingRequested: false,
    approval: { status: 'WAIVED' },
    integration: {
      status: 'CREATING',
      provider: 'default',
      mediaRoomExternalId: '314',
      mediaCredentials: 'sealed-room-credentials',
    },
  };
};

const transactionFixture = (session) => {
  const integrationUpdates = [];
  const sessionUpdates = [];
  const outboxEvents = [];
  const tx = {
    $queryRaw: async () => [{ id: session.id }],
    prayerSession: {
      findUnique: async () => session,
      update: async ({ data }) => {
        sessionUpdates.push(data);
        return { ...session, ...data };
      },
    },
    sessionIntegration: {
      update: async ({ data }) => {
        integrationUpdates.push(data);
        return { ...session.integration, ...data };
      },
    },
    mediaJob: { upsert: async () => assert.fail('recording should not be started') },
    outboxEvent: {
      upsert: async ({ create }) => {
        outboxEvents.push(create);
        return create;
      },
    },
  };
  return { tx, integrationUpdates, sessionUpdates, outboxEvents };
};

test('successful room preparation immediately starts a scheduled prayer', async () => {
  const session = startedSession();
  const fixture = transactionFixture(session);
  let finishCalls = 0;
  const worker = new OutboxWorker({
    prisma: {
      prayerSession: { findUnique: async () => session },
      $transaction: async (callback) => callback(fixture.tx),
    },
    media: {
      createRoom: async () => ({
        provider: 'default',
        externalId: '314',
        credentialCiphertext: 'sealed-room-credentials',
      }),
      finishRoom: async () => {
        finishCalls += 1;
        return { status: 'success' };
      },
    },
  });

  await worker.process({
    topic: 'prayer.media.prepare',
    sessionId: session.id,
    deduplicationKey: 'session:5:revision:3:prepare',
    payload: { contentRevision: 3 },
  });

  assert.equal(fixture.integrationUpdates.length, 1);
  assert.equal(fixture.integrationUpdates[0].status, 'READY');
  assert.equal(fixture.sessionUpdates.length, 1);
  assert.equal(fixture.sessionUpdates[0].status, 'LIVE');
  assert.ok(fixture.sessionUpdates[0].startedAt instanceof Date);
  assert.deepEqual(fixture.outboxEvents.map((event) => event.topic).sort(), [
    'prayer.realtime.changed',
    'prayer.session.started.v1',
  ]);
  assert.equal(finishCalls, 0);
});

test('reconciliation recovers a prepared room without waiting for an active participant', async () => {
  const session = startedSession();
  const fixture = transactionFixture(session);
  let stateCalls = 0;
  let finishCalls = 0;
  const worker = new OutboxWorker({
    prisma: {
      sessionIntegration: { findUnique: async () => session.integration },
      $transaction: async (callback) => callback(fixture.tx),
    },
    media: {
      getRoomState: async () => {
        stateCalls += 1;
        assert.fail('prepared rooms must not wait for provider active state');
      },
      finishRoom: async () => {
        finishCalls += 1;
        return { status: 'success' };
      },
    },
  });

  await worker.process({
    topic: 'prayer.media.reconcile',
    sessionId: session.id,
    payload: {},
  });

  assert.equal(stateCalls, 0);
  assert.equal(fixture.integrationUpdates[0].status, 'READY');
  assert.equal(fixture.sessionUpdates[0].status, 'LIVE');
  assert.equal(finishCalls, 0);
});

test('automatic start queues activation without rewriting a prepared integration', async () => {
  const session = startedSession();
  const outboxEvents = [];
  const transaction = {
    $queryRaw: async () => [{ id: session.id }],
    prayerSession: { findUnique: async () => session },
    sessionIntegration: {
      upsert: async () => assert.fail('prepared integration must not be rewritten'),
    },
    outboxEvent: {
      upsert: async ({ create }) => {
        outboxEvents.push(create);
        return create;
      },
    },
  };
  const database = {
    prayerSession: { findMany: async () => [{ id: session.id }] },
    $transaction: async (callback) => callback(transaction),
  };

  await autoStartScheduled(database);

  assert.equal(outboxEvents.length, 1);
  assert.equal(outboxEvents[0].topic, 'prayer.media.reconcile');
  assert.equal(outboxEvents[0].deduplicationKey, 'session:5:revision:3:activate-prepared');
});
