const express = require('express');
const cors = require('cors');
const settings = require('./config/settings');
const { requestLogger } = require('./config/logger');
const requestId = require('./middleware/request-id');
const { notFoundHandler, errorHandler } = require('./middleware/error-handler');
const { success } = require('./utils/json');
const asyncHandler = require('./utils/async-handler');
const { prisma } = require('./api/models');
const { optionalAuth, requireAuth } = require('./middleware/auth');
const { storage } = require('./integrations/storage');
const { sniff } = require('./services/asset-service');
const internalRoutes = require('./api/routes/internal');
const rootRoutes = require('./api/routes/root');
const sessionRoutes = require('./api/routes/sessions');
const moderationRoutes = require('./api/routes/moderation');
const adminRoutes = require('./api/routes/admin');
const assetRoutes = require('./api/routes/assets');
const { httpMetrics, renderHttpMetrics } = require('./middleware/metrics');
const { authAwareCache } = require('./middleware/cache-policy');
const { renderGuestMetrics } = require('./middleware/guest-metrics');
const metricsAuth = require('./middleware/metrics-auth');
const { checkReadiness } = require('./services/dependency-readiness');
const { serviceJwks } = require('./integrations/identity-service-token');

const app = express();

if (settings.api.trustProxy) app.set('trust proxy', 1);

