const { enqueue } = require('./outbox');

/**
 * Creates durable in-app and email notifications for the owner and every user
 * who marked that they would participate. The deduplication key makes this safe
 * to call from either media activation path.
 */
async function notifySessionStarted(tx, session) {
  const likes = await tx.sessionLike.findMany({
    where: { sessionId: session.id },
    select: { userId: true },
  });
  const recipients = new Set([String(session.createdByUserId), ...likes.map(({ userId }) => String(userId))]);
  const startedAt = session.startedAt ?? new Date();

  for (const recipient of recipients) {
    const owner = recipient === String(session.createdByUserId);
    const notificationKey = `session:${session.id}:revision:${session.contentRevision}:started:user:${recipient}`;
    await tx.inAppNotification.upsert({
      where: { deduplicationKey: notificationKey },
      update: {},
      create: {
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
      },
    });
    await enqueue(tx, {
      sessionId: session.id,
      recipientUserId: BigInt(recipient),
      topic: 'prayer.notification.session_started',
      key: notificationKey,
      payload: {
        sessionId: String(session.id),
        contentRevision: session.contentRevision,
        startedAt,
      },
    });
  }
}

module.exports = { notifySessionStarted };
