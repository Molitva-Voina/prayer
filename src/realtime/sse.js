const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const policy = require('../policies/session-policy');
const v = require('../utils/validation');
const presenters = require('../api/presenters');
const { activePresenceSince, presenceForSession } = require('../services/presence-service');
const clients = new Set();

function write(res, event) {
  res.write(`id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
async function publicProjection(row, sessionId) {
  const payload = row.payload ?? {};
  if (['session.updated', 'session.started', 'session.finished'].includes(payload.type)) {
    const activeSince = activePresenceSince();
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
    if (!session) return null;
    const presence = await presenceForSession(sessionId, prisma, activeSince);
    return { type: payload.type, data: presenters.publicSessionDetail({ ...session, ...presence }) };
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
    const { memberOnlineCount, guestOnlineCount, onlineCount } = await presenceForSession(sessionId);
    return {
      type: 'presence.changed',
      data: { memberOnlineCount, guestOnlineCount, onlineCount },
    };
  }
  return null;
}
async function subscribe(req, res, next) {
  try {
    const sessionId = v.id(req.params.sessionId, 'sessionId');
    const load = () =>
      prisma.prayerSession.findUnique({
        where: { id: sessionId },
        include: { members: req.auth ? { where: { userId: BigInt(req.auth.userId) } } : false },
      });
    const session = await load();
    if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    policy.assertRead(session, req.auth);
    const topic = 'prayer.realtime.changed';
    const lastId = req.headers?.['last-event-id'];
    const resume =
      typeof lastId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(lastId)
        ? await prisma.outboxEvent.findFirst({
            where: { sessionId, topic, id: lastId, streamPosition: { not: null } },
            select: { streamPosition: true },
          })
        : null;
    const anchor =
      resume ??
      (await prisma.outboxEvent.findFirst({
        where: { sessionId, topic, streamPosition: { not: null } },
        orderBy: { streamPosition: 'desc' },
        select: { streamPosition: true },
      }));
    if (res.destroyed) return;
    res.status(200);
    res.set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();
    clients.add(res);
    if (!resume) {
      write(res, {
        eventId: `resync-${Date.now()}`,
        type: 'resync.required',
        sessionId: String(sessionId),
        occurredAt: new Date().toISOString(),
        data: {},
      });
    }
    let after = anchor?.streamPosition ?? 0n;
    let polling = false;
    let closed = false;
    const cleanup = () => {
      closed = true;
      clients.delete(res);
      clearInterval(timer);
      clearInterval(heartbeat);
    };
    res.once('close', cleanup);
    res.once('finish', cleanup);
    const poll = async () => {
      if (closed || polling || res.writableNeedDrain) return;
      polling = true;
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
          where: { sessionId, topic, streamPosition: { gt: after } },
          orderBy: { streamPosition: 'asc' },
          take: 100,
        });
        for (const row of rows) {
          if (closed || res.writableNeedDrain) break;
          const payload = row.payload ?? {};
          const projected = ['presence.changed', 'member.updated', 'access.revoked'].includes(payload.type)
            ? await publicProjection(row, sessionId)
            : req.auth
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
          after = row.streamPosition;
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
      } finally {
        polling = false;
      }
    };
    const timer = setInterval(poll, 1000);
    const heartbeat = setInterval(() => {
      if (!closed && !res.writableNeedDrain) res.write(': heartbeat\n\n');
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
