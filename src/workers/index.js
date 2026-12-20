const settings = require('../config/settings');
const { logger } = require('../config/logger');
const { OutboxWorker } = require('./outbox-worker');
const tasks = require('./schedulers');
const { recordDatabaseError } = require('../middleware/metrics');
const { prisma } = require('../api/models');
const { eventBus } = require('../integrations/event-bus');
const { callbackService } = require('../services/callback-service');

const DATABASE_ERROR_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);
const WORKER_TASK_NAMES = Object.freeze([
  'outbox',
  'cleanup_presence',
  'recover_leases',
  'automatic_community_schedules',
  'prayer_fulfillments',
  'auto_start_scheduled',
  'deadlines',
  'expire_approvals',
  'reminders',
  'reconcile_media',
  'cleanup_orphan_assets',
  'cleanup_uploads',
  'event_bus_health',
]);

async function recordWorkerSuccess(taskName, timestampSeconds = Math.floor(Date.now() / 1000)) {
  if (!WORKER_TASK_NAMES.includes(taskName)) throw new Error('Unknown worker task name');
  const taskMetric = `worker_${taskName}_last_success`;
  await prisma.$transaction([
    prisma.$executeRaw`INSERT INTO prayer.metric_counters (name, value, updated_at)
      VALUES ('worker_last_success', ${timestampSeconds}, CURRENT_TIMESTAMP)
      ON CONFLICT (name) DO UPDATE
      SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    prisma.$executeRaw`INSERT INTO prayer.metric_counters (name, value, updated_at)
      VALUES (${taskMetric}, ${timestampSeconds}, CURRENT_TIMESTAMP)
      ON CONFLICT (name) DO UPDATE
      SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
  ]);
}

function safeErrorCode(error) {
  const code = String(error?.code ?? 'UNKNOWN');
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'UNKNOWN';
}

function startWorkers(options = {}) {
  const worker = options.outboxWorker ?? new OutboxWorker();
  const schedulerTasks = options.schedulerTasks ?? tasks;
  const onTaskSuccess = options.onTaskSuccess ?? recordWorkerSuccess;
  const log = options.logger ?? logger;
  let stopped = false;
  let readyLogged = false;
  const timers = [];
  const active = new Set();
  const repeat = (taskName, fn, ms) => {
    let busy = false;
    const run = async () => {
      if (stopped || busy) return;
      busy = true;
      const work = Promise.resolve().then(fn);
      active.add(work);
      try {
        await work;
        await onTaskSuccess(taskName);
        if (!readyLogged) {
          readyLogged = true;
          log.info({ taskName }, 'prayer_worker_ready');
        }
      } catch (error) {
        if (DATABASE_ERROR_CODES.has(error?.code)) recordDatabaseError();
        log.error(
          {
            taskName,
            errorType: String(error?.name ?? 'Error').slice(0, 64),
            errorCode: safeErrorCode(error),
          },
          'prayer_worker_task_failed',
        );
      } finally {
        active.delete(work);
        busy = false;
      }
    };
    run();
    const timer = setInterval(run, ms);
    timers.push(timer);
  };
  repeat(
    'outbox',
    async () => {
      while (!stopped && (await worker.tick())) {}
    },
    settings.runtime.workerPollMs,
  );
  repeat('cleanup_presence', schedulerTasks.cleanupPresence, 10000);
  repeat('recover_leases', schedulerTasks.recoverLeases, 10000);
  repeat('automatic_community_schedules', schedulerTasks.syncAutomaticCommunitySchedules, 5000);
  repeat('prayer_fulfillments', schedulerTasks.syncPrayerFulfillments, 5000);
  repeat('auto_start_scheduled', schedulerTasks.autoStartScheduled, 5000);
  repeat('deadlines', schedulerTasks.deadlines, 10000);
  repeat('expire_approvals', schedulerTasks.expireApprovals, 60000);
  repeat('reminders', schedulerTasks.reminders, 60000);
  repeat('reconcile_media', schedulerTasks.reconcileMedia, 60000);
  repeat('cleanup_orphan_assets', schedulerTasks.cleanupOrphanAssets, 24 * 3600000);
  repeat('cleanup_uploads', schedulerTasks.cleanupUploads, settings.runtime.uploadCleanupIntervalSeconds * 1000);
  repeat(
    'event_bus_health',
    async () => {
      if (!settings.runtime.rabbitMqUrl || !settings.runtime.eventConsumerEnabled) return;
      if (!eventBus.isReady()) {
        await eventBus.startConsumers({
          identity: (body) => callbackService.identity(body),
          transcription: (body) => callbackService.media(settings.integrations.mediaProvider, body),
        });
      }
      if (!eventBus.isReady()) throw new Error('RabbitMQ is not ready');
    },
    10000,
  );
  return {
    async stop() {
      stopped = true;
      timers.forEach(clearInterval);
      await Promise.allSettled([...active]);
      await eventBus.close();
    },
  };
}
module.exports = { startWorkers, WORKER_TASK_NAMES, recordWorkerSuccess };