app.disable('x-powered-by');
app.use(requestId, requestLogger);
app.use(httpMetrics);
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || settings.api.corsOrigins.includes(origin)) return callback(null, true);

      const error = new Error('Origin not allowed');
      error.statusCode = 403;
      error.code = 'CORS_ORIGIN_DENIED';
      return callback(error);
    },
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Guest-Token',
      'X-Guest-Session-ID',
      'X-Guest-Challenge',
      'X-Request-ID',
      'Idempotency-Key',
    ],
    exposedHeaders: ['X-Request-ID', 'Retry-After'],
  }),
);
app.use('/internal/v1', internalRoutes);
app.use(express.json({ limit: settings.api.jsonLimit }));
app.get(
  '/metrics',
  metricsAuth,
  asyncHandler(async (_req, res) => {
    const guestCutoff = new Date(Date.now() - settings.runtime.presenceTtlSeconds * 1000);
    const [
      pendingOutbox,
      [outboxStats],
      activeConnections,
      activeGuestConnections,
      staleGuestConnections,
      guestCapacityRows,
      failedJobs,
      expiredApprovals,
      oldestOutbox,
      oldestStaleGuest,
      counters,
      health,
      pendingUploads,
      failedUploads,
      deletionBacklog,
      eventOutboxPending,
      notificationPending,
      notificationRetry,
      notificationDead,
    ] = await Promise.all([
      prisma.outboxEvent.count({ where: { status: 'PENDING' } }),
      prisma.$queryRaw`SELECT count(*) FILTER (WHERE status='failed') AS failed,
        COALESCE(EXTRACT(EPOCH FROM max(delivered_at))::bigint, 0) AS acknowledged
        FROM prayer.outbox`,
      prisma.sessionConnection.count({ where: { disconnectedAt: null } }),
      prisma.guestConnection.count({ where: { disconnectedAt: null, lastSeenAt: { gte: guestCutoff } } }),
      prisma.guestConnection.count({ where: { disconnectedAt: null, lastSeenAt: { lt: guestCutoff } } }),
      prisma.guestConnection.groupBy({
        by: ['sessionId'],
        where: { disconnectedAt: null, lastSeenAt: { gte: guestCutoff }, session: { status: 'LIVE', deletedAt: null } },
        _count: { id: true },
      }),
      prisma.mediaJob.count({ where: { status: 'FAILED' } }),
      prisma.sessionApproval.count({ where: { status: 'PENDING', expiresAt: { lte: new Date() } } }),
      prisma.outboxEvent.findFirst({
        where: { status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      prisma.guestConnection.findFirst({
        where: { disconnectedAt: null, lastSeenAt: { lt: guestCutoff } },
        orderBy: { lastSeenAt: 'asc' },
        select: { lastSeenAt: true },
      }),
      prisma.metricCounter.findMany({
        where: { name: { in: ['guest_connections_expired', 'broker_confirm_failures'] } },
      }),
      require('./workers/task-health').loadHealth(prisma),
      prisma.assetUploadSession.count({ where: { status: { in: ['pending', 'processing'] } } }),
      prisma.assetUploadSession.count({ where: { status: 'failed' } }),
      prisma.outboxEvent.count({
        where: { topic: 'prayer.storage.delete', status: { in: ['PENDING', 'PROCESSING', 'FAILED'] } },
      }),
      prisma.outboxEvent.count({ where: { topic: { endsWith: '.v1' }, status: { in: ['PENDING', 'PROCESSING'] } } }),
      prisma.outboxEvent.count({
        where: { topic: { startsWith: 'prayer.notification.' }, status: { in: ['PENDING', 'PROCESSING'] } },
      }),
      prisma.outboxEvent.count({
        where: { topic: { startsWith: 'prayer.notification.' }, status: 'PENDING', attemptCount: { gt: 0 } },
      }),
      prisma.outboxEvent.count({ where: { topic: { startsWith: 'prayer.notification.' }, status: 'FAILED' } }),
    ]);
    const sessionConnectionsMax = guestCapacityRows.length
      ? Math.max(...guestCapacityRows.map((row) => row._count.id))
      : 0;
    const cleanupLag = oldestStaleGuest
      ? Math.max(0, (Date.now() - oldestStaleGuest.lastSeenAt.valueOf()) / 1000 - settings.runtime.presenceTtlSeconds)
      : 0;
    const { last: workerLastSuccess, ready: workerReady } = health;
    res.set('Cache-Control', 'private, no-store');
    res
      .type('text/plain')
      .send(
        [
          ...renderHttpMetrics(),
          `prayer_outbox_pending ${pendingOutbox}`,
          `prayer_outbox_failed ${outboxStats.failed}`,
          `prayer_outbox_last_ack_timestamp_seconds ${outboxStats.acknowledged}`,
          `prayer_upload_pending ${pendingUploads}`,
          `prayer_upload_failed ${failedUploads}`,
          `prayer_orphan_deletion_backlog ${deletionBacklog}`,
          `prayer_event_outbox_pending ${eventOutboxPending}`,
          `prayer_notification_pending ${notificationPending}`,
          `prayer_notification_retry ${notificationRetry}`,
          `prayer_notification_dead ${notificationDead}`,
          `prayer_connections_active ${activeConnections}`,
          `prayer_media_jobs_failed ${failedJobs}`,
          `prayer_guest_connections_active ${activeGuestConnections}`,
          `prayer_guest_sessions_active ${guestCapacityRows.length}`,
          `prayer_guest_connections_stale ${staleGuestConnections}`,
          `prayer_guest_connections_expired_total ${counters.find((c) => c.name === 'guest_connections_expired')?.value ?? 0}`,
          `prayer_broker_confirm_failures_total ${counters.find((c) => c.name === 'broker_confirm_failures')?.value ?? 0}`,
          `prayer_guest_cleanup_lag_seconds ${cleanupLag}`,
          `prayer_guest_capacity_limit ${settings.runtime.guestCapacityPerSession}`,
          `prayer_guest_session_connections_max ${sessionConnectionsMax}`,
          `prayer_guest_sessions_at_capacity ${guestCapacityRows.filter((row) => row._count.id >= settings.runtime.guestCapacityPerSession).length}`,
          `prayer_guest_capacity_max_utilization_ratio ${sessionConnectionsMax / settings.runtime.guestCapacityPerSession}`,
          '# HELP prayer_worker_last_success_timestamp_seconds Unix timestamp of the last successful worker task cycle.',
          '# TYPE prayer_worker_last_success_timestamp_seconds gauge',
          `prayer_worker_last_success_timestamp_seconds ${workerLastSuccess}`,
          ...health.tasks.flatMap(({ task, timestamp, ready }) => [
            `prayer_worker_task_last_success_timestamp_seconds{task="${task}"} ${timestamp}`,
            `prayer_worker_task_ready{task="${task}"} ${ready ? 1 : 0}`,
          ]),
          '# HELP prayer_worker_ready Whether the worker completed a recent successful task cycle.',
          '# TYPE prayer_worker_ready gauge',
          `prayer_worker_ready ${workerReady ? 1 : 0}`,
          ...renderGuestMetrics(),
          `prayer_approvals_expired ${expiredApprovals}`,
          `prayer_outbox_oldest_pending_seconds ${oldestOutbox ? Math.max(0, (Date.now() - oldestOutbox.createdAt.valueOf()) / 1000) : 0}`,
        ].join('\n') + '\n',
      );
  }),
);
app.use(optionalAuth());
app.use(authAwareCache);

app.get('/health', (req, res) => res.json(success(req, { status: 'ok' })));
app.get('/.well-known/service-jwks.json', (_req, res) => res.json(serviceJwks()));
app.get(
  '/ready',
  asyncHandler(async (req, res) => {
    const dependencies = await checkReadiness();
    const ready = Object.values(dependencies).every((dependency) => dependency.ready);
    return res.status(ready ? 200 : 503).json(success(req, { status: ready ? 'ready' : 'not_ready', dependencies }));
  }),
);
app.get(
  '/internal-assets',
  asyncHandler(async (req, res) => {
    const key = String(req.query.key ?? '');
    const buffer = await storage.readSigned(key, req.query.expires, req.query.signature);
    res.type(sniff(buffer) ?? 'application/octet-stream').send(buffer);
  }),
);
app.get('/openapi.yaml', (_req, res) => res.sendFile(require('node:path').resolve(process.cwd(), 'openapi.yaml')));

app.use('/api/v1', rootRoutes);
app.use('/api/v1/sessions', sessionRoutes);
app.use('/api/v1/assets', assetRoutes);
app.use('/api/v1/moderation', requireAuth, moderationRoutes);
app.use('/api/v1/admin', requireAuth, adminRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
