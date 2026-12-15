const { SessionMemberRole } = require('@prisma/client');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { nameValidator } = require('../integrations/name-validator');
const { validatePrayerNameShape } = require('../utils/prayer-name');
const { moderateUserText } = require('../utils/user-text');
const { realtime } = require('./outbox');
const { runIdempotent } = require('./idempotency');
const { asId, sessionInclude, assertReason } = require('./session-rules');

async function createMessage(sessionIdValue, body, auth) {
  v.exact(body, ['text', 'names', 'clientMessageId']);
  const sessionId = asId(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({
    where: { id: sessionId },
    select: {
      status: true,
      deletedAt: true,
      chatEnabled: true,
      chatSlowModeSeconds: true,
      members: {
        where: { userId: BigInt(auth.userId) },
        select: { userId: true, status: true, role: true },
        take: 1,
      },
    },
  });
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  policy.assertMessageAuthor(session, auth);
  const member = session.members[0];
  const mayWriteAnnouncements = [SessionMemberRole.HOST, SessionMemberRole.MODERATOR].includes(member.role);
  let text;
  if (mayWriteAnnouncements) {
    if (body.names !== undefined) {
      throw errors.badRequest('VALIDATION_FAILED', 'Ведущий отправляет обычное сообщение');
    }
    text = moderateUserText(v.string(body.text, 'text', { min: 1, max: 500 }), 'text');
  } else {
    if (!session.chatEnabled) {
      throw errors.conflict('CHAT_DISABLED', 'Ведущий временно закрыл приём имён');
    }
    const rawNames = body.names === undefined ? [body.text] : body.names;
    if (!Array.isArray(rawNames) || rawNames.length < 1 || rawNames.length > 10) {
      throw errors.badRequest('VALIDATION_FAILED', 'За один раз можно передать от 1 до 10 имён');
    }
    const locallyValidated = rawNames.map((name, index) =>
      validatePrayerNameShape(v.string(name, `names[${index}]`, { min: 1, max: 120 })),
    );
    const uniqueNames = new Set(locallyValidated.map((name) => name.toLocaleLowerCase('ru-RU')));
    if (uniqueNames.size !== locallyValidated.length) {
      throw errors.badRequest('VALIDATION_FAILED', 'Одно и то же имя нельзя передавать дважды');
    }
    const validatedNames = [];
    for (const name of locallyValidated) validatedNames.push(await nameValidator.validate(name));
    text = validatedNames.join(', ');
  }
  const clientMessageId = v.uuid(body.clientMessageId, 'clientMessageId');
  const unique = { sessionId_userId_clientMessageId: { sessionId, userId: BigInt(auth.userId), clientMessageId } };
  const existing = await prisma.sessionMessage.findUnique({ where: unique });
  if (existing) {
    if (existing.body !== text) throw errors.conflict('IDEMPOTENCY_CONFLICT', 'clientMessageId уже использован');
    return { status: 200, data: presenters.message(existing) };
  }
  try {
    const row = await withActor(auth.userId, async (tx) => {
      await tx.$queryRaw`SELECT user_id FROM prayer.session_members
          WHERE session_id = ${sessionId} AND user_id = ${BigInt(auth.userId)} FOR UPDATE`;
      const repeated = await tx.sessionMessage.findUnique({ where: unique });
      if (repeated) {
        if (repeated.body !== text) throw errors.conflict('IDEMPOTENCY_CONFLICT', 'clientMessageId уже использован');
        return repeated;
      }
      if (!mayWriteAnnouncements) {
        const submissionCount = await tx.sessionMessage.count({ where: { sessionId, userId: BigInt(auth.userId) } });
        if (submissionCount >= 2) {
          throw errors.conflict(
            'PRAYER_NAME_SUBMISSION_LIMIT',
            'Имена можно передать не более двух раз за одну трансляцию',
          );
        }
        if (session.chatSlowModeSeconds > 0) {
          const previous = await tx.sessionMessage.findFirst({
            where: { sessionId, userId: BigInt(auth.userId) },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
          });
          const retryAt = previous ? previous.createdAt.getTime() + session.chatSlowModeSeconds * 1000 : 0;
          if (retryAt > Date.now()) {
            throw errors.tooMany(
              'CHAT_SLOW_MODE',
              `Следующий список можно отправить через ${Math.ceil((retryAt - Date.now()) / 1000)} сек.`,
            );
          }
        }
      }
      const created = await tx.sessionMessage.create({
        data: { sessionId, userId: BigInt(auth.userId), clientMessageId, body: text },
      });
      const session = await tx.prayerSession.findUnique({ where: { id: sessionId } });
      await realtime(tx, session, 'message.created', { messageId: String(created.id) });
      return created;
    });
    return { status: 201, data: presenters.message(row) };
  } catch (error) {
    if (error.code === 'P2002') {
      const row = await prisma.sessionMessage.findUnique({ where: unique });
      if (row?.body === text) return { status: 200, data: presenters.message(row) };
    }
    throw error;
  }
}

async function createReport(sessionIdValue, body, auth, key) {
  v.exact(body, ['reason', 'targetUserId', 'targetMessageId']);
  const sessionId = asId(sessionIdValue, 'sessionId');
  const reason = assertReason(body);
  if (body.targetUserId && body.targetMessageId)
    throw errors.badRequest('VALIDATION_FAILED', 'Допустима только одна цель жалобы');
  const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
  if (!session) throw errors.notFound();
  policy.assertRead(session, auth);
  const targetUserId = body.targetUserId ? asId(body.targetUserId, 'targetUserId') : null;
  const targetMessageId = body.targetMessageId ? asId(body.targetMessageId, 'targetMessageId') : null;
  if (targetUserId && !session.members.some((m) => m.userId === targetUserId)) throw errors.notFound();
  if (targetMessageId && !(await prisma.sessionMessage.findFirst({ where: { id: targetMessageId, sessionId } })))
    throw errors.notFound();
  return runIdempotent(
    { userId: auth.userId, operation: `report.create:${sessionId}`, key, input: body },
    async (tx) => {
      const row = await tx.report.create({
        data: { sessionId, reportedByUserId: BigInt(auth.userId), targetUserId, targetMessageId, reason },
      });
      return {
        status: 201,
        resourceType: 'report',
        resourceId: row.id,
        data: { id: String(row.id), sessionId: String(row.sessionId), status: 'open', createdAt: row.createdAt },
      };
    },
  );
}
module.exports = { createMessage, createReport };
