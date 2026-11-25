const { toJsonSafe } = require('../../utils/json');
const settings = require('../../config/settings');

const lower = (value) => (typeof value === 'string' ? value.toLowerCase() : value);
const guestCapacity = (session) => {
  const limit = settings.runtime.guestCapacityPerSession;
  const used = session._count?.guestConnections ?? session.guestOnlineCount ?? 0;
  return { limit, used, remaining: Math.max(0, limit - used) };
};
const base = (session) => ({
  id: String(session.id),
  communityId: session.communityId ? String(session.communityId) : null,
  name: session.name,
  visibility: lower(session.visibility),
  format: lower(session.format),
  urgency: lower(session.urgency),
  status: lower(session.status),
  coverAssetId: session.coverAssetId ? String(session.coverAssetId) : null,
  plannedAt: session.plannedAt,
  plannedEndAt: session.plannedEndAt,
  startedAt: session.startedAt,
  endedAt: session.endedAt,
  owner: { userId: String(session.createdByUserId) },
  ownerUserId: String(session.createdByUserId),
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
});
function sessionCard(session, { privateSummary = false } = {}) {
  const guestOnlineCount = session._count?.guestConnections ?? session.guestOnlineCount ?? 0;
  const memberOnlineCount = session.memberOnlineCount ?? 0;
  return {
    ...base(session),
    prayerTextId: session.prayerTextId ? String(session.prayerTextId) : null,
    prayerCategoryId: session.prayerCategoryId ? String(session.prayerCategoryId) : null,
    prayer: {
      name: session.prayerNameSnapshot,
      text: session.prayerTextSnapshot,
      categoryName: session.prayerCategoryNameSnapshot,
    },
    isPrivate: session.visibility !== 'PUBLIC',
    interestCount: session._count?.likes ?? session.interestCount ?? 0,
    interested: Array.isArray(session.likes) ? session.likes.length > 0 : undefined,
    approval: session.approval ? { status: lower(session.approval.status) } : null,
    guestOnlineCount,
    memberOnlineCount,
    onlineCount: guestOnlineCount + memberOnlineCount,
    ...(privateSummary ? {} : { description: session.description }),
  };
}
function sessionDetail(session, auth) {
  const member = session.members?.find((row) => String(row.userId) === auth?.userId);
  const currentTime = new Date();
  const approvalReady = ['APPROVED', 'WAIVED'].includes(session.approval?.status);
  const startWindowOpen = Boolean(
    session.status === 'SCHEDULED' &&
      session.plannedAt &&
      session.plannedEndAt &&
      session.plannedAt <= currentTime &&
      currentTime < session.plannedEndAt,
  );
  return {
    ...sessionCard(session),
    description: session.description,
    contentRevision: session.contentRevision,
    prayerSource: lower(session.prayerSource),
    prayerTextId: session.prayerTextId ? String(session.prayerTextId) : null,
    prayerCategoryId: session.prayerCategoryId ? String(session.prayerCategoryId) : null,
    prayer: {
      name: session.prayerNameSnapshot,
      text: session.prayerTextSnapshot,
      categoryName: session.prayerCategoryNameSnapshot,
    },
    recordingRequested: session.recordingRequested,
    transcriptionRequested: session.transcriptionRequested,
    chatSettings: {
      enabled: session.chatEnabled !== false,
      slowModeSeconds: session.chatSlowModeSeconds ?? 0,
    },
    guestCapacity: guestCapacity(session),
    approval: session.approval ? approval(session.approval) : null,
    integration: session.integration
      ? {
          provider: session.integration.provider,
          status: lower(session.integration.status),
          updatedAt: session.integration.updatedAt,
        }
      : null,
    me: member
      ? {
          role: lower(member.role),
          voiceRole: lower(member.voiceRole),
          status: lower(member.status),
          mediaAccessVersion: String(member.mediaAccessVersion),
        }
      : null,
    capabilities: {
      edit: Boolean(
        auth && String(session.createdByUserId) === auth.userId && ['DRAFT', 'SCHEDULED'].includes(session.status),
      ),
      join: Boolean(auth && ['SCHEDULED', 'LIVE'].includes(session.status)),
      moderate: Boolean(
        (member && ['HOST', 'MODERATOR'].includes(member.role)) ||
          auth?.permissions?.has('*') ||
          auth?.permissions?.has('prayer.moderation.manage'),
      ),
      start: Boolean(auth && String(session.createdByUserId) === auth.userId && approvalReady && startWindowOpen),
    },
  };
}
function publicSessionCard(session) {
  const guestOnlineCount = session._count?.guestConnections ?? session.guestOnlineCount ?? 0;
  const memberOnlineCount = session.memberOnlineCount ?? 0;
  return {
    id: String(session.id),
    owner: { userId: String(session.createdByUserId) },
    ownerUserId: String(session.createdByUserId),
    communityId: session.communityId ? String(session.communityId) : null,
    name: session.name,
    description: session.description,
    visibility: 'public',
    format: lower(session.format),
    urgency: lower(session.urgency),
    status: lower(session.status),
    coverAssetId: session.coverAssetId ? String(session.coverAssetId) : null,
    prayerTextId: session.prayerTextId ? String(session.prayerTextId) : null,
    prayerCategoryId: session.prayerCategoryId ? String(session.prayerCategoryId) : null,
    prayer: {
      name: session.prayerNameSnapshot,
      text: session.prayerTextSnapshot,
      categoryName: session.prayerCategoryNameSnapshot,
    },
    plannedAt: session.plannedAt,
    plannedEndAt: session.plannedEndAt,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    interestCount: session._count?.likes ?? session.interestCount ?? 0,
    guestOnlineCount,
    memberOnlineCount,
    onlineCount: guestOnlineCount + memberOnlineCount,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}
function publicSessionDetail(session) {
  return {
    ...publicSessionCard(session),
    prayerSource: lower(session.prayerSource),
    prayer: {
      name: session.prayerNameSnapshot,
      text: session.prayerTextSnapshot,
      categoryName: session.prayerCategoryNameSnapshot,
    },
    guestCapacity: guestCapacity(session),
    capabilities: { guestListen: session.status === 'LIVE' },
  };
}
function approval(value) {
  return {
    status: lower(value.status),
    contentRevision: value.contentRevision,
    requestNumber: value.requestNumber,
    requestedByUserId: value.requestedByUserId ? String(value.requestedByUserId) : null,
    assignedToUserId: value.assignedToUserId ? String(value.assignedToUserId) : null,
    reviewedByUserId: value.reviewedByUserId ? String(value.reviewedByUserId) : null,
    requestedAt: value.requestedAt,
    expiresAt: value.expiresAt,
    reviewedAt: value.reviewedAt,
    reason: value.reason,
  };
}
function member(value, online = false, profile = null, includeBan = false) {
  return {
    userId: String(value.userId),
    owner: value.role === 'HOST',
    name: profile?.displayName ?? 'Пользователь',
    accountType: profile?.accountType ?? null,
    role: lower(value.role),
    voiceRole: lower(value.voiceRole),
    status: lower(value.status),
    banned: value.status === 'BANNED',
    canSpeak: value.status === 'ACTIVE' && value.voiceRole === 'SPEAKER',
    online,
    joinedAt: value.joinedAt,
    profile,
    ...(includeBan
      ? {
          bannedAt: value.bannedAt,
          bannedByUserId: value.bannedByUserId ? String(value.bannedByUserId) : null,
          banReason: value.banReason,
        }
      : {}),
  };
}
function message(value, includeModeration = false) {
  return {
    id: String(value.id),
    sessionId: String(value.sessionId),
    authorUserId: String(value.userId),
    body: value.body,
    status: lower(value.status),
    createdAt: value.createdAt,
    ...(includeModeration
      ? {
          moderatedByUserId: value.moderatedByUserId ? String(value.moderatedByUserId) : null,
          moderatedAt: value.moderatedAt,
          moderationReason: value.moderationReason,
        }
      : {}),
  };
}
function publicMessage(value) {
  return {
    id: String(value.id),
    sessionId: String(value.sessionId),
    body: value.body,
    status: lower(value.status),
    createdAt: value.createdAt,
  };
}
function mediaJob(value, operator = false) {
  return {
    id: value.id,
    sessionId: String(value.sessionId),
    kind: lower(value.kind),
    status: lower(value.status),
    sourceJobId: value.sourceJobId,
    resultAvailable: value.status === 'SUCCEEDED',
    createdAt: value.createdAt,
    completedAt: value.completedAt,
    ...(operator ? { provider: value.provider, attemptCount: value.attemptCount, lastError: value.lastError } : {}),
  };
}
module.exports = {
  lower,
  sessionCard,
  sessionDetail,
  publicSessionCard,
  publicSessionDetail,
  approval,
  member,
  message,
  publicMessage,
  mediaJob,
  safe: toJsonSafe,
};
