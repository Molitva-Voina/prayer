const {
  SessionStatus,
  ApprovalStatus,
  SessionMemberStatus,
  MediaRoomStatus,
  DeliveryStatus,
} = require('@prisma/client');
const settings = require('../config/settings');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { identity } = require('../integrations/identity');
const { enqueue, realtime, enqueueDomainEvent, enqueueStorageDeletion } = require('./outbox');
const { closeGuestConnections } = require('./guest-service');
const {
  asId,
  now,
  LEGACY_SESSION_DURATION_MS,
  sessionInclude,
  lockSession,
  assertRevision,
  assertReason,
  assertLegacySessionType,
  assertCanDeleteSession,
  canStartSession,
} = require('./session-rules');
const {
  approvalWaivedForCreator,
  explicitApprovalRequired,
  approvalRequiredForSession,
  resolveApprovalReviewer,
  requestApproval,
} = require('./session-approval');
const { prayerData, normalizeSessionBody } = require('./session-input');

async function notifyAffected(tx, session, reason) {
  const [members, likes] = await Promise.all([
    tx.sessionMember.findMany({
      where: { sessionId: session.id, status: { in: [SessionMemberStatus.ACTIVE, SessionMemberStatus.LEFT] } },
      select: { userId: true },
    }),
    tx.sessionLike.findMany({ where: { sessionId: session.id }, select: { userId: true } }),
  ]);
  const recipients = new Set([
    String(session.createdByUserId),
    ...members.map((x) => String(x.userId)),
    ...likes.map((x) => String(x.userId)),
  ]);
  for (const recipient of recipients)
    await enqueue(tx, {
      sessionId: session.id,
      recipientUserId: BigInt(recipient),
      topic: 'prayer.notification.session_changed',
      key: `session:${session.id}:revision:${session.contentRevision}:${reason}:user:${recipient}`,
      payload: { sessionId: String(session.id), contentRevision: session.contentRevision, reason },
    });
}

async function updateSession(sessionIdValue, body, auth) {
  const parsed = normalizeSessionBody(body, { patch: true });
  const id = asId(sessionIdValue, 'sessionId');
  const before = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
  if (!before) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  policy.assertHost(before, auth);
  assertRevision(before, body.expectedRevision);
  if (!['DRAFT', 'SCHEDULED'].includes(before.status))
    throw errors.conflict('STATE_CONFLICT', 'Содержание уже заморожено');
  const assignedToUserId =
    body.assignedToUserId === undefined
      ? before.approval?.assignedToUserId
      : body.assignedToUserId
        ? asId(body.assignedToUserId, 'assignedToUserId')
        : null;
  if (body.assignedToUserId) await identity.assertReviewer(assignedToUserId);
  const format = parsed.format ?? before.format;
  const visibility = parsed.visibility ?? before.visibility;
  const urgency = parsed.urgency ?? before.urgency;
  assertLegacySessionType(format, urgency, visibility);
  const changesPrayer = [
    'prayerSource',
    'prayerTextId',
    'prayerCategoryId',
    'customPrayerName',
    'customPrayerText',
    'urgency',
  ].some((key) => body[key] !== undefined);
  const snapshot = changesPrayer
    ? await prayerData({ ...body, urgency: urgency.toLowerCase() }, auth, before, {
        communityAuthorized: Boolean(before.communityId),
      })
    : {};
  if (
    (parsed.transcriptionRequested ?? before.transcriptionRequested) &&
    !(parsed.recordingRequested ?? before.recordingRequested)
  )
    throw errors.badRequest('VALIDATION_FAILED', 'Транскрибация требует запись');
  if (parsed.coverAssetId) {
    const asset = await prisma.asset.findUnique({ where: { id: parsed.coverAssetId } });
    if (!asset || String(asset.uploadedByUserId) !== auth.userId)
      throw errors.badRequest('ASSET_INVALID', 'Обложка недоступна');
  }
  parsed.approvalRequired =
    String(before.createdByUserId) === auth.userId
      ? explicitApprovalRequired(auth, assignedToUserId, format)
      : before.approvalRequired;
  const row = await withActor(auth.userId, async (tx) => {
    const locked = await lockSession(tx, id);
    policy.assertHost(locked, auth);
    assertRevision(locked, body.expectedRevision);
    await tx.prayerSession.update({ where: { id }, data: { ...parsed, ...snapshot } });
    if (body.assignedToUserId !== undefined)
      await tx.sessionApproval.update({ where: { sessionId: id }, data: { assignedToUserId } });
    const updated = await tx.prayerSession.findUnique({ where: { id }, include: sessionInclude });
    await notifyAffected(tx, updated, 'content_updated');
    await realtime(tx, updated, 'session.updated');
    await enqueueDomainEvent(
      tx,
      updated,
      'prayer.session.updated.v1',
      `event:session:${id}:revision:${updated.contentRevision}:updated`,
    );
    return updated;
  });
  return presenters.sessionDetail(row, auth);
}

