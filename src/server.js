const { validateConfiguration } = require('./config/validate');

validateConfiguration();

const app = require('./app');
const settings = require('./config/settings');
const { logger } = require('./config/logger');
const { prisma } = require('./api/models');
const { startWorkers } = require('./workers');
const { closeAll } = require('./realtime/sse');

const server = app.listen(settings.api.port, () => {
  logger.info({ port: settings.api.port }, 'prayer_api_started');
});
const workers = settings.runtime.runWorkers ? startWorkers() : null;

async function shutdown(signal) {
  logger.info({ signal }, 'prayer_api_shutting_down');
  const workersStopped = workers?.stop() ?? Promise.resolve();
  closeAll();
  server.close(async () => {
    await workersStopped;
    await prisma.$disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = server;
