const {
  SessionVisibility,
  SessionFormat,
  SessionUrgency,
  SessionStatus,
  ApprovalStatus,
  SessionMemberStatus,
  MessageStatus,
  MediaJobKind,
  MediaJobStatus,
} = require('@prisma/client');
const settings = require('../config/settings');
const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { encodeCursor, decodeCursor, limit } = require('../utils/cursor');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { identity } = require('../integrations/identity');
const { media } = require('../integrations/media');
const { presenceBySession, presenceForSession } = require('./presence-service');
const { enumMap, asId, sessionInclude, canDeleteSession, canStartSession } = require('./session-rules');

function createCursorWhere(cursor, field = 'id') {
  if (!cursor) return {};
  return { [field]: { lt: asId(cursor.id, 'cursor') } };
}

function page(rows, pageSize, map) {
  const more = rows.length > pageSize;
  const kept = more ? rows.slice(0, pageSize) : rows;
  const last = kept.at(-1);
  return { data: kept.map(map), nextCursor: more && last ? encodeCursor({ id: String(last.id) }) : null };
}

async function listReviewers(query, auth) {
  const q = query.q === undefined ? undefined : v.string(query.q, 'q', { min: 1, max: 150 });
  const rows = await identity.availableReviewers({ q, page: 1, limit: 100 });
  return rows
    .filter((candidate) => String(candidate.id) !== auth.userId)
    .map((candidate) => ({
      id: String(candidate.id),
      accountKind: String(candidate.accountKind || '').toLowerCase(),
      displayName: candidate.profile?.displayName || 'Священнослужитель',
      dioceseId: candidate.profile?.dioceseId ? String(candidate.profile.dioceseId) : null,
    }));
}

function applyCatalogFilters(where, query, own = false) {
  if (query.categoryId) where.prayerCategoryId = asId(query.categoryId, 'categoryId');
  if (query.prayerTextId) where.prayerTextId = asId(query.prayerTextId, 'prayerTextId');
  if (query.communityId) where.communityId = asId(query.communityId, 'communityId');
  if (query.q) {
    const q = v.string(query.q, 'q', { min: 1, max: 150 }).replace(/[\\%_]/g, '\\$&');
    const contains = { contains: q, mode: 'insensitive' };
    where.OR = [
      { name: contains },
      { ...(own ? {} : { visibility: SessionVisibility.PUBLIC }), description: contains },
      { prayerNameSnapshot: contains },
      { prayerCategoryNameSnapshot: contains },
    ];
  }
}

async function listSessions(query, auth) {
  const take = limit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const statuses = query.status
    ? String(query.status)
        .split(',')
        .map((x) => v.enumeration(x, ['scheduled', 'live', 'finished'], 'status').toUpperCase())
    : [SessionStatus.SCHEDULED, SessionStatus.LIVE];
  const visibility = query.visibility ? enumMap(query.visibility, SessionVisibility, 'visibility') : undefined;
  const where = {
    deletedAt: null,
    status: { in: statuses },
    ...createCursorWhere(cursor),
    ...(!auth
      ? { visibility: SessionVisibility.PUBLIC }
      : visibility
        ? { visibility }
        : { visibility: SessionVisibility.PUBLIC }),
  };
  if (visibility === SessionVisibility.INVITE_ONLY) {
    if (!auth) return { data: [], nextCursor: null };
    where.members = {
      some: { userId: BigInt(auth.userId), status: { in: [SessionMemberStatus.ACTIVE, SessionMemberStatus.LEFT] } },
    };
  }
  if (query.format) where.format = enumMap(query.format, SessionFormat, 'format');
  if (query.urgency) where.urgency = enumMap(query.urgency, SessionUrgency, 'urgency');
  applyCatalogFilters(where, query);
  if (query.from || query.to)
    where.plannedAt = {
      ...(query.from ? { gte: v.date(query.from, 'from') } : {}),
      ...(query.to ? { lte: v.date(query.to, 'to') } : {}),
    };
  if (cursor?.plannedAt === null) {
    // PostgreSQL sorts undated sessions first for plannedAt DESC.
    where.AND = [{ OR: [{ plannedAt: null, id: where.id }, { plannedAt: { not: null } }] }];
    delete where.id;
  } else if (cursor?.plannedAt) {
    const point = v.date(cursor.plannedAt, 'cursor');
    where.AND = [{ OR: [{ plannedAt: { lt: point } }, { plannedAt: point, id: { lt: asId(cursor.id, 'cursor') } }] }];
    delete where.id;
  }
  const rows = await prisma.prayerSession.findMany({
    where,
    include: {
      approval: true,
      ...(auth ? { likes: { where: { userId: BigInt(auth.userId) }, select: { userId: true }, take: 1 } } : {}),
      _count: {
        select: {
          likes: true,
        },
      },
    },
    orderBy: [{ plannedAt: 'desc' }, { id: 'desc' }],
    take: take + 1,
  });
  const presence = await presenceBySession(rows.map((row) => row.id));
  const withPresence = rows.map((row) => ({
    ...row,
    ...presence.get(row.id.toString()),
  }));
  const mapped = withPresence.map((row) => (auth ? presenters.sessionCard(row) : presenters.publicSessionCard(row)));
  return {
    data: mapped.slice(0, take),
    nextCursor:
      rows.length > take
        ? encodeCursor({ id: String(rows[take - 1].id), plannedAt: rows[take - 1].plannedAt?.toISOString() ?? null })
        : null,
  };
}