async function schedule(sessionIdValue, body, auth) {
  v.exact(body, ['expectedRevision', 'plannedAt', 'plannedEndAt']);
  const id = asId(sessionIdValue, 'sessionId');
  const plannedAt = v.date(body.plannedAt, 'plannedAt');
  const plannedEndAt =
    body.plannedEndAt === undefined
      ? new Date(plannedAt.getTime() + LEGACY_SESSION_DURATION_MS)
      : v.date(body.plannedEndAt, 'plannedEndAt');
  if (plannedEndAt <= plannedAt)
    throw errors.badRequest('VALIDATION_FAILED', 'plannedEndAt должен быть позже plannedAt');
  const candidate = await prisma.prayerSession.findUnique({ where: { id }, include: { approval: true } });
  if (candidate) policy.assertHost(candidate, auth);
  const candidateApprovalRequired = candidate ? approvalRequiredForSession(auth, candidate) : false;
  const approvalReviewerId = candidateApprovalRequired
    ? await resolveApprovalReviewer(auth, candidate.approval?.assignedToUserId)
    : null;
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    policy.assertHost(session, auth);
    assertRevision(session, body.expectedRevision);
    if (session.status !== SessionStatus.DRAFT)
      throw errors.conflict('STATE_CONFLICT', 'Планировать можно только черновик');
    const approvalRequired = approvalRequiredForSession(auth, session);
    const updated = await tx.prayerSession.update({
      where: { id },
      data: { status: SessionStatus.SCHEDULED, plannedAt, plannedEndAt, approvalRequired },
      include: sessionInclude,
    });
    if (updated.approvalRequired && updated.approval.status !== ApprovalStatus.PENDING) {
      await requestApproval(tx, updated, auth, approvalReviewerId);
    }
    await notifyAffected(tx, updated, 'scheduled');
    await realtime(tx, updated, 'session.updated');
    await enqueueDomainEvent(
      tx,
      updated,
      'prayer.session.scheduled.v1',
      `event:session:${id}:revision:${updated.contentRevision}:scheduled`,
      { plannedAt: updated.plannedAt, plannedEndAt: updated.plannedEndAt },
    );
    return presenters.sessionDetail(updated, auth);
  });
}

async function unschedule(sessionIdValue, body, auth) {
  v.exact(body, ['expectedRevision']);
  const id = asId(sessionIdValue, 'sessionId');
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    policy.assertHost(session, auth);
    assertRevision(session, body.expectedRevision);
    if (session.status !== SessionStatus.SCHEDULED) throw errors.conflict('STATE_CONFLICT', 'Сессия не запланирована');
    const updated = await tx.prayerSession.update({
      where: { id },
      data: { status: SessionStatus.DRAFT, plannedAt: null, plannedEndAt: null },
      include: sessionInclude,
    });
    await notifyAffected(tx, updated, 'unscheduled');
    await realtime(tx, updated, 'session.updated');
    await enqueueDomainEvent(
      tx,
      updated,
      'prayer.session.updated.v1',
      `event:session:${id}:revision:${updated.contentRevision}:updated`,
    );
    return presenters.sessionDetail(updated, auth);
  });
}

