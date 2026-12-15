const { ensureTranscriptionJob } = require('../services/transcription-job');
const { ApprovalStatus, SessionStatus, SessionUrgency, DeliveryStatus, MediaRoomStatus } = require('@prisma/client');
const { media } = require('../integrations/media');
const { content } = require('../integrations/content');
const { logger } = require('../config/logger');
const settings = require('../config/settings');
const { prisma, withActor } = require('../api/models');
const { community } = require('../integrations/community');
const { enqueue, realtime, enqueueDomainEvent, enqueueStorageDeletion } = require('../services/outbox');
const { closeGuestConnections, enqueueRevoke, recordGuestExpiration } = require('../services/guest-service');
const { recordOperationalMetric } = require('../middleware/metrics');

const now = () => new Date();
const AUTOMATIC_LOOKAHEAD_MS = 10 * 60 * 1000;

function localDateParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number.parseInt(part.value, 10)]),
  );
}

function calendarDate(parts, dayOffset = 0) {
  const value = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset));
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() };
}

function weekday(parts) {
  const day = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  return day === 0 ? 7 : day;
}

function zonedDateTimeToUtc(parts, timezone) {
  const target = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
  let result = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = localDateParts(new Date(result), timezone);
    const actualValue = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    const delta = target - actualValue;
    result += delta;
    if (delta === 0) break;
  }
  return new Date(result);
}

function automaticScheduleKey(groupId, windowId, plannedAt) {
  return `community:${groupId}:window:${windowId}:start:${plannedAt.toISOString()}`;
}

// Unchanged groups retain the same object between deltas. Reuse timezone
// calculations while still checking the moving ten-minute window every minute.
const forecasts = new WeakMap();
function forecast(config, time) {
  const hour = 3600000;
  let cached = forecasts.get(config);
  if (!cached || time < cached.from || time - cached.from >= hour) {
    cached = { from: time, windows: automaticOccurrences(config, time, hour + AUTOMATIC_LOOKAHEAD_MS) };
    forecasts.set(config, cached);
  }
  return cached.windows.filter(
    (slot) => slot.plannedEndAt > time && slot.plannedAt.getTime() <= time.getTime() + AUTOMATIC_LOOKAHEAD_MS,
  );
}

function automaticOccurrences(config, currentTime = now(), horizon = AUTOMATIC_LOOKAHEAD_MS) {
  const dates = new Map();
  for (const offset of [-1, 0, 1]) {
    const parts = localDateParts(new Date(currentTime.getTime() + offset * 86400000), config.timezone);
    const date = calendarDate(parts);
    dates.set(`${date.year}-${date.month}-${date.day}`, date);
  }
  const occurrences = [];
  for (const date of dates.values()) {
    for (const window of config.windows ?? []) {
      if (Number(window.weekday) !== weekday(date)) continue;
      const startMinute = Number(window.startMinute);
      const endMinute = Number(window.endMinute);
      const startAt = zonedDateTimeToUtc(
        { ...date, hour: Math.floor(startMinute / 60), minute: startMinute % 60 },
        config.timezone,
      );
      const endDate = endMinute === 1440 ? calendarDate(date, 1) : date;
      const endAt = zonedDateTimeToUtc(
        {
          ...endDate,
          hour: endMinute === 1440 ? 0 : Math.floor(endMinute / 60),
          minute: endMinute === 1440 ? 0 : endMinute % 60,
        },
        config.timezone,
      );
      if (endAt <= currentTime || startAt.getTime() > currentTime.getTime() + horizon) continue;
      occurrences.push({
        groupId: String(config.groupId),
        groupName: String(config.groupName),
        ownerUserId: String(config.ownerUserId),
        windowId: String(window.id),
        prayerTextId: window.prayerTextId == null ? null : String(window.prayerTextId),
        visibility: config.groupType === 'PUBLIC' ? 'PUBLIC' : 'INVITE_ONLY',
        label: window.label == null ? null : String(window.label),
        plannedAt: startAt,
        plannedEndAt: endAt,
        key: automaticScheduleKey(config.groupId, window.id, startAt),
      });
    }
  }
  return occurrences;
}

