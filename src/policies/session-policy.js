const { errors } = require('../errors/app-error');

const p = (auth, permission) => Boolean(auth?.permissions?.has('*') || auth?.permissions?.has(permission));
const isHost = (session, auth) => Boolean(auth && String(session.createdByUserId) === auth.userId);
const memberOf = (session, auth) => session.members?.find((row) => String(row.userId) === auth?.userId);
const isGlobalModerator = (auth) => p(auth, 'prayer.moderation.manage');
const canManageSessions = (auth) => p(auth, 'prayer.sessions.manage');
const canDeleteSession = (session, auth) => isHost(session, auth) || canManageSessions(auth) || isGlobalModerator(auth);

function maySeeSummary(session, auth) {
  if (session.deletedAt) return false;
  if (!auth && session.visibility !== 'PUBLIC') return false;
  if (!auth && !['SCHEDULED', 'LIVE', 'FINISHED'].includes(session.status)) return false;
  if (session.visibility === 'INVITE_ONLY')
    return Boolean(memberOf(session, auth) || isHost(session, auth) || canManageSessions(auth));
  if (session.status === 'DRAFT')
    return isHost(session, auth) || p(auth, 'prayer.requests.review') || canManageSessions(auth);
  return true;
}
function mayRead(session, auth) {
  if (!maySeeSummary(session, auth)) return false;
  if (!auth) return session.visibility === 'PUBLIC' && ['SCHEDULED', 'LIVE', 'FINISHED'].includes(session.status);
  if (isHost(session, auth) || canManageSessions(auth) || isGlobalModerator(auth)) return true;
  const member = memberOf(session, auth);
  if (member?.status === 'BANNED' || member?.status === 'INVITED') return false;
  if (member && ['ACTIVE', 'LEFT'].includes(member.status)) return true;
  return session.visibility === 'PUBLIC';
}
function assertSummary(session, auth) {
  if (!maySeeSummary(session, auth)) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
}
function assertRead(session, auth) {
  if (!mayRead(session, auth)) {
    if (!maySeeSummary(session, auth)) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    const member = memberOf(session, auth);
    if (member?.status === 'BANNED') throw errors.forbidden('MEMBER_BANNED', 'Участник заблокирован');
    throw errors.forbidden();
  }
}
function assertMessageAuthor(session, auth) {
  if (session.deletedAt) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  if (session.status !== 'LIVE') throw errors.conflict('STATE_CONFLICT', 'Эфир не запущен');
  const member = memberOf(session, auth);
  if (member?.status === 'BANNED') throw errors.forbidden('MEMBER_BANNED', 'Участник заблокирован');
  if (member?.status !== 'ACTIVE') throw errors.forbidden();
}
function assertHost(session, auth) {
  if (session.communityId && !isHost(session, auth)) throw errors.forbidden();
  if (!isHost(session, auth) && !canManageSessions(auth)) throw errors.forbidden();
}
function moderationLevel(session, auth) {
  if (isGlobalModerator(auth)) return 'global';
  if (isHost(session, auth)) return 'host';
  const member = memberOf(session, auth);
  if (member?.status === 'ACTIVE' && member.role === 'MODERATOR') return 'moderator';
  return null;
}
function assertLocalModeration(session, auth) {
  const level = moderationLevel(session, auth);
  if (!level) throw errors.forbidden();
  return level;
}
function assertCanModerateTarget(session, auth, target) {
  const level = assertLocalModeration(session, auth);
  if (String(target.userId) === auth.userId) throw errors.conflict('STATE_CONFLICT', 'Нельзя модерировать себя');
  if (target.role === 'HOST') throw errors.forbidden('ACCESS_DENIED', 'Нельзя изменить роль владельца');
  if (level === 'moderator' && target.role === 'MODERATOR') throw errors.forbidden();
  return level;
}
module.exports = {
  hasPermission: p,
  isHost,
  memberOf,
  maySeeSummary,
  mayRead,
  assertSummary,
  assertRead,
  assertMessageAuthor,
  assertHost,
  moderationLevel,
  assertLocalModeration,
  assertCanModerateTarget,
  canDeleteSession,
};
