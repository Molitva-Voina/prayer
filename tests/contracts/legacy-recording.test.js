const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

test('legacy recording waits for evidence, tolerates downtime and never overwrites a callback', async (t) => {
  process.env.DATABASE_URL = 'postgresql://test:test@localhost/test?schema=prayer';
  const settings = require('../../src/config/settings');
  const { OutboxWorker } = require('../../src/workers/outbox-worker');
  const { MediaAdapter } = require('../../src/integrations/media');
  const media = new MediaAdapter();
  const calls = [];
  let response = { status: 'error', msg: 'Have no record for this room' };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.url, JSON.parse(body).roomID]);
    res.writeHead(response ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  settings.integrations.mediaBaseUrl = `http://127.0.0.1:${server.address().port}`;
  settings.runtime.recordingGraceSeconds = 1800;
  const session = { plannedEndAt: new Date(Date.now() + 3600000), endedAt: null };
  const job = { kind: 'RECORDING', status: 'QUEUED', sessionId: 1n, id: 'id', attemptCount: 0 };
  const changes = [];
  let callback = false;
  const prisma = {
    $queryRaw: async () => [],
    prayerSession: { findUnique: async () => session, findUniqueOrThrow: async () => session },
    sessionIntegration: { findUnique: async () => ({ mediaRoomExternalId: '314' }) },
    mediaJob: {
      findUnique: async () => ({ ...job }),
      updateMany: async ({ data }) => changes.push(data),
      update: async ({ data }) => changes.push(data),
    },
  };
  prisma.$transaction = (fn) => {
    if (callback) job.status = 'SUCCEEDED';
    return fn(prisma);
  };
  const worker = new OutboxWorker({ prisma, media });
  const event = { sessionId: 1n, payload: { jobId: job.id } };
  await worker.observeRecording(event);
  const started = changes.pop();
  assert.equal(started.status, 'QUEUED');
  assert.equal(started.startedAt, null);
  job.externalJobId = started.externalJobId;
  assert.equal(calls.length, 0);
  const probe = async () => {
    await worker.reconcileJob(event);
    return changes.pop();
  };
  assert.ok((await probe()).updatedAt instanceof Date);
  response = null;
  assert.ok((await probe()).updatedAt instanceof Date);
  session.endedAt = new Date(Date.now() - 1900000);
  assert.equal((await probe()).lastError, 'RECORDING_STATUS_UNAVAILABLE');
  response = { status: 'error', msg: 'Have no record for this room' };
  assert.equal((await probe()).lastError, 'RECORDING_NOT_CONFIRMED');
  session.plannedEndAt = session.endedAt;
  session.endedAt = null;
  assert.equal((await probe()).lastError, 'RECORDING_NOT_CONFIRMED');
  response = { status: 'success', link: '/getRecord/../invalid' };
  await assert.rejects(media.getJobState('314'));
  response.link = '/getRecord/hash-314';
  assert.equal((await probe()).resultStorageKey, response.link);
  callback = true;
  assert.equal(await probe(), undefined);
  assert.ok(calls.every(([url, id]) => url === '/checkRecord' && id === 314));
  await media.finishRoom('314');
  assert.deepEqual(calls.at(-1), ['/deleteRoom', 314]);
});