async function start(sessionIdValue, body, auth) {
  v.exact(body, ['expectedRevision']);
  const id = asId(sessionIdValue, 'sessionId');
  const candidate = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
  if (!candidate) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  if (!(await canStartSession(candidate, auth))) {
    throw errors.forbidden(
      'SESSION_START_PERMISSION_REQUIRED',
      'Запускать молитвы могут храмы, священнослужители и назначенные ведущие сообщества',
    );
  }
  return withActor(auth.userId, async (tx) => {
    let session = await lockSession(tx, id);
    policy.assertHost(session, auth);
    assertRevision(session, body.expectedRevision);
    if (session.status === SessionStatus.LIVE) return { status: 200, data: presenters.sessionDetail(session, auth) };
    if (session.status !== SessionStatus.SCHEDULED)
      throw errors.conflict('STATE_CONFLICT', 'Сессия не готова к запуску');
    if (![ApprovalStatus.APPROVED, ApprovalStatus.WAIVED].includes(session.approval.status)) {
      const creatorMayWaive =
        String(session.createdByUserId) === auth.userId && approvalWaivedForCreator(auth, session.format);
      if (!creatorMayWaive) throw errors.conflict('APPROVAL_REQUIRED', 'Нужно актуальное благословение');
      session = await tx.prayerSession.update({
        where: { id },
        data: { approvalRequired: false },
        include: sessionInclude,
      });
    }
    const current = now();
    if (current < session.plannedAt || current >= session.plannedEndAt)
      throw errors.conflict('STATE_CONFLICT', 'Запуск вне планового окна');
    await tx.sessionIntegration.upsert({
      where: { sessionId: id },
      create: { sessionId: id, provider: settings.integrations.mediaProvider, status: MediaRoomStatus.CREATING },
      update: { provider: settings.integrations.mediaProvider, status: MediaRoomStatus.CREATING, lastError: null },
    });
    await enqueue(tx, {
      sessionId: id,
      topic: 'prayer.media.prepare',
      key: `session:${id}:revision:${session.contentRevision}:prepare`,
      payload: {
        sessionId: String(id),
        contentRevision: session.contentRevision,
        plannedAt: session.plannedAt,
        plannedEndAt: session.plannedEndAt,
      },
    });
    const updated = await tx.prayerSession.findUnique({ where: { id }, include: sessionInclude });
    return { status: 202, data: { ...presenters.sessionDetail(updated, auth), poll: `/api/v1/sessions/${id}` } };
  });
}

async function finish(sessionIdValue, body, auth, admin = false) {
  v.exact(body, ['reason']);
  const reason = assertReason(body);
  const id = asId(sessionIdValue, 'sessionId');
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    if (admin) {
      if (!policy.hasPermission(auth, 'prayer.sessions.manage')) throw errors.forbidden();
    } else policy.assertHost(session, auth);
    if (session.status === SessionStatus.FINISHED) return presenters.sessionDetail(session, auth);
    if (session.status !== SessionStatus.LIVE) throw errors.conflict('STATE_CONFLICT', 'Сессия не в эфире');
    await tx.sessionConnection.updateMany({
      where: { sessionId: id, disconnectedAt: null },
      data: { disconnectedAt: now(), disconnectReason: reason },
    });
    await closeGuestConnections(tx, id, reason);
    await tx.prayerSession.update({ where: { id }, data: { status: SessionStatus.FINISHED, endedAt: now() } });
    await tx.sessionIntegration.updateMany({ where: { sessionId: id }, data: { status: MediaRoomStatus.CLOSING } });
    await enqueue(tx, {
      sessionId: id,
      topic: 'prayer.media.close',
      key: `session:${id}:finish`,
      payload: { sessionId: String(id), reason },
    });
    const updated = await tx.prayerSession.findUnique({ where: { id }, include: sessionInclude });
    await realtime(tx, updated, 'session.finished', { reason });
    await enqueueDomainEvent(
      tx,
      updated,
      'prayer.session.ended.v1',
      `event:session:${id}:revision:${updated.contentRevision}:ended`,
      { endedAt: updated.endedAt },
    );
    return presenters.sessionDetail(updated, auth);
  });
}

