const { Prisma } = require('@prisma/client');
const settings = require('../config/settings');
const { prisma } = require('../api/models');

const activePresenceSince = () => new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000);

async function presenceBySession(sessionIds, client = prisma, activeSince = activePresenceSince()) {
  if (!sessionIds.length) return new Map();
  const [members, guests] = await Promise.all([
    client.$queryRaw`
      SELECT session_id, COUNT(DISTINCT user_id)::int AS count
      FROM prayer.session_connections
      WHERE session_id IN (${Prisma.join(sessionIds)})
        AND disconnected_at IS NULL
        AND last_seen_at >= ${activeSince}
      GROUP BY session_id
    `,
    client.$queryRaw`
      SELECT session_id, COUNT(*)::int AS count
      FROM prayer.guest_connections
      WHERE session_id IN (${Prisma.join(sessionIds)})
        AND disconnected_at IS NULL
        AND last_seen_at >= ${activeSince}
      GROUP BY session_id
    `,
  ]);
  const result = new Map(
    sessionIds.map((sessionId) => [
      sessionId.toString(),
      { memberOnlineCount: 0, guestOnlineCount: 0, onlineCount: 0 },
    ]),
  );
  for (const row of members) result.get(row.session_id.toString()).memberOnlineCount = Number(row.count);
  for (const row of guests) result.get(row.session_id.toString()).guestOnlineCount = Number(row.count);
  for (const value of result.values()) value.onlineCount = value.memberOnlineCount + value.guestOnlineCount;
  return result;
}

async function presenceForSession(sessionId, client = prisma, activeSince = activePresenceSince()) {
  const result = await presenceBySession([sessionId], client, activeSince);
  return result.get(sessionId.toString());
}

async function hostIsPresent(sessionId, client = prisma, activeSince = activePresenceSince()) {
  return Boolean(
    await client.sessionConnection.findFirst({
      where: {
        sessionId,
        disconnectedAt: null,
        lastSeenAt: { gte: activeSince },
        member: { role: 'HOST', status: 'ACTIVE' },
      },
      select: { id: true },
    }),
  );
}

module.exports = { activePresenceSince, presenceBySession, presenceForSession, hostIsPresent };
