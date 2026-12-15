const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../src/policies/session-policy');
const presenters = require('../src/api/presenters');
const publicReadRateLimit = require('../src/middleware/public-read-rate-limit');
const {
  explicitApprovalRequired,
  approvalWaivedForCreator,
  creatorAutoApproved,
  autoApprove,
  approvalRequiredForSession,
  mayUseCustomPrayerText,
  assertSessionCreator,
  assertLegacySessionType,
  LEGACY_SESSION_DURATION_MS,
  normalizeSessionBody,
} = require('../src/services/prayer-service');

const auth = (userId, permissions = []) => ({ userId: String(userId), permissions: new Set(permissions) });
const session = (visibility, members = []) => ({
  id: 1n,
  createdByUserId: 1n,
  visibility,
  status: 'SCHEDULED',
  deletedAt: null,
  members,
});

test('public read limits separate browser, IP, search and authenticated identities', () => {
  const guestHeaders = { 'x-guest-session-id': '755d0b4a-2c2f-4ad4-8c15-a17f78b97240' };
  const guest = { auth: null, headers: guestHeaders, ip: '192.0.2.8', query: {} };
  assert.equal(publicReadRateLimit.guestReadKey(guest), guestHeaders['x-guest-session-id']);
  assert.equal(publicReadRateLimit.guestIpKey(guest), '192.0.2.8');
  assert.equal(publicReadRateLimit.guestSearchKey(guest), null);
  assert.equal(
    publicReadRateLimit.guestSearchKey({ ...guest, query: { q: 'молитва' } }),
    guestHeaders['x-guest-session-id'],
  );
  assert.equal(publicReadRateLimit.authenticatedReadKey({ auth: { userId: '42' } }), '42');
  assert.equal(publicReadRateLimit.guestReadKey({ ...guest, auth: { userId: '42' } }), null);
  assert.equal(publicReadRateLimit.guestReadKey({ ...guest, params: { sessionId: 'not-a-number' } }), null);
});

test('anonymous access is limited to public safe reading', () => {
  assert.equal(policy.maySeeSummary(session('INVITE_ONLY'), null), false);
  assert.equal(policy.maySeeSummary(session('INVITE_ONLY'), auth(3)), false);
  assert.equal(policy.maySeeSummary(session('PRIVATE'), null), false);
  assert.equal(policy.mayRead(session('PUBLIC'), null), true);
  assert.equal(policy.mayRead({ ...session('PUBLIC'), status: 'DRAFT' }, null), false);
  assert.equal(policy.maySeeSummary({ ...session('PUBLIC'), status: 'CANCELLED' }, null), false);
  assert.equal(policy.mayRead(session('PRIVATE'), auth(3)), false);
});

test('former admitted member may read history while invited and banned members may not', () => {
  assert.equal(policy.mayRead(session('INVITE_ONLY', [{ userId: 2n, status: 'LEFT' }]), auth(2)), true);
  assert.equal(policy.mayRead(session('INVITE_ONLY', [{ userId: 2n, status: 'INVITED' }]), auth(2)), false);
  assert.equal(policy.mayRead(session('PUBLIC', [{ userId: 2n, status: 'BANNED' }]), auth(2)), false);
});

test('only active members of a live session may post prayer names', () => {
  const live = { ...session('PUBLIC'), status: 'LIVE' };
  assert.doesNotThrow(() =>
    policy.assertMessageAuthor({ ...live, members: [{ userId: 2n, status: 'ACTIVE' }] }, auth(2)),
  );
  for (const status of ['LEFT', 'INVITED']) {
    assert.throws(
      () => policy.assertMessageAuthor({ ...live, members: [{ userId: 2n, status }] }, auth(2)),
      (error) => error.statusCode === 403 && error.code === 'ACCESS_DENIED',
    );
  }
  assert.throws(
    () => policy.assertMessageAuthor({ ...live, members: [{ userId: 2n, status: 'BANNED' }] }, auth(2)),
    (error) => error.statusCode === 403 && error.code === 'MEMBER_BANNED',
  );
  assert.throws(
    () => policy.assertMessageAuthor({ ...session('PUBLIC'), members: [{ userId: 2n, status: 'ACTIVE' }] }, auth(2)),
    (error) => error.statusCode === 409 && error.code === 'STATE_CONFLICT',
  );
});

test('wildcard permission grants global Prayer permissions', () => {
  const administrator = auth(9, ['*']);
  assert.equal(policy.hasPermission(administrator, 'prayer.sessions.manage'), true);
  assert.equal(policy.mayRead(session('PRIVATE'), administrator), true);
});

