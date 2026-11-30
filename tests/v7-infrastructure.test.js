const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const sharp = require('sharp');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://prayer:example@localhost:5432/prayer?schema=prayer';

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('v7 Compose owns a private MinIO bucket and does not publish the console', () => {
  const compose = read('docker-compose.yml');
  const policy = JSON.parse(read('ops/minio-prayer-policy.json'));
  assert.match(compose, /prayer-minio:/);
  assert.match(compose, /prayer-minio-data:\/data/);
  assert.match(compose, /mc anonymous set none prayer\/prayer-assets/);
  assert.match(compose, /mc ilm rule add --expire-days 1 --prefix tmp\//);
  assert.doesNotMatch(compose, /9001:9001/);
  assert.ok(
    policy.Statement.every((statement) => statement.Resource.every((value) => value.includes('prayer-assets'))),
  );
});

test('production migration and database use the same Prayer password', () => {
  const compose = read('docker-compose.production.yml');
  assert.match(compose, /prayer-migrate:\s+[\s\S]*DATABASE_URL: postgresql:\/\/prayer:\$\{PRAYER_POSTGRES_PASSWORD:/);
  assert.match(compose, /prayer-db:\s+[\s\S]*POSTGRES_PASSWORD: \$\{PRAYER_POSTGRES_PASSWORD:/);
});

test('presigned upload uses the public endpoint while object operations retain the internal endpoint', async () => {
  const settings = require('../src/config/settings');
  settings.runtime.storageMode = 's3';
  settings.runtime.s3InternalEndpoint = 'http://prayer-minio:9000';
  settings.runtime.s3PublicEndpoint = 'https://assets.example.org';
  settings.runtime.s3Bucket = 'prayer-assets';
  settings.runtime.s3AccessKey = 'prayer-app';
  settings.runtime.s3SecretKey = 'test-secret';
  const { StorageAdapter } = require('../src/integrations/storage');
  const storage = new StorageAdapter();
  const signed = await storage.createUploadUrl(
    'tmp/2026-09-08/5d9f9314-e022-4dd8-8f03-91599dd59671',
    'image/png',
    128,
    300,
  );
  assert.match(signed.url, /^https:\/\/assets\.example\.org\/prayer-assets\/tmp\//);
  assert.doesNotMatch(signed.url, /prayer-minio/);
  storage.destroy();
});

test('image normalization decodes content, strips metadata and emits bounded WebP', async () => {
  const source = await sharp({ create: { width: 32, height: 16, channels: 3, background: '#ffffff' } })
    .png()
    .withMetadata({ comment: 'private metadata' })
    .toBuffer();
  const { normalizeImage } = require('../src/services/asset-service');
  const result = await normalizeImage(source, 'image/png');
  const metadata = await sharp(result.buffer).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.width, 32);
  assert.equal(metadata.height, 16);
  assert.equal(metadata.exif, undefined);
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
});

test('event envelope is versioned, minimal and rejects sensitive payload fields', () => {
  const {
    eventEnvelope,
    validateIdentityEnvelope,
    validateTranscriptionEnvelope,
  } = require('../src/integrations/event-bus');
  const envelope = eventEnvelope({
    id: '5d9f9314-e022-4dd8-8f03-91599dd59671',
    topic: 'prayer.session.scheduled.v1',
    createdAt: new Date('2026-09-08T00:00:00.000Z'),
    payload: {
      version: 1,
      sessionId: 'aa5b2325-6c14-4fec-a6ce-547ecf14a291',
      scheduledAt: '2026-09-08T00:00:00.000Z',
    },
  });
  assert.equal(envelope.eventType, 'prayer.session.scheduled');
  assert.equal(envelope.eventVersion, 1);
  assert.deepEqual(Object.keys(envelope.payload).sort(), ['scheduledAt', 'sessionId']);
  assert.throws(
    () =>
      eventEnvelope({
        id: envelope.eventId,
        topic: 'prayer.session.updated.v1',
        createdAt: new Date(),
        payload: {
          version: 1,
          sessionId: 'aa5b2325-6c14-4fec-a6ce-547ecf14a291',
          prayerText: 'private',
        },
      }),
    /forbidden/,
  );
  assert.equal(
    validateIdentityEnvelope({
      eventId: envelope.eventId,
      eventType: 'identity.account.blocked',
      eventVersion: 1,
      occurredAt: '2026-09-08T00:00:00.000Z',
      producer: 'identity',
      correlationId: null,
      causationId: null,
      payload: { userId: '7', authorizationVersion: '2', status: 'BLOCKED' },
    }).payload.authorizationVersion,
    '2',
  );
  assert.equal(
    validateTranscriptionEnvelope({
      eventId: '70c774f0-2691-4a3a-a679-738088c68bdd',
      eventType: 'transcriber.transcription.succeeded',
      eventVersion: 1,
      occurredAt: '2026-09-10T10:02:00.000Z',
      producer: 'transcriber',
      correlationId: 'transcription-job-1',
      causationId: envelope.eventId,
      payload: {
        jobId: '973d859b-6a56-4fca-b9ee-d0fc340599f8',
        sessionId: '314',
        transcriptionText: 'Текст молитвы',
      },
    }).payload.transcriptionText,
    'Текст молитвы',
  );
});

test('Notifications receives the canonical command with service idempotency', async () => {
  const settings = require('../src/config/settings');
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ headers: req.headers, body: JSON.parse(raw) });
    res.writeHead(202, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ deliveryId: '5d9f9314-e022-4dd8-8f03-91599dd59671', status: 'pending' }));
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    settings.integrations.notificationsBaseUrl = `http://127.0.0.1:${server.address().port}`;
    settings.integrations.notificationsToken = 'development-service-token';
    const { NotificationAdapter } = require('../src/integrations/notifications');
    await new NotificationAdapter().deliver(
      {
        eventId: '5d9f9314-e022-4dd8-8f03-91599dd59671',
        topic: 'prayer.notification.reminder',
        deliveryTarget: { enabled: true, email: 'user@example.org', locale: 'ru' },
        payload: {
          version: 1,
          sessionId: '7',
          contentRevision: 3,
          plannedAt: '2026-09-08T12:00:00.000Z',
        },
      },
      '5d9f9314-e022-4dd8-8f03-91599dd59671',
    );
    assert.equal(seen[0].headers['idempotency-key'], '5d9f9314-e022-4dd8-8f03-91599dd59671');
    assert.equal(seen[0].body.templateCode, 'prayer.session-reminder');
    assert.equal(seen[0].body.requestedBy, 'prayer');
    assert.equal(seen[0].body.channel, 'email');
    assert.equal(seen[0].body.html, undefined);
    assert.deepEqual(seen[0].body.variables, {
      sessionId: '7',
      contentRevision: 3,
      plannedAt: '2026-09-08T12:00:00.000Z',
    });
    assert.equal(seen[0].body.variables.version, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Notifications maps a session start to the start email template', async () => {
  const { templateCodes, templateVariablesFor } = require('../src/integrations/notifications');
  assert.equal(templateCodes['prayer.notification.session_started'], 'prayer.session-started');
  assert.deepEqual(
    templateVariablesFor('prayer.notification.session_started', {
      version: 1,
      sessionId: '45',
      contentRevision: 4,
      startedAt: '2026-11-30T20:00:00.000Z',
    }),
    {
      sessionId: '45',
      contentRevision: 4,
      startedAt: '2026-11-30T20:00:00.000Z',
    },
  );
});
