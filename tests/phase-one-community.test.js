const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost:5432/unused';

const settings = require('../src/config/settings');
const policy = require('../src/policies/session-policy');
const { CommunityAdapter } = require('../src/integrations/community');
const { assertSessionCreator } = require('../src/services/prayer-service');

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('Community prayer creator check forwards the bearer token and accepts an active owner', async (t) => {
  const seen = [];
  const server = await listen((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    const data = req.url.endsWith('/membership')
      ? { role: 'OWNER', status: 'ACTIVE' }
      : { id: '17', isChurchCommunity: true };
    res.end(JSON.stringify({ data, meta: {} }));
  });
  t.after(() => server.close());
  settings.integrations.communityBaseUrl = `http://127.0.0.1:${server.address().port}`;

  const membership = await new CommunityAdapter().assertPrayerCreator(17n, { accessToken: 'user-access-token' });
  assert.equal(membership.role, 'OWNER');
  assert.deepEqual(
    new Set(seen.map((request) => `${request.url}:${request.authorization}`)),
    new Set(['/v1/groups/17:Bearer user-access-token', '/v1/groups/17/membership:Bearer user-access-token']),
  );
});

test('Community prayer creator check accepts a delegated active member', async (t) => {
  const server = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    const data = req.url.endsWith('/membership')
      ? { role: 'MEMBER', status: 'ACTIVE', canCreatePrayer: true }
      : { id: '17', isChurchCommunity: true };
    res.end(JSON.stringify({ data, meta: {} }));
  });
  t.after(() => server.close());
  settings.integrations.communityBaseUrl = `http://127.0.0.1:${server.address().port}`;

  const membership = await new CommunityAdapter().assertPrayerCreator(17n, { accessToken: 'user-access-token' });
  assert.equal(membership.canCreatePrayer, true);
});

test('Community owner check distinguishes the owner from a delegated prayer creator', async (t) => {
  let role = 'OWNER';
  const server = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: { role, status: 'ACTIVE', canCreatePrayer: true }, meta: {} }));
  });
  t.after(() => server.close());
  settings.integrations.communityBaseUrl = `http://127.0.0.1:${server.address().port}`;

  const adapter = new CommunityAdapter();
  assert.equal(await adapter.isOwner(17n, { accessToken: 'owner-token' }), true);
  role = 'MEMBER';
  assert.equal(await adapter.isOwner(17n, { accessToken: 'member-token' }), false);
});

test('Community prayer creator check rejects a member without delegated permission', async (t) => {
  const server = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    const data = req.url.endsWith('/membership')
      ? { role: 'MEMBER', status: 'ACTIVE', canCreatePrayer: false }
      : { id: '17', isChurchCommunity: false };
    res.end(JSON.stringify({ data, meta: {} }));
  });
  t.after(() => server.close());
  settings.integrations.communityBaseUrl = `http://127.0.0.1:${server.address().port}`;

  await assert.rejects(
    new CommunityAdapter().assertPrayerCreator(17n, { accessToken: 'user-access-token' }),
    (error) => error.statusCode === 403 && error.code === 'COMMUNITY_PRAYER_PERMISSION_REQUIRED',
  );
});

test('automatic community schedule resolves a weekly window in its own timezone', () => {
  const { automaticOccurrences } = require('../src/workers/schedulers');
  const occurrences = automaticOccurrences(
    {
      groupId: '17',
      groupName: 'Приход святителя Николая',
      ownerUserId: '7',
      timezone: 'Europe/Moscow',
      windows: [{ id: '31', weekday: 1, startMinute: 780, endMinute: 840, label: 'Молебен' }],
    },
    new Date('2026-09-21T09:55:00.000Z'),
  );
  assert.equal(occurrences.length, 1);
  assert.equal(occurrences[0].plannedAt.toISOString(), '2026-09-21T10:00:00.000Z');
  assert.equal(occurrences[0].plannedEndAt.toISOString(), '2026-09-21T11:00:00.000Z');
  assert.match(occurrences[0].key, /community:17:window:31:start:/);
});

test('a weekly prayer keeps its text and group visibility and gets a new occurrence next week', () => {
  const { automaticOccurrences } = require('../src/workers/schedulers');
  const plan = {
    groupId: '23',
    groupName: 'Приход',
    ownerUserId: '7',
    groupType: 'INVITE_ONLY',
    timezone: 'Europe/Moscow',
    windows: [{ id: '31', weekday: 1, startMinute: 1430, endMinute: 1440, prayerTextId: '18' }],
  };
  const [first] = automaticOccurrences(plan, new Date('2026-12-14T20:50:00Z'));
  const [next] = automaticOccurrences(plan, new Date('2026-12-21T20:50:00Z'));
  assert.equal(first.prayerTextId, '18');
  assert.equal(first.visibility, 'INVITE_ONLY');
  assert.equal(first.plannedEndAt.toISOString(), '2026-12-14T21:00:00.000Z');
  assert.notEqual(first.key, next.key);
  assert.deepEqual(automaticOccurrences(plan, first.plannedEndAt), []);
});

test('session creation supports legacy layperson, clergy and church accounts', () => {
  assert.doesNotThrow(() => assertSessionCreator({ accountType: 'clergy', verified: true }));
  assert.doesNotThrow(() => assertSessionCreator({ accountType: 'church', verified: true }));
  assert.doesNotThrow(() => assertSessionCreator({ accountType: 'clergy', verified: false }));
  assert.doesNotThrow(() => assertSessionCreator({ accountType: 'layperson', verified: true, permissions: new Set() }));
  assert.throws(
    () => assertSessionCreator({ accountType: 'layperson', permissions: new Set(['prayer.sessions.manage']) }),
    (error) => error.statusCode === 403 && error.code === 'SESSION_CREATOR_REQUIRED',
  );
  assert.throws(
    () => assertSessionCreator({ accountType: 'layperson', permissions: new Set(['*']) }),
    (error) => error.statusCode === 403 && error.code === 'SESSION_CREATOR_REQUIRED',
  );
  assert.throws(
    () => assertSessionCreator({ accountType: 'service', verified: true, permissions: new Set() }),
    (error) => error.statusCode === 403 && error.code === 'SESSION_CREATOR_REQUIRED',
  );
});

test('global session permission does not replace owner check for a community session', () => {
  const linked = { createdByUserId: 7n, communityId: 17n };
  const manager = { userId: '8', permissions: new Set(['prayer.sessions.manage']) };
  assert.throws(
    () => policy.assertHost(linked, manager),
    (error) => error.statusCode === 403,
  );
  assert.doesNotThrow(() => policy.assertHost(linked, { userId: '7', permissions: new Set() }));
});
