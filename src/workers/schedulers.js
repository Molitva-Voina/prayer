const { ApprovalStatus, SessionStatus, DeliveryStatus, MediaRoomStatus } = require('@prisma/client');
const settings = require('../config/settings');
const { prisma } = require('../api/models');
const { enqueue, realtime, enqueueDomainEvent, enqueueStorageDeletion } = require('../services/outbox');
const { closeGuestConnections, enqueueRevoke, recordGuestExpiration } = require('../services/guest-service');
const { recordOperationalMetric } = require('../middleware/metrics');

const now = () => new Date();
async function recoverLeases() {
  await prisma.outboxEvent.updateMany({
    where: { status: DeliveryStatus.PROCESSING, lockedUntil: { lt: now() } },
    data: { status: DeliveryStatus.PENDING, lockedUntil: null, lockToken: null },
  });
}
async function cleanupPresence() {
  const cutoff = new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000);
  const expired = await prisma.sessionConnection.findMany({
    where: { disconnectedAt: null, lastSeenAt: { lt: cutoff } },
    take: 500,
  });
  for (const connection of expired)
    await prisma.$transaction(async (tx) => {
      const changed = await tx.sessionConnection.updateMany({
        where: { id: connection.id, disconnectedAt: null, lastSeenAt: { lt: cutoff } },
        data: { disconnectedAt: now(), disconnectReason: 'heartbeat_timeout' },
      });
      if (changed.count)
        await enqueue(tx, {
          sessionId: connection.sessionId,
          topic: 'prayer.media.connection_revoked',
          key: `connection:${connection.id}:heartbeat-timeout`,
          payload: { sessionId: String(connection.sessionId), connectionId: connection.id },
        });
    });
  const expiredGuests = await prisma.guestConnection.findMany({
    where: { disconnectedAt: null, lastSeenAt: { lt: cutoff } },
    take: 500,
  });
  for (const connection of expiredGuests)
    await prisma.$transaction(async (tx) => {
      const rows =
        await tx.$queryRaw`SELECT id FROM prayer.guest_connections WHERE id = ${connection.id}::uuid AND disconnected_at IS NULL AND last_seen_at < ${cutoff} FOR UPDATE SKIP LOCKED`;
      if (rows.length) {
        await enqueueRevoke(tx, connection, 'heartbeat_timeout');
        await recordGuestExpiration(tx);
      }
    });
}
async function expireApprovals() {
  const rows = await prisma.sessionApproval.findMany({
    where: { status: ApprovalStatus.PENDING, expiresAt: { lte: now() } },
    take: 100,
  });
  for (const item of rows)
    await prisma.$transaction(async (tx) => {
      const locked =
        await tx.$queryRaw`SELECT session_id FROM prayer.session_approvals WHERE session_id = ${item.sessionId} FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return;
      const current = await tx.sessionApproval.findUnique({
        where: { sessionId: item.sessionId },
        include: { session: true },
      });
      if (current.status !== ApprovalStatus.PENDING || current.expiresAt > now()) return;
      await tx.sessionApproval.update({
        where: { sessionId: item.sessionId },
        data: { status: ApprovalStatus.EXPIRED, reviewedAt: now(), reason: 'approval_timeout' },
      });
      if (current.session.status === SessionStatus.SCHEDULED)
        await tx.prayerSession.update({
          where: { id: item.sessionId },
          data: { status: SessionStatus.CANCELLED, cancelledAt: now(), cancellationReason: 'approval_timeout' },
        });
      if (current.session.status === SessionStatus.SCHEDULED) {
        const cancelled = await tx.prayerSession.findUnique({ where: { id: item.sessionId } });
        await enqueueDomainEvent(
          tx,
          cancelled,
          'prayer.session.cancelled.v1',
          `event:session:${item.sessionId}:revision:${cancelled.contentRevision}:cancelled`,
          { reasonCode: 'technical' },
        );
      }
      await enqueue(tx, {
        sessionId: item.sessionId,
        recipientUserId: current.session.createdByUserId,
        topic: 'prayer.notification.approval_decided',
        key: `session:${item.sessionId}:request:${current.requestNumber}:expired`,
        payload: { sessionId: String(item.sessionId), decision: 'expired', requestNumber: current.requestNumber },
      });
    });
}
async function autoStartScheduled() {
  const currentTime = now();
  const sessions = await prisma.prayerSession.findMany({
    where: {
      status: SessionStatus.SCHEDULED,
      plannedAt: { lte: currentTime },
      plannedEndAt: { gt: currentTime },
      approval: { status: { in: [ApprovalStatus.APPROVED, ApprovalStatus.WAIVED] } },
    },
    select: { id: true },
    take: 100,
  });
  for (const session of sessions)
    await prisma.$transaction(async (tx) => {
      const rows =
        await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${session.id} FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return;
      const current = await tx.prayerSession.findUnique({
        where: { id: session.id },
        include: { approval: true },
      });
      const startTime = now();
      if (
        !current ||
        current.status !== SessionStatus.SCHEDULED ||
        ![ApprovalStatus.APPROVED, ApprovalStatus.WAIVED].includes(current.approval?.status) ||
        current.plannedAt > startTime ||
        current.plannedEndAt <= startTime
      )
        return;
      await tx.sessionIntegration.upsert({
        where: { sessionId: current.id },
        create: {
          sessionId: current.id,
          provider: settings.integrations.mediaProvider,
          status: MediaRoomStatus.CREATING,
        },
        update: {
          provider: settings.integrations.mediaProvider,
          status: MediaRoomStatus.CREATING,
          lastError: null,
        },
      });
      await enqueue(tx, {
        sessionId: current.id,
        topic: 'prayer.media.prepare',
        key: `session:${current.id}:revision:${current.contentRevision}:prepare`,
        payload: {
          sessionId: String(current.id),
          contentRevision: current.contentRevision,
          plannedAt: current.plannedAt,
          plannedEndAt: current.plannedEndAt,
          automatic: true,
        },
      });
    });
}
async function deadlines() {
  const sessions = await prisma.prayerSession.findMany({
    where: { plannedEndAt: { lte: now() }, status: { in: [SessionStatus.SCHEDULED, SessionStatus.LIVE] } },
    take: 100,
  });
  for (const session of sessions)
    await prisma.$transaction(async (tx) => {
      const rows =
        await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${session.id} FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return;
      const current = await tx.prayerSession.findUnique({ where: { id: session.id } });
      if (!current || current.plannedEndAt > now()) return;
      if (current.status === SessionStatus.LIVE) {
        const ended = await tx.prayerSession.update({
          where: { id: current.id },
          data: { status: SessionStatus.FINISHED, endedAt: now() },
        });
        await tx.sessionConnection.updateMany({
          where: { sessionId: current.id, disconnectedAt: null },
          data: { disconnectedAt: now(), disconnectReason: 'planned_end' },
        });
        await closeGuestConnections(tx, current.id, 'planned_end');
        await realtime(tx, current, 'session.finished');
        await enqueueDomainEvent(
          tx,
          ended,
          'prayer.session.ended.v1',
          `event:session:${ended.id}:revision:${ended.contentRevision}:ended`,
          { endedAt: ended.endedAt },
        );
      } else if (current.status === SessionStatus.SCHEDULED) {
        const cancelled = await tx.prayerSession.update({
          where: { id: current.id },
          data: { status: SessionStatus.CANCELLED, cancelledAt: now(), cancellationReason: 'start_window_expired' },
        });
        await enqueueDomainEvent(
          tx,
          cancelled,
          'prayer.session.cancelled.v1',
          `event:session:${cancelled.id}:revision:${cancelled.contentRevision}:cancelled`,
          { reasonCode: 'schedule-change' },
        );
      }
      await enqueue(tx, {
        sessionId: current.id,
        topic: 'prayer.media.close',
        key: `session:${current.id}:deadline`,
        payload: {
          sessionId: String(current.id),
          reason: current.status === SessionStatus.LIVE ? 'planned_end' : 'start_window_expired',
        },
      });
    });
}
async function reminders() {
  const from = now();
  const to = new Date(Date.now() + 15 * 60000);
  const sessions = await prisma.prayerSession.findMany({
    where: {
      status: SessionStatus.SCHEDULED,
      plannedAt: { gt: from, lte: to },
      approval: { status: { in: [ApprovalStatus.APPROVED, ApprovalStatus.WAIVED] } },
    },
    include: { likes: true },
  });
  for (const session of sessions)
    await prisma.$transaction(async (tx) => {
      const recipients = new Set([String(session.createdByUserId), ...session.likes.map((x) => String(x.userId))]);
      for (const recipient of recipients) {
        try {
          await enqueue(tx, {
            sessionId: session.id,
            recipientUserId: BigInt(recipient),
            topic: 'prayer.notification.reminder',
            key: `session:${session.id}:revision:${session.contentRevision}:reminder15:user:${recipient}`,
            payload: {
              sessionId: String(session.id),
              contentRevision: session.contentRevision,
              plannedAt: session.plannedAt,
            },
          });
        } catch (error) {
          if (error.code !== 'P2002') throw error;
        }
      }
    });
}
async function reconcileMedia() {
  const cutoff = new Date(Date.now() - 60000);
  const rooms = await prisma.sessionIntegration.findMany({
    where: {
      updatedAt: { lt: cutoff },
      status: { in: ['CREATING', 'CLOSING', 'FAILED'] },
      session: { deletedAt: null },
    },
    take: 100,
  });
  const bucket = Math.floor(Date.now() / 60000);
  for (const room of rooms) {
    try {
      await prisma.outboxEvent.create({
        data: {
          sessionId: room.sessionId,
          topic: 'prayer.media.reconcile',
          deduplicationKey: `session:${room.sessionId}:reconcile:auto:${bucket}`,
          payload: { version: 1, sessionId: String(room.sessionId), reason: 'scheduled_reconciliation' },
        },
      });
    } catch (error) {
      if (error.code !== 'P2002') throw error;
    }
  }
  const jobs = await prisma.mediaJob.findMany({
    where: { kind: 'RECORDING', status: 'RUNNING', updatedAt: { lt: cutoff } },
    take: 100,
  });
  for (const job of jobs) {
    try {
      await prisma.outboxEvent.create({
        data: {
          sessionId: job.sessionId,
          topic: 'prayer.media.job_reconcile',
          deduplicationKey: `media-job:${job.id}:reconcile:${bucket}`,
          payload: { version: 1, sessionId: String(job.sessionId), jobId: job.id },
        },
      });
    } catch (error) {
      if (error.code !== 'P2002') throw error;
    }
  }
}
async function cleanupOrphanAssets() {
  const cutoff = new Date(Date.now() - 24 * 3600000);
  const assets = await prisma.asset.findMany({
    where: { createdAt: { lt: cutoff }, sessions: { none: {} } },
    take: 100,
  });
  for (const asset of assets) {
    const removed = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw`SELECT id FROM prayer.assets WHERE id = ${asset.id} FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return false;
      const linked = await tx.prayerSession.count({ where: { coverAssetId: asset.id } });
      if (linked) return false;
      await enqueueStorageDeletion(tx, asset.storageKey, `asset:${asset.id}:orphan`, asset.id);
      return true;
    });
    if (!removed) continue;
  }
  await prisma.rateLimitBucket.deleteMany({ where: { expiresAt: { lt: now() } } });
  await prisma.apiCommand.deleteMany({ where: { expiresAt: { lt: now() }, state: { not: 'processing' } } });
  const admissionCutoff = new Date(Date.now() - settings.runtime.guestAdmissionRetentionSeconds * 1000);
  const expiredAdmissions = await prisma.guestAdmission.findMany({
    where: {
      expiresAt: { lt: admissionCutoff },
      connections: { none: { disconnectedAt: null } },
    },
    select: { id: true },
    take: 500,
  });
  if (expiredAdmissions.length)
    await prisma.$transaction(async (tx) => {
      const ids = expiredAdmissions.map((item) => item.id);
      await tx.guestConnection.deleteMany({ where: { admissionId: { in: ids }, disconnectedAt: { not: null } } });
      await tx.guestAdmission.deleteMany({ where: { id: { in: ids }, connections: { none: {} } } });
    });
}

async function cleanupUploads() {
  const rows = await prisma.assetUploadSession.findMany({
    where: { status: { in: ['pending', 'processing', 'failed'] }, expiresAt: { lte: now() } },
    take: 100,
  });
  for (const upload of rows) {
    try {
      await prisma.$transaction(async (tx) => {
        const changed = await tx.assetUploadSession.updateMany({
          where: { id: upload.id, status: { in: ['pending', 'processing', 'failed'] }, expiresAt: { lte: now() } },
          data: { status: 'expired' },
        });
        if (changed.count) await enqueueStorageDeletion(tx, upload.objectKey, `upload:${upload.id}:expired`);
      });
    } catch {
      recordOperationalMetric('cleanup_errors');
      throw new Error('Upload cleanup failed');
    }
  }
}
module.exports = {
  recoverLeases,
  cleanupPresence,
  expireApprovals,
  autoStartScheduled,
  deadlines,
  reminders,
  reconcileMedia,
  cleanupOrphanAssets,
  cleanupUploads,
};
