const { validateConfiguration } = require('./src/config/validate');
const { prisma } = require('./src/api/models');
const { startWorkers, WORKER_TASK_NAMES } = require('./src/workers');
const { logger } = require('./src/config/logger');
const settings = require('./src/config/settings');

let workers;
async function shutdown(signal) {
  logger.info({ signal }, 'prayer_worker_shutting_down');
  await workers?.stop();
  await prisma.$disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

async function bootstrap() {
  validateConfiguration();
  await prisma.$connect();
  logger.info(
    {
      pollIntervalMs: settings.runtime.workerPollMs,
      enabledTaskNames: WORKER_TASK_NAMES,
    },
    'prayer_worker_started',
  );
  workers = startWorkers();
}

bootstrap().catch(async (error) => {
  logger.error(
    {
      errorType: String(error?.name ?? 'Error').slice(0, 64),
      errorCode: /^[A-Z][A-Z0-9_]{0,63}$/.test(String(error?.code ?? '')) ? error.code : 'STARTUP_FAILED',
    },
    'prayer_worker_start_failed',
  );
  await prisma.$disconnect().catch(() => {});
  process.exitCode = 1;
});
