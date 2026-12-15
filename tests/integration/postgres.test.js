const test = require('node:test');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');

const enabled = process.env.RUN_POSTGRES_TESTS === '1';
async function createLive(prisma, withActor, connectHost) {
  const live = await withActor('1', (tx) =>
    tx.prayerSession.create({
      data: {
        createdByUserId: 1n,
        name: 'Guest capacity',
        visibility: 'PUBLIC',
        prayerSource: 'CUSTOM',
        prayerNameSnapshot: 'Prayer',
        prayerTextSnapshot: 'Text',
        status: 'SCHEDULED',
        plannedAt: new Date(Date.now() - 60000),
        plannedEndAt: new Date(Date.now() + 3600000),
      },
    }),
  );
  const pending = await prisma.sessionApproval.update({
    where: { sessionId: live.id },
    data: { status: 'PENDING', requestedByUserId: 1n },
  });
  await prisma.sessionApproval.update({
    where: { sessionId: live.id },
    data: {
      status: 'APPROVED',
      reviewedByUserId: 2n,
      reviewedAt: require('../../src/utils/timestamp').timestampAfter(pending.requestedAt),
    },
  });
  await prisma.sessionIntegration.create({
    data: { sessionId: live.id, provider: 'test', mediaRoomExternalId: `room-${live.id}`, status: 'READY' },
  });
  await prisma.prayerSession.update({ where: { id: live.id }, data: { status: 'LIVE', startedAt: new Date() } });
  if (connectHost) await prisma.sessionConnection.create({ data: { sessionId: live.id, userId: 1n } });
  return live;
}
test('guest cannot connect before the host joins', { skip: !enabled }, async () => {
  const { prisma, withActor } = require('../../src/api/models');
  const { GuestService } = require('../../src/services/guest-service');
  try {
    const live = await createLive(prisma, withActor, false);
    const service = new GuestService();
    const { guestToken } = await service.issueAdmission(String(live.id), null, {});
    await assert.rejects(service.createConnection(String(live.id), guestToken), { code: 'HOST_NOT_PRESENT' });
    assert.equal(await prisma.guestConnection.count({ where: { sessionId: live.id } }), 0);
  } finally {
    await prisma.$disconnect();
  }
});