test('every active legacy account may provide its own prayer text', () => {
  assert.equal(mayUseCustomPrayerText(auth(9), true), true);
  assert.equal(mayUseCustomPrayerText(auth(9, ['prayer.custom_text.use'])), true);
  assert.equal(mayUseCustomPrayerText({ ...auth(9), accountType: 'layperson' }), true);
  assert.equal(mayUseCustomPrayerText({ ...auth(9), accountType: 'service' }), false);
});

test('every request records approval and trusted creators are approved automatically', () => {
  assert.equal(explicitApprovalRequired({ ...auth(9), accountType: 'church', verified: false }, null, 'REGULAR'), true);
  assert.equal(explicitApprovalRequired({ ...auth(9), accountType: 'church', verified: true }, null, 'REGULAR'), true);
  assert.equal(explicitApprovalRequired({ ...auth(9), accountType: 'clergy', verified: true }, 12n, 'REGULAR'), true);
  assert.equal(
    explicitApprovalRequired({ ...auth(9), accountType: 'layperson', verified: true }, 12n, 'REGULAR'),
    true,
  );
  assert.equal(
    explicitApprovalRequired({ ...auth(9), accountType: 'layperson', verified: true }, null, 'FAMILY'),
    true,
  );
  assert.equal(creatorAutoApproved({ ...auth(9), accountType: 'layperson', verified: true }), false);
  assert.equal(creatorAutoApproved({ ...auth(9), accountType: 'church', verified: false }), false);
  assert.equal(creatorAutoApproved({ ...auth(9), accountType: 'church', verified: true }), true);
  assert.equal(creatorAutoApproved({ ...auth(9), accountType: 'clergy', verified: true }), true);
  assert.equal(creatorAutoApproved(auth(9, ['prayer.sessions.manage'])), true);
  assert.equal(approvalWaivedForCreator({ ...auth(9), accountType: 'clergy', verified: true }, 'REGULAR'), true);
  assert.equal(
    approvalRequiredForSession(
      { ...auth(10), accountType: 'clergy', verified: true },
      { createdByUserId: 9n, approvalRequired: true, format: 'REGULAR', approval: { assignedToUserId: null } },
    ),
    true,
  );
});

test('automatic approval records its creator as the reviewer', async () => {
  const updates = [];
  const tx = {
    sessionApproval: {
      update: async (value) => {
        updates.push(value);
        return { ...value.data, requestedAt: new Date('2099-01-01T00:00:00.123Z') };
      },
    },
  };
  await autoApprove(tx, { id: 17n }, auth(9, ['prayer.sessions.manage']));
  assert.equal(updates.length, 2);
  assert.equal(updates[1].data.status, 'APPROVED');
  assert.equal(updates[1].data.reviewedAt.toISOString(), '2099-01-01T00:00:00.124Z');
  assert.equal(updates[1].data.reviewedByUserId, 9n);
  assert.equal(updates[1].data.reason, 'auto_approved_by_creator_account_type');
});

test('legacy creators and session type matrix are enforced', () => {
  assert.doesNotThrow(() => assertSessionCreator({ ...auth(9), accountType: 'layperson' }));
  assert.throws(
    () => assertSessionCreator({ ...auth(9, ['prayer.sessions.manage']), accountType: 'layperson' }),
    (error) => error.statusCode === 403 && error.code === 'SESSION_CREATOR_REQUIRED',
  );
  assert.doesNotThrow(() => assertLegacySessionType('FAMILY', 'NORMAL', 'INVITE_ONLY'));
  assert.doesNotThrow(() => assertLegacySessionType('REGULAR', 'SOS', 'PUBLIC'));
  assert.doesNotThrow(() => assertLegacySessionType('REGULAR', 'NORMAL', 'PUBLIC'));
  assert.doesNotThrow(() => assertLegacySessionType('REGULAR', 'NORMAL', 'INVITE_ONLY'));
  assert.throws(() => assertLegacySessionType('FAMILY', 'SOS', 'INVITE_ONLY'));
  assert.throws(() => assertLegacySessionType('FAMILY', 'NORMAL', 'PUBLIC'));
  assert.throws(() => assertLegacySessionType('REGULAR', 'SOS', 'INVITE_ONLY'));
});

test('legacy schedule derives a three-hour end and private is an invite-only alias', () => {
  const plannedAt = new Date('2026-11-14T09:00:00.000Z');
  const normalized = normalizeSessionBody({
    name: 'Молитва',
    description: 'Описание',
    visibility: 'private',
    plannedAt: plannedAt.toISOString(),
  });
  assert.equal(normalized.visibility, 'INVITE_ONLY');
  assert.equal(normalized.plannedEndAt.getTime() - normalized.plannedAt.getTime(), LEGACY_SESSION_DURATION_MS);
  assert.equal(LEGACY_SESSION_DURATION_MS, 3 * 60 * 60 * 1000);
});

