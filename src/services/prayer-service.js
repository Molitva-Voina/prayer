const {
  SessionVisibility,
  SessionFormat,
  SessionUrgency,
  SessionStatus,
  PrayerSource,
  ApprovalStatus,
  SessionMemberStatus,
  SessionMemberRole,
  SessionVoiceRole,
  SpeakerRequestStatus,
  MessageStatus,
  MediaJobKind,
  MediaJobStatus,
  MediaRoomStatus,
  DeliveryStatus,
} = require('@prisma/client');
const settings = require('../config/settings');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { encodeCursor, decodeCursor, limit } = require('../utils/cursor');
const { randomToken, sha256 } = require('../utils/crypto');
const { encryptInvitationToken, decryptInvitationToken } = require('../utils/invitation-token');
const presenters = require('../api/presenters');
const policy = require('../policies/session-policy');
const { content } = require('../integrations/content');
const { sessionTags, filterByTag } = require('./session-tags');
const { community } = require('../integrations/community');
const { identity } = require('../integrations/identity');
const { media } = require('../integrations/media');
const { nameValidator } = require('../integrations/name-validator');
const { validatePrayerNameShape } = require('../utils/prayer-name');
const { moderateUserText } = require('../utils/user-text');
const { enqueue, realtime, enqueueDomainEvent, enqueueStorageDeletion } = require('./outbox');
const { runIdempotent } = require('./idempotency');
const { closeGuestConnections } = require('./guest-service');
const { presenceBySession, presenceForSession, hostIsPresent } = require('./presence-service');

const enumMap = (value, values, path, optional = false) => {
  const accepted = Object.fromEntries(Object.entries(values).map(([key, val]) => [key.toLowerCase(), val]));
  const checked = v.enumeration(value, Object.keys(accepted), path, optional);
  return checked === undefined ? undefined : accepted[checked];
};
const asId = (value, path = 'id') => v.id(value, path);
const now = () => new Date();
const LEGACY_SESSION_DURATION_MS = 3 * 60 * 60 * 1000;
const sessionInclude = { approval: true, integration: true, members: true, _count: { select: { likes: true } } };

const shouldPrepareImmediately = (startImmediately, approvalRequired) => startImmediately && !approvalRequired;

