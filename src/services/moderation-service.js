const {
  ApprovalStatus,
  SessionStatus,
  SessionUrgency,
  SessionMemberStatus,
  SessionMemberRole,
  SessionVoiceRole,
  SpeakerRequestStatus,
  MessageStatus,
  ReportStatus,
  MediaJobKind,
  MediaJobStatus,
  DeliveryStatus,
  MediaRoomStatus,
} = require('@prisma/client');
const settings = require('../config/settings');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { limit, decodeCursor, encodeCursor } = require('../utils/cursor');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { enqueue, realtime } = require('./outbox');
const { lockSession, assertRevision, assertRequest, enumMap, LEGACY_SESSION_DURATION_MS } = require('./prayer-service');
const { runIdempotent } = require('./idempotency');
const { identity } = require('../integrations/identity');
const { community } = require('../integrations/community');
const { closeGuestConnections } = require('./guest-service');

const now = () => new Date();
const include = { approval: true, integration: true, members: true, _count: { select: { likes: true } } };
const id = (value, path) => v.id(value, path);
const reason = (body) => v.reason(body.reason);
const status = (value) => (typeof value === 'string' ? value.toLowerCase() : value);

function approvalStartsNow(session, currentTime = now()) {
  return (
    session.status === SessionStatus.SCHEDULED && session.plannedAt <= currentTime && currentTime < session.plannedEndAt
  );
}

function approvedSessionWindow(session, currentTime = now()) {
  if (session.urgency !== SessionUrgency.SOS || !session.approvalRequired) return session;
  return {
    ...session,
    plannedAt: currentTime,
    plannedEndAt: new Date(currentTime.getTime() + LEGACY_SESSION_DURATION_MS),
  };
}

async function canReviewSession(session, auth) {
  if (
    policy.hasPermission(auth, 'prayer.requests.manage') ||
    policy.hasPermission(auth, 'prayer.sessions.manage')
  ) return true;
  const trustedReligiousReviewer = Boolean(auth?.verified && ['church', 'clergy'].includes(auth.accountType));
  if (!policy.hasPermission(auth, 'prayer.requests.review') && !trustedReligiousReviewer) return false;
  if (!session.communityId) return true;
  return community.canReviewPrayer(String(session.communityId), auth);
}

async function prepareApprovedSession(tx, session, currentTime = now()) {
  const approvedWindow = approvedSessionWindow(session, currentTime);
  if (approvedWindow === session) return session;
  const updated = await tx.prayerSession.update({
    where: { id: session.id },
    data: { plannedAt: approvedWindow.plannedAt, plannedEndAt: approvedWindow.plannedEndAt },
    include,
  });
  if (updated.approval?.status !== ApprovalStatus.NOT_REQUESTED) return updated;
  const approval = await tx.sessionApproval.update({
    where: { sessionId: session.id },
    data: {
      status: ApprovalStatus.PENDING,
      requestedByUserId: session.approval.requestedByUserId ?? session.createdByUserId,
      assignedToUserId: session.approval.assignedToUserId,
    },
  });
  return { ...updated, approval };
}

async function queueMediaAfterApproval(tx, session, requestNumber, currentTime = now()) {
  if (session.urgency === SessionUrgency.SOS) return false;
  if (!approvalStartsNow(session, currentTime)) return false;
  if (
    ['CREATING', 'READY'].includes(session.integration?.status) &&
    session.integration.mediaRoomExternalId &&
    session.integration.mediaCredentials
  ) {
    await enqueue(tx, {
      sessionId: session.id,
      topic: 'prayer.media.reconcile',
      key: `session:${session.id}:approval:${requestNumber}:activate-prepared`,
      payload: { sessionId: String(session.id), reason: 'approval_granted' },
    });
    return true;
  }
  await tx.sessionIntegration.upsert({
    where: { sessionId: session.id },
    create: {
      sessionId: session.id,
      provider: settings.integrations.mediaProvider,
      status: MediaRoomStatus.CREATING,
    },
    update: { status: MediaRoomStatus.CREATING, lastError: null },
  });
  await enqueue(tx, {
    sessionId: session.id,
    topic: 'prayer.media.prepare',
    key: `session:${session.id}:approval:${requestNumber}:prepare`,
    payload: {
      sessionId: String(session.id),
      contentRevision: session.contentRevision,
      plannedAt: session.plannedAt,
      plannedEndAt: session.plannedEndAt,
    },
  });
  return true;
}

