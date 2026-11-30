const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function userId(auth) {
  if (!auth?.userId || !/^[1-9]\d*$/.test(String(auth.userId))) throw errors.unauthorized();
  return BigInt(auth.userId);
}

function present(row) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    actionUrl: row.actionUrl,
    payload: row.payload,
    readAt: row.readAt,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

class InAppNotificationService {
  async list(query, auth) {
    const recipientUserId = userId(auth);
    const parsedLimit = Number.parseInt(String(query.limit ?? '20'), 10);
    const limit = Number.isFinite(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : 20;
    const now = new Date();
    const active = { recipientUserId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
    const [rows, unreadCount] = await Promise.all([
      prisma.inAppNotification.findMany({
        where: active,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
      }),
      prisma.inAppNotification.count({ where: { ...active, readAt: null } }),
    ]);
    return { items: rows.map(present), unreadCount };
  }

  async markRead(notificationId, auth) {
    if (!uuidPattern.test(String(notificationId))) {
      throw errors.badRequest('VALIDATION_FAILED', 'Некорректный идентификатор уведомления');
    }
    const readAt = new Date();
    const result = await prisma.inAppNotification.updateMany({
      where: { id: notificationId, recipientUserId: userId(auth) },
      data: { readAt },
    });
    if (!result.count) throw errors.notFound('NOTIFICATION_NOT_FOUND', 'Уведомление не найдено');
    return { id: notificationId, readAt };
  }

  async markAllRead(auth) {
    const readAt = new Date();
    const result = await prisma.inAppNotification.updateMany({
      where: { recipientUserId: userId(auth), readAt: null },
      data: { readAt },
    });
    return { updatedCount: result.count, readAt };
  }
}

module.exports = { InAppNotificationService, inAppNotificationService: new InAppNotificationService() };
