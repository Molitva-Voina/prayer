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

test('session creation is limited to clergy and church accounts', () => {
  assert.doesNotThrow(() => assertSessionCreator({ accountType: 'clergy', verified: true }));
  assert.doesNotThrow(() => assertSessionCreator({ accountType: 'church', verified: true }));
  assert.doesNotThrow(() => assertSessionCreator({ accountType: 'clergy', verified: false }));
  assert.doesNotThrow(() =>
    assertSessionCreator({ accountType: 'layperson', permissions: new Set(['prayer.sessions.manage']) }),
  );
  assert.doesNotThrow(() => assertSessionCreator({ accountType: 'layperson', permissions: new Set(['*']) }));
  assert.throws(
    () => assertSessionCreator({ accountType: 'layperson', verified: true, permissions: new Set() }),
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
