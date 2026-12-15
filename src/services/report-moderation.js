const {
  SessionStatus,
  SessionMemberStatus,
  SpeakerRequestStatus,
  MessageStatus,
  ReportStatus,
  MediaRoomStatus,
} = require('@prisma/client');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { limit, decodeCursor } = require('../utils/cursor');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { enqueue, realtime } = require('./outbox');
const { lockSession, enumMap } = require('./session-rules');
const { closeGuestConnections } = require('./guest-service');
const { reviewPendingSpeaker, now, id, status, page } = require('./moderation-rules');

async function reports(query, auth) {
  if (!policy.hasPermission(auth, 'prayer.moderation.manage')) throw errors.forbidden();
  const take = limit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const where = {};
  if (query.status) where.status = enumMap(query.status, ReportStatus, 'status');
  if (query.sessionId) where.sessionId = id(query.sessionId, 'sessionId');
  if (query.assignedTo === 'me') where.assignedToUserId = BigInt(auth.userId);
  else if (query.assignedTo) where.assignedToUserId = id(query.assignedTo, 'assignedTo');
  if (cursor) where.id = { lt: id(cursor.id, 'cursor') };
  const rows = await prisma.report.findMany({ where, orderBy: { id: 'desc' }, take: take + 1 });
  return page(rows, take, (row) => reportDto(row));
}