test('presence projection counts distinct registered users', () => {
  const source = require('node:fs').readFileSync(require.resolve('../src/services/presence-service'), 'utf8');
  assert.match(source, /COUNT\(DISTINCT user_id\)/);
});

test('session deletion is available to the author and global Prayer moderators', () => {
  const current = session('PUBLIC');
  assert.equal(policy.canDeleteSession(current, auth(1)), true);
  assert.equal(policy.canDeleteSession(current, auth(7, ['prayer.moderation.manage'])), true);
  assert.equal(policy.canDeleteSession(current, auth(8, ['prayer.sessions.manage'])), true);
  assert.equal(policy.canDeleteSession(current, auth(9)), false);
});

test('local moderator cannot target another moderator and nobody can target host', () => {
  const current = session('PUBLIC', [{ userId: 2n, status: 'ACTIVE', role: 'MODERATOR' }]);
  assert.throws(() => policy.assertCanModerateTarget(current, auth(2), { userId: 3n, role: 'MODERATOR' }));
  assert.throws(() => policy.assertCanModerateTarget(current, auth(1), { userId: 2n, role: 'HOST' }));
});

test('anonymous presenter is an explicit whitelist without internal or personal fields', () => {
  const dto = presenters.publicSessionDetail({
    ...session('PUBLIC'),
    name: 'Public prayer',
    description: 'Text',
    format: 'REGULAR',
    urgency: 'NORMAL',
    prayerSource: 'CUSTOM',
    prayerTextId: 11n,
    prayerNameSnapshot: 'Prayer',
    prayerTextSnapshot: 'Body',
    prayerCategoryNameSnapshot: null,
    contentRevision: 7,
    approval: { reason: 'internal' },
    integration: { mediaRoomExternalId: 'provider-room' },
    coverAssetId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    plannedAt: new Date(),
    plannedEndAt: new Date(),
    startedAt: null,
    endedAt: null,
    memberOnlineCount: 2,
    _count: { likes: 2, guestConnections: 1 },
  });
  assert.equal(dto.guestOnlineCount, 1);
  assert.equal(dto.memberOnlineCount, 2);
  assert.equal(dto.onlineCount, 3);
  assert.deepEqual(dto.guestCapacity, { limit: 30, used: 1, remaining: 29 });
  assert.equal(dto.prayerTextId, '11');
  for (const field of [
    'createdByUserId',
    'owner',
    'ownerUserId',
    'contentRevision',
    'approval',
    'integration',
    'me',
    'recordingRequested',
  ]) {
    assert.equal(Object.hasOwn(dto, field), false, field);
  }
});

test('member presenter contains legacy owner, account type, ban and speak capabilities', () => {
  const dto = presenters.member(
    { userId: 7n, role: 'HOST', voiceRole: 'SPEAKER', status: 'ACTIVE', joinedAt: new Date() },
    true,
    { displayName: 'Отец Алексий', accountType: 'clergy', avatarUrl: null },
  );
  assert.equal(dto.owner, true);
  assert.equal(dto.name, 'Отец Алексий');
  assert.equal(dto.accountType, 'clergy');
  assert.equal(dto.banned, false);
  assert.equal(dto.canSpeak, true);
});

test('session start capability follows the server-side planned window', () => {
  const currentTime = Date.now();
  const baseSession = {
    id: 18n,
    communityId: null,
    createdByUserId: 9n,
    name: 'Запланированная молитва',
    description: '',
    visibility: 'PUBLIC',
    format: 'REGULAR',
    urgency: 'NORMAL',
    status: 'SCHEDULED',
    coverAssetId: null,
    prayerTextId: null,
    prayerCategoryId: null,
    prayerNameSnapshot: null,
    prayerTextSnapshot: null,
    prayerCategoryNameSnapshot: null,
    prayerSource: 'UNSPECIFIED',
    recordingRequested: false,
    transcriptionRequested: false,
    plannedAt: new Date(currentTime - 60_000),
    plannedEndAt: new Date(currentTime + 60_000),
    startedAt: null,
    endedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    contentRevision: 1,
    approval: { status: 'APPROVED', contentRevision: 1, requestNumber: 1 },
    integration: null,
    members: [],
    _count: { likes: 0, guestConnections: 0 },
  };
  assert.equal(presenters.sessionDetail(baseSession, auth(9)).capabilities.start, true);
  assert.equal(
    presenters.sessionDetail({ ...baseSession, plannedAt: new Date(currentTime + 60_000) }, auth(9)).capabilities.start,
    false,
  );
  assert.equal(presenters.sessionDetail(baseSession, auth(10)).capabilities.start, false);
});
