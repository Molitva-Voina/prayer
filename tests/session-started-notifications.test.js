const test = require('node:test');
const assert = require('node:assert/strict');

const { notifySessionStarted } = require('../src/services/session-notification-service');

test('session start notifies owner and interested users once across both channels', async () => {
  const inApp = [];
  const outbox = [];
  const tx = {
    sessionLike: {
      findMany: async () => [{ userId: 10n }, { userId: 20n }],
    },
    inAppNotification: {
      upsert: async (value) => {
        inApp.push(value);
        return value.create;
      },
    },
    outboxEvent: {
      upsert: async (value) => {
        outbox.push(value);
        return value.create;
      },
    },
  };
  const session = {
    id: 45n,
    createdByUserId: 10n,
    name: 'Общая молитва',
    contentRevision: 4,
    startedAt: new Date('2026-11-30T20:00:00.000Z'),
  };

  await notifySessionStarted(tx, session);

  assert.deepEqual(
    inApp.map(({ create }) => create.recipientUserId),
    [10n, 20n],
  );
  assert.equal(inApp[0].create.title, 'Ваша молитва началась');
  assert.equal(inApp[1].create.title, 'Молитва началась');
  assert.equal(inApp[0].create.payload.audience, 'owner');
  assert.equal(inApp[1].create.payload.audience, 'interested');
  assert.ok(inApp.every(({ create }) => create.actionUrl === '/sessions/45'));
  assert.ok(outbox.every(({ create }) => create.topic === 'prayer.notification.session_started'));
  assert.ok(outbox.every(({ create }) => create.payload.startedAt === session.startedAt));
  assert.deepEqual(
    outbox.map(({ create }) => create.recipientUserId),
    [10n, 20n],
  );
});
