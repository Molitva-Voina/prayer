const settings = require('../src/config/settings');
const { prisma } = require('../src/api/models');

async function main() {
  try {
    const rows = await prisma.$queryRaw`SELECT value
      FROM prayer.metric_counters
      WHERE name = 'worker_last_success'`;
    const timestamp = Number(rows[0]?.value ?? 0);
    const ageSeconds = Date.now() / 1000 - timestamp;
    if (timestamp <= 0 || ageSeconds < -5 || ageSeconds > settings.runtime.workerHealthMaxAgeSeconds) {
      process.exitCode = 1;
    }
  } catch {
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main();