function page(rows, take, fn) {
  const more = rows.length > take;
  const kept = rows.slice(0, take);
  return { data: kept.map(fn), nextCursor: more ? encodeCursor({ id: String(kept.at(-1).id) }) : null };
}

class ModerationService {
  async approvalQueue(query, auth) {
    const trustedReligiousReviewer = Boolean(auth?.verified && ['church', 'clergy'].includes(auth.accountType));
    if (
      !trustedReligiousReviewer &&
      !policy.hasPermission(auth, 'prayer.requests.review') &&
      !policy.hasPermission(auth, 'prayer.requests.manage')
    )
      throw errors.forbidden();
    const take = limit(query.limit);
    const scope = query.scope === undefined
      ? null
      : v.enumeration(query.scope, ['community', 'global'], 'scope');
    const cursor = decodeCursor(query.cursor);
    const where = {};
    if (query.status) where.status = enumMap(query.status, ApprovalStatus, 'status');
    else where.status = ApprovalStatus.PENDING;
    if (query.assignedTo === 'me') where.assignedToUserId = BigInt(auth.userId);
    else if (query.assignedTo === 'unassigned') where.assignedToUserId = null;
    else if (query.assignedTo) where.assignedToUserId = id(query.assignedTo, 'assignedTo');
    if (cursor) where.sessionId = { lt: id(cursor.id, 'cursor') };
    if (query.urgency)
      where.session = { urgency: enumMap(query.urgency, require('@prisma/client').SessionUrgency, 'urgency') };
    if (scope === 'community') where.session = { ...(where.session || {}), communityId: { not: null } };
    if (scope === 'global') where.session = { ...(where.session || {}), communityId: null };
    const rows = await prisma.sessionApproval.findMany({
      where,
      include: { session: true },
      orderBy: [{ session: { urgency: 'desc' } }, { requestedAt: 'asc' }, { sessionId: 'asc' }],
      take: Math.max(take * 5, take + 1),
    });
    const scoped = [];
    for (const row of rows) {
      if (await canReviewSession(row.session, auth)) scoped.push(row);
      if (scoped.length > take) break;
    }
    return page(scoped, take, (row) => ({ ...presenters.approval(row), session: presenters.sessionCard(row.session) }));
  }