async function cancel(sessionIdValue, body, auth, admin = false) {
  v.exact(body, ['reason']);
  const reason = assertReason(body);
  const id = asId(sessionIdValue, 'sessionId');
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    if (admin) {
      if (!policy.hasPermission(auth, 'prayer.sessions.manage')) throw errors.forbidden();
    } else policy.assertHost(session, auth);
    if (session.status === SessionStatus.CANCELLED) return presenters.sessionDetail(session, auth);
    if (![SessionStatus.DRAFT, SessionStatus.SCHEDULED].includes(session.status))
      throw errors.conflict('STATE_CONFLICT', 'Сессию уже нельзя отменить');
    const updated = await tx.prayerSession.update({
      where: { id },
      data: { status: SessionStatus.CANCELLED, cancelledAt: now(), cancellationReason: reason },
      include: sessionInclude,
    });
    await closeGuestConnections(tx, id, reason);
    await tx.outboxEvent.updateMany({
      where: { sessionId: id, topic: 'prayer.media.prepare', status: DeliveryStatus.PENDING },
      data: { status: DeliveryStatus.DELIVERED, deliveredAt: now() },
    });
    await enqueue(tx, {
      sessionId: id,
      topic: 'prayer.media.close',
      key: `session:${id}:cancel`,
      payload: { sessionId: String(id), reason },
    });
    await notifyAffected(tx, updated, 'cancelled');
    await realtime(tx, updated, 'session.updated', { reason });
    await enqueueDomainEvent(
      tx,
      updated,
      'prayer.session.cancelled.v1',
      `event:session:${id}:revision:${updated.contentRevision}:cancelled`,
      { reasonCode: admin ? 'moderation' : 'host' },
    );
    return presenters.sessionDetail(updated, auth);
  });
}

async function removeSession(sessionIdValue, body, auth, _admin = false) {
  v.exact(body, ['reason']);
  const reason = assertReason(body);
  const id = asId(sessionIdValue, 'sessionId');
  return withActor(auth.userId, async (tx) => {
    const session = await lockSession(tx, id);
    await assertCanDeleteSession(session, auth);
    if (session.deletedAt) return;
    const removedAt = now();
    if (session.status === SessionStatus.LIVE) {
      await tx.sessionConnection.updateMany({
        where: { sessionId: id, disconnectedAt: null },
        data: { disconnectedAt: removedAt, disconnectReason: reason },
      });
      const finished = await tx.prayerSession.update({
        where: { id },
        data: { status: SessionStatus.FINISHED, endedAt: removedAt },
      });
      await tx.sessionIntegration.updateMany({ where: { sessionId: id }, data: { status: MediaRoomStatus.CLOSING } });
      await enqueue(tx, {
        sessionId: id,
        topic: 'prayer.media.close',
        key: `session:${id}:delete-close`,
        payload: { sessionId: String(id), reason },
      });
      await realtime(tx, finished, 'session.finished', { reason });
      await enqueueDomainEvent(
        tx,
        finished,
        'prayer.session.ended.v1',
        `event:session:${id}:revision:${finished.contentRevision}:ended`,
        { endedAt: removedAt },
      );
    } else if ([SessionStatus.DRAFT, SessionStatus.SCHEDULED].includes(session.status)) {
      const cancelled = await tx.prayerSession.update({
        where: { id },
        data: { status: SessionStatus.CANCELLED, cancelledAt: removedAt, cancellationReason: reason },
      });
      await tx.outboxEvent.updateMany({
        where: { sessionId: id, topic: 'prayer.media.prepare', status: DeliveryStatus.PENDING },
        data: { status: DeliveryStatus.DELIVERED, deliveredAt: removedAt },
      });
      await enqueue(tx, {
        sessionId: id,
        topic: 'prayer.media.close',
        key: `session:${id}:delete-close`,
        payload: { sessionId: String(id), reason },
      });
      await realtime(tx, cancelled, 'session.updated', { reason });
      await enqueueDomainEvent(
        tx,
        cancelled,
        'prayer.session.cancelled.v1',
        `event:session:${id}:revision:${cancelled.contentRevision}:cancelled`,
        { cancelledAt: removedAt, reasonCode: 'moderation' },
      );
    }
    await closeGuestConnections(tx, id, 'session_deleted');
    const removed = await tx.prayerSession.update({
      where: { id },
      data: {
        deletedAt: removedAt,
        deletedByUserId: BigInt(auth.userId),
        deletionReason: reason,
        coverAssetId: null,
      },
    });
    await notifyAffected(tx, removed, 'deleted');
    await realtime(tx, removed, 'session.deleted', { reason });
    if (session.coverAssetId) {
      const cover = await tx.asset.findUnique({ where: { id: session.coverAssetId } });
      if (cover) await enqueueStorageDeletion(tx, cover.storageKey, `asset:${cover.id}:session-deleted`, cover.id);
    }
  });
}
module.exports = { updateSession, schedule, unschedule, start, finish, cancel, removeSession };
