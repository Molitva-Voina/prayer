const { timestampAfter } = require('../utils/timestamp');
const { completeRecording } = require('../services/recording-result');
const { MediaJobStatus } = require('@prisma/client');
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
const { OutboxQueue } = require('./outbox-queue');
const { notifySessionStarted, dispatchStarted } = require('../services/session-notification-service');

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

const emailTopics = new Set([
  'prayer.notification.approval_decided',
  'prayer.notification.approval_requested',
  'prayer.notification.reminder',
  'prayer.notification.session_changed',
  'prayer.notification.session_started',
]);
class OutboxWorker {
  constructor(dependencies = {}) {
    this.prisma = dependencies.prisma ?? prisma;
    this.queue = dependencies.queue ?? new OutboxQueue(this.prisma);
    this.media = dependencies.media ?? media;
    this.confirmStart = dependencies.confirmStart ?? confirmAutomaticStart;
    this.eventBus = dependencies.eventBus ?? eventBus;
    this.notifications = dependencies.notifications ?? notifications;
    this.identity = dependencies.identity ?? identity;
    this.storage = dependencies.storage ?? storage;
  }
  async process(event) {
    if (domainEventTypes.has(event.topic)) return this.publishDomain(event);
    if (emailTopics.has(event.topic)) return this.deliverNotification(event);
    switch (event.topic) {
      case 'prayer.realtime.changed':
        return; // Local SSE subscribers read the durable row.
      case 'prayer.dispatch.session_started':
        return this.dispatchStarted(event);
      case 'prayer.storage.delete':
        return this.deleteAsset(event);
      case 'prayer.media.prepare':
        return this.prepareRoom(event);
      case 'prayer.media.close':
        return this.closeRoom(event);
      case 'prayer.media.connection_revoked':
        return this.revokeConnection(event);
      case 'prayer.media.guest_connection_revoked':
        return this.revokeConnection(event);
      case 'prayer.media.access_changed':
        return this.changeAccess(event);
      case 'prayer.media.record':
        return this.observeRecording(event);
      case 'prayer.media.reconcile':
        return this.reconcileRoom(event);
      case 'prayer.media.job_reconcile':
        return this.reconcileJob(event);
      default:
        throw Object.assign(new Error('Unsupported outbox topic'), { code: 'OUTBOX_UNKNOWN_TOPIC' });
    }
  }
  async dispatchStarted(event) {
    return this.prisma.$transaction(async (tx) => {
      const session = await tx.prayerSession.findUnique({ where: { id: event.sessionId } });
      if (session?.startedAt && session.contentRevision === event.payload.contentRevision)
        await dispatchStarted(tx, session, event.payload.after);
    });
  }
  async publishDomain(event) {
    await this.eventBus.publish(event);
    if (event.topic === 'prayer.transcription.requested.v1') {
      await this.prisma.mediaJob.updateMany({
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
  async deleteAsset(event) {
    const p = event.payload;
    if (p.assetId) {
      const linked = await this.prisma.prayerSession.count({ where: { coverAssetId: BigInt(p.assetId) } });
      if (linked) return;
    }
    await this.storage.remove(p.objectKey);
    if (p.assetId) {
      await this.prisma.asset.deleteMany({ where: { id: BigInt(p.assetId), sessions: { none: {} } } });
    }
    return;
  }
  async prepareRoom(event) {
    const p = event.payload;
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
    if (!(await this.confirmStart(session, this.prisma))) return;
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
  async closeRoom(event) {
    const integration = await this.prisma.sessionIntegration.findUnique({ where: { sessionId: event.sessionId } });
    await this.media.finishRoom(integration?.mediaRoomExternalId);
    return;
  }
  async revokeConnection(event) {
    const p = event.payload;
    await this.media.revokeConnection(p.connectionId);
    return;
  }
  async changeAccess(event) {
    const p = event.payload;
    const member = await this.prisma.sessionMember.findUnique({
      where: { sessionId_userId: { sessionId: event.sessionId, userId: BigInt(p.userId) } },
    });
    if (member)
      await this.media.applyParticipantAccess(
        event.sessionId,
        member.userId,
        member.mediaAccessVersion,
        member.voiceRole.toLowerCase(),
        member.status.toLowerCase(),
      );
    return;
  }
  async observeRecording(event) {
    const p = event.payload;
    const job = await this.prisma.mediaJob.findUnique({ where: { id: p.jobId } });
    if (!job || job.externalJobId || job.status !== MediaJobStatus.QUEUED) return;
    const integration = await this.prisma.sessionIntegration.findUnique({ where: { sessionId: event.sessionId } });
    if (!integration?.mediaRoomExternalId) throw new Error('Media room is unavailable for recording');
    // A duplicate or late start can lose the race to the recording callback.
    await this.prisma.mediaJob.updateMany({
      where: { id: job.id, status: MediaJobStatus.QUEUED, externalJobId: null, attemptCount: job.attemptCount },
      data: {
        status: MediaJobStatus.QUEUED,
        startedAt: null,
        externalJobId: integration.mediaRoomExternalId,
        attemptCount: { increment: 1 },
      },
    });
    return;
  }
  async reconcileRoom(event) {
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
      await this.confirmStart(integration.session, this.prisma);
      const transition = await this.prisma.$transaction((tx) =>
        activatePreparedRoom(tx, { sessionId: event.sessionId, room: result }),
      );
      if (transition.closeRoom) await this.media.finishRoom(integration.mediaRoomExternalId);
    } else if (state === 'closed') {
      await this.prisma.$transaction(async (tx) => {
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
      await this.prisma.sessionIntegration.updateMany({
        where: { sessionId: event.sessionId },
        data: { status: 'FAILED', lastError: String(result.error ?? 'provider_failed').slice(0, 2000) },
      });
    }
    return;
  }
  async reconcileJob(event) {
    const p = event.payload;
    const job = await this.prisma.mediaJob.findUnique({ where: { id: p.jobId } });
    if (!job || !['QUEUED', 'RUNNING'].includes(job.status) || !job.externalJobId) return;
    if (job.kind === 'TRANSCRIPTION') return;
    let result;
    try {
      result = await this.media.getJobState(job.externalJobId);
    } catch (error) {
      if (job.kind !== 'RECORDING') throw error;
      // The periodic reconciliation will probe again. A transport failure is
      // distinct from a provider that explicitly reports no recording.
      result = { status: 'unconfirmed', error: 'RECORDING_STATUS_UNAVAILABLE' };
    }
    let state = String(result.status ?? '').toLowerCase();
    if (!['succeeded', 'failed'].includes(state)) {
      const session = await this.prisma.prayerSession.findUniqueOrThrow({ where: { id: job.sessionId } });
      if (
        Date.now() <
        (session.endedAt ?? session.plannedEndAt).getTime() + settings.runtime.recordingGraceSeconds * 1000
      ) {
        await this.prisma.mediaJob.updateMany({
          where: { id: job.id, status: job.status, attemptCount: job.attemptCount },
          data: { updatedAt: now() },
        });
        return;
      }
      state = 'failed';
      result.error ??= 'RECORDING_NOT_CONFIRMED';
    }
    if (!['succeeded', 'failed'].includes(state)) return;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${job.sessionId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM prayer.media_jobs WHERE id = ${job.id}::uuid FOR UPDATE`;
      const current = await tx.mediaJob.findUnique({ where: { id: job.id } });
      if (current?.status !== job.status || current?.attemptCount !== job.attemptCount) return;
      if (state === 'succeeded') {
        const session = await tx.prayerSession.findUnique({ where: { id: job.sessionId } });
        await completeRecording(tx, {
          sessionId: job.sessionId,
          session,
          job: current,
          provider: job.provider,
          externalJobId: result.externalJobId,
          storageKey: result.storageKey,
        });
        return;
      }
      await tx.mediaJob.update({
        where: { id: job.id },
        data: {
          status: MediaJobStatus.FAILED,
          completedAt: timestampAfter(current.createdAt),
          lastError: String(result.error ?? 'provider_failed').slice(0, 2000),
          resultStorageKey: null,
        },
      });
    });
    return;
  }
  async deliverNotification(event) {
    const p = event.payload;
    const session = event.sessionId
      ? await this.prisma.prayerSession.findUnique({ where: { id: event.sessionId } })
      : null;
    if (!session || (p.contentRevision && p.contentRevision !== session.contentRevision)) return;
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
  async tick() {
    const event = await this.queue.claim();
    if (!event) return false;
    try {
      await this.process(event);
      await this.queue.ack(event);
    } catch (error) {
      await this.queue.fail(event, error);
    }
    return true;
  }
}
module.exports = { OutboxWorker };
