const { SessionVisibility, SessionFormat, SessionUrgency } = require('@prisma/client');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const policy = require('../policies/session-policy');
const { community } = require('../integrations/community');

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
module.exports = {
  asId,
  now,
  lockSession,
  enumMap,
  sessionInclude,
  canDeleteSession,
  canStartSession,
  assertRevision,
  LEGACY_SESSION_DURATION_MS,
  assertReason,
  assertLegacySessionType,
  assertCanDeleteSession,
  shouldPrepareImmediately,
  assertSessionCreator,
  assertRequest,
};
