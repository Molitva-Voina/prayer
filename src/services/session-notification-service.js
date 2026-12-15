const { enqueue } = require('./outbox');

// Membership is evaluated at dispatch, limited to likes made by the time of start.
function notifySessionStarted(tx, session, after = null) {
  return enqueue(tx, {
    sessionId: session.id,
    topic: 'prayer.dispatch.session_started',
    key: `session:${session.id}:revision:${session.contentRevision}:fanout:${after ?? 'first'}`,
    payload: { sessionId: String(session.id), contentRevision: session.contentRevision, after },
  });
}

async function dispatchStarted(tx, session, after = null) {
  const size = 200;
  const likes = await tx.sessionLike.findMany({
    where: {
      sessionId: session.id,
      createdAt: { lte: session.startedAt },
      ...(after ? { userId: { gt: BigInt(after) } } : {}),
    },
    take: size + 1,
    orderBy: { userId: 'asc' },
    select: { userId: true },
  });
  const recipients = new Set([
    ...(after ? [] : [String(session.createdByUserId)]),
    ...likes.slice(0, size).map(({ userId }) => String(userId)),
  ]);
  const startedAt = session.startedAt ?? new Date();

  const inApp = [];
  const delivery = [];
  for (const recipient of recipients) {
    const owner = recipient === String(session.createdByUserId);
    const notificationKey = `session:${session.id}:revision:${session.contentRevision}:started:user:${recipient}`;
    inApp.push({
      recipientUserId: BigInt(recipient),
      type: 'prayer.session-started',
      title: owner ? 'Ваша молитва началась' : 'Молитва началась',
      body: owner
        ? `Ваша молитва «${session.name}» уже началась.`
        : `Молитва «${session.name}», на которую вы подписались, уже началась.`,
      actionUrl: `/sessions/${session.id}`,
      payload: {
        sessionId: String(session.id),
        contentRevision: session.contentRevision,
        startedAt,
        audience: owner ? 'owner' : 'interested',
      },
      deduplicationKey: notificationKey,
      expiresAt: new Date(startedAt.getTime() + 30 * 86400000),
    });
    delivery.push({
      sessionId: session.id,
      recipientUserId: BigInt(recipient),
      topic: 'prayer.notification.session_started',
      deduplicationKey: notificationKey,
      payload: {
        version: 1,
        sessionId: String(session.id),
        contentRevision: session.contentRevision,
        startedAt,
      },
    });
  }
  await tx.inAppNotification.createMany({ data: inApp, skipDuplicates: true });
  await tx.outboxEvent.createMany({ data: delivery, skipDuplicates: true });
  if (likes.length > size) await notifySessionStarted(tx, session, String(likes[size - 1].userId));
}

module.exports = { notifySessionStarted, dispatchStarted };
