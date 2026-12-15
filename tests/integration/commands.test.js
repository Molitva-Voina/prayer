const test = require('node:test');
const { timestampAfter } = require('../../src/utils/timestamp');
const assert = require('node:assert/strict');
const { randomUUID, randomInt } = require('node:crypto');
const { prisma, withActor } = require('../../src/api/models');
const { prayerService } = require('../../src/services/prayer-service');
const { sha256, stableJson } = require('../../src/utils/crypto');
const { runIdempotent } = require('../../src/services/idempotency');
const { moderationService } = require('../../src/services/moderation-service');
const { CallbackService } = require('../../src/services/callback-service');
const { OutboxWorker } = require('../../src/workers/outbox-worker');
const { media } = require('../../src/integrations/media');
const { community } = require('../../src/integrations/community');
const { mediaProvider } = require('../../src/config/settings').integrations;
const options = { skip: process.env.RUN_POSTGRES_TESTS !== '1' };
const auth = { userId: String(randomInt(100000000, 900000000)), permissions: new Set(['prayer.requests.manage']) };
const base = () => ({
  createdByUserId: BigInt(auth.userId),
  name: 'Concurrent session',
  prayerSource: 'CUSTOM',
  prayerNameSnapshot: 'Prayer',
  prayerTextSnapshot: 'Text',
  status: 'SCHEDULED',
  plannedAt: new Date(Date.now() + 60000),
  plannedEndAt: new Date(Date.now() + 3600000),
});
const session = (data = {}) =>
  withActor(auth.userId, (tx) => tx.prayerSession.create({ data: { ...base(), ...data } }));
test.after(() => prisma.$disconnect());

