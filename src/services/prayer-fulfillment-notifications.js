const { enqueue } = require('./outbox');
const { community } = require('../integrations/community');
const { prisma } = require('../api/models');

function validId(id) {
  return typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
}

async function saveFulfillment(tx, notice) {
  const { requestId, recipientUserId, groupName, topicName } = notice;
  if (
    !validId(requestId) ||
    !validId(recipientUserId) ||
    typeof groupName !== 'string' ||
    !groupName.trim() ||
    groupName.length > 200 ||
    typeof topicName !== 'string' ||
    !topicName.trim() ||
    topicName.length > 240
  )
    throw new Error('Invalid community fulfillment notice');

  const recipient = BigInt(recipientUserId);
  const key = `prayer-request:${requestId}:fulfilled`;
  await tx.inAppNotification.createMany({
    skipDuplicates: true,
    data: [
      {
        recipientUserId: recipient,
        type: 'prayer.request-fulfilled',
        title: 'Прошение удовлетворено',
        body: `Сообщество «${groupName}» удовлетворило ваше прошение о молитве на тему «${topicName}».`,
        actionUrl: '/prayer-requests#my-prayer-requests',
        payload: { requestId },
        deduplicationKey: key,
      },
    ],
  });
  await enqueue(tx, {
    recipientUserId: recipient,
    topic: 'prayer.notification.request_fulfilled',
    key,
    payload: { groupName, topicName },
  });
}

// The source retains each item until both channels have committed. A lost
// acknowledgement is safe to retry, including when several workers poll.
async function syncPrayerFulfillments(source = community, db = prisma) {
  const batch = await source.fulfillmentNotices();
  if (!Array.isArray(batch) || batch.length > 50) throw new Error('Invalid community fulfillment batch');
  if (!batch.length) return;
  const saved = [];
  let failure;
  for (const item of batch) {
    try {
      await db.$transaction((tx) => saveFulfillment(tx, item));
      saved.push(item.requestId);
    } catch (error) {
      failure = error;
    }
  }
  if (saved.length) await source.fulfillmentNotices(saved);
  if (failure) throw failure;
}

module.exports = { syncPrayerFulfillments };