function matchesScheduledSession(occurrence, session) {
  return (
    occurrence?.key === session.automaticScheduleKey &&
    occurrence.visibility === session.visibility &&
    occurrence.ownerUserId === String(session.createdByUserId)
  );
}

async function cancelPendingAutomaticSession(session, database = prisma) {
  await database.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${session.id} FOR UPDATE`;
    if (!rows.length) return;
    const current = await tx.prayerSession.findUnique({ where: { id: session.id } });
    if (
      !current ||
      current.status !== SessionStatus.SCHEDULED ||
      current.automaticScheduleKey !== session.automaticScheduleKey
    )
      return;
    const cancelledAt = now();
    const cancelled = await tx.prayerSession.update({
      where: { id: current.id },
      data: {
        status: SessionStatus.CANCELLED,
        automaticScheduleKey: null,
        cancelledAt,
        cancellationReason: 'automatic_schedule_disabled_or_changed',
      },
    });
    await realtime(tx, cancelled, 'session.cancelled', { reason: 'schedule-change' });
    await enqueueDomainEvent(
      tx,
      cancelled,
      'prayer.session.cancelled.v1',
      `event:session:${cancelled.id}:revision:${cancelled.contentRevision}:cancelled`,
      { cancelledAt, reasonCode: 'schedule-change' },
    );
  });
}

// A media command may have waited in the outbox since the last scheduler pass.
async function confirmAutomaticStart(session, database = prisma) {
  if (!session?.automaticScheduleKey || session.status !== SessionStatus.SCHEDULED) return true;
  const [config] = await community.listAutomaticPrayerSchedules(session.communityId);
  if (config && automaticOccurrences(config).some((occurrence) => matchesScheduledSession(occurrence, session)))
    return true;
  await cancelPendingAutomaticSession(session, database);
  return false;
}

async function syncAutomaticCommunitySchedules() {
  const currentTime = now();
  const pending = await prisma.prayerSession.findMany({
    where: {
      automaticScheduleKey: { not: null },
      status: SessionStatus.SCHEDULED,
      plannedEndAt: { gt: currentTime },
    },
    select: {
      id: true,
      automaticScheduleKey: true,
      visibility: true,
      createdByUserId: true,
      communityId: true,
      status: true,
    },
  });
  const { items: configurations, full, changed, bytes } = await community.scheduleSnapshot();
  const occurrences = configurations.flatMap((config) => forecast(config, currentTime));
  logger.info(
    {
      groups: configurations.length,
      windows: configurations.reduce((n, c) => n + c.windows.length, 0),
      bytes,
      full,
      changed,
      elapsedMs: Date.now() - currentTime.getTime(),
    },
    'prayer_schedule_snapshot',
  );
  const expected = new Map(occurrences.map((occurrence) => [occurrence.key, occurrence]));
  for (const session of pending) {
    if (!matchesScheduledSession(expected.get(session.automaticScheduleKey), session))
      await confirmAutomaticStart(session);
  }

  const existing = new Set(
    (
      await prisma.prayerSession.findMany({
        where: {
          automaticScheduleKey: { in: [...expected.keys()] },
          OR: [{ cancellationReason: null }, { cancellationReason: { not: 'automatic_schedule_disabled_or_changed' } }],
        },
        select: { automaticScheduleKey: true },
      })
    ).map((row) => row.automaticScheduleKey),
  );
  const readyKeys = [];
  let failed = false;
  for (const occurrence of occurrences) {
    try {
      if (!existing.has(occurrence.key)) await ensureAutomaticSession(occurrence);
      readyKeys.push(occurrence.key);
    } catch (error) {
      failed = true;
      logger.error(
        { groupId: occurrence.groupId, windowId: occurrence.windowId, code: error.code },
        'automatic_prayer_schedule_failed',
      );
    }
  }
  if (readyKeys.length) await autoStartScheduled(prisma, readyKeys);
  if (failed) throw new Error('Some automatic prayer sessions could not be scheduled');
}

async function ensureAutomaticSession(occurrence) {
  const where = { automaticScheduleKey: occurrence.key };
  const snapshot = occurrence.prayerTextId ? await content.prayerSnapshot(occurrence.prayerTextId) : {};
  await withActor(occurrence.ownerUserId, async (tx) => {
    // All workers serialize this community/start, including a replacement of the same slot.
    const slot = 'community-prayer:' + occurrence.groupId + ':' + occurrence.plannedAt.toISOString();
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${slot}, 0))`;
    const current = await tx.prayerSession.findUnique({ where });
    if (current) {
      if (
        current.status !== SessionStatus.CANCELLED ||
        current.cancellationReason !== 'automatic_schedule_disabled_or_changed'
      )
        return;
      await tx.prayerSession.update({ where, data: { automaticScheduleKey: null } });
    }
    const alreadyStarted = await tx.prayerSession.findFirst({
      where: {
        communityId: BigInt(occurrence.groupId),
        plannedAt: occurrence.plannedAt,
        automaticScheduleWindowId: { not: null },
        status: { in: [SessionStatus.LIVE, SessionStatus.FINISHED] },
      },
    });
    if (alreadyStarted || occurrence.plannedEndAt <= now()) return;
    const fallbackName = `Молитва сообщества «${occurrence.groupName}»`;
    const name = (occurrence.label || snapshot.prayerNameSnapshot || fallbackName).slice(0, 150);
    const created = await tx.prayerSession.create({
      data: {
        createdByUserId: BigInt(occurrence.ownerUserId),
        communityId: BigInt(occurrence.groupId),
        ...snapshot,
        visibility: occurrence.visibility,
        automaticScheduleKey: occurrence.key,
        automaticScheduleWindowId: BigInt(occurrence.windowId),
        status: SessionStatus.SCHEDULED,
        name,
        description: `Автоматическая молитва по расписанию сообщества «${occurrence.groupName}».`,
        approvalRequired: false,
        plannedAt: occurrence.plannedAt,
        plannedEndAt: occurrence.plannedEndAt,
      },
    });
    await enqueueDomainEvent(
      tx,
      created,
      'prayer.session.scheduled.v1',
      `event:session:${created.id}:revision:${created.contentRevision}:scheduled`,
      { plannedAt: created.plannedAt, plannedEndAt: created.plannedEndAt },
    );
  });
}
async function recoverLeases() {
  await prisma.outboxEvent.updateMany({
    where: { status: DeliveryStatus.PROCESSING, lockedUntil: { lt: now() } },
    data: { status: DeliveryStatus.PENDING, lockedUntil: null, lockToken: null },
  });
}
async function cleanupPresence() {
  const cutoff = new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000);
  const expired = await prisma.sessionConnection.findMany({
    where: { disconnectedAt: null, lastSeenAt: { lt: cutoff } },
    take: 500,
  });
  for (const connection of expired)
    await prisma.$transaction(async (tx) => {
      const changed = await tx.sessionConnection.updateMany({
        where: { id: connection.id, disconnectedAt: null, lastSeenAt: { lt: cutoff } },
        data: { disconnectedAt: now(), disconnectReason: 'heartbeat_timeout' },
      });
      if (changed.count && media.capabilities.revokeConnection)
        await enqueue(tx, {
          sessionId: connection.sessionId,
          topic: 'prayer.media.connection_revoked',
          key: `connection:${connection.id}:heartbeat-timeout`,
          payload: { sessionId: String(connection.sessionId), connectionId: connection.id },
        });
    });
  const expiredGuests = await prisma.guestConnection.findMany({
    where: { disconnectedAt: null, lastSeenAt: { lt: cutoff } },
    take: 500,
  });
  for (const connection of expiredGuests)
    await prisma.$transaction(async (tx) => {
      const rows =
        await tx.$queryRaw`SELECT id FROM prayer.guest_connections WHERE id = ${connection.id}::uuid AND disconnected_at IS NULL AND last_seen_at < ${cutoff} FOR UPDATE SKIP LOCKED`;
      if (rows.length) {
        await enqueueRevoke(tx, connection, 'heartbeat_timeout');
        await recordGuestExpiration(tx);
      }
    });
}
async function expireApprovals() {
  const rows = await prisma.sessionApproval.findMany({
    where: { status: ApprovalStatus.PENDING, expiresAt: { lte: now() } },
    take: 100,
  });
  for (const item of rows)
    await prisma.$transaction(async (tx) => {
      const locked =
        await tx.$queryRaw`SELECT session_id FROM prayer.session_approvals WHERE session_id = ${item.sessionId} FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return;
      const current = await tx.sessionApproval.findUnique({
        where: { sessionId: item.sessionId },
        include: { session: true },
      });
      if (current.status !== ApprovalStatus.PENDING || current.expiresAt > now()) return;
      await tx.sessionApproval.update({
        where: { sessionId: item.sessionId },
        data: { status: ApprovalStatus.EXPIRED, reviewedAt: now(), reason: 'approval_timeout' },
      });
      if (current.session.status === SessionStatus.SCHEDULED)
        await tx.prayerSession.update({
          where: { id: item.sessionId },
          data: { status: SessionStatus.CANCELLED, cancelledAt: now(), cancellationReason: 'approval_timeout' },
        });
      if (current.session.status === SessionStatus.SCHEDULED) {
        const cancelled = await tx.prayerSession.findUnique({ where: { id: item.sessionId } });
        await enqueueDomainEvent(
          tx,
          cancelled,
          'prayer.session.cancelled.v1',
          `event:session:${item.sessionId}:revision:${cancelled.contentRevision}:cancelled`,
          { reasonCode: 'technical' },
        );
      }
      await enqueue(tx, {
        sessionId: item.sessionId,
        recipientUserId: current.session.createdByUserId,
        topic: 'prayer.notification.approval_decided',
        key: `session:${item.sessionId}:request:${current.requestNumber}:expired`,
        payload: {
          sessionId: String(item.sessionId),
          contentRevision: current.session.contentRevision,
          decision: 'expired',
          requestNumber: current.requestNumber,
          reason: current.reason ?? 'approval_timeout',
        },
      });
    });
}
async function autoStartScheduled(database = prisma, automaticKeys = null) {
  const currentTime = now();
  const sessions = await database.prayerSession.findMany({
    where: {
      status: SessionStatus.SCHEDULED,
      ...(automaticKeys ? { automaticScheduleKey: { in: automaticKeys } } : {}),
      urgency: { not: SessionUrgency.SOS },
      plannedAt: { lte: currentTime },
      plannedEndAt: { gt: currentTime },
      approval: { status: { in: [ApprovalStatus.APPROVED, ApprovalStatus.WAIVED] } },
    },
    select: { id: true },
    take: 100,
  });
  for (const session of sessions)
    await database.$transaction(async (tx) => {
      const rows =
        await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${session.id} FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return;
      const current = await tx.prayerSession.findUnique({
        where: { id: session.id },
        include: { approval: true, integration: true },
      });
      const startTime = now();
      if (
        !current ||
        current.status !== SessionStatus.SCHEDULED ||
        ![ApprovalStatus.APPROVED, ApprovalStatus.WAIVED].includes(current.approval?.status) ||
        current.plannedAt > startTime ||
        current.plannedEndAt <= startTime
      )
        return;
      if (
        ['CREATING', 'READY'].includes(current.integration?.status) &&
        current.integration.mediaRoomExternalId &&
        current.integration.mediaCredentials
      ) {
        await enqueue(tx, {
          sessionId: current.id,
          topic: 'prayer.media.reconcile',
          key: `session:${current.id}:revision:${current.contentRevision}:activate-prepared`,
          payload: {
            sessionId: String(current.id),
            reason: 'activate_prepared_room',
          },
        });
        return;
      }
      if (['CREATING', 'READY'].includes(current.integration?.status)) {
        await tx.sessionIntegration.upsert({
          where: { sessionId: current.id },
          create: {
            sessionId: current.id,
            provider: settings.integrations.mediaProvider,
            status: MediaRoomStatus.CREATING,
          },
          update: {
            provider: settings.integrations.mediaProvider,
            status: MediaRoomStatus.CREATING,
            lastError: null,
          },
        });
        await enqueue(tx, {
          sessionId: current.id,
          topic: 'prayer.media.prepare',
          key: `session:${current.id}:revision:${current.contentRevision}:${current.automaticScheduleKey ? 'prepare' : 'prepare-recovery'}`,
          payload: {
            sessionId: String(current.id),
            contentRevision: current.contentRevision,
            plannedAt: current.plannedAt,
            plannedEndAt: current.plannedEndAt,
            automatic: true,
            recovery: true,
          },
        });
        return;
      }
      await tx.sessionIntegration.upsert({
        where: { sessionId: current.id },
        create: {
          sessionId: current.id,
          provider: settings.integrations.mediaProvider,
          status: MediaRoomStatus.CREATING,
        },
        update: {
          provider: settings.integrations.mediaProvider,
          status: MediaRoomStatus.CREATING,
          lastError: null,
        },
      });
      await enqueue(tx, {
        sessionId: current.id,
        topic: 'prayer.media.prepare',
        key: `session:${current.id}:revision:${current.contentRevision}:prepare`,
        payload: {
          sessionId: String(current.id),
          contentRevision: current.contentRevision,
          plannedAt: current.plannedAt,
          plannedEndAt: current.plannedEndAt,
          automatic: true,
        },
      });
    });
}
async function deadlines() {
  const sessions = await prisma.prayerSession.findMany({
    where: { plannedEndAt: { lte: now() }, status: { in: [SessionStatus.SCHEDULED, SessionStatus.LIVE] } },
    take: 100,
  });
  for (const session of sessions)
    await prisma.$transaction(async (tx) => {
      const rows =
        await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${session.id} FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return;
      const current = await tx.prayerSession.findUnique({ where: { id: session.id } });
      if (!current || current.plannedEndAt > now()) return;
      if (current.status === SessionStatus.LIVE) {
        const ended = await tx.prayerSession.update({
          where: { id: current.id },
          data: { status: SessionStatus.FINISHED, endedAt: now() },
        });
        await tx.sessionConnection.updateMany({
          where: { sessionId: current.id, disconnectedAt: null },
          data: { disconnectedAt: now(), disconnectReason: 'planned_end' },
        });
        await closeGuestConnections(tx, current.id, 'planned_end');
        await realtime(tx, current, 'session.finished');
        await enqueueDomainEvent(
          tx,
          ended,
          'prayer.session.ended.v1',
          `event:session:${ended.id}:revision:${ended.contentRevision}:ended`,
          { endedAt: ended.endedAt },
        );
      } else if (current.status === SessionStatus.SCHEDULED) {
        const cancelled = await tx.prayerSession.update({
          where: { id: current.id },
          data: { status: SessionStatus.CANCELLED, cancelledAt: now(), cancellationReason: 'start_window_expired' },
        });
        await enqueueDomainEvent(
          tx,
          cancelled,
          'prayer.session.cancelled.v1',
          `event:session:${cancelled.id}:revision:${cancelled.contentRevision}:cancelled`,
          { reasonCode: 'schedule-change' },
        );
      }
      await enqueue(tx, {
        sessionId: current.id,
        topic: 'prayer.media.close',
        key: `session:${current.id}:deadline`,
        payload: {
          sessionId: String(current.id),
          reason: current.status === SessionStatus.LIVE ? 'planned_end' : 'start_window_expired',
        },
      });
    });
}
async function reminders(database = prisma) {
  const from = now();
  const to = new Date(Date.now() + 5 * 60000);
  const sessions = await database.prayerSession.findMany({
    where: {
      status: SessionStatus.SCHEDULED,
      plannedAt: { gt: from, lte: to },
      approval: { status: { in: [ApprovalStatus.APPROVED, ApprovalStatus.WAIVED] } },
    },
    include: { likes: true },
  });
  for (const session of sessions)
    await database.$transaction(async (tx) => {
      const recipients = new Set([String(session.createdByUserId), ...session.likes.map((x) => String(x.userId))]);
      for (const recipient of recipients) {
        const owner = recipient === String(session.createdByUserId);
        const notificationKey = `session:${session.id}:revision:${session.contentRevision}:reminder5:user:${recipient}`;
        await tx.inAppNotification.upsert({
          where: { deduplicationKey: notificationKey },
          update: {},
          create: {
            recipientUserId: BigInt(recipient),
            type: 'prayer.session-reminder',
            title: owner ? 'Ваша молитва скоро начнётся' : 'Скоро начнётся молитва',
            body: owner
              ? `Ваша молитва «${session.name}» начнётся через 5 минут.`
              : `Молитва «${session.name}», на которую вы подписались, начнётся через 5 минут.`,
            actionUrl: `/sessions/${session.id}`,
            payload: {
              sessionId: String(session.id),
              contentRevision: session.contentRevision,
              plannedAt: session.plannedAt,
              audience: owner ? 'owner' : 'interested',
            },
            deduplicationKey: notificationKey,
            expiresAt: new Date(session.plannedAt.getTime() + 30 * 86400000),
          },
        });
        await enqueue(tx, {
          sessionId: session.id,
          recipientUserId: BigInt(recipient),
          topic: 'prayer.notification.reminder',
          key: notificationKey,
          payload: {
            sessionId: String(session.id),
            contentRevision: session.contentRevision,
            plannedAt: session.plannedAt,
          },
        });
      }
    });
}
// Older reconciliation runs could mark a transcript running without ever publishing its request.
async function recoverUnsentTranscriptions(cutoff) {
  const orphaned = await prisma.$queryRaw`
    SELECT j.id, j.session_id AS "sessionId"
    FROM prayer.media_jobs j
    JOIN prayer.media_jobs r ON r.id = j.source_job_id AND r.session_id = j.session_id
    JOIN prayer.prayer_sessions s ON s.id = j.session_id
    WHERE j.kind = 'transcription' AND j.status = 'running' AND j.attempt_count = 0
      AND j.updated_at < ${cutoff} AND s.deleted_at IS NULL AND s.transcription_requested
      AND r.kind = 'recording' AND r.status = 'succeeded' AND r.result_storage_key ~ '^/getRecord/[^/]+$'
      AND NOT EXISTS (SELECT 1 FROM prayer.outbox o
        WHERE o.deduplication_key = 'transcription-job:' || j.id::text || ':requested:v1')
    ORDER BY j.updated_at, j.id LIMIT 50`;
  for (const { id, sessionId } of orphaned) {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${sessionId} FOR UPDATE`;
      const job = await tx.mediaJob.findUnique({ where: { id }, include: { sourceJob: true, session: true } });
      if (
        !job ||
        job.status !== 'RUNNING' ||
        job.updatedAt >= cutoff ||
        job.session.deletedAt ||
        !job.session.transcriptionRequested ||
        job.sourceJob?.status !== 'SUCCEEDED'
      )
        return;
      await ensureTranscriptionJob(tx, {
        sessionId,
        sourceJobId: job.sourceJobId,
        provider: job.provider,
        externalJobId: job.externalJobId,
        recordingPath: job.sourceJob.resultStorageKey,
      });
    });
  }
}