async function waitForWriters(tx, count) {
  const until = Date.now() + 3000;
  for (;;) {
    await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
    const [row] =
      await tx.$queryRaw`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`;
    if (row.n >= count) break;
    assert.ok(Date.now() < until, 'writers did not reach database lock');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

for (const state of ['failed', 'processing'])
  test('concurrent invitation retry is atomic for ' + state, options, async () => {
    const { id } = await session({ visibility: 'INVITE_ONLY' });
    const body = { expiresAt: new Date(Date.now() + 7200000).toISOString() };
    const key = randomUUID();
    const command = await prisma.apiCommand.create({
      data: {
        subjectUserId: BigInt(auth.userId),
        operation: `invitation.create:${id}`,
        idempotencyKey: key,
        requestHash: sha256(stableJson(body)),
        state,
        createdAt: new Date(Date.now() - 600000),
        expiresAt: new Date(Date.now() + 3600000),
      },
    });
    const create = () => prayerService.createInvitation(String(id), body, auth, key);
    let attempts;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM prayer.api_commands WHERE id=${command.id}::uuid FOR UPDATE`;
      attempts = Promise.allSettled([create(), create()]);
      await waitForWriters(tx, 2);
    });
    const results = await attempts;
    for (const entry of results) assert.ifError(entry.reason);
    assert.equal(await prisma.sessionInvitation.count({ where: { sessionId: id } }), 1);
    assert.deepEqual(results.map((x) => x.value.status).sort(), [200, 201]);
    const replay = await create();
    assert.equal(replay.data.id, results[0].value.data.id);
    assert.equal(replay.data.token, results[0].value.data.token);
    const stored = await prisma.apiCommand.findUniqueOrThrow({ where: { id: command.id } });
    assert.deepEqual(stored.result, { id: replay.data.id });
    await assert.rejects(prayerService.createInvitation(String(id), { ...body, maxUses: 2 }, auth, key), {
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });

test('failure while serializing the result rolls back the business write', options, async () => {
  const key = randomUUID();
  const args = {
    userId: auth.userId,
    operation: 'test.atomic',
    key,
    input: {},
    persistData: () => {
      throw Error('result failed');
    },
  };
  await assert.rejects(
    runIdempotent(args, async (tx) => {
      const row = await tx.prayerSession.create({ data: { ...base(), clientRequestKey: key } });
      return { status: 201, data: { id: String(row.id) } };
    }),
    /result failed/,
  );
  assert.equal(await prisma.prayerSession.count({ where: { clientRequestKey: key } }), 0);
  assert.equal((await prisma.apiCommand.findFirstOrThrow({ where: { idempotencyKey: key } })).state, 'failed');
});

test('a fresh reservation binds the key and replays the original invitation', options, async () => {
  const { id } = await session({ visibility: 'INVITE_ONLY' });
  const body = { expiresAt: new Date(Date.now() + 7200000).toISOString() };
  const key = randomUUID();
  const created = await prayerService.createInvitation(String(id), body, auth, key);
  const replay = await prayerService.createInvitation(String(id), body, auth, key);
  assert.equal(created.status, 201);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.id, created.data.id);
  assert.equal(replay.data.token, created.data.token);
  assert.equal(await prisma.sessionInvitation.count({ where: { sessionId: id } }), 1);
});

test('reconciliation and callback share a single transcription request', options, async (t) => {
  const storageKey = '/getRecord/hash-314';
  t.mock.method(media, 'getJobState', async () => ({ status: 'succeeded', storageKey }));
  for (const order of ['reconcile', 'callback', 'race', 'recover', 'provider', 'retry', 'late retry', 'late start'])
    await t.test(order, async () => {
      const { id: sessionId } = await session({ recordingRequested: true, transcriptionRequested: true });
      const roomID = randomInt(10000000, 20000000);
      await prisma.sessionIntegration.create({
        data: { sessionId, provider: mediaProvider, mediaRoomExternalId: String(roomID), status: 'READY' },
      });
      const recording = await prisma.mediaJob.create({
        data: {
          sessionId,
          kind: 'RECORDING',
          provider: mediaProvider,
          externalJobId: String(roomID),
          idempotencyKey: `session:${sessionId}:recording:1`,
          status: 'RUNNING',
          startedAt: new Date(),
        },
      });
      const callback = () =>
        new CallbackService().legacyMediaRecord({
          type: 'mediaserver',
          pass: 'test',
          method: 'reportSaveMediaTranslation',
          data: { roomID, mediaUrl: storageKey },
        });
      const reconcile = () =>
        new OutboxWorker().process({ topic: 'prayer.media.job_reconcile', payload: { jobId: recording.id } });
      const jobs = () => prisma.mediaJob.findMany({ where: { sessionId, kind: 'TRANSCRIPTION' } });
      const deliveries = () =>
        prisma.outboxEvent.findMany({ where: { sessionId, topic: 'prayer.transcription.requested.v1' } });
      if (order === 'provider') {
        const payload = {
          eventId: randomUUID(),
          sessionId: String(sessionId),
          jobId: recording.id,
          occurredAt: new Date().toISOString(),
          type: 'recording.succeeded',
          result: { storageKey },
        };
        const notify = () => new CallbackService().media(mediaProvider, payload);
        await Promise.all([notify(), reconcile()]);
        await notify();
      }
      if (order === 'retry') {
        await prisma.mediaJob.update({
          where: { id: recording.id },
          data: { status: 'FAILED', completedAt: timestampAfter(recording.createdAt) },
        });
        const issue = () =>
          moderationService.retryMedia(
            recording.id,
            { reason: 'Повтор проверки' },
            { ...auth, permissions: new Set(['prayer.operations.manage']) },
            randomUUID(),
          );
        const results = await Promise.allSettled([issue(), issue()]);
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        assert.equal(results.find((r) => r.status === 'rejected')?.reason.code, 'STATE_CONFLICT');
        const starts = await prisma.outboxEvent.findMany({ where: { sessionId, topic: 'prayer.media.record' } });
        assert.equal(starts.length, 1);
        await Promise.all([new OutboxWorker().process(starts[0]), new OutboxWorker().process(starts[0])]);
        const running = await prisma.mediaJob.findUniqueOrThrow({ where: { id: recording.id } });
        assert.equal(running.status, 'QUEUED');
        assert.equal(running.startedAt, null);
        assert.equal(running.externalJobId, String(roomID));
        assert.equal(running.attemptCount, 1);
        await reconcile();
      }
      if (order === 'late retry' || order === 'late start') {
        const retry = order === 'late retry';
        await prisma.mediaJob.update({
          where: { id: recording.id },
          data: {
            status: retry ? 'FAILED' : 'QUEUED',
            externalJobId: retry ? String(roomID) : null,
            completedAt: retry ? timestampAfter(recording.createdAt) : null,
            startedAt: null,
          },
        });
        let result;
        await prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM prayer.media_jobs WHERE id=${recording.id}::uuid FOR UPDATE`;
            const ready = callback();
            await waitForWriters(tx, 1);
            const stale = retry
              ? moderationService.retryMedia(
                  recording.id,
                  { reason: 'Повтор проверки' },
                  { ...auth, permissions: new Set(['prayer.operations.manage']) },
                  randomUUID(),
                )
              : new OutboxWorker().process({
                  topic: 'prayer.media.record',
                  sessionId,
                  payload: { jobId: recording.id },
                });
            result = Promise.allSettled([ready, stale]);
            await waitForWriters(tx, 2);
          },
          { timeout: 10000 },
        );
        const [accepted, stale] = await result;
        assert.ifError(accepted.reason);
        assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: recording.id } })).status, 'SUCCEEDED');
        if (retry) assert.equal(stale.reason?.code, 'STATE_CONFLICT');
        else assert.ifError(stale.reason);
        assert.equal(await prisma.outboxEvent.count({ where: { sessionId, topic: 'prayer.media.record' } }), 0);
      }
      if (order === 'reconcile') {
        await reconcile();
        assert.equal((await deliveries()).length, 1);
        await callback();
      }
      if (order === 'callback') {
        await callback();
        assert.equal((await deliveries()).length, 1);
        await reconcile();
      }
      if (order === 'race') await Promise.all([callback(), reconcile()]);
      if (order === 'recover') {
        await prisma.mediaJob.update({
          where: { id: recording.id },
          data: { status: 'SUCCEEDED', completedAt: timestampAfter(recording.createdAt), resultStorageKey: storageKey },
        });
        await prisma.mediaJob.create({
          data: {
            sessionId,
            kind: 'TRANSCRIPTION',
            provider: mediaProvider,
            sourceJobId: recording.id,
            idempotencyKey: `session:${sessionId}:transcription:1`,
            status: 'RUNNING',
            startedAt: new Date(),
            updatedAt: new Date(Date.now() - 120000),
          },
        });
        const { recoverUnsentTranscriptions } = require('../../src/workers/schedulers');
        await recoverUnsentTranscriptions(new Date(Date.now() - 60000));
      }
      const rows = await jobs();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'QUEUED');
      const events = await deliveries();
      assert.equal(events.length, 1);
      assert.equal(events[0].payload.jobId, rows[0].id);
      assert.equal(events[0].payload.recordingPath, storageKey);
      await prisma.mediaJob.update({
        where: { id: rows[0].id },
        data: { status: 'RUNNING', attemptCount: 1, startedAt: new Date() },
      });
      await callback();
      assert.equal((await jobs())[0].status, 'RUNNING');
      await prisma.mediaJob.update({
        where: { id: rows[0].id },
        data: {
          status: 'SUCCEEDED',
          completedAt: timestampAfter(rows[0].createdAt),
          transcriptionText: 'Готовый текст',
        },
      });
      await callback();
      await reconcile();
      const [finished] = await jobs();
      assert.equal(finished.status, 'SUCCEEDED');
      assert.equal(finished.transcriptionText, 'Готовый текст');
      assert.equal((await deliveries()).length, 1);
    });
});

