const test = require('node:test');
const assert = require('node:assert/strict');

const { reminders } = require('../src/workers/schedulers');

function fixture() {
  const plannedAt = new Date(Date.now() + 4 * 60_000);
  const session = {
    id: 26n,
    createdByUserId: 10n,
    contentRevision: 3,
    name: 'Проверка уведомлений',
    plannedAt,
    likes: [{ userId: 10n }, { userId: 20n }],
  };
  const notifications = [];
  const outbox = [];
  let filter;
  const tx = {
    inAppNotification: {
      upsert: async (value) => {
        notifications.push(value);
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
  const database = {
    prayerSession: {
      findMany: async ({ where }) => {
        filter = where;
        return [session];
      },
    },
    $transaction: async (callback) => callback(tx),
  };
  return { database, session, notifications, outbox, filter: () => filter };
}

test('five-minute reminders notify the owner and each interested user exactly once', async () => {
  const value = fixture();
  await reminders(value.database);

  assert.equal(value.notifications.length, 2);
  assert.equal(value.outbox.length, 2);
  assert.equal(value.filter().plannedAt.lte.getTime() - value.filter().plannedAt.gt.getTime() <= 5 * 60_000, true);
  assert.deepEqual(
    value.notifications.map((item) => item.create.recipientUserId),
    [10n, 20n],
  );
  assert.match(value.notifications[0].create.body, /Ваша молитва/);
  assert.match(value.notifications[1].create.body, /на которую вы подписались/);
  assert.equal(value.notifications[0].create.payload.audience, 'owner');
  assert.equal(value.notifications[1].create.payload.audience, 'interested');
  assert.equal(value.notifications[0].create.actionUrl, '/sessions/26');
  assert.ok(value.outbox.every((item) => item.create.topic === 'prayer.notification.reminder'));
  assert.ok(value.outbox.every((item) => item.create.deduplicationKey.includes(':reminder5:')));
});