async function reconcileMedia() {
  const cutoff = new Date(Date.now() - 60000);
  const rooms = await prisma.sessionIntegration.findMany({
    where: {
      updatedAt: { lt: cutoff },
      status: { in: ['CREATING', 'CLOSING', 'FAILED'] },
      session: { deletedAt: null },
    },
    take: 100,
  });
  const bucket = Math.floor(Date.now() / 60000);
  for (const room of rooms) {
    try {
      await prisma.outboxEvent.create({
        data: {
          sessionId: room.sessionId,
          topic: 'prayer.media.reconcile',
          deduplicationKey: `session:${room.sessionId}:reconcile:auto:${bucket}`,
          payload: { version: 1, sessionId: String(room.sessionId), reason: 'scheduled_reconciliation' },
        },
      });
    } catch (error) {
      if (error.code !== 'P2002') throw error;
    }
  }
  const jobs = await prisma.mediaJob.findMany({
    where: {
      kind: 'RECORDING',
      OR: [{ status: 'RUNNING' }, { status: 'QUEUED', externalJobId: { not: null } }],
      updatedAt: { lt: cutoff },
    },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: 100,
  });
  for (const job of jobs) {
    try {
      await prisma.outboxEvent.create({
        data: {
          sessionId: job.sessionId,
          topic: 'prayer.media.job_reconcile',
          deduplicationKey: `media-job:${job.id}:reconcile:${bucket}`,
          payload: { version: 1, sessionId: String(job.sessionId), jobId: job.id },
        },
      });
    } catch (error) {
      if (error.code !== 'P2002') throw error;
    }
  }
  await recoverUnsentTranscriptions(cutoff);
}
async function cleanupOrphanAssets() {
  const cutoff = new Date(Date.now() - 24 * 3600000);
  const assets = await prisma.asset.findMany({
    where: { createdAt: { lt: cutoff }, sessions: { none: {} } },
    take: 100,
  });
  for (const asset of assets) {
    const removed = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw`SELECT id FROM prayer.assets WHERE id = ${asset.id} FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return false;
      const linked = await tx.prayerSession.count({ where: { coverAssetId: asset.id } });
      if (linked) return false;
      await enqueueStorageDeletion(tx, asset.storageKey, `asset:${asset.id}:orphan`, asset.id);
      return true;
    });
    if (!removed) continue;
  }
  await prisma.rateLimitBucket.deleteMany({ where: { expiresAt: { lt: now() } } });
  await prisma.inAppNotification.deleteMany({ where: { expiresAt: { lt: now() } } });
  await prisma.apiCommand.deleteMany({ where: { expiresAt: { lt: now() } } });
  const admissionCutoff = new Date(Date.now() - settings.runtime.guestAdmissionRetentionSeconds * 1000);
  const expiredAdmissions = await prisma.guestAdmission.findMany({
    where: {
      expiresAt: { lt: admissionCutoff },
      connections: { none: { disconnectedAt: null } },
    },
    select: { id: true },
    take: 500,
  });
  if (expiredAdmissions.length)
    await prisma.$transaction(async (tx) => {
      const ids = expiredAdmissions.map((item) => item.id);
      await tx.guestConnection.deleteMany({ where: { admissionId: { in: ids }, disconnectedAt: { not: null } } });
      await tx.guestAdmission.deleteMany({ where: { id: { in: ids }, connections: { none: {} } } });
    });
}

async function cleanupUploads() {
  const rows = await prisma.assetUploadSession.findMany({
    where: { status: { in: ['pending', 'processing', 'failed'] }, expiresAt: { lte: now() } },
    take: 100,
  });
  for (const upload of rows) {
    try {
      await prisma.$transaction(async (tx) => {
        const changed = await tx.assetUploadSession.updateMany({
          where: { id: upload.id, status: { in: ['pending', 'processing', 'failed'] }, expiresAt: { lte: now() } },
          data: { status: 'expired' },
        });
        if (changed.count) await enqueueStorageDeletion(tx, upload.objectKey, `upload:${upload.id}:expired`);
      });
    } catch {
      recordOperationalMetric('cleanup_errors');
      throw new Error('Upload cleanup failed');
    }
  }
}
module.exports = {
  recoverLeases,
  cleanupPresence,
  expireApprovals,
  syncAutomaticCommunitySchedules,
  autoStartScheduled,
  deadlines,
  reminders,
  reconcileMedia,
  recoverUnsentTranscriptions,
  cleanupOrphanAssets,
  cleanupUploads,
  automaticOccurrences,
  confirmAutomaticStart,
};
