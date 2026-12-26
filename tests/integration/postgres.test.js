const test = require('node:test');
const assert = require('node:assert/strict');

const enabled = process.env.RUN_POSTGRES_TESTS === '1';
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
      await prisma.sessionApproval.update({
        where: { sessionId: live.id },
        data: { status: 'PENDING', requestedByUserId: 1n },
      });
      await prisma.sessionApproval.update({
        where: { sessionId: live.id },
        data: { status: 'APPROVED', reviewedByUserId: 2n, reviewedAt: new Date() },
      });
      await prisma.sessionIntegration.create({
        data: { sessionId: live.id, provider: 'test', mediaRoomExternalId: `room-${live.id}`, status: 'READY' },
      });
      await prisma.prayerSession.update({ where: { id: live.id }, data: { status: 'LIVE', startedAt: new Date() } });
      await prisma.sessionConnection.create({ data: { sessionId: live.id, userId: 1n } });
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
      const replacement = await services[1].createConnection(String(live.id), issued[rejectedIndex].guestToken);
      assert.equal(replacement.status, 201);
      assert.equal(await prisma.guestConnection.count({ where: { sessionId: live.id, disconnectedAt: null } }), 30);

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
        assert.match(body, /prayer_guest_connections_expired_total 0/);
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
      tagIds: [2, 3],
      groupType: 'PUBLIC',
      ownerUserId: '51',
      timezone: 'Europe/Moscow',
      windows: [{ id: '32', weekday: 1, startMinute: 950, endMinute: 970, prayerTextId: '18' }],
    };
    t.after(() => prisma.$disconnect());
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T12:50:00Z') });
    let active = true;
    t.mock.method(community, 'listAutomaticPrayerSchedules', async () => (active ? [plan] : []));
    t.mock.method(content, 'prayerSnapshot', async () => ({
      prayerTextId: 18n,
      prayerNameSnapshot: 'Акафист',
      tagIds: [1, 2],
      prayerTextSnapshot: 'Текст молитвы',
    }));
    const sessions = () =>
      prisma.prayerSession.findMany({ where: { communityId: BigInt(groupId) }, orderBy: { id: 'asc' } });
    await Promise.all([syncAutomaticCommunitySchedules(), syncAutomaticCommunitySchedules()]);
    await syncAutomaticCommunitySchedules();
    const original = await sessions();
    assert.equal(original.length, 1);
    assert.equal(original[0].prayerTextSnapshot, 'Текст молитвы');
    assert.deepEqual(original[0].tagIds, [1, 2, 3]);
    const commands = await prisma.outboxEvent.findMany({
      where: { sessionId: original[0].id, topic: 'prayer.media.prepare' },
    });
    assert.equal(commands.length, 1);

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
  'lost community ACK cannot duplicate the inbox item or email, even after it was read',
  { skip: !enabled },
  async () => {
    const { prisma } = require('../../src/api/models');
    const { syncPrayerFulfillments } = require('../../src/services/prayer-fulfillment-notifications');
    const { inAppNotificationService } = require('../../src/services/in-app-notification-service');
    const { OutboxWorker } = require('../../src/workers/outbox-worker');
    const { templateCodes, templateVariablesFor } = require('../../src/integrations/notifications');
    const event = {
      requestId: '98641278212',
      recipientUserId: '900000000403',
      groupName: 'Храм Покрова',
      topicName: 'О здравии',
    };
    const where = { deduplicationKey: 'prayer-request:' + event.requestId + ':fulfilled' };
    const author = { userId: event.recipientUserId };
    let fail = true;
    const source = {
      async fulfillmentNotices(ids) {
        if (!ids) return [event];
        assert.deepEqual(ids, [event.requestId]);
        if (fail) throw new Error('lost acknowledgement');
      },
    };
    try {
      await assert.rejects(() => syncPrayerFulfillments(source), /lost acknowledgement/);
      const first = await inAppNotificationService.list({}, author);
      assert.equal(first.unreadCount, 1);
      assert.equal(
        first.items[0].body,
        'Сообщество «Храм Покрова» удовлетворило ваше прошение о молитве на тему «О здравии».',
      );
      assert.equal(first.items[0].actionUrl, '/prayer-requests#my-prayer-requests');
      await assert.rejects(() => inAppNotificationService.markRead(first.items[0].id, { userId: '900000000404' }), {
        code: 'NOTIFICATION_NOT_FOUND',
      });
      await inAppNotificationService.markRead(first.items[0].id, author);
      fail = false;
      await Promise.all([syncPrayerFulfillments(source), syncPrayerFulfillments(source)]);
      const inbox = await inAppNotificationService.list({}, author);
      assert.equal(inbox.unreadCount, 0);
      assert.equal(inbox.items.length, 1);
      const jobs = await prisma.outboxEvent.findMany({ where });
      assert.equal(jobs.length, 1);
      const job = jobs[0];
      assert.equal(job.sessionId, null);
      assert.equal(job.recipientUserId, BigInt(author.userId));
      let enabledMail = false;
      const sends = [];
      const worker = new OutboxWorker({
        identity: {
          async notificationTarget(id) {
            assert.equal(id, job.recipientUserId);
            return { enabled: enabledMail, email: 'recipient@example.test' };
          },
        },
        notifications: {
          async deliver(message, key) {
            sends.push({ message, key });
          },
        },
      });
      await worker.process(job);
      assert.equal(sends.length, 0);
      enabledMail = true;
      await worker.process(job);
      assert.equal(sends.length, 1);
      const { message, key } = sends[0];
      assert.equal(key, job.id);
      assert.equal(templateCodes[message.topic], 'prayer.request-fulfilled');
      assert.deepEqual(templateVariablesFor(message.topic, message.payload), {
        groupName: event.groupName,
        topicName: event.topicName,
      });
    } finally {
      await prisma.inAppNotification.deleteMany({ where });
      await prisma.outboxEvent.deleteMany({ where });
      await prisma.$disconnect();
    }
  },
);

