const { timestampAfter } = require('../utils/timestamp');
const {
  SessionStatus,
  SessionMemberStatus,
  SessionMemberRole,
  SessionVoiceRole,
  SpeakerRequestStatus,
  MessageStatus,
} = require('@prisma/client');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { limit, decodeCursor } = require('../utils/cursor');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { enqueue, realtime } = require('./outbox');
const { lockSession, enumMap } = require('./session-rules');
const { reviewPendingSpeaker, now, include, id, status, page } = require('./moderation-rules');

async function moderateMessage(sessionIdValue, messageIdValue, body, auth) {
  v.exact(body, ['status', 'reason']);
  const sessionId = id(sessionIdValue, 'sessionId');
  const messageId = id(messageIdValue, 'messageId');
  const nextStatus = enumMap(body.status, MessageStatus, 'status');
  const why = v.reason(body.reason);
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, sessionId);
    policy.assertLocalModeration(session, auth);
    const row = await tx.sessionMessage.findUnique({ where: { id: messageId } });
    if (!row || row.sessionId !== sessionId) throw errors.notFound();
    if (row.status === nextStatus) return presenters.message(row, true);
    if (nextStatus === MessageStatus.PUBLISHED) {
      const author = await tx.sessionMember.findUnique({
        where: { sessionId_userId: { sessionId, userId: row.userId } },
      });
      if (author?.status !== SessionMemberStatus.ACTIVE)
        throw errors.conflict('STATE_CONFLICT', 'Сообщение нельзя восстановить для недопущенного автора');
    }
    const updated = await tx.sessionMessage.update({
      where: { id: messageId },
      data: { status: nextStatus, moderatedAt: now(), moderatedByUserId: BigInt(auth.userId), moderationReason: why },
    });
    await realtime(tx, session, 'message.moderated', { messageId: String(messageId), status: body.status });
    return presenters.message(updated, true);
  });
}

async function updateChatSettings(sessionIdValue, body, auth) {
  v.exact(body, ['enabled', 'slowModeSeconds']);
  const sessionId = id(sessionIdValue, 'sessionId');
  const enabled = v.boolean(body.enabled, 'enabled');
  const slowModeSeconds = v.integer(body.slowModeSeconds, 'slowModeSeconds', { min: 0, max: 300 });
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, sessionId);
    policy.assertLocalModeration(session, auth);
    const updated = await tx.prayerSession.update({
      where: { id: sessionId },
      data: { chatEnabled: enabled, chatSlowModeSeconds: slowModeSeconds },
      include,
    });
    await realtime(tx, updated, 'chat.settings_changed', { enabled, slowModeSeconds });
    return { enabled: updated.chatEnabled, slowModeSeconds: updated.chatSlowModeSeconds };
  });
}

async function changeMember(sessionIdValue, userIdValue, body, auth, action) {
  const allowed =
    action === 'unban'
      ? ['reason']
      : action === 'ban'
        ? ['reason']
        : action === 'voice'
          ? ['voiceRole', 'reason']
          : ['role', 'reason'];
  v.exact(body, allowed);
  const sessionId = id(sessionIdValue, 'sessionId');
  const userId = id(userIdValue, 'userId');
  const why = v.reason(body.reason);
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, sessionId);
    const target = await tx.sessionMember.findUnique({ where: { sessionId_userId: { sessionId, userId } } });
    if (!target) throw errors.notFound();
    policy.assertCanModerateTarget(session, auth, target);
    const data = {};
    if (action === 'ban') {
      if (target.status === SessionMemberStatus.BANNED) return presenters.member(target, false, null, true);
      data.status = SessionMemberStatus.BANNED;
      data.bannedAt = now();
      data.bannedByUserId = BigInt(auth.userId);
      data.banReason = why;
      await tx.sessionConnection.updateMany({
        where: { sessionId, userId, disconnectedAt: null },
        data: { disconnectedAt: now(), disconnectReason: 'banned' },
      });
      await reviewPendingSpeaker(tx, {
        where: { sessionId, userId, status: SpeakerRequestStatus.PENDING },
        data: {
          status: SpeakerRequestStatus.REJECTED,
          reviewedByUserId: BigInt(auth.userId),
          reason: 'member_banned',
        },
      });
    } else if (action === 'unban') {
      if (target.status !== SessionMemberStatus.BANNED) return presenters.member(target, false, null, true);
      data.status = SessionMemberStatus.LEFT;
      data.leftAt = now();
      data.bannedAt = null;
      data.bannedByUserId = null;
      data.banReason = null;
      data.voiceRole = SessionVoiceRole.LISTENER;
    } else if (action === 'voice') {
      if (target.status !== SessionMemberStatus.ACTIVE || session.status !== SessionStatus.LIVE)
        throw errors.conflict('STATE_CONFLICT', 'Голос меняется только активному участнику эфира');
      data.voiceRole = enumMap(body.voiceRole, SessionVoiceRole, 'voiceRole');
    } else {
      if (target.status !== SessionMemberStatus.ACTIVE)
        throw errors.conflict('STATE_CONFLICT', 'Роль меняется только активному участнику');
      data.role = enumMap(
        body.role,
        { MODERATOR: SessionMemberRole.MODERATOR, MEMBER: SessionMemberRole.MEMBER },
        'role',
      );
    }
    const updated = await tx.sessionMember.update({ where: { sessionId_userId: { sessionId, userId } }, data });
    if (action === 'voice' && data.voiceRole === SessionVoiceRole.SPEAKER)
      await reviewPendingSpeaker(tx, {
        where: { sessionId, userId, status: SpeakerRequestStatus.PENDING },
        data: { status: SpeakerRequestStatus.APPROVED, reviewedByUserId: BigInt(auth.userId) },
      });
    await enqueue(tx, {
      sessionId,
      topic: 'prayer.media.access_changed',
      key: `session:${sessionId}:user:${userId}:access:${updated.mediaAccessVersion}`,
      payload: {
        sessionId: String(sessionId),
        userId: String(userId),
        accessVersion: String(updated.mediaAccessVersion),
        voiceRole: status(updated.voiceRole),
        status: status(updated.status),
      },
    });
    await realtime(tx, session, action === 'ban' ? 'access.revoked' : 'member.updated', {
      userId: String(userId),
      reason: why,
    });
    return presenters.member(updated, false, null, true);
  });
}

