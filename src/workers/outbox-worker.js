const crypto = require('node:crypto');
const { DeliveryStatus, MediaJobStatus } = require('@prisma/client');
const settings = require('../config/settings');
const { logger } = require('../config/logger');
const { prisma } = require('../api/models');
const { media } = require('../integrations/media');
const { notifications } = require('../integrations/notifications');
const { eventBus } = require('../integrations/event-bus');
const { storage } = require('../integrations/storage');
const { domainEventTypes } = require('../services/outbox');
const { identity } = require('../integrations/identity');
const { closeGuestConnections } = require('../services/guest-service');
const { enqueue, realtime, enqueueDomainEvent } = require('../services/outbox');
const { recordOperationalMetric } = require('../middleware/metrics');
const { notifySessionStarted } = require('../services/session-notification-service');

const { confirmAutomaticStart } = require('./schedulers');

const now = () => new Date();

async function activatePreparedRoom(tx, { sessionId, expectedRevision, room }) {
  await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${sessionId} FOR UPDATE`;
  const current = await tx.prayerSession.findUnique({
    where: { id: sessionId },
    include: { approval: true, integration: true },
  });
  if (!current) return { closeRoom: true };
  if (current.status === 'LIVE' && current.integration?.status === 'READY') {
    return {
      closeRoom: Boolean(
        room.externalId &&
          current.integration.mediaRoomExternalId &&
          room.externalId !== current.integration.mediaRoomExternalId,
      ),
    };
  }
  const startedAt = now();
  const valid =
    current.status === 'SCHEDULED' &&
    (expectedRevision == null || current.contentRevision === expectedRevision) &&
    ['APPROVED', 'WAIVED'].includes(current.approval?.status) &&
    current.plannedAt <= startedAt &&
    current.plannedEndAt > startedAt;
  const provider = room.provider ?? current.integration?.provider ?? settings.integrations.mediaProvider;
  await tx.sessionIntegration.update({
    where: { sessionId },
    data: {
      mediaRoomExternalId: room.externalId ?? current.integration?.mediaRoomExternalId ?? null,
      ...(room.credentialCiphertext === undefined ? {} : { mediaCredentials: room.credentialCiphertext }),
      provider,
      status: valid ? 'READY' : 'CLOSING',
      lastError: null,
    },
  });
  if (!valid) return { closeRoom: true };
  const started = await tx.prayerSession.update({
    where: { id: sessionId },
    data: { status: 'LIVE', startedAt },
  });
  await realtime(tx, current, 'session.started');
  await enqueueDomainEvent(
    tx,
    started,
    'prayer.session.started.v1',
    `event:session:${started.id}:revision:${started.contentRevision}:started`,
    { startedAt },
  );
  await notifySessionStarted(tx, started);
  if (current.recordingRequested) {
    const job = await tx.mediaJob.upsert({
      where: { idempotencyKey: `session:${current.id}:recording:1` },
      create: {
        sessionId: current.id,
        kind: 'RECORDING',
        provider,
        idempotencyKey: `session:${current.id}:recording:1`,
      },
      update: {},
    });
    if (job.status === MediaJobStatus.QUEUED) {
      await enqueue(tx, {
        sessionId: current.id,
        topic: 'prayer.media.record',
        key: `media-job:${job.id}:record`,
        payload: { sessionId: String(current.id), jobId: job.id },
      });
    }
  }
  return { closeRoom: false };
}

class OutboxWorker {
  constructor(dependencies = {}) {
    this.prisma = dependencies.prisma ?? prisma;
    this.media = dependencies.media ?? media;
    this.notifications = dependencies.notifications ?? notifications;
    this.identity = dependencies.identity ?? identity;
  }

  async claim() {
    return prisma.$transaction(async (tx) => {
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
  async process(event) {
    const p = event.payload;
    if (domainEventTypes.has(event.topic)) {
      await eventBus.publish(event);
      if (event.topic === 'prayer.transcription.requested.v1') {
        await prisma.mediaJob.updateMany({
          where: { id: event.payload.jobId, status: MediaJobStatus.QUEUED },
          data: {
            status: MediaJobStatus.RUNNING,
            startedAt: now(),
            completedAt: null,
            lastError: null,
            attemptCount: { increment: 1 },
          },
        });
      }
      return;
    }
    if (event.topic === 'prayer.storage.delete') {
      if (p.assetId) {
        const linked = await prisma.prayerSession.count({ where: { coverAssetId: BigInt(p.assetId) } });
        if (linked) return;
      }
      await storage.remove(p.objectKey);
      if (p.assetId) {
        await prisma.asset.deleteMany({ where: { id: BigInt(p.assetId), sessions: { none: {} } } });
      }
      return;
    }
    if (event.topic === 'prayer.media.prepare') {
      const session = await this.prisma.prayerSession.findUnique({
        where: { id: event.sessionId },
        include: { approval: true },
      });
      if (
        !session ||
        session.status !== 'SCHEDULED' ||
        session.contentRevision !== p.contentRevision ||
        !['APPROVED', 'WAIVED'].includes(session.approval.status) ||
        session.plannedAt > now() ||
        session.plannedEndAt <= now()
      ) {
        logger.info(
          {
            eventId: event.id,
            sessionId: event.sessionId ? String(event.sessionId) : null,
            sessionStatus: session?.status ?? null,
            approvalStatus: session?.approval?.status ?? null,
          },
          'prayer_media_prepare_skipped',
        );
        return;
      }
      if (!(await confirmAutomaticStart(session))) return;
      const result = await this.media.createRoom(
        event.sessionId,
        { plannedAt: session.plannedAt, plannedEndAt: session.plannedEndAt },
        event.deduplicationKey,
      );
      const transition = await this.prisma.$transaction((tx) =>
        activatePreparedRoom(tx, {
          sessionId: event.sessionId,
          expectedRevision: p.contentRevision,
          room: result,
        }),
      );
      if (transition.closeRoom) await this.media.finishRoom(result.externalId);
      return;
    }
    if (event.topic === 'prayer.media.close') {
      const integration = await prisma.sessionIntegration.findUnique({ where: { sessionId: event.sessionId } });
      await media.finishRoom(integration?.mediaRoomExternalId);
      return;
    }
    if (event.topic === 'prayer.media.connection_revoked') {
      await media.revokeConnection(p.connectionId);
      return;
    }
    if (event.topic === 'prayer.media.guest_connection_revoked') {
      await media.revokeConnection(p.connectionId);
      return;
    }
    if (event.topic === 'prayer.media.access_changed') {
      const member = await prisma.sessionMember.findUnique({
        where: { sessionId_userId: { sessionId: event.sessionId, userId: BigInt(p.userId) } },
      });
      if (member)
        await media.applyParticipantAccess(
          event.sessionId,
          member.userId,
          member.mediaAccessVersion,
          member.voiceRole.toLowerCase(),
          member.status.toLowerCase(),
        );
      return;
    }
    if (event.topic === 'prayer.media.record') {
      const job = await prisma.mediaJob.findUnique({ where: { id: p.jobId } });
      if (!job || job.status !== MediaJobStatus.QUEUED) return;
      const integration = await prisma.sessionIntegration.findUnique({ where: { sessionId: event.sessionId } });
      if (!integration?.mediaRoomExternalId) throw new Error('Media room is unavailable for recording');
      await prisma.mediaJob.update({
        where: { id: job.id },
        data: {
          status: MediaJobStatus.RUNNING,
          startedAt: now(),
          externalJobId: integration.mediaRoomExternalId,
          attemptCount: { increment: 1 },
        },
      });
      return;
    }
    if (event.topic === 'prayer.media.reconcile') {
      const integration = await this.prisma.sessionIntegration.findUnique({
        where: { sessionId: event.sessionId },
        include: { session: true },
      });
      if (!integration?.mediaRoomExternalId) return;
      const result =
        integration.status === 'CREATING' && integration.mediaCredentials
          ? {
              status: 'ready',
              externalId: integration.mediaRoomExternalId,
              provider: integration.provider,
            }
          : await this.media.getRoomState(integration.mediaRoomExternalId);
      const state = String(result.status ?? '').toLowerCase();
      if (state === 'ready') {
        await confirmAutomaticStart(integration.session);
        const transition = await this.prisma.$transaction((tx) =>
          activatePreparedRoom(tx, { sessionId: event.sessionId, room: result }),
        );
        if (transition.closeRoom) await this.media.finishRoom(integration.mediaRoomExternalId);
      } else if (state === 'closed') {
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${event.sessionId} FOR UPDATE`;
          const session = await tx.prayerSession.findUnique({ where: { id: event.sessionId } });
          let ended = null;
          if (session.status === 'LIVE')
            ended = await tx.prayerSession.update({
              where: { id: event.sessionId },
              data: { status: 'FINISHED', endedAt: now() },
            });
          await closeGuestConnections(tx, event.sessionId, 'provider_room_closed');
          if (session.status === 'LIVE') await realtime(tx, session, 'session.finished');
          if (ended)
            await enqueueDomainEvent(
              tx,
              ended,
              'prayer.session.ended.v1',
              `event:session:${ended.id}:revision:${ended.contentRevision}:ended`,
              { endedAt: ended.endedAt },
            );
          await tx.sessionIntegration.updateMany({ where: { sessionId: event.sessionId }, data: { status: 'CLOSED' } });
        });
      } else if (state === 'failed') {
        await prisma.sessionIntegration.updateMany({
          where: { sessionId: event.sessionId },
          data: { status: 'FAILED', lastError: String(result.error ?? 'provider_failed').slice(0, 2000) },
        });
      }
      return;
    }
    if (event.topic === 'prayer.media.job_reconcile') {
      const job = await prisma.mediaJob.findUnique({ where: { id: p.jobId } });
      if (!job || job.status !== MediaJobStatus.RUNNING) return;
      if (job.kind === 'TRANSCRIPTION') return;
      const result = await media.getJobState(job.externalJobId ?? job.id);
      const state = String(result.status ?? '').toLowerCase();
      if (!['succeeded', 'failed'].includes(state)) return;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM prayer.media_jobs WHERE id = ${job.id}::uuid FOR UPDATE`;
        const current = await tx.mediaJob.findUnique({ where: { id: job.id } });
        if (current.status !== MediaJobStatus.RUNNING) return;
        await tx.mediaJob.update({
          where: { id: job.id },
          data: {
            status: state === 'succeeded' ? MediaJobStatus.SUCCEEDED : MediaJobStatus.FAILED,
            completedAt: now(),
            lastError: state === 'failed' ? String(result.error ?? 'provider_failed').slice(0, 2000) : null,
            resultStorageKey: result.storageKey ?? null,
          },
        });
        if (state === 'succeeded' && job.kind === 'RECORDING') {
          const session = await tx.prayerSession.findUnique({ where: { id: job.sessionId } });
          if (session.transcriptionRequested && result.storageKey) {
            const existing = await tx.mediaJob.findFirst({
              where: { sessionId: job.sessionId, kind: 'TRANSCRIPTION' },
              orderBy: { createdAt: 'desc' },
            });
            if (existing && ![MediaJobStatus.SUCCEEDED, MediaJobStatus.CANCELLED].includes(existing.status)) {
              await tx.mediaJob.update({
                where: { id: existing.id },
                data: {
                  sourceJobId: existing.sourceJobId ?? job.id,
                  externalJobId: existing.externalJobId ?? job.externalJobId,
                  status: MediaJobStatus.RUNNING,
                  startedAt: existing.startedAt ?? now(),
                  completedAt: null,
                  lastError: null,
                },
              });
            } else if (!existing) {
              await tx.mediaJob.create({
                data: {
                  sessionId: job.sessionId,
                  sourceJobId: job.id,
                  kind: 'TRANSCRIPTION',
                  provider: job.provider,
                  externalJobId: job.externalJobId,
                  idempotencyKey: `session:${job.sessionId}:transcription:1`,
                  status: MediaJobStatus.RUNNING,
                  startedAt: now(),
                },
              });
            }
          }
        }
      });
      return;
    }
    if (event.topic.startsWith('prayer.notification.')) {
      if (event.topic === 'prayer.notification.request_fulfilled') {
        if (event.sessionId || !event.recipientUserId) throw new Error('Invalid fulfillment notification');
      } else {
        const session = event.sessionId
          ? await this.prisma.prayerSession.findUnique({ where: { id: event.sessionId } })
          : null;
        if (!session || (p.contentRevision && p.contentRevision !== session.contentRevision)) return;
      }
      const target = await this.identity.notificationTarget(event.recipientUserId);
      if (!target?.enabled) return;
      await this.notifications.deliver(
        {
          eventId: event.id,
          deduplicationKey: event.deduplicationKey,
          recipientUserId: event.recipientUserId ? String(event.recipientUserId) : null,
          deliveryTarget: target,
          topic: event.topic,
          payload: p,
        },
        event.id,
      );
    }
  }
  async ack(event) {
    await prisma.outboxEvent.updateMany({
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
    const terminal = event.attemptCount >= settings.runtime.outboxMaxAttempts;
    const delay = Math.min(3600, 2 ** Math.min(event.attemptCount, 10)) * 1000 + Math.floor(Math.random() * 1000);
    if (event.topic.startsWith('prayer.notification.')) recordOperationalMetric('notification_retries');
    const safeError = /^[A-Z][A-Z0-9_]{0,63}$/.test(String(error?.code ?? ''))
      ? String(error.code)
      : String(error?.name ?? 'Error').slice(0, 64);
    await prisma.outboxEvent.updateMany({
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
  async tick() {
    const event = await this.claim();
    if (!event) return false;
    try {
      await this.process(event);
      await this.ack(event);
    } catch (error) {
      await this.fail(event, error);
    }
    return true;
  }
}
module.exports = { OutboxWorker };
