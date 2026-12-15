const { timestampAfter } = require('../utils/timestamp');
const { SessionFormat, SessionStatus, ApprovalStatus } = require('@prisma/client');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { identity } = require('../integrations/identity');
const { enqueue, realtime } = require('./outbox');
const { asId, sessionInclude, lockSession, assertRevision } = require('./session-rules');

function approvalWaivedForCreator(auth, format, assignedToUserId = null) {
  if (assignedToUserId) return false;
  return format === SessionFormat.FAMILY || Boolean(auth?.verified && ['clergy', 'church'].includes(auth.accountType));
}

function creatorAutoApproved(auth) {
  return (
    policy.hasPermission(auth, 'prayer.sessions.manage') ||
    Boolean(auth?.verified && ['clergy', 'church'].includes(auth.accountType))
  );
}

function explicitApprovalRequired() {
  return true;
}

function approvalRequiredForSession(auth, session, assignedToUserId = session.approval?.assignedToUserId) {
  if (String(session.createdByUserId) !== auth.userId) return session.approvalRequired;
  return explicitApprovalRequired(auth, assignedToUserId, session.format);
}

async function resolveApprovalReviewer(auth, assignedToUserId = null) {
  if (assignedToUserId) return assignedToUserId;
  const reviewers = await identity.availableReviewers({ page: 1, limit: 100 });
  const reviewer = reviewers.find((candidate) => String(candidate.id) !== auth.userId);
  if (!reviewer) {
    throw errors.conflict(
      'PRAYER_REVIEWER_UNAVAILABLE',
      'Сейчас нет доступного благословляющего. Попробуйте создать молитву позже',
    );
  }
  return BigInt(reviewer.id);
}

async function requestApproval(tx, session, auth, assignedToUserId) {
  const approval = await tx.sessionApproval.update({
    where: { sessionId: session.id },
    data: {
      status: ApprovalStatus.PENDING,
      requestedByUserId: BigInt(auth.userId),
      assignedToUserId,
    },
  });
  await enqueue(tx, {
    sessionId: session.id,
    recipientUserId: assignedToUserId,
    topic: 'prayer.notification.approval_requested',
    key: `session:${session.id}:revision:${session.contentRevision}:request:${approval.requestNumber}:approval-requested`,
    payload: {
      sessionId: String(session.id),
      contentRevision: session.contentRevision,
      requestNumber: approval.requestNumber,
    },
  });
  return approval;
}

async function autoApprove(tx, session, auth) {
  const pending = await tx.sessionApproval.update({
    where: { sessionId: session.id },
    data: {
      status: ApprovalStatus.PENDING,
      requestedByUserId: BigInt(auth.userId),
      assignedToUserId: null,
    },
  });
  return tx.sessionApproval.update({
    where: { sessionId: session.id },
    data: {
      status: ApprovalStatus.APPROVED,
      reviewedAt: timestampAfter(pending.requestedAt),
      reviewedByUserId: BigInt(auth.userId),
      reason: 'auto_approved_by_creator_account_type',
    },
  });
}

async function getApproval(sessionIdValue, auth) {
  const id = asId(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  const assignedReviewer =
    String(session.approval?.assignedToUserId) === auth.userId && policy.hasPermission(auth, 'prayer.requests.review');
  if (!policy.isHost(session, auth) && !assignedReviewer && !policy.hasPermission(auth, 'prayer.requests.manage'))
    throw errors.forbidden();
  return presenters.approval(session.approval);
}

async function submitApproval(sessionIdValue, body, auth) {
  v.exact(body, ['expectedRevision', 'assignedToUserId']);
  const id = asId(sessionIdValue, 'sessionId');
  const assigned = body.assignedToUserId ? asId(body.assignedToUserId, 'assignedToUserId') : null;
  if (assigned) await identity.assertReviewer(assigned);
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    policy.assertHost(session, auth);
    assertRevision(session, body.expectedRevision);
    if (session.status !== SessionStatus.SCHEDULED)
      throw errors.conflict('STATE_CONFLICT', 'Сначала запланируйте сессию');
    if (!session.approvalRequired) return presenters.approval(session.approval);
    if (session.approval.status === ApprovalStatus.PENDING) return presenters.approval(session.approval);
    const approval = await tx.sessionApproval.update({
      where: { sessionId: id },
      data: {
        status: ApprovalStatus.PENDING,
        requestedByUserId: BigInt(auth.userId),
        ...(assigned ? { assignedToUserId: assigned } : {}),
      },
    });
    if (!approval.assignedToUserId) throw errors.conflict('STATE_CONFLICT', 'Не выбран благословляющий');
    await enqueue(tx, {
      sessionId: id,
      recipientUserId: approval.assignedToUserId,
      topic: 'prayer.notification.approval_requested',
      key: `session:${id}:revision:${session.contentRevision}:request:${approval.requestNumber}:approval-requested`,
      payload: {
        sessionId: String(id),
        contentRevision: session.contentRevision,
        requestNumber: approval.requestNumber,
      },
    });
    await realtime(tx, session, 'approval.updated');
    return presenters.approval(approval);
  });
}
module.exports = {
  getApproval,
  submitApproval,
  approvalWaivedForCreator,
  explicitApprovalRequired,
  approvalRequiredForSession,
  resolveApprovalReviewer,
  requestApproval,
  creatorAutoApproved,
  autoApprove,
};
