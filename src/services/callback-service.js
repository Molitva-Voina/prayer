const {
  SessionStatus,
  ApprovalStatus,
  MediaRoomStatus,
  MediaJobStatus,
  MediaJobKind,
  SessionMemberStatus,
} = require('@prisma/client');
const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { sha256, stableJson } = require('../utils/crypto');
const { enqueue, realtime, enqueueDomainEvent } = require('./outbox');
const { closeGuestConnections } = require('./guest-service');
const { recordOperationalMetric } = require('../middleware/metrics');
const settings = require('../config/settings');
const { notifySessionStarted } = require('./session-notification-service');

const TRANSCRIPTION_MAX_CHARS = 1_000_000;

const MEDIA_TYPES = [
  'room.ready',
  'room.failed',
  'room.closed',
  'recording.succeeded',
  'recording.failed',
  'transcription.succeeded',
  'transcription.failed',
];
const IDENTITY_TYPES = [
  'account.created',
  'account.email-verified',
  'account.blocked',
  'account.unblocked',
  'account.restored',
  'account.deleted',
  'account.permissions_changed',
];
const now = () => new Date();

async function ensureTranscriptionJob(tx, { sessionId, sourceJobId, provider, externalJobId, recordingPath }) {
  recordingPath = v.string(recordingPath, 'recordingPath', { min: 1, max: 2048 });
  if (!/^\/getRecord\/[^/]+$/.test(recordingPath)) {
    throw errors.badRequest('VALIDATION_FAILED', 'Некорректная ссылка на запись для транскрибации');
  }
  const existing = await tx.mediaJob.findFirst({
    where: { sessionId, kind: MediaJobKind.TRANSCRIPTION },
    orderBy: { createdAt: 'desc' },
  });
  let job;
  if (existing) {
    if ([MediaJobStatus.SUCCEEDED, MediaJobStatus.CANCELLED].includes(existing.status)) return existing;
    job = await tx.mediaJob.update({
      where: { id: existing.id },
      data: {
        sourceJobId: existing.sourceJobId ?? sourceJobId ?? null,
        externalJobId: existing.externalJobId ?? externalJobId ?? null,
        status: MediaJobStatus.QUEUED,
        completedAt: null,
        lastError: null,
      },
    });
  } else {
    job = await tx.mediaJob.create({
      data: {
        sessionId,
        sourceJobId: sourceJobId ?? null,
        kind: MediaJobKind.TRANSCRIPTION,
        provider,
        externalJobId: externalJobId ?? null,
        idempotencyKey: `session:${sessionId}:transcription:1`,
        status: MediaJobStatus.QUEUED,
      },
    });
  }
  await enqueue(tx, {
    sessionId,
    topic: 'prayer.transcription.requested.v1',
    key: `transcription-job:${job.id}:requested:v1`,
    payload: {
      jobId: job.id,
      sessionId: String(sessionId),
      recordingPath,
    },
  });
  return job;
}

function nextIdentityState(type, current) {
  const restored = type === 'account.restored';
  const deleted = type === 'account.deleted' ? true : restored ? false : Boolean(current?.deleted);
  const blocked =
    type === 'account.blocked' || type === 'account.deleted'
      ? true
      : (type === 'account.unblocked' && !deleted) || restored
        ? false
        : Boolean(current?.blocked);
  return { blocked, deleted };
}

function envelope(body, types) {
  v.exact(body, [
    'eventId',
    'type',
    'occurredAt',
    'sessionId',
    'externalRoomId',
    'jobId',
    'externalJobId',
    'storageKey',
    'error',
    'result',
    'userId',
    'version',
  ]);
  return {
    eventId: v.string(body.eventId, 'eventId', { min: 1, max: 160 }),
    type: v.enumeration(body.type, types, 'type'),
    occurredAt: v.date(body.occurredAt, 'occurredAt'),
  };
}

