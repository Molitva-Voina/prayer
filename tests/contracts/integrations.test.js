const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

test('Identity, Content and media adapters use isolated service contracts', async () => {
  process.env.DATABASE_URL = 'postgresql://prayer:example@localhost:5432/prayer?schema=prayer';
  const settings = require('../../src/config/settings');
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body: raw && JSON.parse(raw),
    });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/verify')
      return res.end(
        JSON.stringify({ data: { active: true, claims: { sub: '7' }, permissions: ['prayer.custom_text.use'] } }),
      );
    if (req.url === '/internal/v1/users/7/context')
      return res.end(
        JSON.stringify({
          data: { id: '7', status: 'ACTIVE', accountKind: 'LAYPERSON', permissions: ['prayer.custom_text.use'] },
        }),
      );
    if (req.url === '/api/v1/prayers/11')
      return res.end(
        JSON.stringify({ data: { id: '11', name: 'Prayer', body: 'Text', category: { id: '2', name: 'Category' } } }),
      );
    if (req.url === '/api/v1/prayer-categories')
      return res.end(JSON.stringify({ data: [{ id: '2', name: 'Category' }] }));
    if (req.url === '/createRoom')
      return res.end(
        JSON.stringify({
          status: 'success',
          roomID: 314,
          listener_pin: 'listener-pin',
          speaker_pin: 'speaker-pin',
          coturn_user: '2000000000:314',
          coturn_pass: 'turn-pass',
        }),
      );
    if (req.url === '/getRoomList')
      return res.end(JSON.stringify({ status: 'success', roomList: [{ roomID: 314, active: true }] }));
    if (req.url === '/checkRecord') return res.end(JSON.stringify({ status: 'success', link: '/getRecord/hash-314' }));
    if (['/deleteRoom', '/startRecord', '/stopRecord'].includes(req.url)) {
      return res.end(JSON.stringify({ status: 'success' }));
    }
    res.statusCode = 404;
    return res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    settings.auth.mode = 'remote';
    settings.auth.identityBaseUrl = base;
    settings.auth.verifyPath = '/verify';
    settings.auth.serviceToken = 'identity-secret';
    settings.integrations.contentBaseUrl = base;
    settings.integrations.contentToken = 'content-secret';
    settings.integrations.mediaBaseUrl = base;
    settings.integrations.mediaApiPassword = 'media-secret';
    settings.integrations.mediaCredentialSecret = 'a-test-secret-with-at-least-32-characters';
    settings.integrations.mediaPublicBaseUrl = base;
    const { identity } = require('../../src/integrations/identity');
    const { content } = require('../../src/integrations/content');
    const { media } = require('../../src/integrations/media');
    const subject = await identity.verifyAccessToken('access-token', { headers: {} });
    assert.equal(subject.userId, '7');
    assert.equal(subject.permissions.has('prayer.custom_text.use'), true);
    const snapshot = await content.prayerSnapshot(11n, 2n);
    assert.equal(snapshot.prayerTextSnapshot, 'Text');
    assert.equal(snapshot.prayerTextId, 11n);
    const categorySnapshot = await content.prayerCategorySnapshot(2n);
    assert.equal(categorySnapshot.prayerCategoryId, 2n);
    assert.equal(categorySnapshot.prayerCategoryNameSnapshot, 'Category');
    assert.equal(seen.find((item) => item.url === '/api/v1/prayers/11').authorization, undefined);
    const plannedAt = new Date('2033-05-18T03:33:20.000Z');
    const plannedEndAt = new Date('2033-05-18T04:33:20.000Z');
    const room = await media.createRoom(3n, { plannedAt, plannedEndAt }, 'stable-key');
    assert.equal(room.externalId, '314');
    const guestCredential = await media.issueGuestJoinCredentials(room.credentialCiphertext);
    assert.equal(guestCredential.roomID, 314);
    assert.equal(guestCredential.pin, 'listener-pin');
    assert.equal(guestCredential.coturn_user, '2000000000:314');
    assert.equal(guestCredential.coturn_pass, 'turn-pass');
    assert.equal(guestCredential.websocketUrl, base.replace('http:', 'ws:') + '/ws');
    assert.deepEqual(guestCredential.capabilities, { subscribe: true, publish: false });
    const speakerCredential = await media.issueJoinCredentials(room.credentialCiphertext, 'speaker');
    assert.equal(speakerCredential.pin, 'speaker-pin');
    assert.deepEqual(speakerCredential.capabilities, { subscribe: true, publish: true });
    assert.equal((await media.getRoomState('314')).status, 'ready');
    assert.deepEqual(await media.getJobState('314'), {
      status: 'succeeded',
      externalJobId: '314',
      storageKey: '/getRecord/hash-314',
    });
    assert.deepEqual(media.getPlayback('/getRecord/hash-314'), { url: `${base}/getRecord/hash-314` });
    assert.throws(() => media.revokeConnection('connection-id'), /отзыв отдельного соединения/);
    assert.deepEqual(await media.applyParticipantAccess(), {
      applied: false,
      reconnectRequired: true,
    });
    await media.startRecording('314', plannedEndAt);
    await media.stopRecording('314', false);
    await media.finishRoom('314');
    assert.deepEqual(
      seen.map((x) => x.url),
      [
        '/verify',
        '/internal/v1/users/7/context',
        '/api/v1/prayers/11',
        '/api/v1/prayer-categories',
        '/createRoom',
        '/getRoomList',
        '/checkRecord',
        '/startRecord',
        '/stopRecord',
        '/deleteRoom',
      ],
    );
    const mediaRequests = seen.filter((x) =>
      ['/createRoom', '/getRoomList', '/checkRecord', '/startRecord', '/stopRecord', '/deleteRoom'].includes(x.url),
    );
    assert.ok(mediaRequests.every((x) => x.method === 'POST' && x.authorization === undefined));
    assert.ok(mediaRequests.every((x) => x.body.pass === 'media-secret'));
    assert.deepEqual(mediaRequests[0].body, {
      pass: 'media-secret',
      timeStart: 2000000000,
      timeStop: 2000003600,
    });
    assert.deepEqual(mediaRequests.find((x) => x.url === '/startRecord').body, {
      pass: 'media-secret',
      roomID: 314,
      timeStop: 2000003600,
    });
    assert.deepEqual(mediaRequests.find((x) => x.url === '/stopRecord').body, {
      pass: 'media-secret',
      roomID: 314,
      needClose: false,
    });
    assert.deepEqual(mediaRequests.at(-1).body, { pass: 'media-secret', roomID: 314 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
