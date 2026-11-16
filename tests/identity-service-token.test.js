const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.DATABASE_URL = 'postgresql://prayer:example@localhost:5432/prayer?schema=prayer';
process.env.NODE_ENV = 'test';
process.env.PRAYER_SERVICE_PRIVATE_KEY = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
process.env.PRAYER_SERVICE_KEY_ID = 'prayer-test-key';
process.env.PRAYER_SERVICE_SUBJECT = 'prayer';
process.env.SERVICE_JWT_ISSUER = 'molitva-services';
process.env.IDENTITY_SERVICE_AUDIENCE = 'identity-internal';
process.env.SERVICE_JWT_TTL_SECONDS = '120';

const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

test('Identity calls use signed, short-lived and endpoint-scoped RS256 service JWTs', async () => {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ url: req.url, token: req.headers.authorization?.slice(7), body: raw && JSON.parse(raw) });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/verify') return res.end(JSON.stringify({ data: { active: true, claims: { sub: '7' } } }));
    if (req.url === '/internal/v1/users/context/batch') return res.end(JSON.stringify({ data: [] }));
    if (req.url === '/internal/v1/prayer/reviewers') return res.end(JSON.stringify({ data: [] }));
    if (req.url === '/internal/v1/users/7/notification-target')
      return res.end(JSON.stringify({ data: { enabled: false } }));
    if (req.url === '/internal/v1/users/7/context')
      return res.end(
        JSON.stringify({
          data: {
            id: '7',
            status: 'ACTIVE',
            reviewStatus: 'APPROVED',
            permissions: ['prayer.requests.review'],
          },
        }),
      );
    res.statusCode = 404;
    return res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const settings = require('../src/config/settings');
    settings.auth.mode = 'remote';
    settings.auth.identityBaseUrl = `http://127.0.0.1:${server.address().port}`;
    settings.auth.verifyPath = '/verify';
    const { IdentityAdapter } = require('../src/integrations/identity');
    const identity = new IdentityAdapter();
    await identity.verifyAccessToken('access-token', { headers: {} });
    await identity.profiles(['7']);
    await identity.assertReviewer('7');
    await identity.availableReviewers();
    await identity.notificationTarget('7');

    assert.deepEqual(
      new Set(seen.map((item) => claims(item.token).scope)),
      new Set([
        'identity.auth.introspect',
        'identity.users.context.read',
        'identity.prayer.reviewers.read',
        'identity.notifications.target.read',
      ]),
    );
    for (const item of seen) {
      const tokenClaims = claims(item.token);
      assert.equal(tokenClaims.iss, 'molitva-services');
      assert.equal(tokenClaims.aud, 'identity-internal');
      assert.equal(tokenClaims.sub, 'prayer');
      assert.ok(tokenClaims.exp - tokenClaims.iat <= 300);
      const parts = item.token.split('.');
      assert.equal(JSON.parse(Buffer.from(parts[0], 'base64url')).kid, 'prayer-test-key');
      assert.equal(
        crypto.verify(
          'RSA-SHA256',
          Buffer.from(`${parts[0]}.${parts[1]}`),
          publicKey,
          Buffer.from(parts[2], 'base64url'),
        ),
        true,
      );
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('production validation requires RSA service auth and monitoring credentials', () => {
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    DOCKER: 'true',
    AUTH_MODE: 'remote',
    IDENTITY_BASE_URL: 'http://identity:3000',
    CONTENT_BASE_URL: 'http://content:3002',
    COMMUNITY_BASE_URL: 'http://community:3001',
    NAME_VALIDATOR_BASE_URL: 'http://name-validator:8080',
    PRAYER_COMMUNITY_ONLY_MODE: 'true',
    MEDIA_BASE_URL: 'https://media.molitvavoina.ru',
    MEDIA_API_PASSWORD: 'media-api-password',
    MEDIA_CREDENTIAL_SECRET: 'media-credential-encryption-secret-1234',
    PRAYER_INVITATION_ENCRYPTION_KEY: 'prayer-invitation-encryption-secret-1234',
    NOTIFICATIONS_BASE_URL: 'http://notifications:3005',
    NOTIFICATIONS_SERVICE_TOKEN: 'notifications-token',
    MEDIA_CALLBACK_SECRET: 'media-callback',
    TRANSCRIPTION_CALLBACK_SECRET: 'transcription-callback',
    IDENTITY_CALLBACK_SECRET: 'identity-callback',
    STORAGE_MODE: 's3',
    PRAYER_S3_INTERNAL_ENDPOINT: 'http://prayer-minio:9000',
    PRAYER_S3_PUBLIC_ENDPOINT: 'https://prayer-assets.example.org',
    PRAYER_S3_BUCKET: 'prayer-assets',
    PRAYER_S3_ACCESS_KEY: 'prayer-app',
    PRAYER_S3_SECRET_KEY: 'storage-secret',
    RABBITMQ_URL: 'amqps://prayer@rabbitmq:5671/%2Fmolitva',
    RABBITMQ_PASSWORD_FILE: '/run/secrets/rabbitmq_password',
    RABBITMQ_TLS_CA_FILE: '/run/secrets/rabbitmq_tls_ca',
    RABBITMQ_TLS_CERT_FILE: '/run/secrets/rabbitmq_tls_cert',
    RABBITMQ_TLS_KEY_FILE: '/run/secrets/rabbitmq_tls_key',
    LEGACY_IDENTITY_EVENTS_ENABLED: 'false',
    METRICS_BEARER_TOKEN: 'monitoring-token',
  };
  const valid = spawnSync(process.execPath, ['-e', "require('./src/config/validate').validateConfiguration()"], {
    cwd: path.resolve(__dirname, '..'),
    env,
    encoding: 'utf8',
  });
  assert.equal(valid.status, 0, valid.stderr);
  const tooLong = spawnSync(process.execPath, ['-e', "require('./src/config/validate').validateConfiguration()"], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...env, SERVICE_JWT_TTL_SECONDS: '301' },
    encoding: 'utf8',
  });
  assert.notEqual(tooLong.status, 0);
  assert.match(tooLong.stderr, /SERVICE_JWT_TTL_SECONDS must be <= 300/);
});
