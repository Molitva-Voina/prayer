const crypto = require('node:crypto');
const { DeliveryStatus } = require('@prisma/client');
const settings = require('../config/settings');
const { logger } = require('../config/logger');
const { recordOperationalMetric } = require('../middleware/metrics');
const now = () => new Date();

class OutboxQueue {
  constructor(prisma) {
    this.prisma = prisma;
  }
  async claim() {
    return this.prisma.$transaction(async (tx) => {
      const rows =
        await tx.$queryRaw`SELECT id FROM prayer.outbox WHERE status = 'pending' AND available_at <= CURRENT_TIMESTAMP ORDER BY available_at, id FOR UPDATE SKIP LOCKED LIMIT 1`;
      if (!rows.length) return null;
      const lockToken = crypto.randomUUID();
      return tx.outboxEvent.update({
        where: { id: rows[0].id },
        data: {
          status: DeliveryStatus.PROCESSING,
          lockToken,
          lockedUntil: new Date(Date.now() + settings.runtime.outboxLeaseSeconds * 1000),
          attemptCount: { increment: 1 },
        },
      });
    });
  }
  async ack(event) {
    await this.prisma.outboxEvent.updateMany({
      where: { id: event.id, lockToken: event.lockToken, status: DeliveryStatus.PROCESSING },
      data: {
        status: DeliveryStatus.DELIVERED,
        deliveredAt: now(),
        lockToken: null,
        lockedUntil: null,
        lastError: null,
      },
    });
  }
  async fail(event, error) {
    const terminal =
      error?.code === 'MEDIA_PROVIDER_CAPABILITY_UNAVAILABLE' ||
      event.attemptCount >= settings.runtime.outboxMaxAttempts;
    const delay = Math.min(3600, 2 ** Math.min(event.attemptCount, 10)) * 1000 + Math.floor(Math.random() * 1000);
    if (event.topic.startsWith('prayer.notification.')) recordOperationalMetric('notification_retries');
    const safeError = /^[A-Z][A-Z0-9_]{0,63}$/.test(String(error?.code ?? ''))
      ? String(error.code)
      : String(error?.name ?? 'Error').slice(0, 64);
    await this.prisma.outboxEvent.updateMany({
      where: { id: event.id, lockToken: event.lockToken, status: DeliveryStatus.PROCESSING },
      data: {
        status: terminal ? DeliveryStatus.FAILED : DeliveryStatus.PENDING,
        availableAt: new Date(Date.now() + delay),
        lockToken: null,
        lockedUntil: null,
        lastError: safeError,
      },
    });
    logger.warn(
      {
        eventId: event.id,
        sessionId: event.sessionId ? String(event.sessionId) : null,
        topic: event.topic,
        attemptCount: event.attemptCount,
        terminal,
        errorCode: safeError,
      },
      'prayer_outbox_delivery_failed',
    );
  }
}
module.exports = { OutboxQueue };