  async reviewSession(sessionIdValue, auth) {
    const sessionId = id(sessionIdValue, 'sessionId');
    const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include });
    if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    if (!(await canReviewSession(session, auth))) throw errors.forbidden();
    return presenters.sessionDetail(session, auth);
  }

  async assign(sessionIdValue, body, auth) {
    if (!policy.hasPermission(auth, 'prayer.requests.manage')) throw errors.forbidden();
    v.exact(body, ['assignedToUserId', 'expectedRevision', 'expectedRequestNumber']);
    const sessionId = id(sessionIdValue, 'sessionId');
    const assignee = id(body.assignedToUserId, 'assignedToUserId');
    await identity.assertReviewer(assignee);
    return withActor(auth.userId, async (tx) => {
      const session = await lockSession(tx, sessionId);
      assertRevision(session, body.expectedRevision);
      assertRequest(session.approval, body.expectedRequestNumber);
      if (session.status !== SessionStatus.SCHEDULED || session.deletedAt)
        throw errors.conflict('STATE_CONFLICT', 'Заявка больше недоступна');
      if (session.approval.status !== ApprovalStatus.PENDING)
        throw errors.conflict('STATE_CONFLICT', 'Заявка не ожидает решения');
      const row = await tx.sessionApproval.update({ where: { sessionId }, data: { assignedToUserId: assignee } });
      await realtime(tx, session, 'approval.updated');
      return presenters.approval(row);
    });
  }

  async decide(sessionIdValue, body, auth, decision) {
    const allowed =
      decision === 'APPROVED'
        ? ['expectedRevision', 'expectedRequestNumber']
        : ['expectedRevision', 'expectedRequestNumber', 'reason'];
    v.exact(body, allowed);
    const sessionId = id(sessionIdValue, 'sessionId');
    const why = decision === 'APPROVED' ? null : v.reason(body.reason);
    if (decision !== 'REVOKED') {
      const candidate = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include });
      if (!candidate) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
      if (!(await canReviewSession(candidate, auth))) throw errors.forbidden();
    }
    return withActor(auth.userId, async (tx) => {
      const session = await lockSession(tx, sessionId);
      assertRevision(session, body.expectedRevision);
      assertRequest(session.approval, body.expectedRequestNumber);
      if (decision === 'REVOKED') {
        if (!policy.hasPermission(auth, 'prayer.approvals.revoke')) throw errors.forbidden();
      }
      if (decision === 'APPROVED' && String(session.createdByUserId) === auth.userId)
        throw errors.forbidden('ACCESS_DENIED', 'Самоодобрение запрещено');
      if (
        session.deletedAt ||
        (decision === 'REVOKED'
          ? ![SessionStatus.SCHEDULED, SessionStatus.LIVE].includes(session.status)
          : session.status !== SessionStatus.SCHEDULED)
      )
        throw errors.conflict('STATE_CONFLICT', 'Заявка больше недоступна');
      const target = ApprovalStatus[decision];
      const expectedCurrent = decision === 'REVOKED' ? ApprovalStatus.APPROVED : ApprovalStatus.PENDING;
      if (session.approval.status === target) return presenters.approval(session.approval);
      if (session.approval.status !== expectedCurrent) throw errors.conflict('STATE_CONFLICT', 'Решение уже изменено');
      let decidedSession = decision === 'APPROVED' ? await prepareApprovedSession(tx, session) : session;
      if (decision === 'REVOKED' && session.status === SessionStatus.LIVE) {
        await tx.sessionConnection.updateMany({
          where: { sessionId, disconnectedAt: null },
          data: { disconnectedAt: now(), disconnectReason: 'approval_revoked' },
        });
        await closeGuestConnections(tx, sessionId, 'approval_revoked');
        await tx.prayerSession.update({
          where: { id: sessionId },
          data: { status: SessionStatus.FINISHED, endedAt: now() },
        });
        await tx.sessionIntegration.updateMany({ where: { sessionId }, data: { status: MediaRoomStatus.CLOSING } });
        await enqueue(tx, {
          sessionId,
          topic: 'prayer.media.close',
          key: `session:${sessionId}:approval-revoked:${session.approval.requestNumber}`,
          payload: { sessionId: String(sessionId), reason: why },
        });
        await realtime(tx, session, 'session.finished');
      } else if (decision === 'REVOKED' && session.status === SessionStatus.SCHEDULED) {
        await tx.prayerSession.update({ where: { id: sessionId }, data: { status: SessionStatus.DRAFT } });
      }
      const row = await tx.sessionApproval.update({
        where: { sessionId },
        data: { status: target, reviewedAt: now(), reviewedByUserId: BigInt(auth.userId), reason: why },
      });
      await enqueue(tx, {
        sessionId,
        recipientUserId: session.createdByUserId,
        topic: 'prayer.notification.approval_decided',
        key: `session:${sessionId}:request:${row.requestNumber}:decision:${decision.toLowerCase()}`,
        payload: {
          sessionId: String(sessionId),
          contentRevision: decidedSession.contentRevision,
          requestNumber: row.requestNumber,
          decision: decision.toLowerCase(),
          reason: why,
        },
      });
      if (decision === 'APPROVED') {
        decidedSession = { ...decidedSession, approval: row };
        await queueMediaAfterApproval(tx, decidedSession, row.requestNumber);
      }
      await realtime(tx, decidedSession, 'approval.updated');
      return presenters.approval(row);
    });
  }

  async moderateMessage(sessionIdValue, messageIdValue, body, auth) {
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

  async updateChatSettings(sessionIdValue, body, auth) {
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

  async changeMember(sessionIdValue, userIdValue, body, auth, action) {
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
        await tx.speakerRequest.updateMany({
          where: { sessionId, userId, status: SpeakerRequestStatus.PENDING },
          data: {
            status: SpeakerRequestStatus.REJECTED,
            reviewedAt: now(),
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
        await tx.speakerRequest.updateMany({
          where: { sessionId, userId, status: SpeakerRequestStatus.PENDING },
          data: { status: SpeakerRequestStatus.APPROVED, reviewedAt: now(), reviewedByUserId: BigInt(auth.userId) },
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

  async speakerQueue(sessionIdValue, query, auth) {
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

  async decideSpeaker(sessionIdValue, requestIdValue, body, auth, approved) {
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
        data: { status: wanted, reviewedAt: now(), reviewedByUserId: BigInt(auth.userId), reason: why },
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

  async reports(query, auth) {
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
    return page(rows, take, (row) => this.reportDto(row));
  }
  reportDto(row) {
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
  async report(reportIdValue, auth) {
    if (!policy.hasPermission(auth, 'prayer.moderation.manage')) throw errors.forbidden();
    const reportId = id(reportIdValue, 'reportId');
    const row = await prisma.report.findUnique({ where: { id: reportId }, include: { targetMessage: true } });
    if (!row) throw errors.notFound();
    return {
      ...this.reportDto(row),
      targetMessage: row.targetMessage ? presenters.message(row.targetMessage, true) : null,
    };
  }
  async assignReport(reportIdValue, body, auth) {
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
    return this.reportDto(row);
  }
  async decideReport(reportIdValue, body, auth, dismissed) {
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
          return this.reportDto(current);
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
        await tx.speakerRequest.updateMany({
          where: { sessionId: current.sessionId, userId: current.targetUserId, status: SpeakerRequestStatus.PENDING },
          data: {
            status: SpeakerRequestStatus.REJECTED,
            reviewedAt: now(),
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
      return this.reportDto(row);
    });
  }

  async adminSessions(query, auth) {
    if (!policy.hasPermission(auth, 'prayer.sessions.manage')) throw errors.forbidden();
    const take = limit(query.limit);
    const cursor = decodeCursor(query.cursor);
    const where = {};
    if (query.status) where.status = enumMap(query.status, SessionStatus, 'status');
    if (query.visibility)
      where.visibility = enumMap(query.visibility, require('@prisma/client').SessionVisibility, 'visibility');
    if (query.authorUserId) where.createdByUserId = id(query.authorUserId, 'authorUserId');
    if (query.deleted === 'true') where.deletedAt = { not: null };
    if (query.deleted === 'false') where.deletedAt = null;
    if (query.q) {
      const q = v.string(query.q, 'q', { min: 1, max: 150 });
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ];
    }
    if (query.from || query.to)
      where.createdAt = {
        ...(query.from ? { gte: v.date(query.from, 'from') } : {}),
        ...(query.to ? { lte: v.date(query.to, 'to') } : {}),
      };
    if (query.approvalStatus)
      where.approval = { status: enumMap(query.approvalStatus, ApprovalStatus, 'approvalStatus') };
    if (cursor) where.id = { lt: id(cursor.id, 'cursor') };
    const rows = await prisma.prayerSession.findMany({ where, include, orderBy: { id: 'desc' }, take: take + 1 });
    return page(rows, take, (row) => ({
      ...presenters.sessionDetail(row, auth),
      deletedAt: row.deletedAt,
      deletedByUserId: row.deletedByUserId ? String(row.deletedByUserId) : null,
      deletionReason: row.deletionReason,
    }));
  }
  async audit(sessionIdValue, query, auth) {
    if (!policy.hasPermission(auth, 'prayer.audit.read')) throw errors.forbidden();
    const sessionId = id(sessionIdValue, 'sessionId');
    const take = limit(query.limit);
    const cursor = decodeCursor(query.cursor);
    const rows = await prisma.moderationEvent.findMany({
      where: { sessionId, ...(cursor ? { id: { lt: id(cursor.id, 'cursor') } } : {}) },
      orderBy: { id: 'desc' },
      take: take + 1,
    });
    return page(rows, take, (row) => presenters.safe(row));
  }
  async mediaJobs(query, auth) {
    if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
    const take = limit(query.limit);
    const where = {};
    if (query.status) where.status = enumMap(query.status, MediaJobStatus, 'status');
    if (query.sessionId) where.sessionId = id(query.sessionId, 'sessionId');
    const rows = await prisma.mediaJob.findMany({ where, orderBy: { createdAt: 'desc' }, take: take + 1 });
    return page(rows, take, (row) => presenters.mediaJob(row, true));
  }
  async retryMedia(jobIdValue, body, auth, key) {
    if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
    v.exact(body, ['reason']);
    const jobId = v.uuid(jobIdValue, 'jobId');
    const why = reason(body);
    return runIdempotent({ userId: auth.userId, operation: `media.retry:${jobId}`, key, input: body }, async () => {
      const row = await withActor(auth.userId, async (tx) => {
        const current = await tx.mediaJob.findUnique({ where: { id: jobId } });
        if (!current) throw errors.notFound();
        if (current.status !== MediaJobStatus.FAILED)
          throw errors.conflict('STATE_CONFLICT', 'Повтор разрешён только для failed');
        if (current.kind === MediaJobKind.TRANSCRIPTION) {
          throw errors.conflict(
            'TRANSCRIPTION_RETRY_UNSUPPORTED',
            'Повтор транскрибации запускается медиасервером, а не Prayer',
          );
        }
        const updated = await tx.mediaJob.update({
          where: { id: jobId },
          data: { status: MediaJobStatus.QUEUED, completedAt: null, nextAttemptAt: now(), lastError: null },
        });
        await enqueue(tx, {
          sessionId: current.sessionId,
          topic: 'prayer.media.record',
          key: `media-job:${jobId}:retry:${current.attemptCount + 1}`,
          payload: { sessionId: String(current.sessionId), jobId, sourceJobId: current.sourceJobId },
        });
        await tx.moderationEvent.create({
          data: {
            sessionId: current.sessionId,
            actorUserId: BigInt(auth.userId),
            actorType: 'user',
            action: 'media_job_retry',
            entityType: 'media_job',
            afterData: { jobId, reason: why },
          },
        });
        return updated;
      });
      return { status: 202, data: presenters.mediaJob(row, true), resourceType: 'media-job', resourceId: row.id };
    });
  }
  async outbox(query, auth) {
    if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
    const take = limit(query.limit);
    const where = {};
    if (query.status) where.status = enumMap(query.status, DeliveryStatus, 'status');
    if (query.topic) where.topic = v.string(query.topic, 'topic', { min: 1, max: 120 });
    if (query.sessionId) where.sessionId = id(query.sessionId, 'sessionId');
    const rows = await prisma.outboxEvent.findMany({ where, orderBy: { createdAt: 'desc' }, take: take + 1 });
    return page(rows, take, (row) => ({
      id: row.id,
      sessionId: row.sessionId ? String(row.sessionId) : null,
      recipientUserId: row.recipientUserId ? String(row.recipientUserId) : null,
      topic: row.topic,
      status: status(row.status),
      attemptCount: row.attemptCount,
      availableAt: row.availableAt,
      createdAt: row.createdAt,
      lastError: row.lastError,
    }));
  }
  async retryOutbox(eventIdValue, body, auth, key) {
    if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
    v.exact(body, ['reason']);
    const eventId = v.uuid(eventIdValue, 'eventId');
    const why = reason(body);
    return runIdempotent({ userId: auth.userId, operation: `outbox.retry:${eventId}`, key, input: body }, async () => {
      const row = await prisma.$transaction(async (tx) => {
        const current = await tx.outboxEvent.findUnique({ where: { id: eventId } });
        if (!current) throw errors.notFound();
        if (current.status !== DeliveryStatus.FAILED)
          throw errors.conflict('STATE_CONFLICT', 'Повтор разрешён только для failed');
        const updated = await tx.outboxEvent.update({
          where: { id: eventId },
          data: { status: DeliveryStatus.PENDING, availableAt: now(), lastError: null },
        });
        if (current.sessionId)
          await tx.moderationEvent.create({
            data: {
              sessionId: current.sessionId,
              actorUserId: BigInt(auth.userId),
              actorType: 'user',
              action: 'outbox_retry',
              entityType: 'outbox',
              afterData: { eventId, reason: why },
            },
          });
        return updated;
      });
      return { status: 202, data: { id: row.id, status: 'pending' }, resourceType: 'outbox', resourceId: row.id };
    });
  }
  async reconcile(sessionIdValue, body, auth, key) {
    if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
    v.exact(body, ['reason']);
    const sessionId = id(sessionIdValue, 'sessionId');
    const why = reason(body);
    return runIdempotent(
      { userId: auth.userId, operation: `media.reconcile:${sessionId}`, key, input: body },
      async () => {
        const event = await withActor(auth.userId, async (tx) => {
          await lockSession(tx, sessionId);
          const outbox = await enqueue(tx, {
            sessionId,
            topic: 'prayer.media.reconcile',
            key: `session:${sessionId}:reconcile:${Date.now()}`,
            payload: { sessionId: String(sessionId), reason: why },
          });
          await tx.moderationEvent.create({
            data: {
              sessionId,
              actorUserId: BigInt(auth.userId),
              actorType: 'user',
              action: 'media_reconcile',
              entityType: 'session',
              afterData: { reason: why },
            },
          });
          return outbox;
        });
        return {
          status: 202,
          data: { eventId: event.id, status: 'pending' },
          resourceType: 'outbox',
          resourceId: event.id,
        };
      },
    );
  }
}

module.exports = {
  ModerationService,
  moderationService: new ModerationService(),
  approvalStartsNow,
  queueMediaAfterApproval,
  approvedSessionWindow,
  prepareApprovedSession,
};
