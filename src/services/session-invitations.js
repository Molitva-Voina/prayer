const { SessionMemberStatus } = require('@prisma/client');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { randomToken, sha256 } = require('../utils/crypto');
const { encryptInvitationToken, decryptInvitationToken } = require('../utils/invitation-token');
const policy = require('../policies/session-policy');
const { runIdempotent } = require('./idempotency');
const { asId, now, sessionInclude, lockSession } = require('./session-rules');

function presentInvitation(row, { revealLegacyToken = false, token } = {}) {
  const revealed =
    token ??
    (revealLegacyToken && row.legacyPermanent && row.tokenCiphertext
      ? decryptInvitationToken(row.tokenCiphertext)
      : undefined);
  return {
    id: String(row.id),
    expiresAt: row.expiresAt,
    maxUses: row.maxUses,
    useCount: row.useCount,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    legacyPermanent: row.legacyPermanent,
    ...(revealed ? { token: revealed } : {}),
  };
}

function presentInitialInvitation(row, token = decryptInvitationToken(row.tokenCiphertext)) {
  return {
    id: String(row.id),
    token,
    expiresAt: row.expiresAt,
    maxUses: row.maxUses,
    useCount: row.useCount,
  };
}

async function loadReplayInvitation(tx, sessionId, invitationId) {
  const invitation = await tx.sessionInvitation.findUnique({ where: { id: BigInt(invitationId) } });
  if (!invitation || invitation.sessionId !== sessionId || !invitation.tokenCiphertext) {
    throw errors.conflict('STATE_CONFLICT', 'Приглашение больше недоступно');
  }
  return invitation;
}

async function listInvitations(sessionIdValue, auth) {
  const id = asId(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  policy.assertHost(session, auth);
  return (await prisma.sessionInvitation.findMany({ where: { sessionId: id }, orderBy: { id: 'desc' } })).map((row) =>
    presentInvitation(row, { revealLegacyToken: true }),
  );
}

async function createInvitation(sessionIdValue, body, auth, key) {
  v.exact(body, ['expiresAt', 'maxUses']);
  const id = asId(sessionIdValue, 'sessionId');
  const expiresAt = v.date(body.expiresAt, 'expiresAt');
  if (expiresAt <= now()) throw errors.badRequest('VALIDATION_FAILED', 'Срок должен быть в будущем');
  const maxUses = body.maxUses == null ? null : v.integer(body.maxUses, 'maxUses', { min: 1, max: 100000 });
  const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  policy.assertHost(session, auth);
  return runIdempotent(
    {
      userId: auth.userId,
      operation: `invitation.create:${id}`,
      key,
      input: body,
      persistData: (data) => ({
        id: data.id,
      }),
      replayResolver: async (command, tx) => {
        const invitation = await loadReplayInvitation(tx, id, command.result.id);
        return presentInvitation(invitation, { token: decryptInvitationToken(invitation.tokenCiphertext) });
      },
    },
    async (tx) => {
      const token = randomToken();
      const tokenHash = sha256(token);
      const invitation = await tx.sessionInvitation.create({
        data: {
          sessionId: id,
          createdByUserId: BigInt(auth.userId),
          tokenHash,
          tokenCiphertext: encryptInvitationToken(token),
          expiresAt,
          maxUses,
        },
      });
      return {
        status: 201,
        resourceType: 'invitation',
        resourceId: invitation.id,
        data: presentInvitation(invitation, { token }),
      };
    },
  );
}

async function revokeInvitation(sessionIdValue, invitationIdValue, auth) {
  const id = asId(sessionIdValue, 'sessionId');
  const invitationId = asId(invitationIdValue, 'invitationId');
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    policy.assertHost(session, auth);
    const invitation = await tx.sessionInvitation.findUnique({ where: { id: invitationId } });
    if (!invitation || invitation.sessionId !== id) throw errors.notFound();
    if (!invitation.revokedAt)
      await tx.sessionInvitation.update({
        where: { id: invitationId },
        data: { revokedAt: now(), revokedByUserId: BigInt(auth.userId) },
      });
  });
}

async function redeem(body, auth) {
  v.exact(body, ['token']);
  const token = v.string(body.token, 'token', { min: 20, max: 200 });
  const tokenHash = sha256(token);
  return withActor(auth.userId, async (tx) => {
    const found = await tx.sessionInvitation.findUnique({ where: { tokenHash } });
    if (!found) throw errors.notFound('INVITATION_INVALID', 'Приглашение недействительно');
    const session = await lockSession(tx, found.sessionId);
    await tx.$queryRaw`SELECT id FROM prayer.session_invitations WHERE id = ${found.id} FOR UPDATE`;
    const invitation = await tx.sessionInvitation.findUnique({ where: { id: found.id } });
    if (invitation.revokedAt || invitation.expiresAt <= now())
      throw errors.notFound('INVITATION_INVALID', 'Приглашение недействительно');
    const member = await tx.sessionMember.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId: BigInt(auth.userId) } },
    });
    if (member?.status === SessionMemberStatus.BANNED) throw errors.forbidden('MEMBER_BANNED', 'Участник заблокирован');
    if (member?.status === SessionMemberStatus.ACTIVE) return { sessionId: String(session.id) };
    if (invitation.maxUses !== null && invitation.useCount >= invitation.maxUses)
      throw errors.conflict('INVITATION_EXHAUSTED', 'Лимит приглашения исчерпан');
    await tx.sessionMember.upsert({
      where: { sessionId_userId: { sessionId: session.id, userId: BigInt(auth.userId) } },
      create: {
        sessionId: session.id,
        userId: BigInt(auth.userId),
        invitedByUserId: invitation.createdByUserId,
        joinedAt: now(),
      },
      update: { status: SessionMemberStatus.ACTIVE, leftAt: null, joinedAt: member?.joinedAt ?? now() },
    });
    await tx.sessionInvitation.update({ where: { id: invitation.id }, data: { useCount: { increment: 1 } } });
    return { sessionId: String(session.id) };
  });
}
module.exports = {
  loadReplayInvitation,
  listInvitations,
  createInvitation,
  revokeInvitation,
  redeem,
  presentInitialInvitation,
};
