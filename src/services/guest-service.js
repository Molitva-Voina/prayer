const { SessionStatus, SessionVisibility } = require('@prisma/client');
const settings = require('../config/settings');
const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { randomToken, sha256, safeEqualHex } = require('../utils/crypto');
const policy = require('../policies/session-policy');
const { media } = require('../integrations/media');
const { enqueue, realtime } = require('./outbox');
const guestMetrics = require('../middleware/guest-metrics');
const { hostIsPresent } = require('./presence-service');

const now = () => new Date();
const cutoff = () => new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000);
const slidingAdmissionExpiry = () => new Date(Date.now() + settings.runtime.guestAdmissionTtlSeconds * 1000);

async function recordGuestExpiration(tx) {
  await tx.$executeRaw`INSERT INTO prayer.metric_counters (name, value)
    VALUES ('guest_connections_expired', 1)
    ON CONFLICT (name) DO UPDATE SET value = prayer.metric_counters.value + 1, updated_at = CURRENT_TIMESTAMP`;
}

function assertGuestSession(session) {
  if (!session || session.deletedAt || session.visibility !== SessionVisibility.PUBLIC) {
    throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
  }
  if (session.status !== SessionStatus.LIVE) {
    throw errors.conflict('SESSION_NOT_LIVE', 'Сессия сейчас не в эфире');
  }
}

async function enqueueRevoke(tx, connection, reason) {
  const updated = await tx.guestConnection.update({
    where: { id: connection.id },
    data: {
      disconnectedAt: now(),
      disconnectReason: reason,
      mediaAccessVersion: { increment: 1 },
    },
  });
  if (reason !== 'admission_revoked' && !media.capabilities.revokeConnection) return updated;
  await enqueue(tx, {
    sessionId: connection.sessionId,
    topic: 'prayer.media.guest_connection_revoked',
    key: `guest-connection:${connection.id}:access:${updated.mediaAccessVersion}`,
    payload: {
      sessionId: String(connection.sessionId),
      connectionId: connection.id,
      accessVersion: String(updated.mediaAccessVersion),
      reason,
    },
  });
  return updated;
}

async function closeGuestConnections(tx, sessionId, reason) {
  const active = await tx.guestConnection.findMany({ where: { sessionId, disconnectedAt: null } });
  for (const connection of active) await enqueueRevoke(tx, connection, reason);
  if (active.length) guestMetrics.increment('prayer_guest_revocations_total');
  return active.length;
}

class GuestService {
  token(req, { admissionAttempt = false } = {}) {
    const value = req.headers['x-guest-token'];
    if (typeof value !== 'string' || value.length < 20 || value.length > 200) {
      guestMetrics.increment('prayer_guest_token_failures_total');
      if (admissionAttempt) guestMetrics.admission('invalid');
      throw errors.unauthorized('GUEST_TOKEN_INVALID', 'Гостевой токен недействителен');
    }
    return value;
  }

  async admissionFor(sessionId, token, client = prisma) {
    const tokenHash = sha256(token);
    const admission = await client.guestAdmission.findUnique({ where: { tokenHash } });
    if (
      !admission ||
      admission.sessionId !== sessionId ||
      admission.revokedAt ||
      admission.expiresAt <= now() ||
      !safeEqualHex(admission.tokenHash, tokenHash)
    ) {
      guestMetrics.increment('prayer_guest_token_failures_total');
      throw errors.unauthorized('GUEST_TOKEN_INVALID', 'Гостевой токен недействителен');
    }
    return admission;
  }