test('approval queue continues through hidden communities, ties and more than 100 requests', options, async (t) => {
  const ids = [];
  const denied = BigInt(randomInt(100000, 500000));
  const allowed = denied + 1n;
  const can = t.mock.method(community, 'canReviewPrayer', async (id) => id === String(allowed));
  await withActor(
    auth.userId,
    async (tx) => {
      for (let i = 0; i < 139; i++) {
        const row = await tx.prayerSession.create({
          data: {
            ...base(),
            visibility: 'PUBLIC',
            urgency: i >= 137 ? 'SOS' : 'NORMAL',
            communityId: i < 36 ? denied : allowed,
          },
        });
        await tx.sessionApproval.update({
          where: { sessionId: row.id },
          data: { status: 'PENDING', requestedByUserId: BigInt(auth.userId), assignedToUserId: BigInt(auth.userId) },
        });
        if (i >= 36) ids.push(String(row.id));
      }
    },
    { timeout: 20000 },
  );
  // Reverse the ID order within a single millisecond to catch timestamp truncation.
  ids.unshift(...ids.splice(-2).reverse());
  await prisma.$executeRaw`UPDATE prayer.session_approvals
    SET requested_at = date_trunc('milliseconds', requested_at)
        + CASE WHEN session_id = ${BigInt(ids[0])} THEN interval '1 microsecond' ELSE interval '2 microseconds' END
    WHERE session_id IN (${BigInt(ids[0])}, ${BigInt(ids[1])})`;
  const reviewer = { ...auth, permissions: new Set(['prayer.requests.review']) };
  const page = (limit, cursor) =>
    moderationService.approvalQueue({ limit, scope: 'community', assignedTo: 'me', cursor }, reviewer);
  const first = await page(1);
  assert.equal(first.data[0].session.id, ids[0]);
  assert.ok(first.nextCursor);
  assert.equal(can.mock.callCount(), 2);
  const nextUrgent = await page(1, first.nextCursor);
  assert.equal(nextUrgent.data[0].session.id, ids[1]);
  // The reviewer may decide the last item before requesting the next page.
  await prisma.sessionApproval.update({
    where: { sessionId: BigInt(first.data[0].session.id) },
    data: { status: 'APPROVED', reviewedByUserId: BigInt(auth.userId), reviewedAt: new Date() },
  });
  const urgent = await page(1, first.nextCursor);
  assert.equal(urgent.data[0].session.id, ids[1]);
  // The next batch of 32 ordinary requests is completely hidden.
  const ordinary = await page(1, urgent.nextCursor);
  assert.equal(ordinary.data[0].session.id, ids[2]);
  const second = await page(100, first.nextCursor);
  assert.equal(second.data.length, 100);
  const last = await page(100, second.nextCursor);
  assert.deepEqual(
    [...first.data, ...second.data, ...last.data].map((x) => x.session.id),
    ids,
  );
  assert.equal(last.nextCursor, null);
});