function reportDto(row) {
  return {
    id: String(row.id),
    sessionId: String(row.sessionId),
    reportedByUserId: String(row.reportedByUserId),
    targetUserId: row.targetUserId ? String(row.targetUserId) : null,
    targetMessageId: row.targetMessageId ? String(row.targetMessageId) : null,
    reason: row.reason,
    status: status(row.status),
    assignedToUserId: row.assignedToUserId ? String(row.assignedToUserId) : null,
    resolution: row.resolution,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

async function report(reportIdValue, auth) {
  if (!policy.hasPermission(auth, 'prayer.moderation.manage')) throw errors.forbidden();
  const reportId = id(reportIdValue, 'reportId');
  const row = await prisma.report.findUnique({ where: { id: reportId }, include: { targetMessage: true } });
  if (!row) throw errors.notFound();
  return {
    ...reportDto(row),
    targetMessage: row.targetMessage ? presenters.message(row.targetMessage, true) : null,
  };
}

async function assignReport(reportIdValue, body, auth) {
  if (!policy.hasPermission(auth, 'prayer.moderation.manage')) throw errors.forbidden();
  v.exact(body, ['assignedToUserId']);
  const reportId = id(reportIdValue, 'reportId');
  const assignee = id(body.assignedToUserId, 'assignedToUserId');
  const row = await withActor(auth.userId, (tx) =>
    tx.report.update({
      where: { id: reportId },
      data: { assignedToUserId: assignee, status: ReportStatus.REVIEWING },
    }),
  );
  return reportDto(row);
}

async function decideReport(reportIdValue, body, auth, dismissed) {
  if (!policy.hasPermission(auth, 'prayer.moderation.manage')) throw errors.forbidden();
  v.exact(body, dismissed ? ['resolution'] : ['resolution', 'action']);
  const reportId = id(reportIdValue, 'reportId');
  const resolution = v.string(body.resolution, 'resolution', { min: 1, max: 2000 });
  const action = dismissed
    ? 'none'
    : v.enumeration(body.action ?? 'none', ['none', 'hide_message', 'ban_member', 'finish_session'], 'action');
  return withActor(auth.userId, async (tx) => {
    const current = await tx.report.findUnique({ where: { id: reportId } });
    if (!current) throw errors.notFound();
    if (String(current.assignedToUserId) !== auth.userId) throw errors.forbidden();
    if ([ReportStatus.RESOLVED, ReportStatus.DISMISSED].includes(current.status)) {
      if (
        current.resolution === resolution &&
        ((dismissed && current.status === ReportStatus.DISMISSED) ||
          (!dismissed && current.status === ReportStatus.RESOLVED))
      )
        return reportDto(current);
      throw errors.conflict('STATE_CONFLICT', 'Жалоба уже решена иначе');
    }
    const session = await lockSession(tx, current.sessionId);
    if (action === 'hide_message') {
      if (!current.targetMessageId) throw errors.conflict('STATE_CONFLICT', 'У жалобы нет сообщения');
      await tx.sessionMessage.update({
        where: { id: current.targetMessageId },
        data: {
          status: MessageStatus.HIDDEN,
          moderatedAt: now(),
          moderatedByUserId: BigInt(auth.userId),
          moderationReason: resolution,
        },
      });
      await realtime(tx, session, 'message.moderated', {
        messageId: String(current.targetMessageId),
        status: 'hidden',
      });
    }
    if (action === 'ban_member') {
      if (!current.targetUserId) throw errors.conflict('STATE_CONFLICT', 'У жалобы нет участника');
      const target = await tx.sessionMember.findUnique({
        where: { sessionId_userId: { sessionId: current.sessionId, userId: current.targetUserId } },
      });
      policy.assertCanModerateTarget(session, auth, target);
      const updated = await tx.sessionMember.update({
        where: { sessionId_userId: { sessionId: current.sessionId, userId: current.targetUserId } },
        data: {
          status: SessionMemberStatus.BANNED,
          bannedAt: now(),
          bannedByUserId: BigInt(auth.userId),
          banReason: resolution,
        },
      });
      await tx.sessionConnection.updateMany({
        where: { sessionId: current.sessionId, userId: current.targetUserId, disconnectedAt: null },
        data: { disconnectedAt: now(), disconnectReason: 'banned' },
      });
      await reviewPendingSpeaker(tx, {
        where: { sessionId: current.sessionId, userId: current.targetUserId, status: SpeakerRequestStatus.PENDING },
        data: {
          status: SpeakerRequestStatus.REJECTED,
          reviewedByUserId: BigInt(auth.userId),
          reason: 'member_banned',
        },
      });
      await enqueue(tx, {
        sessionId: current.sessionId,
        topic: 'prayer.media.access_changed',
        key: `session:${current.sessionId}:user:${current.targetUserId}:access:${updated.mediaAccessVersion}`,
        payload: {
          sessionId: String(current.sessionId),
          userId: String(current.targetUserId),
          accessVersion: String(updated.mediaAccessVersion),
          status: 'banned',
        },
      });
    }
    if (action === 'finish_session') {
      if (!policy.hasPermission(auth, 'prayer.sessions.manage')) throw errors.forbidden();
      if (session.status !== SessionStatus.LIVE) throw errors.conflict('STATE_CONFLICT', 'Эфир не запущен');
      await tx.prayerSession.update({
        where: { id: session.id },
        data: { status: SessionStatus.FINISHED, endedAt: now() },
      });
      await tx.sessionConnection.updateMany({
        where: { sessionId: session.id, disconnectedAt: null },
        data: { disconnectedAt: now(), disconnectReason: 'moderation_finished' },
      });
      await closeGuestConnections(tx, session.id, 'moderation_finished');
      await tx.sessionIntegration.updateMany({
        where: { sessionId: session.id },
        data: { status: MediaRoomStatus.CLOSING },
      });
      await enqueue(tx, {
        sessionId: session.id,
        topic: 'prayer.media.close',
        key: `session:${session.id}:report:${current.id}:finish`,
        payload: { sessionId: String(session.id), reason: resolution },
      });
      await realtime(tx, session, 'session.finished');
    }
    const row = await tx.report.update({
      where: { id: reportId },
      data: {
        status: dismissed ? ReportStatus.DISMISSED : ReportStatus.RESOLVED,
        resolution,
        resolvedAt: now(),
        resolvedByUserId: BigInt(auth.userId),
      },
    });
    return reportDto(row);
  });
}
module.exports = { reports, reportDto, report, assignReport, decideReport };
