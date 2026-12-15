const { timestampAfter } = require('../utils/timestamp');
const {
  SessionVisibility,
  SessionStatus,
  SessionMemberStatus,
  SessionMemberRole,
  SessionVoiceRole,
  SpeakerRequestStatus,
} = require('@prisma/client');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { enqueue, realtime } = require('./outbox');
const { asId, now, sessionInclude, lockSession } = require('./session-rules');

async function setInterest(sessionIdValue, auth, interested) {
  const id = asId(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  policy.assertSummary(session, auth);
  if ([SessionStatus.FINISHED, SessionStatus.CANCELLED].includes(session.status))
    throw errors.conflict('STATE_CONFLICT', 'Сессия завершена');
  if (interested)
    await prisma.sessionLike.upsert({
      where: { sessionId_userId: { sessionId: id, userId: BigInt(auth.userId) } },
      create: { sessionId: id, userId: BigInt(auth.userId) },
      update: {},
    });
  else await prisma.sessionLike.deleteMany({ where: { sessionId: id, userId: BigInt(auth.userId) } });
  const count = await prisma.sessionLike.count({ where: { sessionId: id } });
  return { interestCount: count, interested };
}

async function join(sessionIdValue, auth) {
  const id = asId(sessionIdValue, 'sessionId');
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    policy.assertSummary(session, auth);
    if (![SessionStatus.SCHEDULED, SessionStatus.LIVE].includes(session.status))
      throw errors.conflict('STATE_CONFLICT', 'Вступление сейчас закрыто');
    const current = session.members.find((m) => String(m.userId) === auth.userId);
    if (current?.status === SessionMemberStatus.BANNED)
      throw errors.forbidden('MEMBER_BANNED', 'Участник заблокирован');
    if (!current && session.visibility !== SessionVisibility.PUBLIC) throw errors.forbidden();
    const member = await tx.sessionMember.upsert({
      where: { sessionId_userId: { sessionId: id, userId: BigInt(auth.userId) } },
      create: { sessionId: id, userId: BigInt(auth.userId), status: SessionMemberStatus.ACTIVE, joinedAt: now() },
      update: { status: SessionMemberStatus.ACTIVE, joinedAt: current?.joinedAt ?? now(), leftAt: null },
    });
    await realtime(tx, session, 'member.updated', { userId: auth.userId, status: 'active' });
    return presenters.member(member);
  });
}

async function leave(sessionIdValue, auth) {
  const id = asId(sessionIdValue, 'sessionId');
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    const member = session.members.find((m) => String(m.userId) === auth.userId);
    if (!member) throw errors.forbidden();
    if (member.status === SessionMemberStatus.BANNED) throw errors.forbidden('MEMBER_BANNED', 'Участник заблокирован');
    if (member.role === SessionMemberRole.HOST)
      throw errors.conflict('STATE_CONFLICT', 'Владелец завершает эфир или закрывает устройство');
    if (member.status === SessionMemberStatus.LEFT) return;
    await tx.sessionMember.update({
      where: { sessionId_userId: { sessionId: id, userId: BigInt(auth.userId) } },
      data: { status: SessionMemberStatus.LEFT, leftAt: now() },
    });
    await tx.sessionConnection.updateMany({
      where: { sessionId: id, userId: BigInt(auth.userId), disconnectedAt: null },
      data: { disconnectedAt: now(), disconnectReason: 'left' },
    });
    await enqueue(tx, {
      sessionId: id,
      topic: 'prayer.media.access_changed',
      key: `session:${id}:user:${auth.userId}:left:${Date.now()}`,
      payload: { sessionId: String(id), userId: auth.userId },
    });
    await realtime(tx, session, 'access.revoked', { userId: auth.userId });
  });
}

async function createSpeakerRequest(sessionIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  const userId = BigInt(auth.userId);
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, sessionId);
    const current = await tx.speakerRequest.findFirst({
      where: { sessionId, userId, status: SpeakerRequestStatus.PENDING },
    });
    if (current) return { status: 200, data: current };
    const member = session.members.find((row) => row.userId === userId);
    if (
      session.status !== SessionStatus.LIVE ||
      session.deletedAt ||
      member?.status !== SessionMemberStatus.ACTIVE ||
      member.voiceRole !== SessionVoiceRole.LISTENER
    )
      throw errors.conflict('STATE_CONFLICT', 'Поднять руку может активный слушатель');
    return { status: 201, data: await tx.speakerRequest.create({ data: { sessionId, userId } }) };
  });
}

async function mySpeakerRequests(sessionIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  return prisma.speakerRequest.findMany({
    where: { sessionId, userId: BigInt(auth.userId) },
    orderBy: { id: 'desc' },
  });
}

async function cancelSpeakerRequest(sessionIdValue, requestIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  const requestId = asId(requestIdValue, 'requestId');
  return withActor(auth.userId, async (tx) => {
    await lockSession(tx, sessionId);
    const row = await tx.speakerRequest.findUnique({ where: { id: requestId } });
    if (!row || row.sessionId !== sessionId || String(row.userId) !== auth.userId) throw errors.notFound();
    if (row.status === SpeakerRequestStatus.CANCELLED) return row;
    if (row.status !== SpeakerRequestStatus.PENDING) throw errors.conflict('STATE_CONFLICT', 'Заявка уже рассмотрена');
    return tx.speakerRequest.update({
      where: { id: requestId, status: SpeakerRequestStatus.PENDING },
      data: { status: SpeakerRequestStatus.CANCELLED, reviewedAt: timestampAfter(row.requestedAt) },
    });
  });
}
module.exports = { setInterest, join, leave, createSpeakerRequest, mySpeakerRequests, cancelSpeakerRequest };