async function mine(query, auth) {
  const take = limit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const userId = BigInt(auth.userId);
  const scope = v.enumeration(query.scope ?? 'created', ['created', 'member', 'attended', 'interested'], 'scope');
  const where = { deletedAt: null };
  if (scope === 'created') where.createdByUserId = userId;
  if (scope === 'member') where.members = { some: { userId } };
  if (scope === 'attended') where.members = { some: { userId, connections: { some: {} } } };
  if (scope === 'interested') where.likes = { some: { userId } };
  applyCatalogFilters(where, query, scope === 'created');
  if (query.status) where.status = enumMap(query.status, SessionStatus, 'status');
  if (query.approvalStatus)
    where.approval = { status: enumMap(query.approvalStatus, ApprovalStatus, 'approvalStatus') };
  const rows = await prisma.prayerSession.findMany({
    where,
    include: {
      approval: true,
      likes: { where: { userId }, select: { userId: true }, take: 1 },
      _count: { select: { likes: true } },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(cursor ? { cursor: { id: asId(cursor.id, 'cursor') }, skip: 1 } : {}),
    take: take + 1,
  });
  return page(rows, take, presenters.sessionCard);
}

async function getSession(sessionIdValue, auth) {
  const id = asId(sessionIdValue, 'sessionId');
  const row = await prisma.prayerSession.findUnique({
    where: { id },
    include: {
      ...sessionInclude,
      ...(auth ? { likes: { where: { userId: BigInt(auth.userId) }, select: { userId: true }, take: 1 } } : {}),
    },
  });
  if (!row) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  policy.assertSummary(row, auth);
  const presence = await presenceForSession(id);
  if (!auth) return presenters.publicSessionDetail({ ...row, ...presence });
  if (!policy.mayRead(row, auth)) {
    return presenters.sessionCard(row);
  }
  const detail = presenters.sessionDetail({ ...row, ...presence }, auth);
  detail.capabilities.delete = await canDeleteSession(row, auth);
  detail.capabilities.start = await canStartSession(row, auth);
  return detail;
}

async function listMembers(sessionIdValue, query, auth, moderation = false) {
  const id = asId(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  policy.assertRead(session, auth);
  const take = limit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const cutoff = new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000);
  const where = {
    sessionId: id,
    ...(query.status ? { status: enumMap(query.status, SessionMemberStatus, 'status') } : {}),
    ...(cursor ? { userId: { gt: asId(cursor.id, 'cursor') } } : {}),
  };
  if (query.online === 'true') where.connections = { some: { disconnectedAt: null, lastSeenAt: { gte: cutoff } } };
  const rows = await prisma.sessionMember.findMany({
    where,
    include: { connections: { where: { disconnectedAt: null, lastSeenAt: { gte: cutoff } }, take: 1 } },
    orderBy: { userId: 'asc' },
    take: take + 1,
  });
  const profiles = await identity.profiles(rows.slice(0, take).map((row) => row.userId));
  return page(rows, take, (row) =>
    presenters.member(row, row.connections.length > 0, profiles.get(String(row.userId)), moderation),
  );
}

async function listMessages(sessionIdValue, query, auth, moderation = false) {
  const id = asId(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  policy.assertRead(session, auth);
  if (moderation) policy.assertLocalModeration(session, auth);
  if (query.afterId && query.beforeId)
    throw errors.badRequest('VALIDATION_FAILED', 'afterId и beforeId взаимоисключающие');
  const take = limit(query.limit);
  const where = { sessionId: id, ...(moderation ? {} : { status: MessageStatus.PUBLISHED }) };
  if (query.status && moderation) where.status = enumMap(query.status, MessageStatus, 'status');
  if (query.authorUserId && moderation) where.userId = asId(query.authorUserId, 'authorUserId');
  if (query.afterId) where.id = { gt: asId(query.afterId, 'afterId') };
  if (query.beforeId) where.id = { lt: asId(query.beforeId, 'beforeId') };
  const descending = Boolean(query.beforeId);
  const rows = await prisma.sessionMessage.findMany({
    where,
    orderBy: { id: descending ? 'desc' : 'asc' },
    take: take + 1,
  });
  if (descending) rows.reverse();
  const kept = descending && rows.length > take ? rows.slice(1) : rows.slice(0, take);
  return {
    data: kept.map((row) => (!auth ? presenters.publicMessage(row) : presenters.message(row, moderation))),
    nextCursor: null,
  };
}

async function myReports(query, auth) {
  const take = limit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const rows = await prisma.report.findMany({
    where: { reportedByUserId: BigInt(auth.userId), ...createCursorWhere(cursor) },
    orderBy: { id: 'desc' },
    take: take + 1,
  });
  return page(rows, take, (row) => ({
    id: String(row.id),
    sessionId: String(row.sessionId),
    status: presenters.lower(row.status),
    reason: row.reason,
    resolution: row.resolution,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  }));
}

async function listMediaJobs(sessionIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
  if (!session) throw errors.notFound();
  policy.assertRead(session, auth);
  return (await prisma.mediaJob.findMany({ where: { sessionId }, orderBy: { createdAt: 'desc' } })).map((row) =>
    presenters.mediaJob(row),
  );
}

async function playback(sessionIdValue, jobIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  const jobId = v.uuid(jobIdValue, 'jobId');
  const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
  if (!session) throw errors.notFound();
  policy.assertRead(session, auth);
  const job = await prisma.mediaJob.findUnique({ where: { id: jobId } });
  if (!job || job.sessionId !== sessionId || job.kind !== MediaJobKind.RECORDING) throw errors.notFound();
  if (job.status !== MediaJobStatus.SUCCEEDED || !job.resultStorageKey)
    throw errors.conflict('STATE_CONFLICT', 'Запись ещё не готова');
  return media.getPlayback(job.externalJobId ?? job.resultStorageKey);
}

async function transcription(sessionIdValue, jobIdValue, auth) {
  const sessionId = asId(sessionIdValue, 'sessionId');
  const jobId = v.uuid(jobIdValue, 'jobId');
  const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
  if (!session) throw errors.notFound();
  policy.assertRead(session, auth);
  const job = await prisma.mediaJob.findUnique({ where: { id: jobId } });
  if (!job || job.sessionId !== sessionId || job.kind !== MediaJobKind.TRANSCRIPTION) throw errors.notFound();
  if (job.status !== MediaJobStatus.SUCCEEDED || !job.transcriptionText)
    throw errors.conflict('STATE_CONFLICT', 'Транскрибация ещё не готова');
  return { text: job.transcriptionText, completedAt: job.completedAt };
}
module.exports = {
  listReviewers,
  listSessions,
  mine,
  getSession,
  listMembers,
  listMessages,
  myReports,
  listMediaJobs,
  playback,
  transcription,
};
