const { spawnSync } = require('node:child_process');

const databaseUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Для integration suite требуется TEST_DATABASE_URL или DATABASE_URL с применёнными миграциями.');
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ['--test', '--test-concurrency=1', 'tests/integration/postgres.test.js', 'tests/integration/commands.test.js'],
  {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      RUN_POSTGRES_TESTS: '1',
    },
    stdio: 'inherit',
  },
);

process.exit(result.status ?? 1);
