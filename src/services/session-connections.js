const { SessionStatus, SessionMemberStatus, SessionMemberRole, MediaRoomStatus } = require('@prisma/client');
const settings = require('../config/settings');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const presenters = require('../api/presenters');
const { media } = require('../integrations/media');
const { enqueue, realtime } = require('./outbox');
const { hostIsPresent } = require('./presence-service');
const { asId, now, lockSession } = require('./session-rules');

const activeConnection = () => ({
  disconnectedAt: null,
  lastSeenAt: { gte: new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000) },
  member: { status: SessionMemberStatus.ACTIVE, session: { status: SessionStatus.LIVE, deletedAt: null } },
});

async function createConnection(sessionIdValue, auth) {
  const id = asId(sessionIdValue, 'sessionId');
  const connection = await withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    if (session.status !== SessionStatus.LIVE) throw errors.conflict('STATE_CONFLICT', 'Эфир не запущен');
    const member = session.members.find((m) => String(m.userId) === auth.userId);
    if (!member || member.status !== SessionMemberStatus.ACTIVE)
      throw errors.forbidden(member?.status === SessionMemberStatus.BANNED ? 'MEMBER_BANNED' : 'ACCESS_DENIED');
    if (member.role !== SessionMemberRole.HOST && !(await hostIsPresent(id, tx))) {
      throw errors.conflict('HOST_NOT_PRESENT', 'Ведущий ещё не вошёл в трансляцию');
    }
    const created = await tx.sessionConnection.create({ data: { sessionId: id, userId: BigInt(auth.userId) } });
    await realtime(tx, session, 'presence.changed', { userId: auth.userId });
    return created;
  });
  return {
    connectionId: connection.id,
    heartbeatIntervalSeconds: settings.runtime.heartbeatIntervalSeconds,
    presenceTtlSeconds: settings.runtime.presenceTtlSeconds,
  };
}

async function heartbeat(sessionIdValue, connectionIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  const connectionId = v.uuid(connectionIdValue, 'connectionId');
  const connection = await prisma.sessionConnection.findUnique({
    where: { id: connectionId },
    include: { member: true },
  });
  if (!connection || connection.sessionId !== sessionId || String(connection.userId) !== auth.userId)
    throw errors.notFound();
  if (connection.disconnectedAt) throw errors.conflict('STATE_CONFLICT', 'Соединение закрыто');
  if (connection.member.status !== SessionMemberStatus.ACTIVE)
    throw errors.forbidden(connection.member.status === SessionMemberStatus.BANNED ? 'MEMBER_BANNED' : 'ACCESS_DENIED');
  const updated = await prisma.sessionConnection.updateMany({
    where: { id: connectionId, ...activeConnection() },
    data: { lastSeenAt: now() },
  });
  if (!updated.count) throw errors.conflict('STATE_CONFLICT', 'Соединение закрыто');
  return {
    connectionId,
    status: 'active',
    voiceRole: presenters.lower(connection.member.voiceRole),
    mediaAccessVersion: String(connection.member.mediaAccessVersion),
  };
}

async function closeConnection(sessionIdValue, connectionIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  const connectionId = v.uuid(connectionIdValue, 'connectionId');
  const connection = await prisma.sessionConnection.findUnique({ where: { id: connectionId } });
  if (!connection || connection.sessionId !== sessionId || String(connection.userId) !== auth.userId)
    throw errors.notFound();
  if (!connection.disconnectedAt)
    await prisma.$transaction(async (tx) => {
      await tx.sessionConnection.update({
        where: { id: connectionId },
        data: { disconnectedAt: now(), disconnectReason: 'client_closed' },
      });
      if (media.capabilities.revokeConnection) {
        await enqueue(tx, {
          sessionId,
          topic: 'prayer.media.connection_revoked',
          key: `connection:${connectionId}:closed`,
          payload: { sessionId: String(sessionId), connectionId },
        });
      }
      const session = await tx.prayerSession.findUnique({ where: { id: sessionId } });
      await realtime(tx, session, 'presence.changed', { userId: auth.userId });
    });
}

async function mediaToken(sessionIdValue, connectionIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  const connectionId = v.uuid(connectionIdValue, 'connectionId');
  const connection = await prisma.sessionConnection.findFirst({
    where: { id: connectionId, sessionId, userId: BigInt(auth.userId), ...activeConnection() },
    select: { member: { select: { voiceRole: true, session: { select: { integration: true } } } } },
  });
  if (!connection) throw errors.notFound();
  const integration = connection.member.session.integration;
  if (!integration?.mediaCredentials || integration.status !== MediaRoomStatus.READY) {
    throw errors.conflict('MEDIA_ROOM_NOT_READY', 'Медиакомната ещё не готова');
  }
  return media.issueJoinCredentials(integration.mediaCredentials, presenters.lower(connection.member.voiceRole));
}
module.exports = { createConnection, heartbeat, closeConnection, mediaToken };
