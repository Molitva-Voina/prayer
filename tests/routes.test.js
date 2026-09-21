const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('OpenAPI contains every endpoint declared in tz.md with its HTTP method', () => {
  const root = path.join(__dirname, '..');
  const specification = fs.readFileSync(path.join(root, 'openapi.yaml'), 'utf8');
  const requirements = fs.readFileSync(path.join(root, 'tz.md'), 'utf8');
  const endpoints = [...requirements.matchAll(/^\| (GET|POST|PUT|PATCH|DELETE) `([^`]+)`/gm)];
  assert.ok(endpoints.length > 60);
  for (const [, method, rawPath] of endpoints) {
    const apiPath = rawPath.replace(/:([A-Za-z]+)/g, '{$1}');
    const marker = `  ${apiPath}:`;
    const start = specification.indexOf(marker);
    assert.notEqual(start, -1, `Missing OpenAPI path: ${method} ${apiPath}`);
    const rest = specification.slice(start + marker.length);
    const nextPath = rest.search(/^  \/[^\n]+:/m);
    const block = nextPath < 0 ? rest : rest.slice(0, nextPath);
    assert.match(
      block,
      new RegExp(`^    ${method.toLowerCase()}:`, 'm'),
      `Missing OpenAPI operation: ${method} ${apiPath}`,
    );
  }
});

test('v2 guest routes and security scheme are documented', () => {
  const specification = fs.readFileSync(path.join(__dirname, '../openapi.yaml'), 'utf8');
  for (const route of [
    '/sessions/{sessionId}/guest-access',
    '/sessions/{sessionId}/guest-connections',
    '/sessions/{sessionId}/guest-connections/{connectionId}/heartbeat',
    '/sessions/{sessionId}/guest-connections/{connectionId}/media-token',
  ])
    assert.match(specification, new RegExp(`^  ${route.replace(/[{}]/g, '\\$&')}:`, 'm'));
  assert.match(specification, /guestToken:\s*\{\s*type:\s*apiKey,\s*in:\s*header,\s*name:\s*X-Guest-Token/);
  assert.match(specification, /publish:\s*\{\s*type:\s*boolean,\s*const:\s*false\s*\}/);
});

test('Express exposes health and protects authenticated routes', async () => {
  process.env.AUTH_MODE = 'trusted_headers';
  process.env.DATABASE_URL = 'postgresql://prayer:example@localhost:5432/prayer?schema=prayer';
  const app = require('../src/app');
  const server = app.listen(0);
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const mine = await fetch(`${base}/api/v1/sessions/mine`);
    assert.equal(mine.status, 401);
    const voiceRole = await fetch(`${base}/api/v1/sessions/8/members/2/voice-role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voiceRole: 'speaker', reason: 'test' }),
    });
    assert.equal(voiceRole.status, 401);
    const guestAsBearer = await fetch(`${base}/api/v1/sessions/mine`, { headers: { 'X-Guest-Token': 'x'.repeat(43) } });
    assert.equal(guestAsBearer.status, 401);
    const invalidAuth = await fetch(`${base}/api/v1/sessions`, { headers: { Authorization: 'Bearer invalid' } });
    assert.equal(invalidAuth.status, 401);
    assert.equal((await invalidAuth.json()).error.code, 'AUTH_INVALID');
    assert.match(invalidAuth.headers.get('vary'), /Authorization/i);
    assert.equal(invalidAuth.headers.get('cache-control'), 'private, no-store');
    const invalid = await fetch(`${base}/api/v1/sessions/not-a-number`);
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await require('../src/api/models').prisma.$disconnect();
  }
});