test('broadcast tags are enforced at creation and update without losing approval', { skip: !enabled }, async (t) => {
  const { prisma } = require('../../src/api/models');
  const { prayerService } = require('../../src/services/prayer-service');
  const { content } = require('../../src/integrations/content');
  const { randomUUID } = require('node:crypto');
  t.after(() => prisma.$disconnect());
  t.mock.method(content, 'catalogTags', async () => [{ id: 1 }, { id: 2 }]);
  t.mock.method(content, 'prayerSnapshot', async () => ({
    prayerTextId: 18n,
    prayerNameSnapshot: 'Акафист',
    prayerTextSnapshot: 'Текст молитвы',
  }));
  const owner = { userId: '77592', accountType: 'clergy', verified: true, permissions: new Set() };
  const key = randomUUID();
  const data = {
    clientRequestKey: key,
    name: 'Соборная молитва',
    description: 'Вечерняя молитва',
    plannedAt: new Date(Date.now() + 3600000).toISOString(),
    prayerTextId: '18',
  };
  await assert.rejects(prayerService.createSession(data, owner, key), { code: 'TAG_IDS_INVALID' });
  const { data: session } = await prayerService.createSession({ ...data, tagIds: [1] }, owner, key);
  const expectedRevision = session.contentRevision;
  assert.deepEqual(session.tagIds, [1]);
  assert.equal(session.approval.status, 'approved');
  await assert.rejects(prayerService.updateSession(session.id, { tagIds: [], expectedRevision }, owner), {
    code: 'TAG_IDS_INVALID',
  });
  const saved = await prayerService.updateSession(session.id, { tagIds: [2], expectedRevision }, owner);
  assert.equal(saved.approval.status, 'approved');
  assert.equal(saved.contentRevision, expectedRevision);
  assert.deepEqual(saved.tagIds, [2]);
  const list = async (tagId) =>
    (await prayerService.listSessions({ tagId }, null)).data.find((i) => i.id === session.id);
  assert.deepEqual((await list('2')).tagIds, [2]);
  assert.equal(await list('1'), undefined);
  await prisma.prayerSession.update({ where: { id: BigInt(session.id) }, data: { tagIds: [] } });
  await assert.rejects(prayerService.updateSession(session.id, { name: 'Без тегов', expectedRevision }, owner), {
    code: 'TAG_IDS_INVALID',
  });
  const tagged = await prayerService.updateSession(session.id, { tagIds: [1], expectedRevision }, owner);
  assert.deepEqual(tagged.tagIds, [1]);
});