  async issueAdmission(sessionIdValue, auth, body = {}) {
    try {
      v.exact(body ?? {}, []);
      if (auth)
        throw errors.conflict('GUEST_ACCESS_NOT_REQUIRED', 'Используйте подключение зарегистрированного участника');
      const sessionId = v.id(sessionIdValue, 'sessionId');
      const guestToken = randomToken();
      const expiresAt = slidingAdmissionExpiry();
      await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${sessionId} FOR UPDATE`;
        if (!rows.length) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
        const session = await tx.prayerSession.findUnique({ where: { id: sessionId } });
        assertGuestSession(session);
        await tx.guestAdmission.create({ data: { sessionId, tokenHash: sha256(guestToken), expiresAt } });
      });
      guestMetrics.admission('accepted');
      return { guestToken, expiresAt };
    } catch (error) {
      guestMetrics.admission(error?.statusCode && error.statusCode < 500 ? 'invalid' : 'error');
      throw error;
    }
  }

  async createConnection(sessionIdValue, token) {
    const started = process.hrtime.bigint();
    let transactionStarted;
    let outcomeRecorded = false;
    try {
      const sessionId = v.id(sessionIdValue, 'sessionId');
      const admission = await this.admissionFor(sessionId, token);
      transactionStarted = process.hrtime.bigint();
      const outcome = await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${sessionId} FOR UPDATE`;
        if (!rows.length) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
        const [session, currentAdmission] = await Promise.all([
          tx.prayerSession.findUnique({ where: { id: sessionId } }),
          tx.guestAdmission.findUnique({ where: { id: admission.id } }),
        ]);
        assertGuestSession(session);
        if (!currentAdmission || currentAdmission.revokedAt || currentAdmission.expiresAt <= now()) {
          throw errors.unauthorized('GUEST_TOKEN_INVALID', 'Гостевой токен недействителен');
        }
        if (!(await hostIsPresent(sessionId, tx))) {
          throw errors.conflict('HOST_NOT_PRESENT', 'Ведущий ещё не вошёл в трансляцию');
        }

        const stale = await tx.guestConnection.findMany({
          where: { sessionId, disconnectedAt: null, lastSeenAt: { lt: cutoff() } },
        });
        for (const connection of stale) {
          await enqueueRevoke(tx, connection, 'heartbeat_timeout');
          guestMetrics.increment('prayer_guest_connection_timeouts_total');
          await recordGuestExpiration(tx);
        }

        const existing = await tx.guestConnection.findFirst({
          where: { admissionId: admission.id, disconnectedAt: null },
        });
        if (existing) {
          await tx.guestAdmission.update({ where: { id: admission.id }, data: { lastUsedAt: now() } });
          return { status: 200, data: this.connectionDto(existing) };
        }
        const active = await tx.guestConnection.count({ where: { sessionId, disconnectedAt: null } });
        if (active >= settings.runtime.guestCapacityPerSession) {
          guestMetrics.increment('prayer_guest_capacity_rejections_total');
          guestMetrics.admission('capacity');
          outcomeRecorded = true;
          return {
            guestError: errors.conflict('GUEST_CAPACITY_REACHED', 'Лимит гостевых подключений к трансляции достигнут', [
              { limit: settings.runtime.guestCapacityPerSession, retryable: true },
            ]),
          };
        }
        const created = await tx.guestConnection.create({ data: { sessionId, admissionId: admission.id } });
        await tx.guestAdmission.update({ where: { id: admission.id }, data: { lastUsedAt: now() } });
        await realtime(tx, session, 'presence.changed', {});
        return { status: 201, data: this.connectionDto(created) };
      });
      if (outcome.guestError) throw outcome.guestError;
      return outcome;
    } catch (error) {
      if (!outcomeRecorded) {
        guestMetrics.admission(error?.statusCode && error.statusCode < 500 ? 'invalid' : 'error');
      }
      throw error;
    } finally {
      guestMetrics.observe('prayer_guest_connection_duration_seconds', Number(process.hrtime.bigint() - started) / 1e9);
      if (transactionStarted)
        guestMetrics.observe(
          'prayer_guest_admission_transaction_duration_seconds',
          Number(process.hrtime.bigint() - transactionStarted) / 1e9,
        );
    }
  }

  connectionDto(connection) {
    return {
      connectionId: connection.id,
      role: 'listener',
      heartbeatIntervalSeconds: settings.runtime.heartbeatIntervalSeconds,
      presenceTtlSeconds: settings.runtime.presenceTtlSeconds,
    };
  }

  async lockedConnection(sessionIdValue, connectionIdValue, token, work, { allowClosed = false } = {}) {
    const sessionId = v.id(sessionIdValue, 'sessionId');
    const connectionId = v.uuid(connectionIdValue, 'connectionId');
    const admission = await this.admissionFor(sessionId, token);
    const outcome = await prisma.$transaction(async (tx) => {
      const sessionRows = await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${sessionId} FOR UPDATE`;
      if (!sessionRows.length) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
      const currentAdmission = await tx.guestAdmission.findUnique({ where: { id: admission.id } });
      if (
        !currentAdmission ||
        currentAdmission.sessionId !== sessionId ||
        currentAdmission.revokedAt ||
        currentAdmission.expiresAt <= now()
      ) {
        throw errors.unauthorized('GUEST_TOKEN_INVALID', 'Гостевой токен недействителен');
      }
      await tx.$queryRaw`SELECT id FROM prayer.guest_connections WHERE id = ${connectionId}::uuid FOR UPDATE`;
      const connection = await tx.guestConnection.findUnique({ where: { id: connectionId } });
      if (!connection || connection.sessionId !== sessionId || connection.admissionId !== admission.id) {
        throw errors.notFound('GUEST_CONNECTION_NOT_FOUND', 'Гостевое соединение не найдено');
      }
      const session = await tx.prayerSession.findUnique({ where: { id: sessionId } });
      if (connection.disconnectedAt) {
        if (allowClosed) return null;
        throw errors.conflict('GUEST_CONNECTION_CLOSED', 'Гостевое соединение закрыто');
      }
      assertGuestSession(session);
      if (connection.lastSeenAt < cutoff()) {
        await enqueueRevoke(tx, connection, 'heartbeat_timeout');
        guestMetrics.increment('prayer_guest_connection_timeouts_total');
        await recordGuestExpiration(tx);
        return { guestError: errors.conflict('GUEST_CONNECTION_EXPIRED', 'Гостевое соединение истекло') };
      }
      const result = await work(tx, connection, currentAdmission, session);
      // A live session may legitimately last longer than the initial admission TTL.
      // Every successful guest operation renews the admission, while the session
      // status and heartbeat timeout remain the authoritative access boundaries.
      await tx.guestAdmission.update({
        where: { id: admission.id },
        data: { lastUsedAt: now(), expiresAt: slidingAdmissionExpiry() },
      });
      return result;
    });
    if (outcome?.guestError) throw outcome.guestError;
    return outcome;
  }

  heartbeat(sessionId, connectionId, token, body = {}) {
    v.exact(body ?? {}, []);
    return this.lockedConnection(sessionId, connectionId, token, async (tx, connection) => {
      const updated = await tx.guestConnection.update({ where: { id: connection.id }, data: { lastSeenAt: now() } });
      return { connectionId: updated.id, status: 'active', role: 'listener' };
    });
  }

  closeConnection(sessionId, connectionId, token) {
    return this.lockedConnection(
      sessionId,
      connectionId,
      token,
      async (tx, connection, _admission, session) => {
        await enqueueRevoke(tx, connection, 'client_closed');
        await realtime(tx, session, 'presence.changed', {});
        return null;
      },
      { allowClosed: true },
    );
  }

  async mediaToken(sessionId, connectionId, token, body = {}) {
    v.exact(body ?? {}, []);
    const access = await this.lockedConnection(sessionId, connectionId, token, async (_tx, value, admission) => ({
      connection: value,
      admissionId: admission.id,
    }));
    const { connection } = access;
    const [current, session, admission, integration] = await Promise.all([
      prisma.guestConnection.findUnique({ where: { id: connection.id } }),
      prisma.prayerSession.findUnique({ where: { id: connection.sessionId } }),
      prisma.guestAdmission.findUnique({ where: { id: access.admissionId } }),
      prisma.sessionIntegration.findUnique({ where: { sessionId: connection.sessionId } }),
    ]);
    if (
      !current ||
      current.disconnectedAt ||
      current.mediaAccessVersion !== connection.mediaAccessVersion ||
      !session ||
      session.deletedAt ||
      session.status !== SessionStatus.LIVE ||
      !admission ||
      admission.revokedAt ||
      admission.expiresAt <= now() ||
      current.lastSeenAt < cutoff()
    ) {
      throw errors.conflict('GUEST_CONNECTION_CLOSED', 'Гостевое соединение закрыто');
    }
    if (!integration?.mediaCredentials || integration.status !== 'READY') {
      throw errors.conflict('MEDIA_ROOM_NOT_READY', 'Медиакомната ещё не готова');
    }
    const result = await media.issueGuestJoinCredentials(integration.mediaCredentials);
    return {
      ...result,
      role: 'listener',
      subscribe: true,
      publish: false,
      capabilities: { subscribe: true, publish: false },
      expiresAt: result.expiresAt,
    };
  }

  async revokeAdmission(sessionIdValue, admissionIdValue, body, auth) {
    v.exact(body ?? {}, ['reason']);
    const reason = v.reason(body.reason);
    const sessionId = v.id(sessionIdValue, 'sessionId');
    const admissionId = v.uuid(admissionIdValue, 'admissionId');
    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw`SELECT id FROM prayer.prayer_sessions WHERE id = ${sessionId} FOR UPDATE`;
      if (!rows.length) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
      const session = await tx.prayerSession.findUnique({ where: { id: sessionId }, include: { members: true } });
      if (
        !policy.hasPermission(auth, 'prayer.operations.manage') &&
        !policy.hasPermission(auth, 'prayer.sessions.manage')
      ) {
        policy.assertLocalModeration(session, auth);
      }
      const admission = await tx.guestAdmission.findUnique({ where: { id: admissionId } });
      if (!admission || admission.sessionId !== sessionId)
        throw errors.notFound('GUEST_ADMISSION_NOT_FOUND', 'Гостевой допуск не найден');
      if (!admission.revokedAt)
        await tx.guestAdmission.update({
          where: { id: admissionId },
          data: { revokedAt: now(), revokeReason: reason },
        });
      const active = await tx.guestConnection.findMany({ where: { admissionId, disconnectedAt: null } });
      for (const connection of active) await enqueueRevoke(tx, connection, 'admission_revoked');
      if (active.length) await realtime(tx, session, 'presence.changed', {});
      guestMetrics.increment('prayer_guest_revocations_total');
    });
  }

  async listAdmissions(sessionIdValue, auth) {
    const sessionId = v.id(sessionIdValue, 'sessionId');
    const session = await prisma.prayerSession.findUnique({ where: { id: sessionId }, include: { members: true } });
    if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'Сессия не найдена');
    if (
      !policy.hasPermission(auth, 'prayer.operations.manage') &&
      !policy.hasPermission(auth, 'prayer.sessions.manage')
    ) {
      policy.assertLocalModeration(session, auth);
    }
    const activeSince = cutoff();
    const rows = await prisma.guestAdmission.findMany({
      where: { sessionId },
      include: {
        connections: { where: { disconnectedAt: null }, select: { id: true, lastSeenAt: true }, take: 1 },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.map((row) => ({
      id: row.id,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      lastUsedAt: row.lastUsedAt,
      revokedAt: row.revokedAt,
      status: row.revokedAt
        ? 'revoked'
        : row.expiresAt <= now()
          ? 'expired'
          : row.connections[0]?.lastSeenAt >= activeSince
            ? 'connected'
            : 'admitted',
    }));
  }
}

module.exports = {
  GuestService,
  guestService: new GuestService(),
  assertGuestSession,
  enqueueRevoke,
  closeGuestConnections,
  recordGuestExpiration,
};