async function beginInbox(source, env, body, entityId, version = null) {
  const payloadHash = sha256(stableJson(body));
  const existing = await prisma.inboxEvent.findUnique({ where: { source_eventId: { source, eventId: env.eventId } } });
  if (existing) {
    recordOperationalMetric('inbox_duplicates');
    if (existing.payloadHash !== payloadHash)
      throw errors.conflict('INBOX_CONFLICT', 'eventId уже принят с другим содержимым');
    return { duplicate: true, row: existing };
  }
  try {
    const row = await prisma.inboxEvent.create({
      data: {
        source,
        eventId: env.eventId,
        payloadHash,
        type: env.type,
        entityId,
        eventVersion: version,
        occurredAt: env.occurredAt,
      },
    });
    return { duplicate: false, row };
  } catch (error) {
    if (error.code === 'P2002') return beginInbox(source, env, body, entityId, version);
    throw error;
  }
}
class CallbackService {
  async legacyMediaRecord(body) {
    v.exact(body, ['type', 'pass', 'method', 'data']);
    v.exact(body.data, ['roomID', 'mediaUrl'], 'data');
    if (body.type !== 'mediaserver' || body.method !== 'reportSaveMediaTranslation') {
      throw errors.badRequest('VALIDATION_FAILED', 'Неизвестный callback медиасервера');
    }
    const roomID = v.integer(body.data.roomID, 'data.roomID', { min: 1, max: 0xffffffff });
    const mediaUrl = v.string(body.data.mediaUrl, 'data.mediaUrl', { min: 1, max: 2048 });
    if (!/^\/getRecord\/[^/]+$/.test(mediaUrl)) {
      throw errors.badRequest('VALIDATION_FAILED', 'Некорректная ссылка на запись медиасервера');
    }
    const integration = await prisma.sessionIntegration.findUnique({
      where: {
        provider_mediaRoomExternalId: {
          provider: settings.integrations.mediaProvider,
          mediaRoomExternalId: String(roomID),
        },
      },
    });
    if (!integration) throw errors.notFound('MEDIA_ROOM_NOT_FOUND', 'Медиакомната не найдена');
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${integration.sessionId} FOR UPDATE`;
      const session = await tx.prayerSession.findUnique({ where: { id: integration.sessionId } });
      if (!session?.recordingRequested) return;
      const job = await tx.mediaJob.upsert({
        where: { idempotencyKey: `session:${integration.sessionId}:recording:1` },
        create: {
          sessionId: integration.sessionId,
          kind: MediaJobKind.RECORDING,
          provider: settings.integrations.mediaProvider,
          idempotencyKey: `session:${integration.sessionId}:recording:1`,
          status: MediaJobStatus.SUCCEEDED,
          externalJobId: String(roomID),
          resultStorageKey: mediaUrl,
          startedAt: session.startedAt ?? now(),
          completedAt: now(),
        },
        update: {},
      });
      let recordingJob = job;
      if (job.status !== MediaJobStatus.SUCCEEDED) {
        recordingJob = await tx.mediaJob.update({
          where: { id: job.id },
          data: {
            status: MediaJobStatus.SUCCEEDED,
            externalJobId: String(roomID),
            resultStorageKey: mediaUrl,
            completedAt: now(),
            lastError: null,
          },
        });
      } else if (job.resultStorageKey && job.resultStorageKey !== mediaUrl) {
        throw errors.conflict('CALLBACK_RESULT_CONFLICT', 'Запись уже завершена с другой ссылкой');
      }
      if (session.transcriptionRequested) {
        await ensureTranscriptionJob(tx, {
          sessionId: integration.sessionId,
          sourceJobId: recordingJob.id,
          provider: settings.integrations.mediaProvider,
          externalJobId: String(roomID),
          recordingPath: mediaUrl,
        });
      }
    });
    return { result: 'success' };
  }

  async legacyTranscriptionResult(body) {
    v.exact(body, ['type', 'pass', 'method', 'data']);
    v.exact(body.data, ['roomID', 'transcribation'], 'data');
    if (body.type !== 'transcribation' || body.method !== 'reportSaveMediaTranscribation') {
      throw errors.badRequest('VALIDATION_FAILED', 'Неизвестный callback транскрибации');
    }
    const roomID = v.integer(body.data.roomID, 'data.roomID', { min: 1, max: 0xffffffff });
    const transcriptionText = v.string(body.data.transcribation, 'data.transcribation', {
      min: 1,
      max: TRANSCRIPTION_MAX_CHARS,
    });
    const integration = await prisma.sessionIntegration.findUnique({
      where: {
        provider_mediaRoomExternalId: {
          provider: settings.integrations.mediaProvider,
          mediaRoomExternalId: String(roomID),
        },
      },
    });
    if (!integration) throw errors.notFound('MEDIA_ROOM_NOT_FOUND', 'Медиакомната не найдена');
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${integration.sessionId} FOR UPDATE`;
      const recordingJob = await tx.mediaJob.findFirst({
        where: { sessionId: integration.sessionId, kind: MediaJobKind.RECORDING },
        orderBy: { createdAt: 'desc' },
      });
      const existing = await tx.mediaJob.findFirst({
        where: { sessionId: integration.sessionId, kind: MediaJobKind.TRANSCRIPTION },
        orderBy: { createdAt: 'desc' },
      });
      if (existing?.status === MediaJobStatus.SUCCEEDED) {
        if (existing.transcriptionText === transcriptionText) return { duplicate: true };
        throw errors.conflict('CALLBACK_RESULT_CONFLICT', 'Транскрибация уже завершена с другим текстом');
      }
      if (existing?.status === MediaJobStatus.CANCELLED) {
        throw errors.conflict('CALLBACK_RESULT_CONFLICT', 'Задание транскрибации отменено');
      }
      const completedAt = now();
      if (existing) {
        await tx.mediaJob.update({
          where: { id: existing.id },
          data: {
            sourceJobId: existing.sourceJobId ?? recordingJob?.id ?? null,
            externalJobId: existing.externalJobId ?? String(roomID),
            status: MediaJobStatus.SUCCEEDED,
            transcriptionText,
            startedAt: existing.startedAt ?? completedAt,
            completedAt,
            lastError: null,
          },
        });
      } else {
        await tx.mediaJob.create({
          data: {
            sessionId: integration.sessionId,
            sourceJobId: recordingJob?.id ?? null,
            kind: MediaJobKind.TRANSCRIPTION,
            provider: settings.integrations.mediaProvider,
            externalJobId: String(roomID),
            idempotencyKey: `session:${integration.sessionId}:transcription:1`,
            status: MediaJobStatus.SUCCEEDED,
            transcriptionText,
            startedAt: completedAt,
            completedAt,
          },
        });
      }
      return { duplicate: false };
    });
    return {
      result: 'success',
      description: outcome.duplicate ? 'Текст транскрибации уже сохранён' : 'Текст транскрибации сохранён',
    };
  }

  async media(provider, body) {
    provider = v.string(provider, 'provider', { min: 1, max: 64 });
    const env = envelope(body, MEDIA_TYPES);
    const sessionId = v.id(body.sessionId, 'sessionId');
    if (body.result !== undefined)
      v.exact(body.result, ['externalJobId', 'storageKey', 'transcriptionText', 'error'], 'result');
    const resultData = {
      externalJobId: body.result?.externalJobId ?? body.externalJobId,
      storageKey: body.result?.storageKey ?? body.storageKey,
      transcriptionText: body.result?.transcriptionText,
      error: body.result?.error ?? body.error,
    };
    if (['room.ready', 'room.failed', 'room.closed'].includes(env.type))
      v.string(body.externalRoomId, 'externalRoomId', { min: 1, max: 128 });
    if (env.type.startsWith('recording.') || env.type.startsWith('transcription.')) v.uuid(body.jobId, 'jobId');
    const inbox = await beginInbox(`media:${provider}`, env, body, String(sessionId));
    if (inbox.duplicate && inbox.row.state === 'processed')
      return inbox.row.result ?? { accepted: true, duplicate: true };
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM prayer.inbox_events WHERE id = ${inbox.row.id}::uuid FOR UPDATE`;
      const lockedInbox = await tx.inboxEvent.findUnique({ where: { id: inbox.row.id } });
      if (lockedInbox.state === 'processed') return lockedInbox.result ?? { accepted: true, duplicate: true };
      const apply = async () => {
        const sessionRows =
          await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${sessionId} FOR UPDATE`;
        if (!sessionRows.length) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
        const session = await tx.prayerSession.findUnique({
          where: { id: sessionId },
          include: { approval: true, integration: true },
        });
        if (env.type.startsWith('room.')) {
          if (!session.integration || session.integration.provider !== provider)
            throw errors.conflict('CALLBACK_TARGET_MISMATCH', 'Комната не принадлежит сессии');
          if (
            session.integration.mediaRoomExternalId &&
            session.integration.mediaRoomExternalId !== body.externalRoomId
          )
            throw errors.conflict('CALLBACK_TARGET_MISMATCH', 'Комната не принадлежит сессии');
        }
        if (env.type === 'room.ready') {
          if (
            session.status === SessionStatus.LIVE &&
            session.integration.status === MediaRoomStatus.READY &&
            session.integration.mediaRoomExternalId === body.externalRoomId
          ) {
            return { accepted: true, state: 'live', duplicateResult: true };
          }
          await tx.sessionIntegration.update({
            where: { sessionId },
            data: { mediaRoomExternalId: body.externalRoomId, status: MediaRoomStatus.READY, lastError: null },
          });
          const valid =
            session.status === SessionStatus.SCHEDULED &&
            [ApprovalStatus.APPROVED, ApprovalStatus.WAIVED].includes(session.approval.status) &&
            session.plannedAt <= now() &&
            now() < session.plannedEndAt;
          if (valid) {
            const started = await tx.prayerSession.update({
              where: { id: sessionId },
              data: { status: SessionStatus.LIVE, startedAt: now() },
            });
            await realtime(tx, session, 'session.started');
            await enqueueDomainEvent(
              tx,
              started,
              'prayer.session.started.v1',
              `event:session:${started.id}:revision:${started.contentRevision}:started`,
              { startedAt: started.startedAt },
            );
            await notifySessionStarted(tx, started);
            if (session.recordingRequested) {
              const job = await tx.mediaJob.upsert({
                where: { idempotencyKey: `session:${sessionId}:recording:1` },
                create: {
                  sessionId,
                  kind: MediaJobKind.RECORDING,
                  provider,
                  idempotencyKey: `session:${sessionId}:recording:1`,
                },
                update: {},
              });
              await enqueue(tx, {
                sessionId,
                topic: 'prayer.media.record',
                key: `media-job:${job.id}:record`,
                payload: { sessionId: String(sessionId), jobId: job.id },
              });
            }
            return { accepted: true, state: 'live' };
          }
          await tx.sessionIntegration.update({ where: { sessionId }, data: { status: MediaRoomStatus.CLOSING } });
          await enqueue(tx, {
            sessionId,
            topic: 'prayer.media.close',
            key: `session:${sessionId}:late-room:${env.eventId}`,
            payload: { sessionId: String(sessionId), reason: 'late_room_ready' },
          });
          return { accepted: true, state: 'closing' };
        }
        if (env.type === 'room.failed') {
          await tx.sessionIntegration.update({
            where: { sessionId },
            data: {
              mediaRoomExternalId: body.externalRoomId,
              status: MediaRoomStatus.FAILED,
              lastError: String(resultData.error ?? 'provider_failed').slice(0, 2000),
            },
          });
          return { accepted: true, state: 'failed' };
        }
        if (env.type === 'room.closed') {
          if (session.status === SessionStatus.LIVE) {
            const ended = await tx.prayerSession.update({
              where: { id: sessionId },
              data: { status: SessionStatus.FINISHED, endedAt: now() },
            });
            await tx.sessionConnection.updateMany({
              where: { sessionId, disconnectedAt: null },
              data: { disconnectedAt: now(), disconnectReason: 'provider_room_closed' },
            });
            await closeGuestConnections(tx, sessionId, 'provider_room_closed');
            await realtime(tx, session, 'session.finished');
            await enqueueDomainEvent(
              tx,
              ended,
              'prayer.session.ended.v1',
              `event:session:${ended.id}:revision:${ended.contentRevision}:ended`,
              { endedAt: ended.endedAt },
            );
          }
          await tx.sessionIntegration.update({
            where: { sessionId },
            data: { mediaRoomExternalId: body.externalRoomId, status: MediaRoomStatus.CLOSED, lastError: null },
          });
          return { accepted: true, state: 'closed' };
        }
        const job = await tx.mediaJob.findUnique({ where: { id: body.jobId } });
        if (
          !job ||
          job.sessionId !== sessionId ||
          job.provider !== provider ||
          job.kind !== (env.type.startsWith('recording.') ? MediaJobKind.RECORDING : MediaJobKind.TRANSCRIPTION)
        )
          throw errors.conflict('CALLBACK_TARGET_MISMATCH', 'Задание не принадлежит сессии');
        const succeeded = env.type.endsWith('.succeeded');
        const wanted = succeeded ? MediaJobStatus.SUCCEEDED : MediaJobStatus.FAILED;
        if (succeeded && env.type === 'recording.succeeded') {
          resultData.storageKey = v.string(resultData.storageKey, 'result.storageKey', { min: 1, max: 2048 });
        }
        if (succeeded && env.type === 'transcription.succeeded') {
          resultData.transcriptionText = v.string(resultData.transcriptionText, 'result.transcriptionText', {
            min: 1,
            max: TRANSCRIPTION_MAX_CHARS,
          });
        }
        if ([MediaJobStatus.SUCCEEDED, MediaJobStatus.FAILED].includes(job.status)) {
          if (job.status === wanted) {
            if (
              succeeded &&
              ((job.kind === MediaJobKind.RECORDING &&
                job.resultStorageKey &&
                job.resultStorageKey !== resultData.storageKey) ||
                (job.kind === MediaJobKind.TRANSCRIPTION &&
                  job.transcriptionText &&
                  job.transcriptionText !== resultData.transcriptionText))
            ) {
              throw errors.conflict('CALLBACK_RESULT_CONFLICT', 'Финальный результат противоречит принятому');
            }
            return { accepted: true, duplicateResult: true };
          }
          throw errors.conflict('CALLBACK_RESULT_CONFLICT', 'Финальный результат противоречит принятому');
        }
        await tx.mediaJob.update({
          where: { id: job.id },
          data: {
            status: wanted,
            externalJobId: resultData.externalJobId ?? job.externalJobId,
            completedAt: now(),
            lastError: succeeded ? null : String(resultData.error ?? 'provider_failed').slice(0, 2000),
            resultStorageKey: job.kind === MediaJobKind.RECORDING ? (resultData.storageKey ?? null) : null,
            transcriptionText: job.kind === MediaJobKind.TRANSCRIPTION ? (resultData.transcriptionText ?? null) : null,
          },
        });
        if (env.type === 'recording.succeeded' && session.transcriptionRequested) {
          await ensureTranscriptionJob(tx, {
            sessionId,
            sourceJobId: job.id,
            provider,
            externalJobId: resultData.externalJobId ?? job.externalJobId,
            recordingPath: resultData.storageKey,
          });
        }
        return { accepted: true, jobStatus: succeeded ? 'succeeded' : 'failed' };
      };
      const outcome = await apply();
      await tx.inboxEvent.update({
        where: { id: inbox.row.id },
        data: { state: 'processed', processedAt: now(), result: outcome },
      });
      return outcome;
    });
    return result;
  }

  async identity(body) {
    const env = envelope(body, IDENTITY_TYPES);
    const userId = v.id(body.userId, 'userId');
    const version = v.id(body.version, 'version');
    const inbox = await beginInbox('identity', env, body, String(userId), version);
    if (inbox.duplicate && inbox.row.state === 'processed')
      return inbox.row.result ?? { accepted: true, duplicate: true };
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM prayer.inbox_events WHERE id = ${inbox.row.id}::uuid FOR UPDATE`;
      const lockedInbox = await tx.inboxEvent.findUnique({ where: { id: inbox.row.id } });
      if (lockedInbox.state === 'processed') return lockedInbox.result ?? { accepted: true, duplicate: true };
      const apply = async () => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${userId})`;
        const current = await tx.identitySubjectState.findUnique({ where: { userId } });
        if (current && current.version >= version) return { accepted: true, stale: true };
        const { blocked, deleted } = nextIdentityState(env.type, current);
        await tx.identitySubjectState.upsert({
          where: { userId },
          create: { userId, version, blocked, deleted, occurredAt: env.occurredAt },
          update: { version, blocked, deleted, occurredAt: env.occurredAt },
        });
        if (blocked) {
          await tx.sessionConnection.updateMany({
            where: { userId, disconnectedAt: null },
            data: { disconnectedAt: now(), disconnectReason: deleted ? 'account_deleted' : 'account_blocked' },
          });
          const hosted = await tx.prayerSession.findMany({
            where: {
              createdByUserId: userId,
              deletedAt: null,
              status: { in: [SessionStatus.DRAFT, SessionStatus.SCHEDULED, SessionStatus.LIVE] },
            },
          });
          for (const session of hosted) {
            if (session.status === SessionStatus.LIVE) {
              const ended = await tx.prayerSession.update({
                where: { id: session.id },
                data: { status: SessionStatus.FINISHED, endedAt: now() },
              });
              await closeGuestConnections(tx, session.id, deleted ? 'host_deleted' : 'host_blocked');
              await enqueue(tx, {
                sessionId: session.id,
                topic: 'prayer.media.close',
                key: `session:${session.id}:identity:${version}:close`,
                payload: { sessionId: String(session.id), reason: deleted ? 'host_deleted' : 'host_blocked' },
              });
              await realtime(tx, session, 'session.finished');
              await enqueueDomainEvent(
                tx,
                ended,
                'prayer.session.ended.v1',
                `event:session:${ended.id}:revision:${ended.contentRevision}:ended`,
                { endedAt: ended.endedAt },
              );
            } else {
              const cancelled = await tx.prayerSession.update({
                where: { id: session.id },
                data: {
                  status: SessionStatus.CANCELLED,
                  cancelledAt: now(),
                  cancellationReason: deleted ? 'host_deleted' : 'host_blocked',
                },
              });
              await enqueueDomainEvent(
                tx,
                cancelled,
                'prayer.session.cancelled.v1',
                `event:session:${cancelled.id}:revision:${cancelled.contentRevision}:cancelled`,
                { reasonCode: 'moderation' },
              );
            }
          }
          const memberships = await tx.sessionMember.findMany({
            where: { userId, status: SessionMemberStatus.ACTIVE, role: { not: 'HOST' } },
          });
          for (const member of memberships) {
            const updated = await tx.sessionMember.update({
              where: { sessionId_userId: { sessionId: member.sessionId, userId } },
              data: { status: SessionMemberStatus.LEFT, leftAt: now() },
            });
            await enqueue(tx, {
              sessionId: member.sessionId,
              topic: 'prayer.media.access_changed',
              key: `session:${member.sessionId}:identity:${userId}:version:${version}`,
              payload: {
                sessionId: String(member.sessionId),
                userId: String(userId),
                accessVersion: String(updated.mediaAccessVersion),
                status: 'left',
              },
            });
          }
        }
        return { accepted: true, stale: false };
      };
      const outcome = await apply();
      await tx.inboxEvent.update({
        where: { id: inbox.row.id },
        data: { state: 'processed', processedAt: now(), result: outcome },
      });
      return outcome;
    });
    return result;
  }
}
module.exports = { CallbackService, callbackService: new CallbackService(), IDENTITY_TYPES, nextIdentityState };
