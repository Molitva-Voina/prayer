const { MediaJobKind, MediaJobStatus, DeliveryStatus } = require('@prisma/client');
const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { limit, decodeCursor } = require('../utils/cursor');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { enqueue } = require('./outbox');
const { lockSession, enumMap } = require('./session-rules');
const { runIdempotent } = require('./idempotency');
const { now, id, reason, status, page } = require('./moderation-rules');

// Prisma compares (created_at,id) to the row in PostgreSQL, retaining microseconds.
function journalPage(query, where, take) {
  const cursor = decodeCursor(query.cursor);
  return {
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: take + 1,
    ...(cursor ? { cursor: { id: v.uuid(cursor.id, 'cursor') }, skip: 1 } : {}),
  };
}

async function mediaJobs(query, auth) {
  if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
  const take = limit(query.limit);
  const where = {};
  if (query.status) where.status = enumMap(query.status, MediaJobStatus, 'status');
  if (query.sessionId) where.sessionId = id(query.sessionId, 'sessionId');
  const rows = await prisma.mediaJob.findMany(journalPage(query, where, take));
  return page(rows, take, (row) => presenters.mediaJob(row, true));
}

async function retryMedia(jobIdValue, body, auth, key) {
  if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
  v.exact(body, ['reason']);
  const jobId = v.uuid(jobIdValue, 'jobId');
  const why = reason(body);
  return runIdempotent({ userId: auth.userId, operation: `media.retry:${jobId}`, key, input: body }, async (tx) => {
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
    // A late recording callback may have completed this attempt since the read.
    const changed = await tx.mediaJob.updateMany({
      where: { id: jobId, status: MediaJobStatus.FAILED, attemptCount: current.attemptCount },
      data: {
        status: MediaJobStatus.QUEUED,
        externalJobId: null,
        startedAt: null,
        completedAt: null,
        nextAttemptAt: now(),
        lastError: null,
      },
    });
    if (!changed.count) throw errors.conflict('STATE_CONFLICT', 'Состояние задания изменилось');
    const updated = await tx.mediaJob.findUniqueOrThrow({ where: { id: jobId } });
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

    return {
      status: 202,
      data: presenters.mediaJob(updated, true),
      resourceType: 'media-job',
      resourceId: updated.id,
    };
  });
}

async function outbox(query, auth) {
  if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
  const take = limit(query.limit);
  const where = {};
  if (query.status) where.status = enumMap(query.status, DeliveryStatus, 'status');
  if (query.topic) where.topic = v.string(query.topic, 'topic', { min: 1, max: 120 });
  if (query.sessionId) where.sessionId = id(query.sessionId, 'sessionId');
  const rows = await prisma.outboxEvent.findMany(journalPage(query, where, take));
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

async function retryOutbox(eventIdValue, body, auth, key) {
  if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
  v.exact(body, ['reason']);
  const eventId = v.uuid(eventIdValue, 'eventId');
  const why = reason(body);
  return runIdempotent({ userId: auth.userId, operation: `outbox.retry:${eventId}`, key, input: body }, async (tx) => {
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

    return {
      status: 202,
      data: { id: updated.id, status: 'pending' },
      resourceType: 'outbox',
      resourceId: updated.id,
    };
  });
}

async function reconcile(sessionIdValue, body, auth, key) {
  if (!policy.hasPermission(auth, 'prayer.operations.manage')) throw errors.forbidden();
  v.exact(body, ['reason']);
  const sessionId = id(sessionIdValue, 'sessionId');
  const why = reason(body);
  return runIdempotent(
    { userId: auth.userId, operation: `media.reconcile:${sessionId}`, key, input: body },
    async (tx) => {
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

      return {
        status: 202,
        data: { eventId: outbox.id, status: 'pending' },
        resourceType: 'outbox',
        resourceId: outbox.id,
      };
    },
  );
}
module.exports = { mediaJobs, retryMedia, outbox, retryOutbox, reconcile };
