const settings = require('../config/settings');
const { logger } = require('../config/logger');
const { OutboxWorker } = require('./outbox-worker');
const tasks = require('./schedulers');
const { recordDatabaseError } = require('../middleware/metrics');
const { prisma } = require('../api/models');
const { eventBus } = require('../integrations/event-bus');
const { callbackService } = require('../services/callback-service');

const DATABASE_ERROR_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);
const { WORKER_TASK_NAMES, intervals } = require('./task-health');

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
  const repeat = (taskName, fn) => {
    const ms = intervals[taskName] * 1000;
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
  repeat('outbox', async () => {
    const started = Date.now();
    while (!stopped && (await worker.tick())) {
      if (Date.now() - started >= 5000) break;
    }
  });
  repeat('cleanup_presence', schedulerTasks.cleanupPresence);
  repeat('recover_leases', schedulerTasks.recoverLeases);
  repeat('automatic_community_schedules', schedulerTasks.syncAutomaticCommunitySchedules);
  repeat('auto_start_scheduled', schedulerTasks.autoStartScheduled);
  repeat('deadlines', schedulerTasks.deadlines);
  repeat('expire_approvals', schedulerTasks.expireApprovals);
  repeat('reminders', schedulerTasks.reminders);
  repeat('reconcile_media', schedulerTasks.reconcileMedia);
  repeat('cleanup_orphan_assets', schedulerTasks.cleanupOrphanAssets);
  repeat('cleanup_uploads', schedulerTasks.cleanupUploads);
  repeat('event_bus_health', async () => {
    if (!settings.runtime.rabbitMqUrl || !settings.runtime.eventConsumerEnabled) return;
    if (!eventBus.isReady()) {
      await eventBus.startConsumers({
        identity: (body) => callbackService.identity(body),
        transcription: (body) => callbackService.media(settings.integrations.mediaProvider, body),
      });
    }
    if (!eventBus.isReady()) throw new Error('RabbitMQ is not ready');
  });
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