test(
  'real PostgreSQL serializes invitation use and guest capacity across service instances',
  { skip: !enabled },
  async () => {
    const { prisma, withActor } = require('../../src/api/models');
    const { prayerService } = require('../../src/services/prayer-service');
    const { sha256 } = require('../../src/utils/crypto');
    try {
      await prisma.$executeRawUnsafe(`TRUNCATE prayer.rate_limit_buckets, prayer.api_commands, prayer.inbox_events,
      prayer.outbox, prayer.reports, prayer.media_jobs, prayer.session_messages, prayer.speaker_requests,
      prayer.in_app_notifications, prayer.guest_connections, prayer.guest_admissions, prayer.session_connections, prayer.session_likes, prayer.session_invitations, prayer.session_integrations,
      prayer.session_approvals, prayer.session_members, prayer.moderation_events, prayer.prayer_sessions,
      prayer.assets, prayer.identity_subject_states RESTART IDENTITY CASCADE`);
      const expiredBefore =
        (await prisma.metricCounter.findUnique({ where: { name: 'guest_connections_expired' } }))?.value ?? 0n;
      const token = 'a-secure-test-token-with-more-than-128-bits';
      const session = await withActor('1', (tx) =>
        tx.prayerSession.create({
          data: {
            createdByUserId: 1n,
            name: 'Concurrent invitation',
            visibility: 'INVITE_ONLY',
            prayerSource: 'CUSTOM',
            prayerNameSnapshot: 'Prayer',
            prayerTextSnapshot: 'Text',
            status: 'SCHEDULED',
            plannedAt: new Date(Date.now() + 60000),
            plannedEndAt: new Date(Date.now() + 3600000),
          },
        }),
      );
      await prisma.sessionInvitation.create({
        data: {
          sessionId: session.id,
          createdByUserId: 1n,
          tokenHash: sha256(token),
          expiresAt: new Date(Date.now() + 3600000),
          maxUses: 1,
        },
      });
      const results = await Promise.allSettled([
        prayerService.redeem({ token }, { userId: '2', permissions: new Set() }),
        prayerService.redeem({ token }, { userId: '3', permissions: new Set() }),
      ]);
      assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
      assert.equal(
        await prisma.sessionMember.count({
          where: { sessionId: session.id, userId: { in: [2n, 3n] }, status: 'ACTIVE' },
        }),
        1,
      );
      assert.equal((await prisma.sessionInvitation.findFirst({ where: { sessionId: session.id } })).useCount, 1);

      const live = await createLive(prisma, withActor, true);
      const { GuestService } = require('../../src/services/guest-service');
      const settings = require('../../src/config/settings');
      settings.runtime.guestCapacityPerSession = 30;
      const services = [new GuestService(), new GuestService()];
      const issued = await Promise.all(
        Array.from({ length: 31 }, () => services[0].issueAdmission(String(live.id), null, {})),
      );
      const joined = await Promise.allSettled(
        issued.map((item, index) => services[index % 2].createConnection(String(live.id), item.guestToken)),
      );
      assert.equal(joined.filter((item) => item.status === 'fulfilled').length, 30);
      const rejectedIndex = joined.findIndex((item) => item.status === 'rejected');
      assert.equal(joined[rejectedIndex].reason.code, 'GUEST_CAPACITY_REACHED');
      const firstIndex = joined.findIndex((item) => item.status === 'fulfilled');
      const first = joined[firstIndex].value.data;
      const repeat = await services[1].createConnection(String(live.id), issued[firstIndex].guestToken);
      assert.equal(repeat.status, 200);
      assert.equal(repeat.data.connectionId, first.connectionId);
      const admissionBeforeHeartbeat = await prisma.guestAdmission.findFirst({
        where: { sessionId: live.id, connections: { some: { id: first.connectionId } } },
      });
      await prisma.guestAdmission.update({
        where: { id: admissionBeforeHeartbeat.id },
        data: { expiresAt: new Date(Date.now() + 60_000) },
      });
      await services[0].heartbeat(String(live.id), first.connectionId, issued[firstIndex].guestToken, {});
      const renewedAdmission = await prisma.guestAdmission.findUnique({
        where: { id: admissionBeforeHeartbeat.id },
      });
      assert.ok(renewedAdmission.expiresAt.getTime() > Date.now() + 55 * 60 * 1000);
      await services[0].closeConnection(String(live.id), first.connectionId, issued[firstIndex].guestToken);
      assert.equal(
        await prisma.outboxEvent.count({
          where: { sessionId: live.id, topic: 'prayer.media.guest_connection_revoked' },
        }),
        0,
      );
      const replacement = await services[1].createConnection(String(live.id), issued[rejectedIndex].guestToken);
      assert.equal(replacement.status, 201);
      assert.equal(await prisma.guestConnection.count({ where: { sessionId: live.id, disconnectedAt: null } }), 30);

      const { RabbitBus } = require('../../src/integrations/event-bus');
      const bus = new RabbitBus();
      bus.connection = {};
      bus.publisher = {
        publish() {},
        waitForConfirms: async () => {
          throw Error('local confirm failure');
        },
      };
      const count =
        (await prisma.metricCounter.findUnique({ where: { name: 'broker_confirm_failures' } }))?.value ?? 0n;
      await assert.rejects(
        bus.publish({ id: 'fixture', topic: 'prayer.transcription.requested.v1', createdAt: new Date(), payload: {} }),
        /local confirm failure/,
      );
      settings.metrics.bearerToken = 'postgres-monitoring-token';
      const app = require('../../src/app');
      const server = app.listen(0);
      await new Promise((resolve) => server.once('listening', resolve));
      try {
        const metrics = await fetch(`http://127.0.0.1:${server.address().port}/metrics`, {
          headers: { authorization: 'Bearer postgres-monitoring-token' },
        });
        assert.equal(metrics.status, 200);
        const body = await metrics.text();
        assert.match(body, /prayer_guest_connections_active 30/);
        assert.match(body, /prayer_guest_sessions_active 1/);
        assert.match(body, /prayer_guest_session_connections_max 30/);
        assert.ok(body.split('\n').includes(`prayer_guest_connections_expired_total ${expiredBefore}`));
        assert.ok(body.split('\n').includes(`prayer_broker_confirm_failures_total ${count + 1n}`));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      await prisma.$disconnect();
    }
  },
);

test(
  'concurrent weekly workers queue one broadcast and recheck a disabled schedule before opening media',
  { skip: !enabled },
  async (t) => {
    const { prisma } = require('../../src/api/models');
    const { community } = require('../../src/integrations/community');
    const { content } = require('../../src/integrations/content');
    const { syncAutomaticCommunitySchedules } = require('../../src/workers/schedulers');
    const { OutboxWorker } = require('../../src/workers/outbox-worker');
    const groupId = String(Date.now());
    const plan = {
      groupId,
      groupName: 'Приход',
      groupType: 'PUBLIC',
      ownerUserId: '51',
      timezone: 'Europe/Moscow',
      windows: [{ id: '32', weekday: 1, startMinute: 950, endMinute: 970, prayerTextId: '18' }],
    };
    t.after(() => prisma.$disconnect());
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T12:50:00Z') });
    let active = true;
    let offline = false;
    t.mock.method(community, 'listAutomaticPrayerSchedules', async () => {
      if (offline) throw Error('Community unavailable');
      return active ? [plan] : [];
    });
    t.mock.method(community, 'scheduleSnapshot', async () => ({
      items: await community.listAutomaticPrayerSchedules(),
    }));
    t.mock.method(content, 'prayerSnapshot', async () => ({
      prayerTextId: 18n,
      prayerNameSnapshot: 'Акафист',
      prayerTextSnapshot: 'Текст молитвы',
    }));
    const sessions = () =>
      prisma.prayerSession.findMany({ where: { communityId: BigInt(groupId) }, orderBy: { id: 'asc' } });
    await Promise.all([syncAutomaticCommunitySchedules(), syncAutomaticCommunitySchedules()]);
    await syncAutomaticCommunitySchedules();
    const original = await sessions();
    assert.equal(original.length, 1);
    assert.equal(original[0].prayerTextSnapshot, 'Текст молитвы');
    const commands = await prisma.outboxEvent.findMany({
      where: { sessionId: original[0].id, topic: 'prayer.media.prepare' },
    });
    assert.equal(commands.length, 1);

    offline = true;
    await assert.rejects(syncAutomaticCommunitySchedules, /Community unavailable/);
    assert.equal((await sessions())[0].status, 'SCHEDULED');
    offline = false;
    active = false;
    const worker = new OutboxWorker({
      media: { createRoom: async () => assert.fail('disabled prayer opened a room') },
    });
    await worker.process(commands[0]);
    assert.equal((await sessions())[0].status, 'CANCELLED');

    active = true;
    await syncAutomaticCommunitySchedules();
    const restored = await sessions();
    assert.equal(restored.length, 2);
    assert.equal(restored[1].status, 'SCHEDULED');
    assert.equal(restored[1].automaticScheduleKey, original[0].automaticScheduleKey);
  },
);

test(
  'identity events complete the inbox transaction under a PostgreSQL advisory lock',
  { skip: !enabled },
  async () => {
    const { randomUUID } = require('node:crypto');
    const { callbackService } = require('../../src/services/callback-service');
    const { prisma } = require('../../src/api/models');
    const event = {
      eventId: randomUUID(),
      type: 'account.created',
      occurredAt: new Date().toISOString(),
      userId: '779101',
      version: '1',
    };
    try {
      assert.equal((await callbackService.identity(event)).accepted, true);
      assert.equal((await callbackService.identity(event)).accepted, true);
      const row = await prisma.inboxEvent.findUnique({
        where: { source_eventId: { source: 'identity', eventId: event.eventId } },
      });
      assert.equal(row.state, 'processed');
    } finally {
      await prisma.$disconnect();
    }
  },
);

test(
  'journal cursors and SSE positions survive identical timestamps and delayed commits',
  { skip: !enabled },
  async (t) => {
    const { prisma, withActor } = require('../../src/api/models');
    const { moderationService } = require('../../src/services/moderation-service');
    const { subscribe } = require('../../src/realtime/sse');
    const { EventEmitter } = require('node:events');
    const { randomUUID } = require('node:crypto');
    t.after(() => prisma.$disconnect());
    const { id: sessionId } = await createLive(prisma, withActor, false);
    const auth = { userId: '1', permissions: new Set(['prayer.operations.manage']) };
    const createdAt = new Date();
    const topic = 'prayer.realtime.changed';
    const event = () => ({ sessionId, createdAt, topic, payload: { type: 'test' }, deduplicationKey: randomUUID() });
    const gate = Promise.withResolvers();
    const release = Promise.withResolvers();
    const delayed = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1`;
      gate.resolve();
      await release.promise;
      await tx.outboxEvent.create({ data: event() });
    });
    await gate.promise;
    const anchor = await prisma.outboxEvent.create({ data: event() });
    await prisma.outboxEvent.createMany({ data: Array.from({ length: 100 }, event) });
    release.resolve();
    await delayed;
    await prisma.mediaJob.createMany({
      data: Array.from({ length: 3 }, () => ({
        sessionId,
        kind: 'RECORDING',
        status: 'FAILED',
        provider: 'test',
        idempotencyKey: randomUUID(),
        createdAt,
        completedAt: createdAt,
      })),
    });
    for (const [name, count, filter] of [
      ['outbox', 102, { topic }],
      ['mediaJobs', 3, { status: 'failed' }],
    ]) {
      const ids = new Set();
      let cursor;
      do {
        const page = await moderationService[name](
          { ...filter, sessionId: String(sessionId), limit: count === 3 ? 1 : 50, cursor },
          auth,
        );
        for (const row of page.data) {
          assert.ok(!ids.has(row.id));
          ids.add(row.id);
        }
        cursor = page.nextCursor;
      } while (cursor);
      assert.equal(ids.size, count);
    }
    const ids = [];
    const res = Object.assign(new EventEmitter(), {
      status() {},
      set() {},
      write(body) {
        if (body.startsWith('id: ')) ids.push(body.split('\n')[0].slice(4));
        return true;
      },
    });
    t.after(() => res.emit('close'));
    await subscribe(
      { auth, params: { sessionId: String(sessionId) }, headers: { 'last-event-id': anchor.id } },
      res,
      (error) => {
        throw error;
      },
    );
    for (let i = 0; i < 80 && ids.length < 101; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(ids.length, 101);
    assert.equal(new Set(ids).size, 101);
    assert.ok(!ids.includes(anchor.id));
  },
);

test('one start command expands in retryable batches for 1000 subscribers', { skip: !enabled }, async (t) => {
  const { prisma, withActor } = require('../../src/api/models');
  const { notifySessionStarted } = require('../../src/services/session-notification-service');
  const { OutboxWorker } = require('../../src/workers/outbox-worker');
  t.after(() => prisma.$disconnect());
  for (const size of [1, 100, 1000]) {
    const { id: sessionId } = await createLive(prisma, withActor, false);
    const session = await prisma.prayerSession.findUniqueOrThrow({ where: { id: sessionId } });
    await prisma.sessionLike.createMany({
      data: Array.from({ length: size }, (_, i) => ({
        sessionId,
        userId: BigInt(i + 1),
        createdAt: new Date(session.startedAt.getTime() - 1),
      })),
    });
    const start = performance.now();
    const event = await prisma.$transaction((tx) => notifySessionStarted(tx, session));
    t.diagnostic('subscribers=' + size + ' enqueue_ms=' + (performance.now() - start).toFixed(1));
    const worker = new OutboxWorker();
    await worker.process(event);
    await worker.process(event);
    const seen = new Set([event.id]);
    for (;;) {
      const next = await prisma.outboxEvent.findFirst({
        where: { topic: event.topic, sessionId, id: { notIn: [...seen] } },
      });
      if (!next) break;
      assert.ok(seen.size < 5);
      seen.add(next.id);
      await worker.process(next);
    }
    assert.equal(
      await prisma.outboxEvent.count({ where: { topic: 'prayer.notification.session_started', sessionId } }),
      size,
    );
    assert.equal(
      await prisma.inAppNotification.count({
        where: { deduplicationKey: { startsWith: 'session:' + sessionId + ':revision:' } },
      }),
      size,
    );
  }
});

test('expired member and guest connections cannot be revived before cleanup', { skip: !enabled }, async () => {
  const { prisma, withActor } = require('../../src/api/models');
  const { prayerService } = require('../../src/services/prayer-service');
  const { GuestService } = require('../../src/services/guest-service');
  const { cleanupPresence } = require('../../src/workers/schedulers');
  try {
    const { id } = await createLive(prisma, withActor, true);
    const sessionId = String(id);
    const auth = { userId: '1' };
    const host = await prisma.sessionConnection.findFirstOrThrow({ where: { sessionId: id } });
    const guest = new GuestService();
    const { guestToken } = await guest.issueAdmission(sessionId, null, {});
    const { data: connection } = await guest.createConnection(sessionId, guestToken);
    assert.equal((await prayerService.heartbeat(sessionId, host.id, auth)).status, 'active');
    const old = new Date(Date.now() - 3600000);
    const data = { connectedAt: old, lastSeenAt: old };
    await prisma.sessionConnection.update({ where: { id: host.id }, data });
    await prisma.guestConnection.update({ where: { id: connection.connectionId }, data });
    await assert.rejects(prayerService.heartbeat(sessionId, host.id, auth), { code: 'STATE_CONFLICT' });
    await assert.rejects(prayerService.mediaToken(sessionId, host.id, auth), { statusCode: 404 });
    await assert.rejects(guest.heartbeat(sessionId, connection.connectionId, guestToken), {
      code: 'GUEST_CONNECTION_EXPIRED',
    });
    await cleanupPresence();
    assert.equal(
      await prisma.outboxEvent.count({ where: { sessionId: id, topic: { endsWith: 'connection_revoked' } } }),
      0,
    );
    assert.ok((await prisma.sessionConnection.findUnique({ where: { id: host.id } })).disconnectedAt);
  } finally {
    await prisma.$disconnect();
  }
});

test(
  'simultaneous speaker requests and cancellation never overwrite a moderator decision',
  { skip: !enabled },
  async () => {
    const { prisma, withActor } = require('../../src/api/models');
    const { prayerService } = require('../../src/services/prayer-service');
    const { moderationService } = require('../../src/services/moderation-service');
    try {
      const { id } = await createLive(prisma, withActor, true);
      const listener = { userId: '42', permissions: new Set() };
      const host = { userId: '1', permissions: new Set() };
      const sessionId = String(id);
      await prisma.sessionMember.create({ data: { sessionId: id, userId: 42n, joinedAt: new Date() } });
      const requests = await Promise.all([1, 2].map(() => prayerService.createSpeakerRequest(sessionId, listener)));
      assert.deepEqual(requests.map((r) => r.status).sort(), [200, 201]);
      const requestId = String(requests[0].data.id);
      assert.equal(String(requests[1].data.id), requestId);
      const result = await Promise.allSettled([
        moderationService.decideSpeaker(sessionId, requestId, {}, host, true),
        prayerService.cancelSpeakerRequest(sessionId, requestId, listener),
      ]);
      assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal(result.find((r) => r.status === 'rejected').reason.code, 'STATE_CONFLICT');
      const final = await prisma.speakerRequest.findUniqueOrThrow({ where: { id: BigInt(requestId) } });
      const member = await prisma.sessionMember.findUniqueOrThrow({
        where: { sessionId_userId: { sessionId: id, userId: 42n } },
      });
      assert.equal(member.voiceRole, final.status === 'APPROVED' ? 'SPEAKER' : 'LISTENER');
      assert.ok(final.reviewedAt > final.requestedAt);
    } finally {
      await prisma.$disconnect();
    }
  },
);
