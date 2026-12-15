const { ApprovalStatus, SessionStatus } = require('@prisma/client');
const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { limit, decodeCursor } = require('../utils/cursor');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { enumMap } = require('./session-rules');
const { include, id, page } = require('./moderation-rules');

async function adminSessions(query, auth) {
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
    where.OR = [{ name: { contains: q, mode: 'insensitive' } }, { description: { contains: q, mode: 'insensitive' } }];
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

async function audit(sessionIdValue, query, auth) {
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
module.exports = { adminSessions, audit };
