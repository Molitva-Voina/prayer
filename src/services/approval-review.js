const { timestampAfter } = require('../utils/timestamp');
const { ApprovalStatus, SessionStatus, SessionUrgency, MediaRoomStatus } = require('@prisma/client');
const settings = require('../config/settings');
const { prisma, withActor, Prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { limit, decodeCursor, encodeCursor } = require('../utils/cursor');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { enqueue, realtime } = require('./outbox');
const { lockSession, assertRevision, assertRequest, enumMap, LEGACY_SESSION_DURATION_MS } = require('./session-rules');
const { identity } = require('../integrations/identity');
const { community } = require('../integrations/community');
const { closeGuestConnections } = require('./guest-service');
const { now, include, id } = require('./moderation-rules');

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
  if (policy.hasPermission(auth, 'prayer.requests.manage') || policy.hasPermission(auth, 'prayer.sessions.manage'))
    return true;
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

function approvalFilters(query, auth) {
  const scope = query.scope === undefined ? null : v.enumeration(query.scope, ['community', 'global'], 'scope');
  const where = { status: query.status ? enumMap(query.status, ApprovalStatus, 'status') : ApprovalStatus.PENDING };
  if (query.assignedTo === 'me') where.assignedToUserId = BigInt(auth.userId);
  else if (query.assignedTo === 'unassigned') where.assignedToUserId = null;
  else if (query.assignedTo) where.assignedToUserId = id(query.assignedTo, 'assignedTo');
  if (query.urgency) where.session = { urgency: enumMap(query.urgency, SessionUrgency, 'urgency') };
  if (scope) where.session = { ...where.session, communityId: scope === 'global' ? null : { not: null } };
  return where;
}

function approvalCursor(value) {
  const cursor = decodeCursor(value);
  if (!cursor) return null;
  const { requestedUs } = cursor;
  if (requestedUs !== null && (typeof requestedUs !== 'string' || !/^-?\d{1,20}$/.test(requestedUs)))
    throw errors.badRequest('VALIDATION_FAILED', 'Некорректный cursor');
  return {
    sessionId: id(cursor.sessionId, 'cursor'),
    requestedUs,
    urgency: v.enumeration(cursor.urgency, ['normal', 'sos'], 'cursor'),
  };
}

// A reviewer can decide the anchor between requests. Carry the original sort
// tuple, including PostgreSQL microseconds (JS Date would lose the tie-breaker).
function approvalKeys(where, after, take) {
  const conditions = [Prisma.sql`a.status = ${where.status.toLowerCase()}::prayer.approval_status`];
  if (where.assignedToUserId === null) conditions.push(Prisma.sql`a.assigned_to_user_id IS NULL`);
  else if (where.assignedToUserId) conditions.push(Prisma.sql`a.assigned_to_user_id = ${where.assignedToUserId}`);
  if (where.session?.urgency)
    conditions.push(Prisma.sql`s.urgency = ${where.session.urgency.toLowerCase()}::prayer.session_urgency`);
  if (where.session?.communityId === null) conditions.push(Prisma.sql`s.community_id IS NULL`);
  else if (where.session?.communityId) conditions.push(Prisma.sql`s.community_id IS NOT NULL`);
  const micros = Prisma.sql`(extract(epoch FROM a.requested_at) * 1000000)::bigint`;
  if (after) {
    conditions.push(Prisma.sql`(
      (s.urgency = 'normal', COALESCE(${micros}::numeric, 'Infinity'::numeric), a.session_id) >
      (${after.urgency === 'normal'}, COALESCE(${after.requestedUs}::numeric, 'Infinity'::numeric), ${after.sessionId})
    )`);
  }
  return prisma.$queryRaw`
    SELECT a.session_id AS "sessionId", a.request_number AS "requestNumber", s.community_id AS "communityId",
           s.urgency::text AS urgency, ${micros}::text AS "requestedUs"
      FROM prayer.session_approvals a JOIN prayer.prayer_sessions s ON s.id = a.session_id
     WHERE ${Prisma.join(conditions, ' AND ')}
     ORDER BY s.urgency DESC, a.requested_at ASC NULLS LAST, a.session_id ASC LIMIT ${take}`;
}

async function approvalQueue(query, auth) {
  const trustedReligiousReviewer = Boolean(auth?.verified && ['church', 'clergy'].includes(auth.accountType));
  if (
    !trustedReligiousReviewer &&
    !policy.hasPermission(auth, 'prayer.requests.review') &&
    !policy.hasPermission(auth, 'prayer.requests.manage')
  )
    throw errors.forbidden();
  const take = limit(query.limit);
  const filters = approvalFilters(query, auth);
  let after = approvalCursor(query.cursor);
  const batchSize = Math.max(32, take + 1);
  const visible = [];
  const access = new Map();
  const allowed = (row) => {
    if (!access.has(row.communityId)) access.set(row.communityId, canReviewSession(row, auth));
    return access.get(row.communityId);
  };
  while (visible.length <= take) {
    const rows = await approvalKeys(filters, after, batchSize);
    for (let i = 0; i < rows.length && visible.length <= take; i += 8) {
      const batch = rows.slice(i, i + 8);
      const permitted = await Promise.all(batch.map(allowed));
      visible.push(...batch.filter((_, n) => permitted[n]));
    }
    if (rows.length < batchSize) break;
    after = rows.at(-1);
  }
  const kept = visible.slice(0, take);
  if (!kept.length) return { data: [], nextCursor: null };
  const details = await prisma.sessionApproval.findMany({
    where: { ...filters, sessionId: { in: kept.map((row) => row.sessionId) } },
    include: { session: true },
  });
  const byId = new Map(details.map((row) => [row.sessionId, row]));
  const data = [];
  for (const key of kept) {
    const row = byId.get(key.sessionId);
    if (row && row.session.communityId === key.communityId && row.requestNumber === key.requestNumber)
      data.push({ ...presenters.approval(row), session: presenters.sessionCard(row.session) });
  }
  const last = kept.at(-1);
  return {
    data,
    nextCursor:
      visible.length > take
        ? encodeCursor({
            sessionId: String(last.sessionId),
            urgency: last.urgency,
            requestedUs: last.requestedUs,
          })
        : null,
  };
}

async function reviewSession(sessionIdValue, auth) {
  const sessionId = id(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include });
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  if (!(await canReviewSession(session, auth))) throw errors.forbidden();
  return presenters.sessionDetail(session, auth);
}

async function assign(sessionIdValue, body, auth) {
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

async function decide(sessionIdValue, body, auth, decision) {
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
      data: {
        status: target,
        reviewedAt: timestampAfter(decidedSession.approval.requestedAt),
        reviewedByUserId: BigInt(auth.userId),
        reason: why,
      },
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
module.exports = {
  approvalQueue,
  reviewSession,
  assign,
  decide,
  approvalStartsNow,
  approvedSessionWindow,
  prepareApprovedSession,
  queueMediaAfterApproval,
};
