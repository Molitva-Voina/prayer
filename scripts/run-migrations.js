const { spawn } = require('node:child_process');
const settings = require('../src/config/settings');
const { logger } = require('../src/config/logger');

function runCommand() {
  const pnpmScript = process.env.npm_execpath;
  const command = pnpmScript ? process.execPath : process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const args = pnpmScript ? [pnpmScript, 'db:migrate:deploy:raw'] : ['db:migrate:deploy:raw'];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: process.env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code: code ?? 1, signal }));
  });
}

async function main() {
  let exitCode = 1;
  logger.info({ workload: 'prayer-migrate' }, 'prayer_migration_started');
  try {
    const result = await runCommand();
    exitCode = result.code;
    if (exitCode === 0) {
      logger.info({ workload: 'prayer-migrate' }, 'prayer_migration_completed');
    } else {
      logger.error(
        { workload: 'prayer-migrate', exitCode, signal: result.signal ?? undefined },
        'prayer_migration_failed',
      );
    }
  } catch (error) {
    logger.error(
      { workload: 'prayer-migrate', errorType: String(error?.name ?? 'Error').slice(0, 64) },
      'prayer_migration_failed',
    );
  }
  await new Promise((resolve) => setTimeout(resolve, settings.runtime.logDiscoveryGraceSeconds * 1000));
  process.exitCode = exitCode;
}

main();
