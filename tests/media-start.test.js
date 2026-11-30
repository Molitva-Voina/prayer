const test = require('node:test');
const assert = require('node:assert/strict');

const { OutboxWorker } = require('../src/workers/outbox-worker');
const { autoStartScheduled } = require('../src/workers/schedulers');
const {
  queueMediaAfterApproval,
  approvedSessionWindow,
  prepareApprovedSession,
} = require('../src/services/moderation-service');
const { shouldPrepareImmediately, LEGACY_SESSION_DURATION_MS } = require('../src/services/prayer-service');

const startedSession = () => {
  const plannedAt = new Date(Date.now() - 60_000);
  const plannedEndAt = new Date(Date.now() + 60 * 60_000);
  return {
    id: 5n,
    createdByUserId: 10n,
    name: 'Тестовая молитва',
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
    sessionLike: { findMany: async () => [] },
    inAppNotification: { upsert: async ({ create }) => create },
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
    'prayer.notification.session_started',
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
  let scheduledFilter;
  const database = {
    prayerSession: {
      findMany: async ({ where }) => {
        scheduledFilter = where;
        return [{ id: session.id }];
      },
    },
    $transaction: async (callback) => callback(transaction),
  };

  await autoStartScheduled(database);

  assert.equal(outboxEvents.length, 1);
  assert.equal(outboxEvents[0].topic, 'prayer.media.reconcile');
  assert.equal(outboxEvents[0].deduplicationKey, 'session:5:revision:3:activate-prepared');
  assert.deepEqual(scheduledFilter.urgency, { not: 'SOS' });
});

test('immediate creation waits for a required approval before preparing media', () => {
  assert.equal(shouldPrepareImmediately(true, true), false);
  assert.equal(shouldPrepareImmediately(true, false), true);
  assert.equal(shouldPrepareImmediately(false, false), false);
});

test('approval restarts an SOS moderation request in a fresh three-hour window', () => {
  const approvedAt = new Date('2026-11-14T12:00:00.000Z');
  const pending = {
    urgency: 'SOS',
    approvalRequired: true,
    plannedAt: new Date('2029-11-14T12:00:00.000Z'),
    plannedEndAt: new Date('2029-11-14T15:00:00.000Z'),
  };
  const approved = approvedSessionWindow(pending, approvedAt);

  assert.equal(approved.plannedAt, approvedAt);
  assert.equal(approved.plannedEndAt.getTime() - approved.plannedAt.getTime(), LEGACY_SESSION_DURATION_MS);
  assert.equal(approvedSessionWindow({ ...pending, urgency: 'NORMAL' }, approvedAt).plannedAt, pending.plannedAt);
});

test('SOS window refresh resubmits the reset revision before the final approval', async () => {
  const pending = {
    id: 9n,
    createdByUserId: 6n,
    urgency: 'SOS',
    approvalRequired: true,
    plannedAt: new Date('2026-11-21T12:00:00.000Z'),
    plannedEndAt: new Date('2026-11-21T15:00:00.000Z'),
    approval: {
      status: 'PENDING',
      requestedByUserId: 6n,
      assignedToUserId: 1n,
    },
  };
  const approvalUpdates = [];
  const tx = {
    prayerSession: {
      update: async ({ data }) => ({
        ...pending,
        ...data,
        contentRevision: 2,
        approval: { ...pending.approval, status: 'NOT_REQUESTED' },
      }),
    },
    sessionApproval: {
      update: async (value) => {
        approvalUpdates.push(value);
        return { ...pending.approval, status: value.data.status, contentRevision: 2, requestNumber: 2 };
      },
    },
  };

  const refreshed = await prepareApprovedSession(tx, pending, new Date('2026-11-21T14:00:00.000Z'));

  assert.equal(refreshed.contentRevision, 2);
  assert.equal(refreshed.approval.status, 'PENDING');
  assert.equal(refreshed.approval.requestNumber, 2);
  assert.deepEqual(approvalUpdates[0].data, {
    status: 'PENDING',
    requestedByUserId: 6n,
    assignedToUserId: 1n,
  });
});

test('approval queues media preparation for an in-window regular session', async () => {
  const plannedAt = new Date(Date.now() - 60_000);
  const plannedEndAt = new Date(Date.now() + 60 * 60_000);
  const session = {
    id: 7n,
    status: 'SCHEDULED',
    urgency: 'NORMAL',
    contentRevision: 2,
    plannedAt,
    plannedEndAt,
    integration: { status: 'CREATING', mediaRoomExternalId: null, mediaCredentials: null },
  };
  const integrationUpserts = [];
  const outboxEvents = [];
  const tx = {
    sessionIntegration: {
      upsert: async (value) => {
        integrationUpserts.push(value);
        return value.create;
      },
    },
    outboxEvent: {
      upsert: async ({ create }) => {
        outboxEvents.push(create);
        return create;
      },
    },
  };

  assert.equal(await queueMediaAfterApproval(tx, session, 3, new Date()), true);
  assert.equal(integrationUpserts.length, 1);
  assert.equal(outboxEvents.length, 1);
  assert.equal(outboxEvents[0].topic, 'prayer.media.prepare');
  assert.equal(outboxEvents[0].deduplicationKey, 'session:7:approval:3:prepare');
  assert.equal(outboxEvents[0].payload.plannedAt, plannedAt);
  assert.equal(outboxEvents[0].payload.plannedEndAt, plannedEndAt);
});

test('approval leaves an SOS request scheduled for an explicit host start', async () => {
  const session = {
    ...startedSession(),
    urgency: 'SOS',
  };
  const tx = {
    sessionIntegration: { upsert: async () => assert.fail('SOS must not prepare media automatically') },
    outboxEvent: { upsert: async () => assert.fail('SOS must not enqueue an automatic start') },
  };

  assert.equal(await queueMediaAfterApproval(tx, session, 4, new Date()), false);
});

test('automatic start recovers a creating integration without a prepared room', async () => {
  const session = {
    ...startedSession(),
    id: 8n,
    approval: { status: 'APPROVED' },
    integration: {
      status: 'CREATING',
      provider: 'default',
      mediaRoomExternalId: null,
      mediaCredentials: null,
    },
  };
  const integrationUpserts = [];
  const outboxEvents = [];
  const transaction = {
    $queryRaw: async () => [{ id: session.id }],
    prayerSession: { findUnique: async () => session },
    sessionIntegration: {
      upsert: async (value) => {
        integrationUpserts.push(value);
        return value.create;
      },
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

  assert.equal(integrationUpserts.length, 1);
  assert.equal(outboxEvents.length, 1);
  assert.equal(outboxEvents[0].topic, 'prayer.media.prepare');
  assert.equal(outboxEvents[0].deduplicationKey, 'session:8:revision:3:prepare-recovery');
  assert.equal(outboxEvents[0].payload.recovery, true);
});
