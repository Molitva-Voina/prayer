const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const policy = require('../policies/session-policy');
const v = require('../utils/validation');
const settings = require('../config/settings');
const presenters = require('../api/presenters');
const clients = new Set();

function write(res, event) {
  res.write(`id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
async function publicProjection(row, sessionId) {
  const payload = row.payload ?? {};
  if (['session.updated', 'session.started', 'session.finished'].includes(payload.type)) {
    const activeSince = new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000);
    const session = await prisma.prayerSession.findUnique({
      where: { id: sessionId },
      include: {
        _count: {
          select: {
            likes: true,
            guestConnections: { where: { disconnectedAt: null, lastSeenAt: { gte: activeSince } } },
          },
        },
      },
    });
    return session ? { type: payload.type, data: presenters.publicSessionDetail(session) } : null;
  }
  if (payload.type === 'message.created') {
    const messageId = payload.data?.messageId;
    if (!messageId) return null;
    const message = await prisma.sessionMessage.findUnique({ where: { id: BigInt(messageId) } });
    return message?.status === 'PUBLISHED'
      ? { type: 'message.published', data: presenters.publicMessage(message) }
      : null;
  }
  if (payload.type === 'message.moderated') {
    const status = String(payload.data?.status ?? '').toLowerCase();
    if (!['published', 'hidden'].includes(status)) return null;
    if (status === 'published') {
      const message = await prisma.sessionMessage.findUnique({ where: { id: BigInt(payload.data.messageId) } });
      return message?.status === 'PUBLISHED'
        ? { type: 'message.published', data: presenters.publicMessage(message) }
        : null;
    }
    return { type: 'message.hidden', data: { messageId: String(payload.data.messageId) } };
  }
  if (['presence.changed', 'member.updated', 'access.revoked'].includes(payload.type)) {
    const activeSince = new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000);
    const [memberOnlineCount, guestOnlineCount] = await Promise.all([
      prisma.sessionConnection.count({ where: { sessionId, disconnectedAt: null, lastSeenAt: { gte: activeSince } } }),
      prisma.guestConnection.count({ where: { sessionId, disconnectedAt: null, lastSeenAt: { gte: activeSince } } }),
    ]);
    return {
      type: 'presence.changed',
      data: { memberOnlineCount, guestOnlineCount, onlineCount: memberOnlineCount + guestOnlineCount },
    };
  }
  return null;
}
async function subscribe(req, res, next) {
  try {
    const sessionId = v.id(req.params.sessionId, 'sessionId');
    const load = () => prisma.prayerSession.findUnique({ where: { id: sessionId }, include: { members: true } });
    const session = await load();
    if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    policy.assertRead(session, req.auth);
    res.status(200);
    res.set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();
    clients.add(res);
    write(res, {
      eventId: `resync-${Date.now()}`,
      type: 'resync.required',
      sessionId: String(sessionId),
      occurredAt: new Date().toISOString(),
      data: {},
    });
    let after = new Date();
    let closed = false;
    req.on('close', () => {
      closed = true;
      clients.delete(res);
      clearInterval(timer);
      clearInterval(heartbeat);
    });
    const poll = async () => {
      if (closed) return;
      try {
        const current = await load();
        if (!current || !policy.mayRead(current, req.auth)) {
          write(res, {
            eventId: `resync-${Date.now()}`,
            type: 'resync.required',
            sessionId: String(sessionId),
            occurredAt: new Date().toISOString(),
            data: {},
          });
          return res.end();
        }
        const rows = await prisma.outboxEvent.findMany({
          where: { sessionId, topic: 'prayer.realtime.changed', createdAt: { gt: after } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 100,
        });
        for (const row of rows) {
          const payload = row.payload ?? {};
          const projected = req.auth
            ? { type: payload.type ?? 'session.updated', data: payload.data ?? {} }
            : await publicProjection(row, sessionId);
          if (projected)
            write(res, {
              eventId: row.id,
              type: projected.type,
              sessionId: String(sessionId),
              occurredAt: row.createdAt.toISOString(),
              data: projected.data,
            });
          after = row.createdAt;
        }
      } catch (error) {
        req.log?.error(
          {
            errorType: String(error?.name ?? 'Error').slice(0, 64),
            errorCode: /^P\d{4}$/.test(String(error?.code ?? '')) ? error.code : undefined,
            sessionId: String(sessionId),
          },
          'SSE poll failed',
        );
      }
    };
    const timer = setInterval(poll, 1000);
    const heartbeat = setInterval(() => {
      if (!closed) res.write(': heartbeat\n\n');
    }, 15000);
    timer.unref?.();
    heartbeat.unref?.();
  } catch (error) {
    next(error);
  }
}
function closeAll() {
  for (const response of clients) response.end();
  clients.clear();
}
module.exports = { subscribe, closeAll };