async function speakerQueue(sessionIdValue, query, auth) {
  const sessionId = id(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include });
  if (!session) throw errors.notFound();
  policy.assertLocalModeration(session, auth);
  const take = limit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const where = {
    sessionId,
    ...(query.status ? { status: enumMap(query.status, SpeakerRequestStatus, 'status') } : {}),
  };
  if (cursor) where.id = { gt: id(cursor.id, 'cursor') };
  const rows = await prisma.speakerRequest.findMany({ where, orderBy: { id: 'asc' }, take: take + 1 });
  return page(rows, take, (row) => ({
    ...row,
    id: String(row.id),
    sessionId: String(row.sessionId),
    userId: String(row.userId),
    status: status(row.status),
    reviewedByUserId: row.reviewedByUserId ? String(row.reviewedByUserId) : null,
  }));
}

async function decideSpeaker(sessionIdValue, requestIdValue, body, auth, approved) {
  v.exact(body, approved ? [] : ['reason']);
  const sessionId = id(sessionIdValue, 'sessionId');
  const requestId = id(requestIdValue, 'requestId');
  const why = approved ? null : v.reason(body.reason);
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, sessionId);
    policy.assertLocalModeration(session, auth);
    const request = await tx.speakerRequest.findUnique({ where: { id: requestId } });
    if (!request || request.sessionId !== sessionId) throw errors.notFound();
    const wanted = approved ? SpeakerRequestStatus.APPROVED : SpeakerRequestStatus.REJECTED;
    if (request.status === wanted) return request;
    if (request.status !== SpeakerRequestStatus.PENDING)
      throw errors.conflict('STATE_CONFLICT', 'Заявка уже рассмотрена');
    const target = await tx.sessionMember.findUnique({
      where: { sessionId_userId: { sessionId, userId: request.userId } },
    });
    if (approved && (target?.status !== SessionMemberStatus.ACTIVE || session.status !== SessionStatus.LIVE))
      throw errors.conflict('STATE_CONFLICT', 'Участник больше не может говорить');
    if (approved)
      await tx.sessionMember.update({
        where: { sessionId_userId: { sessionId, userId: request.userId } },
        data: { voiceRole: SessionVoiceRole.SPEAKER },
      });
    const row = await tx.speakerRequest.update({
      where: { id: requestId },
      data: {
        status: wanted,
        reviewedAt: timestampAfter(request.requestedAt),
        reviewedByUserId: BigInt(auth.userId),
        reason: why,
      },
    });
    const member = await tx.sessionMember.findUnique({
      where: { sessionId_userId: { sessionId, userId: request.userId } },
    });
    await enqueue(tx, {
      sessionId,
      topic: 'prayer.media.access_changed',
      key: `session:${sessionId}:user:${request.userId}:access:${member.mediaAccessVersion}`,
      payload: {
        sessionId: String(sessionId),
        userId: String(request.userId),
        accessVersion: String(member.mediaAccessVersion),
        voiceRole: status(member.voiceRole),
        status: status(member.status),
      },
    });
    await realtime(tx, session, 'speaker-request.updated', { requestId: String(requestId), status: status(wanted) });
    return row;
  });
}
module.exports = { moderateMessage, updateChatSettings, changeMember, speakerQueue, decideSpeaker };
