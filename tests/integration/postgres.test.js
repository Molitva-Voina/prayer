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