test('a concurrent request cannot take over a fresh preparation or discard its result', options, async () => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const args = { userId: auth.userId, operation: 'test.fresh.prepare', key: randomUUID(), input: { foo: 1 } };
  let prepared = 0;
  let discarded = 0;
  let written = 0;
  const create = () =>
    runIdempotent(
      {
        ...args,
        prepare: async () => {
          prepared++;
          started.resolve();
          await gate.promise;
          return {
            value: 'cover',
            discard: async () => {
              discarded++;
            },
          };
        },
      },
      async (tx, value) => {
        written++;
        assert.equal(value, 'cover');
        const row = await tx.prayerSession.create({ data: { ...base(), clientRequestKey: args.key } });
        return { status: 201, data: { id: String(row.id) } };
      },
    );
  const first = create();
  await Promise.race([started.promise, first]);
  try {
    const attempts = await Promise.allSettled(Array.from({ length: 5 }, create));
    assert.ok(attempts.every((r) => r.reason?.code === 'IDEMPOTENCY_IN_PROGRESS'));
  } finally {
    gate.resolve();
  }
  const created = await first;
  const replay = await create();
  assert.equal(created.data.id, replay.data.id);
  assert.deepEqual({ prepared, written, discarded }, { prepared: 1, written: 1, discarded: 0 });
  assert.equal(await prisma.prayerSession.count({ where: { clientRequestKey: args.key } }), 1);
});