async function lockSession(tx, sessionId) {
  const rows = await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${sessionId} FOR UPDATE`;
  if (!rows.length) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  return tx.prayerSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
}
function assertRevision(session, expected) {
  if (v.integer(expected, 'expectedRevision', { min: 1 }) !== session.contentRevision) {
    throw errors.conflict('REVISION_CONFLICT', 'Версия сессии изменилась');
  }
}
function assertRequest(approval, expected) {
  if (v.integer(expected, 'expectedRequestNumber', { min: 0 }) !== approval.requestNumber) {
    throw errors.conflict('REVISION_CONFLICT', 'Раунд заявки изменился');
  }
}
function assertReason(body) {
  return v.reason(body.reason);
}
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
  await tx.sessionApproval.update({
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
      reviewedAt: now(),
      reviewedByUserId: BigInt(auth.userId),
      reason: 'auto_approved_by_creator_account_type',
    },
  });
}

function assertSessionCreator(auth) {
  const mayManageSessions = policy.hasPermission(auth, 'prayer.sessions.manage');
  const accountType = auth?.accountType;
  const isAdministrativeLayperson = accountType === 'layperson' && mayManageSessions;
  if (!['layperson', 'clergy', 'church'].includes(accountType) || isAdministrativeLayperson) {
    throw errors.forbidden('SESSION_CREATOR_REQUIRED', 'Этот тип аккаунта не может создавать трансляции');
  }
}

function assertLegacySessionType(format, urgency, visibility) {
  const valid =
    (format === SessionFormat.REGULAR && urgency === SessionUrgency.NORMAL) ||
    (format === SessionFormat.FAMILY &&
      urgency === SessionUrgency.NORMAL &&
      visibility === SessionVisibility.INVITE_ONLY) ||
    (format === SessionFormat.REGULAR && urgency === SessionUrgency.SOS && visibility === SessionVisibility.PUBLIC);
  if (
    !valid ||
    (format === SessionFormat.REGULAR &&
      urgency === SessionUrgency.NORMAL &&
      ![SessionVisibility.PUBLIC, SessionVisibility.INVITE_ONLY].includes(visibility))
  ) {
    throw errors.badRequest(
      'VALIDATION_FAILED',
      'Допустимы только public regular, invite-only regular, invite-only family и public SOS',
    );
  }
}
async function canDeleteSession(session, auth) {
  if (policy.canDeleteSession(session, auth)) return true;
  return Boolean(session.communityId && (await community.isOwner(String(session.communityId), auth)));
}

async function assertCanDeleteSession(session, auth) {
  if (!(await canDeleteSession(session, auth))) {
    throw errors.forbidden(
      'SESSION_DELETE_PERMISSION_REQUIRED',
      'Удалить молитву может автор, владелец сообщества или модератор Prayer',
    );
  }
}

async function canStartSession(session, auth) {
  if (!auth) return false;
  if (policy.hasPermission(auth, 'prayer.sessions.manage')) return true;
  if (String(session.createdByUserId) !== auth.userId) return false;
  if (auth.verified && ['church', 'clergy'].includes(auth.accountType)) return true;
  if (auth.accountType !== 'layperson' || !session.communityId) return false;
  return community.canCreatePrayer(String(session.communityId), auth);
}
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
function mayUseCustomPrayerText(auth, communityAuthorized = false) {
  return (
    communityAuthorized ||
    ['layperson', 'clergy', 'church'].includes(auth?.accountType) ||
    policy.hasPermission(auth, 'prayer.custom_text.use')
  );
}

async function prayerData(body, auth, existing = null, { communityAuthorized = false } = {}) {
  const source =
    body.prayerSource === undefined
      ? (existing?.prayerSource ?? PrayerSource.CATALOG)
      : enumMap(body.prayerSource, PrayerSource, 'prayerSource');
  if (source === PrayerSource.CATALOG) {
    if (body.customPrayerName !== undefined || body.customPrayerText !== undefined)
      throw errors.badRequest('VALIDATION_FAILED', 'Собственный текст несовместим с catalog');
    const rawTextId = body.prayerTextId ?? existing?.prayerTextId;
    if (!rawTextId) {
      const urgency = body.urgency === undefined ? existing?.urgency : enumMap(body.urgency, SessionUrgency, 'urgency');
      if (urgency !== SessionUrgency.SOS)
        throw errors.badRequest('PRAYER_TEXT_REQUIRED', 'Выберите молитву либо укажите собственный текст');
      const rawCategoryId = body.prayerCategoryId ?? existing?.prayerCategoryId;
      if (!rawCategoryId) throw errors.badRequest('PRAYER_CATEGORY_REQUIRED', 'Выберите категорию молитвы');
      const category = await content.prayerCategorySnapshot(asId(rawCategoryId, 'prayerCategoryId'));
      return {
        prayerSource: PrayerSource.UNSPECIFIED,
        prayerTextId: null,
        prayerCategoryId: category.prayerCategoryId,
        prayerNameSnapshot: null,
        prayerTextSnapshot: null,
        prayerCategoryNameSnapshot: category.prayerCategoryNameSnapshot,
      };
    }
    const textId = asId(rawTextId, 'prayerTextId');
    return {
      prayerSource: source,
      ...(await content.prayerSnapshot(textId, body.prayerCategoryId ?? existing?.prayerCategoryId)),
    };
  }
  if (source === PrayerSource.CUSTOM) {
    if (body.prayerTextId !== undefined || body.prayerCategoryId !== undefined)
      throw errors.badRequest('VALIDATION_FAILED', 'Каталожные ID несовместимы с custom');
    if (!mayUseCustomPrayerText(auth, communityAuthorized)) throw errors.forbidden();
    const customName = body.customPrayerName ?? existing?.prayerNameSnapshot;
    const customText = body.customPrayerText ?? existing?.prayerTextSnapshot;
    return {
      prayerSource: source,
      prayerTextId: null,
      prayerCategoryId: null,
      prayerNameSnapshot: moderateUserText(v.string(customName, 'customPrayerName', { min: 1, max: 200 }), 'customPrayerName'),
      prayerTextSnapshot: moderateUserText(v.string(customText, 'customPrayerText', { min: 1, max: 100000 }), 'customPrayerText'),
      prayerCategoryNameSnapshot: null,
    };
  }
  const urgency = body.urgency === undefined ? existing?.urgency : enumMap(body.urgency, SessionUrgency, 'urgency');
  if (urgency !== SessionUrgency.SOS)
    throw errors.badRequest('VALIDATION_FAILED', 'unspecified разрешён только для SOS');
  const rawCategoryId = body.prayerCategoryId ?? existing?.prayerCategoryId;
  if (!rawCategoryId) throw errors.badRequest('PRAYER_CATEGORY_REQUIRED', 'Выберите категорию молитвы');
  const category = await content.prayerCategorySnapshot(asId(rawCategoryId, 'prayerCategoryId'));
  return {
    prayerSource: source,
    prayerTextId: null,
    prayerCategoryId: category.prayerCategoryId,
    prayerNameSnapshot: null,
    prayerTextSnapshot: null,
    prayerCategoryNameSnapshot: category.prayerCategoryNameSnapshot,
  };
}
function normalizeSessionBody(body, { patch = false } = {}) {
  const allowed = [
    'tagIds',
    ...(patch ? [] : ['communityId']),
    ...(patch ? [] : ['website']),
    'name',
    'description',
    'visibility',
    'format',
    'urgency',
    'prayerSource',
    'prayerTextId',
    'prayerCategoryId',
    'customPrayerName',
    'customPrayerText',
    'plannedAt',
    'plannedEndAt',
    'recordingRequested',
    'transcriptionRequested',
    'assignedToUserId',
    'coverAssetId',
    ...(patch ? [] : ['startImmediately']),
    patch ? 'expectedRevision' : 'clientRequestKey',
  ];
  v.exact(body, allowed);
  const result = {};
  if (!patch && body.communityId !== undefined && body.communityId !== null) {
    result.communityId = asId(body.communityId, 'communityId');
  }
  if (!patch && body.startImmediately !== undefined) {
    v.boolean(body.startImmediately, 'startImmediately');
  }
  if (!patch || body.name !== undefined) {
    result.name = moderateUserText(v.string(body.name, 'name', { min: 1, max: 150 }), 'name');
  }
  if (body.description !== undefined)
    result.description = moderateUserText(v.string(body.description, 'description', { min: 1, max: 10000 }), 'description');
  else if (!patch) result.description = moderateUserText(v.string(body.description, 'description', { min: 1, max: 10000 }), 'description');
  if (body.visibility !== undefined) {
    result.visibility =
      String(body.visibility).toLowerCase() === 'private'
        ? SessionVisibility.INVITE_ONLY
        : enumMap(body.visibility, SessionVisibility, 'visibility');
  }
  if (body.format !== undefined) result.format = enumMap(body.format, SessionFormat, 'format');
  if (body.urgency !== undefined) result.urgency = enumMap(body.urgency, SessionUrgency, 'urgency');
  if (body.recordingRequested !== undefined)
    result.recordingRequested = v.boolean(body.recordingRequested, 'recordingRequested');
  if (body.transcriptionRequested !== undefined)
    result.transcriptionRequested = v.boolean(body.transcriptionRequested, 'transcriptionRequested');
  if (result.transcriptionRequested && body.recordingRequested === false)
    throw errors.badRequest('VALIDATION_FAILED', 'Транскрибация требует запись');
  if (!patch && result.transcriptionRequested && !result.recordingRequested)
    throw errors.badRequest('VALIDATION_FAILED', 'Транскрибация требует запись');
  if (body.plannedAt !== undefined) result.plannedAt = v.date(body.plannedAt, 'plannedAt', true);
  if (body.plannedEndAt !== undefined) result.plannedEndAt = v.date(body.plannedEndAt, 'plannedEndAt', true);
  const hasPlannedAt = body.plannedAt !== undefined;
  const hasPlannedEndAt = body.plannedEndAt !== undefined;
  if (!hasPlannedAt && hasPlannedEndAt)
    throw errors.badRequest('VALIDATION_FAILED', 'plannedEndAt нельзя задать без plannedAt');
  if (hasPlannedAt && body.plannedAt === null && hasPlannedEndAt && body.plannedEndAt !== null)
    throw errors.badRequest('VALIDATION_FAILED', 'plannedEndAt должен быть null вместе с plannedAt');
  if (hasPlannedAt && body.plannedAt === null && !hasPlannedEndAt) result.plannedEndAt = null;
  if (hasPlannedAt && body.plannedAt !== null && (!hasPlannedEndAt || body.plannedEndAt === null))
    result.plannedEndAt = new Date(result.plannedAt.getTime() + LEGACY_SESSION_DURATION_MS);
  if (body.coverAssetId !== undefined) result.coverAssetId = asId(body.coverAssetId, 'coverAssetId');
  return result;
}

function applyCatalogFilters(where, query, own = false) {
  if (query.tagId !== undefined) where.tagIds = filterByTag(query.tagId);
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

class PrayerService {
  async listReviewers(query, auth) {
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

  async popularPrayers(db = prisma) {
    const rows = await db.prayerSession.groupBy({
      by: ['prayerTextId'],
      where: {
        deletedAt: null,
        visibility: 'PUBLIC',
        prayerTextId: { not: null },
        status: { in: ['LIVE', 'SCHEDULED', 'FINISHED'] },
        approval: { is: { status: { in: ['APPROVED', 'WAIVED'] } } },
        createdAt: { gte: new Date(Date.now() - 30 * 86400000) },
      },
      _count: { _all: true },
      orderBy: [{ _count: { prayerTextId: 'desc' } }, { prayerTextId: 'asc' }],
      take: 100,
    });
    return rows.map(({ prayerTextId, _count }) => ({ prayerTextId: String(prayerTextId), count: _count._all }));
  }

  async listSessions(query, auth) {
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

  async mine(query, auth) {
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

  async getSession(sessionIdValue, auth) {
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

  async createSession(body, auth, key) {
    if (body.website) throw errors.unprocessable('BOT_DETECTED', 'Запрос отклонён');
    const parsed = normalizeSessionBody(body);
    const startImmediately = body.startImmediately === true;
    assertSessionCreator(auth);
    if (parsed.communityId) await community.assertPrayerRequestCommunity(String(parsed.communityId), auth);
    if (startImmediately && (body.plannedAt !== undefined || body.plannedEndAt !== undefined)) {
      throw errors.badRequest('VALIDATION_FAILED', 'Для немедленного запуска время определяет сервер');
    }
    if (startImmediately) {
      const plannedAt = now();
      parsed.plannedAt = plannedAt;
      parsed.plannedEndAt = new Date(plannedAt.getTime() + LEGACY_SESSION_DURATION_MS);
    }
    if (!startImmediately && !parsed.plannedAt) {
      throw errors.badRequest('PLANNED_AT_REQUIRED', 'Укажите plannedAt либо startImmediately=true');
    }
    const scheduledOnCreate = Boolean(parsed.plannedAt && parsed.plannedEndAt);
    if (scheduledOnCreate && parsed.plannedEndAt <= parsed.plannedAt) {
      throw errors.badRequest('VALIDATION_FAILED', 'plannedEndAt должен быть позже plannedAt');
    }
    const clientRequestKey = v.uuid(body.clientRequestKey, 'clientRequestKey');
    if (key?.toLowerCase() !== clientRequestKey)
      throw errors.badRequest('VALIDATION_FAILED', 'Idempotency-Key и clientRequestKey должны совпадать');
    const assignedToUserId = body.assignedToUserId ? asId(body.assignedToUserId, 'assignedToUserId') : null;
    if (assignedToUserId) await identity.assertReviewer(assignedToUserId);
    const format = parsed.format ?? SessionFormat.REGULAR;
    const urgency = parsed.urgency ?? SessionUrgency.NORMAL;
    const visibility =
      parsed.visibility ?? (format === SessionFormat.FAMILY ? SessionVisibility.INVITE_ONLY : SessionVisibility.PUBLIC);
    assertLegacySessionType(format, urgency, visibility);
    if (format !== SessionFormat.REGULAR || urgency !== SessionUrgency.NORMAL) {
      throw errors.badRequest('VALIDATION_FAILED', 'Новые запросы доступны только для обычной молитвы');
    }
    Object.assign(parsed, await sessionTags(body.tagIds));
    const snapshot = await prayerData({ ...body, urgency: urgency.toLowerCase() }, auth);
    if (parsed.coverAssetId) {
      const asset = await prisma.asset.findUnique({ where: { id: parsed.coverAssetId } });
      if (!asset || String(asset.uploadedByUserId) !== auth.userId)
        throw errors.badRequest('ASSET_INVALID', 'Обложка недоступна');
    }
    const approvalRequired = true;
    const autoApproved = creatorAutoApproved(auth);
    const approvalReviewerId = !autoApproved && scheduledOnCreate ? assignedToUserId : null;
    return runIdempotent(
      {
        userId: auth.userId,
        operation: 'session.create',
        key,
        input: body,
        persistData: (data) => ({
          sessionId: data.id,
          initialInvitationId: data.initialInvitation?.id ?? null,
        }),
        replayResolver: async (command) => {
          const current = await prisma.prayerSession.findUnique({
            where: { id: BigInt(command.result.sessionId) },
            include: sessionInclude,
          });
          if (!current) throw errors.conflict('STATE_CONFLICT', 'Созданная сессия больше недоступна');
          let initialInvitation = command.result.initialInvitation ?? null;
          if (command.result.initialInvitationId) {
            const invitation = await prisma.sessionInvitation.findUnique({
              where: { id: BigInt(command.result.initialInvitationId) },
            });
            if (!invitation || invitation.sessionId !== current.id) {
              throw errors.conflict('STATE_CONFLICT', 'Приглашение созданной сессии больше недоступно');
            }
            initialInvitation = presentInitialInvitation(invitation);
          }
          return {
            ...presenters.sessionDetail(current, auth),
            initialInvitation,
          };
        },
      },
      async () => {
        let row;
        let initialInvitation = null;
        try {
          const createdResult = await withActor(auth.userId, async (tx) => {
            const created = await tx.prayerSession.create({
              data: {
                createdByUserId: BigInt(auth.userId),
                clientRequestKey,
                ...parsed,
                ...snapshot,
                format,
                visibility,
                approvalRequired,
                ...(scheduledOnCreate ? { status: SessionStatus.SCHEDULED } : {}),
              },
            });
            await tx.sessionLike.create({
              data: { sessionId: created.id, userId: BigInt(auth.userId) },
            });
            let invitation = null;
            if (visibility === SessionVisibility.INVITE_ONLY) {
              const token = randomToken();
              const saved = await tx.sessionInvitation.create({
                data: {
                  sessionId: created.id,
                  createdByUserId: BigInt(auth.userId),
                  tokenHash: sha256(token),
                  tokenCiphertext: encryptInvitationToken(token),
                  legacyPermanent: true,
                  expiresAt: created.plannedEndAt,
                  maxUses: null,
                },
              });
              invitation = presentInitialInvitation(saved, token);
            }
            if (autoApproved) {
              await autoApprove(tx, created, auth);
            } else if (approvalRequired && scheduledOnCreate) {
              await requestApproval(tx, created, auth, approvalReviewerId);
            } else if (approvalReviewerId) {
              await tx.sessionApproval.update({
                where: { sessionId: created.id },
                data: { assignedToUserId: approvalReviewerId },
              });
            }
            if (shouldPrepareImmediately(startImmediately, approvalRequired)) {
              await tx.sessionIntegration.upsert({
                where: { sessionId: created.id },
                create: {
                  sessionId: created.id,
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
                sessionId: created.id,
                topic: 'prayer.media.prepare',
                key: `session:${created.id}:revision:${created.contentRevision}:prepare`,
                payload: {
                  sessionId: String(created.id),
                  contentRevision: created.contentRevision,
                  plannedAt: created.plannedAt,
                  plannedEndAt: created.plannedEndAt,
                },
              });
            }
            if (scheduledOnCreate)
              await enqueueDomainEvent(
                tx,
                created,
                'prayer.session.scheduled.v1',
                `event:session:${created.id}:revision:${created.contentRevision}:scheduled`,
                { plannedAt: created.plannedAt, plannedEndAt: created.plannedEndAt },
              );
            return {
              row: await tx.prayerSession.findUnique({ where: { id: created.id }, include: sessionInclude }),
              invitation,
            };
          });
          row = createdResult.row;
          initialInvitation = createdResult.invitation;
        } catch (error) {
          if (error.code !== 'P2002') throw error;
          row = await prisma.prayerSession.findUnique({
            where: { createdByUserId_clientRequestKey: { createdByUserId: BigInt(auth.userId), clientRequestKey } },
            include: sessionInclude,
          });
          if (!row) throw error;
        }
        return {
          status: 201,
          data: { ...presenters.sessionDetail(row, auth), initialInvitation },
          resourceType: 'session',
          resourceId: row.id,
        };
      },
    );
  }

  async updateSession(sessionIdValue, body, auth) {
    const parsed = normalizeSessionBody(body, { patch: true });
    const id = asId(sessionIdValue, 'sessionId');
    const before = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
    if (!before) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    policy.assertHost(before, auth);
    assertRevision(before, body.expectedRevision);
    if (!['DRAFT', 'SCHEDULED'].includes(before.status))
      throw errors.conflict('STATE_CONFLICT', 'Содержание уже заморожено');
    Object.assign(parsed, await sessionTags(body.tagIds, before.tagIds));
    // Tags are catalog metadata. Editing only them must not reset a blessing or notify every attendee.
    if (body.tagIds !== undefined && Object.keys(body).every((key) => ['tagIds', 'expectedRevision'].includes(key))) {
      return withActor(auth.userId, async (tx) => {
        const locked = await lockSession(tx, id);
        policy.assertHost(locked, auth);
        assertRevision(locked, body.expectedRevision);
        if (!['DRAFT', 'SCHEDULED'].includes(locked.status) || locked.deletedAt)
          throw errors.conflict('STATE_CONFLICT', 'Содержание уже заморожено');
        const updated = await tx.prayerSession.update({
          where: { id },
          data: { tagIds: parsed.tagIds },
          include: sessionInclude,
        });
        return presenters.sessionDetail(updated, auth);
      });
    }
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

  async schedule(sessionIdValue, body, auth) {
    v.exact(body, ['expectedRevision', 'plannedAt', 'plannedEndAt', 'tagIds']);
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
    const tags = candidate ? await sessionTags(body.tagIds, candidate.tagIds) : {};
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
        data: { status: SessionStatus.SCHEDULED, plannedAt, plannedEndAt, approvalRequired, ...tags },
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

  async unschedule(sessionIdValue, body, auth) {
    v.exact(body, ['expectedRevision']);
    const id = asId(sessionIdValue, 'sessionId');
    return withActor(auth.userId, async (tx) => {
      const session = await lockSession(tx, id);
      policy.assertHost(session, auth);
      assertRevision(session, body.expectedRevision);
      if (session.status !== SessionStatus.SCHEDULED)
        throw errors.conflict('STATE_CONFLICT', 'Сессия не запланирована');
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

  async start(sessionIdValue, body, auth) {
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

  async finish(sessionIdValue, body, auth, admin = false) {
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

  async cancel(sessionIdValue, body, auth, admin = false) {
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

  async removeSession(sessionIdValue, body, auth, _admin = false) {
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

  async setInterest(sessionIdValue, auth, interested) {
    const id = asId(sessionIdValue, 'sessionId');
    const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
    if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    policy.assertSummary(session, auth);
    if ([SessionStatus.FINISHED, SessionStatus.CANCELLED].includes(session.status))
      throw errors.conflict('STATE_CONFLICT', 'Сессия завершена');
    if (interested)
      await prisma.sessionLike.upsert({
        where: { sessionId_userId: { sessionId: id, userId: BigInt(auth.userId) } },
        create: { sessionId: id, userId: BigInt(auth.userId) },
        update: {},
      });
    else await prisma.sessionLike.deleteMany({ where: { sessionId: id, userId: BigInt(auth.userId) } });
    const count = await prisma.sessionLike.count({ where: { sessionId: id } });
    return { interestCount: count, interested };
  }

  async join(sessionIdValue, auth) {
    const id = asId(sessionIdValue, 'sessionId');
    return withActor(auth.userId, async (tx) => {
      const session = await lockSession(tx, id);
      policy.assertSummary(session, auth);
      if (![SessionStatus.SCHEDULED, SessionStatus.LIVE].includes(session.status))
        throw errors.conflict('STATE_CONFLICT', 'Вступление сейчас закрыто');
      const current = session.members.find((m) => String(m.userId) === auth.userId);
      if (current?.status === SessionMemberStatus.BANNED)
        throw errors.forbidden('MEMBER_BANNED', 'Участник заблокирован');
      if (!current && session.visibility !== SessionVisibility.PUBLIC) throw errors.forbidden();
      const member = await tx.sessionMember.upsert({
        where: { sessionId_userId: { sessionId: id, userId: BigInt(auth.userId) } },
        create: { sessionId: id, userId: BigInt(auth.userId), status: SessionMemberStatus.ACTIVE, joinedAt: now() },
        update: { status: SessionMemberStatus.ACTIVE, joinedAt: current?.joinedAt ?? now(), leftAt: null },
      });
      await realtime(tx, session, 'member.updated', { userId: auth.userId, status: 'active' });
      return presenters.member(member);
    });
  }

  async leave(sessionIdValue, auth) {
    const id = asId(sessionIdValue, 'sessionId');
    return withActor(auth.userId, async (tx) => {
      const session = await lockSession(tx, id);
      const member = session.members.find((m) => String(m.userId) === auth.userId);
      if (!member) throw errors.forbidden();
      if (member.status === SessionMemberStatus.BANNED)
        throw errors.forbidden('MEMBER_BANNED', 'Участник заблокирован');
      if (member.role === SessionMemberRole.HOST)
        throw errors.conflict('STATE_CONFLICT', 'Владелец завершает эфир или закрывает устройство');
      if (member.status === SessionMemberStatus.LEFT) return;
      await tx.sessionMember.update({
        where: { sessionId_userId: { sessionId: id, userId: BigInt(auth.userId) } },
        data: { status: SessionMemberStatus.LEFT, leftAt: now() },
      });
      await tx.sessionConnection.updateMany({
        where: { sessionId: id, userId: BigInt(auth.userId), disconnectedAt: null },
        data: { disconnectedAt: now(), disconnectReason: 'left' },
      });
      await enqueue(tx, {
        sessionId: id,
        topic: 'prayer.media.access_changed',
        key: `session:${id}:user:${auth.userId}:left:${Date.now()}`,
        payload: { sessionId: String(id), userId: auth.userId },
      });
      await realtime(tx, session, 'access.revoked', { userId: auth.userId });
    });
  }

  async listInvitations(sessionIdValue, auth) {
    const id = asId(sessionIdValue, 'sessionId');
    const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
    if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    policy.assertHost(session, auth);
    return (await prisma.sessionInvitation.findMany({ where: { sessionId: id }, orderBy: { id: 'desc' } })).map((row) =>
      presentInvitation(row, { revealLegacyToken: true }),
    );
  }

  async createInvitation(sessionIdValue, body, auth, key) {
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
        replayResolver: async (command) => {
          const invitation = await prisma.sessionInvitation.findUnique({ where: { id: BigInt(command.result.id) } });
          if (!invitation || invitation.sessionId !== id || !invitation.tokenCiphertext) {
            throw errors.conflict('STATE_CONFLICT', 'Приглашение больше недоступно');
          }
          return presentInvitation(invitation, { token: decryptInvitationToken(invitation.tokenCiphertext) });
        },
      },
      async () => {
        const token = randomToken();
        const tokenHash = sha256(token);
        const invitation = await withActor(auth.userId, (tx) =>
          tx.sessionInvitation.create({
            data: {
              sessionId: id,
              createdByUserId: BigInt(auth.userId),
              tokenHash,
              tokenCiphertext: encryptInvitationToken(token),
              expiresAt,
              maxUses,
            },
          }),
        );
        return {
          status: 201,
          resourceType: 'invitation',
          resourceId: invitation.id,
          data: presentInvitation(invitation, { token }),
        };
      },
    );
  }

  async revokeInvitation(sessionIdValue, invitationIdValue, auth) {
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

  async redeem(body, auth) {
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
      if (member?.status === SessionMemberStatus.BANNED)
        throw errors.forbidden('MEMBER_BANNED', 'Участник заблокирован');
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

  async listMembers(sessionIdValue, query, auth, moderation = false) {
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

  async createConnection(sessionIdValue, auth) {
    const id = asId(sessionIdValue, 'sessionId');
    const connection = await withActor(auth.userId, async (tx) => {
      const session = await lockSession(tx, id);
      if (session.status !== SessionStatus.LIVE) throw errors.conflict('STATE_CONFLICT', 'Эфир не запущен');
      const member = session.members.find((m) => String(m.userId) === auth.userId);
      if (!member || member.status !== SessionMemberStatus.ACTIVE)
        throw errors.forbidden(member?.status === SessionMemberStatus.BANNED ? 'MEMBER_BANNED' : 'ACCESS_DENIED');
      if (member.role !== SessionMemberRole.HOST && !(await hostIsPresent(id, tx))) {
        throw errors.conflict('HOST_NOT_PRESENT', 'Ведущий ещё не вошёл в трансляцию');
      }
      const created = await tx.sessionConnection.create({ data: { sessionId: id, userId: BigInt(auth.userId) } });
      await realtime(tx, session, 'presence.changed', { userId: auth.userId });
      return created;
    });
    return {
      connectionId: connection.id,
      heartbeatIntervalSeconds: settings.runtime.heartbeatIntervalSeconds,
      presenceTtlSeconds: settings.runtime.presenceTtlSeconds,
    };
  }

  async heartbeat(sessionIdValue, connectionIdValue, auth) {
    const sessionId = asId(sessionIdValue, 'sessionId');
    const connectionId = v.uuid(connectionIdValue, 'connectionId');
    const connection = await prisma.sessionConnection.findUnique({
      where: { id: connectionId },
      include: { member: true },
    });
    if (!connection || connection.sessionId !== sessionId || String(connection.userId) !== auth.userId)
      throw errors.notFound();
    if (connection.disconnectedAt) throw errors.conflict('STATE_CONFLICT', 'Соединение закрыто');
    if (connection.member.status !== SessionMemberStatus.ACTIVE)
      throw errors.forbidden(
        connection.member.status === SessionMemberStatus.BANNED ? 'MEMBER_BANNED' : 'ACCESS_DENIED',
      );
    const updated = await prisma.sessionConnection.update({ where: { id: connectionId }, data: { lastSeenAt: now() } });
    return {
      connectionId: updated.id,
      status: 'active',
      voiceRole: presenters.lower(connection.member.voiceRole),
      mediaAccessVersion: String(connection.member.mediaAccessVersion),
    };
  }

  async closeConnection(sessionIdValue, connectionIdValue, auth) {
    const sessionId = asId(sessionIdValue, 'sessionId');
    const connectionId = v.uuid(connectionIdValue, 'connectionId');
    const connection = await prisma.sessionConnection.findUnique({ where: { id: connectionId } });
    if (!connection || connection.sessionId !== sessionId || String(connection.userId) !== auth.userId)
      throw errors.notFound();
    if (!connection.disconnectedAt)
      await prisma.$transaction(async (tx) => {
        await tx.sessionConnection.update({
          where: { id: connectionId },
          data: { disconnectedAt: now(), disconnectReason: 'client_closed' },
        });
        await enqueue(tx, {
          sessionId,
          topic: 'prayer.media.connection_revoked',
          key: `connection:${connectionId}:closed`,
          payload: { sessionId: String(sessionId), connectionId },
        });
        const session = await tx.prayerSession.findUnique({ where: { id: sessionId } });
        await realtime(tx, session, 'presence.changed', { userId: auth.userId });
      });
  }

  async mediaToken(sessionIdValue, connectionIdValue, auth) {
    const sessionId = asId(sessionIdValue, 'sessionId');
    const connectionId = v.uuid(connectionIdValue, 'connectionId');
    const connection = await prisma.sessionConnection.findUnique({
      where: { id: connectionId },
      include: { member: true },
    });
    if (
      !connection ||
      connection.sessionId !== sessionId ||
      String(connection.userId) !== auth.userId ||
      connection.disconnectedAt
    )
      throw errors.notFound();
    if (connection.member.status !== SessionMemberStatus.ACTIVE) throw errors.forbidden();
    const integration = await prisma.sessionIntegration.findUnique({ where: { sessionId } });
    if (!integration?.mediaCredentials || integration.status !== MediaRoomStatus.READY) {
      throw errors.conflict('MEDIA_ROOM_NOT_READY', 'Медиакомната ещё не готова');
    }
    return media.issueJoinCredentials(integration.mediaCredentials, presenters.lower(connection.member.voiceRole));
  }

  async getApproval(sessionIdValue, auth) {
    const id = asId(sessionIdValue, 'sessionId');
    const session = await prisma.prayerSession.findUnique({ where: { id }, include: sessionInclude });
    if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    const assignedReviewer =
      String(session.approval?.assignedToUserId) === auth.userId &&
      policy.hasPermission(auth, 'prayer.requests.review');
    if (!policy.isHost(session, auth) && !assignedReviewer && !policy.hasPermission(auth, 'prayer.requests.manage'))
      throw errors.forbidden();
    return presenters.approval(session.approval);
  }

  async submitApproval(sessionIdValue, body, auth) {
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

  async listMessages(sessionIdValue, query, auth, moderation = false) {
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

  async createMessage(sessionIdValue, body, auth) {
    v.exact(body, ['text', 'names', 'clientMessageId']);
    const sessionId = asId(sessionIdValue, 'sessionId');
    const session = await prisma.prayerSession.findUnique({
      where: { id: sessionId },
      select: {
        status: true,
        deletedAt: true,
        chatEnabled: true,
        chatSlowModeSeconds: true,
        members: {
          where: { userId: BigInt(auth.userId) },
          select: { userId: true, status: true, role: true },
          take: 1,
        },
      },
    });
    if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    policy.assertMessageAuthor(session, auth);
    const member = session.members[0];
    const mayWriteAnnouncements = [SessionMemberRole.HOST, SessionMemberRole.MODERATOR].includes(member.role);
    let text;
    if (mayWriteAnnouncements) {
      if (body.names !== undefined) {
        throw errors.badRequest('VALIDATION_FAILED', 'Ведущий отправляет обычное сообщение');
      }
      text = moderateUserText(v.string(body.text, 'text', { min: 1, max: 500 }), 'text');
    } else {
      if (!session.chatEnabled) {
        throw errors.conflict('CHAT_DISABLED', 'Ведущий временно закрыл приём имён');
      }
      const rawNames = body.names === undefined ? [body.text] : body.names;
      if (!Array.isArray(rawNames) || rawNames.length < 1 || rawNames.length > 10) {
        throw errors.badRequest('VALIDATION_FAILED', 'За один раз можно передать от 1 до 10 имён');
      }
      const locallyValidated = rawNames.map((name, index) =>
        validatePrayerNameShape(v.string(name, `names[${index}]`, { min: 1, max: 120 })),
      );
      const uniqueNames = new Set(locallyValidated.map((name) => name.toLocaleLowerCase('ru-RU')));
      if (uniqueNames.size !== locallyValidated.length) {
        throw errors.badRequest('VALIDATION_FAILED', 'Одно и то же имя нельзя передавать дважды');
      }
      const validatedNames = [];
      for (const name of locallyValidated) validatedNames.push(await nameValidator.validate(name));
      text = validatedNames.join(', ');
    }
    const clientMessageId = v.uuid(body.clientMessageId, 'clientMessageId');
    const unique = { sessionId_userId_clientMessageId: { sessionId, userId: BigInt(auth.userId), clientMessageId } };
    const existing = await prisma.sessionMessage.findUnique({ where: unique });
    if (existing) {
      if (existing.body !== text) throw errors.conflict('IDEMPOTENCY_CONFLICT', 'clientMessageId уже использован');
      return { status: 200, data: presenters.message(existing) };
    }
    try {
      const row = await withActor(auth.userId, async (tx) => {
        await tx.$queryRaw`SELECT user_id FROM prayer.session_members
          WHERE session_id = ${sessionId} AND user_id = ${BigInt(auth.userId)} FOR UPDATE`;
        const repeated = await tx.sessionMessage.findUnique({ where: unique });
        if (repeated) {
          if (repeated.body !== text) throw errors.conflict('IDEMPOTENCY_CONFLICT', 'clientMessageId уже использован');
          return repeated;
        }
        if (!mayWriteAnnouncements) {
          const submissionCount = await tx.sessionMessage.count({ where: { sessionId, userId: BigInt(auth.userId) } });
          if (submissionCount >= 2) {
            throw errors.conflict(
              'PRAYER_NAME_SUBMISSION_LIMIT',
              'Имена можно передать не более двух раз за одну трансляцию',
            );
          }
          if (session.chatSlowModeSeconds > 0) {
            const previous = await tx.sessionMessage.findFirst({
              where: { sessionId, userId: BigInt(auth.userId) },
              orderBy: { createdAt: 'desc' },
              select: { createdAt: true },
            });
            const retryAt = previous ? previous.createdAt.getTime() + session.chatSlowModeSeconds * 1000 : 0;
            if (retryAt > Date.now()) {
              throw errors.tooMany(
                'CHAT_SLOW_MODE',
                `Следующий список можно отправить через ${Math.ceil((retryAt - Date.now()) / 1000)} сек.`,
              );
            }
          }
        }
        const created = await tx.sessionMessage.create({
          data: { sessionId, userId: BigInt(auth.userId), clientMessageId, body: text },
        });
        const session = await tx.prayerSession.findUnique({ where: { id: sessionId } });
        await realtime(tx, session, 'message.created', { messageId: String(created.id) });
        return created;
      });
      return { status: 201, data: presenters.message(row) };
    } catch (error) {
      if (error.code === 'P2002') {
        const row = await prisma.sessionMessage.findUnique({ where: unique });
        if (row?.body === text) return { status: 200, data: presenters.message(row) };
      }
      throw error;
    }
  }

  async createSpeakerRequest(sessionIdValue, auth) {
    const sessionId = asId(sessionIdValue, 'sessionId');
    const current = await prisma.speakerRequest.findFirst({
      where: { sessionId, userId: BigInt(auth.userId), status: SpeakerRequestStatus.PENDING },
    });
    if (current) return { status: 200, data: current };
    const member = await prisma.sessionMember.findUnique({
      where: { sessionId_userId: { sessionId, userId: BigInt(auth.userId) } },
    });
    if (!member || member.status !== SessionMemberStatus.ACTIVE || member.voiceRole !== SessionVoiceRole.LISTENER)
      throw errors.conflict('STATE_CONFLICT', 'Поднять руку может активный слушатель');
    try {
      return {
        status: 201,
        data: await withActor(auth.userId, (tx) =>
          tx.speakerRequest.create({ data: { sessionId, userId: BigInt(auth.userId) } }),
        ),
      };
    } catch (error) {
      if (error.code === 'P2002')
        return {
          status: 200,
          data: await prisma.speakerRequest.findFirst({
            where: { sessionId, userId: BigInt(auth.userId), status: SpeakerRequestStatus.PENDING },
          }),
        };
      throw error;
    }
  }

  async mySpeakerRequests(sessionIdValue, auth) {
    const sessionId = asId(sessionIdValue, 'sessionId');
    return prisma.speakerRequest.findMany({
      where: { sessionId, userId: BigInt(auth.userId) },
      orderBy: { id: 'desc' },
    });
  }
  async cancelSpeakerRequest(sessionIdValue, requestIdValue, auth) {
    const sessionId = asId(sessionIdValue, 'sessionId');
    const requestId = asId(requestIdValue, 'requestId');
    const row = await prisma.speakerRequest.findUnique({ where: { id: requestId } });
    if (!row || row.sessionId !== sessionId || String(row.userId) !== auth.userId) throw errors.notFound();
    if (row.status === SpeakerRequestStatus.CANCELLED) return row;
    if (row.status !== SpeakerRequestStatus.PENDING) throw errors.conflict('STATE_CONFLICT', 'Заявка уже рассмотрена');
    return withActor(auth.userId, (tx) =>
      tx.speakerRequest.update({
        where: { id: requestId },
        data: { status: SpeakerRequestStatus.CANCELLED, reviewedAt: now() },
      }),
    );
  }

  async createReport(sessionIdValue, body, auth, key) {
    v.exact(body, ['reason', 'targetUserId', 'targetMessageId']);
    const sessionId = asId(sessionIdValue, 'sessionId');
    const reason = assertReason(body);
    if (body.targetUserId && body.targetMessageId)
      throw errors.badRequest('VALIDATION_FAILED', 'Допустима только одна цель жалобы');
    const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
    if (!session) throw errors.notFound();
    policy.assertRead(session, auth);
    const targetUserId = body.targetUserId ? asId(body.targetUserId, 'targetUserId') : null;
    const targetMessageId = body.targetMessageId ? asId(body.targetMessageId, 'targetMessageId') : null;
    if (targetUserId && !session.members.some((m) => m.userId === targetUserId)) throw errors.notFound();
    if (targetMessageId && !(await prisma.sessionMessage.findFirst({ where: { id: targetMessageId, sessionId } })))
      throw errors.notFound();
    return runIdempotent(
      { userId: auth.userId, operation: `report.create:${sessionId}`, key, input: body },
      async () => {
        const row = await withActor(auth.userId, (tx) =>
          tx.report.create({
            data: { sessionId, reportedByUserId: BigInt(auth.userId), targetUserId, targetMessageId, reason },
          }),
        );
        return {
          status: 201,
          resourceType: 'report',
          resourceId: row.id,
          data: { id: String(row.id), sessionId: String(row.sessionId), status: 'open', createdAt: row.createdAt },
        };
      },
    );
  }

  async myReports(query, auth) {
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

  async listMediaJobs(sessionIdValue, auth) {
    const sessionId = asId(sessionIdValue, 'sessionId');
    const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
    if (!session) throw errors.notFound();
    policy.assertRead(session, auth);
    return (await prisma.mediaJob.findMany({ where: { sessionId }, orderBy: { createdAt: 'desc' } })).map((row) =>
      presenters.mediaJob(row),
    );
  }
  async playback(sessionIdValue, jobIdValue, auth) {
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
  async transcription(sessionIdValue, jobIdValue, auth) {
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
}

module.exports = {
  PrayerService,
  prayerService: new PrayerService(),
  lockSession,
  assertRevision,
  assertRequest,
  assertSessionCreator,
  explicitApprovalRequired,
  approvalWaivedForCreator,
  creatorAutoApproved,
  autoApprove,
  approvalRequiredForSession,
  shouldPrepareImmediately,
  mayUseCustomPrayerText,
  assertLegacySessionType,
  LEGACY_SESSION_DURATION_MS,
  normalizeSessionBody,
  enumMap,
};
