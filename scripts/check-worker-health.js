const { loadHealth } = require('../src/workers/task-health');
const { prisma } = require('../src/api/models');

async function main() {
  try {
    if (!(await loadHealth(prisma)).ready) process.exitCode = 1;
  } catch {
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main();
